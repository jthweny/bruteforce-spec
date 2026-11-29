import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FC } from "react";
import { liveFiles } from "../../../api.ts";
import type { LiveStore } from "../../hooks/liveStore.ts";
import { clockJumped, useClock, useClockWhile } from "../../hooks/useClock.ts";
import { useInspectorActions, useIsOpenCall } from "../../hooks/useInspector.ts";
import { useStoredDraft } from "../../hooks/useStoredDraft.ts";
import { cn } from "../../lib/cn.ts";
import { MARK_LABELS, formatClock, formatDate, formatDuration, openAttempt, shortCallLabel } from "../../lib/format.ts";
import { ROLLUP_ABOVE, layoutTimeline, positionAt, type CallLane, type RollupLane, type TimelineAxis, type TimelineBreak, type TimelineInput, type TimelineLayout, type TimelineScope, type TimelineSegment, type WaitLane } from "../../lib/timeline.ts";
import type { Block } from "../../lib/parse/types.ts";
import type { CallView, RunDetailView } from "../../lib/schema.ts";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { MIN_BAR_SHARE, TimelineBar, type BarMotion, type BarState } from "../../ui/TimelineBar.tsx";
import { panel, segment, segmentGroup } from "../../ui/styles.ts";

type RunTimelineProps = {
  blocks: readonly Block[];
  detail: RunDetailView;
  /** The run's live text, for telling a streaming call from a silent one. */
  live: LiveStore;
};

const OPEN_KEY = "bf-timeline-open";
const BODY_ID = "flow-timeline-body";

/** The label column: also the left inset of the break guides drawn over the lanes. */
const LABEL_COLUMN = "w-32 lg:w-44";

/**
 * The Trigger.dev-style waterfall at the top of the Flow tab: one lane per call on a shared axis. The panel
 * itself re-renders on run updates and axis changes only; running lanes follow the clock on their own.
 */
export const RunTimeline: FC<RunTimelineProps> = ({ blocks, detail, live }) => {
  const [open, setOpen] = useStoredDraft(OPEN_KEY, true);
  const [chosenScope, setScope] = useState<TimelineScope>("run");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [axisNow, setAxisNow] = useState(() => Date.now());
  const { calls, summary } = detail;
  const scoped = calls.length > ROLLUP_ABOVE;
  const scope = scoped ? chosenScope : "run";
  const ticking = summary.status === "running" || summary.status === "awaiting-answers";

  const input = useMemo<Omit<TimelineInput, "now">>(() => ({ calls, blocks, summary, scope, expanded }), [calls, blocks, summary, scope, expanded]);
  const layout = useMemo(() => layoutTimeline({ ...input, now: axisNow }), [input, axisNow]);
  const callsById = useMemo(() => new Map(calls.map(call => [call.id, call])), [calls]);
  const { open: openCall } = useInspectorActions();
  const expand = useCallback((key: string) => setExpanded(previous => new Set(previous).add(key)), []);

  return (
    <section aria-label="Timeline" className={panel({ layer: "surface", class: "min-w-0 overflow-hidden" })}>
      {ticking && <AxisClock input={input} axisKey={layout.axis.key} onChange={setAxisNow} />}
      <div className={cn("flex h-7 items-center gap-2 pr-0.5", open && "border-b border-line")}>
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={BODY_ID}
            onClick={() => setOpen(previous => !previous)}
            className="flex h-7 w-full min-w-0 items-center gap-2 px-2 text-left hover:bg-sunken"
          >
            <span aria-hidden="true" className="w-3 text-ink-2">{open ? "▾" : "▸"}</span>
            <span className="font-heading tracking-heading">Timeline</span>
            <span className="truncate text-xs text-ink-2 tabular-nums">
              {calls.length} {calls.length === 1 ? "call" : "calls"}{summary.status === "running" && ` · ${layout.running} running`}
            </span>
          </button>
        </h2>
        {scoped && (
          <div role="group" aria-label="Timeline scope" className={segmentGroup()}>
            <button type="button" aria-pressed={scope === "run"} onClick={() => setScope("run")} className={segment()}>Full run</button>
            <button type="button" aria-pressed={scope === "stage"} onClick={() => setScope("stage")} className={segment()}>Active stage</button>
          </div>
        )}
      </div>
      {open && (
        <div id={BODY_ID} className="max-h-64 overflow-auto overscroll-contain">
          <div className="relative min-w-160 lg:min-w-0">
            <TimelineBody layout={layout} callsById={callsById} live={live} onOpen={openCall} onExpand={expand} />
          </div>
        </div>
      )}
    </section>
  );
};

type AxisClockProps = { input: Omit<TimelineInput, "now">; axisKey: string; onChange: (now: number) => void };

/**
 * Follows the clock for the panel without re-rendering it: it hands a new `now` up only when the axis would
 * move (a bucket step, a pause turning into a break), so finished lanes stay still between steps.
 */
const AxisClock: FC<AxisClockProps> = ({ input, axisKey, onChange }) => {
  const now = useClock();
  const nextKey = useMemo(() => layoutTimeline({ ...input, now }).axis.key, [input, now]);
  useEffect(() => {
    if (nextKey !== axisKey) {
      onChange(now);
    }
  }, [axisKey, nextKey, now, onChange]);
  return null;
};

type TimelineBodyProps = {
  layout: TimelineLayout;
  callsById: ReadonlyMap<string, CallView>;
  live: LiveStore;
  onOpen: (id: string) => void;
  onExpand: (key: string) => void;
};

const TimelineBody: FC<TimelineBodyProps> = ({ layout, callsById, live, onOpen, onExpand }) => {
  const { axis, lanes } = layout;
  const [trackPx, setTrackPx] = useState(0);
  const trackRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const observer = new ResizeObserver(([entry]) => setTrackPx(Math.round(entry?.contentRect.width ?? 0)));
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <div className="sticky top-0 z-3 flex h-5 border-b border-line-solid bg-surface">
        <div className={cn("sticky left-0 z-1 shrink-0 border-r border-line bg-surface", LABEL_COLUMN)} />
        <div ref={trackRef} className="relative mx-2 min-w-0 flex-1 overflow-hidden">
          {axis.ticks.map(tick => (
            <span
              key={tick.label}
              aria-hidden="true"
              data-timeline=""
              className="pointer-events-none absolute inset-0"
              style={{ transform: `translateX(${tick.at * 100}%)`, transition: TRANSFORM_TIMING.step }}
            >
              <span className="absolute bottom-0 left-0 h-1.5 w-px bg-line-strong" />
              <span className="absolute top-1/2 left-1 -translate-y-1/2 font-mono text-xs leading-none text-ink-3 tabular-nums">{tick.label}</span>
            </span>
          ))}
          {axis.breaks.map(gap => (
            <span
              key={gap.startMs}
              title={pauseText(gap)}
              className="absolute inset-y-0 flex cursor-help items-center justify-center bg-surface font-mono text-xs leading-none text-ink-3"
              style={{ left: `${gap.at * 100}%`, width: `${gap.width * 100}%` }}
            >
              <span aria-hidden="true">//</span>
              <span className="sr-only">{pauseText(gap)}</span>
            </span>
          ))}
        </div>
      </div>
      <div className="relative">
        {axis.breaks.length > 0 && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-2 left-34 z-1 lg:left-46">
            {axis.breaks.map(gap => (
              <span key={gap.startMs} className="absolute inset-y-0 border-l border-dashed border-line-strong opacity-60" style={{ left: `${(gap.at + gap.width / 2) * 100}%` }} />
            ))}
          </div>
        )}
        {lanes.map(lane => {
          if (lane.kind === "rollup") {
            return <RollupRow key={lane.key} lane={lane} trackPx={trackPx} onExpand={onExpand} />;
          }
          if (lane.kind === "wait") {
            return <WaitRow key={lane.key} lane={lane} trackPx={trackPx} />;
          }
          const call = callsById.get(lane.callId);
          const streamFile = lane.live && call !== undefined ? openAttempt(call)?.promptFile : undefined;
          return <CallRow key={lane.key} lane={lane} axis={axis} trackPx={trackPx} streamFile={streamFile} live={live} onOpen={onOpen} />;
        })}
      </div>
    </>
  );
};

/** The `//` tooltip: how long no call ran; a pause still running gives its start, which a tick cannot outdate. */
const pauseText = (gap: TimelineBreak): string => {
  return gap.open ? `Paused since ${formatDate(new Date(gap.startMs).toISOString())}: no call is running` : `Paused ${formatDuration(gap.pausedMs)}: no call ran`;
};

/** Matches TimelineBar's own timings, so a duration label moves with its bar. */
const TRANSFORM_TIMING: Record<BarMotion, string> = {
  live: "transform 1000ms linear",
  step: "transform 320ms var(--ease-in-out)",
  none: "transform 0s",
};

type LabelPlace = "inside" | "after" | "before";

/** Geist Mono at 11 px is 0.6 em a character; 56 px is the least a bar needs to hold its own time. */
const CHAR_PX = 6.6;
const INSIDE_MIN_PX = 56;
const LABEL_GAP_PX = 6;

/**
 * Inside the last bar when it is wide enough, else right of the lane, else left of the lane's first start when
 * the axis ends too soon.
 */
const placeLabel = (text: string, lane: LabelSpan, trackPx: number): LabelPlace => {
  const textPx = text.length * CHAR_PX + LABEL_GAP_PX * 2;
  if ((lane.end - lane.barStart) * trackPx >= Math.max(INSIDE_MIN_PX, textPx)) return "inside";
  if ((1 - lane.end) * trackPx >= textPx || lane.start * trackPx < textPx) return "after";
  return "before";
};

const INSIDE_TONES: Record<BarState, string> = {
  "running": "text-on-accent",
  "silent": "text-ink",
  "done": "text-on-bar-done",
  "failed": "text-on-bad",
  "attempt-failed": "text-bad",
  "wait": "text-wait",
  "queued": "text-ink-2",
};

/** Track positions: the lane's first start, the last bar's start and the lane's end. */
type LabelSpan = { start: number; barStart: number; end: number };

type DurationLabelProps = { text: string; span: LabelSpan; state: BarState; trackPx: number; motion: BarMotion; snap: boolean };

/** A sibling of the bar, moved only with translateX: it is never inside a scaled element. */
const DurationLabel: FC<DurationLabelProps> = ({ text, span, state, trackPx, motion, snap }) => {
  const place = trackPx > 0 ? placeLabel(text, span, trackPx) : "after";
  // After the bar means after its drawn edge, which a very short bar extends to the minimum length.
  const anchor = place === "before" ? span.start : Math.min(1, Math.max(span.end, span.barStart + MIN_BAR_SHARE));
  return (
    <span
      aria-hidden="true"
      data-timeline=""
      data-snap={snap ? "" : undefined}
      className="pointer-events-none absolute inset-0"
      style={{ transform: `translateX(${anchor * 100}%)`, transition: TRANSFORM_TIMING[motion] }}
    >
      <span
        className={cn(
          "absolute top-1/2 -translate-y-1/2 font-mono text-xs leading-none whitespace-nowrap tabular-nums",
          place === "after" ? "left-1.5 text-ink-2" : "right-full mr-1.5",
          place === "inside" && cn(INSIDE_TONES[state], "transition-colors duration-(--dur-small) ease-out"),
          place === "before" && "text-ink-2",
        )}
      >
        {text}
      </span>
    </span>
  );
};

const ROW = "flex h-[22px] w-full min-w-0 items-center text-left";
const LABEL_CELL = cn("sticky left-0 z-2 flex h-full shrink-0 items-center gap-1.5 border-r border-line bg-inherit px-2", LABEL_COLUMN);
const TRACK_CELL = "relative mx-2 h-3.5 min-w-0 flex-1 overflow-hidden rounded-chip bg-sunken";
const BAR = "absolute inset-0";

const HAS_TEXT = /\S/;

/** Whether the open attempt has streamed anything; re-renders only when that answer flips. */
const useStreamed = (live: LiveStore, promptFile: string | undefined): boolean => {
  const paths = promptFile === undefined ? undefined : liveFiles(promptFile);
  const thinking = paths?.thinking;
  const output = paths?.output;
  const subscribe = useCallback((listener: () => void) => {
    if (thinking === undefined || output === undefined) return () => undefined;
    const stopThinking = live.subscribe(thinking, listener);
    const stopOutput = live.subscribe(output, listener);
    return () => {
      stopThinking();
      stopOutput();
    };
  }, [live, output, thinking]);
  return useSyncExternalStore(subscribe, () => {
    return thinking !== undefined && output !== undefined && (HAS_TEXT.test(live.get(thinking) ?? "") || HAS_TEXT.test(live.get(output) ?? ""));
  });
};

type CallRowProps = {
  lane: CallLane;
  axis: TimelineAxis;
  trackPx: number;
  /** The open attempt's prompt file while the call runs. */
  streamFile: string | undefined;
  live: LiveStore;
  onOpen: (id: string) => void;
};

/**
 * One call. The same component and DOM from start to finish (running → done keeps every bar element), so the
 * bars settle in place and StatusMark can play its check. Only a running call follows the clock.
 */
const CallRow: FC<CallRowProps> = memo(({ lane, axis, trackPx, streamFile, live, onOpen }) => {
  const clockNow = useClockWhile(lane.live);
  const streamed = useStreamed(live, lane.live ? streamFile : undefined);
  const isOpen = useIsOpenCall(lane.callId);
  const seenAxis = useRef(axis.key);
  const stepping = seenAxis.current !== axis.key;
  useEffect(() => {
    seenAxis.current = axis.key;
  }, [axis.key]);

  const silent = lane.live && lane.mark === "running" && streamFile !== undefined && !streamed;
  const snap = lane.live && clockJumped();
  const liveMotion: BarMotion = stepping ? "step" : "live";
  const growing = lane.live ? positionAt(axis, clockNow) : 0;
  const durationMs = lane.live ? Math.max(lane.durationMs, clockNow - lane.firstStartMs) : lane.durationMs;
  const mark = silent ? "silent" : lane.mark;
  const label = shortCallLabel(lane.callId);
  const time = formatClock(durationMs);
  const barState = (segment: TimelineSegment): BarState => (segment.state === "running" && silent ? "silent" : segment.state);
  const ends = lane.segments.map(segment => (segment.open ? Math.max(segment.end, growing) : segment.end));
  const last = lane.segments.at(-1);
  const span: LabelSpan = { start: lane.segments[0]?.start ?? 0, barStart: last?.start ?? 0, end: ends.at(-1) ?? 0 };
  const attempts = lane.segments.filter(segment => segment.key !== "backoff").length;

  return (
    <button
      type="button"
      onClick={() => onOpen(lane.callId)}
      aria-label={`${label}, ${MARK_LABELS[mark]}, ${time}`}
      aria-expanded={isOpen}
      title={`${lane.callId} · ${MARK_LABELS[mark]} · ${time}`}
      className={cn(ROW, "bg-surface hover:bg-sunken focus-visible:bg-sunken", isOpen && "ring-1 ring-accent ring-inset")}
    >
      <span className={LABEL_CELL}>
        <StatusMark state={mark} />
        <span className="truncate font-mono text-xs">{label}</span>
        {attempts > 1 && <span className="ml-auto text-xs text-ink-3 tabular-nums" title={`${attempts} attempts`}>×{attempts}</span>}
      </span>
      <span className={TRACK_CELL}>
        {lane.segments.map((segment, index) => (
          <TimelineBar
            key={segment.key}
            start={segment.start}
            end={ends[index] ?? segment.end}
            state={barState(segment)}
            motion={segment.open ? liveMotion : "step"}
            snap={snap}
            stripes
            className={BAR}
          />
        ))}
        {last !== undefined && (
          <DurationLabel text={time} span={span} state={barState(last)} trackPx={trackPx} motion={last.open ? liveMotion : "step"} snap={snap} />
        )}
      </span>
    </button>
  );
}, (previous, next) => {
  return previous.axis.key === next.axis.key
    && previous.trackPx === next.trackPx
    && previous.streamFile === next.streamFile
    && previous.live === next.live
    && previous.onOpen === next.onOpen
    && sameCallLane(previous.lane, next.lane);
});
CallRow.displayName = "CallRow";

const sameCallLane = (a: CallLane, b: CallLane): boolean => {
  return a.callId === b.callId && a.mark === b.mark && a.live === b.live && a.durationMs === b.durationMs && a.firstStartMs === b.firstStartMs
    && a.segments.length === b.segments.length
    && a.segments.every((segment, index) => {
      const other = b.segments[index];
      return other !== undefined && segment.key === other.key && segment.state === other.state && segment.open === other.open && segment.start === other.start && segment.end === other.end;
    });
};

type RollupRowProps = { lane: RollupLane; trackPx: number; onExpand: (key: string) => void };

/** A finished block folded into one lane; a click lays its calls out again. */
const RollupRow: FC<RollupRowProps> = ({ lane, trackPx, onExpand }) => {
  const time = formatClock(lane.durationMs);
  const failed = lane.failures > 0 ? ` · ${lane.failures} failed` : "";
  const spoken = `${lane.title}, ${lane.count} calls${failed}, ${time}. Show its calls`;
  return (
    <button type="button" aria-expanded={false} aria-label={spoken} title={spoken} onClick={() => onExpand(lane.blockKey)} className={cn(ROW, "bg-surface hover:bg-sunken focus-visible:bg-sunken")}>
      <span className={LABEL_CELL}>
        <StatusMark state={lane.mark} />
        <span className="truncate text-xs font-medium">{lane.title}</span>
        <span className="ml-auto font-mono text-xs text-ink-3 tabular-nums">{lane.count}</span>
      </span>
      <span className={TRACK_CELL}>
        <TimelineBar start={lane.start} end={lane.end} state={lane.state} motion="step" className={BAR} />
        <DurationLabel text={`${time}${failed}`} span={{ start: lane.start, barStart: lane.start, end: lane.end }} state={lane.state} trackPx={trackPx} motion="step" snap={false} />
      </span>
    </button>
  );
};

type WaitRowProps = { lane: WaitLane; trackPx: number };

/** The run paused on the intent questions: not a call, so nothing to open. */
const WaitRow: FC<WaitRowProps> = ({ lane, trackPx }) => {
  /* The panel stays still while the pause runs, so this lane keeps its own time. */
  const now = useClockWhile(true);
  const time = formatClock(Math.max(lane.durationMs, now - lane.startMs));
  return (
    <div role="group" aria-label={`${lane.label}, ${time}`} className={cn(ROW, "bg-surface")}>
      <span className={LABEL_CELL} title={lane.label}>
        <StatusMark state="awaiting-answers" />
        <span className="truncate text-xs text-wait">{lane.label}</span>
      </span>
      <span className={TRACK_CELL}>
        <TimelineBar start={lane.start} end={lane.end} state="wait" motion="step" className={BAR} />
        <DurationLabel text={time} span={{ start: lane.start, barStart: lane.start, end: lane.end }} state="wait" trackPx={trackPx} motion="step" snap={false} />
      </span>
    </div>
  );
};
