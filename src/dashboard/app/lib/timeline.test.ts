import { describe, expect, test } from "bun:test";
import type { CallView, RunStatusName } from "./schema.ts";
import { bucketFor, layoutTimeline, type CallLane, type RollupLane, type TimelineBlock, type TimelineInput, type TimelineLayout, type WaitLane } from "./timeline.ts";

const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const iso = (seconds: number): string => new Date(T0 + seconds * SECOND).toISOString();

type AttemptSpec = { start: number; end?: number; error?: string };

const makeCall = (id: string, status: CallView["status"], attempts: AttemptSpec[], final?: number): CallView => ({
  id,
  kind: "seed",
  rawKind: "seed",
  model: null,
  thinking: "high",
  thinkingLevel: "high",
  tools: "none",
  status,
  final,
  attempts: attempts.map((spec, index) => ({
    n: index + 1,
    round: index + 1,
    formatRetry: false,
    promptFile: `calls/${id}.${index + 1}.prompt.md`,
    startedAt: iso(spec.start),
    finishedAt: spec.end === undefined ? undefined : iso(spec.end),
    error: spec.error,
  })),
});

const done = (id: string, start: number, end: number): CallView => makeCall(id, "done", [{ start, end }], 1);

const block = (key: string, calls: CallView[], state: TimelineBlock["state"] = "done"): TimelineBlock => ({ key, title: key, calls, state });

const layout = (input: Partial<TimelineInput> & { blocks: TimelineBlock[]; status: RunStatusName }): TimelineLayout => layoutTimeline({
  calls: input.calls ?? input.blocks.flatMap(item => item.calls),
  blocks: input.blocks,
  summary: { status: input.status, createdAt: iso(0) },
  now: input.now ?? T0,
  scope: input.scope ?? "run",
  expanded: input.expanded,
});

const callLanes = (result: TimelineLayout): CallLane[] => result.lanes.filter((lane): lane is CallLane => lane.kind === "call");

/** Every number a lane or the ruler feeds into a transform. */
const positions = (result: TimelineLayout): number[] => [
  ...result.axis.ticks.map(tick => tick.at),
  ...result.axis.breaks.flatMap(gap => [gap.at, gap.width]),
  ...result.lanes.flatMap(lane => (lane.kind === "call" ? lane.segments.flatMap(segment => [segment.start, segment.end]) : [lane.start, lane.end])),
];

const expectSane = (result: TimelineLayout): void => {
  for (const value of positions(result)) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(1);
  }
};

describe("bucketFor", () => {
  test("steps through the fixed buckets at 85% of each", () => {
    expect(bucketFor(0)).toBe(30 * SECOND);
    expect(bucketFor(25.5 * SECOND)).toBe(30 * SECOND);
    expect(bucketFor(26 * SECOND)).toBe(MINUTE);
    expect(bucketFor(52 * SECOND)).toBe(2 * MINUTE);
    expect(bucketFor(4.5 * MINUTE)).toBe(10 * MINUTE);
    expect(bucketFor(50 * MINUTE)).toBe(HOUR);
    expect(bucketFor(1.7 * HOUR)).toBe(2 * HOUR);
  });

  test("keeps doubling past 2 h so bars never run off the track", () => {
    expect(bucketFor(1.8 * HOUR)).toBe(4 * HOUR);
    expect(bucketFor(3.5 * HOUR)).toBe(8 * HOUR);
    expect(bucketFor(7 * HOUR)).toBe(16 * HOUR);
    expect(bucketFor(30 * HOUR)).toBe(64 * HOUR);
  });

  test("a live run uses the bucket, and a running bar stays inside the track", () => {
    const running = makeCall("seed-01", "running", [{ start: 0 }]);
    const result = layout({ blocks: [block("approach", [running], "running")], status: "running", now: T0 + 26 * SECOND });
    expect(result.axis.bucketMs).toBe(MINUTE);
    expect(result.axis.spanMs).toBe(MINUTE);
    const [segment] = callLanes(result)[0]?.segments ?? [];
    expect(segment?.state).toBe("running");
    expect(segment?.open).toBe(true);
    expect(segment?.end).toBeCloseTo(26 / 60, 5);
    expect(result.running).toBe(1);
  });

  test("a finished run locks the axis to its active span × 1.05", () => {
    const result = layout({ blocks: [block("approach", [done("seed-01", 0, 40)])], status: "completed", now: T0 + 5 * HOUR });
    expect(result.axis.bucketMs).toBeUndefined();
    expect(result.axis.activeMs).toBe(40 * SECOND);
    expect(result.axis.spanMs).toBeCloseTo(42 * SECOND, 5);
    expect(result.axis.ticks.map(tick => tick.label)).toEqual(["0:00", "0:10", "0:20", "0:30"]);
  });
});

describe("idle-gap compression", () => {
  test("a pause over 30 s takes a 2% break and the rest maps linearly", () => {
    const result = layout({ blocks: [block("approach", [done("seed-01", 0, 10), done("seed-02", 100, 110)])], status: "completed" });
    const [gap] = result.axis.breaks;
    expect(result.axis.breaks).toHaveLength(1);
    expect(gap?.pausedMs).toBe(90 * SECOND);
    expect(gap?.width).toBe(0.02);
    expect(result.axis.activeMs).toBe(20 * SECOND);
    const [first, second] = callLanes(result);
    const scale = 0.98 / (21 * SECOND);
    expect(first?.segments[0]?.end).toBeCloseTo(10 * SECOND * scale, 6);
    expect(second?.segments[0]?.start).toBeCloseTo(10 * SECOND * scale + 0.02, 6);
    expect(second?.durationMs).toBe(10 * SECOND);
  });

  test("gaps of 30 s or less stay on the axis", () => {
    const result = layout({ blocks: [block("approach", [done("seed-01", 0, 10), done("seed-02", 40, 50)])], status: "completed" });
    expect(result.axis.breaks).toHaveLength(0);
    expect(result.axis.activeMs).toBe(50 * SECOND);
  });

  test("a gap covered by another running call is not idle", () => {
    const long = done("seed-01", 0, 200);
    const result = layout({ blocks: [block("approach", [long, done("seed-02", 0, 10), done("seed-03", 150, 160)])], status: "completed" });
    expect(result.axis.breaks).toHaveLength(0);
  });

  test("all breaks together never take more than 20% of the track", () => {
    const calls = Array.from({ length: 15 }, (_, index) => done(`seed-${index}`, index * 70, index * 70 + 10));
    const result = layout({ blocks: [block("approach", calls)], status: "completed" });
    expect(result.axis.breaks).toHaveLength(14);
    const total = result.axis.breaks.reduce((sum, gap) => sum + gap.width, 0);
    expect(total).toBeCloseTo(0.2, 9);
    expect(result.axis.activeShare).toBeCloseTo(0.8, 9);
    expectSane(result);
  });
});

describe("clock skew", () => {
  test("a finish before its start clamps to zero length", () => {
    const skewed = makeCall("seed-01", "done", [{ start: 30, end: 20 }], 1);
    const result = layout({ blocks: [block("approach", [done("seed-00", 0, 10), skewed])], status: "completed" });
    const lane = callLanes(result).find(item => item.callId === "seed-01");
    expect(lane?.durationMs).toBe(0);
    expect(lane?.segments[0]?.end).toBe(lane?.segments[0]?.start);
    expectSane(result);
  });

  test("a running call that starts after the page's clock never goes negative", () => {
    const running = makeCall("seed-01", "running", [{ start: 60 }]);
    const result = layout({ blocks: [block("approach", [running], "running")], status: "running", now: T0 + 50 * SECOND });
    const lane = callLanes(result)[0];
    expect(lane?.durationMs).toBe(0);
    expect(result.axis.activeMs).toBe(0);
    expectSane(result);
  });

  test("unparseable timestamps are skipped instead of producing NaN", () => {
    const broken: CallView = { ...done("seed-01", 0, 10), attempts: [{ ...done("x", 0, 1).attempts[0]!, startedAt: "not a date" }] };
    const result = layout({ blocks: [block("approach", [broken, done("seed-02", 0, 10)])], status: "completed" });
    expect(callLanes(result).map(lane => lane.callId)).toEqual(["seed-02"]);
    expectSane(result);
  });
});

describe("rollups", () => {
  const blocksOf = (finalState: TimelineBlock["state"] = "done"): TimelineBlock[] => {
    const setup = block("setup", Array.from({ length: 5 }, (_, index) => done(`probe-${index}`, index, index + 5)));
    const failing = makeCall("seed-4", "failed", [{ start: 20, end: 25, error: "boom" }]);
    const seeds = block("approach", [...Array.from({ length: 4 }, (_, index) => done(`seed-${index}`, 10 + index, 20 + index)), failing], "failed");
    const round = block("round-1", Array.from({ length: 5 }, (_, index) => done(`r01-s${index}`, 30 + index, 40 + index)), finalState);
    return [setup, seeds, round];
  };

  test("over 12 calls, finished blocks fold into one lane each and the last block stays open", () => {
    const result = layout({ blocks: blocksOf(), status: "completed" });
    const rollups = result.lanes.filter((lane): lane is RollupLane => lane.kind === "rollup");
    expect(rollups.map(lane => lane.blockKey)).toEqual(["setup", "approach"]);
    expect(rollups[0]).toMatchObject({ count: 5, failures: 0, durationMs: 9 * SECOND, state: "done" });
    expect(rollups[1]).toMatchObject({ count: 5, failures: 1, durationMs: 15 * SECOND, state: "failed" });
    expect(callLanes(result).map(lane => lane.blockKey)).toEqual(Array(5).fill("round-1"));
    expectSane(result);
  });

  test("an opened rollup lays out its calls", () => {
    const result = layout({ blocks: blocksOf(), status: "completed", expanded: new Set(["setup"]) });
    expect(result.lanes.map(lane => lane.kind)).toEqual([...Array(5).fill("call"), "rollup", ...Array(5).fill("call")]);
  });

  test("a live run keeps the running block and the one that just finished open, and folds the rest", () => {
    const blocks = blocksOf("running");
    const live = block("round-1", [...(blocks[2]?.calls ?? []), makeCall("r01-s9", "running", [{ start: 45 }])], "running");
    const result = layout({ blocks: [blocks[0]!, blocks[1]!, live], status: "running", now: T0 + 50 * SECOND });
    expect(result.lanes.filter((lane): lane is RollupLane => lane.kind === "rollup").map(lane => lane.blockKey)).toEqual(["setup"]);
    expect(callLanes(result).at(-1)).toMatchObject({ callId: "r01-s9", live: true, mark: "running" });
  });

  test("12 calls or fewer never fold", () => {
    const blocks = blocksOf().map(item => ({ ...item, calls: item.calls.slice(0, 4) }));
    expect(layout({ blocks, status: "completed" }).lanes.every(lane => lane.kind === "call")).toBe(true);
  });

  test("the stage scope never folds", () => {
    const result = layout({ blocks: blocksOf(), status: "completed", scope: "stage" });
    expect(result.lanes.every(lane => lane.kind === "call")).toBe(true);
  });
});

describe("stage scope", () => {
  test("zooms to the running block", () => {
    const early = block("approach", [done("seed-01", 0, 300)]);
    const live = block("round-1", [done("r01-s1", 400, 410), makeCall("r01-s2", "running", [{ start: 405 }])], "running");
    const result = layout({ blocks: [early, live], status: "running", now: T0 + 420 * SECOND, scope: "stage" });
    expect(result.focusKey).toBe("round-1");
    expect(result.axis.startMs).toBe(T0 + 400 * SECOND);
    expect(result.axis.activeMs).toBe(20 * SECOND);
    expect(result.axis.bucketMs).toBe(30 * SECOND);
    expect(callLanes(result).map(lane => lane.callId)).toEqual(["r01-s1", "r01-s2"]);
    expect(callLanes(result)[0]?.segments[0]?.start).toBe(0);
  });

  test("falls back to the last block of a finished run", () => {
    const result = layout({ blocks: [block("approach", [done("seed-01", 0, 10)]), block("finish", [done("review", 20, 30)])], status: "completed", scope: "stage" });
    expect(result.focusKey).toBe("finish");
    expect(callLanes(result).map(lane => lane.callId)).toEqual(["review"]);
  });
});

describe("retries", () => {
  test("earlier failed attempts get their own segment beside the final one", () => {
    const retried = makeCall("seed-01", "done", [{ start: 0, end: 10, error: "rate limit" }, { start: 15, end: 40 }], 2);
    const result = layout({ blocks: [block("approach", [retried])], status: "completed" });
    const lane = callLanes(result)[0];
    expect(lane?.segments.map(segment => [segment.key, segment.state])).toEqual([["a1", "attempt-failed"], ["a2", "done"]]);
    expect(lane?.durationMs).toBe(40 * SECOND);
  });

  test("a call between attempts shows the failure and a growing backoff", () => {
    const retrying = makeCall("seed-01", "running", [{ start: 0, end: 10, error: "rate limit" }]);
    const result = layout({ blocks: [block("approach", [retrying], "running")], status: "running", now: T0 + 14 * SECOND });
    const lane = callLanes(result)[0];
    expect(lane?.mark).toBe("retrying");
    expect(lane?.live).toBe(true);
    expect(lane?.segments.map(segment => [segment.state, segment.open])).toEqual([["attempt-failed", false], ["queued", true]]);
    expect(lane?.durationMs).toBe(14 * SECOND);
  });

  test("a failed call ends red after its failed retries", () => {
    const failed = makeCall("seed-01", "failed", [{ start: 0, end: 5, error: "a" }, { start: 6, end: 9, error: "b" }]);
    const lane = callLanes(layout({ blocks: [block("approach", [failed], "failed")], status: "failed" }))[0];
    expect(lane?.segments.map(segment => segment.state)).toEqual(["attempt-failed", "failed"]);
    expect(lane?.mark).toBe("failed");
  });

  test("a stopped run's open attempt ends at the last activity and reads interrupted", () => {
    const open = makeCall("seed-01", "running", [{ start: 0 }]);
    const result = layout({ blocks: [block("approach", [open, done("seed-02", 0, 30)], "interrupted")], status: "stopped", now: T0 + 3 * HOUR });
    const lane = callLanes(result)[0];
    expect(lane).toMatchObject({ mark: "interrupted", live: false, durationMs: 30 * SECOND });
    expect(result.running).toBe(0);
    expectSane(result);
  });
});

describe("awaiting answers", () => {
  test("adds a wait lane from the pause to now, and the overnight pause takes one break", () => {
    const intent = done("intent", 10, 60);
    const result = layout({ blocks: [block("setup", [done("probe", 0, 5)]), block("intent", [intent])], status: "awaiting-answers", now: T0 + 60 * SECOND + 8 * HOUR });
    const wait = result.lanes.find((lane): lane is WaitLane => lane.kind === "wait");
    expect(wait).toMatchObject({ label: "Waiting for your answers", startMs: T0 + 60 * SECOND, durationMs: 8 * HOUR });
    expect(result.axis.breaks).toHaveLength(1);
    expect(result.axis.breaks[0]?.pausedMs).toBe(8 * HOUR);
    // The 5 s gap between the probe and the intent call is short, so it stays active time.
    expect(result.axis.activeMs).toBe(60 * SECOND);
    expect(wait?.end).toBeCloseTo((wait?.start ?? 0) + 0.02, 6);
    expect(result.lanes.at(-1)?.kind).toBe("wait");
    expect(callLanes(result).map(lane => lane.callId)).toEqual(["probe", "intent"]);
    expectSane(result);
  });

  test("a growing pause leaves the axis key alone, so finished lanes do not re-render", () => {
    const blocks = [block("intent", [done("intent", 0, 60)])];
    const later = (hours: number): TimelineLayout => layout({ blocks, status: "awaiting-answers", now: T0 + 60 * SECOND + hours * HOUR });
    expect(later(1).axis.breaks[0]?.open).toBe(true);
    expect(later(1).axis.key).toBe(later(9).axis.key);
    expect(later(9).lanes.find(lane => lane.kind === "wait")?.end).toBeCloseTo(later(1).lanes.find(lane => lane.kind === "wait")?.end ?? -1, 9);
  });

  test("no wait lane once the run moves on", () => {
    const result = layout({ blocks: [block("intent", [done("intent", 0, 60)])], status: "completed", now: T0 + 8 * HOUR });
    expect(result.lanes.some(lane => lane.kind === "wait")).toBe(false);
    expect(result.axis.breaks).toHaveLength(0);
  });
});
