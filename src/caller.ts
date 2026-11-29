import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AwakeClock, SLEEP_GAP_MS } from "./clock.ts";
import type { CallKind, EditSeedFile, ModelBackend, ModelChunk, ModelOutput, ModelStream, Thinking, ToolMode } from "./contracts.ts";
import { liveFiles } from "./dashboard/api.ts";
import { SYSTEM_PROMPT } from "./prompts.ts";
import { durationMs } from "./settings.ts";
import type { RunFolder, RunState } from "./store.ts";

export class StopSignal extends Error { constructor() { super("Stopped by request."); } }
export class FatalError extends Error { constructor(message: string, readonly retry: string[] = []) { super(message); } }
export const FORMAT_RETRY = "Your answer did not match the format. Send the whole answer again under exactly the headings this task asks for, in that order, with nothing before the first one. Keep your content; only its structure must change.";
const PROBE_THINKING_LEVELS: Thinking[] = ["max", "xhigh", "high"];
const THINKING_LEVELS: Thinking[] = ["max", "xhigh", "high", "medium", "low"];
const MAX_SLEEP_RETRIES = 20;
const RATE_LIMIT = /rate[ _-]?limit|too many requests|\b429\b|quota (?:exceeded|reached)|usage limit|overloaded/i;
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
  error?: string;
  /** The thinking level this attempt ran at; absent in runs made before levels could step down. */
  thinking?: Thinking;
  /** The model spent its whole output token limit before it finished its answer. */
  outputLimit?: boolean;
}

/**
 * Streams one attempt's thinking and answer into its live files. A failed append is
 * dropped: live files are for watching, and the call's answer never depends on them.
 */
class LiveWriter {
  thinkingArrived = false;
  private pending: Record<ModelChunk["kind"], string> = { thinking: "", text: "" };
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;
  constructor(private folder: RunFolder, private files: { thinking: string; output: string }) {}

  readonly push: ModelStream = chunk => {
    if (this.closed || !chunk.text) return;
    this.pending[chunk.kind] += chunk.text;
    if (chunk.kind === "thinking") this.thinkingArrived = true;
    this.timer ??= setTimeout(() => void this.flush(), LIVE_FLUSH_MS);
  };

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
  system?: string;
  tools?: ToolMode;
  workDir?: string;
  editSeed?: EditSeedFile[];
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
}

/** State key for a model's thinking level. Omp keeps its original key so older runs resume unchanged. */
export const modelKey = (model: string | undefined, backend = "omp"): string => model ?? `(${backend} default)`;

/** Which account a call's rate limit belongs to: omp's provider prefix (`google-vertex/…`), else the whole backend. */
export const providerKey = (model: string | undefined, backend = "omp"): string =>
  backend === "omp" && model?.includes("/") ? model.slice(0, model.indexOf("/")) : backend;

/** Parse the provider's retry-after text from the backend's error output. */
export function rateLimitDelayMs(stderr: string): number | undefined {
  if (!RATE_LIMIT.test(stderr)) return undefined;
  const match = /retry-after-ms[=: ]+\s*(\d+)/i.exec(stderr) ?? /retry-after[:=]\s*(\d+)(?:\s*ms)?/i.exec(stderr);
  if (match) return Number(match[1]);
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
  private limiter: Limiter;
  private reserveQueue: Promise<unknown> = Promise.resolve();
  /** Rate-limit deadline per provider, so one spent quota does not hold back calls to another provider. */
  private cooldowns: Record<string, number> = {};
  /** Durations of answered calls (exit 0) in this run, for --time-limit estimates. */
  private durations: number[] = [];
  /** Answered calls since the last rate limit; enough of them in a row give back one parallel slot. */
  private answeredSinceLimit = 0;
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
    for (const [provider, until] of Object.entries(this.run.state.cooldowns ?? {})) this.cooldowns[provider] = Math.max(this.cooldowns[provider] ?? 0, until);
    // Earlier sessions' answered calls seed the average, so a resumed run estimates time from the start.
    this.durations.push(...await answeredDurations(this.run.folder));
    await this.run.save();
  }

  /** Average time of an answered model call in this run; 0 before the first. Thinking probes are tiny and left out. */
  averageCallMs(): number {
    return this.durations.length ? this.durations.reduce((sum, ms) => sum + ms, 0) / this.durations.length : 0;
  }

  private async onFailure(error: string, provider: string): Promise<void> {
    if (!RATE_LIMIT.test(error)) return;
    this.answeredSinceLimit = 0;
    // Calls that were already in flight hit the same limit; one burst halves the parallel count once, not per call.
    const alreadyCooling = (this.cooldowns[provider] ?? 0) > Date.now();
    this.cooldowns[provider] = Math.max(this.cooldowns[provider] ?? 0, Date.now() + (rateLimitDelayMs(error) ?? 60_000));
    // Persist the deadline: a resumed run must not retry inside the provider window.
    this.run.state.cooldowns = { ...this.run.state.cooldowns, [provider]: this.cooldowns[provider] };
    const next = Math.max(1, Math.floor(this.run.state.parallel / 2));
    if (!alreadyCooling && next !== this.run.state.parallel) {
      this.run.state.parallel = next;
      this.limiter.setCapacity(next);
      this.run.log(`Rate limit hit. At most ${next} calls now run at once.`);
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
    if (until() <= Date.now()) return;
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
      if (await this.run.folder.stopRequested() || this.run.interrupted()) throw new StopSignal();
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
    options: { system?: string; workDir?: string; editSeed?: EditSeedFile[] } = {},
  ): Promise<{ ok: true; text: string } | { ok: false; error: string; outputLimit?: boolean; sleepInterrupted?: boolean }> {
    if (await this.run.folder.stopRequested() || this.run.interrupted()) throw new StopSignal();
    const provider = providerKey(model, this.run.state.settings.backend);
    await this.waitForWindow(provider);
    await this.waitForAwake();
    if (await this.run.folder.stopRequested() || this.run.interrupted()) throw new StopSignal();
    await this.limiter.acquire();
    try {
      const n = record.attempts.length + 1;
      const attempt: Attempt = { n, round, formatRetry, promptFile: `calls/${record.id}.${n}.prompt.md`, startedAt: new Date().toISOString(), thinking: record.thinking };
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
          system: options.system ?? SYSTEM_PROMPT, prompt, tools: record.tools,
          ...(options.workDir ? { workDir: options.workDir } : {}),
          ...(options.editSeed ? { editFiles: options.editSeed.map(file => file.path) } : {}),
          thinking: record.thinking, timeoutMs: durationMs(this.run.state.settings.callTimeout),
        }, async (command, cwd) => { attempt.command = command; attempt.cwd = cwd; await this.save(record); }, live.push);
      } catch (error) { output = { text: "", stderr: (error as Error).message, command: attempt.command ?? [], exitCode: -1, timedOut: false }; }
      await live.close();
      if (live.thinkingArrived) attempt.thinkingFile = files.thinking;
      attempt.outputFile = files.output;
      await this.run.folder.write(attempt.outputFile, output.text);
      Object.assign(attempt, { finishedAt: new Date().toISOString(), exitCode: output.exitCode, timedOut: output.timedOut });
      if (output.outputLimit) attempt.outputLimit = true;
      if (!attempt.command?.length) attempt.command = output.command;
      const backend = this.run.state.settings.backend ?? "omp";
      const stderr = output.stderr.trim().slice(-2000);
      // Some providers answer a spent quota with a notice as the model's text and exit 0. Every real answer
      // starts with a heading, so a heading-less notice that names a limit is a rate limit, not an answer.
      const quota = output.exitCode === 0 && !/^#{1,6}\s/m.test(output.text) && RATE_LIMIT.test(output.text) ? output.text.trim() : undefined;
      const error = output.timedOut ? "The call ran past --call-timeout." : output.exitCode !== 0 ? `${backend} exited with code ${output.exitCode}: ${stderr || "no error text"}` : quota ? `${backend} hit a rate limit: ${quota}` : !output.text.trim() ? `${backend} returned no answer${stderr ? `: ${stderr}` : "."}` : undefined;
      const sleepInterrupted = Boolean(output.sleepInterrupted || (this.run.clock && this.run.clock.sleepCount() > sleepsBefore));
      if (error) attempt.error = error;
      await this.save(record);
      if (error && this.run.interrupted()) throw new StopSignal();
      if (error) {
        await this.onFailure(error, provider);
        return { ok: false, error, ...(output.outputLimit ? { outputLimit: true } : {}), ...(sleepInterrupted ? { sleepInterrupted: true } : {}) };
      }
      if (record.kind !== "probe") this.durations.push(Date.parse(attempt.finishedAt!) - Date.parse(attempt.startedAt));
      this.onAnswered();
      return { ok: true, text: output.text };
    } finally { this.limiter.release(); }
  }

  async call<T>(spec: CallSpec<T>, reuseFailed?: boolean): Promise<CallResult<T>> {
    return this.callBatch([spec], reuseFailed).then(results => results[0]!);
  }

  async callBatch<T>(specs: CallSpec<T>[], reuseFailed = false): Promise<CallResult<T>[]> {
    // A stop asked for now must not leave reserved ids behind that count against --max-calls.
    if (await this.run.folder.stopRequested() || this.run.interrupted()) throw new StopSignal();
    await this.prepare(specs.map(spec => spec.id));
    const work = async (spec: CallSpec<T>): Promise<CallResult<T>> => {
      const previous = await this.record(spec.id);
      if (previous?.status === "done") {
        const attempt = previous.attempts.find(item => item.n === previous.final);
        const text = await this.run.folder.read(attempt!.outputFile!);
        return { ok: true, value: spec.parse(text), text };
      }
      if (previous?.status === "failed" && (reuseFailed || this.run.state.written.effects.includes(`consumed:${spec.id}`))) return { ok: false, error: previous.error ?? "The call failed." };
      const runLevel = this.run.state.thinking[modelKey(spec.model, this.run.state.settings.backend)]!;
      const record: CallRecord = previous ?? { id: spec.id, kind: spec.kind, model: spec.model ?? null, thinking: runLevel, tools: spec.tools ?? "none", status: "running", attempts: [] };
      let lastError = "The call failed.";
      let sleepRetries = 0;
      for (let round = 1; ; round++) {
        // Thinking and answer share one output token limit. Each attempt that spent all of it thinking
        // moves the retry one level down: the same level would most likely spend it all again.
        const limitHits = record.attempts.filter(attempt => attempt.outputLimit).length;
        const level = THINKING_LEVELS[Math.min(THINKING_LEVELS.indexOf(runLevel) + limitHits, THINKING_LEVELS.length - 1)]!;
        if (limitHits && level !== record.thinking) this.run.log(`Call ${spec.id} spent its whole output limit thinking. The retry thinks at ${level}.`);
        record.thinking = level;
        // A retried call always sees the current state: the input may have grown
        // since the failed attempt (e.g. more notes before a compress retry).
        const prompt = spec.prompt;
        let currentPrompt = prompt;
        let sleepInterrupted = false;
        let hitOutputLimit = false;
        for (let formatTry = 0; formatTry < 2; formatTry++) {
          const result = await this.invoke(record, currentPrompt, round, formatTry > 0, spec.model, { system: spec.system, workDir: spec.workDir, editSeed: spec.editSeed });
          if (!result.ok) {
            lastError = result.error;
            sleepInterrupted = Boolean(result.sleepInterrupted);
            hitOutputLimit = Boolean(result.outputLimit);
            break;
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
          sleepRetries++;
          this.run.log(`Call ${spec.id} was interrupted by system sleep. Waiting to stay awake before retrying.`);
          await this.waitForAwake();
          round--;
          continue;
        }
        const nextLimitHits = record.attempts.filter(attempt => attempt.outputLimit).length;
        const nextLevel = THINKING_LEVELS[Math.min(THINKING_LEVELS.indexOf(runLevel) + nextLimitHits, THINKING_LEVELS.length - 1)]!;
        const canStepDown = hitOutputLimit && nextLevel !== level;
        if (round >= 3 && !canStepDown) break;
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
    return Promise.all(specs.map(work));
  }

  async probe(model: string | undefined): Promise<Thinking> {
    const key = modelKey(model, this.run.state.settings.backend);
    const known = this.run.state.thinking[key];
    if (known) return known;
    const slug = key.replace(/[^a-zA-Z0-9.-]+/g, "_");
    const errors: string[] = [];
    for (const level of PROBE_THINKING_LEVELS) {
      const id = `probe-${slug}-${level}`;
      const previous = await this.record(id);
      if (previous?.status === "failed") { errors.push(`${level}: ${previous.error}`); continue; }
      if (previous?.status !== "done") {
        await this.prepare([id]);
        const record: CallRecord = previous ?? { id, kind: "probe", model: model ?? null, thinking: level, tools: "none", status: "running", attempts: [] };
        record.thinking = level;
        const result = await this.invoke(record, "Reply with the single word: ready", 1, false, model);
        record.status = result.ok ? "done" : "failed";
        if (result.ok) { record.final = record.attempts.length; delete record.error; }
        else { record.error = result.error; errors.push(`${level}: ${result.error}`); }
        await this.finish(record);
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
