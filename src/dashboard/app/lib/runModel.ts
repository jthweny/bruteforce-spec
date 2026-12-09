import type { FileText } from "../hooks/useRunTexts.ts";
import { FINISH_LABELS, groupCalls } from "./callGroups.ts";
import { ALL_RAIL_BLOCKS, BLOCK_SHORT, shortCallLabel, type RailBlock } from "./format.ts";
import { diffLines } from "./myers.ts";
import { isNoAnswer, parseIntent } from "./parse/intentDoc.ts";
import { buildAngleRows, buildApproachModel } from "./parse/judging.ts";
import { championHistory, mergeAdded, parseDecisions, parseLedger, parseRejected, versionAfterRound, type ChampionVersion } from "./parse/ledger.ts";
import { ANGLE_HOLDS, APPROACH_LOST, COVERAGE_LINE, SEED_ID, TIE_ID, seedId } from "./parse/patterns.ts";
import { buildRound, roundsEndedReason } from "./parse/rounds.ts";
import { parseApproach } from "./parse/sections.ts";
import { LEDGER_PATHS, type Block, type FinishPill, type FlowTarget, type Ledger, type LedgerFile, type RailItem, type RunModel, type SeedModel, type TimelineEvent, type UnmutateFile } from "./parse/types.ts";
import { STAGES, type CallView, type RunDetailView } from "./schema.ts";

type BuildRunInput = { detail: RunDetailView; texts: ReadonlyMap<string, FileText> };
type TextReader = (path: string) => string | undefined;
const MERGE_PATH = /^merges\/round-(\d+)\.md$/;
const STAGES_BY_RAIL = {
  setup: "un-mutate",
  scout: "deep-scan",
  memory: "memory",
  intent: "intent",
  seeds: "first-judge",
  loopback: "loopback",
  research: "web-research",
  judges: "first-judge",
  angles: "angle-check",
  rounds: "challenge-rounds",
  finish: "fresh-review",
  propose: "propose",
  build: "verify",
  curate: "done",
} as const;

/** The stages a research-only run passes through, in its order: the judges come after the web research they rate. */
const RESEARCH_STAGES: readonly (typeof STAGES)[number][] = ["context-scan", "deep-scan", "un-mutate", "memory", "intent", "blind-seeds", "web-research", "first-judge", "compress", "done"];

/** A research-only run: it ends at research-report.md and has no champion, spec or build. */
export const isResearchRun = (detail: Pick<RunDetailView, "summary" | "state">): boolean => {
  return detail.state.settings.researchOnly === true || detail.summary.researchReport !== undefined;
};

/** The last stage a rail item covers; a run past it without calls for the item skipped it. */
const lastStageOf = (key: RailBlock, research: boolean): (typeof STAGES)[number] => {
  if (research && key === "seeds") return "blind-seeds";
  if (research && key === "finish") return "compress";
  return STAGES_BY_RAIL[key];
};

export const buildRunModel = ({ detail, texts }: BuildRunInput): RunModel => {
  const text: TextReader = path => {
    const file = texts.get(path);
    return file?.status === "ready" || file?.status === "loading" ? file.text : undefined;
  };
  const { summary, state, files } = detail;
  const misses: RunModel["misses"][number][] = [];
  const ledgerTexts: Partial<Record<LedgerFile, string>> = {};
  for (const key of Object.keys(LEDGER_PATHS) as LedgerFile[]) ledgerTexts[key] = text(LEDGER_PATHS[key]);
  const history = championHistory(parseDecisions(ledgerTexts.decisions ?? ""), parseRejected(ledgerTexts.rejected ?? ""));
  const merges = files.flatMap(file => {
    const match = MERGE_PATH.exec(file.path);
    if (!match) return [];
    const round = Number(match[1]);
    const before = text(file.path.replace(/\.md$/, "-before.md"));
    const after = text(file.path);
    return before === undefined || after === undefined ? [] : [{ round, version: versionAfterRound(history, round), ids: mergeAdded(before, after) }];
  });
  const ledger = parseLedger(ledgerTexts, merges, history.at(-1)?.source);
  const groups = groupCalls(detail);
  const intent = parseIntent(detail.intent ?? "");
  const blocks: Block[] = [];
  // A research-only run has no challenge rounds, so nothing ends them.
  const reason = isResearchRun(detail) ? undefined : roundsEndedReason(detail);
  for (const group of groups) {
    const { calls, key, rail, title } = group;
    const first = calls.flatMap(call => call.attempts[0]?.startedAt ?? []).sort()[0];
    const active = summary.status === "running" && calls.some(call => call.status === "running");
    const finished = calls.flatMap(call => call.attempts.at(-1)?.finishedAt ?? []).sort().at(-1);
    const relevant = group.kind === "setup" ? calls.filter(call => call.kind !== "probe") : calls;
    const stateMark = active ? "running" : relevant.some(call => call.status === "failed") ? "failed"
      : relevant.some(call => call.status === "running") ? "interrupted" : calls.length ? "done" : "queued";
    if (group.kind === "finish" && reason && !blocks.some(block => block.kind === "rounds-ended")) {
      blocks.push({ kind: "rounds-ended", key: "rounds-ended", rail: "rounds", title: "Rounds ended", calls: [], number: blocks.length + 1, state: "done", startedAt: undefined, durationMs: undefined, summary: reason, reason });
    }
    const base = { key, rail, title, calls, number: blocks.length + 1, state: stateMark, startedAt: first, durationMs: first && finished && !active ? Date.parse(finished) - Date.parse(first) : undefined, summary: "" } as const;
    try {
      switch (group.kind) {
        case "setup": {
          const probes = buildProbes(summary.backend, calls);
          blocks.push({
            ...base,
            kind: "setup",
            probes,
            scanCall: calls.find(call => call.kind === "context-scan"),
            unmutateCall: calls.find(call => call.kind === "un-mutate"),
            unmutateFiles: buildUnmutateFiles(detail, text),
            summary: probes.map(probe => `${probe.model} at ${probe.level ?? "—"}`).join(" · "),
          });
          break;
        }
        case "scout": {
          const scoutCalls = calls.filter(call => call.kind === "scout");
          const scoutMergeCall = calls.find(call => call.kind === "scout-merge");
          const doneScouts = scoutCalls.filter(call => call.status === "done").length;
          blocks.push({
            ...base,
            kind: "scout",
            scoutCalls,
            scoutMergeCall,
            summary: `${doneScouts}/${scoutCalls.length} scouts${scoutMergeCall ? ` · merge ${scoutMergeCall.status}` : ""}`,
          });
          break;
        }
        case "memory": {
          const searchCall = calls.find(call => call.kind === "memory-search");
          const checkCall = calls.find(call => call.kind === "memory-check");
          const ms = state.memorySummary;
          const summaryText = ms
            ? `${ms.injectedCount} active${ms.suppressedCount ? ` · ${ms.suppressedCount} suppressed` : ""}`
            : summary.status === "awaiting-answers" && summary.stage === "memory"
              ? `${detail.memoryCheck?.contradictions.length ?? 0} conflicts waiting for confirmation`
              : "Checking preference memory";
          blocks.push({
            ...base,
            kind: "memory",
            searchCall,
            checkCall,
            injectedCount: ms?.injectedCount,
            suppressedCount: ms?.suppressedCount,
            contradictionsFound: ms?.contradictionsFound ?? detail.memoryCheck?.contradictions.length,
            summary: summaryText,
          });
          break;
        }
        case "intent": {
          const answered = state.settings.propose
            ? undefined
            : summary.status === "awaiting-answers" && summary.stage === "intent" ? "waiting"
              : intent.rounds.some(round => round.reply !== undefined && !isNoAnswer(round.reply)) ? "answered"
                : intent.answers !== undefined ? "skipped" : undefined;
          const brainstormCalls = calls.filter(call => call.kind === "brainstorm").sort((a, b) => Number(a.id.replace(/\D+/g, "")) - Number(b.id.replace(/\D+/g, "")));
          const rounds = Math.max(1, intent.rounds.length);
          const description = state.settings.brainstorm && !state.settings.noAsk
            ? `${rounds} brainstorm ${rounds === 1 ? "round" : "rounds"}${answered ? ` · ${answered}` : ""}`
            : `${intent.questions.length} questions${answered ? ` · ${answered}` : ""}`;
          blocks.push({
            ...base,
            kind: "intent",
            call: calls.find(call => call.kind === "intent"),
            brainstormCalls,
            rounds,
            questions: intent.rounds.reduce((total, round) => total + round.questions.length, 0),
            answered,
            followUps: intent.followUps.map(item => item.text),
            summary: description,
          });
          break;
        }
        case "propose": {
          const itemsCall = calls.find(call => call.kind === "spec-items");
          const seedCalls = calls.filter(call => call.kind === "propose-seed");
          const mergeCall = calls.find(call => call.kind === "propose-merge");
          const judgeCall = calls.find(call => call.kind === "taste-judge");
          const ps = state.proposalSummary;
          const summaryText = ps
            ? `${ps.approved.length} approved · ${ps.rejected.length} rejected · ${ps.deferred.length} deferred${ps.shadowMatch ? ` · judge ${ps.shadowMatch.matched}/${ps.shadowMatch.total}` : ""}`
            : summary.status === "awaiting-answers"
              ? "Spec plan ready · waiting for approval"
              : itemsCall
                ? "Extracted spec items"
                : `${seedCalls.length} proposal seeds`;
          blocks.push({
            ...base,
            kind: "propose",
            itemsCall,
            seedCalls,
            mergeCall,
            judgeCall,
            approvedCount: ps?.approved.length,
            rejectedCount: ps?.rejected.length,
            deferredCount: ps?.deferred.length,
            shadowMatch: ps?.shadowMatch,
            summary: summaryText,
          });
          break;
        }
        case "approach": {
          const approach = buildApproaches(detail, calls, ledger, text);
          blocks.push({ ...base, kind: "approach", approach, summary: approach.caption ?? `${approach.seeds.length} blind seeds` });
          break;
        }
        case "loopback": {
          const loopbackCalls = calls.filter(call => call.kind === "loopback");
          const voteCalls = calls.filter(call => call.kind === "vote");
          blocks.push({
            ...base,
            kind: "loopback",
            loopbackCalls,
            voteCalls,
            summary: `${loopbackCalls.length} contrarian ${loopbackCalls.length === 1 ? "challenger" : "challengers"}${voteCalls.length ? ` · ${voteCalls.length} votes` : ""}`,
          });
          break;
        }
        case "research": {
          const researchCalls = calls.filter(call => call.kind === "web-research");
          const totalReqs = researchCalls.reduce((sum, call) => sum + (finalAttempt(call)?.webRequests ?? 0), 0);
          blocks.push({
            ...base,
            kind: "research",
            researchCalls,
            layer: group.layer,
            summary: `${researchCalls.length} research ${researchCalls.length === 1 ? "agent" : "agents"}${totalReqs ? ` · ${totalReqs} web requests` : ""}`,
          });
          break;
        }
        case "briefs": {
          const briefCalls = calls.filter(call => call.kind === "research-seed");
          const written = briefCalls.filter(call => call.status === "done").length;
          blocks.push({ ...base, kind: "briefs", briefCalls, summary: `${written}/${briefCalls.length} research ${briefCalls.length === 1 ? "brief" : "briefs"} written` });
          break;
        }
        case "ratings": {
          const judgeCalls = calls.filter(call => call.kind === "research-judge");
          const rated = judgeCalls.filter(call => call.status === "done").length;
          blocks.push({ ...base, kind: "ratings", judgeCalls, summary: `${rated}/${judgeCalls.length} ${judgeCalls.length === 1 ? "judge" : "judges"} rated the findings` });
          break;
        }
        case "angles": {
          const rows = buildAngleRows({ calls, decisions: ledger.decisions, ledger, criticTexts: callTexts(calls, text, call => `angle-checks/${call.id.replace(/^angle-/, "")}.md`), expectedVotes: state.settings.judgeVotes });
          blocks.push({ ...base, kind: "angles", rows, summary: `${rows.length} angle ${rows.length === 1 ? "check" : "checks"}` });
          break;
        }
        case "round": {
          const round = buildRound({ round: group.round ?? 1, calls, detail, ledger, history, text });
          blocks.push({ ...base, kind: "round", round, summary: round.summary });
          break;
        }
        case "finish": {
          const pass = group.pass ?? 1;
          const prefix = pass === (state.pass ?? 1) ? "" : `passes/pass-${pass}/`;
          const specPath = files.find(file => file.path === `${prefix}spec.md`)?.path;
          const reportPath = files.find(file => file.path === `${prefix}research-report.md`)?.path;
          const reopenedBy = state.followUps?.find(item => item.pass === pass + 1)?.n;
          const pills = buildFinishPills({ calls, ledger, pass, specPath, reportPath });
          blocks.push({ ...base, kind: "finish", pass, pills, reopenedBy, specPath, reportPath, summary: pills.map(pill => pill.label).join(" → ") });
          break;
        }
        case "build": {
          const planCall = calls.find(call => call.kind === "build-plan");
          const sliceCalls = calls.filter(call => call.kind === "build-slice");
          const fixCalls = calls.filter(call => call.kind === "build-fix");
          const bs = state.buildSummary;
          const summaryText = bs
            ? `${bs.mergedCount}/${bs.slicesTotal} slices merged · ${bs.verified ? "verified" : bs.rolledBack ? "rolled back" : "unverified"}${bs.commit ? ` · ${bs.commit}` : ""}`
            : `${sliceCalls.length} worktree ${sliceCalls.length === 1 ? "slice" : "slices"}`;
          blocks.push({
            ...base,
            kind: "build",
            planCall,
            sliceCalls,
            fixCalls,
            mergedCount: bs?.mergedCount,
            slicesTotal: bs?.slicesTotal,
            verified: bs?.verified,
            commit: bs?.commit,
            rolledBack: bs?.rolledBack,
            summary: summaryText,
          });
          break;
        }
        case "curate": {
          const ms = state.memorySummary;
          const summaryText = ms?.curatedOpsCount
            ? ms.reviewMode === "auto"
              ? `Auto-saved ${ms.curatedOpsCount} preference ${ms.curatedOpsCount === 1 ? "change" : "changes"}`
              : `Staged ${ms.curatedOpsCount} diff ${ms.curatedOpsCount === 1 ? "change" : "changes"} for approval`
            : "Reviewed run for reusable preferences";
          blocks.push({
            ...base,
            kind: "curate",
            curateCalls: calls,
            reviewMode: ms?.reviewMode,
            curatedOpsCount: ms?.curatedOpsCount,
            summary: summaryText,
          });
          break;
        }
        default:
          blocks.push({ ...base, kind: "other", unreadable: key === "unreadable" ? detail.unreadableCalls : [] });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      misses.push({ view: key, message });
      blocks.push({ ...base, kind: "other", unreadable: [], summary: `This view failed: ${message}` });
    }
  }
  return { blocks, ledger, rail: buildRail(detail, blocks), timeline: buildTimeline(detail, history, merges), misses, roundsEndedReason: reason, targetOf: id => targetOf(id, blocks, ledger) };
};

export const basePaths = (detail: RunDetailView): string[] => {
  const ledgerPaths = Object.values(LEDGER_PATHS);
  const originals = detail.files.filter(file => file.path === "idea.original.md" || file.path.endsWith(".original"));
  return [...ledgerPaths, ...detail.files.filter(file => file.path.startsWith("merges/")).map(file => file.path), ...originals.flatMap(file => [file.path, originalTarget(file.path)])];
};

export const wantedPaths = (block: Block, detail: RunDetailView): string[] => {
  if (block.kind !== "approach" && block.kind !== "angles" && block.kind !== "round") return [];
  const index = new Set(detail.files.map(file => file.path));
  return block.calls.flatMap(call => {
    const attempt = finalAttempt(call);
    if (call.status !== "done" || !attempt) return [];
    const canonical = call.kind === "seed" ? `seeds/${call.id}.md`
      : call.kind === "critic" ? `angle-checks/${call.id.replace(/^angle-/, "")}.md` : undefined;
    const answer = canonical && index.has(canonical) ? canonical : attempt.outputFile;
    const prompt = call.kind === "ranking" || call.kind === "round" || (call.kind === "seed" && !detail.state.settings.lenses) ? attempt.promptFile : undefined;
    return [answer, prompt].filter((path): path is string => path !== undefined);
  });
};

const finalAttempt = (call: CallView) => call.attempts.find(item => item.n === call.final) ?? call.attempts.at(-1);

const callTexts = (calls: readonly CallView[], text: TextReader, canonical?: (call: CallView) => string): Map<string, string> => {
  const result = new Map<string, string>();
  for (const call of calls) {
    const path = finalAttempt(call)?.outputFile;
    const answer = (canonical && text(canonical(call))) ?? (path && text(path));
    if (answer !== undefined) result.set(call.id, answer);
  }
  return result;
};

const buildApproaches = (detail: RunDetailView, calls: readonly CallView[], ledger: Ledger, text: TextReader) => {
  const seedCalls = calls.filter(call => call.kind === "seed");
  const judgeCalls = calls.filter(call => call.kind === "ranking");
  const tieCalls = calls.filter(call => TIE_ID.test(call.id));
  const seedTexts = callTexts(seedCalls, text, call => `seeds/${call.id}.md`);
  const prompts = new Map<string, string>();
  for (const call of calls) {
    const path = finalAttempt(call)?.promptFile;
    const prompt = path && text(path);
    if (prompt) prompts.set(call.id, prompt);
  }
  const byId = new Map(seedCalls.map(call => [call.id, call]));
  const width = Math.max(detail.state.settings.blindSeeds ?? 0, ...seedCalls.map(call => Number(SEED_ID.exec(call.id)?.[1] ?? 0)));
  const seeds = Array.from({ length: width }, (_, index): SeedModel => {
    const id = seedId(index + 1);
    const call = byId.get(id);
    const body = seedTexts.get(id);
    const parsed = parseApproach(body ?? "");
    const marker = /^Your lens: (.*)$/m.exec(prompts.get(id) ?? "")?.[1];
    const lens = detail.state.settings.lenses?.[index] ?? (marker?.startsWith("find the simplest") ? "simplest" : marker?.startsWith("ask whether") ? "bend" : "plain");
    const model = call?.model ?? undefined;
    return { id, index: index + 1, call, lens, model: model !== detail.summary.model ? model : undefined, ...parsed, text: body, deviations: ledger.deviationGroups.find(group => group.seed === id), isChampion: false };
  });
  return buildApproachModel({ seeds, judgeCalls, tieCalls, decisions: ledger.decisions, ledger, rankingTexts: callTexts(judgeCalls, text), prompts, seedTexts, expectedVotes: detail.state.settings.judgeVotes });
};

const originalTarget = (path: string): string => path === "idea.original.md" ? "idea.md" : path.replace(/\.original$/, "");

const buildUnmutateFiles = (detail: RunDetailView, text: TextReader): UnmutateFile[] => {
  return detail.files.filter(file => file.path === "idea.original.md" || file.path.endsWith(".original")).map(file => {
    const path = originalTarget(file.path);
    const before = text(file.path);
    const after = text(path);
    const diff = before === undefined || after === undefined ? undefined : diffLines(before, after);
    const ops = diff && !diff.tooLarge ? diff.ops : undefined;
    return { path, originalPath: file.path, edited: before === undefined || after === undefined ? undefined : before !== after, added: ops?.filter(op => op.kind === "add").length, removed: ops?.filter(op => op.kind === "del").length };
  });
};

const buildProbes = (backend: string, calls: readonly CallView[]) => {
  const models = new Map<string, CallView[]>();
  for (const call of calls) {
    if (call.kind !== "probe") continue;
    const model = call.model ?? "default model";
    models.set(model, [...(models.get(model) ?? []), call]);
  }
  return [...models].map(([model, records]) => {
    const success = records.findLast(call => call.status === "done");
    return { backend, model, calls: records, level: (success ?? records.at(-1))?.thinking, refused: records.filter(call => call.status === "failed").map(call => call.thinking), ok: Boolean(success) };
  });
};

type FinishInput = {
  calls: readonly CallView[];
  ledger: Ledger;
  pass: number;
  specPath: string | undefined;
  reportPath: string | undefined;
};

const buildFinishPills = ({ calls, ledger, pass, specPath, reportPath }: FinishInput): FinishPill[] => {
  const pills = new Map<FinishPill["label"], FinishPill>();
  const coverage = ledger.decisions.filter(entry => entry.title === "Coverage check")[pass - 1];
  const gaps = COVERAGE_LINE.exec(coverage?.body ?? "")?.[4];
  for (const call of calls) {
    const label = FINISH_LABELS[call.kind];
    if (!label) continue;
    pills.set(label, { label, calls: [...(pills.get(label)?.calls ?? []), call], gaps: label === "Coverage" && gaps !== undefined ? Number(gaps) : undefined });
  }
  if (specPath) pills.set("spec.md", { label: "spec.md", calls: [], gaps: undefined });
  if (reportPath) pills.set("research-report.md", { label: "research-report.md", calls: [], gaps: undefined });
  return [...pills.values()];
};

const buildRail = (detail: RunDetailView, blocks: readonly Block[]): RailItem[] => {
  const { summary, state } = detail;
  const research = isResearchRun(detail);
  const order = research ? RESEARCH_STAGES : STAGES;
  const reached = order.indexOf(summary.stage === "other" ? "context-scan" : summary.stage);
  const finishLabel = research ? "Report" : BLOCK_SHORT.finish;
  const items: RailItem[] = [];
  const rounds = blocks.filter(block => block.kind === "round");
  for (const key of ALL_RAIL_BLOCKS) {
    const matching = blocks.filter(block => block.rail === key);
    if (key === "scout" && !state.settings.deepScan && !matching.length) continue;
    if (key === "memory" && !state.settings.memory && !matching.length) continue;
    if ((key === "loopback" || key === "research" || key === "curate") && !matching.length) continue;
    if (key === "propose" && !state.settings.propose && !matching.length) continue;
    if (key === "build" && !state.settings.build && !matching.length) continue;
    if ((key === "seeds" || key === "angles" || key === "rounds") && state.settings.quickSpec && !matching.length) continue;
    // A research-only run has no angle checks or rounds, and only it runs the judges as a block of their own.
    if ((key === "angles" || key === "rounds") && research && !matching.length) continue;
    if (key === "judges" && !research && !matching.length) continue;
    const latest = matching.at(-1);
    const passed = summary.status === "completed" || reached > order.indexOf(lastStageOf(key, research));
    const ticks = key === "rounds" ? rounds.slice(-6).map(block => ({ round: block.round.round, state: block.state, target: block.key })) : [];
    items.push({ key, block: key, label: key === "finish" ? finishLabel : BLOCK_SHORT[key], state: latest?.state ?? (passed ? "skipped" : "queued"), target: latest?.key, detail: key === "rounds" && latest ? `r${summary.round}/${state.settings.maxRounds} · quiet ${state.quietRounds}` : undefined, title: !latest && passed ? summary.lastDecision : undefined, ticks });
  }
  const finishes = blocks.filter(block => block.kind === "finish");
  const finishIdx = items.findIndex(item => item.key === "finish");
  if (finishIdx >= 0 && (finishes.length > 1 || finishes.some(block => block.reopenedBy !== undefined))) {
    const expandedFinishes: RailItem[] = [];
    for (const finish of finishes) {
      expandedFinishes.push({ key: finish.key, block: "finish", label: `${finishLabel} p${finish.pass}`, state: finish.state, target: finish.key, detail: undefined, title: undefined, ticks: [] });
      if (finish.reopenedBy !== undefined) {
        const next = rounds.find(round => round.round.round > (state.followUps?.find(item => item.n === finish.reopenedBy)?.afterRound ?? Infinity));
        if (next) expandedFinishes.push({ key: `${finish.key}-rounds`, block: "rounds", label: "Rounds", state: next.state, target: next.key, detail: undefined, title: undefined, ticks: [] });
      }
    }
    items.splice(finishIdx, 1, ...expandedFinishes);
  }
  return items;
};

const buildTimeline = (detail: RunDetailView, history: readonly ChampionVersion[], merges: Ledger["merges"]): TimelineEvent[] => {
  const paths = new Set(detail.files.map(file => file.path));
  const events: TimelineEvent[] = [];
  for (const item of history) {
    const path = item.version === 1 ? `seeds/${item.source}.md` : `challengers/${item.source}.md`;
    const original = paths.has(path) ? path : `champions/v${item.version}.md`;
    if (!paths.has(original)) continue;
    const label = item.version === 1 ? `v1 · picked from ${item.source}` : `${item.round ? `r${item.round} · ` : ""}${shortCallLabel(item.source)}${item.tally ? ` won ${item.tally}` : ""} → v${item.version}`;
    const previous = `champions/v${item.version - 1}.md`;
    events.push({ key: `version-${item.version}`, kind: item.version === 1 ? "picked" : "crowning", version: item.version, round: item.round, label, path: original, basePath: paths.has(previous) ? previous : undefined, aliases: [], heading: item.version > 1 ? `Replaced v${item.version - 1} with a new approach` : undefined });
  }
  for (const path of paths) {
    const match = MERGE_PATH.exec(path);
    if (!match) continue;
    const round = Number(match[1]);
    const basePath = path.replace(/\.md$/, "-before.md");
    const merge = merges.find(item => item.round === round);
    events.push({ key: `merge-${round}`, kind: "merge", label: `r${round} · merge${merge ? ` +${merge.ids.length}` : ""}`, version: versionAfterRound(history, round), round, path, basePath: paths.has(basePath) ? basePath : undefined, aliases: [], heading: undefined });
  }
  events.sort((a,b) => a.version - b.version || (a.round ?? 0) - (b.round ?? 0) || Number(a.kind === "merge") - Number(b.kind === "merge"));
  for (const path of paths) {
    const match = /^champions\/v(\d+)\.md$/.exec(path);
    if (!match) continue;
    const version = Number(match[1]);
    const last = events.findLast(item => item.version === version);
    if (last) last.aliases = [`final v${version}`];
    else events.push({ key: `archived-${version}`, kind: "picked", label: `final v${version}`, version, round: undefined, path, basePath: undefined, aliases: [], heading: undefined });
  }
  if (paths.has("champion.md")) events.push({ key: "current", kind: "current", label: "Current", version: detail.summary.championVersion, round: undefined, path: "champion.md", basePath: events.at(-1)?.path, aliases: [], heading: undefined });
  return events;
};

const targetOf = (id: string, blocks: readonly Block[], ledger: Ledger): FlowTarget | undefined => {
  const entry = ledger.entries.get(id);
  if (!entry) return undefined;
  switch (entry.kind) {
    case "note":
      if (entry.source.kind === "round") return { kind: "round", round: entry.source.round, request: entry.source.request };
      if (entry.source.kind === "judge") return { kind: "seed", seed: entry.source.seed };
      return { kind: "block", key: "intent" };
    case "dispute": return entry.round ? { kind: "round", round: entry.round, request: entry.request } : undefined;
    case "deviation": return entry.seed.startsWith("seed-") ? { kind: "seed", seed: entry.seed } : undefined;
    case "rejected": {
      const seed = APPROACH_LOST.exec(entry.text)?.[1];
      if (seed) return { kind: "seed", seed };
      if (entry.note) return targetOf(entry.note, blocks, ledger);
      const angle = ANGLE_HOLDS.exec(entry.text);
      const rows = blocks.find(block => block.kind === "angles")?.rows;
      const check = rows?.find(row => row.version === Number(angle?.[1]));
      return angle && check ? { kind: "critic", check: check.check, critic: Number(angle[3]) } : undefined;
    }
    case "decision": {
      const round = /^Round (\d+)/.exec(entry.title)?.[1];
      if (round) return { kind: "round", round: Number(round), request: undefined };
      if (entry.title === "Un-mutate" || entry.title === "Deep scout") return { kind: "block", key: "setup" };
      if (entry.title === "Proposal selection") return { kind: "block", key: "propose" };
      if (entry.title === "Worktree build") return { kind: "block", key: "build" };
      if (entry.title.startsWith("Angle")) return { kind: "block", key: "angles" };
      return { kind: "caption" };
    }
  }
};
