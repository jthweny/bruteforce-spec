import { useId, useLayoutEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useInspectorActions } from "../../hooks/useInspector.ts";
import { useWantTexts } from "../../hooks/useRunModel.ts";
import { cn } from "../../lib/cn.ts";
import { callState, isLiveState, placeholderState } from "../../lib/format.ts";
import { useFlash } from "../../lib/motion.ts";
import { flowDomId, type ApproachBlock, type ApproachModel, type JudgeRanks, type SeedModel } from "../../lib/parse/types.ts";
import { wantedPaths } from "../../lib/runModel.ts";
import { IdChip, useIdRefs } from "../../ui/IdChip.tsx";
import { Markdown } from "../../ui/Markdown.tsx";
import { hidePopover, Popover } from "../../ui/Popover.tsx";
import { Skeleton } from "../../ui/Skeleton.tsx";
import { button, chip, segment, tag } from "../../ui/styles.ts";
import { VoteDots } from "../../ui/VoteDots.tsx";
import { openLogsGroup } from "../tabs/LogsTab.tsx";
import { CallUnit } from "./CallUnit.tsx";
import { LiveTail } from "./LiveTail.tsx";
import { votesOf } from "./RoundFan.tsx";
import { StageBlock, type BlockViewProps } from "./StageBlock.tsx";

const LABEL_COLUMN_PX = 88;
const SEED_COLUMN_MIN_PX = 168;
/** Past this many seeds the board scrolls sideways with an edge fade. */
const FADE_PAST_SEEDS = 5;
/** Headings with their own rows; every other `##` section shows under All sections. */
const ROW_HEADINGS = ["summary", "approach", "deviations"];

const CLAMPS = { 1: "line-clamp-1", 2: "line-clamp-2", 4: "line-clamp-4", 6: "line-clamp-6", 8: "line-clamp-8" } as const;
type Clamp = keyof typeof CLAMPS;

const SEED_ID = /\bseed-\d{2,}\b/g;

/** How far a seed's text has got: streaming, parsed into sections, a parse miss, loading, or not written. */
type SeedView = "live" | "parsed" | "raw" | "loading" | "empty";

const sectionOf = (seed: SeedModel, heading: string): string | undefined => {
  return seed.sections.find(section => section.heading.trim().toLowerCase() === heading)?.body;
};

/** Model text: Markdown with ids as chips, clamped, and never wider than its column. */
const ModelText: FC<{ text: string; clamp: Clamp | undefined }> = ({ text, clamp }) => {
  const idRefs = useIdRefs();
  return (
    <div className={cn("min-w-0 wrap-anywhere", clamp !== undefined && CLAMPS[clamp])}>
      <Markdown text={text} density="compact" idRefs={idRefs} />
    </div>
  );
};

/** A judge's paragraph: bold markers dropped, seed names as chips. */
const ReasonText: FC<{ text: string }> = ({ text }) => {
  const plain = text.replace(/\*\*/g, "");
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of plain.matchAll(SEED_ID)) {
    parts.push(plain.slice(last, match.index));
    parts.push(<span key={match.index} className={chip()}>{match[0]}</span>);
    last = match.index + match[0].length;
  }
  parts.push(plain.slice(last));
  return <>{parts}</>;
};

const ordinal = (rank: number): string => {
  const tens = rank % 100;
  if (tens >= 11 && tens <= 13) {
    return `${rank}th`;
  }
  return `${rank}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[rank % 10] ?? "th"}`;
};

type CellProps = {
  row: number;
  col: number;
  sticky: boolean;
  className?: string;
  children?: ReactNode;
};

/** A seed column cell: a roving-grid stop, sticky beside the labels for the champion. */
const SeedCell: FC<CellProps> = ({ row, col, sticky, className, children }) => {
  return (
    <td
      data-cell=""
      data-row={row}
      data-col={col}
      tabIndex={-1}
      className={cn("min-w-0 border-t border-line px-2 py-1.5 align-top wrap-anywhere", sticky && "sticky left-22 z-1 bg-surface", className)}
    >
      {children}
    </td>
  );
};

const RowLabel: FC<{ children: ReactNode }> = ({ children }) => {
  return (
    <th scope="row" className="sticky left-0 z-2 border-t border-line bg-surface px-2 py-1.5 text-left align-top text-sm font-medium text-ink-2">
      {children}
    </th>
  );
};

/** The edge fade shows while more columns sit to the right. */
const useEdgeFade = (enabled: boolean): { ref: (element: HTMLDivElement | null) => void; fade: boolean } => {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  useLayoutEffect(() => {
    if (!enabled || element === null) {
      return;
    }
    const measure = (): void => {
      setAtEnd(element.scrollLeft + element.clientWidth >= element.scrollWidth - 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    element.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", measure);
    };
  }, [element, enabled]);
  return { ref: setElement, fade: enabled && !atEnd };
};

type BoardProps = {
  approach: ApproachModel;
  seedOrder: boolean;
  showReasons: boolean;
};

const Board: FC<BoardProps> = ({ approach, seedOrder, showReasons }) => {
  const { detail, running } = useRunData();
  /* The approach crowns v1: its champion badge takes the wash when that happens while the board is on screen. */
  const championFlash = useFlash(detail.summary.championVersion, 1200, (previous, next) => next > previous);
  const washChampion = championFlash && detail.summary.championVersion === 1;
  const { open } = useInspectorActions();
  const idRefs = useIdRefs();
  const popoverBase = useId();
  const [allSections, setAllSections] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const { standings, matrix, tieVote } = approach;

  const columns = useMemo(() => {
    const bySeed = [...approach.seeds].sort((a, b) => a.index - b.index);
    if (seedOrder || standings === undefined) {
      return bySeed;
    }
    const ranked = standings.order.flatMap(id => bySeed.filter(seed => seed.id === id));
    return [...ranked, ...bySeed.filter(seed => !standings.order.includes(seed.id))];
  }, [approach.seeds, seedOrder, standings]);

  const championId = standings?.winner ?? approach.seeds.find(seed => seed.isChampion)?.id;
  const stickyId = !seedOrder && standings !== undefined && columns[0]?.id === championId ? championId : undefined;
  const { ref: scrollerRef, fade } = useEdgeFade(columns.length > FADE_PAST_SEEDS);
  const slot = placeholderState(detail.summary.status, false);

  const views = new Map<string, SeedView>(columns.map(seed => {
    if (seed.sections.length > 0) {
      return [seed.id, "parsed"];
    }
    if (seed.call !== undefined && isLiveState(callState(seed.call, { runRunning: running }))) {
      return [seed.id, "live"];
    }
    if (seed.text !== undefined) {
      return [seed.id, "raw"];
    }
    return [seed.id, seed.call?.status === "done" ? "loading" : "empty"];
  }));

  const otherHeadings = useMemo(() => {
    const seen: string[] = [];
    for (const seed of approach.seeds) {
      for (const section of seed.sections) {
        const heading = section.heading.trim();
        if (!ROW_HEADINGS.includes(heading.toLowerCase()) && !seen.some(known => known.toLowerCase() === heading.toLowerCase())) {
          seen.push(heading);
        }
      }
    }
    return seen;
  }, [approach.seeds]);

  const totals = standings?.totals;
  const sharedTotals = new Set([...(totals?.values() ?? [])].filter((total, index, all) => all.indexOf(total) !== index));

  let row = 0;
  const nextRow = (): number => {
    row += 1;
    return row;
  };

  /** A section row's cell: the section clamped, a skeleton while the file loads, "—" when the seed has no such section. */
  const sectionCell = (seed: SeedModel, heading: string, clamp: Clamp | undefined, pick?: (body: string) => string): ReactNode => {
    const view = views.get(seed.id);
    if (view === "loading") {
      return <Skeleton lines={2} height={18} />;
    }
    if (view !== "parsed") {
      return null;
    }
    const body = sectionOf(seed, heading.toLowerCase());
    if (body === undefined || body.trim() === "") {
      return <span className="text-sm text-ink-2">—</span>;
    }
    return <ModelText text={pick ? pick(body) : body} clamp={clamp} />;
  };

  const summaryCell = (seed: SeedModel): ReactNode => {
    const view = views.get(seed.id);
    if (view === "live" && seed.call !== undefined) {
      return <LiveTail call={seed.call} lines={3} narrow={false} />;
    }
    if (view === "loading") {
      return <Skeleton lines={4} height={18} />;
    }
    const summary = sectionOf(seed, "summary");
    if (summary !== undefined && summary.trim() !== "") {
      return <ModelText text={summary} clamp={8} />;
    }
    if (seed.text === undefined) {
      return null;
    }
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <p className="line-clamp-8 font-mono text-sm whitespace-pre-wrap wrap-anywhere text-ink">{seed.text}</p>
        {seed.call !== undefined && (
          <div>
            <button type="button" tabIndex={-1} onClick={() => open(seed.call?.id ?? seed.id)} className={button({ intent: "quiet", size: "sm" })}>
              Open call
            </button>
          </div>
        )}
      </div>
    );
  };

  const deviationsCell = (seed: SeedModel): ReactNode => {
    const group = seed.deviations;
    if (views.get(seed.id) !== "parsed" || group === undefined || (group.own.length === 0 && group.flagCount === 0)) {
      return sectionCell(seed, "deviations", 6);
    }
    const accepted = seed.id === championId;
    return (
      <div className="flex min-w-0 flex-col gap-1">
        {group.own.map(({ entry }) => (
          <div key={entry.id} className="flex min-w-0 items-center gap-1">
            <IdChip id={entry.id} variant="chip" tabIndex={-1} />
            {accepted && <span className={tag({ tone: "ink" })}>accepted</span>}
            <span title={entry.change} className={cn("min-w-0 truncate text-sm text-ink", entry.size === "big" && "font-semibold")}>{entry.change}</span>
          </div>
        ))}
        {group.flagCount > 0 && (
          <div>
            <button
              type="button"
              tabIndex={-1}
              onClick={() => openLogsGroup(seed.id)}
              className="rounded-control text-left text-sm text-ink-2 underline decoration-ink-3 underline-offset-2 hover:text-ink"
            >
              +{group.flagCount} flagged by judges{group.unlogged.length > 0 ? ` (${group.unlogged.length} unlogged)` : ""}
            </button>
          </div>
        )}
      </div>
    );
  };

  const rankCell = (judge: JudgeRanks, seed: SeedModel): ReactNode => {
    const rank = judge.ranks.get(seed.id);
    if (rank === undefined) {
      return null;
    }
    const reason = judge.reasons.get(seed.id);
    const popoverId = `${popoverBase}-judge-${judge.judge}-${seed.id}`;
    return (
      <div className="flex min-w-0 flex-col gap-0.5">
        <Popover
          id={popoverId}
          label={`Judge ${judge.judge} on ${seed.id}`}
          trigger={props => (
            <button
              type="button"
              tabIndex={-1}
              {...props}
              aria-label={`Judge ${judge.judge} ranked ${seed.id} ${ordinal(rank)}`}
              className="inline-flex h-6 min-w-6 items-center rounded-control px-1 transition-[background-color] duration-(--dur-press) ease-out hover:bg-sunken"
            >
              {rank === 1 ? (
                <span className="inline-flex size-4 items-center justify-center rounded-full bg-ink text-xs font-semibold text-surface">1</span>
              ) : (
                <span className="text-sm text-ink-2 tabular-nums">{rank}</span>
              )}
            </button>
          )}
        >
          <div className="flex flex-col gap-2">
            <p className="font-medium">Judge {judge.judge} · {seed.id} {ordinal(rank)}</p>
            {reason !== undefined && (
              <p className="line-clamp-4 wrap-anywhere text-ink">
                <ReasonText text={reason} />
              </p>
            )}
            <div>
              <button
                type="button"
                onClick={() => {
                  hidePopover(popoverId);
                  open(judge.callId);
                }}
                className={button({ intent: "secondary", size: "sm" })}
              >
                Open call
              </button>
            </div>
          </div>
        </Popover>
        {showReasons && (
          <p className="line-clamp-2 h-9 text-sm wrap-anywhere text-ink-2">{reason !== undefined && <ReasonText text={reason} />}</p>
        )}
      </div>
    );
  };

  const cellsFor = (rowIndex: number, render: (seed: SeedModel) => ReactNode): ReactNode => {
    return columns.map((seed, index) => (
      <SeedCell key={seed.id} row={rowIndex} col={index + 1} sticky={seed.id === stickyId}>
        {render(seed)}
      </SeedCell>
    ));
  };

  const toggleRow = (heading: string): void => {
    setOpenRows(current => {
      const next = new Set(current);
      if (next.has(heading)) {
        next.delete(heading);
      } else {
        next.add(heading);
      }
      return next;
    });
  };

  /** Before the blind-label map resolves, the judge calls still show as units, never as raw order lines. */
  const judgeCallsRow = (rowIndex: number): ReactNode => (
    <tr>
      <RowLabel>Judges</RowLabel>
      <td colSpan={columns.length} className="border-t border-line px-2 py-1.5">
        <div className="flex flex-wrap gap-1">
          {approach.judgeCalls.map((call, index) => (
            <CallUnit key={call.id} callId={call.id} call={call} variant="pill" label={call.id} cell={{ row: rowIndex, col: index + 1 }} />
          ))}
        </div>
      </td>
    </tr>
  );
  const tied = standings !== undefined && standings.tied.length > 1;

  return (
    <div className="flex flex-col gap-2">
      <div
        ref={scrollerRef}
        className="relative overflow-x-auto"
        style={fade ? { maskImage: "linear-gradient(to right, #000 calc(100% - 32px), transparent)" } : undefined}
      >
        <table
          className="w-full table-fixed border-separate border-spacing-0"
          style={{ minWidth: LABEL_COLUMN_PX + columns.length * SEED_COLUMN_MIN_PX }}
          aria-describedby={approach.caption !== undefined ? flowDomId({ kind: "caption" }) : undefined}
        >
          <colgroup>
            <col style={{ width: LABEL_COLUMN_PX }} />
            {columns.map(seed => <col key={seed.id} />)}
          </colgroup>
          <thead>
            <tr>
              <td className="sticky left-0 z-2 bg-surface" />
              {columns.map((seed, index) => {
                const champion = seed.id === championId && standings !== undefined;
                return (
                  <th
                    key={seed.id}
                    id={flowDomId({ kind: "seed", seed: seed.id })}
                    scope="col"
                    className={cn(
                      "scroll-target min-w-0 border-t-2 px-2 py-1.5 text-left align-top font-normal",
                      champion ? "border-ink" : "border-transparent",
                      seed.id === stickyId && "sticky left-22 z-1 bg-surface",
                    )}
                  >
                    <div className="flex h-13 min-w-0 flex-col gap-1">
                      <CallUnit
                        callId={seed.call?.id ?? seed.id}
                        call={seed.call}
                        variant="head"
                        label={seed.id}
                        tail={0}
                        placeholder={slot}
                        cell={{ row: 0, col: index + 1 }}
                      />
                      <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                        <span className={tag()}>{seed.lens}</span>
                        {seed.model !== undefined && <span className={cn(tag(), "min-w-0 truncate")}>{seed.model}</span>}
                        {champion && <span className={cn(tag({ tone: "ink" }), washChampion && "flash-wash")}>Champion v1</span>}
                      </div>
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            <tr>
              <RowLabel>Summary</RowLabel>
              {cellsFor(nextRow(), summaryCell)}
            </tr>
            <tr>
              <RowLabel>Approach</RowLabel>
              {cellsFor(nextRow(), seed => sectionCell(seed, "approach", 6, body => body.split(/\n\s*\n/).find(paragraph => paragraph.trim() !== "") ?? body))}
            </tr>
            <tr>
              <RowLabel>Effort</RowLabel>
              {cellsFor(nextRow(), seed => {
                const view = views.get(seed.id);
                if (view === "loading") {
                  return <Skeleton lines={1} height={18} />;
                }
                if (view !== "parsed" && view !== "raw") {
                  return null;
                }
                return <span className="text-sm text-ink tabular-nums">{seed.effortHours !== undefined ? `${seed.effortHours} h` : "—"}</span>;
              })}
            </tr>
            <tr>
              <RowLabel>Deviations</RowLabel>
              {cellsFor(nextRow(), deviationsCell)}
            </tr>
            {otherHeadings.length > 0 && (
              <tr>
                <RowLabel>
                  <button
                    type="button"
                    tabIndex={-1}
                    data-cell=""
                    data-row={nextRow()}
                    data-col={0}
                    aria-expanded={allSections}
                    onClick={() => setAllSections(current => !current)}
                    className={segment({ alone: true, class: "-mx-1" })}
                    aria-pressed={allSections}
                  >
                    All sections
                  </button>
                </RowLabel>
                <td colSpan={columns.length} className="border-t border-line" />
              </tr>
            )}
            {allSections && otherHeadings.map(heading => {
              const rowIndex = nextRow();
              const expanded = openRows.has(heading);
              return (
                <tr key={heading}>
                  <RowLabel>
                    <span className="block wrap-anywhere">{heading}</span>
                    <button
                      type="button"
                      tabIndex={-1}
                      data-cell=""
                      data-row={rowIndex}
                      data-col={0}
                      aria-expanded={expanded}
                      aria-label={`${expanded ? "Less" : "More"} of ${heading}`}
                      onClick={() => toggleRow(heading)}
                      className="text-sm text-ink-2 underline decoration-ink-3 underline-offset-2 hover:text-ink"
                    >
                      {expanded ? "Less" : "More"}
                    </button>
                  </RowLabel>
                  {cellsFor(rowIndex, seed => sectionCell(seed, heading.toLowerCase(), expanded ? undefined : 6))}
                </tr>
              );
            })}
            {matrix?.map(judge => {
              const rowIndex = nextRow();
              return (
                <tr key={judge.callId}>
                  <RowLabel>
                    <CallUnit callId={judge.callId} call={judge.call} variant="pill" label={`judge-${judge.judge}`} placeholder={slot} cell={{ row: rowIndex, col: 0 }} />
                  </RowLabel>
                  {cellsFor(rowIndex, seed => rankCell(judge, seed))}
                </tr>
              );
            })}
            {matrix === undefined && approach.judgeCalls.length > 0 && judgeCallsRow(nextRow())}
            {standings !== undefined && (
              <tr>
                <RowLabel>Total</RowLabel>
                {cellsFor(nextRow(), seed => {
                  const total = totals?.get(seed.id);
                  if (total === undefined) {
                    return null;
                  }
                  return (
                    <span className={cn("text-sm text-ink tabular-nums", seed.id === standings.winner && "font-semibold")}>
                      {sharedTotals.has(total) && "="}
                      {total}
                    </span>
                  );
                })}
              </tr>
            )}
            {tied && (
              <tr>
                <RowLabel>1st places</RowLabel>
                {cellsFor(nextRow(), seed => {
                  const isTied = standings.tied.includes(seed.id);
                  return (
                    <div className="flex flex-col items-start gap-1">
                      <span className="text-sm text-ink tabular-nums">{standings.firstPlaces.get(seed.id) ?? 0}</span>
                      {isTied && tieVote !== undefined && (
                        <VoteDots votes={votesOf(tieVote, running, slot)} total={tieVote.total} onOpen={open} label={`Tie vote, ${tieVote.challenger} against ${tieVote.holder}`} />
                      )}
                    </div>
                  );
                })}
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {approach.caption !== undefined && (
        <p id={flowDomId({ kind: "caption" })} className="scroll-target text-sm text-ink-2">
          {idRefs(approach.caption, "caption") ?? approach.caption}
        </p>
      )}
    </div>
  );
};

/** Blind seeds and the first judge: one column per seed, champion first once decided. */
export const ApproachBlockView: FC<BlockViewProps<ApproachBlock>> = ({ block, open, onToggle }) => {
  const { detail } = useRunData();
  const [seedOrder, setSeedOrder] = useState(false);
  const [showReasons, setShowReasons] = useState(false);
  useWantTexts(useMemo(() => wantedPaths(block, detail), [block, detail]), open);
  const { standings, matrix } = block.approach;

  const headerExtra = open && (standings !== undefined || matrix !== undefined) ? (
    <span className="flex items-center gap-1">
      {standings !== undefined && (
        <button type="button" aria-pressed={seedOrder} onClick={() => setSeedOrder(current => !current)} className={segment({ alone: true })}>
          Seed order
        </button>
      )}
      {matrix !== undefined && (
        <button type="button" aria-pressed={showReasons} onClick={() => setShowReasons(current => !current)} className={segment({ alone: true })}>
          Reasons
        </button>
      )}
    </span>
  ) : undefined;

  return (
    <StageBlock block={block} open={open} onToggle={onToggle} headerExtra={headerExtra}>
      <Board approach={block.approach} seedOrder={seedOrder} showReasons={showReasons} />
    </StageBlock>
  );
};
