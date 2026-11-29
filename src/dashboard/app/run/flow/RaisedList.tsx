import { useState, type FC } from "react";
import { useInspectorActions } from "../../hooks/useInspector.ts";
import { cn } from "../../lib/cn.ts";
import type { RaisedRow, RoundModel } from "../../lib/parse/types.ts";
import { IdChip } from "../../ui/IdChip.tsx";
import { button, tag } from "../../ui/styles.ts";

const ROW_CAP = 12;

const fateText = (row: RaisedRow): string => {
  switch (row.fate.kind) {
    case "merged":
      return `in v${row.fate.version}`;
    case "rejected":
      return `rejected ${row.fate.by}`;
    case "pending":
      return "pending";
  }
};

type RaisedListProps = {
  round: RoundModel;
  highlighted: number | undefined;
  onHighlight: (request: number | undefined) => void;
  /** First grid row for the block's roving focus. */
  firstRow: number;
};

/** One 24 px row per note or dispute the round raised; the keyboard path to the notes in the cells. */
export const RaisedList: FC<RaisedListProps> = ({ round, highlighted, onHighlight, firstRow }) => {
  const { open } = useInspectorActions();
  const [all, setAll] = useState(false);
  if (round.raised.length === 0) {
    return null;
  }
  const rows = all ? round.raised : round.raised.slice(0, ROW_CAP);
  const mergeId = round.merge?.call !== undefined ? round.merge.callId : undefined;

  const openRow = (row: RaisedRow): void => {
    if (row.kind === "note" && row.fate.kind === "merged" && mergeId !== undefined) {
      open(mergeId, { section: "changes", cite: row.id });
      return;
    }
    const request = round.requests.find(candidate => candidate.index === row.request);
    if (request !== undefined) {
      open(request.callId);
    }
  };

  return (
    <div className="mt-2 flex flex-col">
      <ul aria-label={`Raised in round ${round.round}`} className="flex flex-col">
        {rows.map((row, index) => {
          const source = round.requests.find(request => request.index === row.request)?.label ?? `r${round.round}·${row.request}`;
          return (
            <li key={`${row.kind}-${row.id}`}>
              <button
                type="button"
                data-cell=""
                data-row={firstRow + index}
                data-col={0}
                tabIndex={-1}
                onClick={() => openRow(row)}
                onPointerEnter={() => onHighlight(row.request)}
                onPointerLeave={() => onHighlight(undefined)}
                onFocus={() => onHighlight(row.request)}
                onBlur={() => onHighlight(undefined)}
                className={cn(
                  "grid h-6 w-full min-w-0 grid-cols-[auto_4rem_8rem_minmax(0,1fr)_auto] items-center gap-2 rounded-control px-1 text-left text-sm transition-[background-color] duration-(--dur-press) ease-out hover:bg-sunken",
                  highlighted === row.request && "bg-sunken",
                )}
              >
                <IdChip id={row.id} variant="chip" kind={row.kind === "dispute" ? "dispute" : row.severity} tabIndex={-1} />
                <span className={tag()}>{row.kind === "dispute" ? "dispute" : (row.severity ?? "")}</span>
                <span className="truncate text-ink-2">
                  <span className="font-mono text-ink">{source}</span>
                  {row.focus !== undefined && ` ${row.focus}`}
                </span>
                <span className="truncate text-ink">{row.firstLine}</span>
                <span className="text-ink-2">{fateText(row)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {!all && round.raised.length > ROW_CAP && (
        <div>
          <button
            type="button"
            data-cell=""
            data-row={firstRow + rows.length}
            data-col={0}
            tabIndex={-1}
            onClick={() => setAll(true)}
            className={button({ intent: "quiet", size: "sm" })}
          >
            All {round.raised.length}
          </button>
        </div>
      )}
    </div>
  );
};
