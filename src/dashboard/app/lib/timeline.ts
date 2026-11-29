/**
 * The Flow tab's call waterfall, laid out as plain numbers: one shared time axis and the lanes on it.
 * Pure so it can be unit-tested and recomputed cheaply; RunTimeline only paints what this returns.
 */
import { callState, formatClock, type CallState, type MarkState } from "./format.ts";
import type { Block } from "./parse/types.ts";
import type { CallView, RunSummaryView } from "./schema.ts";

/** "run": the whole run from its first call. "stage": zoomed to the running (or last) block. */
export type TimelineScope = "run" | "stage";

export type TimelineBlock = Pick<Block, "key" | "title" | "calls" | "state">;

export type TimelineInput = {
  calls: readonly CallView[];
  blocks: readonly TimelineBlock[];
  summary: Pick<RunSummaryView, "status" | "createdAt">;
  /** Wall clock, ms. */
  now: number;
  scope: TimelineScope;
  /** Finished blocks the user opened out of their rollup. */
  expanded?: ReadonlySet<string>;
};

/** A TimelineBar state; `queued` is the dashed backoff between a failed attempt and its retry. */
export type SegmentState = "running" | "done" | "failed" | "attempt-failed" | "queued";

export type TimelineSegment = {
  /** Stable per attempt, so a finishing attempt keeps its bar. */
  key: string;
  startMs: number;
  endMs: number;
  /** Position on the track, 0..1. */
  start: number;
  end: number;
  state: SegmentState;
  /** Still growing with the clock: its end is `now`. */
  open: boolean;
};

export type CallLane = {
  kind: "call";
  key: string;
  callId: string;
  blockKey: string | undefined;
  mark: CallState;
  segments: readonly TimelineSegment[];
  firstStartMs: number;
  /** First start to last end; a live call counts up to `now`. */
  durationMs: number;
  live: boolean;
};

export type RollupLane = {
  kind: "rollup";
  key: string;
  blockKey: string;
  title: string;
  mark: MarkState;
  count: number;
  failures: number;
  /** The block's wall time, first start to last end. */
  durationMs: number;
  start: number;
  end: number;
  state: "done" | "failed";
};

export type WaitLane = {
  kind: "wait";
  key: "wait";
  label: "Waiting for your answers";
  startMs: number;
  start: number;
  end: number;
  durationMs: number;
};

export type TimelineLane = CallLane | RollupLane | WaitLane;

export type TimelineBreak = {
  startMs: number;
  endMs: number;
  pausedMs: number;
  /** Still going (the pause runs up to now): its end moves every tick, but nothing after it does. */
  open: boolean;
  /** Active time before the pause, ms. */
  activeAt: number;
  /** Where the `//` slot starts on the track, and its width, 0..1. */
  at: number;
  width: number;
};

export type TimelineTick = { at: number; label: string };

export type TimelineAxis = {
  startMs: number;
  /** Wall time the axis ends at, pauses included. */
  endMs: number;
  /** Time with at least one call running (or under 30 s idle), ms. */
  activeMs: number;
  /** Active time the track spans: a bucket while running, activeMs × 1.05 once done. */
  spanMs: number;
  /** The stepped ceiling while the run is live; undefined once the axis is locked. */
  bucketMs: number | undefined;
  /** Share of the track that maps active time, the rest goes to breaks. */
  activeShare: number;
  breaks: readonly TimelineBreak[];
  ticks: readonly TimelineTick[];
  /** Changes only when positions on the axis change; lanes use it to pick the step motion. */
  key: string;
};

export type TimelineLayout = {
  axis: TimelineAxis;
  lanes: readonly TimelineLane[];
  /** The block "stage" scope zooms to. */
  focusKey: string | undefined;
  /** Calls running now. */
  running: number;
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** An idle stretch longer than this becomes a `//` break. */
export const IDLE_GAP_MS = 30 * SECOND;
const BREAK_SHARE = 0.02;
const BREAKS_CAP = 0.2;
const BUCKETS = [30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR];
const BUCKET_FILL = 0.85;
const LOCKED_HEADROOM = 1.05;
/** Above this many calls, finished blocks fold into one rollup lane each. */
export const ROLLUP_ABOVE = 12;
const MIN_SPAN_MS = SECOND;
const TICK_STEPS = [SECOND, 2 * SECOND, 5 * SECOND, 10 * SECOND, 15 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR];
const MAX_TICKS = 5;
/** Ticks past this point would run their label off the track. */
const LAST_TICK_AT = 0.92;

/** The axis ceiling while running: 30 s, 1 m … 2 h, then 4 h, 8 h …; it steps up once activity passes 85% of it. */
export const bucketFor = (activeMs: number): number => {
  for (const bucket of BUCKETS) {
    if (activeMs <= bucket * BUCKET_FILL) {
      return bucket;
    }
  }
  let bucket = (BUCKETS.at(-1) ?? HOUR) * 2;
  while (activeMs > bucket * BUCKET_FILL) {
    bucket *= 2;
  }
  return bucket;
};

const tickStepFor = (spanMs: number): number => {
  const step = TICK_STEPS.find(candidate => spanMs / candidate <= MAX_TICKS);
  if (step !== undefined) {
    return step;
  }
  let doubled = (TICK_STEPS.at(-1) ?? HOUR) * 2;
  while (spanMs / doubled > MAX_TICKS) {
    doubled *= 2;
  }
  return doubled;
};

const parseMs = (iso: string | undefined): number | undefined => {
  if (iso === undefined) {
    return undefined;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

const clamp01 = (value: number): number => {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
};

/** Where a wall-clock time sits on the track: active time maps linearly, each pause fills its own slot. */
export const positionAt = (axis: Pick<TimelineAxis, "startMs" | "spanMs" | "activeShare" | "breaks">, ms: number): number => {
  const time = Math.max(axis.startMs, ms);
  const scale = axis.activeShare / axis.spanMs;
  let paused = 0;
  let slots = 0;
  for (const gap of axis.breaks) {
    if (time <= gap.startMs) {
      break;
    }
    if (time < gap.endMs) {
      return clamp01(gap.activeAt * scale + slots + ((time - gap.startMs) / gap.pausedMs) * gap.width);
    }
    paused += gap.pausedMs;
    slots += gap.width;
  }
  return clamp01((time - axis.startMs - paused) * scale + slots);
};

type Timed = { call: CallView; segments: Omit<TimelineSegment, "start" | "end">[]; mark: CallState; live: boolean };

/** Wall-clock spans of a call's attempts. Negative spans (clock skew) clamp to zero length. */
const timeCall = (call: CallView, runLive: boolean, now: number, lastActivity: number): Timed => {
  const live = runLive && call.status === "running";
  const mark = callState(call, { runRunning: runLive });
  const attempts = call.attempts.flatMap(attempt => {
    const startMs = parseMs(attempt.startedAt);
    return startMs === undefined ? [] : [{ attempt, startMs, finishedMs: parseMs(attempt.finishedAt) }];
  });
  const segments: Timed["segments"] = attempts.map(({ attempt, startMs, finishedMs }, index) => {
    const last = index === attempts.length - 1;
    const final = call.final === undefined ? last : attempt.n === call.final;
    const open = live && finishedMs === undefined;
    const endMs = Math.max(startMs, finishedMs ?? (open ? now : lastActivity));
    const state: SegmentState = !final || mark === "retrying" ? "attempt-failed" : open ? "running" : call.status === "failed" ? "failed" : "done";
    return { key: `a${attempt.n}`, startMs, endMs, state, open };
  });
  const lastSegment = segments.at(-1);
  if (mark === "retrying" && lastSegment !== undefined) {
    segments.push({ key: "backoff", startMs: lastSegment.endMs, endMs: Math.max(lastSegment.endMs, now), state: "queued", open: true });
  }
  return { call, segments, mark, live };
};

type Span = { startMs: number; endMs: number };

/** Idle stretches over 30 s between `startMs` and `endMs`: time when no call in view was running. */
const idleGaps = (busy: readonly Span[], startMs: number, endMs: number): Span[] => {
  const sorted = [...busy].sort((a, b) => a.startMs - b.startMs);
  const gaps: Span[] = [];
  let cursor = startMs;
  for (const span of sorted) {
    if (span.startMs - cursor > IDLE_GAP_MS) {
      gaps.push({ startMs: cursor, endMs: span.startMs });
    }
    cursor = Math.max(cursor, span.endMs);
  }
  if (endMs - cursor > IDLE_GAP_MS) {
    gaps.push({ startMs: cursor, endMs });
  }
  return gaps;
};

const buildAxis = (busy: readonly Span[], startMs: number, dataEndMs: number, live: boolean): TimelineAxis => {
  const gaps = idleGaps(busy, startMs, dataEndMs);
  const pausedTotal = gaps.reduce((sum, gap) => sum + gap.endMs - gap.startMs, 0);
  const activeMs = Math.max(0, dataEndMs - startMs - pausedTotal);
  const bucketMs = live ? bucketFor(activeMs) : undefined;
  const spanMs = Math.max(MIN_SPAN_MS, bucketMs ?? activeMs * LOCKED_HEADROOM);
  const width = gaps.length === 0 ? 0 : Math.min(BREAK_SHARE, BREAKS_CAP / gaps.length);
  const activeShare = 1 - width * gaps.length;
  const scale = activeShare / spanMs;

  let paused = 0;
  const breaks = gaps.map((gap, index): TimelineBreak => {
    const activeAt = gap.startMs - startMs - paused;
    paused += gap.endMs - gap.startMs;
    return { startMs: gap.startMs, endMs: gap.endMs, pausedMs: gap.endMs - gap.startMs, open: gap.endMs === dataEndMs, activeAt, at: activeAt * scale + index * width, width };
  });

  const step = tickStepFor(spanMs);
  const ticks: TimelineTick[] = [];
  for (let active = 0; active < spanMs; active += step) {
    const slots = breaks.filter(gap => gap.activeAt < active).length * width;
    const at = active * scale + slots;
    if (at > LAST_TICK_AT) {
      break;
    }
    ticks.push({ at, label: formatClock(active) });
  }

  const endMs = dataEndMs + Math.max(0, spanMs - activeMs);
  /* An open pause's end grows every tick without moving any bar, so it stays out of the key. */
  const key = `${startMs}|${spanMs}|${breaks.map(gap => `${gap.startMs}-${gap.open ? "open" : gap.endMs}`).join(",")}`;
  return { startMs, endMs, activeMs, spanMs, bucketMs, activeShare, breaks, ticks, key };
};

/** Lays out the run's calls on one axis; see the module doc and lib/timeline.test.ts for the rules. */
export const layoutTimeline = ({ calls, blocks, summary, now, scope, expanded }: TimelineInput): TimelineLayout => {
  const runLive = summary.status === "running";
  const awaiting = summary.status === "awaiting-answers";

  let lastActivity = parseMs(summary.createdAt) ?? now;
  for (const call of calls) {
    for (const attempt of call.attempts) {
      lastActivity = Math.max(lastActivity, parseMs(attempt.startedAt) ?? lastActivity, parseMs(attempt.finishedAt) ?? lastActivity);
    }
  }

  const timed = new Map<string, Timed>();
  for (const call of calls) {
    const entry = timeCall(call, runLive, now, lastActivity);
    if (entry.segments.length > 0) {
      timed.set(call.id, entry);
    }
  }
  const running = [...timed.values()].filter(entry => entry.live).length;

  const blockOf = new Map<string, string>();
  for (const block of blocks) {
    for (const call of block.calls) {
      blockOf.set(call.id, block.key);
    }
  }
  const withCalls = blocks.filter(block => block.calls.some(call => timed.has(call.id)));
  const runningBlock = withCalls.findLast(block => block.calls.some(call => timed.get(call.id)?.live === true));
  const lastBlock = withCalls.at(-1);
  /* While the run is live, the block that just finished stays open too, so its last call settles in view before it folds. */
  const settlingBlock = runLive ? withCalls.at(-2) : undefined;
  const focus = runningBlock ?? lastBlock;
  const inScope = scope === "stage" && focus !== undefined
    ? focus.calls.flatMap(call => timed.get(call.id) ?? [])
    : [...timed.values()];

  /* The pause starts at the run's last recorded activity; queued slots have no record, so they get no lane. */
  const wait = awaiting ? { startMs: lastActivity, endMs: Math.max(now, lastActivity) } : undefined;
  const busy = inScope.flatMap(entry => entry.segments);
  const firstStart = busy.reduce((min, span) => Math.min(min, span.startMs), Number.POSITIVE_INFINITY);
  const startMs = Number.isFinite(firstStart) ? firstStart : (wait?.startMs ?? now);
  const dataEndMs = Math.max(startMs, ...busy.map(span => span.endMs), runLive || awaiting ? now : startMs);
  const axis = buildAxis(busy, startMs, dataEndMs, runLive);
  const place = (ms: number): number => positionAt(axis, ms);

  const callLane = (entry: Timed): CallLane => {
    const segments = entry.segments.map(segment => ({ ...segment, start: place(segment.startMs), end: place(segment.endMs) }));
    const firstStartMs = Math.min(...entry.segments.map(segment => segment.startMs));
    const lastEndMs = Math.max(...entry.segments.map(segment => segment.endMs));
    return {
      kind: "call",
      key: `call:${entry.call.id}`,
      callId: entry.call.id,
      blockKey: blockOf.get(entry.call.id),
      mark: entry.mark,
      segments,
      firstStartMs,
      durationMs: Math.max(0, lastEndMs - firstStartMs),
      live: entry.live,
    };
  };

  const lanes: TimelineLane[] = [];
  const rollups = scope === "run" && calls.length > ROLLUP_ABOVE;
  const laid = new Set<string>();
  for (const block of scope === "stage" && focus !== undefined ? [focus] : withCalls) {
    const entries = block.calls.flatMap(call => timed.get(call.id) ?? []);
    for (const entry of entries) {
      laid.add(entry.call.id);
    }
    const keepOpen = block === runningBlock || block === lastBlock || block === settlingBlock || expanded?.has(block.key) === true || entries.some(entry => entry.live);
    if (rollups && !keepOpen) {
      const spans = entries.flatMap(entry => entry.segments);
      const first = Math.min(...spans.map(span => span.startMs));
      const last = Math.max(...spans.map(span => span.endMs));
      lanes.push({
        kind: "rollup",
        key: `block:${block.key}`,
        blockKey: block.key,
        title: block.title,
        mark: block.state,
        count: block.calls.length,
        failures: block.calls.filter(call => call.status === "failed").length,
        durationMs: Math.max(0, last - first),
        start: place(first),
        end: place(last),
        state: block.state === "failed" ? "failed" : "done",
      });
      continue;
    }
    lanes.push(...entries.map(callLane));
  }
  if (scope === "run") {
    lanes.push(...inScope.filter(entry => !laid.has(entry.call.id)).map(callLane));
  }
  if (wait !== undefined) {
    lanes.push({ kind: "wait", key: "wait", label: "Waiting for your answers", startMs: wait.startMs, start: place(wait.startMs), end: place(wait.endMs), durationMs: wait.endMs - wait.startMs });
  }

  return { axis, lanes, focusKey: focus?.key, running };
};
