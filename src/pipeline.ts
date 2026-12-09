import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BRAINSTORM_ROUND_HEADING, brainstormProgress, type Approach, type CallKind, type ContextFile, type CoverageItem, type DeviationInput, type EditSeedFile, type Finding, type JudgedChange, type ModelBackend, type Priority, type ResponseMap, type StageControlKey, type Thinking } from "./contracts.ts";
import { activeModelKeys } from "./call-budget.ts";
import { Caller, FatalError, StopSignal, type CallResult, type CallSpec, type RunContext } from "./caller.ts";
import { parseResponse } from "./parse.ts";
import { BUILD_SYSTEM_PROMPT, CONTEXT_SCAN_SYSTEM_PROMPT, RESEARCH_ANGLES, RESEARCH_ONLY_ANGLES, SCOUT_SYSTEM_PROMPT, UNMUTATE_SYSTEM_PROMPT, WEB_RESEARCH_SYSTEM_PROMPT, buildPrompt, CRITIC_LENSES, FOCUSES, PERSONALITY_ORDER, SEED_LENSES, type PersonalityName } from "./prompts.ts";
import { SCOUT_ANGLES, mergeAgentsDoc, readExistingAgentsDoc, syncRepoAgentsFile } from "./agents-map.ts";
import { verifyScannedFiles } from "./context-scan.ts";
import { listRepoFiles } from "./scan-tools.ts";
import {
  applyMemoryDiffOps,
  formatInjectedMemoryContext,
  formatMemoriesForCatalog,
  loadMemoryStore,
  projectCategoryForRepo,
  saveMemoryStore,
  selectEntriesByCategories,
  stagePendingMemoryProposal,
  type MemoryCheckArtifact,
  type MemoryContradictionItem,
  type MemoryEntry,
} from "./memory.ts";
import { normalizeCuratedOps } from "./memory-scan.ts";
import type { RunState, Stage } from "./store.ts";
import { DEFAULT_RESEARCH_LAYERS, UNMUTATE_MODEL, durationMs } from "./settings.ts";
import { appendTasteDecisions, buildApprovedScope, formatProposalsMarkdown, formatTasteForPrompt, loadTasteLedger, MIN_SHADOW_CALIBRATION_ENTRIES, type ProposalDecisionItem, type ProposalsArtifact, type TasteDecision } from "./taste.ts";
import { executeWorktreeBuild } from "./worktree-builder.ts";
import { fileWorktreeCheckpoint } from "./build-recovery.ts";
import { hasUnfinishedBuild, upcomingStages } from "./resume-plan.ts";
import { SITE_REFERENCE_DIR, WEBSITE_REFERENCE_FILE } from "./mimic-url.ts";
import type { BuildSlice } from "./worktree-builder.ts";
/** Which budget stopped further work: --max-calls or --time-limit. Either way the run still finishes with a spec. */
type Limit = "call-limit" | "time-limit";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const FOCUS_TAGS = ["missing requirements", "edge cases", "existing tools", "what can be removed", "builder's critique", "open"];
const CRITIC_TAGS = ["hindsight", "walk the build", "outside view"];
const RESEARCH_TAGS = ["feasibility & docs", "existing tools & prior art", "failure modes & gotchas", "alternatives & tradeoffs"];
export { UNMUTATE_MODEL } from "./settings.ts";
const STAGE_TITLES: Record<Stage, string> = {
  "context-scan": "Context scan", "deep-scan": "Deep scout", "un-mutate": "Un-mutate", "memory": "Memory check", "intent": "Stage 1. Intent", "propose": "Spec review",
  "blind-seeds": "Stage 2. Blind seeds", "first-judge": "Stage 3. First judge", "loopback": "Loopback", "web-research": "Web research",
  "angle-check": "Angle check", "challenge-rounds": "Stage 4. Challenge rounds", "drift-check": "Stage 5. Drift check",
  "compress": "Stage 6. Compress", "coverage-check": "Stage 6. Coverage check", "fresh-review": "Stage 7. Fresh review",
  "build": "Stage 8. Build", "verify": "Stage 9. Verify", "done": "Done",
};

export interface Ui { log(line: string): void; stage(title: string, state: RunState): void }

interface Note { id: string; priority: Priority; line: string; disputes: string[]; active: boolean }
interface Deviation { id: string; approach: string; size: "small" | "big"; line: string; literal?: string }
interface Champion { version: number; source: string; approach: Approach }
interface Contender { name: string; approach: Approach }
/** A blind seed's place after the first judge, best first, with what the loopback needs to ask it back. */
interface Standing { seed: Contender; slot: number; place: number; feedback: string }

/** Proof that a champion change was earned: a ranking win in stage 3 or a majority in a blind vote. */
export class Win {
  private constructor(readonly source: string) {}
  static fromRanking(source: string): Win { return new Win(source); }
  static fromVote(source: string, wins: number, votes: number): Win | undefined {
    return wins * 2 > votes ? new Win(source) : undefined;
  }
}

/** Deterministic per-run randomness so a resumed run rebuilds identical prompts. */
function random(seed: string): () => number {
  let a = 2166136261;
  for (let i = 0; i < seed.length; i++) a = Math.imul(a ^ seed.charCodeAt(i), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
const summaryOf = (approach: Approach): string => oneLine(/^## Summary\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(approach.text)?.[1] ?? "");

/** Waits for every call in a batch, so a stop or crash never abandons calls that are running. */
async function settle<T>(work: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(work);
  const failures = results.filter((item): item is PromiseRejectedResult => item.status === "rejected").map(item => item.reason as unknown);
  if (failures.length) throw failures.find(item => !(item instanceof StopSignal)) ?? failures[0];
  return results.map(item => (item as PromiseFulfilledResult<T>).value);
}

/** Runs `items` with at most `limit` in flight at once; if one rejects, stops starting new items and waits for in-flight ones. */
async function settleParallel<Item, T>(items: readonly Item[], limit: number, fn: (item: Item, index: number) => Promise<T>): Promise<T[]> {
  const concurrency = Math.max(1, Math.min(limit, items.length || 1));
  const settled: PromiseSettledResult<T>[] = new Array(items.length);
  let nextIndex = 0;
  let aborted = false;
  const worker = async (): Promise<void> => {
    while (!aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        settled[index] = { status: "fulfilled", value: await fn(items[index]!, index) };
      } catch (reason) {
        aborted = true;
        settled[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const failures = settled.filter((item): item is PromiseRejectedResult => item?.status === "rejected").map(item => item.reason as unknown);
  if (failures.length) throw failures.find(item => !(item instanceof StopSignal)) ?? failures[0];
  return settled.map(item => (item as PromiseFulfilledResult<T>).value);
}

/** Inserts the fresh-review blockers under "Your call", creating that section at the top if needed. */
export function addBlockers(spec: string, blockers: Finding[]): string {
  const block = `### Blockers from the fresh review\n\nA fresh reader with no background found these. Decide each one before building. Details are in review.md.\n\n${blockers.map(item => `- ${item.text}`).join("\n")}\n`;
  const yourCall = /^## Your call[ \t]*$/m.exec(spec);
  if (!yourCall) {
    const first = spec.search(/^## /m);
    return `${spec.slice(0, first)}## Your call\n\n${block}\n${spec.slice(first)}`;
  }
  const after = yourCall.index + yourCall[0].length;
  const next = spec.slice(after).search(/^## /m);
  const end = next === -1 ? spec.length : after + next;
  return `${spec.slice(0, end).trimEnd()}\n\n${block}\n${spec.slice(end)}`;
}

export class Pipeline {
  private caller: Caller;
  private idea = "";
  private intent = "";
  private context: ContextFile[] = [];
  private notes: Note[] = [];
  private deviations: Deviation[] = [];
  private rejected: string[] = [];
  private decisions: string[] = [];
  private counters = { N: 0, D: 0, V: 0, X: 0, J: 0 };
  private champion!: Champion;
  private former: Champion[] = [];
  private checks = new Map<number, "passed" | "replaced" | "no critics">();
  private checksRun = 0;
  private roundsRun = 0;
  private roundsEnd: "quiet" | "max-rounds" | Limit | "prompt-too-long" = "quiet";
  private checkSkipped?: "limit" | Limit | "prompt-too-long";
  private driftWinners: string[] = [];
  private coverage = "";
  private review = "";
  private usedIds = new Set<string>();
  private pendingCalls: string[] = [];
  /** Material pieces un-mutate inspected, and how many it actually edited; reported at the end. */
  private unmutateFiles = 0;
  private unmutateEdited = 0;
  /** Files added by the repository context scanner, if --auto-scan ran. */
  private scannedFiles: string[] = [];
  private consumed = new Set<string>();
  /** Notes already worked into the current champion by a round merge; a new champion starts empty. */
  private mergedNotes = new Set<string>();
  /** The loopback ran or was skipped for good; its decision's Result line goes into the report. */
  private loopbackResult?: string;
  /** Post-seeding web research ran or was skipped; its summary goes into the report. */
  private webResearchResult?: string;
  /** Report line of a research-only run: briefs, layers, agents and web requests behind research-report.md. */
  private researchResult?: string;
  /** Refreshed codebase map body from --deep-scan, passed to --build agents when present. */
  private agentsMapText = "";
  /** Report line for --deep-scan when enabled. */
  private deepScanReport?: string;
  /** Report line for --propose when enabled. */
  private proposeReport?: string;
  /** Report line for --build when enabled. */
  private buildReport?: string;
  /** Report line for --memory when enabled. */
  private memoryReport?: string;

  constructor(private run: RunContext, backend: ModelBackend, private ui: Ui, retryDelayMs: number) {
    this.caller = new Caller(run, backend, retryDelayMs);
  }

  private get state() { return this.run.state; }
  private get settings() { return this.run.state.settings; }
  private get folder() { return this.run.folder; }
  /** The finishing pass this run is on; pass 1 keeps the original call ids so older runs resume unchanged. */
  private get pass() { return this.state.pass ?? 1; }
  /** The id of a finishing call (compress, coverage, patch, review, drift votes) in the current pass. */
  private finishId(base: string): string { return this.pass > 1 ? `${base}-p${this.pass}` : base; }

  private async stage(stage: Stage, detail = ""): Promise<void> {
    this.state.stage = stage;
    const marker = `reached:${stage}`;
    if (!this.state.written.effects.includes(marker)) this.state.written.effects.push(marker);
    await this.run.save();
    this.ui.stage(`${STAGE_TITLES[stage]}${detail}`, this.state);
  }

  private nextId(kind: keyof Pipeline["counters"]): string {
    let id = "";
    do { id = `${kind}-${pad(++this.counters[kind], 3)}`; } while (this.usedIds.has(id));
    this.usedIds.add(id);
    return id;
  }

  /** Model answers replay from calls/; a failure is retried only while its effects are uncommitted. */
  private async call<T>(spec: CallSpec<T>): Promise<CallResult<T>> {
    this.pendingCalls.push(spec.id);
    return this.caller.call(spec, this.consumed.has(spec.id));
  }

  /**
   * Whether work for these calls already happened, so it replays instead of being re-checked against the limits.
   * Only answered or finally failed calls count: a call reserved just before a stop never ran, and must not let a
   * resumed run skip --max-rounds or the call and time limits.
   */
  private committed(ids: string[]): boolean {
    const { finished, failed } = this.state.calls;
    return ids.some(id => finished.includes(id) || failed.includes(id));
  }

  /** Calls still needed to always finish with a spec: drift check if due, compress, coverage, patch and review. */
  private reserve(changes = this.former.length): number {
    return (changes >= 2 ? this.settings.judgeVotes * changes : 0) + 3 + (this.settings.noReview ? 0 : 1) + (this.settings.build ? 2 : 0);
  }

  /**
   * Whether `calls` more calls would break --max-calls or --time-limit while still
   * leaving room to finish with a spec. Time is estimated from this run's average call:
   * the new calls and the drift-check votes run in parallel waves, `serial` calls and the rest one by one.
   */
  private limitHit(calls: number, changes = this.former.length, serial = 0): Limit | undefined {
    if (this.settings.maxCalls - this.state.calls.started.length - this.reserve(changes) < calls + serial) return "call-limit";
    if (!this.settings.timeLimit) return undefined;
    const waves = (n: number) => Math.ceil(n / Math.max(1, this.state.parallel));
    const finish = (changes >= 2 ? changes * waves(this.settings.judgeVotes) : 0) + 3 + (this.settings.noReview ? 0 : 1);
    const needed = this.caller.averageCallMs() * (waves(calls) + serial + finish);
    return this.run.elapsedMs() + needed > durationMs(this.settings.timeLimit) ? "time-limit" : undefined;
  }

  private async decide(title: string, lines: string[], summary?: string): Promise<string> {
    const body = lines.join("\n");
    const existing = this.decisions.find(block => block.includes(` ${title}\n\n${body}`));
    if (existing) { this.consumePending(); await this.run.save(); return /^### (J-\d+)/.exec(existing)?.[1] ?? ""; }
    const id = this.nextId("J");
    const block = `### ${id} ${title}\n\n${body}\n\n`;
    this.decisions.push(block);
    await this.folder.append("decisions.md", block);
    if (summary) this.state.lastDecision = `${id} ${title}: ${summary}`;
    this.consumePending();
    await this.run.save();
    return id;
  }

  /** A written decision is committed evidence: its input calls must not be retried on resume. */
  private consumePending(): void {
    for (const id of this.pendingCalls) {
      this.consumed.add(id);
      const marker = `consumed:${id}`;
      if (!this.state.written.effects.includes(marker)) this.state.written.effects.push(marker);
    }
    this.pendingCalls = [];
  }

  private async reject(line: string): Promise<void> {
    const text = oneLine(line);
    if (this.rejected.some(item => /^- X-\d+ /.test(item) && item.replace(/^- X-\d+ /, "") === text)) return;
    const entry = `- ${this.nextId("X")} ${text}`;
    this.rejected.push(entry);
    await this.folder.append("rejected.md", entry);
  }

  private async rejectNote(note: Note, reason: string): Promise<void> {
    note.active = false;
    await this.reject(`[note ${note.id}] ${reason}`);
  }

  private async addNote(priority: Priority, source: string, text: string): Promise<Note> {
    const suffix = `[${priority}] (${source}) ${oneLine(text)}`;
    const existing = this.notes.find(note => note.line.endsWith(suffix));
    if (existing) return existing;
    const id = this.nextId("N");
    const note: Note = { id, priority, line: `- ${id} ${suffix}`, disputes: [], active: true };
    this.notes.push(note);
    await this.folder.append("notes.md", note.line);
    return note;
  }

  private async addDeviations(approach: string, items: DeviationInput[]): Promise<void> {
    for (const item of items) {
      const literal = item.literal ? ` Literal version: ${item.literal}` : "";
      const suffix = `[${item.size}] (${approach}) Change: ${item.change} Why: ${item.why} Gain: ${item.gain} Cost: ${item.cost}${literal}`;
      if (this.deviations.some(deviation => deviation.line.endsWith(oneLine(suffix)))) continue;
      const id = this.nextId("V");
      const line = oneLine(`- ${id} ${suffix}`);
      this.deviations.push({ id, approach, size: item.size, line, ...(item.literal ? { literal: item.literal } : {}) });
      await this.folder.append("deviations.md", line);
    }
  }

  private async addJudgedChanges(changes: { approach: string; change: JudgedChange }[], source: string): Promise<void> {
    for (const { approach, change } of changes) {
      const suffix = `[${change.size}] (${approach}, flagged by ${source}) Change: ${change.change}`;
      if (this.deviations.some(deviation => deviation.line.endsWith(oneLine(suffix)))) continue;
      // A judge's smaller description must not downgrade the approach's own big deviation.
      if (change.size === "small" && this.deviations.some(deviation => deviation.approach === approach && deviation.size === "big")) continue;
      const id = this.nextId("V");
      const line = oneLine(`- ${id} ${suffix}`);
      this.deviations.push({ id, approach, size: change.size, line });
      await this.folder.append("deviations.md", line);
    }
  }

  private notesText(options: { dropNice?: boolean; notes?: Note[] } = {}): string {
    const active = (options.notes ?? this.notes).filter(note => note.active && !(options.dropNice && note.priority === "nice"));
    if (!active.length) return "None";
    return active.map(note => [`${note.line}${this.mergedNotes.has(note.id) ? " (merged into the champion)" : ""}`, ...note.disputes.map(item => `  ${item}`)].join("\n")).join("\n");
  }

  private rejectedText(short: boolean): string {
    if (!this.rejected.length) return "None";
    return this.rejected.map(entry => short && entry.length > 220 ? `${entry.slice(0, 217)}...` : entry).join("\n");
  }

  private deviationsText(acceptedOnly: boolean): string {
    const items = this.deviations.filter(item => !acceptedOnly || item.approach === this.champion.source);
    if (!items.length) return "None";
    return items.map(item => acceptedOnly || item.approach !== this.champion.source ? item.line : `${item.line} (accepted: its approach is the champion)`).join("\n");
  }

  /** Builds a prompt within --max-prompt-chars: full, then one-line rejected entries, then without nice notes. */
  private fit(build: (shortRejected: boolean, dropNice: boolean) => string, allowDropNice = true): { prompt: string; short: boolean; dropNice: boolean } | undefined {
    const strategies: [boolean, boolean][] = [[false, false], [true, false]];
    if (allowDropNice) strategies.push([true, true]);
    for (const [short, dropNice] of strategies) {
      const prompt = build(short, dropNice);
      if (prompt.length <= this.settings.maxPromptChars) return { prompt, short, dropNice };
    }
    return undefined;
  }

  private models(): (string | undefined)[] {
    return activeModelKeys(this.settings, UNMUTATE_MODEL).map(item => item || undefined);
  }

  private seedModel(index: number): string | undefined {
    const { seedModels, model } = this.settings;
    return seedModels.length ? seedModels[index % seedModels.length] : model;
  }

  private stageModel(stage: StageControlKey, index = 0, fallback?: string): string | undefined {
    const list = this.settings.stageModels?.[stage];
    if (list?.length) return list[index % list.length];
    if (fallback !== undefined) return fallback;
    switch (stage) {
      case "scout":
      case "seeds":
      case "loopback":
      case "rounds":
        return this.seedModel(index);
      case "judges":
        return this.settings.judgeModel ?? this.settings.model;
      case "write":
      case "propose":
      case "build":
        return this.settings.finishModel ?? this.settings.model;
      case "review":
        return this.settings.reviewModel ?? this.settings.finishModel ?? this.settings.model;
      default:
        return this.settings.model;
    }
  }

  private stageThinking(stage: StageControlKey, builtInDefault?: Thinking): Thinking | undefined {
    return this.settings.stageThinking?.[stage]
      ?? (stage === "research" ? this.settings.webResearchThinking : undefined)
      ?? builtInDefault
      ?? this.settings.thinking;
  }

  private stageLimit(stage: StageControlKey): number {
    const configured = this.settings.stageParallel?.[stage] ?? (stage === "build" ? this.settings.buildAgents : undefined) ?? this.state.parallel;
    return Math.max(1, Math.min(configured, this.state.parallel));
  }

  /** The thinking style of a call slot. Seeds and round requests share the seed-model slot numbering. */
  private personality(slot: number): PersonalityName {
    return PERSONALITY_ORDER[slot % PERSONALITY_ORDER.length]!;
  }

  private seedLens(slot: number): string {
    return SEED_LENSES[(this.settings.lenses[slot] ?? "plain") as keyof typeof SEED_LENSES];
  }

  /**
   * Rebuild ids, notes, champion and round progress from the append-only
   * artifacts. No timestamps: a round only counts when its seeds actually answered.
   */
  private async restoreState(): Promise<void> {
    const read = async (name: string) => (await this.folder.readOptional(name))?.split("\n") ?? [];
    const noteLines = await read("notes.md");
    for (const line of noteLines) {
      const match = /^- (N-\d+) \[(must|should|nice)\] \((.*?)\) /.exec(line);
      if (match) this.notes.push({ id: match[1]!, priority: match[2] as Priority, line, disputes: [], active: true });
    }
    for (const line of noteLines) {
      const dispute = /^- D-\d+ disputes (N-\d+)/.exec(line);
      if (dispute) this.notes.find(note => note.id === dispute[2])?.disputes.push(line);
    }
    for (const line of await read("deviations.md")) {
      const match = /^- (V-\d+) \[(small|big)\] \((.*?)(?:, flagged by .*?)?\) Change: /.exec(line);
      if (match) this.deviations.push({ id: match[1]!, approach: match[3]!, size: match[2] as Deviation["size"], line });
    }
    this.rejected = (await read("rejected.md")).filter(line => /^- X-\d+ /.test(line));
    for (const line of this.rejected) {
      const note = this.notes.find(item => item.id === /\[note (N-\d+)\]/.exec(line)?.[1]);
      if (note) note.active = false;
    }
    const decisionText = await this.folder.readOptional("decisions.md") ?? "";
    this.decisions = decisionText.split(/(?=^### J-\d+ )/m).filter(block => /^### J-\d+ /.test(block));
    for (const line of [...noteLines, ...this.rejected, ...this.deviations.map(d => d.line), ...this.decisions]) {
      for (const match of line.matchAll(/\b([NDVXJ]-\d+)\b/g)) this.usedIds.add(match[1]!);
    }
    const max = (kind: string) => Math.max(0, ...[...this.usedIds].filter(id => id.startsWith(`${kind}-`)).map(id => Number(id.slice(2))));
    this.counters = { N: max("N"), D: max("D"), V: max("V"), X: max("X"), J: max("J") };
    for (const marker of this.state.written.effects) if (marker.startsWith("consumed:")) this.consumed.add(marker.slice(9));

    const sources = new Map<number, string>();
    const v1 = /Champion v1: ([^\.\s]+)\./.exec(this.decisions.find(block => block.includes("Champion v1:")) ?? "")?.[1];
    if (v1) sources.set(1, v1);
    for (const line of this.rejected) {
      for (const match of line.matchAll(/Champion v(\d+) \(([^)]+)\) was replaced by ([^\s(]+) \(v(\d+)\)/g)) {
        if (match[2]) sources.set(Number(match[1]), match[2]);
        if (match[3]) sources.set(Number(match[4]), match[3]);
      }
    }
    for (const block of this.decisions) {
      for (const match of block.matchAll(/was replaced by ([^\s(]+) \(v(\d+)\)/g)) sources.set(Number(match[2]), match[1]!);
      for (const match of block.matchAll(/was replaced by v(\d+) \(([^)]+)\)/g)) sources.set(Number(match[1]), match[2]!);
    }
    const championText = await this.folder.readOptional("champion.md");
    if (championText) {
      const version = this.state.championVersion;
      this.champion = { version, source: sources.get(version) ?? this.state.championSource ?? "", approach: parseResponse("seed", championText) };
      for (let v = version - 1; v >= 1; v--) {
        const text = await this.folder.readOptional(`champions/v${v}.md`);
        if (text) this.former.push({ version: v, source: sources.get(v) ?? `champion-v${v}`, approach: parseResponse("seed", text) });
      }
      this.former.sort((a, b) => a.version - b.version);
    }
    for (const block of this.decisions) {
      const match = /^### J-\d+ Angle check of champion v(\d+)/.exec(block);
      if (!match) continue;
      const status = /no critic worked/.test(block) ? "no critics" : /was replaced/.test(block) ? "replaced" : /passed its angle check/.test(block) ? "passed" : undefined;
      if (status) this.checks.set(Number(match[1]), status);
    }
    this.checksRun = this.checks.size;
    // Merges since the last champion change: a round block that changed the champion starts the set over.
    for (const block of this.decisions) {
      if (!/^### J-\d+ Round \d+\n/.test(block)) continue;
      if (/The champion changed to v/.test(block)) this.mergedNotes.clear();
      for (const id of /^Merged into the champion: (.+)\.$/m.exec(block)?.[1]?.split(", ") ?? []) this.mergedNotes.add(id);
    }
    const loopback = this.decisions.find(block => /^### J-\d+ Loopback\n/.test(block));
    if (loopback) this.loopbackResult = /^Result: (.+)$/m.exec(loopback)?.[1] ?? "";
    const research = this.decisions.find(block => /^### J-\d+ Web research\n/.test(block));
    if (research) this.webResearchResult = /^Result: (.+)$/m.exec(research)?.[1] ?? "";

    let roundsRun = 0, quiet = 0;
    for (let n = 1; ; n++) {
      const block = this.decisions.filter(item => new RegExp(`^### J-\\d+ Round ${n}\\n`).test(item)).at(-1);
      if (!block) break;
      const ids = Array.from({ length: this.settings.seedsPerRound }, (_, i) => `r${pad(n)}-s${i + 1}`);
      // A round with no successful seed answer is uncommitted: it is not quiet and runs again.
      if (!ids.some(id => this.state.calls.finished.includes(id))) break;
      roundsRun = n;
      quiet = Number(/Quiet round (\d+) of/.exec(block)?.[1] ?? 0);
    }
    this.roundsRun = roundsRun;
    // A follow-up given after the last counted round starts a fresh quiet streak, so its rounds actually run.
    const followUp = this.state.followUps?.at(-1);
    if (followUp && followUp.afterRound >= roundsRun) quiet = 0;
    this.state.quietRounds = quiet;
    this.state.round = roundsRun;
  }

  /**
   * Context scan. Uses a read-only agent call against the repository folder (`state.sourceDir`)
   * to find relevant files and copy them into the run folder before un-mutate and intent run.
   */
  private async contextScan(rawIdea: string): Promise<void> {
    if (this.state.written.effects.includes("context-scan-applied")) {
      this.context = await Promise.all(this.state.context.map(async item => ({
        name: item.name,
        text: await this.folder.readOptional(`${item.file}.original`) ?? await this.folder.read(item.file),
      })));
      return;
    }
    const repoDir = this.state.sourceDir;
    if (!repoDir) return;
    const { files: repoFiles } = await listRepoFiles(repoDir, undefined, 150);
    const prompt = buildPrompt({
      kind: "context-scan",
      idea: rawIdea,
      ...(this.settings.scanPrompt?.trim() ? { scanPrompt: this.settings.scanPrompt.trim() } : {}),
      existingContext: this.state.context.map(item => item.name),
      repoFiles,
    });
    await this.stage("context-scan", " (1 call)");
    const result = await this.call({
      id: "context-scan",
      kind: "context-scan",
      model: this.stageModel("scan"),
      thinking: this.stageThinking("scan"),
      system: CONTEXT_SCAN_SYSTEM_PROMPT,
      tools: "scan",
      workDir: repoDir,
      prompt,
      parse: text => parseResponse("context-scan", text),
    });
    if (!result.ok) throw new FatalError(`Scanning repository context failed: ${result.error}`, ["context-scan"]);
    const verified = await verifyScannedFiles(repoDir, result.value.files);
    const existingNames = new Set(this.state.context.map(item => item.name));
    const budget = Math.floor(this.settings.maxPromptChars * 0.6);
    let usedChars = rawIdea.length + this.context.reduce((sum, item) => sum + item.text.length, 0);
    const added: { path: string; reason: string }[] = [];
    const skipped: string[] = [];
    for (const candidate of verified) {
      if (existingNames.has(candidate.path)) continue;
      let text: string;
      try { text = await readFile(join(repoDir, candidate.path), "utf8"); }
      catch { continue; }
      if (usedChars + text.length > budget && added.length > 0) {
        skipped.push(candidate.path);
        continue;
      }
      const index = this.state.context.length + 1;
      const safeName = candidate.path.replace(/[\\/]+/g, "-").replace(/[^A-Za-z0-9._-]/g, "_");
      const target = `context/${index}-${safeName}`;
      await this.folder.writeOnce(target, text);
      this.state.context.push({ name: candidate.path, file: target });
      this.context.push({ name: candidate.path, text });
      existingNames.add(candidate.path);
      usedChars += text.length;
      added.push(candidate);
    }
    this.scannedFiles = added.map(item => item.path);
    this.state.written.effects.push("context-scan-applied");
    const lines = [
      added.length
        ? `Added ${added.length} context ${added.length === 1 ? "file" : "files"} from ${repoDir}: ${added.map(item => item.path).join(", ")}.`
        : `Scanned ${repoDir}; no additional context files were added.`,
      ...added.map(item => `- ${item.path}: ${oneLine(item.reason)}`),
      ...(skipped.length ? [`Skipped for prompt-size budget: ${skipped.join(", ")}.`] : []),
      `Scanner note: ${oneLine(result.value.summary)}`,
    ];
    await this.folder.append("decisions.md", `### Context scan\n\n${lines.join("\n")}\n\n`);
    this.consumePending();
    await this.run.save();
  }

  /**
   * Deep Scout (--deep-scan). Runs parallel personality-driven read-only scouts across distinct
   * repository angles, merges their findings into a size-bounded `## Codebase Map` block while
   * keeping human rules untouched, attaches `context/agents.md` to downstream prompts, and optionally
   * syncs `<repoDir>/AGENTS.md`.
   */
  private async deepScan(rawIdea: string): Promise<void> {
    if (this.state.written.effects.includes("deep-scan-applied")) {
      const saved = await this.folder.readOptional("context/agents.md");
      if (saved) {
        this.agentsMapText = saved;
        if (!this.context.some(item => item.name === "AGENTS.md")) {
          this.context.push({ name: "AGENTS.md", text: saved });
        }
      }
      this.deepScanReport = `refreshed AGENTS.md codebase map (${this.settings.scoutSeeds} scouts)${this.settings.syncAgents ? " and synced repository AGENTS.md" : ""}.`;
      return;
    }
    const repoDir = this.state.sourceDir || process.cwd();
    const existing = await readExistingAgentsDoc(repoDir);
    if (existing) {
      await this.folder.writeOnce("context/agents.original.md", existing.fullText);
    }
    const { files: repoFiles } = await listRepoFiles(repoDir, undefined, 150);
    const count = this.settings.scoutSeeds;
    await this.stage("deep-scan", ` (${count} scouts + merge)`);
    const ids = Array.from({ length: count }, (_, i) => `scout-${pad(i + 1)}`);
    const results = await settleParallel(ids, this.stageLimit("scout"), (id, i) => this.call({
      id,
      kind: "scout",
      model: this.stageModel("scout", i),
      thinking: this.stageThinking("scout", "low"),
      system: SCOUT_SYSTEM_PROMPT,
      tools: "scan",
      workDir: repoDir,
      prompt: buildPrompt({
        kind: "scout",
        idea: rawIdea,
        personality: this.personality(i),
        scoutAngle: SCOUT_ANGLES[i % SCOUT_ANGLES.length],
        existingAgentsPinned: existing?.pinnedText ?? "",
        existingAgentsMap: existing?.priorMap ?? "",
        repoFiles,
      }),
      parse: text => parseResponse("scout", text),
    }));
    const findings: { id: string; angle: string; text: string }[] = [];
    results.forEach((res, i) => {
      if (res.ok) {
        findings.push({
          id: ids[i]!,
          angle: SCOUT_ANGLES[i % SCOUT_ANGLES.length]!,
          text: res.value.findings,
        });
      }
    });
    if (!findings.length) {
      throw new FatalError("Every deep-scan scout call failed.", ids);
    }
    const merged = await this.call({
      id: "scout-merge",
      kind: "scout-merge",
      model: this.stageModel("scout", 0, this.settings.model),
      thinking: this.stageThinking("scout", "low"),
      prompt: buildPrompt({
        kind: "scout-merge",
        existingAgentsPinned: existing?.pinnedText ?? "",
        existingAgentsMap: existing?.priorMap ?? "",
        scoutFindings: findings,
      }),
      parse: text => parseResponse("scout-merge", text),
    });
    if (!merged.ok) throw new FatalError(`Merging AGENTS.md scout findings failed: ${merged.error}`, ["scout-merge"]);

    const rootSeed = existing?.hasRootAgentsMd ? existing.fullText : existing?.pinnedText;
    const fullAgentsDoc = mergeAgentsDoc(rootSeed, merged.value.codebaseMap);
    await this.folder.write("context/agents.md", fullAgentsDoc);
    this.agentsMapText = merged.value.codebaseMap;
    if (!this.state.context.some(item => item.file === "context/agents.md")) {
      this.state.context.push({ name: "AGENTS.md", file: "context/agents.md" });
    }
    const existingIdx = this.context.findIndex(item => item.name === "AGENTS.md");
    if (existingIdx >= 0) this.context[existingIdx] = { name: "AGENTS.md", text: fullAgentsDoc };
    else this.context.push({ name: "AGENTS.md", text: fullAgentsDoc });

    if (this.settings.syncAgents) {
      await syncRepoAgentsFile(repoDir, fullAgentsDoc);
    }
    this.deepScanReport = `merged ${findings.length} personality scouts into context/agents.md (${fullAgentsDoc.length} chars)${this.settings.syncAgents ? " and synced AGENTS.md" : ""}.`;
    this.state.written.effects.push("deep-scan-applied");
    await this.folder.append(
      "decisions.md",
      `### Deep scout\n\nMerged ${findings.length} scouts into AGENTS.md (${fullAgentsDoc.length} chars). Summary: ${oneLine(merged.value.summary)}\n\n`,
    );
    this.consumePending();
    await this.run.save();
  }

  /**
   * Spec-first review & approval (--propose). Extracts reviewable work items directly from the
   * completed `spec.md`, runs either auto-judge selection (`--auto-approve` / `--no-ask`) or
   * shadow-judge calibration + single human pause, and scopes downstream `--build` strictly to
   * the approved spec passages (while keeping `spec.md` intact on disk).
   */
  private async reviewAndScopeSpec(
    spec: string,
  ): Promise<{ status: "paused" } | { status: "empty" } | { status: "ready"; buildSpec: string }> {
    const repoDir = this.state.sourceDir || process.cwd();
    const ledger = await loadTasteLedger(repoDir);
    const tasteHistory = formatTasteForPrompt(ledger);

    let existingValid = false;
    if (await this.folder.exists("proposals.json")) {
      try {
        const rawCheck = JSON.parse(await this.folder.read("proposals.json")) as ProposalsArtifact;
        existingValid = Array.isArray(rawCheck.proposals)
          && rawCheck.proposals.length > 0
          && rawCheck.proposals.every(item => typeof item.specExcerpt === "string" && item.specExcerpt.trim().length > 0);
      } catch {
        existingValid = false;
      }
    }

    if (!existingValid) {
      this.state.written.answers = false;
      await this.stage("propose", " (extracting spec items)");
      const itemsId = this.finishId("spec-items");
      const extracted = await this.call({
        id: itemsId,
        kind: "spec-items",
        model: this.stageModel("propose", 0),
        thinking: this.stageThinking("propose"),
        prompt: buildPrompt({
          kind: "spec-items",
          intent: this.intent,
          spec,
          tasteHistory,
        }),
        parse: text => parseResponse("spec-items", text),
      });
      if (!extracted.ok) throw new FatalError(`Extracting spec review items failed: ${extracted.error}`, [itemsId]);

      const proposals = extracted.value.proposals;
      const proposalsText = formatProposalsMarkdown(proposals);
      const proposalIds = proposals.map(item => item.id);
      const autoMode = this.settings.autoApprove.length > 0 || this.settings.noAsk;
      const judgeId = this.finishId("taste-judge");

      if (autoMode) {
        const allowedSizes = this.settings.autoApprove.length ? this.settings.autoApprove : ["small", "medium"] as const;
        const judged = await this.call({
          id: judgeId,
          kind: "taste-judge",
          model: this.stageModel("propose", 1, this.settings.judgeModel ?? this.settings.model),
          thinking: this.stageThinking("propose"),
          prompt: buildPrompt({
            kind: "taste-judge",
            intent: this.intent,
            context: this.context,
            tasteHistory,
            proposalsText,
            proposalIds,
            allowedAutoSizes: [...allowedSizes],
            maxApprove: this.settings.maxApprove,
          }),
          parse: text => parseResponse("taste-judge", text, { proposalIds }),
        });
        if (!judged.ok) throw new FatalError(`Auto-judge failed: ${judged.error}`, [judgeId]);

        const allowedSet = new Set<string>(allowedSizes);
        const byId = new Map(proposals.map(item => [item.id, item]));
        let approvedSoFar = 0;
        const decisions: ProposalDecisionItem[] = judged.value.decisions.map(item => {
          const prop = byId.get(item.id);
          if (!prop) return { id: item.id, verdict: "defer", reason: item.reason, source: "auto-judge" };
          if (item.verdict === "approve" && !allowedSet.has(prop.size)) {
            return { id: item.id, verdict: "defer", reason: `Held for human review outside --auto-approve (${allowedSizes.join(",")})`, source: "auto-judge" };
          }
          if (item.verdict === "approve" && approvedSoFar >= this.settings.maxApprove) {
            return { id: item.id, verdict: "defer", reason: `Deferred past --max-approve ${this.settings.maxApprove} cap`, source: "auto-judge" };
          }
          if (item.verdict === "approve") approvedSoFar++;
          return { id: item.id, verdict: item.verdict, reason: item.reason, source: "auto-judge" };
        });

        const nowIso = new Date().toISOString();
        const ledgerEntries: TasteDecision[] = decisions.flatMap(dec => {
          const prop = byId.get(dec.id);
          if (!prop) return [];
          return [{
            runId: this.state.id,
            at: nowIso,
            proposalId: prop.id,
            title: prop.title,
            summary: prop.summary,
            size: prop.size,
            kind: prop.kind,
            verdict: dec.verdict,
            reason: dec.reason,
            source: "auto-judge" as const,
          }];
        });
        await appendTasteDecisions(repoDir, ledgerEntries);

        const artifact: ProposalsArtifact = {
          proposals,
          tasteHistoryCount: ledger.length,
          decisions,
        };
        await this.folder.write("proposals.md", proposalsText);
        await this.folder.write("proposals.json", JSON.stringify(artifact, null, 2));
        this.state.proposalSummary = {
          total: proposals.length,
          approved: decisions.filter(d => d.verdict === "approve").map(d => d.id),
          rejected: decisions.filter(d => d.verdict === "reject").map(d => d.id),
          deferred: decisions.filter(d => d.verdict === "defer").map(d => d.id),
          autoApproved: true,
        };
        this.state.written.answers = true;
        this.consumePending();
        await this.run.save();
      } else {
        let shadowPredictions: ProposalsArtifact["shadowPredictions"];
        if (ledger.length >= MIN_SHADOW_CALIBRATION_ENTRIES) {
          const shadow = await this.call({
            id: judgeId,
            kind: "taste-judge",
            model: this.settings.judgeModel ?? this.settings.model,
            prompt: buildPrompt({
              kind: "taste-judge",
              intent: this.intent,
              context: this.context,
              tasteHistory,
              proposalsText,
              proposalIds,
            }),
            parse: text => parseResponse("taste-judge", text, { proposalIds }),
          });
          if (shadow.ok) {
            shadowPredictions = shadow.value.decisions;
          }
        }
        const artifact: ProposalsArtifact = {
          proposals,
          tasteHistoryCount: ledger.length,
          ...(shadowPredictions ? { shadowPredictions } : {}),
        };
        await this.folder.write("proposals.md", formatProposalsMarkdown(proposals, shadowPredictions));
        await this.folder.write("proposals.json", JSON.stringify(artifact, null, 2));
        this.consumePending();
        await this.run.save();
      }
    }

    if (!this.state.written.answers) return { status: "paused" };

    const rawArtifact = await this.folder.read("proposals.json");
    const artifact = JSON.parse(rawArtifact) as ProposalsArtifact;
    const decisions = artifact.decisions ?? [];
    const approvedIds = new Set(decisions.filter(item => item.verdict === "approve").map(item => item.id));
    const approved = artifact.proposals.filter(item => approvedIds.has(item.id));
    const rejectedCount = decisions.filter(item => item.verdict === "reject").length;
    const deferredCount = decisions.filter(item => item.verdict === "defer").length;
    const cal = artifact.calibrationMatch;
    const calNote = cal ? ` Shadow judge matched ${cal.matched}/${cal.total} (${Math.round(cal.rate * 100)}%) of your calls.` : "";
    this.proposeReport = `${approved.length} approved (${approved.map(item => item.id).join(", ") || "none"}), ${rejectedCount} rejected, ${deferredCount} deferred out of ${artifact.proposals.length}.${calNote}`;

    if (!this.state.written.effects.includes("proposals-decided")) {
      await this.decide(
        "Proposal selection",
        [
          `Selected ${approved.length} of ${artifact.proposals.length} spec items (${rejectedCount} rejected, ${deferredCount} deferred).${calNote}`,
          ...decisions
            .filter(item => item.verdict === "approve" || item.verdict === "reject")
            .map(item => `- ${item.id} [${item.verdict}] (${item.source}): ${item.reason || "no reason recorded"}`),
        ],
        `${approved.length} approved`,
      );
      this.state.written.effects.push("proposals-decided");
      await this.run.save();
    }

    if (!approved.length) {
      return { status: "empty" };
    }
    return { status: "ready", buildSpec: buildApprovedScope(approved) };
  }

  /**
   * Worktree Builder (--build). Slices `spec.md` into file-disjoint work units, executes sub-agents
   * in isolated `git worktree` branches, merges clean slices sequentially, runs `--verify-cmd` and
   * optional `--e2e-cmd` (with 1 repair pass), and fast-forwards the repo only when verification passes.
   */
  private async worktreeBuild(spec: string): Promise<void> {
    if (!this.settings.build) return;
    if (this.state.written.effects.includes("build-applied")) {
      const summary = this.state.buildSummary;
      if (summary) {
        this.buildReport = `${summary.mergedCount}/${summary.slicesTotal} slices merged; verified=${summary.verified}${summary.commit ? ` (commit ${summary.commit})` : ""}${summary.rolledBack ? " [rolled back on failed verification]" : ""}.`;
      }
      return;
    }
    const repoDir = this.state.sourceDir || process.cwd();
    const { files: repoFiles } = await listRepoFiles(repoDir, undefined, 250);
    // omp and openai agents read through tools confined to the worktree, which map this name; the others read the folder itself.
    const referenceDir = await this.folder.exists(SITE_REFERENCE_DIR) ? this.folder.file(SITE_REFERENCE_DIR) : undefined;
    const toolsMapReference = this.settings.backend === undefined || this.settings.backend === "omp" || this.settings.backend === "openai";
    const reference = referenceDir ? { referenceDir } : {};
    const buildBrief = {
      spec, agentsMap: this.agentsMapText,
      websiteReference: this.context.find(item => item.name === WEBSITE_REFERENCE_FILE)?.text,
      ...(referenceDir ? { referencePath: toolsMapReference ? SITE_REFERENCE_DIR : referenceDir } : {}),
    };
    await this.stage("build", " (planning slices)");
    const planId = this.finishId("build-plan");
    const plan = await this.call({
      id: planId,
      kind: "build-plan",
      model: this.stageModel("build", 0),
      thinking: this.stageThinking("build"),
      prompt: buildPrompt({
        kind: "build-plan",
        ...buildBrief,
        repoFiles,
      }),
      parse: text => parseResponse("build-plan", text),
    });
    if (!plan.ok) throw new FatalError(`Planning build slices failed: ${plan.error}`, [planId]);

    const timeoutMs = durationMs(this.settings.callTimeout);
    const syncedAgentsDoc = this.settings.syncAgents ? await this.folder.readOptional("context/agents.md") : undefined;
    const shared = {
      repoDir,
      timeoutMs,
      ...(this.settings.verifyCmd ? { verifyCmd: this.settings.verifyCmd } : {}),
      ...(this.settings.e2eCmd ? { e2eCmd: this.settings.e2eCmd } : {}),
      onVerifyStage: async () => { await this.stage("verify", this.settings.e2eCmd ? " (verify + E2E)" : " (verify)"); },
      runConflictFix: async (slice: BuildSlice, integrationDir: string, conflictFiles: string[], gitDiff: string) => {
        const res = await this.call({
          id: this.finishId(`build-conflict-${slice.id}`), kind: "build-fix" as const,
          model: this.stageModel("build", 0), thinking: this.stageThinking("build"),
          system: BUILD_SYSTEM_PROMPT, tools: "build" as const, workDir: integrationDir, ...reference,
          prompt: buildPrompt({ kind: "build-fix" as const, ...buildBrief, slice, conflictFiles, conflictDiff: gitDiff }),
          parse: text => parseResponse("build-fix", text),
        });
        return res.ok ? { ok: true as const, summary: res.value.summary } : { ok: false as const, error: res.error };
      },
      runVerifyFix: async (integrationDir: string, failureReport: string) => {
        const res = await this.call({
          id: this.finishId("build-verify-fix"), kind: "build-fix" as const,
          model: this.stageModel("build", 0), thinking: this.stageThinking("build"),
          system: BUILD_SYSTEM_PROMPT, tools: "build" as const, workDir: integrationDir, ...reference,
          prompt: buildPrompt({ kind: "build-fix" as const, ...buildBrief, failureReport }),
          parse: text => parseResponse("build-fix", text),
        });
        return res.ok ? { ok: true as const, summary: res.value.summary } : { ok: false as const, error: res.error };
      },
    };
    const checkpoint = fileWorktreeCheckpoint(this.folder.file("build-checkpoint.json"));
    const savedCheckpoint = await checkpoint.read();
    const summary = await executeWorktreeBuild({
      ...shared,
      runId: this.state.id,
      slices: plan.value.slices,
      ...(syncedAgentsDoc ? { syncedAgentsDoc } : {}),
      maxParallel: this.stageLimit("build"),
      checkpoint,
      log: line => this.ui.log(line),
      runSlice: async (slice, worktreeDir) => {
        const sliceIndex = Math.max(0, plan.value.slices.findIndex(item => item.id === slice.id));
        const res = await this.call({
          id: this.finishId(`build-${slice.id}`), kind: "build-slice",
          model: this.stageModel("build", sliceIndex), thinking: this.stageThinking("build"),
          system: BUILD_SYSTEM_PROMPT, tools: "build", workDir: worktreeDir, ...reference,
          prompt: buildPrompt({ kind: "build-slice", ...buildBrief, slice }),
          parse: text => parseResponse("build-slice", text),
        });
        return res.ok ? { ok: true, summary: res.value.summary } : { ok: false, error: res.error };
      },
      resume: savedCheckpoint,
    });

    const buildDoc = [
      "# Worktree Build & Verification",
      "",
      `- Waves: ${summary.waves.map((wave, i) => `W${i + 1} [${wave.join(", ")}]`).join(" → ") || "none"}`,
      `- Slices merged: ${summary.mergedCount} of ${summary.slices.length}`,
      `- Verified: ${summary.verified ? "yes" : "no"}${summary.rolledBack ? " (rolled back cleanly)" : ""}`,
      ...(summary.e2eVerified !== undefined ? [`- E2E verified: ${summary.e2eVerified ? "yes" : "no"}`] : []),
      ...(summary.integrationCommit ? [`- Commit: ${summary.integrationCommit} (${summary.appliedToRepo ? "applied to repository" : `saved on branch ${summary.integrationBranch ?? ""}`})`] : []),
      "",
      "## Slice outcomes",
      ...summary.slices.map(item => `- **${item.id}** (${item.title}): \`${item.status}\`${item.commit ? ` @ ${item.commit}` : ""}${item.filesChanged.length ? ` — files: ${item.filesChanged.join(", ")}` : ""}${item.note ? ` — ${oneLine(item.note)}` : ""}`),
      ...(summary.verifyOutput ? ["", "## Verify output", "```", summary.verifyOutput.slice(-6000), "```"] : []),
      ...(summary.e2eOutput ? ["", "## E2E output", "```", summary.e2eOutput.slice(-6000), "```"] : []),
      "",
    ].join("\n");
    await this.folder.write("build.md", buildDoc);

    this.state.buildSummary = {
      slicesTotal: summary.slices.length,
      mergedCount: summary.mergedCount,
      verified: summary.verified,
      appliedToRepo: summary.appliedToRepo,
      ...(summary.integrationCommit ? { commit: summary.integrationCommit } : {}),
      ...(summary.integrationBranch ? { branch: summary.integrationBranch } : {}),
      ...(summary.rolledBack ? { rolledBack: true } : {}),
    };
    const locationNote = summary.rolledBack
      ? "rolled back because verification failed"
      : summary.appliedToRepo
        ? `fast-forwarded repository to ${summary.integrationCommit ?? "HEAD"}`
        : summary.integrationBranch
          ? `preserved on branch ${summary.integrationBranch} (working tree had local edits)`
          : "no code changes produced";
    this.buildReport = `${summary.mergedCount}/${summary.slices.length} slices merged (${locationNote}).`;
    const failedSlices = summary.slices.filter(item => item.status === "failed");
    if (failedSlices.length) {
      const failedSet = new Set(this.state.calls.failed);
      this.pendingCalls = this.pendingCalls.filter(id => !failedSet.has(id));
      this.consumePending();
      await this.run.save();
      throw new FatalError(
        `Worktree build failed on ${failedSlices.map(item => item.id).join(", ")}. Switch the build model or fix credentials, then continue.`,
        this.state.calls.failed.filter(id => id.startsWith("build-")),
      );
    }
    await this.decide(
      "Worktree build",
      [
        `Planned ${summary.slices.length} ${summary.slices.length === 1 ? "slice" : "slices"} across ${summary.waves.length} ${summary.waves.length === 1 ? "wave" : "waves"}.`,
        ...summary.slices.map(item => `- ${item.id} [${item.status}]: ${item.title}${item.filesChanged.length ? ` (${item.filesChanged.join(", ")})` : ""}`),
        `Result: ${this.buildReport}`,
      ],
      this.buildReport,
    );
    if (summary.verified && (summary.appliedToRepo || summary.mergedCount === 0)) this.state.written.effects.push("build-applied");
    await this.run.save();
  }

  /**
   * Un-mutate. Polishes idea.md in place using the edit tool before any later
   * step reads it. The original stays beside it as idea.original.md; context files
   * are never mutated.
   */
  private async unmutate(rawIdea: string): Promise<void> {
    await this.folder.writeOnce("idea.original.md", rawIdea);
    const editSeed: EditSeedFile[] = [{ path: "idea.md", text: rawIdea }];
    this.unmutateFiles = 1;
    if (this.state.written.effects.includes("un-mutate-applied")) {
      this.idea = await this.folder.read("idea.md");
      this.unmutateEdited = this.idea !== rawIdea ? 1 : 0;
      return;
    }
    const prompt = buildPrompt({ kind: "un-mutate", idea: rawIdea, files: ["idea.md"] });
    if (prompt.length > this.settings.maxPromptChars) {
      throw new FatalError(`The input material is longer than --max-prompt-chars (${this.settings.maxPromptChars}). Raise the limit.`);
    }
    await this.stage("un-mutate", " (1 call)");
    const workDir = await mkdtemp(join(tmpdir(), "bruteforce-spec-un-mutate-work-"));
    try {
      const result = await this.call({
        id: "un-mutate", kind: "un-mutate", model: UNMUTATE_MODEL, system: UNMUTATE_SYSTEM_PROMPT,
        tools: "edit", workDir, editSeed, prompt, parse: text => parseResponse("un-mutate", text),
      });
      if (!result.ok) throw new FatalError(`Preparing the input failed: ${result.error}`, ["un-mutate"]);
      let editedIdea = rawIdea;
      try {
        const text = await readFile(join(workDir, "idea.md"), "utf8");
        if (text.trim()) editedIdea = text;
      } catch { /* keep rawIdea */ }
      const edited = editedIdea !== rawIdea;
      await this.folder.write("idea.md", editedIdea);
      this.idea = editedIdea;
      this.unmutateEdited = edited ? 1 : 0;
      this.state.written.effects.push("un-mutate-applied");
      await this.run.save();
      const lines = [
        edited
          ? "Edited idea.md in place before any later step read it. The original stays beside it as idea.original.md."
          : "Reviewed idea.md; no changes were needed. The original stays beside it as idea.original.md.",
        `Agent note: ${oneLine(result.value.summary)}`,
      ];
      // Logged for the dashboard only: no J- id, so it never joins the decisions later prompts see or shifts their
      // numbering, and no summary, which would surface as state.lastDecision.
      await this.folder.append("decisions.md", `### Un-mutate\n\n${lines.join("\n")}\n\n`);
      this.consumePending();
      await this.run.save();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  /**
   * --brainstorm: a "Chat more" reply the user saved as "From the user, brainstorm N" gets one call that plays back
   * what it now understands, lays out approaches and asks the next batch; the run then pauses for the user again.
   */
  private async brainstormRound(): Promise<void> {
    const intent = await this.folder.read("intent.md");
    const { asked, replied } = brainstormProgress(intent);
    if (replied < asked) return;
    const round = asked + 1;
    const id = `brainstorm-${round}`;
    await this.stage("intent", ` (brainstorm round ${round})`);
    const result = await this.call({ id, kind: "brainstorm", model: this.stageModel("intent"), thinking: this.stageThinking("intent"),
      prompt: buildPrompt({ kind: "brainstorm", idea: this.idea, intent, context: this.context, round }), parse: text => parseResponse("brainstorm", text) });
    if (!result.ok) throw new FatalError(`Brainstorm round ${round} failed: ${result.error}`, [id]);
    // Its ## headings become ### so intent.md keeps one ## section per round.
    await this.folder.appendText("intent.md", `\n## ${BRAINSTORM_ROUND_HEADING} ${round}\n\n${result.value.text.trim().replace(/^#{1,2} /gm, "### ")}\n`);
  }

  private async prepareMemory(): Promise<"paused" | "ready"> {
    const repoDir = this.state.sourceDir || process.cwd();
    const store = await loadMemoryStore(repoDir);
    const checkMode = this.settings.memoryCheck;
    const selectionMode = this.settings.memoryMode;

    let artifact: MemoryCheckArtifact | undefined;
    const existingRaw = await this.folder.readOptional("memory-check.json");
    if (existingRaw) {
      try {
        artifact = JSON.parse(existingRaw) as MemoryCheckArtifact;
      } catch {
        artifact = undefined;
      }
    }

    if (!artifact) {
      await this.stage("memory", selectionMode === "search" ? " (searching & checking preferences)" : " (checking preferences)");
      let selected: MemoryEntry[];
      if (selectionMode === "all") {
        selected = [...store.entries];
      } else if (selectionMode === "search") {
        if (!store.entries.length) {
          selected = [];
        } else {
          const searchRes = await this.call({
            id: "memory-search",
            kind: "memory-search",
            model: this.stageModel("memory"),
            thinking: this.stageThinking("memory"),
            prompt: buildPrompt({
              kind: "memory-search",
              idea: this.idea,
              memoryEntries: store.entries.map(item => ({ id: item.id, category: item.category, text: item.text })),
            }),
            parse: text => parseResponse("memory-search", text, { memoryIds: store.entries.map(item => item.id) }),
          });
          if (searchRes.ok) {
            const picked = new Set(searchRes.value.entryIds);
            selected = store.entries.filter(item => picked.has(item.id));
          } else {
            selected = selectEntriesByCategories(store, this.settings.memoryCategories, repoDir);
          }
        }
      } else {
        selected = selectEntriesByCategories(store, this.settings.memoryCategories, repoDir);
      }

      let summary = `Loaded ${selected.length} preference ${selected.length === 1 ? "memory" : "memories"} (${selectionMode}).`;
      let contradictions: MemoryContradictionItem[] = [];
      if (checkMode !== "off" && selected.length > 0) {
        const checkRes = await this.call({
          id: "memory-check",
          kind: "memory-check",
          model: this.stageModel("memory"),
          thinking: this.stageThinking("memory"),
          prompt: buildPrompt({
            kind: "memory-check",
            idea: this.idea,
            memoryEntries: selected.map(item => ({ id: item.id, category: item.category, text: item.text })),
          }),
          parse: text => parseResponse("memory-check", text, { memoryIds: selected.map(item => item.id) }),
        });
        if (checkRes.ok) {
          summary = checkRes.value.summary;
          const byId = new Map(selected.map(item => [item.id, item]));
          contradictions = checkRes.value.contradictions.flatMap(item => {
            const entry = byId.get(item.entryId);
            return entry
              ? [{
                  entryId: entry.id,
                  category: entry.category,
                  memoryText: entry.text,
                  promptConflict: item.promptConflict,
                  reason: item.reason,
                }]
              : [];
          });
        }
      }

      const needsUserPause =
        (checkMode === "confirm" && contradictions.length > 0)
        || checkMode === "confirm-always";
      const autoSuppressed = checkMode === "auto" ? contradictions.map(item => item.entryId) : [];
      artifact = {
        mode: checkMode,
        selectionMode,
        selectedEntryIds: selected.map(item => item.id),
        summary,
        contradictions,
        ...(!needsUserPause
          ? {
              suppressedEntryIds: autoSuppressed,
              confirmedBy: checkMode === "auto" && contradictions.length > 0 ? ("auto" as const) : ("none" as const),
            }
          : {}),
      };
      await this.folder.write("memory-check.json", `${JSON.stringify(artifact, null, 2)}\n`);
      if (!needsUserPause) {
        this.state.written.memoryAnswers = true;
      }
      this.consumePending();
      await this.run.save();
    }

    if (!this.state.written.memoryAnswers) {
      return "paused";
    }

    const suppressed = new Set(artifact.suppressedEntryIds ?? []);
    const selectedSet = new Set(artifact.selectedEntryIds);
    const activeEntries = store.entries.filter(item => selectedSet.has(item.id) && !suppressed.has(item.id));
    const formatted = formatInjectedMemoryContext(store, activeEntries, selectionMode);
    if (formatted && !this.context.some(item => item.name === "memory.md")) {
      const target = `context/${this.state.context.length + 1}-memory.md`;
      if (!this.state.context.some(item => item.name === "memory.md")) {
        await this.folder.writeOnce(target, formatted);
        this.state.context.push({ name: "memory.md", file: target });
      }
      this.context.push({ name: "memory.md", text: formatted });
    }
    this.state.memorySummary = {
      selectionMode,
      injectedCount: activeEntries.length,
      contradictionsFound: artifact.contradictions.length,
      suppressedCount: suppressed.size,
      reviewMode: this.settings.memoryReview,
      ...(this.state.memorySummary?.curatedOpsCount !== undefined ? { curatedOpsCount: this.state.memorySummary.curatedOpsCount } : {}),
      ...(this.state.memorySummary?.proposalId ? { proposalId: this.state.memorySummary.proposalId } : {}),
    };
    this.memoryReport = `${activeEntries.length} preferences injected (${selectionMode}${suppressed.size ? `, ${suppressed.size} suppressed in favor of prompt` : ""}).`;
    if (!this.state.written.effects.includes("memory-injected")) {
      await this.decide("Preference memory", [
        artifact.summary,
        `Injected ${activeEntries.length} ${activeEntries.length === 1 ? "preference" : "preferences"}; suppressed ${suppressed.size}.`,
      ], `${activeEntries.length} preferences active`);
      this.state.written.effects.push("memory-injected");
      await this.run.save();
    }
    return "ready";
  }

  private async curateRunMemory(): Promise<void> {
    if (!this.settings.memory || this.state.written.effects.includes("memory-curated")) return;
    const repoDir = this.state.sourceDir || process.cwd();
    const store = await loadMemoryStore(repoDir);
    const projCat = projectCategoryForRepo(repoDir);

    let approvalFeedback = "";
    if (this.settings.propose && this.settings.learnProposals) {
      const propRaw = await this.folder.readOptional("proposals.json");
      if (propRaw) {
        try {
          const parsed = JSON.parse(propRaw) as ProposalsArtifact;
          const lines = (parsed.decisions ?? [])
            .filter(item => item.source === "user" && item.reason && item.reason !== "Not selected in this batch")
            .map(item => `${item.id} [${item.verdict}]: ${item.reason}`);
          if (parsed.extraNotes?.trim()) lines.unshift(`Overall feedback on the 15 ideas: ${parsed.extraNotes.trim()}`);
          approvalFeedback = lines.join("\n");
        } catch {
          approvalFeedback = "";
        }
      }
    }

    const curateId = this.finishId("memory-curate");
    const res = await this.call({
      id: curateId,
      kind: "memory-curate",
      model: this.stageModel("memory"),
      thinking: this.stageThinking("memory"),
      prompt: buildPrompt({
        kind: "memory-curate",
        curateSource: approvalFeedback ? "proposal-feedback" : "prompt-morph",
        idea: this.idea,
        ...(approvalFeedback ? { userFeedback: approvalFeedback } : {}),
        memoryCatalog: formatMemoriesForCatalog(store),
        projectCategoryId: projCat.id,
      }),
      parse: text => parseResponse("memory-curate", text),
    });

    if (res.ok) {
      const validOps = normalizeCuratedOps(res.value.operations, store.entries, projCat.id);
      if (validOps.length > 0) {
        if (this.settings.memoryReview === "auto") {
          const applied = applyMemoryDiffOps(store, validOps, approvalFeedback ? "proposal-feedback" : "prompt-morph", repoDir);
          if (applied.appliedCount > 0) {
            await saveMemoryStore(applied.store, `run-${this.state.id}`, process.env);
          }
          if (this.state.memorySummary) {
            this.state.memorySummary.curatedOpsCount = applied.appliedCount;
          }
        } else {
          const proposal = await stagePendingMemoryProposal({
            source: approvalFeedback ? "proposal-feedback" : "prompt-morph",
            runId: this.state.id,
            runName: this.state.shortName,
            summary: res.value.summary,
            operations: validOps,
          });
          if (this.state.memorySummary) {
            this.state.memorySummary.curatedOpsCount = validOps.length;
            this.state.memorySummary.proposalId = proposal.id;
          }
        }
      }
    }
    this.state.written.effects.push("memory-curated");
    await this.run.save();
  }

  private async completeRun(): Promise<"completed"> {
    await this.curateRunMemory();
    if (this.settings.neverAgain && !this.state.neverAgain) {
      const stagedId = this.state.memorySummary?.proposalId;
      this.state.neverAgain = {
        asked: true,
        status: stagedId ? "proposed" : "pending",
        ...(stagedId ? { proposalId: stagedId } : {}),
      };
    }
    await this.stage("done");
    this.state.report = this.composeFinalReport();
    await this.folder.write("report.md", this.state.report);
    return "completed";
  }

  async execute(): Promise<"paused" | "completed"> {
    // The seed is ironed in place; the raw material sits beside it as *.original. A resume must shape
    // the original again, not the already shaped text.
    const idea = await this.folder.readOptional("idea.original.md") ?? await this.folder.read("idea.md");
    this.context = await Promise.all(this.state.context.map(async item => ({
      name: item.name,
      text: await this.folder.readOptional(`${item.file}.original`) ?? await this.folder.read(item.file),
    })));
    await this.restoreState();
    await this.caller.reopen(this.state.retryOnResume);
    this.state.retryOnResume = [];
    const unfinishedBuild = hasUnfinishedBuild(this.state);
    if (unfinishedBuild) {
      for (const id of this.state.calls.failed) {
        if (id.startsWith("build-")) {
          this.consumed.delete(id);
          this.state.written.effects = this.state.written.effects.filter(effect => effect !== `consumed:${id}`);
        }
      }
    } else if (this.state.written.effects.includes("reached:done") && await this.folder.exists("report.md")) {
      return this.completeRun();
    }
    if (this.state.calls.started.length === 0) {
      for (const model of this.models()) await this.caller.probe(model);
    } else {
      const upcoming = upcomingStages(this.state, []);
      const resumeModels = [...new Set(upcoming.flatMap(stage => {
        const custom = this.settings.stageModels[stage];
        return custom?.length ? [...custom] : [this.stageModel(stage, 0)];
      }))];
      for (const model of resumeModels) await this.caller.probe(model);
    }
    if (this.settings.autoScan) await this.contextScan(idea);
    if (this.settings.deepScan) await this.deepScan(idea);
    if (this.settings.noHedge) await this.unmutate(idea);
    else this.idea = idea;
    if (this.settings.memory) {
      const memOutcome = await this.prepareMemory();
      if (memOutcome === "paused") return "paused";
    }
    if (this.settings.propose) {
      const repoDir = this.state.sourceDir || process.cwd();
      const ledger = await loadTasteLedger(repoDir);
      if (ledger.length && !this.context.some(item => item.name === "taste-ledger.md")) {
        this.context.push({ name: "taste-ledger.md", text: formatTasteForPrompt(ledger) });
      }
    }
    await this.stage("intent", " (1 call)");
    // A spec taken from --spec-from was already agreed; asking what the user means would hold up a run that only builds it.
    const pauses = !this.settings.propose && !this.settings.noAsk && !this.settings.specFrom;
    const intent = await this.call({ id: "intent", kind: "intent", model: this.stageModel("intent"), thinking: this.stageThinking("intent"),
      prompt: buildPrompt({ kind: "intent", idea: this.idea, context: this.context, brainstorm: pauses && this.settings.brainstorm }), parse: text => parseResponse("intent", text) });
    if (!intent.ok) throw new FatalError(`The intent step failed: ${intent.error}`, ["intent"]);
    await this.folder.writeOnce("intent.md", `${intent.value.text.trim()}\n`);
    // In --propose mode, skip pausing on generic intent questions so the single human pause happens after spec.md is written.
    if (pauses && !this.state.written.answers) {
      if (this.settings.brainstorm) await this.brainstormRound();
      return "paused";
    }
    this.intent = await this.folder.read("intent.md");

    await this.applyFollowUps();
    if (this.settings.researchOnly) return this.researchRun();

    const savedPlan = this.state.specPlan?.pass === this.pass && this.state.written.spec > 0 && await this.folder.exists("spec.md");
    if (!savedPlan) {
      if (this.settings.specFrom) {
        // The spec was planned, checked and reviewed by the run that wrote it; this run only builds it.
        const path = resolve(this.state.sourceDir || process.cwd(), this.settings.specFrom);
        const text = await readFile(path, "utf8").catch(() => undefined);
        if (!text?.trim()) throw new FatalError(`--spec-from ${this.settings.specFrom} is missing or empty, so there is no spec to build.`);
        await this.stage("compress", " (spec taken from --spec-from)");
        await this.writeSpec(1, text);
        await this.decide("Spec taken over", [`Result: spec.md is a copy of ${path}; this run planned nothing of its own.`], "spec taken from --spec-from");
      } else if (this.settings.quickSpec) {
        const repoDir = this.state.sourceDir || process.cwd();
        const ledger = this.settings.propose ? await loadTasteLedger(repoDir) : [];
        await this.stage("compress", " (quick spec)");
        const quickId = this.finishId("quick-spec");
        const quick = await this.call({
          id: quickId,
          kind: "quick-spec",
          model: this.stageModel("write"),
          thinking: this.stageThinking("write"),
          prompt: buildPrompt({
            kind: "quick-spec",
            idea: this.idea,
            intent: this.intent,
            context: this.context,
            ...(ledger.length ? { tasteHistory: formatTasteForPrompt(ledger) } : {}),
          }),
          parse: text => parseResponse("quick-spec", text),
        });
        if (!quick.ok) throw new FatalError(`Writing quick spec failed: ${quick.error}`, [quickId]);
        await this.writeSpec(1, quick.value.spec);
        await this.freshReview(quick.value.spec);
      } else {
        const standings = await this.blindSeedsAndJudge();
        await this.loopback(standings);
        await this.webResearch(standings);
        await this.angleChecks();
        await this.challengeRounds();
        await this.driftCheck();
        const spec = await this.compressAndCover();
        await this.freshReview(spec);
      }
      this.state.specPlan = { pass: this.pass, report: this.report() };
      await this.run.save();
    }

    const finalSpec = await this.folder.read("spec.md");
    let buildInputSpec = finalSpec;
    if (this.settings.propose) {
      const propOutcome = await this.reviewAndScopeSpec(finalSpec);
      if (propOutcome.status === "paused") return "paused";
      if (propOutcome.status === "empty") {
        return this.completeRun();
      }
      buildInputSpec = propOutcome.buildSpec;
    }

    await this.worktreeBuild(buildInputSpec);
    return this.completeRun();
  }

  /**
   * Turns each follow-up the user gave into a must note and a decision, once. The note is unmerged, so the next
   * round's merge works it into the champion, and compress must cite it in the spec.
   */
  private async applyFollowUps(): Promise<void> {
    for (const followUp of this.state.followUps ?? []) {
      const marker = `followup:${followUp.n}`;
      if (this.state.written.effects.includes(marker)) continue;
      const lines = [`After round ${followUp.afterRound}${followUp.pass > 1 ? `, reopening the rounds for finishing pass ${followUp.pass}` : ""}.`];
      if (followUp.text) {
        const note = await this.addNote("must", `follow-up ${followUp.n} from the user`, followUp.text);
        lines.push(`From the user, word for word in intent.md: ${oneLine(followUp.text)}`, `Logged as ${note.id} [must]; the next round's merge works it into the champion.`);
      }
      lines.push(followUp.rounds ? `Up to ${followUp.rounds} more rounds (--max-rounds is now ${this.settings.maxRounds}).` : "No extra rounds; the run goes on within its limits.");
      await this.decide(`Follow-up ${followUp.n}`, lines, followUp.text ? `follow-up ${followUp.n} logged` : `${followUp.rounds} more rounds`);
      this.state.written.effects.push(marker);
      await this.run.save();
    }
  }

  /**
   * A research-only run (--research-only). Blind agents write research briefs; web-research agents answer them in
   * layers, each later layer verifying and filling gaps in what the earlier ones found; judges rate how well the
   * findings are supported; one call writes research-report.md. No champion, no spec and no build.
   */
  private async researchRun(): Promise<"completed"> {
    const seedIds = Array.from({ length: this.settings.blindSeeds }, (_, i) => `rseed-${pad(i + 1)}`);
    await this.stage("blind-seeds", ` (${seedIds.length} research briefs)`);
    const seeded = await settleParallel(seedIds, this.stageLimit("seeds"), (id, i) => this.call({
      id, kind: "research-seed", model: this.stageModel("seeds", i), thinking: this.stageThinking("seeds"), parse: text => parseResponse("research-seed", text),
      prompt: buildPrompt({ kind: "research-seed", idea: this.idea, intent: this.intent, context: this.context, personality: this.personality(i) }),
    }));
    const briefs: string[] = [];
    for (const [i, result] of seeded.entries()) {
      if (!result.ok) continue;
      await this.folder.writeOnce(`seeds/${seedIds[i]}.md`, `${result.text.trim()}\n`);
      briefs.push(`# ${seedIds[i]}\n\n${result.text.trim()}`);
    }
    if (!briefs.length) throw new FatalError("Every research brief failed.", seedIds);
    const briefText = briefs.join("\n\n---\n\n");

    const layers = this.settings.researchLayers ?? DEFAULT_RESEARCH_LAYERS;
    const perLayer = this.settings.webResearchCalls ?? Math.max(1, Math.floor(briefs.length / 2));
    const minRequests = this.settings.webResearchMin ?? 15;
    const thinking = this.stageThinking("research", "low") ?? "low";
    // Findings fill at most half a prompt, so the briefs, the intent and the answer still fit beside them.
    const cap = Math.max(4_000, Math.floor(this.settings.maxPromptChars * 0.5));
    const clip = (text: string): string => text.length > cap ? `${text.slice(0, cap)}\n\n(Cut to fit the prompt; the full reports are in research/.)` : text;
    const found: string[] = [];
    let agents = 0;
    let requests = 0;
    let layersRun = 0;
    for (let layer = 1; layer <= layers; layer++) {
      const ids = Array.from({ length: perLayer }, (_, k) => `research-l${layer}-${pad(k + 1)}`);
      // The first layer is the point of the run. A later one is skipped when a limit leaves no room for it and the report.
      const hit = layer > 1 && !ids.every(id => this.state.calls.started.includes(id)) ? this.limitHit(ids.length, 0, this.settings.judgeVotes + 1) : undefined;
      if (hit) {
        await this.decide(`Web research, layer ${layer}`, [`Result: skipped, ${hit === "call-limit" ? "--max-calls" : "--time-limit"} left no room for it. The report is written from ${layersRun === 1 ? "the first layer" : `${layersRun} layers`}.`]);
        break;
      }
      await this.stage("web-research", ` (layer ${layer} of ${layers}: ${perLayer} ${perLayer === 1 ? "call" : "calls"}, min ${minRequests} web requests each, thinking: ${thinking})`);
      const soFar = clip(found.join("\n\n---\n\n"));
      const results = await settleParallel(ids, this.stageLimit("research"), (id, k) => this.call({
        id, kind: "web-research", model: this.stageModel("research", k), thinking,
        system: WEB_RESEARCH_SYSTEM_PROMPT, tools: "web", minWebRequests: minRequests, parse: text => parseResponse("web-research", text),
        prompt: buildPrompt({
          kind: "web-research", idea: this.idea, intent: this.intent, context: this.context, researchBriefs: briefText,
          layer: { n: layer, of: layers }, findings: soFar, minWebRequests: minRequests,
          // Later layers start one focus further on, so the same agent slot does not re-read its own angle.
          focus: RESEARCH_ONLY_ANGLES[(k + layer - 1) % RESEARCH_ONLY_ANGLES.length],
        }),
      }));
      const lines: string[] = [];
      let worked = 0;
      for (const [k, result] of results.entries()) {
        const id = ids[k]!;
        if (!result.ok) { lines.push(`- ${id} failed: ${oneLine(result.error)}`); continue; }
        worked++;
        const record = await this.caller.record(id);
        const made = (record?.attempts.find(item => item.n === record.final) ?? record?.attempts.at(-1))?.webRequests;
        requests += made ?? 0;
        await this.folder.writeOnce(`research/${id}.md`, `${result.text.trim()}\n`);
        found.push(`# ${id} (layer ${layer})\n\n${result.text.trim()}`);
        lines.push(`- ${id}${made !== undefined ? ` (${made} web requests)` : ""}: investigated ${result.value.questions.length} ${result.value.questions.length === 1 ? "question" : "questions"}, cited ${result.value.sources.length} ${result.value.sources.length === 1 ? "source" : "sources"}.`);
      }
      agents += worked;
      await this.decide(`Web research, layer ${layer}`, [...lines, `Result: ${worked} of ${perLayer} ${perLayer === 1 ? "agent" : "agents"} completed.`], `${worked} of ${perLayer} completed`);
      if (!found.length) throw new FatalError("No web-research call worked, so there is nothing to report.", ids);
      layersRun = layer;
    }
    const findings = clip(found.join("\n\n---\n\n"));

    const judgeIds = Array.from({ length: this.settings.judgeVotes }, (_, j) => `rjudge-${j + 1}`);
    await this.stage("first-judge", ` (${judgeIds.length} ${judgeIds.length === 1 ? "call" : "calls"} rating the findings)`);
    const judged = await settleParallel(judgeIds, this.stageLimit("judges"), (id, j) => this.call({
      id, kind: "research-judge", model: this.stageModel("judges", j), thinking: this.stageThinking("judges"), parse: text => parseResponse("research-judge", text),
      prompt: buildPrompt({ kind: "research-judge", intent: this.intent, context: this.context, researchBriefs: briefText, findings }),
    }));
    const ratings: string[] = [];
    const judgeLines: string[] = [];
    for (const [j, result] of judged.entries()) {
      if (!result.ok) { judgeLines.push(`- Judge ${j + 1} failed: ${oneLine(result.error)}`); continue; }
      await this.folder.writeOnce(`research/${judgeIds[j]}.md`, `${result.text.trim()}\n`);
      ratings.push(`# Judge ${j + 1}\n\n${result.text.trim()}`);
      judgeLines.push(`- Judge ${j + 1} rated the findings.`);
    }
    await this.decide("Research judges", [...judgeLines, ratings.length ? `Result: ${ratings.length} of ${judgeIds.length} ratings go to the report writer.` : "Result: every judge failed; the report is written from the findings alone and says so."],
      `${ratings.length} of ${judgeIds.length} judges rated the findings`);

    await this.stage("compress", " (writing research-report.md)");
    const reportId = this.finishId("research-report");
    const written = await this.call({
      id: reportId, kind: "research-report", model: this.stageModel("write"), thinking: this.stageThinking("write"), parse: text => parseResponse("research-report", text),
      prompt: buildPrompt({
        kind: "research-report", idea: this.idea, intent: this.intent, context: this.context, findings,
        ratings: ratings.length ? ratings.join("\n\n---\n\n") : "No judge rated these findings. Give every claim medium confidence at most and say that the findings were not judged.",
      }),
    });
    if (!written.ok) throw new FatalError(`Writing the research report failed: ${written.error}`, [reportId]);
    await this.folder.write("research-report.md", written.value.report);
    this.researchResult = `${briefs.length} ${briefs.length === 1 ? "brief" : "briefs"}, ${layersRun} of ${layers} research ${layers === 1 ? "layer" : "layers"}, ${agents} research ${agents === 1 ? "agent" : "agents"} (${requests} verified web requests), ${ratings.length} of ${judgeIds.length} judges.`;
    await this.decide("Research report", [`Result: wrote research-report.md from ${this.researchResult}`], "research-report.md written");
    return this.completeRun();
  }

  /** Runs the blind seeds and the first judge, installs champion v1, and returns every seed's standing, best first. */
  private async blindSeedsAndJudge(): Promise<Standing[]> {
    const count = this.settings.blindSeeds;
    await this.stage("blind-seeds", ` (${count} calls)`);
    const ids = Array.from({ length: count }, (_, i) => `seed-${pad(i + 1)}`);
    const results = await settleParallel(ids, this.stageLimit("seeds"), (id, i) => this.call({
      id, kind: "seed", model: this.stageModel("seeds", i), thinking: this.stageThinking("seeds"), parse: text => parseResponse("seed", text),
      prompt: buildPrompt({ kind: "seed", idea: this.idea, intent: this.intent, context: this.context, personality: this.personality(i), lens: this.seedLens(i) }),
    }));
    const seeds: Contender[] = [];
    results.forEach((result, i) => { if (result.ok) seeds.push({ name: ids[i]!, approach: result.value }); });
    if (seeds.length < 3) {
      throw new FatalError(`Only ${seeds.length} blind seeds worked; at least 3 are needed.`, ids.filter((_, i) => !results[i]!.ok));
    }
    for (const seed of seeds) {
      await this.folder.writeOnce(`seeds/${seed.name}.md`, seed.approach.text);
      await this.addDeviations(seed.name, seed.approach.deviations);
    }
    const failedSeeds = ids.filter((_, i) => !results[i]!.ok);

    await this.stage("first-judge", ` (${this.settings.judgeVotes} calls)`);
    const indices = seeds.map((_, i) => i);
    const orders: number[][] = [];
    for (let j = 0; j < this.settings.judgeVotes; j++) {
      const rng = random(`${this.state.id}:judge-${j + 1}`);
      let order = [...indices];
      for (let tries = 0; tries < 20; tries++) {
        order = [...indices];
        for (let i = order.length - 1; i > 0; i--) { const k = Math.floor(rng() * (i + 1)); [order[i], order[k]] = [order[k]!, order[i]!]; }
        if (!orders.some(prev => prev.join() === order.join())) break;
      }
      orders.push(order);
    }
    const labels = seeds.map((_, i) => LETTERS[i]!);
    const judged = await settleParallel(orders, this.stageLimit("judges"), (order, j) => this.call({
      id: `judge-${j + 1}`, kind: "ranking", model: this.stageModel("judges", j), thinking: this.stageThinking("judges"),
      prompt: buildPrompt({ kind: "ranking", intent: this.intent, context: this.context,
        approaches: order.map((seedIndex, position) => ({ label: labels[position]!, text: seeds[seedIndex]!.approach.text })) }),
      parse: text => parseResponse("ranking", text, { labels }),
    }));
    if (!judged.some(item => item.ok)) throw new FatalError("Every first-judge call failed.", orders.map((_, j) => `judge-${j + 1}`));

    const totals = seeds.map(() => 0);
    const firsts = seeds.map(() => 0);
    const lines: string[] = [];
    if (failedSeeds.length) lines.push(`Seeds that failed and were left out: ${failedSeeds.join(", ")}.`);
    judged.forEach((result, j) => {
      const order = orders[j]!;
      const key = order.map((seedIndex, position) => `${labels[position]} = ${seeds[seedIndex]!.name}`).join(", ");
      if (!result.ok) { lines.push(`- Judge ${j + 1} failed: ${oneLine(result.error)}`); return; }
      const ranked = result.value.ranking.map(label => order[labels.indexOf(label)]!);
      ranked.forEach((seedIndex, rank) => { totals[seedIndex]! += rank + 1; });
      firsts[ranked[0]!]!++;
      lines.push(`- Judge ${j + 1} saw ${key}. Ranking: ${ranked.map(i => seeds[i]!.name).join(" > ")}.`, ...result.value.reasons.split("\n").map(line => `  ${line}`));
    });
    const best = Math.min(...totals);
    const tied = indices.filter(i => totals[i] === best).sort((a, b) => firsts[b]! - firsts[a]! || a - b);
    lines.push(`Rank totals (lower is better): ${indices.map(i => `${seeds[i]!.name} ${totals[i]}`).join(", ")}.`);
    let winner = tied[0]!;
    for (const [k, other] of tied.slice(1).entries()) {
      const key = `tie-${k + 1}`;
      if (!this.committed(this.voteIds(key)) && this.limitHit(this.settings.judgeVotes)) {
        lines.push(`Tie with ${seeds[other]!.name} not voted: the call or time limit left no room. ${seeds[winner]!.name} keeps the lead.`);
        continue;
      }
      const outcome = await this.headToHead(key, seeds[winner]!, seeds[other]!, `Tie vote: ${seeds[winner]!.name} against ${seeds[other]!.name}`);
      if (outcome.win) winner = other;
    }
    lines.push(`Champion v1: ${seeds[winner]!.name}.`);
    await this.decide("First judge", lines, `${seeds[winner]!.name} became champion v1`);
    // The first judge installs v1 exactly once. On replay the champion may have
    // advanced past v1; never let this stage bump it again.
    if (!(await this.folder.exists("champion.md"))) await this.installChampion(Win.fromRanking(seeds[winner]!.name), seeds[winner]!);

    const keeps: { source: string; text: string; judge: number }[] = [];
    const judgedChanges: { approach: string; change: JudgedChange }[][] = [];
    judged.forEach((result, j) => {
      if (!result.ok) return;
      const order = orders[j]!;
      const nameOf = (label: string) => seeds[order[labels.indexOf(label)]!]!.name;
      judgedChanges.push(result.value.changes.map(change => ({ approach: change.approach ? nameOf(change.approach) : "an approach the judge did not name", change })));
      if (order[labels.indexOf(result.value.ranking[0]!)] !== winner) return;
      for (const item of result.value.keep) {
        const source = order[labels.indexOf(item.approach)]!;
        if (source !== winner) keeps.push({ source: seeds[source]!.name, text: item.text, judge: j + 1 });
      }
    });
    for (const [j, changes] of judgedChanges.entries()) await this.addJudgedChanges(changes, `first judge ${j + 1}`);
    for (const keep of keeps) await this.addNote("should", `first judge ${keep.judge}, from ${keep.source}`, keep.text);
    for (const i of indices) {
      if (i === winner) continue;
      await this.reject(`[approach] ${seeds[i]!.name} lost the first judge with rank total ${totals[i]} against ${totals[winner]} for ${seeds[winner]!.name}. Summary: ${summaryOf(seeds[i]!.approach)} Judges' reasons: ${this.reasonsFor(i, seeds, orders, judged) || "see decisions.md"}`);
    }
    // The winner leads even when a tie vote put it there; the rest follow their rank totals, then first places.
    const byStanding = [winner, ...indices.filter(i => i !== winner).sort((a, b) => totals[a]! - totals[b]! || firsts[b]! - firsts[a]! || a - b)];
    return byStanding.map((i, place) => ({ seed: seeds[i]!, slot: ids.indexOf(seeds[i]!.name), place: place + 1, feedback: this.reasonsFor(i, seeds, orders, judged, "your approach") }));
  }

  /** Picks each judge's reason lines about one approach, writing `alias` for that judge's letter for it. */
  private reasonsFor(index: number, seeds: Contender[], orders: number[][], judged: CallResult<ResponseMap["ranking"]>[], alias = seeds[index]!.name): string {
    const parts: string[] = [];
    judged.forEach((result, j) => {
      if (!result.ok) return;
      const label = LETTERS[orders[j]!.indexOf(index)]!;
      const lines = result.value.reasons.split("\n");
      const start = lines.findIndex(line => new RegExp(`^\\W*(?:Approach\\s+)?${label}\\b`).test(line));
      if (start === -1) return;
      const own = [lines[start]!];
      for (const line of lines.slice(start + 1)) {
        if (/^\W*(?:Approach\s+)?[A-Z](?:[:.)]|\s+[-:])/.test(line)) break;
        own.push(line);
      }
      parts.push(`judge ${j + 1}: ${oneLine(own.join(" ").replace(new RegExp(`\\b(?:Approach\\s+)?${label}\\b`, "g"), alias))}`);
    });
    return parts.join("; ");
  }

  /**
   * The loopback. The seeds in the top --loopback-top percent of the first judge (always the winner) are asked back
   * on the same model with the same personality and lens, shown their own approach and the judges' reasons about it,
   * and write a contrarian approach that avoids its potential issues. The mind whose first answer landed best is
   * likelier to find a better second one than a fresh call without its ideas. Each answer faces the champion in a
   * blind vote. It runs once: its decision, a skip included, keeps a resume from running it after later stages.
   */
  private async loopback(standings: Standing[]): Promise<void> {
    // Runs made before the loopback existed have no loopbackTop and never get one.
    const share = this.settings.loopbackTop ?? 0;
    if (!share || this.loopbackResult !== undefined) return;
    const top = standings.slice(0, Math.ceil(standings.length * share / 100));
    const ids = top.map(item => `loopback-${item.seed.name}`);
    const prompts = top.map(item => buildPrompt({
      kind: "loopback", idea: this.idea, intent: this.intent, context: this.context, ownApproach: item.seed.approach.text,
      feedback: item.feedback || "None", standing: { place: item.place, total: standings.length },
      personality: this.personality(item.slot), lens: this.seedLens(item.slot),
    }));
    if (!this.committed(ids)) {
      const hit = this.limitHit(ids.length);
      const why = hit === "call-limit" ? "--max-calls left no room" : hit === "time-limit" ? "--time-limit left no room"
        : prompts.some(prompt => prompt.length > this.settings.maxPromptChars) ? "a prompt was over --max-prompt-chars" : undefined;
      if (why) {
        this.loopbackResult = `skipped, ${why}.`;
        await this.decide("Loopback", [`Result: ${this.loopbackResult}`]);
        return;
      }
    }
    await this.stage("loopback", ` of the top ${top.length} of ${standings.length} seeds (${top.length} ${top.length === 1 ? "call" : "calls"}, then a vote each)`);
    const results = await settleParallel(top, this.stageLimit("loopback"), (item, k) => this.call({
      id: ids[k]!, kind: "loopback", model: this.stageModel("loopback", k, this.seedModel(item.slot)), thinking: this.stageThinking("loopback"), prompt: prompts[k]!, parse: text => parseResponse("loopback", text),
    }));
    const lines: string[] = [];
    const contenders: Contender[] = [];
    for (const [k, result] of results.entries()) {
      const item = top[k]!;
      const who = `${item.seed.name} (#${item.place} of ${standings.length}, ${this.personality(item.slot)})`;
      if (!result.ok) { lines.push(`- ${who} failed: ${oneLine(result.error)}`); continue; }
      const name = ids[k]!;
      await this.folder.writeOnce(`loopbacks/${item.seed.name}.md`, result.text);
      await this.folder.writeOnce(`challengers/${name}.md`, result.value.approach.text);
      await this.addDeviations(name, result.value.approach.deviations);
      contenders.push({ name, approach: result.value.approach });
      lines.push(`- ${who} brought contrarian ${name}: ${summaryOf(result.value.approach)}`, `  Potential issues it named in its own approach: ${oneLine(result.value.issues)}`);
    }
    // Champion v1 is the first judge's winner; only these votes can have replaced it, even on a resume mid-loopback.
    const start = { version: 1, source: standings[0]!.seed.name };
    for (const contender of contenders) {
      const key = `${contender.name}-vote`;
      if (!this.committed(this.voteIds(key)) && this.limitHit(this.settings.judgeVotes + 1, this.former.length + 1)) {
        lines.push(`- ${contender.name} was not voted on: the call or time limit left no room.`);
        await this.reject(`[loopback] ${contender.name} was not voted on because --max-calls or --time-limit left no room. Summary: ${summaryOf(contender.approach)}`);
        continue;
      }
      const outcome = await this.headToHead(key, { name: this.champion.source, approach: this.champion.approach }, contender, `Contrarian ${contender.name} against champion v${this.champion.version}`);
      if (outcome.win) await this.installChampion(outcome.win, contender);
      else await this.reject(`[loopback] ${contender.name} lost the vote with ${outcome.wins} of ${this.settings.judgeVotes}. Summary: ${summaryOf(contender.approach)} Judges' reasons: ${outcome.reasons}`);
    }
    this.loopbackResult = !contenders.length ? `no loopback call worked; champion v${start.version} (${start.source}) stays.`
      : this.champion.version !== start.version ? `champion v${start.version} (${start.source}) was replaced by v${this.champion.version} (${this.champion.source}).`
      : `champion v${start.version} (${start.source}) held against ${contenders.length} contrarian ${contenders.length === 1 ? "approach" : "approaches"}.`;
    await this.decide("Loopback", [...lines, `Result: ${this.loopbackResult}`], this.loopbackResult);
  }

  /**
   * Post-seeding web research. Spawns half as many parallel agents as the blind seeds that succeeded
   * (or --web-research-calls if set), at low thinking by default, forcing at least --web-research-min
   * combined web_search + web_fetch requests each. Findings are saved under research/ and attached to
   * context/ so angle checks, challenge rounds, and finishing stages use them as grounded context.
   */
  private async webResearch(standings: Standing[]): Promise<void> {
    if (this.state.written.effects.includes("web-research-applied") || this.webResearchResult !== undefined) return;
    const minRequests = this.settings.webResearchMin ?? 0;
    if (!minRequests || this.settings.webResearchCalls === 0) return;
    if (this.settings.noSearch) { this.webResearchResult = "skipped (--no-search)."; return; }
    if (this.settings.backend === "openai") { this.webResearchResult = "skipped (openai backend has no web search tool)."; return; }

    const count = this.settings.webResearchCalls ?? Math.max(1, Math.floor(standings.length / 2));
    const thinking = this.stageThinking("research", "low") ?? "low";
    const ids = Array.from({ length: count }, (_, k) => `research-${pad(k + 1)}`);
    const seedDigests = standings.map((item, idx) => ({
      label: LETTERS[idx]!,
      text: [
        `${item.seed.name} (#${item.place} of ${standings.length}): ${summaryOf(item.seed.approach)}`,
        `Risks and unknowns: ${oneLine(/^## Risks and unknowns\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(item.seed.approach.text)?.[1] ?? "") || "None"}`,
        ...(item.feedback ? [`Judge notes: ${item.feedback}`] : []),
      ].join("\n"),
    }));
    const prompts = ids.map((_, k) => this.fit((_short, dropNice) => buildPrompt({
      kind: "web-research",
      intent: this.intent,
      context: this.context,
      champion: this.champion.approach.text,
      approaches: seedDigests,
      notes: this.notesText({ dropNice }),
      focus: RESEARCH_ANGLES[k % RESEARCH_ANGLES.length],
      minWebRequests: minRequests,
    })));
    if (!this.committed(ids)) {
      const hit = this.limitHit(ids.length);
      const why = hit === "call-limit" ? "--max-calls left no room" : hit === "time-limit" ? "--time-limit left no room"
        : prompts.some(prompt => !prompt) ? "a prompt was over --max-prompt-chars" : undefined;
      if (why) {
        this.webResearchResult = `skipped, ${why}.`;
        await this.decide("Web research", [`Result: ${this.webResearchResult}`]);
        this.state.written.effects.push("web-research-applied");
        await this.run.save();
        return;
      }
    }
    await this.stage("web-research", ` (${count} ${count === 1 ? "call" : "calls"}, min ${minRequests} web requests each, thinking: ${thinking})`);
    const results = await settleParallel(ids, this.stageLimit("research"), (id, k) => this.call({
      id, kind: "web-research", model: this.stageModel("research", k), thinking,
      system: WEB_RESEARCH_SYSTEM_PROMPT, tools: "web", minWebRequests: minRequests,
      prompt: prompts[k]?.prompt ?? "", parse: text => parseResponse("web-research", text),
    }));
    const lines: string[] = [];
    const dossierParts: string[] = [];
    let totalRequests = 0;
    let succeeded = 0;
    for (const [k, result] of results.entries()) {
      const id = ids[k]!;
      const tag = RESEARCH_TAGS[k % RESEARCH_TAGS.length]!;
      if (!result.ok) {
        lines.push(`- ${id} (${tag}) failed: ${oneLine(result.error)}`);
        continue;
      }
      succeeded++;
      const record = await this.caller.record(id);
      const finalAttempt = record?.attempts.find(item => item.n === record.final) ?? record?.attempts.at(-1);
      const reqs = finalAttempt?.webRequests;
      if (reqs !== undefined) totalRequests += reqs;
      await this.folder.writeOnce(`research/${id}.md`, `${result.text.trim()}\n`);
      dossierParts.push(`# ${id} (${tag})\n\n${result.text.trim()}`);
      lines.push(`- ${id} (${tag}${reqs !== undefined ? `, ${reqs} web requests` : ""}): investigated ${result.value.questions.length} ${result.value.questions.length === 1 ? "question" : "questions"}, cited ${result.value.sources.length} ${result.value.sources.length === 1 ? "source" : "sources"}.`);
    }
    if (dossierParts.length && !this.state.context.some(item => item.name === "web-research.md")) {
      const cap = Math.max(4_000, Math.floor(this.settings.maxPromptChars * 0.35));
      let dossier = dossierParts.join("\n\n---\n\n");
      if (dossier.length > cap) dossier = `${dossier.slice(0, cap)}\n\n(Truncated to fit prompt budget; full reports are in research/.)`;
      const index = this.state.context.length + 1;
      const target = `context/${index}-web-research.md`;
      await this.folder.writeOnce(target, `${dossier}\n`);
      this.state.context.push({ name: "web-research.md", file: target });
      this.context.push({ name: "web-research.md", text: `${dossier}\n` });
    }
    this.webResearchResult = !succeeded
      ? `no web-research call worked (0 of ${count}); later rounds continue without web research context.`
      : `${succeeded} of ${count} ${count === 1 ? "agent" : "agents"} completed (${totalRequests} verified web requests, thinking: ${thinking}); added web-research.md to context.`;
    await this.decide("Web research", [...lines, `Result: ${this.webResearchResult}`], this.webResearchResult);
    this.state.written.effects.push("web-research-applied");
    await this.run.save();
  }

  private voteIds(key: string): string[] {
    return Array.from({ length: this.settings.judgeVotes }, (_, j) => `${key}-j${j + 1}`);
  }

  /**
   * The blind vote. Judges see Approach A and B with no hint of which is the incumbent;
   * the order alternates between judges. Failed calls and "none" count for the incumbent.
   */
  private async headToHead(key: string, incumbent: Contender, challenger: Contender, title: string, extra: string[] = []): Promise<{ win?: Win; wins: number; reasons: string }> {
    const votes = this.settings.judgeVotes;
    const flip = random(`${this.state.id}:${key}`)() < 0.5;
    const plans = this.voteIds(key).map((id, j) => {
      const incumbentFirst = (j % 2 === 0) !== flip;
      return { id, challengerLabel: incumbentFirst ? "B" : "A", pair: incumbentFirst ? [incumbent, challenger] : [challenger, incumbent] };
    });
    const results = await settleParallel(plans, this.stageLimit("judges"), (plan, j) => this.call({
      id: plan.id, kind: "vote", model: this.stageModel("judges", j), thinking: this.stageThinking("judges"),
      prompt: buildPrompt({ kind: "vote", intent: this.intent, context: this.context, approaches: plan.pair.map((item, i) => ({ label: LETTERS[i]!, text: item.approach.text })) }),
      parse: text => parseResponse("vote", text),
    }));
    let wins = 0;
    const lines = [...extra];
    const against: string[] = [];
    const flagged: { approach: string; change: JudgedChange }[][] = [];
    results.forEach((result, j) => {
      const plan = plans[j]!;
      const names = Object.fromEntries(plan.pair.map((item, i) => [LETTERS[i]!, item.name]));
      if (!result.ok) { lines.push(`- Judge ${j + 1} failed and counts for ${incumbent.name}: ${oneLine(result.error)}`); return; }
      const picked = result.value.winner;
      if (picked === plan.challengerLabel) wins++;
      else against.push(`judge ${j + 1}: ${oneLine(result.value.differences)}`);
      lines.push(`- Judge ${j + 1} (A = ${names.A}, B = ${names.B}) picked ${picked === "none" ? "no clear winner" : `${picked} (${names[picked]})`}.`,
        ...result.value.differences.split("\n").map(line => `  ${line}`));
      flagged.push(result.value.changes.map(change => ({
        approach: change.approach ? names[change.approach]! : `${challenger.name} (the judge did not name the approach)`, change })));
    });
    const win = Win.fromVote(challenger.name, wins, votes);
    lines.push(`Result: ${challenger.name} got ${wins} of ${votes} votes and ${win ? "wins" : "loses"}.`);
    const decision = await this.decide(title, lines, `${challenger.name} ${win ? "won" : "lost"} ${wins} of ${votes}`);
    for (const [j, changes] of flagged.entries()) await this.addJudgedChanges(changes, `a judge in ${decision} (vote ${j + 1})`);
    return { ...(win ? { win } : {}), wins, reasons: against.join("; ") || "no judge favoured it" };
  }

  /** Installs a new champion. It needs a Win, which only a ranking or a vote majority creates; round merges revise the champion in place. */
  private async installChampion(win: Win, contender: Contender): Promise<void> {
    if (win.source !== contender.name) throw new Error("A win can only install the approach that earned it.");
    // Replay-safe: a resumed run may re-derive the same winner from cached calls. A merge may have
    // revised the installed text since, so the marker decides; runs from before markers compare text.
    const marker = `installed:${contender.name}`;
    if (this.state.written.effects.includes(marker)) return;
    if (this.champion?.source === contender.name && this.champion.approach.text === contender.approach.text) return;
    const old = this.champion as Champion | undefined;
    const version = (old?.version ?? 0) + 1;
    if (old) {
      await this.folder.writeOnce(`champions/v${old.version}.md`, old.approach.text);
      this.former.push(old);
    }
    if (this.state.written.champion < version) {
      await this.folder.writeChampionFile(contender.approach.text);
      this.state.written.champion = version;
    }
    this.champion = { version, source: contender.name, approach: contender.approach };
    this.mergedNotes.clear();
    this.state.championVersion = version;
    this.state.championSource = contender.name;
    this.state.championChanges = this.former.length;
    this.state.written.effects.push(marker);
    await this.run.save();
    if (!old) return;
    this.ui.log(`Champion changed: v${version} is ${contender.name}.`);
    await this.reject(`[approach] Champion v${old.version} (${old.source}) was replaced by ${contender.name} (v${version}). Summary of v${old.version}: ${summaryOf(old.approach)} Saved in champions/v${old.version}.md.`);
    await this.sortNotes(old);
  }

  private async sortNotes(old: Champion): Promise<void> {
    const active = this.notes.filter(note => note.active);
    if (!active.length) return;
    const id = `sort-v${this.champion.version}`;
    const result = await this.call({
      id, kind: "sort", model: this.settings.model,
      prompt: buildPrompt({ kind: "sort", champion: this.champion.approach.text, oldChampion: old.approach.text, notes: this.notesText(), context: this.context }),
      parse: text => parseResponse("sort", text, { noteIds: active.map(note => note.id) }),
    });
    if (!result.ok) {
      await this.decide(`Note sort for champion v${this.champion.version}`, [`The sort call failed (${oneLine(result.error)}). Every note stays active; the compress step sorts them out.`]);
      return;
    }
    const old_ = result.value.notes.filter(item => item.status === "old");
    for (const item of old_) await this.rejectNote(this.notes.find(note => note.id === item.id)!, `belonged to the old approach (champion v${old.version}, ${old.source}): ${item.reason}`);
    await this.decide(`Note sort for champion v${this.champion.version}`, [`${active.length - old_.length} notes still apply. ${old_.length ? `Moved to rejected.md: ${old_.map(item => item.id).join(", ")}.` : "None belonged only to the old approach."}`]);
  }

  /** Runs one angle check for every champion that has not had one, up to --max-angle-checks. */
  private async angleChecks(): Promise<boolean> {
    while (!this.checks.has(this.champion.version)) {
      const version = this.champion.version;
      const ids = Array.from({ length: this.settings.angleCritics }, (_, k) => `angle-v${version}-critic-${k + 1}`);
      // The fit check uses the third critic's lens and personality: the outside view is the longest lens.
      const prompt = this.fit(short => buildPrompt({ kind: "critic", intent: this.intent, context: this.context, champion: this.champion.approach.text, rejected: this.rejectedText(short), personality: this.personality((version - 1) * this.settings.angleCritics + 2), lens: CRITIC_LENSES[2] }));
      if (!this.committed(ids)) {
        if (this.checksRun >= this.settings.maxAngleChecks) { this.checkSkipped = "limit"; return true; }
        const hit = this.limitHit(ids.length);
        if (hit) { this.checkSkipped = hit; return false; }
        if (!prompt) { this.checkSkipped = "prompt-too-long"; return false; }
      }
      await this.angleCheck(version, ids, prompt?.short ?? true);
    }
    this.checkSkipped = undefined;
    return true;
  }

  private async angleCheck(version: number, ids: string[], short: boolean): Promise<void> {
    await this.stage("angle-check", ` of champion v${version} (${ids.length} calls)`);
    this.checksRun++;
    const rejected = this.rejectedText(short);
    const personalities = ids.map((_, k) => this.personality((version - 1) * this.settings.angleCritics + k));
    const results = await settleParallel(ids, this.stageLimit("angles"), (id, k) => this.call({
      id, kind: "critic", model: this.stageModel("angles", k), thinking: this.stageThinking("angles"), tools: k % 3 === 2 && !this.settings.noSearch ? "web" : "none",
      prompt: buildPrompt({ kind: "critic", intent: this.intent, context: this.context, champion: this.champion.approach.text, rejected, personality: personalities[k], lens: CRITIC_LENSES[k % 3] }),
      parse: text => parseResponse("critic", text),
    }));
    const lines: string[] = [];
    const challengers: Contender[] = [];
    for (const [k, result] of results.entries()) {
      const tag = CRITIC_TAGS[k % 3]!;
      if (!result.ok) { lines.push(`- Critic ${k + 1} (${tag}, ${personalities[k]}) failed: ${oneLine(result.error)}`); continue; }
      await this.folder.writeOnce(`angle-checks/v${version}-critic-${k + 1}.md`, result.text);
      if (result.value.angle === "holds" || !result.value.challenger) {
        lines.push(`- Critic ${k + 1} (${tag}, ${personalities[k]}): the angle holds.`);
        await this.reject(`[angle] Angle check of champion v${version} (${this.champion.source}), critic ${k + 1} (${tag}): the angle holds, so this other angle lost. ${oneLine(result.value.other)}`);
        continue;
      }
      const name = `angle-v${version}-critic-${k + 1}`;
      await this.folder.writeOnce(`challengers/${name}.md`, result.value.challenger.text);
      await this.addDeviations(name, result.value.challenger.deviations);
      challengers.push({ name, approach: result.value.challenger });
      lines.push(`- Critic ${k + 1} (${tag}, ${personalities[k]}) brought challenger ${name}: ${summaryOf(result.value.challenger)}`);
    }
    if (results.every(result => !result.ok)) {
      this.checks.set(version, "no critics");
      await this.decide(`Angle check of champion v${version}`, [...lines, `Result: no critic worked, so champion v${version} was not angle-checked.`]);
      return;
    }
    for (const challenger of challengers) {
      const key = `${challenger.name}-vote`;
      if (!this.committed(this.voteIds(key)) && this.limitHit(this.settings.judgeVotes + 1, this.former.length + 1)) {
        lines.push(`- ${challenger.name} was not voted on: the call or time limit left no room.`);
        await this.reject(`[angle] ${challenger.name} was not voted on because --max-calls or --time-limit left no room. Summary: ${summaryOf(challenger.approach)}`);
        continue;
      }
      const outcome = await this.headToHead(key, { name: this.champion.source, approach: this.champion.approach }, challenger, `Angle challenger ${challenger.name} against champion v${this.champion.version}`);
      if (outcome.win) await this.installChampion(outcome.win, challenger);
      else await this.reject(`[angle] ${challenger.name} lost the vote with ${outcome.wins} of ${this.settings.judgeVotes}. Summary: ${summaryOf(challenger.approach)} Judges' reasons: ${outcome.reasons}`);
    }
    const replaced = this.champion.version !== version;
    this.checks.set(version, replaced ? "replaced" : "passed");
    await this.decide(`Angle check of champion v${version}`, [...lines,
      replaced ? `Result: champion v${version} was replaced by v${this.champion.version} (${this.champion.source}).` : `Result: champion v${version} (${this.champion.source}) passed its angle check.`],
    replaced ? `v${version} replaced` : `v${version} passed its angle check`);
  }

  private async challengeRounds(): Promise<void> {
    let quiet = this.state.quietRounds;
    const perRound = this.settings.seedsPerRound;
    for (let round = this.roundsRun + 1; ; round++) {
      if (quiet >= this.settings.quietRounds) { this.roundsEnd = "quiet"; return; }
      const ids = Array.from({ length: perRound }, (_, s) => `r${pad(round)}-s${s + 1}`);
      const committed = this.committed(ids);
      const focusIndex = (s: number) => ((round - 1) * perRound + s) % FOCUSES.length;
      // Round requests continue the seeds' slot numbering, so models and personalities keep rotating across rounds.
      const slots = ids.map((_, s) => this.settings.blindSeeds + (round - 1) * perRound + s);
      const prompts = ids.map((_, s) => this.fit((short, dropNice) => buildPrompt({
        kind: "round", intent: this.intent, context: this.context, champion: this.champion.approach.text,
        notes: this.notesText({ dropNice }), deviations: this.deviationsText(false), rejected: this.rejectedText(short), focus: FOCUSES[focusIndex(s)],
        personality: this.personality(slots[s]!),
      })));
      if (!committed) {
        if (round > this.settings.maxRounds) { this.roundsEnd = "max-rounds"; return; }
        const hit = this.limitHit(perRound, this.former.length, 1);
        if (hit) { this.roundsEnd = hit; return; }
        if (prompts.some(item => !item)) { this.roundsEnd = "prompt-too-long"; return; }
      }
      this.roundsRun = round;
      this.state.round = round;
      await this.stage("challenge-rounds", `, round ${round} (${perRound} calls at once, then a merge)`);
      const activeIds = this.notes.filter(note => note.active).map(note => note.id);
      const allNoteIds = this.notes.map(note => note.id);
      const results = await settleParallel(ids, this.stageLimit("rounds"), async (id, s) => {
        const cached = this.state.calls.finished.includes(id) || (await this.caller.record(id))?.status === "done";
        return this.call({
          id, kind: "round", model: this.stageModel("rounds", s, this.seedModel(slots[s]!)), thinking: this.stageThinking("rounds"),
          tools: focusIndex(s) === 2 && !this.settings.noSearch ? "web" : "none",
          prompt: prompts[s]?.prompt ?? "", parse: text => parseResponse("round", text, { noteIds: cached ? allNoteIds : activeIds }),
        });
      });
      // No answer at all is not a quiet round: it is uncommitted work to retry.
      if (results.every(result => !result.ok)) {
        throw new FatalError(`Every seed in challenge round ${round} failed, so the round was not counted and will run again on the next bruteforce-spec run.`, ids);
      }
      let musts = 0;
      let shoulds = 0;
      const lines: string[] = [];
      const challengers: (Contender & { claim: string; cost: string })[] = [];
      for (const [s, result] of results.entries()) {
        const where = `round ${round}, seed ${s + 1}`;
        if (!result.ok) { lines.push(`- Seed ${s + 1} (${FOCUS_TAGS[focusIndex(s)]}, ${this.personality(slots[s]!)}) failed: ${oneLine(result.error)}`); continue; }
        const added: string[] = [];
        for (const addition of result.value.additions) {
          const note = await this.addNote(addition.priority, `${where}, ${FOCUS_TAGS[focusIndex(s)]}`, addition.text);
          added.push(`${note.id} [${note.priority}]`);
          if (addition.priority === "must") musts++;
          if (addition.priority === "should") shoulds++;
        }
        for (const dispute of result.value.disputes) {
          const suffix = `disputes ${dispute.id} (${where}) ${dispute.reason}`;
          if (this.notes.some(note => note.disputes.some(item => item.endsWith(suffix)))) continue;
          const line = oneLine(`- ${this.nextId("D")} ${suffix}`);
          this.notes.find(note => note.id === dispute.id)?.disputes.push(line);
          await this.folder.append("notes.md", line);
        }
        lines.push(`- Seed ${s + 1} (${FOCUS_TAGS[focusIndex(s)]}, ${this.personality(slots[s]!)}): ${added.length ? `added ${added.join(", ")}` : "no additions"}; ${result.value.disputes.length} disputes; ${result.value.challenger ? "brought a challenger" : "no challenger"}.`);
        if (result.value.challenger) {
          await this.folder.writeOnce(`challengers/${ids[s]}.md`, result.value.challenger.text);
          await this.addDeviations(ids[s]!, result.value.challenger.deviations);
          challengers.push({ name: ids[s]!, approach: result.value.challenger, claim: result.value.claim ?? "", cost: result.value.cost ?? "" });
        }
      }
      const startPrefix = `round-start:${round}:`;
      const savedStart = this.state.written.effects.find(item => item.startsWith(startPrefix));
      const startVersion = savedStart !== undefined ? Number(savedStart.slice(startPrefix.length)) : this.champion.version;
      if (savedStart === undefined) {
        this.state.written.effects.push(`${startPrefix}${startVersion}`);
        await this.run.save();
      }
      let endEarly = false;
      for (const [ci, challenger] of challengers.entries()) {
        if (this.state.written.effects.includes(`installed:${challenger.name}`)) continue;
        const key = `${challenger.name}-vote`;
        const hit = this.committed(this.voteIds(key)) ? undefined : this.limitHit(this.settings.judgeVotes + 1, this.former.length + challengers.length - ci);
        if (hit) {
          await this.reject(`[challenger] ${challenger.name} was not voted on because --max-calls or --time-limit left no room. Its claim: ${challenger.claim}`);
          this.roundsEnd = hit;
          endEarly = true;
          continue;
        }
        const outcome = await this.headToHead(key, { name: this.champion.source, approach: this.champion.approach }, challenger,
          `Round ${round} challenger ${challenger.name} against champion v${this.champion.version}`,
          [`Claim (hidden from judges): ${oneLine(challenger.claim)}`, `Cost (hidden from judges): ${oneLine(challenger.cost)}`]);
        if (outcome.win) await this.installChampion(outcome.win, challenger);
        else await this.reject(`[challenger] ${challenger.name} lost the vote with ${outcome.wins} of ${this.settings.judgeVotes}. Its claim: ${challenger.claim} Judges' reasons: ${outcome.reasons}`);
      }
      if (this.champion.version !== startVersion && !(await this.angleChecks())) {
        this.roundsEnd = this.checkSkipped === "prompt-too-long" || this.checkSkipped === "time-limit" ? this.checkSkipped : "call-limit";
        endEarly = true;
      }
      const changed = this.champion.version !== startVersion;
      const merged = await this.mergeRound(round, endEarly);
      // Wider rounds raise more should notes, so the quiet bar for them grows with the width.
      quiet = !changed && musts === 0 && shoulds < Math.max(3, perRound) ? quiet + 1 : 0;
      this.state.quietRounds = quiet;
      await this.decide(`Round ${round}`, [...lines,
        changed ? `The champion changed to v${this.champion.version}.` : "The champion did not change.",
        merged,
        `${musts} must and ${shoulds} should additions. ${quiet ? `Quiet round ${quiet} of ${this.settings.quietRounds} in a row.` : "Not a quiet round."}`]);
      if (endEarly) return;
    }
  }

  /**
   * The fan-in after a round's parallel requests: one call works every active note not yet in the
   * champion into it, so the next round reviews one seamless document. Returns the decision line.
   * The champion keeps its version: only a won vote replaces it. Each result is kept in merges/.
   */
  private async mergeRound(round: number, endEarly: boolean): Promise<string> {
    const id = `r${pad(round)}-merge`;
    const done = this.state.written.effects.find(item => item.startsWith(`merged:${id}:`));
    if (done) {
      const ids = done.slice(`merged:${id}:`.length).split(",");
      for (const note of ids) this.mergedNotes.add(note);
      return `Merged into the champion: ${ids.join(", ")}.`;
    }
    const pending = this.notes.filter(note => note.active && !this.mergedNotes.has(note.id));
    if (!pending.length) return "No new notes to merge.";
    if (!this.committed([id])) {
      if (endEarly || this.limitHit(0, this.former.length, 1)) return `Merge skipped: --max-calls or --time-limit left no room. ${pending.length} notes go to the final spec unmerged.`;
    }
    const fitted = this.fit(() => buildPrompt({ kind: "merge", intent: this.intent, context: this.context, champion: this.champion.approach.text,
      notes: this.notesText({ notes: pending }), deviations: this.deviationsText(true) }), false);
    if (!fitted && !this.committed([id])) return `Merge skipped: the prompt was over --max-prompt-chars. ${pending.length} notes go to the final spec unmerged.`;
    const result = await this.call({ id, kind: "merge", model: this.stageModel("merge"), thinking: this.stageThinking("merge") ?? this.stageThinking("rounds"), prompt: fitted?.prompt ?? "", parse: text => parseResponse("merge", text) });
    if (!result.ok) return `The merge call failed (${oneLine(result.error)}). Its ${pending.length} notes go to the next merge.`;
    const ids = pending.map(note => note.id);
    // Before and after, so the dashboard can show exactly what each round's merge changed.
    await this.folder.writeOnce(`merges/round-${pad(round)}-before.md`, this.champion.approach.text);
    await this.folder.writeOnce(`merges/round-${pad(round)}.md`, result.value.text);
    await this.folder.writeChampionFile(result.value.text);
    this.champion = { ...this.champion, approach: result.value };
    await this.addDeviations(this.champion.source, result.value.deviations);
    for (const note of ids) this.mergedNotes.add(note);
    this.state.written.effects.push(`merged:${id}:${ids.join(",")}`);
    await this.run.save();
    this.ui.log(`Round ${round}: merged ${ids.length} notes into champion v${this.champion.version}.`);
    return `Merged into the champion: ${ids.join(", ")}.`;
  }

  private async driftCheck(): Promise<void> {
    if (this.former.length < 2) return;
    await this.stage("drift-check", ` (${this.former.length * this.settings.judgeVotes} calls)`);
    const final: Contender = { name: this.champion.source, approach: this.champion.approach };
    for (const former of this.former) {
      const name = `champion v${former.version} (${former.source})`;
      const outcome = await this.headToHead(`${this.finishId("drift")}-v${former.version}`, final, { name, approach: former.approach }, `Drift check: final champion v${this.champion.version} against former ${name}`);
      if (!outcome.win) continue;
      this.driftWinners.push(`Drift check: former champion v${former.version} (${former.source}, full text in champions/v${former.version}.md) beat the final champion v${this.champion.version} with ${outcome.wins} of ${this.settings.judgeVotes} votes. Option 1: build the final champion, as this spec describes. Option 2: build champion v${former.version} instead. Its summary: ${summaryOf(former.approach)} Judges' reasons: ${outcome.reasons}`);
    }
  }

  private yourCallItems(): string[] {
    const big = this.deviations.filter(item => item.approach === this.champion.source && item.size === "big");
    return [
      ...big.map(item => `Big deviation ${item.id}: ${item.line.replace(/^- V-\d+ \[big\] /, "")} Option 1: accept the change. Option 2: keep the literal request${item.literal ? ` (${item.literal})` : " as stated under Must keep in the intent"}.`),
      ...this.driftWinners,
    ];
  }

  private async compressAndCover(): Promise<string> {
    await this.stage("compress", " (1 call)");
    const yourCall = this.yourCallItems();
    const fitted = this.fit((_short, dropNice) => buildPrompt({
      kind: "compress", intent: this.intent, context: this.context, champion: this.champion.approach.text,
      notes: this.notesText({ dropNice }), deviations: this.deviationsText(true), decisions: this.decisions.join(""),
      yourCall: yourCall.length ? yourCall.map(item => `- ${item}`).join("\n") : "None",
    }), false);
    const compressId = this.finishId("compress");
    if (!fitted && !this.committed([compressId])) throw new FatalError(`The compress prompt is longer than --max-prompt-chars (${this.settings.maxPromptChars}). Compress never drops notes to fit; raise the limit.`);
    const accepted = this.deviations.filter(item => item.approach === this.champion.source).map(item => item.id);
    const snapshotPrefix = `compress-in:${compressId}:`;
    const savedSnapshot = this.state.written.effects.find(item => item.startsWith(snapshotPrefix));
    const savedIds = savedSnapshot !== undefined ? new Set(savedSnapshot.slice(snapshotPrefix.length).split(",").filter(Boolean)) : undefined;
    const inPrompt = savedIds
      ? this.notes.filter(note => savedIds.has(note.id))
      : this.notes.filter(note => note.active && !(fitted?.dropNice && note.priority === "nice"));
    const inactiveNoteIds = this.notes.filter(note => !note.active && !(savedIds?.has(note.id))).map(note => note.id);
    const result = await this.call({
      id: compressId, kind: "compress", model: this.stageModel("write"), thinking: this.stageThinking("write"), prompt: fitted?.prompt ?? "",
      parse: text => {
        const value = parseResponse("compress", text, { noteIds: inPrompt.map(note => note.id), inactiveNoteIds, yourCall: yourCall.length > 0 });
        const differs = /^## Where this differs from what you asked\s*\n([\s\S]*?)(?=^## )/m.exec(value.spec)?.[1] ?? "";
        const missing = accepted.filter(id => !differs.includes(id));
        if (missing.length) throw new Error(`"Where this differs from what you asked" must list every accepted deviation by id; missing ${missing.join(", ")}.`);
        return value;
      },
    });
    if (!result.ok) throw new FatalError(`The compress step failed: ${result.error}`, [compressId]);
    if (savedSnapshot === undefined) {
      this.state.written.effects.push(`${snapshotPrefix}${inPrompt.map(note => note.id).join(",")}`);
      await this.run.save();
    }
    if (fitted?.dropNice) {
      for (const note of this.notes.filter(item => item.active && item.priority === "nice")) await this.rejectNote(note, "left out at compress: the prompt was over --max-prompt-chars, and nice notes go first.");
    }
    for (const dropped of result.value.dropped) await this.rejectNote(this.notes.find(note => note.id === dropped.id)!, `dropped at compress: ${dropped.reason}`);
    let spec = result.value.spec.trim();
    await this.writeSpec(1, spec);
    await this.stage("coverage-check", " (1 or 2 calls)");
    const refs = [
      ...inPrompt.map(note => ({ ref: note.id, text: note.line })),
      ...this.champion.approach.parts.map((part, i) => ({ ref: `champion: Parts ${i + 1}`, text: part })),
      ...this.champion.approach.steps.map((step, i) => ({ ref: `champion: Build order step ${i + 1}`, text: step })),
    ];
    const coverage = await this.call({
      id: this.finishId("coverage"), kind: "coverage", model: this.stageModel("write"), thinking: this.stageThinking("write"),
      prompt: buildPrompt({ kind: "coverage", context: this.context, champion: this.champion.approach.text, spec,
        notes: inPrompt.map(note => [note.line, ...note.disputes.map(item => `  ${item}`)].join("\n")).join("\n") || "None",
        dropped: result.value.dropped.map(item => `${item.id}: ${item.reason}`).join("\n") || "None", coverageRefs: refs }),
      parse: text => parseResponse("coverage", text, { coverageRefs: refs.map(item => item.ref) }),
    });
    if (!coverage.ok) { this.coverage = `The coverage check failed (${oneLine(coverage.error)}). The spec is kept as written.`; return spec; }
    const droppedIds = new Set(result.value.dropped.map(item => item.id));
    // Only the compression step authorizes an omission. A coverage "dropped"
    // outside that list removes a champion part, build step or note without
    // authority: it is lost and must be patched back, never silently rejected.
    const lost: CoverageItem[] = coverage.value.items.filter(item => item.status === "lost" || (item.status === "dropped" && !droppedIds.has(item.ref)));
    const authorized = coverage.value.items.filter(item => item.status === "dropped" && droppedIds.has(item.ref)).length;
    await this.decide("Coverage check", [`${coverage.value.items.length} items checked: ${coverage.value.items.filter(item => item.status === "in").length} in the spec, ${authorized} left out on purpose, ${lost.length} lost.`,
      ...lost.map(item => `- Lost: ${item.ref}: ${item.what}`)]);
    if (!lost.length) { this.coverage = `All ${coverage.value.items.length} notes and champion parts are in the spec or left out on purpose.`; return spec; }
    const keptIds = this.notes.filter(note => note.active && inPrompt.includes(note)).map(note => note.id);
    const patch = await this.call({
      id: this.finishId("patch"), kind: "patch", model: this.stageModel("write"), thinking: this.stageThinking("write"), prompt: buildPrompt({ kind: "patch", spec, lost, context: this.context }),
      parse: text => {
        const value = parseResponse("patch", text, { noteIds: keptIds, yourCall: /^## Your call[ \t]*$/m.test(spec) });
        const differs = /^## Where this differs from what you asked\s*\n([\s\S]*?)(?=^## )/m.exec(value.spec)?.[1] ?? "";
        const missing = accepted.filter(id => !differs.includes(id));
        if (missing.length) throw new Error(`"Where this differs from what you asked" must list every accepted deviation by id; missing ${missing.join(", ")}.`);
        return value;
      },
    });
    if (!patch.ok) { this.coverage = `${lost.length} items were lost, and the patch call failed (${oneLine(patch.error)}). The spec is kept as written; lost items: ${lost.map(item => `${item.ref} (${item.what})`).join("; ")}.`; return spec; }
    spec = patch.value.spec.trim();
    await this.writeSpec(2, spec);
    this.coverage = `${lost.length} lost items were patched into the spec: ${lost.map(item => item.ref).join(", ")}.`;
    return spec;
  }

  private async writeSpec(stage: number, text: string): Promise<void> {
    if (this.state.written.spec >= stage) return;
    await this.folder.writeSpecFile(`${text.trim()}\n`);
    this.state.written.spec = stage;
    await this.run.save();
  }

  private async freshReview(spec: string): Promise<void> {
    if (this.settings.noReview) { this.review = "The fresh review was off (--no-review)."; return; }
    await this.stage("fresh-review", " (1 call)");
    const result = await this.call({
      id: this.finishId("review"), kind: "review", model: this.stageModel("review"), thinking: this.stageThinking("review"),
      prompt: buildPrompt({ kind: "review", intent: this.intent, spec, context: this.context }), parse: text => parseResponse("review", text),
    });
    if (!result.ok) { this.review = `The fresh review failed (${oneLine(result.error)}) and was skipped.`; return; }
    await this.folder.writeOnce("review.md", `${result.value.text.trim()}\n`);
    const blockers = result.value.findings.filter(item => item.severity === "blocker");
    const minor = result.value.findings.length - blockers.length;
    if (blockers.length) await this.writeSpec(3, addBlockers(spec, blockers));
    this.review = `The fresh review found ${blockers.length} blockers and ${minor} minor findings (review.md).${blockers.length ? " The blockers are listed under Your call." : ""}`;
  }

  private composeFinalReport(): string {
    if (this.champion || !this.state.specPlan || this.state.specPlan.pass !== this.pass) {
      return this.report();
    }
    const probes = this.state.calls.started.filter(id => id.startsWith("probe-")).length;
    const minutes = Math.round(this.state.activeMs / 60_000);
    const time = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
    const lines = this.state.specPlan.report.trimEnd().split("\n").map(line => {
      if (line.startsWith("Calls: ")) {
        return `Calls: ${this.state.calls.started.length} (${probes} thinking probes). Thinking: ${Object.entries(this.state.thinking).map(([model, level]) => `${model} at ${level}`).join(", ")}.`;
      }
      if (line.startsWith("Run time: ")) {
        return `Run time: ${time}, not counting the pause for your answers.`;
      }
      return line;
    }).filter(line => !line.startsWith("Proposals: ") && !line.startsWith("Build: "));
    const insertAt = lines.findIndex(line => line.startsWith("Where the spec differs"));
    const additions = [
      ...(this.proposeReport ? [`Proposals: ${this.proposeReport}`] : []),
      ...(this.buildReport ? [`Build: ${this.buildReport}`] : []),
    ];
    if (insertAt >= 0) lines.splice(insertAt, 0, ...additions);
    else lines.push(...additions);
    return `${lines.join("\n")}\n`;
  }

  private report(): string {
    const { state, settings } = this;
    const probes = state.calls.started.filter(id => id.startsWith("probe-")).length;
    const minutes = Math.round(state.activeMs / 60_000);
    const time = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
    if (settings.researchOnly) {
      return [
        `Research report: ${this.folder.file("research-report.md")}`,
        "No spec was written and nothing was built (--research-only). To plan from this research, start a run with the report as a context file: --context followed by the path above.",
        ...(this.researchResult ? [`Research: ${this.researchResult}`] : []),
        ...(this.deepScanReport ? [`Deep scout: ${this.deepScanReport}`] : []),
        ...(this.memoryReport ? [`Memory: ${this.memoryReport}`] : []),
        `Calls: ${state.calls.started.length} (${probes} thinking probes). Thinking: ${Object.entries(state.thinking).map(([model, level]) => `${model} at ${level}`).join(", ")}.`,
        `Run time: ${time}, not counting the pause for your answers.`,
      ].join("\n") + "\n";
    }
    if (!this.champion) {
      return [
        `Spec: ${this.folder.file("spec.md")}`,
        ...(this.deepScanReport ? [`Deep scout: ${this.deepScanReport}`] : []),
        ...(this.memoryReport ? [`Memory: ${this.memoryReport}`] : []),
        ...(this.proposeReport ? [`Proposals: ${this.proposeReport}`] : []),
        `Calls: ${state.calls.started.length} (${probes} thinking probes). Thinking: ${Object.entries(state.thinking).map(([model, level]) => `${model} at ${level}`).join(", ")}.`,
        `Run time: ${time}, not counting the pause for your answers.`,
      ].join("\n") + "\n";
    }
    const check = this.checks.get(this.champion.version);
    const angle = check === "passed" ? "The final champion passed its angle check."
      : check === "no critics" ? "The final champion was not angle-checked: every critic call failed."
      : this.checkSkipped === "limit" ? `The final champion was not angle-checked: the limit of ${settings.maxAngleChecks} checks was reached.`
      : this.checkSkipped === "time-limit" ? `The final champion was not angle-checked: --time-limit ${settings.timeLimit} left no room.`
      : "The final champion was not angle-checked: the call limit or prompt size stopped the check.";
    const rounds = {
      "quiet": `Stage 4 ran ${this.roundsRun} rounds and ended after ${settings.quietRounds} quiet rounds in a row.`,
      "max-rounds": `Stage 4 ran ${this.roundsRun} rounds and hit --max-rounds; the rounds never went quiet.`,
      "call-limit": `Stage 4 ended early after ${this.roundsRun} rounds to keep calls for the finish (--max-calls ${settings.maxCalls}).`,
      "time-limit": `Stage 4 ended after ${this.roundsRun} rounds to finish within --time-limit ${settings.timeLimit}.`,
      "prompt-too-long": `Stage 4 ended after ${this.roundsRun} rounds: the next prompt was over --max-prompt-chars even when shortened.`,
    }[this.roundsEnd];
    const accepted = this.deviations.filter(item => item.approach === this.champion.source);
    return [
      `Spec: ${this.folder.file("spec.md")}${this.pass > 1 ? ` (finishing pass ${this.pass}; earlier specs are in passes/)` : ""}`,
      ...(this.scannedFiles.length ? [`Context scan: added ${this.scannedFiles.length} ${this.scannedFiles.length === 1 ? "file" : "files"} (${this.scannedFiles.join(", ")}).`] : []),
      ...(this.deepScanReport ? [`Deep scout: ${this.deepScanReport}`] : []),
      ...(this.memoryReport ? [`Memory: ${this.memoryReport}`] : []),
      ...(this.unmutateFiles ? [`Un-mutate: reviewed idea.md before any step read it${this.unmutateEdited ? " (edited)" : " (no changes needed)"}.`] : []),
      ...(this.proposeReport ? [`Proposals: ${this.proposeReport}`] : []),
      ...(this.state.followUps?.length ? [`Follow-ups: ${this.state.followUps.length}, each logged in decisions.md and as a must note.`] : []),
      `Calls: ${state.calls.started.length} (${probes} thinking probes). Thinking: ${Object.entries(state.thinking).map(([model, level]) => `${model} at ${level}`).join(", ")}.`,
      `Run time: ${time}, not counting the pause for your answers.`,
      `Champion changes: ${this.former.length}. Final champion: v${this.champion.version} (${this.champion.source}).`,
      ...(this.loopbackResult !== undefined ? [`Loopback: ${this.loopbackResult}`] : settings.loopbackTop === 0 ? ["Loopback: off (--loopback-top 0)."] : []),
      ...(this.webResearchResult !== undefined ? [`Web research: ${this.webResearchResult}`]
        : settings.webResearchMin === 0 ? ["Web research: off (--web-research-min 0)."]
        : settings.webResearchCalls === 0 ? ["Web research: off (--web-research-calls 0)."]
        : []),
      angle,
      rounds,
      ...(this.former.length >= 2 ? [`Drift check: ${this.driftWinners.length ? `${this.driftWinners.length} former champions won; both versions are under Your call.` : "no former champion beat the final one."}`] : []),
      `Coverage: ${this.coverage}`,
      `Review: ${this.review}`,
      ...(this.buildReport ? [`Build: ${this.buildReport}`] : []),
      "Where the spec differs from your idea:",
      ...(accepted.length ? accepted.map(item => item.line) : ["- Nothing. The spec follows your idea as written."]),
    ].join("\n") + "\n";
  }
}
