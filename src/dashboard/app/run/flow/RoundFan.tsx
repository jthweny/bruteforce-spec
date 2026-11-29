import { useLayoutEffect, useMemo, useRef, useState, type FC } from "react";
import { TAIL_INTERVAL_MS, useLiveText } from "../../hooks/liveStore.ts";
import { useRunData } from "../../hooks/runData.ts";
import { attemptPath } from "../../hooks/useAttemptText.ts";
import { useInspectorActions } from "../../hooks/useInspector.ts";
import { useRunModel, useWantTexts } from "../../hooks/useRunModel.ts";
import { cn } from "../../lib/cn.ts";
import { callState, isLiveState, openAttempt, placeholderState, type CallState, type MarkState } from "../../lib/format.ts";
import { useFlash } from "../../lib/motion.ts";
import { liveMergeCounts } from "../../lib/parse/rounds.ts";
import { flowDomId, type RequestModel, type RoundBlock, type RoundModel, type VoteResult } from "../../lib/parse/types.ts";
import { wantedPaths } from "../../lib/runModel.ts";
import { chip, tag } from "../../ui/styles.ts";
import { VoteDots, type Vote } from "../../ui/VoteDots.tsx";
import { MergeNode, mergeLine } from "./MergeNode.tsx";
import { RaisedList } from "./RaisedList.tsx";
import { RequestCell } from "./RequestCell.tsx";
import { StageBlock, type BlockViewProps } from "./StageBlock.tsx";

/** A cell narrower than this leads its tail with a size line. */
const NARROW_CELL_PX = 160;
/** Three requests or fewer: cells cap at this width and the grid centres. */
const FEW_CELL_MAX_PX = 240;
const FEW_REQUESTS = 3;

/** VoteDots input from a head-to-head; votes with no record take the slot state. */
export const votesOf = (vote: VoteResult, runRunning: boolean, slot: CallState): Vote[] => {
  return vote.votes.map(entry => {
    const state = entry.call === undefined ? slot : callState(entry.call, { runRunning });
    return entry.choice === undefined ? { id: entry.callId, state } : { id: entry.callId, state, choice: entry.choice };
  });
};

const isLiveMark = (state: MarkState): boolean => {
  return state === "running" || state === "silent" || state === "retrying";
};

/** Columns: the width locked when the run started, with placeholders for requests not started yet. */
const columnsOf = (round: RoundModel): RequestModel[] => {
  const count = Math.max(round.width, round.requests.length, 1);
  return Array.from({ length: count }, (_, position) => {
    const index = position + 1;
    return round.requests.find(request => request.index === index) ?? {
      index,
      callId: `${round.key}-s${index}`,
      label: `r${round.round}·${index}`,
      call: undefined,
      focus: undefined,
      notes: [],
      disputes: [],
      challenger: undefined,
      vote: undefined,
    };
  });
};

/** One column's piece of a rail: a 1 px line (half-width at the ends) and an 8 px centred tick. */
const RailLine: FC<{ position: number; count: number; top: string }> = ({ position, count, top }) => {
  if (count < 2) {
    return null;
  }
  return (
    <span
      className={cn("absolute h-px bg-ink-3", top)}
      style={{ left: position === 0 ? "50%" : 0, right: position === count - 1 ? "50%" : 0 }}
    />
  );
};

type TickMark =
  | { kind: "stub" }
  | { kind: "count"; value: number; live: boolean }
  | { kind: "zero" }
  | { kind: "blank" }
  | { kind: "error"; message: string };

const TickLabel: FC<{ mark: TickMark }> = ({ mark }) => {
  switch (mark.kind) {
    case "count":
      return <span className={cn("text-xs tabular-nums", mark.live ? "text-accent" : "text-ink")}>+{mark.value}</span>;
    case "zero":
      return <span className="block size-1 rounded-full bg-ink-3" />;
    case "error":
      return <span title={mark.message} className="text-xs font-semibold text-bad">?</span>;
    case "stub":
    case "blank":
      return null;
  }
};

type RoundFigureProps = { round: RoundModel };

const RoundFigure: FC<RoundFigureProps> = ({ round }) => {
  const { detail, running } = useRunData();
  const { ledger } = useRunModel();
  const { open } = useInspectorActions();
  const grid = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [highlighted, setHighlighted] = useState<number | undefined>(undefined);
  const columns = useMemo(() => columnsOf(round), [round]);
  const count = columns.length;
  /* The wash fires only when the champion version rises while the round is on screen, never on load. */
  const championVersion = detail.summary.championVersion;
  const championFlash = useFlash(championVersion, 1200, (previous, next) => next > previous);
  const slot = placeholderState(detail.summary.status, false);

  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) {
      return;
    }
    const observer = new ResizeObserver(entries => {
      setGridWidth(entries[0]?.contentRect.width ?? 0);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);
  const narrow = gridWidth > 0 && gridWidth / count < NARROW_CELL_PX;

  const merge = round.merge;
  /* This round's vote crowned a challenger that is the newest champion: its winning request takes the wash. */
  const washesWinner = championFlash && merge?.crowned === true && merge.targetVersion === championVersion;
  const mergeCall = merge?.call;
  const mergeState = mergeCall === undefined ? undefined : callState(mergeCall, { runRunning: running });
  const mergeLive = mergeState !== undefined && isLiveState(mergeState);
  const attempt = mergeCall === undefined ? undefined : openAttempt(mergeCall);
  const livePath = mergeLive && merge?.tookByRequest === undefined && attempt !== undefined ? attemptPath(attempt, "output") : undefined;
  const liveText = useLiveText(livePath, TAIL_INTERVAL_MS);
  const liveCounts = useMemo(
    () => (livePath === undefined ? undefined : liveMergeCounts(liveText ?? "", round, ledger)),
    [livePath, liveText, round, ledger],
  );

  const tickOf = (index: number): TickMark => {
    if (merge?.tookByRequest !== undefined) {
      const value = merge.tookByRequest.get(index)?.length ?? 0;
      if (value > 0) {
        return { kind: "count", value, live: false };
      }
      return mergeState === "done" ? { kind: "zero" } : { kind: "blank" };
    }
    if (merge?.error !== undefined || mergeState === "failed") {
      return { kind: "error", message: merge?.error ?? mergeCall?.error ?? "The merge failed." };
    }
    if (liveCounts !== undefined) {
      return { kind: "count", value: liveCounts.get(index) ?? 0, live: true };
    }
    if (mergeState === undefined || mergeState === "queued") {
      return { kind: "stub" };
    }
    return { kind: "blank" };
  };

  const few = count <= FEW_REQUESTS;
  const gridStyle = {
    gridTemplateColumns: `repeat(${count}, minmax(96px, 1fr))`,
    maxWidth: few ? count * FEW_CELL_MAX_PX : undefined,
  };
  const mergeRow = 2;

  return (
    <>
      <div className="relative overflow-x-auto">
        <figure id={flowDomId({ kind: "round", round: round.round, request: undefined })} className="scroll-target" style={{ minWidth: count * 96 + (count - 1) * 4 }}>
          <div ref={grid} className={cn("grid gap-x-1", few && "mx-auto")} style={gridStyle}>
            <div className="col-span-full flex flex-col items-center">
              <span className={chip()} title={`Round ${round.round} starts from champion v${round.fromVersion}`}>v{round.fromVersion}</span>
              <span aria-hidden="true" className="h-2 w-px bg-ink-3" />
            </div>
            {columns.map((request, position) => (
              <div key={`out-${request.index}`} aria-hidden="true" className="relative h-3">
                <RailLine position={position} count={count} top="top-0" />
                <span className="absolute top-0 left-1/2 h-2 w-px -translate-x-1/2 bg-ink-3" />
              </div>
            ))}
            {columns.map((request, position) => (
              <RequestCell
                key={`cell-${request.index}`}
                request={request}
                round={round.round}
                placeholder={slot}
                narrow={narrow}
                row={0}
                col={position}
                highlighted={highlighted === request.index}
                washed={washesWinner && request.vote?.outcome === "won"}
                onHighlight={setHighlighted}
              />
            ))}
            {columns.map((request, position) => (
              <div key={`vote-${request.index}`} className="flex h-7 items-center justify-center">
                {request.vote !== undefined && (
                  <div data-cell="" data-row={1} data-col={position} tabIndex={-1} className="rounded-control">
                    <VoteDots
                      votes={votesOf(request.vote, running, slot)}
                      total={request.vote.total}
                      onOpen={open}
                      label={`${request.label} challenger vote`}
                    />
                  </div>
                )}
              </div>
            ))}
            {columns.map((request, position) => {
              const mark = tickOf(request.index);
              return (
                <div key={`in-${request.index}`} aria-hidden="true" className="relative h-5">
                  <span
                    className={cn(
                      "absolute top-0 left-1/2 h-2 w-0 -translate-x-1/2 border-l border-ink-3",
                      mark.kind === "stub" && "border-dashed",
                    )}
                  />
                  <RailLine position={position} count={count} top="top-2" />
                  <span className="absolute top-0 left-[calc(50%+4px)] flex h-2 items-center">
                    <TickLabel mark={mark} />
                  </span>
                </div>
              );
            })}
          </div>
          <figcaption className="flex flex-col items-center">
            <span aria-hidden="true" className="h-2 w-px bg-ink-3" />
            <span className="sr-only">{mergeLine(round)}</span>
            <MergeNode round={round} placeholder={slot} extraCalls={round.extraCalls} row={mergeRow} />
          </figcaption>
        </figure>
      </div>
      <RaisedList round={round} highlighted={highlighted} onHighlight={setHighlighted} firstRow={mergeRow + 1} />
    </>
  );
};

/** One round: the open header line facts, the fan, the MergeNode and the Raised list. */
export const RoundBlockView: FC<BlockViewProps<RoundBlock>> = ({ block, open, onToggle }) => {
  const { detail } = useRunData();
  const round = block.round;
  useWantTexts(useMemo(() => wantedPaths(block, detail), [block, detail]), open);

  const parallel = detail.summary.parallel;
  const headerExtra = open ? (
    <span className="flex items-center gap-2 text-sm text-ink-2">
      <span>r{round.round} of {detail.state.settings.maxRounds}</span>
      {round.quiet && <span className={tag()}>quiet</span>}
      {isLiveMark(block.state) && parallel < round.width && <span>{parallel} at once</span>}
    </span>
  ) : undefined;

  return (
    <StageBlock block={block} open={open} onToggle={onToggle} headerExtra={headerExtra}>
      <RoundFigure round={round} />
    </StageBlock>
  );
};
