import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AwakeClock, SLEEP_GAP_MS } from "./clock.ts";
import type { CallKind, EditSeedFile, ModelBackend, ModelChunk, ModelOutput, ModelStream, Thinking, ToolMode } from "./contracts.ts";
import { liveFiles } from "./dashboard/api.ts";
import { SYSTEM_PROMPT } from "./prompts.ts";
import { durationMs, type Settings } from "./settings.ts";
import type { RunFolder, RunPause, RunState } from "./store.ts";

export class StopSignal extends Error { constructor() { super("Stopped by request."); } }
export class FatalError extends Error { constructor(message: string, readonly retry: string[] = []) { super(message); } }
/** A paid or subscription limit needs a refill, a reset, or another model. */
export class QuotaSignal extends Error {
  constructor(readonly detail: Omit<RunPause, "at">) { super(detail.message); }
}
export const FORMAT_RETRY = "Your answer did not match the format. Send the whole answer again under exactly the headings this task asks for, in that order, with nothing before the first one. Keep your content; only its structure must change.";
export const webRequestsRetry = (actual: number, required: number): string =>
  `You made only ${actual} web search/fetch ${actual === 1 ? "request" : "requests"}, which is below the required minimum of ${required}. Run at least ${required} combined web_search and web_fetch tool calls now (verify deeper details, primary docs, limits, and alternatives rather than stopping early), then send the complete updated answer under the exact required headings.`;
/** Added to the system prompt of every call a minimum is held against. */
const thinkingFloor = (min: number): string =>
  `\n\nThink before you answer. Spend at least ${min} tokens of thinking on this task before you write the first line of your answer: check the inputs, the alternatives and the ways it could go wrong. An answer that follows less thinking is discarded and asked for again.`;
export const thinkingRetry = (thought: number, min: number): string =>
  `Your last attempt began its answer after about ${thought} thinking ${thought === 1 ? "token" : "tokens"}, and at least ${min} are required first. Work through the task again in your thinking for at least ${min} tokens, then send the complete answer under the exact required headings.`;
/** An answer that follows too little thinking is asked for again once, with the shortfall named. */
const MIN_THINKING_RETRIES = 1;
/** Streamed thinking is counted in characters; this is the usual length of one token. */
const CHARS_PER_TOKEN = 4;
/** A harness that does not know a model fails the same way at every thinking level. */
const MODEL_NOT_FOUND = /\bmodel\b[^\n]{0,160}\b(?:not found|does not exist)\b|\bunknown model\b/i;

/** Says that the harness lacks a model, where the run has it saved, and which resume flags put another in its place. */
export function missingModelHelp(model: string | undefined, settings: Settings, error: string): string {
  const backend = settings.backend ?? "omp";
  const reason = error.split("\n").find(line => line.trim()) ?? error;
  if (model === undefined) return `${backend} could not find its default model, so no call can run.\n${reason}\nSet the default model in ${backend}, or add --model <model> to the command below.`;
  const swap = (id: string): string => id === model ? "<model>" : id;
  const places: string[] = [];
  const flags: string[] = [];
  if (settings.model === model) { places.push("the default model"); flags.push("--model <model>"); }
  for (const [flag, key, place] of [["--judge-model", "judgeModel", "the judge model"], ["--review-model", "reviewModel", "the review model"], ["--finish-model", "finishModel", "the finishing model"]] as const) {
    if (settings[key] === model) { places.push(place); flags.push(`${flag} <model>`); }
  }
  if (settings.seedModels.includes(model)) { places.push("a seed model"); flags.push(`--seed-models '${settings.seedModels.map(swap).join(",")}'`); }
  const stages = Object.entries(settings.stageModels).filter(([, list]) => list.includes(model)).map(([stage]) => stage);
  if (stages.length) {
    places.push(`the model of ${stages.length === 1 ? "stage" : "stages"} ${stages.join(", ")}`);
    // The whole map is repeated so the other stages keep their models.
    flags.push(`--stage-models '${Object.entries(settings.stageModels).map(([stage, list]) => `${stage}=${list.map(swap).join("|")}`).join(",")}'`);
  }
  return [
    `${backend} has no model "${model}", so no call with it can run; another thinking level cannot help.`,
    reason,
    ...(places.length ? [`The run has it saved as ${places.join(" and ")}.`] : []),
    `Either add the model to ${backend} and continue, or replace it with a model ${backend} lists: choose it under Resume options in the dashboard${flags.length ? `, or add ${flags.join(" ")} to the command below with <model> filled in` : ""}.`,
  ].join("\n");
}
const PROBE_THINKING_LEVELS: Thinking[] = ["max", "xhigh", "high"];
const THINKING_LEVELS: Thinking[] = ["max", "xhigh", "high", "medium", "low"];
const MAX_SLEEP_RETRIES = 20;
const RATE_LIMIT = /rate[ _-]?limit|too many requests|\b429\b|quota (?:exceeded|reached)|usage limit|overloaded/i;
const QUOTA_EXHAUSTED = /usage_limit_reached|usage limit (?:has been )?reached|quota (?:exceeded|reached)|insufficient[_ ]quota|billing[_ ]hard[_ ]limit|credits? (?:are )?(?:exhausted|depleted)|balance (?:is )?(?:too low|insufficient)|please upgrade your subscription/i;
const AUTH_EXPIRED = /no api key found|missing api[_ -]?key|invalid[_ -]?api[_ -]?key|authentication[_ -]?error|oauth.*expired|subscription.*expired/i;
const MAX_RATE_LIMIT_WAIT_MS = 300_000;
/** Live files get at most one append each this often, so a fast stream costs few writes. */
const LIVE_FLUSH_MS = 250;

interface Attempt {
  n: number;
  round: number;
  formatRetry: boolean;
  promptFile: string;
  outputFile?: string;
  /** The streamed thinking, when the backend sent any. */
  thinkingFile?: string;
  command?: string[];
  cwd?: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  timedOut?: boolean;
  backend?: string;
  /** Actual attempt model; a saved-model change on resume leaves the earlier attribution intact. */
  model?: string | null;
  error?: string;
  /** The thinking level this attempt ran at; absent in runs made before levels could step down. */
  thinking?: Thinking;
  /** The model spent its whole output token limit before it finished its answer. */
  outputLimit?: boolean;
  /** Verified web_search + web_fetch tool calls counted for this attempt, when tools === "web". */
  webRequests?: number;
  /** Thinking tokens of this attempt: the provider's count, or an estimate from the thinking it streamed. Absent when it sent none. */
  thinkingTokens?: number;
}

/**
 * Streams one attempt's thinking and answer into its live files. A failed append is
 * dropped: live files are for watching, and the call's answer never depends on them.
 */
class LiveWriter {
  thinkingArrived = false;
  private thinkingChars = 0;
  /** A block separator alone is not thinking: a provider that hides its thinking still ends the block. */
  private thinkingWritten = false;
  private pending: Record<ModelChunk["kind"], string> = { thinking: "", text: "" };
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;
  constructor(private folder: RunFolder, private files: { thinking: string; output: string }) {}

  readonly push: ModelStream = chunk => {
    if (this.closed || !chunk.text) return;
    this.pending[chunk.kind] += chunk.text;
    if (chunk.kind === "thinking") {
      this.thinkingArrived = true;
      this.thinkingChars += chunk.text.length;
      this.thinkingWritten ||= /\S/.test(chunk.text);
    }
    this.timer ??= setTimeout(() => void this.flush(), LIVE_FLUSH_MS);
  };

  /** About how many tokens of thinking were streamed; undefined when the model sent none. */
  thinkingTokens(): number | undefined {
    return this.thinkingWritten ? Math.ceil(this.thinkingChars / CHARS_PER_TOKEN) : undefined;
  }

  /** Writes what is pending; writes are chained so the files grow in arrival order. */
  private flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { thinking, text } = this.pending;
    this.pending = { thinking: "", text: "" };
    this.writing = this.writing.then(async () => {
      if (thinking) await this.folder.appendText(this.files.thinking, thinking).catch(() => {});
      if (text) await this.folder.appendText(this.files.output, text).catch(() => {});
    });
    return this.writing;
  }

  /** Flushes the rest and ignores later chunks, so nothing lands after the final answer replaces out.md. */
  close(): Promise<void> {
    this.closed = true;
    return this.flush();
  }
}

export interface CallRecord {
  id: string;
  kind: CallKind;
  model: string | null;
  thinking: Thinking;
  tools: ToolMode;
  status: "running" | "done" | "failed";
  final?: number;
  error?: string;
  attempts: Attempt[];
}
export interface CallSpec<T> {
  id: string;
  kind: CallKind;
  model?: string;
  /** Explicit thinking level override for this call (e.g. "low" for web research). Defaults to the model's probed level. */
  thinking?: Thinking;
  system?: string;
  tools?: ToolMode;
  workDir?: string;
  /** Read-only folder a build call may consult beside its worktree. */
  referenceDir?: string;
  editSeed?: EditSeedFile[];
  /** Minimum combined web_search + web_fetch requests required before the answer is accepted. */
  minWebRequests?: number;
  prompt: string;
  parse: (text: string) => T;
}
export type CallResult<T> = { ok: true; value: T; text: string } | { ok: false; error: string };
export interface RunContext {
  folder: RunFolder;
  state: RunState;
  save(): Promise<void>;
  /** Active run time so far, across resumes, not counting the pause for answers. */
  elapsedMs(): number;
  interrupted(): boolean;
  log(line: string): void;
  clock?: AwakeClock;
  /** An explicit resume removes this saved quota wait for the named provider. */
  quotaResumeProvider?: string;
}

/** State key for a model's thinking level. Omp keeps its original key so older runs resume unchanged. */
export const modelKey = (model: string | undefined, backend = "omp"): string => model ?? `(${backend} default)`;

/** Which account a call's rate limit belongs to: omp's provider prefix (`google-vertex/…`), else the whole backend. */
export const providerKey = (model: string | undefined, backend = "omp"): string =>
  backend === "omp" && model?.includes("/") ? model.slice(0, model.indexOf("/")) : backend;

/** Parse the provider's retry-after text from the backend's error output. */
export function rateLimitDelayMs(stderr: string): number | undefined {
  if (!RATE_LIMIT.test(stderr) && !QUOTA_EXHAUSTED.test(stderr)) return undefined;
  const msMatch = /retry-after-ms[=: ]+\s*(\d+)/i.exec(stderr) ?? /retry-after[:=]\s*(\d+)\s*ms\b/i.exec(stderr);
  if (msMatch) return Number(msMatch[1]);
  const secMatch = /retry-after[:=]\s*(\d+)(?:\s*s)?\b/i.exec(stderr);
  if (secMatch) return Number(secMatch[1]) * 1000;
  // "Resets in 32m41s", "try again in 1h 5m": wait it out, plus a second of slack.
  const window = /(?:resets?|try again|retry) in\s+((?:\d+\s*[hms]\s*)+)/i.exec(stderr)?.[1];
  if (!window) return undefined;
  const factors: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000 };
  return [...window.matchAll(/(\d+)\s*([hms])/gi)].reduce((ms, [, n, unit]) => ms + Number(n) * factors[unit!.toLowerCase()]!, 1000);
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

class Limiter {
  private running = 0;
  private waiting: (() => void)[] = [];
  constructor(private capacity: number) {}
  setCapacity(capacity: number): void { this.capacity = capacity; this.drain(); }
  private drain(): void { while (this.running < this.capacity && this.waiting.length) { this.running++; this.waiting.shift()!(); } }
  async acquire(): Promise<void> {
    if (this.running < this.capacity) { this.running++; return; }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiting.push(resolve);
    await promise;
  }
  release(): void { this.running--; this.drain(); }
}

/** How long each answered model call in a run folder took, in ms; thinking probes are tiny and left out. */
export async function answeredDurations(folder: RunFolder): Promise<number[]> {
  const durations: number[] = [];
  for (const name of await readdir(folder.file("calls")).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const record = JSON.parse(await folder.read(`calls/${name}`)) as CallRecord;
    if (record.kind === "probe") continue;
    for (const attempt of record.attempts) {
      if (attempt.finishedAt && attempt.exitCode === 0 && !attempt.timedOut) durations.push(Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt));
    }
  }
  return durations;
}

export class Caller {
  private quotaPaused(): boolean { return this.quotaError !== undefined; }
  private quotaError: QuotaSignal | undefined;
  private limiter: Limiter;
  private reserveQueue: Promise<unknown> = Promise.resolve();
  /** Rate-limit deadline per provider, so one spent quota does not hold back calls to another provider. */
  private cooldowns: Record<string, number> = {};
  /** Durations of answered calls (exit 0) in this run, for --time-limit estimates. */
  private durations: number[] = [];
  /** Answered calls since the last rate limit; enough of them in a row give back one parallel slot. */
  private answeredSinceLimit = 0;
  /** Models that have sent thinking to count in this session, and those that have sent none so far. */
  private thinkingShown = new Set<string>();
  private thinkingHidden = new Set<string>();
  constructor(private run: RunContext, private backend: ModelBackend, private retryDelayMs: number) {
    this.limiter = new Limiter(run.state.parallel);
  }

  async record(id: string): Promise<CallRecord | undefined> {
    const text = await this.run.folder.readOptional(`calls/${id}.json`);
    return text ? JSON.parse(text) as CallRecord : undefined;
  }

  private save(record: CallRecord): Promise<void> {
    return this.run.folder.write(`calls/${record.id}.json`, `${JSON.stringify(record, null, 2)}\n`);
  }

  async prepare(ids: string[]): Promise<void> {
    for (const id of ids) {
      const task = this.reserveQueue.then(async () => {
        if (this.run.state.calls.started.includes(id)) return;
        if (this.run.state.calls.started.length >= this.run.state.settings.maxCalls) throw new FatalError(`The call limit (--max-calls ${this.run.state.settings.maxCalls}) is reached. Raise it with bruteforce-spec run <folder> --max-calls <n>.`);
        this.run.state.calls.started.push(id);
        await this.run.save();
      });
      this.reserveQueue = task;
      await task;
    }
  }

  private async finish(record: CallRecord): Promise<void> {
    await this.save(record);
    const { calls } = this.run.state;
    if (record.status === "done") {
      if (!calls.finished.includes(record.id)) calls.finished.push(record.id);
      const failedIndex = calls.failed.indexOf(record.id);
      if (failedIndex >= 0) calls.failed.splice(failedIndex, 1);
    }
    if (record.status === "failed" && !calls.failed.includes(record.id)) calls.failed.push(record.id);
    await this.run.save();
  }

  /** A model answer is reusable; its one-time pipeline consequences are committed separately. */
  committed(id: string): boolean { return this.run.state.written.effects.includes(`consumed:${id}`); }
  async reopen(_ids: string[]): Promise<void> {
    for (const [provider, until] of Object.entries(this.run.state.cooldowns ?? {})) this.cooldowns[provider] = this.run.quotaResumeProvider === provider ? 0 : Math.max(this.cooldowns[provider] ?? 0, until);
    // Earlier sessions' answered calls seed the average, so a resumed run estimates time from the start.
    this.durations.push(...await answeredDurations(this.run.folder));
    await this.run.save();
  }

  /** Average time of an answered model call in this run; 0 before the first. Thinking probes are tiny and left out. */
  averageCallMs(): number {
    return this.durations.length ? this.durations.reduce((sum, ms) => sum + ms, 0) / this.durations.length : 0;
  }

  private async onFailure(error: string, provider: string, model: string | undefined, record: CallRecord): Promise<void> {
    const authFailed = AUTH_EXPIRED.test(error);
    if (!RATE_LIMIT.test(error) && !QUOTA_EXHAUSTED.test(error) && !authFailed) return;
    this.answeredSinceLimit = 0;
    const alreadyCooling = (this.cooldowns[provider] ?? 0) > Date.now();
    const reset = rateLimitDelayMs(error);
    const exhausted = QUOTA_EXHAUSTED.test(error);
    const longWait = reset !== undefined && reset > MAX_RATE_LIMIT_WAIT_MS;
    if ((!exhausted && !authFailed) || reset !== undefined) {
      const until = Math.max(this.cooldowns[provider] ?? 0, Date.now() + (reset ?? 60_000));
      this.cooldowns[provider] = until;
      this.run.state.cooldowns = { ...this.run.state.cooldowns, [provider]: until };
    } else {
      this.cooldowns[provider] = 0;
      this.run.state.cooldowns = { ...this.run.state.cooldowns, [provider]: 0 };
    }
    const next = Math.max(1, Math.floor(this.run.state.parallel / 2));
    if (!alreadyCooling && next !== this.run.state.parallel) {
      this.run.state.parallel = next;
      this.limiter.setCapacity(next);
      this.run.log(`Rate limit hit. At most ${next} calls now run at once.`);
    }
    if ((exhausted && (reset === undefined || reset > 60_000)) || authFailed || longWait) {
      const modelLabel = model ?? `the ${this.run.state.settings.backend ?? "omp"} default model`;
      const pause = {
        reason: "quota" as const, provider, ...(model ? { model } : {}), callId: record.id,
        message: authFailed
          ? `${provider} has no active login or usable quota for ${modelLabel}. Log in again or choose another model, then continue.`
          : `${provider} has no usable quota for ${modelLabel}. Add credits, choose another model, or retry the saved reset window.`,
        ...(reset === undefined ? {} : { resetsAt: new Date(Date.now() + reset).toISOString() }), at: new Date().toISOString(),
      };
      const signal = new QuotaSignal(pause);
      this.quotaError = signal;
      this.run.state.pause = pause;
      await this.run.save();
      throw signal;
    }
    await this.run.save();
  }

  /** After a rate limit, each run of as many answered calls as now run at once gives back one slot, up to --parallel. */
  private onAnswered(): void {
    const target = this.run.state.settings.parallel;
    if (this.run.state.parallel >= target || ++this.answeredSinceLimit < this.run.state.parallel) return;
    this.answeredSinceLimit = 0;
    this.run.state.parallel++;
    this.limiter.setCapacity(this.run.state.parallel);
    this.run.log(`No rate limit for a while. At most ${this.run.state.parallel} calls now run at once.`);
  }

  /** Honor the provider's window, waking often enough to respect a stop request. */
  private async waitForWindow(provider: string): Promise<void> {
    const until = () => this.cooldowns[provider] ?? 0;
    if (until() <= Date.now() || this.run.state.pause?.reason === "quota" || this.quotaPaused()) return;
    this.run.log(`Waiting for the ${provider} rate limit: ${Math.ceil((until() - Date.now()) / 1000)}s.`);
    while (until() > Date.now()) await this.sleepUnlessStopped(Math.min(until() - Date.now(), 1000));
  }

  /** After a system sleep, wait until the machine stays continuously awake so brief DarkWakes do not launch calls. */
  private async waitForAwake(): Promise<void> {
    const clock = this.run.clock;
    if (!clock) return;
    let logged = false;
    for (let wait = clock.wakeRemainingMs(); wait > 0; wait = clock.wakeRemainingMs()) {
      if (!logged) {
        this.run.log(`System sleep detected. Waiting ${Math.ceil(wait / 1000)}s of awake time before continuing.`);
        logged = true;
      }
      await this.sleepUnlessStopped(Math.min(wait, 1000));
    }
  }

  private async sleepUnlessStopped(ms: number): Promise<void> {
    let remaining = ms;
    let last = Date.now();
    while (remaining > 0) {
      if (await this.run.folder.stopRequested() || this.run.interrupted() || this.quotaPaused()) throw new StopSignal();
      const step = Math.min(250, Math.max(1, remaining));
      await sleep(step);
      const now = Date.now();
      const delta = Math.max(0, now - last);
      last = now;
      this.run.clock?.sample();
      remaining -= delta > SLEEP_GAP_MS ? step : delta;
    }
  }

  private async invoke(
    record: CallRecord,
    prompt: string,
    round: number,
    formatRetry: boolean,
    model: string | undefined,
    options: { system?: string; workDir?: string; referenceDir?: string; editSeed?: EditSeedFile[]; minWebRequests?: number; minThinkingTokens?: number } = {},
  ): Promise<{ ok: true; text: string; webRequests?: number; thinkingTokens?: number } | { ok: false; error: string; outputLimit?: boolean; sleepInterrupted?: boolean }> {
    if (await this.run.folder.stopRequested() || this.run.interrupted() || this.quotaPaused()) throw new StopSignal();
    const provider = providerKey(model, this.run.state.settings.backend);
    await this.waitForWindow(provider);
    await this.waitForAwake();
    if (await this.run.folder.stopRequested() || this.run.interrupted() || this.quotaPaused()) throw new StopSignal();
    await this.limiter.acquire();
    try {
      if (await this.run.folder.stopRequested() || this.run.interrupted() || this.quotaPaused()) throw new StopSignal();
      const n = record.attempts.length + 1;
      const attempt: Attempt = { n, round, formatRetry, promptFile: `calls/${record.id}.${n}.prompt.md`, startedAt: new Date().toISOString(), thinking: record.thinking, backend: this.run.state.settings.backend ?? "omp", model: model ?? null };
      await this.run.folder.write(attempt.promptFile, prompt);
      // Reset the editable working folder on each fresh round so a failed attempt leaves no half-edits behind.
      // Format retries keep the files the preceding exit-0 attempt just edited.
      if (options.workDir && options.editSeed && !formatRetry) {
        await rm(options.workDir, { recursive: true, force: true });
        await mkdir(options.workDir, { recursive: true });
        for (const file of options.editSeed) {
          const dest = join(options.workDir, file.path);
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, file.text, "utf8");
        }
      }
      record.attempts.push(attempt);
      record.status = "running";
      await this.save(record);
      const files = liveFiles(attempt.promptFile);
      const live = new LiveWriter(this.run.folder, files);
      let output: ModelOutput;
      const sleepsBefore = this.run.clock?.sleepCount() ?? 0;
      try {
        output = await this.backend.callModel({
          id: record.id, kind: record.kind, attempt: n, model,
          system: `${options.system ?? SYSTEM_PROMPT}${options.minThinkingTokens ? thinkingFloor(options.minThinkingTokens) : ""}`, prompt, tools: record.tools,
          ...(options.workDir ? { workDir: options.workDir } : {}),
          ...(options.referenceDir ? { referenceDir: options.referenceDir } : {}),
          ...(options.editSeed ? { editFiles: options.editSeed.map(file => file.path) } : {}),
          ...(options.minWebRequests ? { minWebRequests: options.minWebRequests } : {}),
          thinking: record.thinking, timeoutMs: durationMs(this.run.state.settings.callTimeout),
        }, async (command, cwd) => { attempt.command = command; attempt.cwd = cwd; await this.save(record); }, live.push);
      } catch (error) { output = { text: "", stderr: (error as Error).message, command: attempt.command ?? [], exitCode: -1, timedOut: false }; }
      await live.close();
      if (live.thinkingArrived) attempt.thinkingFile = files.thinking;
      attempt.outputFile = files.output;
      await this.run.folder.write(attempt.outputFile, output.text);
      Object.assign(attempt, { finishedAt: new Date().toISOString(), exitCode: output.exitCode, timedOut: output.timedOut });
      if (output.outputLimit) attempt.outputLimit = true;
      if (output.webRequests !== undefined) attempt.webRequests = output.webRequests;
      // A provider's own count wins over the estimate unless it reports less than the thinking it visibly sent.
      const thinkingTokens = Math.max(output.thinkingTokens ?? 0, live.thinkingTokens() ?? 0) || undefined;
      if (thinkingTokens !== undefined) attempt.thinkingTokens = thinkingTokens;
      if (!attempt.command?.length) attempt.command = output.command;
      const backend = this.run.state.settings.backend ?? "omp";
      const stderr = output.stderr.trim().slice(-2000);
      // Some providers answer a spent quota with a notice as the model's text and exit 0. Every real answer
      // starts with a heading, so a heading-less notice that names a limit is a rate limit, not an answer.
      const quota = output.exitCode === 0 && !/^#{1,6}\s/m.test(output.text) && (RATE_LIMIT.test(output.text) || QUOTA_EXHAUSTED.test(output.text)) ? output.text.trim() : undefined;
      const error = output.timedOut ? "The call ran past --call-timeout." : output.exitCode !== 0 ? `${backend} exited with code ${output.exitCode}: ${stderr || "no error text"}` : quota ? `${backend} hit a rate limit: ${quota}` : !output.text.trim() ? `${backend} returned no answer${stderr ? `: ${stderr}` : "."}` : undefined;
      const sleepInterrupted = Boolean(output.sleepInterrupted || (this.run.clock && this.run.clock.sleepCount() > sleepsBefore));
      if (error) attempt.error = error;
      await this.save(record);
      if (error && (this.run.interrupted() || this.quotaPaused())) throw new StopSignal();
      if (error) {
        await this.onFailure(error, provider, model, record);
        return { ok: false, error, ...(output.outputLimit ? { outputLimit: true } : {}), ...(sleepInterrupted ? { sleepInterrupted: true } : {}) };
      }
      if (record.kind !== "probe") this.durations.push(Date.parse(attempt.finishedAt!) - Date.parse(attempt.startedAt));
      this.onAnswered();
      return { ok: true, text: output.text, ...(output.webRequests !== undefined ? { webRequests: output.webRequests } : {}), ...(thinkingTokens !== undefined ? { thinkingTokens } : {}) };
    } finally { this.limiter.release(); }
  }

  /**
   * The thinking to hold against --min-thinking-tokens, or undefined when the model is left out because it
   * has sent no thinking to count. A model that has shown thinking before and now shows none thought for 0.
   */
  private thinkingToCheck(key: string, measured: number | undefined): number | undefined {
    if (measured !== undefined) {
      this.thinkingShown.add(key);
      this.thinkingHidden.delete(key);
      return measured;
    }
    if (this.thinkingShown.has(key)) return 0;
    if (!this.thinkingHidden.has(key)) {
      this.thinkingHidden.add(key);
      this.run.log(`${key} sends no thinking to count, so --min-thinking-tokens is not applied to it.`);
    }
    return undefined;
  }

  /** The minimum this model's next call is told and held to: none once it sends no thinking or has shown it cannot reach it. */
  private thinkingFloorFor(key: string): number {
    const min = this.run.state.settings.minThinkingTokens ?? 0;
    return this.thinkingHidden.has(key) || this.run.state.minThinkingDropped?.[key] !== undefined ? 0 : min;
  }

  /**
   * A model that was told the shortfall and still stopped short will do the same on every call, so repeating
   * each one only multiplies time and cost. The minimum is dropped for that model for the rest of the run.
   */
  private async dropThinkingFloor(key: string, reached: number, min: number): Promise<void> {
    if (this.run.state.minThinkingDropped?.[key] !== undefined) return;
    this.run.state.minThinkingDropped = { ...this.run.state.minThinkingDropped, [key]: reached };
    await this.run.save();
    const note = `${key} thought for at most about ${reached} tokens, even after being told that ${min} are required, so it cannot meet --min-thinking-tokens ${min}. The minimum is no longer applied to this model in this run: its answers are used as they are and its calls are not repeated. Other models keep the minimum. For this much thinking, choose a model that reaches it or lower the minimum on the next run.`;
    this.run.log(note);
    await this.run.folder.append("decisions.md", `### Minimum thinking\n\n${note}\n\n`);
  }

  async call<T>(spec: CallSpec<T>, reuseFailed?: boolean): Promise<CallResult<T>> {
    return this.callBatch([spec], reuseFailed).then(results => results[0]!);
  }

  private isPaused(): boolean {
    return this.run.state.status === "paused" || this.quotaPaused();
  }

  async callBatch<T>(specs: CallSpec<T>[], reuseFailed = false): Promise<CallResult<T>[]> {
    // A stop asked for now must not leave reserved ids behind that count against --max-calls.
    if (await this.run.folder.stopRequested() || this.run.interrupted() || this.isPaused()) throw new StopSignal();
    await this.prepare(specs.map(spec => spec.id));
    const work = async (spec: CallSpec<T>): Promise<CallResult<T>> => {
      const previous = await this.record(spec.id);
      if (previous?.status === "done" && spec.tools !== "build") {
        const attempt = previous.attempts.find(item => item.n === previous.final);
        const text = await this.run.folder.read(attempt!.outputFile!);
        return { ok: true, value: spec.parse(text), text };
      }
      if (previous?.status === "failed" && (reuseFailed || this.run.state.written.effects.includes(`consumed:${spec.id}`))) return { ok: false, error: previous.error ?? "The call failed." };
      const runLevel = spec.thinking ?? (this.run.state.thinking[modelKey(spec.model, this.run.state.settings.backend)] ?? await this.probe(spec.model));
      const record: CallRecord = previous ?? { id: spec.id, kind: spec.kind, model: spec.model ?? null, thinking: runLevel, tools: spec.tools ?? "none", status: "running", attempts: [] };
      // A model changed on resume (--finish-model) answers the retry, so the record names the model that runs now.
      record.model = spec.model ?? null;
      let lastError = "The call failed.";
      let sleepRetries = 0;
      let webRetryPrompt: string | undefined;
      const key = modelKey(spec.model, this.run.state.settings.backend);
      const minThinking = this.run.state.settings.minThinkingTokens ?? 0;
      // A call that edits files is asked for the minimum but never repeated: a second pass would start from the first one's edits.
      const repeatable = spec.tools !== "build" && spec.tools !== "edit";
      let thinkingRetries = 0;
      let mostThought = 0;
      for (let round = 1; ; round++) {
        if (this.isPaused()) throw new StopSignal();
        // Thinking and answer share one output token limit. Each attempt that spent all of it thinking
        // moves the retry one level down: the same level would most likely spend it all again.
        const limitHits = record.attempts.filter(attempt => attempt.outputLimit).length;
        const level = THINKING_LEVELS[Math.min(THINKING_LEVELS.indexOf(runLevel) + limitHits, THINKING_LEVELS.length - 1)]!;
        if (limitHits && level !== record.thinking) this.run.log(`Call ${spec.id} spent its whole output limit thinking. The retry thinks at ${level}.`);
        record.thinking = level;
        // A retried call always sees the current state: the input may have grown
        // since the failed attempt (e.g. more notes before a compress retry).
        const prompt = spec.prompt;
        let currentPrompt = webRetryPrompt ?? prompt;
        webRetryPrompt = undefined;
        let sleepInterrupted = false;
        let hitOutputLimit = false;
        let webMet = false;
        let thinkingMet = false;
        for (let formatTry = 0; formatTry < 2; formatTry++) {
          if (this.isPaused()) throw new StopSignal();
          const result = await this.invoke(record, currentPrompt, round, formatTry > 0, spec.model, {
            system: spec.system, workDir: spec.workDir, referenceDir: spec.referenceDir, editSeed: spec.editSeed,
            minWebRequests: webMet ? undefined : spec.minWebRequests,
            minThinkingTokens: thinkingMet ? 0 : this.thinkingFloorFor(key),
          });
          if (!result.ok) {
            lastError = result.error;
            sleepInterrupted = Boolean(result.sleepInterrupted);
            hitOutputLimit = Boolean(result.outputLimit);
            break;
          }
          if (spec.minWebRequests && !webMet) {
            if ((result.webRequests ?? 0) < spec.minWebRequests) {
              const actual = result.webRequests ?? 0;
              lastError = `The call made ${actual} web search/fetch ${actual === 1 ? "request" : "requests"}; at least ${spec.minWebRequests} are required.`;
              record.attempts.at(-1)!.error = lastError;
              await this.save(record);
              currentPrompt = `${prompt}\n\n<previous-answer>\n${result.text}\n</previous-answer>\n\n${webRequestsRetry(actual, spec.minWebRequests)}`;
              webRetryPrompt = currentPrompt;
              continue;
            }
            webMet = true;
          }
          const dropped = this.run.state.minThinkingDropped?.[key] !== undefined;
          const thought = minThinking && !dropped && !thinkingMet ? this.thinkingToCheck(key, result.thinkingTokens) : undefined;
          if (thought !== undefined && thought < minThinking && repeatable) {
            if (thinkingRetries < MIN_THINKING_RETRIES) {
              thinkingRetries++;
              mostThought = thought;
              webMet = false;
              lastError = `The model thought for about ${thought} ${thought === 1 ? "token" : "tokens"} before its answer; --min-thinking-tokens asks for ${minThinking}.`;
              record.attempts.at(-1)!.error = lastError;
              await this.save(record);
              currentPrompt = `${prompt}\n\n${thinkingRetry(thought, minThinking)}`;
              // Not a format problem: this retry does not use up the one format retry of the round.
              formatTry--;
              continue;
            }
            await this.dropThinkingFloor(key, Math.max(mostThought, thought), minThinking);
          } else if (thought !== undefined && thought >= minThinking) {
            thinkingMet = true;
          }
          try {
            const value = spec.parse(result.text);
            record.status = "done";
            record.final = record.attempts.length;
            delete record.error;
            await this.finish(record);
            return { ok: true, value, text: result.text };
          } catch (error) {
            const message = (error as Error).message;
            lastError = `The answer did not match the format: ${message}`;
            record.attempts.at(-1)!.error = lastError;
            currentPrompt = `${prompt}\n\n<previous-answer>\n${result.text}\n</previous-answer>\n\n${FORMAT_RETRY}\nThe problem: ${message}`;
          }
        }
        if (sleepInterrupted && sleepRetries < MAX_SLEEP_RETRIES) {
          this.run.log(`Call ${spec.id} was interrupted by system sleep. Waiting to stay awake before retrying.`);
          sleepRetries++;
          await this.waitForAwake();
          round--;
          continue;
        }
        const nextLimitHits = record.attempts.filter(attempt => attempt.outputLimit).length;
        const nextLevel = THINKING_LEVELS[Math.min(THINKING_LEVELS.indexOf(runLevel) + nextLimitHits, THINKING_LEVELS.length - 1)]!;
        const canStepDown = hitOutputLimit && nextLevel !== level;
        if (round >= 3 && !canStepDown) break;
        if (this.isPaused()) throw new StopSignal();
        const cooldown = this.cooldowns[providerKey(spec.model, this.run.state.settings.backend)] ?? 0;
        const wait = Math.max(cooldown - Date.now(), this.retryDelayMs * 4 ** Math.min(round - 1, 2));
        this.run.log(`Call ${spec.id} failed (${lastError.split("\n")[0]}). Retrying in ${Math.ceil(wait / 1000)}s.`);
        await this.sleepUnlessStopped(wait);
      }
      record.status = "failed";
      record.error = lastError;
      await this.finish(record);
      return { ok: false, error: lastError };
    };
    const settled = await Promise.allSettled(specs.map(work));
    const quota = settled.find(result => result.status === "rejected" && result.reason instanceof QuotaSignal);
    if (quota?.status === "rejected") throw quota.reason;
    return settled.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }

  async probe(model: string | undefined): Promise<Thinking> {
    const key = modelKey(model, this.run.state.settings.backend);
    const known = this.run.state.thinking[key];
    if (known) return known;
    const requested = this.run.state.settings.thinking;
    if (requested === "low" || requested === "medium") {
      this.run.state.thinking[key] = requested;
      await this.run.save();
      return requested;
    }
    const startAt = requested ? Math.max(0, PROBE_THINKING_LEVELS.indexOf(requested)) : 0;
    const levelsToProbe = PROBE_THINKING_LEVELS.slice(startAt);
    const slug = key.replace(/[^a-zA-Z0-9.-]+/g, "_");
    const errors: string[] = [];
    for (const level of levelsToProbe) {
      const id = `probe-${slug}-${level}`;
      const previous = await this.record(id);
      // A missing model is put right outside the run (in the harness, or by choosing another), so that failure is tried again.
      const missing = previous?.status === "failed" && MODEL_NOT_FOUND.test(previous.error ?? "");
      if (previous?.status === "failed" && !missing) { errors.push(`${level}: ${previous.error}`); continue; }
      if (previous?.status !== "done") {
        await this.prepare([id]);
        const record: CallRecord = previous ?? { id, kind: "probe", model: model ?? null, thinking: level, tools: "none", status: "running", attempts: [] };
        record.thinking = level;
        const result = await this.invoke(record, "Reply with the single word: ready", 1, false, model);
        record.status = result.ok ? "done" : "failed";
        if (result.ok) { record.final = record.attempts.length; delete record.error; }
        else { record.error = result.error; errors.push(`${level}: ${result.error}`); }
        await this.finish(record);
        if (!result.ok && MODEL_NOT_FOUND.test(result.error)) throw new FatalError(missingModelHelp(model, this.run.state.settings, result.error));
        if (!result.ok) continue;
      }
      this.run.state.thinking[key] = level;
      await this.run.save();
      this.run.log(`Thinking level for ${key}: ${level}${level === "max" ? "" : " (max did not work for this model)"}.`);
      return level;
    }
    throw new FatalError(`No thinking level worked for ${key}.\n${errors.join("\n")}`);
  }
}
