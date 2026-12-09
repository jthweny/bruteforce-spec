import type { AttemptView, CallView, RunStatusName, StageName } from "./schema.ts";

export const STAGE_LABELS: Record<StageName, string> = {
  "context-scan": "Context scan",
  "deep-scan": "Deep scout",
  "un-mutate": "Un-mutate",
  "memory": "Memory check",
  "intent": "Intent",
  "propose": "Spec review",
  "blind-seeds": "Blind seeds",
  "first-judge": "First judge",
  "loopback": "Loopback",
  "web-research": "Web research",
  "angle-check": "Angle check",
  "challenge-rounds": "Challenge rounds",
  "drift-check": "Drift check",
  "compress": "Compress",
  "coverage-check": "Coverage check",
  "fresh-review": "Fresh review",
  "build": "Build",
  "verify": "Verify",
  "done": "Done",
  "other": "Other",
};

/** Every Flow stage block in pipeline execution order so StageRail and FlowTab stay aligned. `judges` is a block of its own only in a research-only run. */
export const RAIL_BLOCKS = ["setup", "intent", "seeds", "angles", "rounds", "finish"] as const;
export const ALL_RAIL_BLOCKS = [
  "setup",
  "scout",
  "memory",
  "intent",
  "seeds",
  "loopback",
  "research",
  "judges",
  "angles",
  "rounds",
  "finish",
  "propose",
  "build",
  "curate",
] as const;
export type RailBlock = (typeof ALL_RAIL_BLOCKS)[number];

export const BLOCK_SHORT: Record<RailBlock, string> = {
  setup: "Setup",
  scout: "Scout",
  memory: "Memory",
  intent: "Intent",
  seeds: "Seeds",
  loopback: "Loopback",
  research: "Research",
  judges: "Judges",
  angles: "Angles",
  rounds: "Rounds",
  finish: "Finish",
  propose: "Approve",
  build: "Build",
  curate: "Curate",
};

export const STATUS_LABELS: Record<RunStatusName, string> = {
  "running": "Running",
  "awaiting-answers": "Waiting for your answers",
  "stopped": "Stopped",
  "paused": "Paused, provider quota exhausted",
  "failed": "Failed",
  "completed": "Completed",
};

/**
 * Every state a call unit, VoteDot or the drawer can show. `silent` is running with nothing streamed;
 * `retrying` is running between attempts; `not-run` never started in a stopped or failed run;
 * `wont-start` is a queued cell while a stop drains.
 */
export type CallState = "queued" | "running" | "silent" | "retrying" | "done" | "failed" | "interrupted" | "not-run" | "wont-start";

/** A glyph state: any call state, or a run status, or a run that is stopping. */
export type MarkState = CallState | RunStatusName | "stopping";

export const CALL_STATE_LABELS: Record<CallState, string> = {
  "queued": "queued",
  "running": "running",
  "silent": "running",
  "retrying": "retrying",
  "done": "done",
  "failed": "failed",
  "interrupted": "interrupted",
  "not-run": "not run",
  "wont-start": "won't start",
};

export const MARK_LABELS: Record<MarkState, string> = {
  ...CALL_STATE_LABELS,
  ...STATUS_LABELS,
  stopping: "Stopping",
};

export type CallStateContext = {
  /** Only a running run has live calls; a stopped one may still hold records that say running. */
  runRunning: boolean;
  /** Whether any live text has arrived for the call's open attempt. */
  streamed?: boolean;
};

/** The attempt that is open now: started, not finished. */
export const openAttempt = (call: CallView): AttemptView | undefined => {
  const last = call.attempts.at(-1);
  return last && last.finishedAt === undefined ? last : undefined;
};

/** Running between attempts: the last attempt finished with an error and no attempt is open. */
export const isRetrying = (call: CallView): boolean => {
  const last = call.attempts.at(-1);
  return call.status === "running" && last !== undefined && last.finishedAt !== undefined && last.error !== undefined;
};

/** The state of a call record. Placeholders with no record are `queued`, `wont-start` or `not-run` by the caller. */
export const callState = (call: CallView, context: CallStateContext): CallState => {
  if (call.status === "done") {
    return "done";
  }
  if (call.status === "failed") {
    return "failed";
  }
  if (!context.runRunning) {
    return "interrupted";
  }
  if (isRetrying(call)) {
    return "retrying";
  }
  if (call.attempts.length === 0) {
    return "queued";
  }
  return context.streamed === false ? "silent" : "running";
};

/** The state of a slot with no call record yet. */
export const placeholderState = (runStatus: RunStatusName, stopping: boolean): CallState => {
  if (runStatus === "stopped" || runStatus === "failed") {
    return "not-run";
  }
  return stopping ? "wont-start" : "queued";
};

export const isLiveState = (state: CallState): boolean => {
  return state === "running" || state === "silent" || state === "retrying";
};

const THINKING_ORDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * "xhigh" when this call thinks below the level most of the run's calls use (after an output-limit retry),
 * the model name when it differs from the run's; undefined when neither.
 */
export const degradedTag = (call: CallView, runThinking: string | undefined, runModel: string | undefined): string | undefined => {
  const level = call.attempts.at(-1)?.thinking ?? call.thinking;
  if (runThinking !== undefined && THINKING_ORDER.indexOf(level) >= 0 && THINKING_ORDER.indexOf(level) < THINKING_ORDER.indexOf(runThinking)) {
    return level;
  }
  if (runModel !== undefined && call.model !== null && call.model !== runModel) {
    return call.model;
  }
  return undefined;
};

/** The most common thinking level across the run's calls. */
export const usualThinking = (calls: readonly CallView[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const call of calls) {
    if (call.kind !== "probe") {
      counts.set(call.thinking, (counts.get(call.thinking) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
};

const RATE_LIMIT = /rate[ _-]?limit|too many requests|\b429\b/i;

/** "retry 2 of 3 · failed 0:42 ago" plus the first line of the error, or "rate limit". */
export const retryLabel = (call: CallView, now: number): { label: string; reason: string } => {
  const last = call.attempts.at(-1);
  const pass = (last?.round ?? 1) + 1;
  const ago = last?.finishedAt ? formatClock(now - Date.parse(last.finishedAt)) : "";
  const error = last?.error ?? call.error ?? "";
  return {
    label: `retry ${Math.min(pass, 3)} of 3${ago ? ` · failed ${ago} ago` : ""}`,
    reason: RATE_LIMIT.test(error) ? "rate limit" : (error.split("\n")[0] ?? ""),
  };
};

const ROUND_REQUEST = /^r(\d+)-s(\d+)$/;

/** seed-07 stays seed-07, r03-s2 reads r3·2; anything else is the raw id. */
export const shortCallLabel = (id: string): string => {
  const request = ROUND_REQUEST.exec(id);
  return request ? `r${Number(request[1])}·${Number(request[2])}` : id;
};

export const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${String(value)}`);
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** "12 s", "4 min 12 s", "2 h 05 min". */
export const formatDuration = (ms: number): string => {
  const safe = Math.max(0, ms);
  if (safe < MINUTE) {
    return `${Math.floor(safe / SECOND)} s`;
  }
  if (safe < HOUR) {
    return `${Math.floor(safe / MINUTE)} min ${Math.floor((safe % MINUTE) / SECOND)} s`;
  }
  return `${Math.floor(safe / HOUR)} h ${String(Math.floor((safe % HOUR) / MINUTE)).padStart(2, "0")} min`;
};

/** "0:42", "2:14", "1:02:03": the compact clock dense rows use. */
export const formatClock = (ms: number): string => {
  const total = Math.floor(Math.max(0, ms) / SECOND);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
};

/** "2 min", "3 h", "just now": how long ago, for titles and waiting times. */
export const formatAgo = (ms: number): string => {
  const safe = Math.max(0, ms);
  if (safe < MINUTE) {
    return "just now";
  }
  if (safe < HOUR) {
    return `${Math.floor(safe / MINUTE)} min`;
  }
  if (safe < 48 * HOUR) {
    return `${Math.floor(safe / HOUR)} h`;
  }
  return `${Math.floor(safe / (24 * HOUR))} d`;
};

/** A CLI duration ("90m", "3h", "45") in milliseconds, or undefined when it does not parse. */
export const durationMs = (value: string): number | undefined => {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value);
  if (!match) {
    return undefined;
  }
  const factors: Record<string, number> = { ms: 1, s: SECOND, m: MINUTE, h: HOUR };
  return Number(match[1]) * (factors[match[2] ?? "s"] ?? SECOND);
};

export const formatLimit = (value: string): string => {
  const ms = durationMs(value);
  return ms === undefined ? value : formatDuration(ms);
};

export const formatBytes = (size: number): string => {
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
};

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export const formatDate = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : DATE_FORMAT.format(date);
};

export const attemptDuration = (startedAt: string, finishedAt: string | undefined, now: number): number => {
  return (finishedAt ? Date.parse(finishedAt) : now) - Date.parse(startedAt);
};

/** Time a call has taken across its attempts; a running one counts up to `now`. */
export const callDuration = (call: CallView, now: number): number => {
  const first = call.attempts[0];
  if (!first) {
    return 0;
  }
  const last = call.attempts.at(-1);
  return attemptDuration(first.startedAt, last?.finishedAt, now);
};

export const isMarkdownPath = (path: string): boolean => {
  return /\.md$/i.test(path);
};
