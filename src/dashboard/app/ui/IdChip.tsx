import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FC,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import type { VariantProps } from "tailwind-variants";
import { useFlowNav } from "../hooks/useFlowNav.ts";
import { useInspector } from "../hooks/useInspector.ts";
import { useRunData } from "../hooks/runData.ts";
import { useRunModel } from "../hooks/useRunModel.ts";
import { cn } from "../lib/cn.ts";
import { CALL_ID_RE, ID_RE } from "../lib/parse/patterns.ts";
import type { Ledger, LedgerEntry, NoteEntry, NoteSource } from "../lib/parse/types.ts";
import { openLogsEntry } from "../run/tabs/LogsTab.tsx";
import type { IdRefs } from "./Markdown.tsx";
import { MANUAL_INPUT_EVENT } from "./Popover.tsx";
import { Button } from "./Button.tsx";
import { chip, panel, ref, tag } from "./styles.ts";

export type ChipKind = NonNullable<VariantProps<typeof chip>["kind"]>;

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined };

type IdChipProps = DataAttributes & {
  id: string;
  /** `chip` (18 px mono) in boards, tables, the timeline and log rows; `ref` (quiet) in documents and diff rows. */
  variant?: "chip" | "ref";
  /** Overrides the chip look; by default a note chip takes its severity. */
  kind?: ChipKind;
  tabIndex?: 0 | -1;
  className?: string;
  /** Accessible name, e.g. "N-034, must, merged". */
  label?: string;
};

/** First line an entry shows in lists: the note text, the change, the X- first sentence, the decision title. */
export const entryFirstLine = (entry: LedgerEntry): string => {
  switch (entry.kind) {
    case "note":
    case "dispute":
      return entry.text;
    case "deviation":
      return entry.change;
    case "rejected":
      return entry.firstSentence;
    case "decision":
      return entry.title;
    default:
      return "";
  }
};

const defaultKind = (entry: LedgerEntry | undefined): ChipKind => {
  if (entry?.kind === "note") return entry.severity;
  if (entry?.kind === "dispute") return "dispute";
  return "plain";
};

/**
 * One id, two looks. A ledger id opens IdPopover with its entry and where it came from; any other id
 * is plain text in the same look.
 */
export const IdChip: FC<IdChipProps> = memo(({ id, variant = "chip", kind, tabIndex, className, label, ...data }) => {
  const { ledger } = useRunModel();
  const entry = ledger.entries.get(id);
  const look = variant === "chip" ? chip({ kind: kind ?? defaultKind(entry), interactive: entry !== undefined, class: className }) : cn(ref(), className);
  if (!entry) {
    return (
      <span aria-label={label} className={variant === "chip" ? look : cn("font-mono text-ref text-ink-2", className)} {...data}>
        {id}
      </span>
    );
  }
  return (
    <AnchoredPopover
      variant={variant}
      className={look}
      label={label}
      tabIndex={tabIndex}
      data={data}
      title={`${id}: ${entryFirstLine(entry)}`}
      popoverLabel={id}
      content={close => <IdPopoverBody id={id} close={close} />}
    >
      {id}
    </AnchoredPopover>
  );
});
IdChip.displayName = "IdChip";

/** Three or more adjacent ids as one "V-011 +6" ref; its popover lists them and opens each in place. */
export const IdGroupRef: FC<{ ids: readonly string[] }> = memo(({ ids }) => {
  const first = ids[0] ?? "";
  return (
    <AnchoredPopover
      variant="ref"
      className={ref()}
      label={`${ids.length} ids: ${ids.join(", ")}`}
      title={ids.join(", ")}
      popoverLabel={`${ids.length} ids`}
      content={close => <GroupBody ids={ids} close={close} />}
    >
      {first} +{ids.length - 1}
    </AnchoredPopover>
  );
});
IdGroupRef.displayName = "IdGroupRef";

/** A call id inside a log file: a quiet ref that opens the call in the drawer. */
export const CallRef: FC<{ id: string }> = memo(({ id }) => {
  const { open } = useInspector();
  const handleClick = useCallback(() => {
    open(id);
  }, [id, open]);
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    open(id);
  }, [id, open]);
  return (
    <span role="button" tabIndex={0} title={`Open ${id}`} onClick={handleClick} onKeyDown={handleKeyDown} className={ref()}>
      {id}
    </span>
  );
});
CallRef.displayName = "CallRef";

type AnchoredPopoverProps = {
  variant: "chip" | "ref";
  className: string;
  label: string | undefined;
  tabIndex?: 0 | -1;
  data?: DataAttributes;
  title: string;
  popoverLabel: string;
  content: (close: () => void) => ReactNode;
  children: ReactNode;
};

const stop = (event: SyntheticEvent): void => {
  event.stopPropagation();
};

/**
 * The trigger plus a native `popover="auto"` panel anchored under it. The panel mounts in document.body
 * only while open, so a document with hundreds of refs holds no hidden panels and no `<div>` inside `<p>`.
 */
const AnchoredPopover: FC<AnchoredPopoverProps> = ({ variant, className, label, tabIndex, data, title, popoverLabel, content, children }) => {
  const reactId = useId();
  const anchor = `--id-${reactId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** Set on pointerdown when the panel was open: light dismiss closes it, and the click must not reopen it. */
  const closingByPress = useRef(false);

  useEffect(() => {
    const element = panelRef.current;
    if (!open || !element) return;
    const handleToggle = (event: Event): void => {
      if ((event as ToggleEvent).newState !== "closed") return;
      const active = document.activeElement;
      if (active === null || active === document.body || element.contains(active)) {
        triggerRef.current?.focus();
      }
      setOpen(false);
    };
    element.addEventListener("toggle", handleToggle);
    if (!element.matches(":popover-open")) {
      element.showPopover();
      element.focus();
      window.dispatchEvent(new Event(MANUAL_INPUT_EVENT));
    }
    return () => {
      element.removeEventListener("toggle", handleToggle);
    };
  }, [open]);

  const close = useCallback(() => {
    const element = panelRef.current;
    if (element?.matches(":popover-open")) element.hidePopover();
  }, []);

  const toggle = useCallback(() => {
    if (open) close();
    else setOpen(true);
  }, [close, open]);

  const handlePointerDown = useCallback(() => {
    closingByPress.current = open;
  }, [open]);

  const handleClick = useCallback((event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (closingByPress.current) {
      closingByPress.current = false;
      return;
    }
    toggle();
  }, [toggle]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    toggle();
  }, [toggle]);

  const handlePanelKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      // Keeps the drawer's Esc from firing too.
      event.nativeEvent.stopPropagation();
      event.preventDefault();
      close();
    }
  }, [close]);

  const common = {
    "aria-label": label,
    "aria-haspopup": "dialog" as const,
    "aria-expanded": open,
    title,
    "onPointerDown": handlePointerDown,
    "onClick": handleClick,
    "style": { anchorName: anchor },
    ...data,
  };

  const trigger =
    variant === "chip" ? (
      <button type="button" ref={element => { triggerRef.current = element; }} tabIndex={tabIndex} className={className} {...common}>
        {children}
      </button>
    ) : (
      <span role="button" ref={element => { triggerRef.current = element; }} tabIndex={tabIndex ?? 0} onKeyDown={handleKeyDown} className={className} {...common}>
        {children}
      </span>
    );

  return (
    <>
      {trigger}
      {open
        ? createPortal(
            <div
              ref={panelRef}
              popover="auto"
              role="dialog"
              aria-label={popoverLabel}
              tabIndex={-1}
              onClick={stop}
              onPointerDown={stop}
              onKeyDown={handlePanelKeyDown}
              style={{ positionAnchor: anchor, positionArea: "block-end span-inline-end", positionTryFallbacks: "flip-block, flip-inline" }}
              className={cn(panel(), "mt-1 w-90 max-w-[calc(100vw-16px)] p-3 text-sm text-ink outline-none")}
            >
              {content(close)}
            </div>,
            document.body,
          )
        : null}
    </>
  );
};

const GroupBody: FC<{ ids: readonly string[]; close: () => void }> = ({ ids, close }) => {
  const { ledger } = useRunModel();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const back = useCallback(() => {
    setSelected(undefined);
  }, []);
  if (selected !== undefined) {
    return (
      <div className="space-y-2">
        <Button intent="quiet" size="sm" onClick={back}>
          ← {ids.length} ids
        </Button>
        <IdPopoverBody id={selected} close={close} />
      </div>
    );
  }
  return (
    <ul className="max-h-80 overflow-y-auto">
      {ids.map(id => {
        const entry = ledger.entries.get(id);
        return (
          <li key={id}>
            <button
              type="button"
              onClick={() => {
                setSelected(id);
              }}
              className="flex h-7 w-full items-center gap-2 rounded-control px-1 text-left hover:bg-sunken"
            >
              <span className={chip({ kind: defaultKind(entry) })}>{id}</span>
              <span className="min-w-0 truncate">{entry ? entryFirstLine(entry) : ""}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
};

/** "r3·2, edges" for a round request; the judge, follow-up or raw text otherwise. */
const sourceLabel = (source: NoteSource): string => {
  switch (source.kind) {
    case "round":
      return `r${source.round}·${source.request}${source.focus ? `, ${source.focus}` : ""}`;
    case "judge":
      return `judge ${source.judge} on ${source.seed}`;
    case "follow-up":
      return `follow-up ${source.n}`;
    case "other":
      return source.text;
    default:
      return "";
  }
};

/** "r3 → v2, r6 → v3": every merge that took the id. */
const mergesOf = (ledger: Ledger, id: string): string => {
  return ledger.merges
    .filter(merge => merge.ids.includes(id))
    .map(merge => `r${merge.round} → v${merge.version}`)
    .join(", ");
};

const CLAMP = "line-clamp-8 whitespace-pre-wrap break-words";

const Fact: FC<{ name: string; children: ReactNode }> = ({ name, children }) => (
  <p className="text-ink-2">
    {name} <span className="text-ink">{children}</span>
  </p>
);

const NoteFacts: FC<{ entry: NoteEntry; ledger: Ledger }> = ({ entry, ledger }) => {
  const merges = mergesOf(ledger, entry.id);
  const rejectedBy = ledger.rejectedNotes.get(entry.id);
  const rejection = rejectedBy === undefined ? undefined : ledger.entries.get(rejectedBy);
  return (
    <>
      <Fact name="Raised by">{sourceLabel(entry.source)}</Fact>
      {merges ? <Fact name="Merged">{merges}</Fact> : null}
      {rejectedBy ? (
        <Fact name="Rejected by">
          <span className="font-mono">{rejectedBy}</span>
          {rejection?.kind === "rejected" ? `: ${rejection.firstSentence}` : null}
        </Fact>
      ) : null}
    </>
  );
};

const EntryBody: FC<{ entry: LedgerEntry; ledger: Ledger }> = ({ entry, ledger }) => {
  switch (entry.kind) {
    case "note":
      return (
        <>
          <p className={CLAMP}>{entry.text}</p>
          <NoteFacts entry={entry} ledger={ledger} />
        </>
      );
    case "dispute":
      return (
        <>
          <p className={CLAMP}>{entry.text}</p>
          <Fact name="On">
            <span className="font-mono">{entry.note}</span>
            {entry.where ? ` · ${entry.where}` : null}
          </Fact>
        </>
      );
    case "deviation":
      return (
        <>
          <p className={CLAMP}>
            {entry.change}
            {entry.why ? `\nWhy: ${entry.why}` : ""}
            {entry.gain ? `\nGain: ${entry.gain}` : ""}
            {entry.cost ? `\nCost: ${entry.cost}` : ""}
          </p>
          <Fact name="Seed">
            {entry.seed}
            {entry.flaggedBy ? `, flagged by ${entry.flaggedBy}` : null}
          </Fact>
        </>
      );
    case "rejected":
      return (
        <>
          <p className={CLAMP}>{entry.firstSentence}</p>
          {entry.summary ? <Fact name="Summary">{entry.summary}</Fact> : null}
        </>
      );
    case "decision":
      return (
        <>
          <p className="font-semibold">{entry.title}</p>
          <p className={CLAMP}>{entry.body}</p>
        </>
      );
    default:
      return null;
  }
};

const entryTag = (entry: LedgerEntry): string => {
  switch (entry.kind) {
    case "note":
      return entry.severity;
    case "dispute":
      return "dispute";
    case "deviation":
      return entry.size;
    case "rejected":
      return entry.tag;
    case "decision":
      return "decision";
    default:
      return "";
  }
};

/** IdPopover: the entry (clamped to 8 lines), where it came from, Open in Logs and Show in flow. */
const IdPopoverBody: FC<{ id: string; close: () => void }> = ({ id, close }) => {
  const model = useRunModel();
  const { showInFlow } = useFlowNav();
  const entry = model.ledger.entries.get(id);
  const target = model.targetOf(id);
  const openInLogs = useCallback(() => {
    close();
    openLogsEntry(id);
  }, [close, id]);
  const showTarget = useCallback(() => {
    if (!target) return;
    close();
    showInFlow(target);
  }, [close, showInFlow, target]);

  if (!entry) {
    return <p className="text-ink-2">{id} is not in this run's logs.</p>;
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        <span className={chip({ kind: defaultKind(entry) })}>{id}</span>
        <span className={tag()}>{entryTag(entry)}</span>
      </div>
      <EntryBody entry={entry} ledger={model.ledger} />
      <div className="flex items-center gap-1 pt-1">
        <Button size="sm" onClick={openInLogs}>
          Open in Logs
        </Button>
        <Button size="sm" onClick={showTarget} disabled={target === undefined} title={target === undefined ? "Not found in the flow" : undefined}>
          Show in flow
        </Button>
      </div>
    </div>
  );
};

type Match = { start: number; end: number; id: string; call: boolean };

const SEPARATOR = /^[\s,;/]*$/;
const GROUP_MIN = 3;

const findMatches = (text: string, known: ReadonlyMap<string, LedgerEntry>, calls: ReadonlySet<string> | undefined): Match[] => {
  const matches: Match[] = [];
  for (const match of text.matchAll(new RegExp(ID_RE.source, "g"))) {
    if (known.has(match[0])) matches.push({ start: match.index, end: match.index + match[0].length, id: match[0], call: false });
  }
  if (calls) {
    for (const match of text.matchAll(new RegExp(CALL_ID_RE.source, "g"))) {
      const start = match.index;
      const end = start + match[0].length;
      if (calls.has(match[0]) && !matches.some(other => other.start < end && start < other.end)) {
        matches.push({ start, end, id: match[0], call: true });
      }
    }
    matches.sort((a, b) => a.start - b.start);
  }
  return matches;
};

/** Ledger ids (and call ids, when asked) as refs; 3+ adjacent ledger ids become one group ref. */
const splitIds = (text: string, key: string, known: ReadonlyMap<string, LedgerEntry>, calls: ReadonlySet<string> | undefined): ReactNode[] | undefined => {
  const matches = findMatches(text, known, calls);
  if (matches.length === 0) return undefined;
  const nodes: ReactNode[] = [];
  let at = 0;
  let index = 0;
  while (index < matches.length) {
    const first = matches[index]!;
    let last = index;
    while (!first.call && last + 1 < matches.length && !matches[last + 1]!.call && SEPARATOR.test(text.slice(matches[last]!.end, matches[last + 1]!.start))) {
      last++;
    }
    if (first.start > at) nodes.push(text.slice(at, first.start));
    if (last - index + 1 >= GROUP_MIN) {
      const ids = matches.slice(index, last + 1).map(match => match.id);
      nodes.push(<IdGroupRef key={`${key}-${first.start}`} ids={ids} />);
      at = matches[last]!.end;
      index = last + 1;
      continue;
    }
    nodes.push(first.call ? <CallRef key={`${key}-${first.start}`} id={first.id} /> : <IdChip key={`${key}-${first.start}`} id={first.id} variant="ref" />);
    at = first.end;
    index++;
  }
  if (at < text.length) nodes.push(text.slice(at));
  return nodes;
};

type IdRefOptions = {
  /** Call ids become refs too; only inside the four log files. */
  callIds?: boolean;
};

/** The Markdown `idRefs` function: only ids in this run's ledger become quiet refs; bare vN never does. */
export const useIdRefs = ({ callIds = false }: IdRefOptions = {}): IdRefs => {
  const { ledger } = useRunModel();
  const { detail } = useRunData();
  const calls = useMemo(() => (callIds ? new Set(detail.calls.map(call => call.id)) : undefined), [callIds, detail.calls]);
  return useCallback((text: string, key: string) => splitIds(text, key, ledger.entries, calls), [ledger.entries, calls]);
};
