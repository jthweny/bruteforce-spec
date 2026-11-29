import { useId, useLayoutEffect, useRef, useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { cn } from "../../lib/cn.ts";
import { callState, isLiveState, MARK_LABELS, type CallState } from "../../lib/format.ts";
import { flowDomId, type NoteState, type RequestDispute, type RequestModel, type RequestNote } from "../../lib/parse/types.ts";
import { IdChip } from "../../ui/IdChip.tsx";
import { Popover } from "../../ui/Popover.tsx";
import { chip, tag } from "../../ui/styles.ts";
import { CallUnit } from "./CallUnit.tsx";

/** One fixed height: head, focus, two chip rows (or the tail) and the Challenger line, so a cell that fills never moves the rows below. */
const CELL_HEIGHT = "h-26";

const stateWord = (state: NoteState): string => {
  switch (state.state) {
    case "merged":
      return "merged";
    case "pending":
      return "not merged yet";
    case "rejected":
      return `rejected by ${state.by}`;
  }
};

const NoteChip: FC<{ note: RequestNote }> = ({ note }) => {
  const rejected = note.state.state === "rejected";
  return (
    <IdChip
      id={note.id}
      variant="chip"
      kind={rejected ? "rejected" : note.severity}
      tabIndex={-1}
      className={note.state.state === "pending" ? "border border-dashed" : undefined}
      label={`${note.id}, ${note.severity}, ${stateWord(note.state)}`}
    />
  );
};

const DISPUTE_WORDS: Record<RequestDispute["state"], string> = {
  rejected: "rejected",
  held: "the note held",
  pending: "undecided",
};

const DisputeChip: FC<{ dispute: RequestDispute }> = ({ dispute }) => {
  const word = dispute.state === "rejected" && dispute.rejectedBy !== undefined ? `rejected by ${dispute.rejectedBy}` : DISPUTE_WORDS[dispute.state];
  return (
    <span title={dispute.state === "rejected" ? dispute.rejectedBy : undefined} className="inline-flex items-center gap-0.5">
      <span aria-hidden="true" className="text-xs text-ink-2">⊘</span>
      <IdChip
        id={dispute.note}
        variant="chip"
        kind={dispute.state === "rejected" ? "rejected" : "dispute"}
        tabIndex={-1}
        className={dispute.state === "pending" ? "border-dashed border-ink-3" : undefined}
        label={`dispute of ${dispute.note}, ${word}`}
      />
    </span>
  );
};

type ChipItem = { key: string; note: RequestNote | undefined; dispute: RequestDispute | undefined };

const chipItems = (request: RequestModel): ChipItem[] => [
  ...request.notes.map(note => ({ key: note.id, note, dispute: undefined })),
  ...request.disputes.map(dispute => ({ key: `dispute-${dispute.note}`, note: undefined, dispute })),
];

const ChipView: FC<{ item: ChipItem }> = ({ item }) => {
  if (item.note) {
    return <NoteChip note={item.note} />;
  }
  return item.dispute ? <DisputeChip dispute={item.dispute} /> : null;
};

/** Chips in two rows; the ones past the second row fold into a "+k" chip that opens the full list. */
const ChipRows: FC<{ items: readonly ChipItem[]; label: string }> = ({ items, label }) => {
  const box = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const [width, setWidth] = useState(0);
  const [fold, setFold] = useState<{ key: string; visible: number } | undefined>(undefined);
  const key = `${items.map(item => `${item.key}:${item.note?.state.state ?? item.dispute?.state ?? ""}`).join(",")}|${width}`;
  const visible = fold?.key === key ? fold.visible : undefined;

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) {
      return;
    }
    const observer = new ResizeObserver(entries => {
      setWidth(Math.round(entries[0]?.contentRect.width ?? 0));
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  /* Measure with every chip laid out, then keep the ones in the first two rows and leave room for "+k". */
  useLayoutEffect(() => {
    const element = box.current;
    if (visible !== undefined || !element) {
      return;
    }
    const chips = [...element.querySelectorAll<HTMLElement>("[data-chip]")];
    const over = chips.findIndex(chipElement => chipElement.offsetTop + chipElement.offsetHeight > element.clientHeight);
    setFold({ key, visible: over < 0 ? chips.length : Math.max(0, over - 1) });
  }, [key, visible]);

  const shown = visible ?? items.length;
  const folded = items.length - shown;
  return (
    <div ref={box} className="relative flex h-10 flex-wrap content-start gap-1 overflow-hidden">
      {items.slice(0, shown).map(item => (
        <span key={item.key} data-chip="" className="inline-flex">
          <ChipView item={item} />
        </span>
      ))}
      {folded > 0 && (
        <Popover
          id={popoverId}
          label={`${label}: every note and dispute`}
          trigger={props => (
            <button type="button" tabIndex={-1} {...props} aria-label={`${folded} more notes`} className={chip({ kind: "plain", interactive: true })}>
              +{folded}
            </button>
          )}
        >
          <div className="flex flex-wrap gap-1">
            {items.map(item => <ChipView key={item.key} item={item} />)}
          </div>
        </Popover>
      )}
    </div>
  );
};

/** "r3·2, edges, 3 notes, 2 merged, 1 rejected": what the rails show, for screen readers. */
const cellName = (request: RequestModel, state: CallState): string => {
  const merged = request.notes.filter(note => note.state.state === "merged").length;
  const rejected = request.notes.filter(note => note.state.state === "rejected").length;
  return [
    request.label,
    request.focus,
    MARK_LABELS[state],
    `${request.notes.length} ${request.notes.length === 1 ? "note" : "notes"}`,
    request.notes.length > 0 ? `${merged} merged` : undefined,
    rejected > 0 ? `${rejected} rejected` : undefined,
    request.disputes.length > 0 ? `${request.disputes.length} ${request.disputes.length === 1 ? "dispute" : "disputes"}` : undefined,
  ].filter(part => part !== undefined).join(", ");
};

type RequestCellProps = {
  request: RequestModel;
  round: number;
  /** The state of a request with no call record yet. */
  placeholder: CallState;
  /** Under 160 px: the tail leads with its size line. */
  narrow: boolean;
  /** Grid position for the block's roving focus. */
  col: number;
  row: number;
  /** A Raised row of this request is hovered or focused. */
  highlighted: boolean;
  /** This request's challenger just became the champion: a one-shot accent wash on its cell. */
  washed: boolean;
  onHighlight: (request: number | undefined) => void;
};

export const RequestCell: FC<RequestCellProps> = ({ request, round, placeholder, narrow, col, row, highlighted, washed, onHighlight }) => {
  const { running } = useRunData();
  const domId = flowDomId({ kind: "round", round, request: request.index });
  const outline = highlighted && "outline-2 outline-offset-1 outline-ink-3";
  const enter = (): void => onHighlight(request.index);
  const leave = (): void => onHighlight(undefined);

  if (request.call === undefined) {
    return (
      <div
        id={domId}
        data-cell=""
        data-row={row}
        data-col={col}
        tabIndex={-1}
        aria-label={`${request.label}, ${MARK_LABELS[placeholder]}`}
        className={cn("scroll-target min-w-0 rounded-control border border-dashed border-line-strong", CELL_HEIGHT, outline)}
      />
    );
  }

  const state = callState(request.call, { runRunning: running });
  const live = isLiveState(state);
  const items = chipItems(request);
  return (
    <div
      id={domId}
      onPointerEnter={enter}
      onPointerLeave={leave}
      onFocus={enter}
      onBlur={leave}
      className={cn("scroll-target min-w-0 overflow-hidden rounded-control", CELL_HEIGHT, outline, washed && "flash-wash")}
    >
      <CallUnit
        callId={request.callId}
        call={request.call}
        variant="head"
        label={request.label}
        meta={request.focus !== undefined ? <span className={tag()}>{request.focus}</span> : undefined}
        tail={live ? 2 : 0}
        narrow={narrow}
        name={cellName(request, state)}
        cell={{ row, col }}
      >
        {!live && (
          <div className="flex min-w-0 flex-col gap-1">
            <ChipRows items={items} label={request.label} />
            <p className="h-4.5 truncate text-xs text-ink-2">
              {request.challenger !== undefined && (
                <>
                  <span className="font-medium text-ink">Challenger</span> {request.challenger}
                </>
              )}
            </p>
          </div>
        )}
      </CallUnit>
    </div>
  );
};
