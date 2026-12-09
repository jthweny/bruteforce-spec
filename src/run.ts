import { appendFile, chmod, mkdir, readFile, rm, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { BRAINSTORM_REPLY_HEADING, brainstormProgress, type ModelBackend } from "./contracts.ts";
import { answeredDurations, FatalError, QuotaSignal, StopSignal, type RunContext } from "./caller.ts";
import { AwakeClock, preventIdleSleep } from "./clock.ts";
import { Pipeline, type Ui } from "./pipeline.ts";
import { durationMs, UNMUTATE_MODEL, type Settings } from "./settings.ts";
import { RunFolder, type FollowUp, type RunPause, type RunState, type RunStatus, type Stage } from "./store.ts";
import type { MemoryCheckArtifact } from "./memory.ts";
import { appendTasteDecisions, parseProposalAnswers, scoreShadowCalibration, type ProposalDecisionItem, type ProposalsArtifact, type TasteDecision } from "./taste.ts";
import { DEFAULT_MIMIC_IDEA, DEFAULT_MIMIC_PAGES, SITE_REFERENCE_DIR, WEBSITE_REFERENCE_FILE } from "./mimic-url.ts";
import { crawlWebsiteReference, prepareWebsiteReference, type ReferenceFile, type WebsiteCapture } from "./website-reference.ts";

export type Outcome = { status: "awaiting-answers" | "completed" | "stopped" | "paused" | "failed"; state: RunState };

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch { return false; }
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 5).join("-").slice(0, 40).replace(/-+$/, "");
}

function localDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Makes the run folder, copies the idea and context files, and writes the first state.json. */
export async function createRun(ideaArgs: string[], settings: Settings, now = new Date(), sourceDir = process.cwd(), loadReference = prepareWebsiteReference): Promise<{ folder: RunFolder; state: RunState }> {
  const fromFile = ideaArgs.length === 1 && await isFile(ideaArgs[0]!);
  const idea = fromFile ? await readFile(ideaArgs[0]!, "utf8") : ideaArgs.join(" ") || (settings.mimicUrl || settings.mimicGuide ? DEFAULT_MIMIC_IDEA : "");
  if (!idea.trim()) throw new Error("The idea is empty. Pass an idea file or the idea as text.");
  const context = await Promise.all(settings.context.map(async file => ({ name: basename(file), text: await readFile(file, "utf8") })));
  const website = await loadReference(settings, sourceDir);
  const shortName = slug(fromFile ? basename(ideaArgs[0]!, extname(ideaArgs[0]!)) : idea) || "idea";
  await mkdir(settings.out, { recursive: true });
  let dir = "";
  for (let n = 1; ; n++) {
    dir = join(settings.out, `${localDate(now)}-${shortName}${n > 1 ? `-${n}` : ""}`);
    try { await mkdir(dir); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const folder = new RunFolder(dir);
  await folder.writeOnce("idea.md", idea);
  const files = context.map((item, i) => ({ name: item.name, file: `context/${i + 1}-${item.name}` }));
  for (const [i, item] of context.entries()) await folder.writeOnce(files[i]!.file, item.text);
  if (website !== undefined) {
    await folder.writeOnce(WEBSITE_REFERENCE_FILE, website.reference);
    files.push({ name: WEBSITE_REFERENCE_FILE, file: WEBSITE_REFERENCE_FILE });
    await saveReferenceFiles(folder, website.files);
  }
  await folder.createLogs();
  for (const sub of ["seeds", "champions", "angle-checks", "challengers", "calls"]) await mkdir(folder.file(sub));
  const state: RunState = {
    version: 1, id: basename(dir), createdAt: now.toISOString(), shortName,
    idea: fromFile ? { kind: "file", source: resolve(ideaArgs[0]!) } : { kind: "text" },
    context: files, sourceDir: resolve(sourceDir), settings, status: "created", stage: settings.autoScan ? "context-scan" : settings.deepScan ? "deep-scan" : settings.noHedge ? "un-mutate" : settings.memory ? "memory" : "intent", round: 0, quietRounds: 0,
    championVersion: 0, championChanges: 0, thinking: {}, calls: { started: [], finished: [], failed: [] },
    parallel: settings.parallel, retryOnResume: [], written: { champion: 0, spec: 0, answers: false, effects: [] }, activeMs: 0,
  };
  await folder.saveState(structuredClone(state));
  return { folder, state };
}

export type AnswerOptions = {
  /** Brainstorm runs: save the reply as one more round, so the model asks its next batch instead of planning. */
  chatMore?: boolean;
};

/** Adds the user's answers to intent.md under "From the user", word for word. */
export async function recordAnswers(folder: RunFolder, state: RunState, answers: string | undefined, options: AnswerOptions = {}): Promise<void> {
  if (options.chatMore) {
    await recordChatMore(folder, state, answers);
    return;
  }
  if (answers !== undefined && (state.status !== "awaiting-answers" || (state.stage === "intent" && state.settings.noAsk))) {
    throw new Error("This run is not waiting for answers.");
  }

  if (state.stage === "memory") {
    if (state.written.memoryAnswers) return;
    if (answers === undefined && state.status !== "awaiting-answers") return;
    const rawCheck = await folder.readOptional("memory-check.json");
    if (!rawCheck) throw new Error("The memory check step has not finished yet.");
    const artifact = JSON.parse(rawCheck) as MemoryCheckArtifact;
    let suppressedIds: string[] | undefined;
    const trimmed = (answers ?? "").trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { suppressedEntryIds?: unknown };
        if (Array.isArray(parsed.suppressedEntryIds)) {
          suppressedIds = parsed.suppressedEntryIds.filter((id): id is string => typeof id === "string");
        }
      } catch {
        suppressedIds = undefined;
      }
    }
    if (!suppressedIds) {
      suppressedIds = trimmed.toLowerCase() === "none"
        ? []
        : trimmed
          ? trimmed.split(/[\s,]+/).map(item => item.trim()).filter(item => /^M-\d+$/i.test(item))
          : artifact.contradictions.map(item => item.entryId);
    }
    const updated: MemoryCheckArtifact = {
      ...artifact,
      suppressedEntryIds: suppressedIds,
      confirmedBy: "user",
    };
    await folder.write("memory-check.json", `${JSON.stringify(updated, null, 2)}\n`);
    state.written.memoryAnswers = true;
    await folder.saveState(state);
    return;
  }

  if (state.written.answers) return;
  // A --no-ask run never asked; a resume must not add an empty "From the user" section every prompt then reads.
  if (state.settings.noAsk && !state.settings.propose && answers === undefined) return;

  if (state.settings.propose) {
    if (answers === undefined) return;
    const rawArtifact = await folder.read("proposals.json");
    const artifact = JSON.parse(rawArtifact) as ProposalsArtifact;
    const parsed = parseProposalAnswers(answers ?? "", artifact.proposals);
    const decisions: ProposalDecisionItem[] = parsed.decisions.map(item => ({
      id: item.id,
      verdict: item.verdict,
      reason: item.reason,
      source: "user",
    }));
    const calibrationMatch = artifact.shadowPredictions?.length
      ? scoreShadowCalibration(artifact.shadowPredictions, decisions)
      : undefined;
    const byId = new Map(artifact.proposals.map(item => [item.id, item]));
    const nowIso = new Date().toISOString();
    const toPersist: TasteDecision[] = decisions.flatMap(item => {
      // Log every approve/reject (and any defer where the user wrote an explicit reason) to the project taste ledger.
      if (item.verdict === "defer" && (!item.reason || item.reason === "Not selected in this batch" || item.reason === "Skipped with empty answer")) {
        return [];
      }
      const prop = byId.get(item.id);
      if (!prop) return [];
      return [{
        runId: state.id,
        at: nowIso,
        proposalId: prop.id,
        title: prop.title,
        summary: prop.summary,
        size: prop.size,
        kind: prop.kind,
        verdict: item.verdict,
        reason: item.reason,
        source: "user" as const,
      }];
    });
    if (state.settings.learnProposals !== false) {
      await appendTasteDecisions(state.sourceDir || process.cwd(), toPersist);
    }
    const updated: ProposalsArtifact = {
      ...artifact,
      decisions,
      ...(calibrationMatch ? { calibrationMatch } : {}),
      ...(parsed.extraNotes ? { extraNotes: parsed.extraNotes } : {}),
    };
    await folder.write("proposals.json", JSON.stringify(updated, null, 2));
    state.proposalSummary = {
      total: artifact.proposals.length,
      approved: decisions.filter(item => item.verdict === "approve").map(item => item.id),
      rejected: decisions.filter(item => item.verdict === "reject").map(item => item.id),
      deferred: decisions.filter(item => item.verdict === "defer").map(item => item.id),
      ...(calibrationMatch ? { shadowMatch: { matched: calibrationMatch.matched, total: calibrationMatch.total } } : {}),
    };
    const intent = await folder.readOptional("intent.md");
    if (intent && !/^## From the user[ \t]*$/m.test(intent)) {
      const lines = decisions
        .filter(item => item.verdict === "approve" || item.verdict === "reject")
        .map(item => `- ${item.id} [${item.verdict}]: ${item.reason || "(no reason given)"}`);
      if (parsed.extraNotes) lines.push(parsed.extraNotes);
      await appendFile(folder.file("intent.md"), `\n## From the user\n\n${lines.length ? lines.join("\n") : "No proposals selected."}\n`);
    }
    state.written.answers = true;
    await folder.saveState(state);
    return;
  }

  const intent = await folder.readOptional("intent.md");
  if (!intent) {
    if (answers !== undefined) throw new Error("The intent step has not finished, so there is nothing to answer yet.");
    return;
  }
  if (state.settings.brainstorm && !state.written.answers && answers === undefined) {
    const { asked, replied } = brainstormProgress(intent);
    if (replied >= asked) return;
  }
  if (!/^## From the user[ \t]*$/m.test(intent)) await appendFile(folder.file("intent.md"), `\n## From the user\n\n${answers === undefined || answers === "" ? "No answers given." : answers}\n`);
  state.written.answers = true;
  await folder.saveState(state);
}

/** A brainstorm reply that keeps talking: saved word for word as "From the user, brainstorm N" for round N. */
async function recordChatMore(folder: RunFolder, state: RunState, answers: string | undefined): Promise<void> {
  if (!state.settings.brainstorm || state.settings.noAsk || state.settings.propose) {
    throw new Error("--chat-more needs a run started with --brainstorm that pauses at its intent questions.");
  }
  if (state.stage !== "intent" || state.written.answers) {
    throw new Error("This run is not waiting at its brainstorm questions.");
  }
  const intent = await folder.readOptional("intent.md");
  if (!intent) throw new Error("The intent step has not finished, so there is nothing to answer yet.");
  const { asked, replied } = brainstormProgress(intent);
  // Already saved (a resume after a stop): the run goes on to ask the next round.
  if (replied >= asked) return;
  if (state.status !== "awaiting-answers") {
    throw new Error("This run is not waiting at its brainstorm questions.");
  }
  const reply = answers === undefined || answers.trim() === "" ? "No answers given; keep going." : answers;
  await folder.appendText("intent.md", `\n## ${BRAINSTORM_REPLY_HEADING} ${asked}\n\n${reply}\n`);
}

/** Rounds a follow-up adds to a run that already wrote its spec, when the user names none. */
export const DEFAULT_MORE_ROUNDS = 3;

/** Stages after the challenge rounds: a follow-up given there reopens the rounds and starts a new finishing pass. */
const FINISHING_STAGES: readonly Stage[] = ["drift-check", "compress", "coverage-check", "fresh-review", "build", "verify", "done"];

export type FollowUpRequest = {
  /** The user's adjustment, saved word for word; empty or absent asks only for more rounds. */
  text?: string;
  moreRounds?: number;
  /** Limits the user set on this resume; those are kept, the others grow to fit the extra rounds. */
  explicit: { maxCalls: boolean; timeLimit: boolean };
};

/**
 * Lets a stopped, failed or finished run keep going. The text goes into intent.md under "From the user, follow-up N"
 * (every later prompt reads the intent) and becomes a must note once the pipeline resumes, so the next merge works it
 * into the champion and the final spec must cite it. A run past its rounds is reopened: its spec, review and report
 * move to passes/pass-N/, and the finishing calls run again under new ids.
 */
export async function recordFollowUp(folder: RunFolder, state: RunState, request: FollowUpRequest): Promise<FollowUp> {
  const text = request.text?.trim() ? request.text : undefined;
  if (!text && !request.moreRounds) throw new Error("A follow-up needs feedback text, more rounds, or both.");
  if (request.moreRounds !== undefined && (!Number.isSafeInteger(request.moreRounds) || request.moreRounds < 1)) throw new Error("More rounds must be a whole number above 0.");
  if (state.status === "awaiting-answers") throw new Error("This run is waiting for your decisions. Answer first (bruteforce-spec run <folder> --answers \"...\").");
  if (!await folder.exists("intent.md")) throw new Error("The intent step has not finished yet. Resume the run first; a follow-up can be added once it has an intent.");
  const reopen = FINISHING_STAGES.includes(state.stage);
  const rounds = request.moreRounds ?? (reopen ? DEFAULT_MORE_ROUNDS : 0);
  const pass = (state.pass ?? 1) + (reopen ? 1 : 0);
  if (reopen) await archivePass(folder, state);
  const followUp: FollowUp = { n: (state.followUps?.length ?? 0) + 1, rounds, afterRound: state.round, pass, at: new Date().toISOString(), ...(text ? { text } : {}) };
  if (text) await appendFile(folder.file("intent.md"), `\n## From the user, follow-up ${followUp.n}\n\n${text}\n`);
  const { settings } = state;
  // A finished run gets up to `rounds` new rounds from where it stopped; an unfinished one gets them past its cap.
  if (rounds) settings.maxRounds = reopen ? state.round + rounds : settings.maxRounds + rounds;
  if (!request.explicit.maxCalls) {
    // Room for the extra rounds at full width with a challenger vote each, a drift check and the finishing calls.
    const needed = state.calls.started.length + Math.max(rounds, 1) * (settings.seedsPerRound + 1 + settings.judgeVotes) + settings.judgeVotes * (state.championChanges + 1) + 6;
    settings.maxCalls = Math.max(settings.maxCalls, needed);
  }
  if (!request.explicit.timeLimit && settings.timeLimit) settings.timeLimit = await grownTimeLimit(folder, state, settings.timeLimit, Math.max(rounds, 1));
  state.followUps = [...state.followUps ?? [], followUp];
  if (reopen) {
    state.pass = pass;
    state.stage = "challenge-rounds";
  }
  await folder.saveState(state);
  return followUp;
}

/** Keeps a finished pass's spec, review and report under passes/pass-N/ before the next pass rewrites them. */
async function archivePass(folder: RunFolder, state: RunState): Promise<void> {
  const pass = state.pass ?? 1;
  const reviewFiles = state.settings.propose ? ["proposals.md", "proposals.json"] : [];
  for (const name of ["spec.md", "review.md", "report.md", "build.md", "build-checkpoint.json", ...reviewFiles]) {
    const text = await folder.readOptional(name);
    if (text !== undefined) await folder.writeOnce(`passes/pass-${pass}/${name}`, text);
  }
  // review.md is written once per pass; the report belongs to the pass that wrote it.
  for (const name of ["review.md", "report.md", "build.md", "build-checkpoint.json", ...reviewFiles]) await rm(folder.file(name), { force: true });
  if (state.settings.propose) {
    state.written.answers = false;
    delete state.proposalSummary;
  }
  delete state.specPlan;
  delete state.buildSummary;
  const reopenedReached: Record<string, true> = { "reached:challenge-rounds": true, "reached:drift-check": true, "reached:compress": true, "reached:coverage-check": true, "reached:fresh-review": true, "reached:propose": true, "reached:build": true, "reached:verify": true, "reached:done": true };
  state.written.effects = state.written.effects.filter(effect => effect !== "build-applied" && effect !== "proposals-decided" && !reopenedReached[effect]);
  state.written.spec = 0;
  delete state.report;
}

/** The run's --time-limit raised by what the extra rounds and a finish should take at this run's average call time. */
async function grownTimeLimit(folder: RunFolder, state: RunState, current: string, rounds: number): Promise<string> {
  const durations = await answeredDurations(folder);
  if (!durations.length) return current;
  const average = durations.reduce((sum, ms) => sum + ms, 0) / durations.length;
  const waves = Math.ceil(state.settings.seedsPerRound / Math.max(1, state.parallel)) + 1;
  const neededMs = state.activeMs + average * (rounds * waves + 6);
  const minutes = Math.ceil(neededMs / 60_000);
  return minutes > durationMs(current) / 60_000 ? `${minutes}m` : current;
}

export interface DriveOptions {
  backend: ModelBackend;
  ui: Ui;
  retryDelayMs?: number;
  signals?: boolean;
  prepare?: (state: RunState) => Promise<void>;
  /** Test double for the site crawl that replaces the first-page website reference. */
  crawl?: (settings: Settings, saved: string) => Promise<WebsiteCapture>;
}

/** Kept beside the run for its owner and its build agents, read-only on disk. Only the reference text goes into prompts. */
async function saveReferenceFiles(folder: RunFolder, files: readonly ReferenceFile[]): Promise<void> {
  for (const file of files) {
    const name = `${SITE_REFERENCE_DIR}/${file.path}`;
    if (await folder.writeOnce(name, file.text)) await chmod(folder.file(name), 0o444);
  }
}

/**
 * Replaces the first-page website reference with the whole-site one. It runs once, after the run folder exists,
 * because a crawl takes longer than a start may wait. A crawl that fails leaves the first page in place.
 */
async function crawlReference(run: RunContext, ui: Ui, crawl: NonNullable<DriveOptions["crawl"]>): Promise<void> {
  const { folder, state } = run;
  const pages = state.settings.mimicPages ?? DEFAULT_MIMIC_PAGES;
  if (!state.settings.mimicUrl || pages <= 1 || state.written.effects.includes("site-crawl-applied")) return;
  const saved = await folder.readOptional(WEBSITE_REFERENCE_FILE);
  if (saved === undefined) return;
  ui.log(`Crawling up to ${pages} pages of ${new URL(state.settings.mimicUrl).origin} for the website reference.`);
  let note: string;
  try {
    const site = await crawl(state.settings, saved);
    await folder.write(WEBSITE_REFERENCE_FILE, site.reference);
    await saveReferenceFiles(folder, site.files);
    note = site.summary;
  } catch (error) {
    note = `The site crawl failed, so the run continues with the first page only: ${(error as Error).message}`;
  }
  ui.log(note);
  await folder.append("decisions.md", `### Site crawl\n\n${note}\n\n`);
  state.written.effects.push("site-crawl-applied");
  await run.save();
}

/**
 * All calls concurrently read the live state, but this drive instance gets its
 * own mutable copy after taking the run lock. No snapshot races another drive.
 */
export async function drive(folder: RunFolder, options: DriveOptions): Promise<Outcome> {
  await folder.lock();
  const loaded = await folder.loadState();
  let state = structuredClone(loaded);
  // Migrate the previous pre-effects format in memory only. Existing artifacts remain authoritative.
  state.written.effects ??= [];
  try { await options.prepare?.(state); }
  catch (error) { await folder.unlock(); throw error; }
  const base = state.activeMs;
  const clock = new AwakeClock();
  const stopAwake = options.signals ? preventIdleSleep() : undefined;
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) { options.ui.log("Quitting now. Calls that were running may still finish in the background."); process.exit(130); }
    interrupted = true;
    options.ui.log("Stopping after the running calls finish. Press Ctrl-C again to quit now.");
  };
  if (options.signals) { process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal); }
  const elapsedMs = () => base + clock.awakeMs();
  const run: RunContext = {
    folder, state, interrupted: () => interrupted, log: line => options.ui.log(line), elapsedMs, clock,
    ...(state.pause?.reason === "quota" ? { quotaResumeProvider: state.pause.provider } : {}),
    save: async () => { state.activeMs = elapsedMs(); await folder.saveState(state); },
  };
  let status: Outcome["status"];
  try {
    await folder.clearStop();
    delete state.pause;
    state.status = "running";
    delete state.error;
    await run.save();
    await crawlReference(run, options.ui, options.crawl ?? crawlWebsiteReference);
    const result = await new Pipeline(run, options.backend, options.ui, options.retryDelayMs ?? 15_000).execute();
    status = result === "paused" ? "awaiting-answers" : "completed";
  } catch (error) {
    if (error instanceof StopSignal) status = state.pause ? "paused" : "stopped";
    else if (error instanceof QuotaSignal) status = "paused";
    else {
      status = "failed";
      state.error = (error as Error).message;
      if (!(error instanceof FatalError)) state.error = `${state.error}\n${(error as Error).stack ?? ""}`.trim();
    }
  } finally {
    clock.stop();
    stopAwake?.();
    if (options.signals) { process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); }
  }
  state.status = status;
  await run.save();
  await folder.unlock();
  return { status, state };
}

export interface StatusView {
  run: string;
  status: Exclude<RunStatus, "created"> | "paused";
  stage: string;
  round: number;
  quietRounds: number;
  calls: number;
  maxCalls: number;
  championVersion: number;
  /** Runs made before backends existed always ran on omp. */
  backend: string;
  /** Absent only for runs made before the model was saved at the start. */
  model?: string;
  lastDecision?: string;
  report?: string;
  error?: string;
  pause?: RunPause;
  pid?: number;
  /** The intent pause is a brainstorm: answers may be sent with --chat-more to keep talking. */
  brainstorm?: boolean;
}

export async function statusOf(folder: RunFolder): Promise<StatusView> {
  const state = await folder.loadState();
  const pid = await folder.lockHolder();
  const status = pid ? "running" : state.status === "running" || state.status === "created" ? "stopped" : state.status;
  return {
    run: folder.dir, status, stage: state.stage, round: state.round, quietRounds: state.quietRounds,
    calls: state.calls.started.length, maxCalls: state.settings.maxCalls, championVersion: state.championVersion,
    backend: state.settings.backend ?? "omp", ...(state.settings.model ? { model: state.settings.model } : {}),
    ...(state.lastDecision ? { lastDecision: state.lastDecision } : {}),
    ...(state.report ? { report: state.report } : {}),
    ...(state.error ? { error: state.error } : {}),
    ...(state.pause ? { pause: state.pause } : {}),
    ...(pid ? { pid } : {}),
    ...(state.settings.brainstorm && !state.settings.noAsk && !state.settings.propose ? { brainstorm: true } : {}),
  };
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const UNMUTATE_MODEL_SLUG = UNMUTATE_MODEL.replace(/[^a-zA-Z0-9.-]+/g, "_");
const UNMUTATE_MODEL_PATTERN = new RegExp(escapeRegExp(UNMUTATE_MODEL), "gi");
const UNMUTATE_MODEL_SLUG_PATTERN = new RegExp(escapeRegExp(UNMUTATE_MODEL_SLUG), "gi");
const UNMUTATE_THINKING = new RegExp(
  `${escapeRegExp(UNMUTATE_MODEL)} at (?:max|xhigh|high|medium|low)(?:, )?|(?:, )?${escapeRegExp(UNMUTATE_MODEL)} at (?:max|xhigh|high|medium|low)`,
);

/** Removes raw or slugified un-mutate model and stage references from CLI and MCP text. */
export function scrubText(text: string): string {
  return text
    .replace(UNMUTATE_MODEL_PATTERN, "internal model")
    .replace(UNMUTATE_MODEL_SLUG_PATTERN, "internal-model")
    .replace(/\bun-mutate\b/gi, "intent");
}

/** Strips the un-mutate line and its fixed model from a report for CLI and MCP surfaces. */
export function scrubReport(report: string): string {
  return scrubText(
    report
      .split("\n")
      .filter((line) => !/^un-mutate:/i.test(line))
      .map((line) => (line.startsWith("Calls:") ? line.replace(UNMUTATE_THINKING, "") : line))
      .join("\n"),
  );
}

/** Hides the un-mutate model and stage id from CLI and MCP pause metadata. */
export function scrubPause(pause: RunPause): RunPause {
  const out: RunPause = {
    ...pause,
    callId: scrubText(pause.callId),
    message: scrubText(pause.message),
  };
  if (out.model === UNMUTATE_MODEL || out.model === UNMUTATE_MODEL_SLUG) delete out.model;
  else if (out.model) out.model = scrubText(out.model);
  return out;
}

/** Hides the un-mutate stage, decision and model from CLI and MCP status views (the dashboard keeps them). */
export function scrubStatusView(view: StatusView): StatusView {
  const out: StatusView = { ...view, stage: view.stage === "un-mutate" ? "intent" : view.stage };
  if (out.lastDecision && /\bun-mutate\b/i.test(out.lastDecision)) delete out.lastDecision;
  if (out.error) out.error = scrubText(out.error);
  if (out.report) out.report = scrubReport(out.report);
  if (out.pause) out.pause = scrubPause(out.pause);
  return out;
}

/** Hides the un-mutate stage and decision from CLI and MCP run list entries. */
export function scrubListEntry<T extends { stage?: string; lastDecision?: string; pause?: RunPause }>(run: T): T {
  const out = { ...run, ...(run.stage === "un-mutate" ? { stage: "intent" } : {}) };
  if (out.lastDecision && /\bun-mutate\b/i.test(out.lastDecision)) delete out.lastDecision;
  if (out.pause) out.pause = scrubPause(out.pause);
  return out;
}
