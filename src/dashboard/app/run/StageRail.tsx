import { Component, useCallback, type ErrorInfo, type FC, type ReactNode } from "react";
import { useRunData } from "../hooks/runData.ts";
import { useFlowNav } from "../hooks/useFlowNav.ts";
import { useInspector } from "../hooks/useInspector.ts";
import { useRunModel } from "../hooks/useRunModel.ts";
import { cn } from "../lib/cn.ts";
import { MARK_LABELS, STAGE_LABELS, type MarkState } from "../lib/format.ts";
import type { Block, RailItem } from "../lib/parse/types.ts";
import { STAGES } from "../lib/schema.ts";
import { StatusMark } from "../ui/StatusMark.tsx";
import { TimelineBar, type BarState } from "../ui/TimelineBar.tsx";

type StageRailProps = {
  /** Row 2 has no room: finished blocks fold into one "Setup–Seeds ✓" item. */
  folded: boolean;
};

const FINISHED: Partial<Record<RailItem["state"], true>> = { done: true, completed: true, skipped: true };
const LIVE: Partial<Record<RailItem["state"], true>> = { running: true, silent: true, retrying: true };

/** A block or rail state as a bar; the StatusMark beside it carries the same state as a shape. */
const BAR_STATES: Record<MarkState, BarState> = {
  "queued": "queued",
  "running": "running",
  "silent": "running",
  "retrying": "running",
  "stopping": "running",
  "done": "done",
  "completed": "done",
  "stopped": "done",
  "paused": "wait",
  "interrupted": "done",
  "failed": "failed",
  "awaiting-answers": "wait",
  "not-run": "queued",
  "wont-start": "queued",
};

/** Folds the leading finished items into one; two or more, else the rail stays as it is. */
export const foldRail = (items: readonly RailItem[]): readonly RailItem[] => {
  const firstOpen = items.findIndex(item => FINISHED[item.state] !== true);
  const finished = firstOpen === -1 ? items : items.slice(0, firstOpen);
  const first = finished[0];
  const last = finished.at(-1);
  if (finished.length < 2 || !first || !last) {
    return items;
  }
  const folded: RailItem = {
    key: "folded",
    block: first.block,
    label: `${first.label}–${last.label}`,
    state: "done",
    target: first.target,
    detail: undefined,
    title: finished.map(item => item.label).join(", "),
    ticks: [],
  };
  return [folded, ...items.slice(finished.length)];
};

/**
 * The Flow's table of contents in RunBar row 2: one item per block with its state, a 2 px progress bar, "r3/10 · quiet 1" and the
 * last 6 round ticks on Rounds. A click opens Flow and scrolls to the block. If the run model fails, the plain stage list.
 */
export const StageRail: FC<StageRailProps> = ({ folded }) => {
  return (
    <RailBoundary fallback={<PlainStages />}>
      <Rail folded={folded} />
    </RailBoundary>
  );
};

const Rail: FC<StageRailProps> = ({ folded }) => {
  const { rail, blocks } = useRunModel();
  const { detail } = useRunData();
  if (rail.length === 0) {
    return <PlainStages />;
  }
  const items = folded ? foldRail(rail) : rail;
  const rounds = detail.state.settings.maxRounds > 0 ? detail.summary.round / detail.state.settings.maxRounds : 0;
  return (
    <ol aria-label="Stages" className="flex shrink-0 items-center gap-1">
      {items.map(item => (
        <RailEntry key={item.key} item={item} progress={railProgress(item, blocks, rounds)} />
      ))}
    </ol>
  );
};

/**
 * How far an item has got, 0..1. Finished items are full; Rounds go by round number (the "r3/10" beside them);
 * the rest by finished calls of their blocks (one pass's block when the Finish item is per pass).
 */
const railProgress = (item: RailItem, blocks: readonly Block[], rounds: number): number => {
  if (FINISHED[item.state] === true) {
    return 1;
  }
  if (item.block === "rounds") {
    return rounds;
  }
  const own = item.key === item.target ? blocks.filter(block => block.key === item.key) : blocks.filter(block => block.rail === item.block);
  const calls = own.flatMap(block => block.calls);
  return calls.length > 0 ? calls.filter(call => call.status !== "running").length / calls.length : 0;
};

type RailEntryProps = {
  item: RailItem;
  progress: number;
};

const RailEntry: FC<RailEntryProps> = ({ item, progress }) => {
  const { scrollToBlock } = useFlowNav();
  const { target } = item;
  const go = useCallback(() => {
    if (target !== undefined) {
      scrollToBlock(target);
    }
  }, [scrollToBlock, target]);
  const skipped = item.state === "skipped";
  const live = LIVE[item.state] === true;

  return (
    <li aria-current={live ? "step" : undefined} className="flex items-center">
      <button
        type="button"
        onClick={go}
        disabled={target === undefined}
        title={item.title}
        className="relative inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-sm whitespace-nowrap text-ink hover:not-disabled:bg-sunken"
      >
        <span className={cn(skipped && "text-ink-2")}>{item.label}</span>
        {item.state === "skipped" ? (
          <span className="text-ink-2">
            <span aria-hidden="true">–</span>
            <span className="sr-only">skipped</span>
          </span>
        ) : (
          <StatusMark state={item.state} title={MARK_LABELS[item.state]} />
        )}
        {item.detail ? <span className="font-mono text-ink-2 tabular-nums">{item.detail}</span> : null}
        {item.state === "skipped" ? null : (
          <TimelineBar start={0} end={progress} state={BAR_STATES[item.state]} motion="step" track muted minShare={0} className="absolute inset-x-1.5 bottom-0.5 h-0.5" />
        )}
      </button>
      {item.ticks.length > 0 ? (
        <span className="flex items-center">
          {item.ticks.slice(-6).map(tick => (
            <RoundTick key={tick.round} round={tick.round} state={tick.state} target={tick.target} />
          ))}
        </span>
      ) : null}
    </li>
  );
};

type RoundTickProps = {
  round: number;
  state: MarkState;
  target: string;
};

/** A round tick scrolls to its round; the live one also resumes Follow. */
const RoundTick: FC<RoundTickProps> = ({ round, state, target }) => {
  const { scrollToBlock } = useFlowNav();
  const { setFollow } = useInspector();
  const live = LIVE[state] === true;
  const go = useCallback(() => {
    if (live) {
      setFollow(true);
    }
    scrollToBlock(target);
  }, [live, scrollToBlock, setFollow, target]);
  const name = `Round ${round}, ${MARK_LABELS[state]}`;
  return (
    <button type="button" onClick={go} aria-label={name} title={name} className="inline-flex size-6 items-center justify-center rounded-control hover:bg-sunken">
      <StatusMark state={state} title={name} />
    </button>
  );
};

/** The fallback when the run model failed: the CLI's stages, the current one marked. */
const PlainStages: FC = () => {
  const { detail } = useRunData();
  const { stage, status } = detail.summary;
  return (
    <ol aria-label="Stages" className="flex min-w-0 items-center gap-2 overflow-hidden text-sm whitespace-nowrap">
      {STAGES.map(name => (
        <li key={name} aria-current={name === stage && status !== "completed" ? "step" : undefined} className={name === stage ? "font-medium text-ink" : "text-ink-2"}>
          {STAGE_LABELS[name]}
        </li>
      ))}
    </ol>
  );
};

/**
 * RunBar's flush 3 px bottom strip: one segment per Flow block that has calls, as wide as its share of the run's
 * calls. Too thin for stripes; finished blocks rest muted so the live one leads. Gone if the run model fails.
 */
export const StageShareStrip: FC = () => {
  return (
    <RailBoundary fallback={null}>
      <ShareStrip />
    </RailBoundary>
  );
};

const ShareStrip: FC = () => {
  const { blocks } = useRunModel();
  const used = blocks.filter(block => block.calls.length > 0);
  if (used.length === 0) {
    return null;
  }
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 -bottom-px flex h-[3px] gap-px">
      {used.map(block => (
        <div key={block.key} className="min-w-0 basis-0" style={{ flexGrow: block.calls.length }}>
          <TimelineBar start={0} end={1} state={BAR_STATES[block.state]} muted className="h-full" />
        </div>
      ))}
    </div>
  );
};

type RailBoundaryProps = {
  fallback: ReactNode;
  children: ReactNode;
};

/** The RunBar sits outside every boundary, so the rail keeps its own: a throw shows the plain stage list. */
class RailBoundary extends Component<RailBoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(error, info.componentStack);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
