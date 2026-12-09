import { useCallback, useEffect, useMemo, useRef, type CSSProperties, type FC, type RefCallback } from "react";
import type { RunsState } from "../hooks/useRuns.ts";
import { useListNav } from "../hooks/useListNav.ts";
import { cn } from "../lib/cn.ts";
import { formatClock, formatDate, formatLimit, STATUS_LABELS } from "../lib/format.ts";
import { isWaiting, orderRuns, stageLabel } from "../lib/runList.ts";
import { NEW_HREF, runHref } from "../lib/route.ts";
import { isUnreadableRun, type RunListItem, type RunStatusName, type RunSummaryView, type UnreadableRun } from "../lib/schema.ts";
import { Skeleton } from "../ui/Skeleton.tsx";
import { StatusMark } from "../ui/StatusMark.tsx";
import { button, panel } from "../ui/styles.ts";
import { TimelineBar, type BarState } from "../ui/TimelineBar.tsx";

type Density = "rail" | "table";

type RunListProps = {
  runs: RunsState;
  /** The out folder, for the empty state. */
  out: string | undefined;
  query: string;
  density: Density;
  activeId?: string;
  /** Home: the first row takes focus once the list first loads. */
  focusFirst?: boolean;
  /** Home: the one-time entrance is playing; the table's head and rows carry its classes until it ends. */
  entering?: boolean;
};

const openRun = (id: string): void => {
  location.hash = runHref(id);
};

/** Every run in one list, as the sidebar `rail` or Home's `table`; both share the filter, states and keys. */
export const RunList: FC<RunListProps> = ({ runs, out, query, density, activeId, focusFirst = false, entering = false }) => {
  if (runs.runs === undefined) {
    return <Skeleton lines={4} height={density === "rail" ? 40 : 28} className="px-2" />;
  }
  if (runs.runs.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-2 p-2 text-sm text-ink-2">
        <span>No runs in {out ?? "the out folder"}.</span>
        <a href={NEW_HREF} className={button({ size: "sm" })}>
          New spec
        </a>
      </div>
    );
  }
  return <RunRows items={runs.runs} query={query} density={density} activeId={activeId} focusFirst={focusFirst} entering={entering} />;
};

/** The CSS variables `animate-rise` and `animate-fade-in` read; a fade ignores the distance. */
type RiseStyle = CSSProperties & { "--rise-delay": string; "--rise-duration": string; "--rise-distance": string };

export const riseStyle = (delayMs: number, durationMs: number, distancePx = 0): RiseStyle => {
  return { "--rise-delay": `${delayMs}ms`, "--rise-duration": `${durationMs}ms`, "--rise-distance": `${distancePx}px` };
};

type Entrance = {
  className: "animate-rise" | "animate-fade-in";
  style: RiseStyle;
};

/** The table head is decoration: it only fades, from 30 ms, under the toolbar's lead. */
const HEAD_ENTRANCE: Entrance = { className: "animate-fade-in", style: riseStyle(30, 180) };

/**
 * Rows 1–6 rise with shrinking gaps (55, 50, 43, 37, 32 ms) and the last one is done at 447 ms. Timing comes from
 * the row index, not :nth-child, so the crawl row under a running run can share its row's delay.
 */
const ROW_ENTRANCES: readonly Entrance[] = [
  { className: "animate-rise", style: riseStyle(55, 220, 7) },
  { className: "animate-rise", style: riseStyle(105, 215, 7) },
  { className: "animate-rise", style: riseStyle(148, 210, 6) },
  { className: "animate-rise", style: riseStyle(185, 205, 6) },
  { className: "animate-rise", style: riseStyle(217, 200, 6) },
  { className: "animate-rise", style: riseStyle(247, 200, 6) },
];

/** Rows 7 and on are below the fold of attention: they fade in together with the sixth. */
const REST_ENTRANCE: Entrance = { className: "animate-fade-in", style: riseStyle(247, 200) };

const COLUMNS = ["Run", "Status", "Stage", "Calls", "Champion", "Time / limit", "Backend · model", "Started"] as const;

type RunRowsProps = {
  items: readonly RunListItem[];
  query: string;
  density: Density;
  activeId: string | undefined;
  focusFirst: boolean;
  entering: boolean;
};

const RunRows: FC<RunRowsProps> = ({ items, query, density, activeId, focusFirst, entering }) => {
  const ordered = useMemo(() => orderRuns(items, query), [items, query]);
  const ids = useMemo(() => ordered.map(item => item.id), [ordered]);
  const { containerProps, itemProps } = useListNav<HTMLAnchorElement>({ ids, onOpen: openRun });
  const container = useRef<HTMLElement | null>(null);
  const containerRef = containerProps.ref;
  const ref = useCallback<RefCallback<HTMLElement>>(element => {
    container.current = element;
    containerRef(element);
  }, [containerRef]);

  /* Home: the first row takes focus once, so ↓, Enter, `/` and `n` work at once. */
  const focused = useRef(false);
  const firstId = ids[0];
  useEffect(() => {
    if (!focusFirst || focused.current || firstId === undefined) {
      return;
    }
    focused.current = true;
    if (document.activeElement === null || document.activeElement === document.body) {
      container.current?.querySelector<HTMLElement>("[data-nav-id]")?.focus();
    }
  }, [firstId, focusFirst]);

  if (ordered.length === 0) {
    return <p className="p-2 text-sm text-ink-2">No run matches.</p>;
  }

  if (density === "table") {
    return (
      <div className={panel({ layer: "surface", class: "overflow-x-auto" })}>
        <table ref={ref} onKeyDown={containerProps.onKeyDown} onBlur={containerProps.onBlur} className="w-full text-sm whitespace-nowrap">
          <thead className={cn("bg-bg text-left text-xs text-ink-2", entering && HEAD_ENTRANCE.className)} style={entering ? HEAD_ENTRANCE.style : undefined}>
            <tr className="h-7 border-b border-line">
              {COLUMNS.map(column => (
                <th key={column} scope="col" className="px-2 font-medium">{column}</th>
              ))}
            </tr>
          </thead>
          <tbody className="[&>tr:last-child]:border-b-0">
            {ordered.map((item, index) => {
              const entrance = entering ? (ROW_ENTRANCES[index] ?? REST_ENTRANCE) : undefined;
              return isUnreadableRun(item)
                ? <UnreadableTableRow key={item.id} item={item} nav={itemProps(item.id)} entrance={entrance} />
                : <TableRow key={item.id} run={item} active={item.id === activeId} nav={itemProps(item.id)} entrance={entrance} />;
            })}
          </tbody>
        </table>
      </div>
    );
  }

  const pinned = ordered.filter(isWaiting);
  const rest = ordered.filter(item => !isWaiting(item));
  const row = (item: RunListItem) => (isUnreadableRun(item)
    ? <UnreadableRailRow key={item.id} item={item} nav={itemProps(item.id)} />
    : <RailRow key={item.id} run={item} active={item.id === activeId} nav={itemProps(item.id)} />);
  return (
    <nav ref={ref} aria-label="Runs" onKeyDown={containerProps.onKeyDown} onBlur={containerProps.onBlur} className="pb-2">
      {pinned.length ? (
        <>
          <h2 className="flex h-6 items-center px-3 text-xs font-medium text-wait">Needs you</h2>
          <ul>{pinned.map(row)}</ul>
          {rest.length ? <div className="mx-3 my-1 border-t border-line" /> : null}
        </>
      ) : null}
      <ul>{rest.map(row)}</ul>
    </nav>
  );
};

/** What `useListNav().itemProps(id)` spreads on each row link. */
type NavProps = {
  "ref": RefCallback<HTMLAnchorElement>;
  "tabIndex": 0 | -1;
  "data-nav-id": string;
  "onFocus": () => void;
};

const runLine = (run: RunSummaryView): string => {
  return [stageLabel(run), run.round > 0 ? `round ${run.round}` : undefined, `calls ${run.calls}/${run.maxCalls}`].filter(Boolean).join(" · ");
};

/** Calls used as a share of the most allowed, clamped to 0..1 (no limit, or a run that went over it). */
const callShare = (run: RunSummaryView): number => {
  return run.maxCalls > 0 ? Math.min(1, Math.max(0, run.calls / run.maxCalls)) : 0;
};

const BAR_STATES: Record<RunStatusName, BarState> = {
  "running": "running",
  "awaiting-answers": "wait",
  "stopped": "done",
  "failed": "failed",
  "completed": "done",
  "paused": "wait",
};

/** The rail's static hairline: live work leads, finished runs rest quietly. */
const HAIRLINES: Record<RunStatusName, string> = {
  "running": "bg-accent",
  "awaiting-answers": "bg-wait",
  "stopped": "bg-bar-done opacity-40",
  "failed": "bg-bad",
  "completed": "bg-bar-done opacity-40",
  "paused": "bg-wait",
};

type RailRowProps = {
  run: RunSummaryView;
  active: boolean;
  nav: NavProps;
};

const RailRow: FC<RailRowProps> = ({ run, active, nav }) => {
  return (
    <li>
      <a
        {...nav}
        href={runHref(run.id)}
        aria-current={active ? "page" : undefined}
        title={run.id}
        className={cn("relative flex h-10 flex-col justify-center px-3 hover:bg-surface", active && "bg-accent-soft shadow-[inset_2px_0_0_var(--color-accent)] hover:bg-accent-soft")}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusMark state={run.status} />
          <span className={cn("truncate text-base text-ink", active && "font-medium")}>{run.shortName}</span>
        </span>
        <span className="truncate text-xs text-ink-2 tabular-nums">{runLine(run)}</span>
        <span aria-hidden="true" className={cn("absolute inset-x-3 bottom-0 h-0.5 origin-left", HAIRLINES[run.status])} style={{ transform: `scaleX(${callShare(run)})` }} />
      </a>
    </li>
  );
};

type UnreadableRowProps = {
  item: UnreadableRun;
  nav: NavProps;
};

const UnreadableRailRow: FC<UnreadableRowProps> = ({ item, nav }) => {
  return (
    <li>
      <a {...nav} href={runHref(item.id)} title={item.message} className="flex h-10 items-center px-3 text-sm text-bad hover:bg-surface">
        <span className="truncate">Cannot read {item.id}</span>
      </a>
    </li>
  );
};

type TableRowProps = {
  run: RunSummaryView;
  active: boolean;
  nav: NavProps;
  entrance: Entrance | undefined;
};

const CELL = "px-2 text-ink-2";

const TableRow: FC<TableRowProps> = ({ run, active, nav, entrance }) => {
  const onClick = useCallback(() => {
    openRun(run.id);
  }, [run.id]);
  return (
    <>
      <tr onClick={onClick} style={entrance?.style} className={cn("h-7 cursor-pointer border-b border-line hover:bg-sunken", active && "bg-accent-soft", entrance?.className)}>
        <td className="max-w-80 px-2">
          <a {...nav} href={runHref(run.id)} title={run.id} className="flex min-w-0 items-center gap-1.5 text-base text-ink">
            <StatusMark state={run.status} />
            <span className="truncate">{run.shortName}</span>
          </a>
        </td>
        <td className={cn(CELL, run.status === "awaiting-answers" && "text-wait", run.status === "failed" && "text-bad")}>{STATUS_LABELS[run.status]}</td>
        <td className={CELL}>{run.round > 0 ? `${stageLabel(run)} · round ${run.round}` : stageLabel(run)}</td>
        <td className={cn(CELL, "font-mono tabular-nums")}>
          <div className="flex items-center gap-2">
            <TimelineBar start={0} end={callShare(run)} state={BAR_STATES[run.status]} motion="step" track minShare={0} className="h-1 w-10 shrink-0" />
            <span>{run.calls}/{run.maxCalls}</span>
          </div>
        </td>
        <td className={cn(CELL, "font-mono tabular-nums")}>{run.championVersion > 0 ? `v${run.championVersion}` : "—"}</td>
        <td className={cn(CELL, "font-mono tabular-nums")}>
          {formatClock(run.activeMs)} / {run.timeLimit ? formatLimit(run.timeLimit) : "no limit"}
        </td>
        <td className={cn(CELL, "max-w-60 truncate")}>{[run.backend, run.model].filter(Boolean).join(" · ")}</td>
        <td className={cn(CELL, "tabular-nums")}>{formatDate(run.createdAt)}</td>
      </tr>
      {run.status === "running" ? <CrawlRow entrance={entrance} /> : null}
    </>
  );
};

type CrawlRowProps = {
  entrance: Entrance | undefined;
};

/**
 * Under a running run's row, its own table row (positioning a `tr` is unreliable): a 2 px line with a segment crawling
 * along it, the only thing on Home that moves at rest. In the entrance it fades with its row's delay, never rises.
 */
const CrawlRow: FC<CrawlRowProps> = ({ entrance }) => {
  return (
    <tr aria-hidden="true" style={entrance?.style} className={cn("pointer-events-none", entrance && "animate-fade-in")}>
      <td colSpan={COLUMNS.length} className="p-0">
        <div className="relative h-0.5 overflow-hidden bg-accent-soft">
          <span className="row-crawl-bar" />
        </div>
      </td>
    </tr>
  );
};

const UnreadableTableRow: FC<UnreadableRowProps & { entrance: Entrance | undefined }> = ({ item, nav, entrance }) => {
  return (
    <tr style={entrance?.style} className={cn("h-7 border-b border-line", entrance?.className)}>
      <td colSpan={COLUMNS.length} className="px-2">
        <a {...nav} href={runHref(item.id)} title={item.message} className="text-sm text-bad">
          Cannot read {item.id}
        </a>
      </td>
    </tr>
  );
};
