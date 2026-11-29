import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FC, type ReactNode, type RefCallback } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useFlowNav } from "../../hooks/useFlowNav.ts";
import { useListNav } from "../../hooks/useListNav.ts";
import { useRunModel } from "../../hooks/useRunModel.ts";
import { cn } from "../../lib/cn.ts";
import { LEDGER_PATHS, type DeviationEntry, type DeviationGroup, type LedgerEntry, type LedgerFile, type NoteState } from "../../lib/parse/types.ts";
import { Button } from "../../ui/Button.tsx";
import { entryFirstLine, useIdRefs, type ChipKind } from "../../ui/IdChip.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { chip, input, segment, segmentGroup, tag } from "../../ui/styles.ts";
import { ReadingPanel } from "./ReadingPanel.tsx";
import { RunDocument } from "./RunDocument.tsx";
import { createTabRequest } from "./tabRequest.ts";

type LogsRequest = { kind: "entry"; id: string } | { kind: "group"; seed: string };

const logsRequest = createTabRequest<LogsRequest>("logs");

/** Opens the Logs tab with the entry expanded and focused (IdPopover's Open in Logs). */
export const openLogsEntry = (id: string): void => {
  logsRequest.request({ kind: "entry", id });
};

/** Opens the Logs tab on a seed's deviation group. */
export const openLogsGroup = (seed: string): void => {
  logsRequest.request({ kind: "group", seed });
};

type View = LedgerFile | "raw";

const VIEWS: readonly { key: View; title: string }[] = [
  { key: "notes", title: "Notes" },
  { key: "deviations", title: "Deviations" },
  { key: "decisions", title: "Decisions" },
  { key: "rejected", title: "Rejected" },
  { key: "raw", title: "Raw" },
];

const RAW_FILES: readonly LedgerFile[] = ["decisions", "notes", "deviations", "rejected"];

const RAW_MISSING: Record<LedgerFile, string> = {
  decisions: "No decisions yet. Every judge decision and angle check lands here.",
  notes: "No notes yet. Challengers and critics add them from the challenge rounds on.",
  deviations: "No deviations yet: no approach has proposed changing the idea.",
  rejected: "Nothing rejected yet.",
};

const fileOf = (entry: LedgerEntry): LedgerFile => {
  switch (entry.kind) {
    case "note":
    case "dispute":
      return "notes";
    case "deviation":
      return "deviations";
    case "rejected":
      return "rejected";
    case "decision":
      return "decisions";
    default:
      return "notes";
  }
};

const stateLabel = (state: NoteState): string => {
  switch (state.state) {
    case "merged":
      return `merged into v${state.version} at r${state.round}`;
    case "pending":
      return "pending";
    case "rejected":
      return "rejected";
    default:
      return "";
  }
};

const matches = (entry: LedgerEntry, query: string): boolean => {
  if (query === "") return true;
  const haystack = `${entry.id} ${"line" in entry ? entry.line : `${entry.title} ${entry.body}`}`.toLowerCase();
  return haystack.includes(query);
};

const groupKey = (seed: string): string => `group:${seed}`;

/** The ledger as one compact list per file, a seed-grouped deviation list, and the raw files. */
export const LogsTab: FC = () => {
  const { detail } = useRunData();
  const { ledger, blocks } = useRunModel();
  const [view, setView] = useState<View>("notes");
  const [rawFile, setRawFile] = useState<LedgerFile>("decisions");
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string> | undefined>(undefined);
  const [focusKey, setFocusKey] = useState<string | undefined>(undefined);

  const championSeed = useMemo(() => {
    for (const block of blocks) {
      if (block.kind === "approach") return block.approach.seeds.find(seed => seed.isChampion)?.id;
    }
    return undefined;
  }, [blocks]);
  const groupsOpen = openGroups ?? new Set(championSeed ? [championSeed] : []);

  logsRequest.useRequest(request => {
    setFilter("");
    if (request.kind === "group") {
      setView("deviations");
      setOpenGroups(new Set([...groupsOpen, request.seed]));
      setFocusKey(groupKey(request.seed));
      return;
    }
    const entry = ledger.entries.get(request.id);
    if (!entry) {
      setView("raw");
      return;
    }
    const file = fileOf(entry);
    setView(file);
    const open = new Set(expanded);
    open.add(entry.id);
    if (entry.kind === "deviation") {
      const group = ledger.deviationGroups.find(item => item.seed === entry.seed);
      const parent = group?.own.find(own => own.flags.some(flag => flag.id === entry.id));
      if (parent) open.add(parent.entry.id);
      setOpenGroups(new Set([...groupsOpen, entry.seed]));
    }
    setExpanded(open);
    setFocusKey(entry.id);
  });

  useEffect(() => {
    if (focusKey === undefined) return;
    const element = document.querySelector<HTMLElement>(`[data-nav-id="${CSS.escape(focusKey)}"]`);
    if (element) {
      element.focus();
      setFocusKey(undefined);
    }
  });

  const toggle = useCallback((key: string) => {
    setExpanded(previous => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const toggleGroup = useCallback((seed: string) => {
    setOpenGroups(previous => {
      const next = new Set(previous ?? (championSeed ? [championSeed] : []));
      if (!next.delete(seed)) next.add(seed);
      return next;
    });
  }, [championSeed]);
  const onFilter = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFilter(event.currentTarget.value);
  }, []);

  const counts: Record<LedgerFile, number> = {
    notes: ledger.notes.length + ledger.disputes.length,
    deviations: ledger.deviations.length,
    decisions: ledger.decisions.length,
    rejected: ledger.rejected.length,
  };
  const total = counts.notes + counts.deviations + counts.decisions + counts.rejected;
  const query = filter.trim().toLowerCase();
  const unrecognised = view !== "raw" && !ledger.recognised[view];
  /* Entry lists run edge to edge; their rows bring their own padding. */
  const listed = view !== "raw" && !unrecognised && total > 0;

  return (
    <ReadingPanel
      flush={listed}
      toolbar={
        <>
          <div role="group" aria-label="Log" className={segmentGroup()}>
            {VIEWS.map(item => (
              <button key={item.key} type="button" aria-pressed={item.key === view} onClick={() => setView(item.key)} className={segment()}>
                {item.title}
                {item.key === "raw" ? null : <span className="font-mono text-ink-2 tabular-nums">{counts[item.key]}</span>}
              </button>
            ))}
          </div>
          {view === "raw" || unrecognised ? null : (
            <input type="search" value={filter} onChange={onFilter} placeholder="Filter" aria-label="Filter entries" className={input({ class: "w-64" })} />
          )}
        </>
      }
    >
      {view === "raw" ? (
        <RawLogs file={rawFile} onFile={setRawFile} />
      ) : unrecognised ? (
        <div className="space-y-2">
          <Notice role="status">Entries not recognised; shown raw.</Notice>
          <RunDocument path={LEDGER_PATHS[view]} missing={RAW_MISSING[view]} initial="raw" />
        </div>
      ) : total === 0 ? (
        <Notice>No log entries yet.</Notice>
      ) : view === "deviations" ? (
        <DeviationList
          groups={ledger.deviationGroups}
          championSeed={championSeed}
          query={query}
          openGroups={groupsOpen}
          expanded={expanded}
          onToggle={toggle}
          onToggleGroup={toggleGroup}
        />
      ) : (
        <EntryList view={view} query={query} expanded={expanded} onToggle={toggle} version={detail.state.championVersion} />
      )}
    </ReadingPanel>
  );
};

type NavItemProps = { ref: RefCallback<HTMLButtonElement>; tabIndex: 0 | -1; "data-nav-id": string; onFocus: () => void };
type ItemProps = (id: string) => NavItemProps;

type EntryListProps = {
  view: "notes" | "decisions" | "rejected";
  query: string;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  version: number;
};

const EntryList: FC<EntryListProps> = ({ view, query, expanded, onToggle, version }) => {
  const { ledger } = useRunModel();
  const entries = useMemo((): readonly LedgerEntry[] => {
    const all: readonly LedgerEntry[] = view === "notes" ? [...ledger.notes, ...ledger.disputes] : view === "decisions" ? ledger.decisions : ledger.rejected;
    return all.filter(entry => matches(entry, query));
  }, [ledger, query, view]);
  const ids = useMemo(() => entries.map(entry => entry.id), [entries]);
  const { containerProps, itemProps } = useListNav<HTMLButtonElement>({ ids, onOpen: onToggle });

  if (entries.length === 0) {
    return <Notice className="px-5 py-4">{query ? "No entry matches." : "No entries in this file yet."}</Notice>;
  }
  return (
    <ul aria-label={`${view} entries`} {...containerProps}>
      {entries.map(entry => {
        const state = entry.kind === "note" ? ledger.noteState(entry.id, version) : undefined;
        const kind: ChipKind = entry.kind === "note" ? (state?.state === "rejected" ? "rejected" : entry.severity) : entry.kind === "dispute" ? "dispute" : "plain";
        return (
          <LogRow
            key={entry.id}
            entry={entry}
            kind={kind}
            itemProps={itemProps}
            expanded={expanded.has(entry.id)}
            onToggle={onToggle}
            trailing={state ? <span className={tag()}>{stateLabel(state)}</span> : undefined}
          />
        );
      })}
    </ul>
  );
};

type LogRowProps = {
  entry: LedgerEntry;
  kind: ChipKind;
  itemProps: ItemProps;
  expanded: boolean;
  onToggle: (key: string) => void;
  trailing?: ReactNode;
  first?: string;
  indent?: boolean;
  children?: ReactNode;
};

/** A 28 px row: id chip and first line; Enter or a click expands the entry in place. */
const LogRow: FC<LogRowProps> = ({ entry, kind, itemProps, expanded, onToggle, trailing, first, indent = false, children }) => {
  return (
    <li className="border-b border-line last:border-b-0">
      <button
        type="button"
        {...itemProps(entry.id)}
        aria-expanded={expanded}
        onClick={() => onToggle(entry.id)}
        className={cn("scroll-target flex h-7 w-full items-center gap-2 px-3 text-left text-sm hover:bg-sunken focus-visible:-outline-offset-2", indent && "pl-7")}
      >
        <span className={chip({ kind })}>{entry.id}</span>
        <span className="min-w-0 flex-1 truncate text-ink">{first ?? entryFirstLine(entry)}</span>
        {trailing}
      </button>
      {expanded ? <EntryDetail entry={entry} indent={indent} /> : null}
      {children}
    </li>
  );
};

/** The whole entry, ids as quiet refs (call ids too: this is a log file), and Show in flow. */
const EntryDetail: FC<{ entry: LedgerEntry; indent: boolean }> = ({ entry, indent }) => {
  const { targetOf } = useRunModel();
  const { showInFlow } = useFlowNav();
  const refs = useIdRefs({ callIds: true });
  const target = targetOf(entry.id);
  const text = (value: string, key: string): ReactNode => refs(value, key) ?? value;
  const lines: { name: string | undefined; value: string }[] = (() => {
    switch (entry.kind) {
      case "note":
        return [{ name: undefined, value: entry.text }, { name: "Source", value: entry.sourceText }];
      case "dispute":
        return [{ name: undefined, value: entry.text }, { name: "On", value: `${entry.note}${entry.where ? ` · ${entry.where}` : ""}` }];
      case "deviation":
        return [
          { name: undefined, value: entry.change },
          ...(entry.why ? [{ name: "Why", value: entry.why }] : []),
          ...(entry.gain ? [{ name: "Gain", value: entry.gain }] : []),
          ...(entry.cost ? [{ name: "Cost", value: entry.cost }] : []),
          ...(entry.literal ? [{ name: "Literal", value: entry.literal }] : []),
          ...(entry.flaggedBy ? [{ name: "Flagged by", value: entry.flaggedBy }] : []),
        ];
      case "rejected":
        return [{ name: undefined, value: entry.text }, ...(entry.summary ? [{ name: "Summary", value: entry.summary }] : [])];
      case "decision":
        return [{ name: undefined, value: entry.body }];
      default:
        return [];
    }
  })();
  return (
    <div className={cn("space-y-1 px-3 pt-1 pb-2 text-sm text-ink", indent && "pl-7")}>
      {lines.map((line, index) => (
        <p key={index} className="whitespace-pre-wrap break-words">
          {line.name ? <span className="text-ink-2">{line.name}: </span> : null}
          {text(line.value, `${entry.id}-${index}`)}
        </p>
      ))}
      {target ? (
        <Button size="sm" onClick={() => showInFlow(target)}>
          Show in flow
        </Button>
      ) : null}
    </div>
  );
};

type DeviationListProps = {
  groups: readonly DeviationGroup[];
  championSeed: string | undefined;
  query: string;
  openGroups: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onToggleGroup: (seed: string) => void;
};

/** Deviations by seed: the champion's group first and open, judge flags folded under the entry they repeat. */
const DeviationList: FC<DeviationListProps> = ({ groups, championSeed, query, openGroups, expanded, onToggle, onToggleGroup }) => {
  const shown = useMemo(() => {
    const ordered = [...groups].sort((a, b) => Number(b.seed === championSeed) - Number(a.seed === championSeed));
    return ordered.flatMap(group => {
      const own = group.own.filter(item => matches(item.entry, query) || item.flags.some(flag => matches(flag, query)));
      const unlogged = group.unlogged.filter(entry => matches(entry, query));
      return own.length + unlogged.length > 0 || query === "" ? [{ group, own, unlogged }] : [];
    });
  }, [championSeed, groups, query]);

  const isOpen = (seed: string): boolean => query !== "" || openGroups.has(seed);
  const ids = useMemo(
    () =>
      shown.flatMap(({ group, own, unlogged }) => [
        groupKey(group.seed),
        ...(query !== "" || openGroups.has(group.seed)
          ? [...own.flatMap(item => [item.entry.id, ...(expanded.has(item.entry.id) ? item.flags.map(flag => flag.id) : [])]), ...unlogged.map(entry => entry.id)]
          : []),
      ]),
    [expanded, openGroups, query, shown],
  );
  const onOpen = useCallback((key: string) => {
    if (key.startsWith("group:")) onToggleGroup(key.slice("group:".length));
    else onToggle(key);
  }, [onToggle, onToggleGroup]);
  const { containerProps, itemProps } = useListNav<HTMLButtonElement>({ ids, onOpen });

  if (shown.length === 0) {
    return <Notice className="px-5 py-4">{query ? "No entry matches." : "No entries in this file yet."}</Notice>;
  }
  return (
    <ul aria-label="Deviations by seed" {...containerProps}>
      {shown.map(({ group, own, unlogged }) => {
        const open = isOpen(group.seed);
        return (
          <li key={group.seed} className="border-b border-line last:border-b-0">
            <button
              type="button"
              {...itemProps(groupKey(group.seed))}
              aria-expanded={open}
              onClick={() => onToggleGroup(group.seed)}
              className="scroll-target flex h-7 w-full items-center gap-2 px-3 text-left text-sm hover:bg-sunken focus-visible:-outline-offset-2"
            >
              <span aria-hidden="true" className="w-3 text-ink-2">{open ? "▾" : "▸"}</span>
              <span className="font-medium text-ink tabular-nums">
                {group.seed} · {group.own.length} own · {group.flagCount} flags
              </span>
              {group.seed === championSeed ? <span className={tag({ tone: "ink" })}>champion</span> : null}
            </button>
            {open ? (
              <ul className="border-t border-line">
                {own.map(item => (
                  <LogRow
                    key={item.entry.id}
                    entry={item.entry}
                    kind="plain"
                    itemProps={itemProps}
                    expanded={expanded.has(item.entry.id)}
                    onToggle={onToggle}
                    indent
                    trailing={item.flags.length > 0 ? <span className={tag()}>flagged ×{item.flags.length}</span> : undefined}
                  >
                    {expanded.has(item.entry.id) && item.flags.length > 0 ? (
                      <ul className="border-t border-line pl-4">
                        {item.flags.map(flag => (
                          <FlagRow key={flag.id} flag={flag} itemProps={itemProps} expanded={expanded.has(flag.id)} onToggle={onToggle} />
                        ))}
                      </ul>
                    ) : null}
                  </LogRow>
                ))}
                {unlogged.map(entry => (
                  <LogRow
                    key={entry.id}
                    entry={entry}
                    kind="plain"
                    itemProps={itemProps}
                    expanded={expanded.has(entry.id)}
                    onToggle={onToggle}
                    indent
                    trailing={<span className={tag({ tone: "wait" })}>Unlogged</span>}
                  />
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
};

const FlagRow: FC<{ flag: DeviationEntry; itemProps: ItemProps; expanded: boolean; onToggle: (key: string) => void }> = ({ flag, itemProps, expanded, onToggle }) => (
  <LogRow
    entry={flag}
    kind="plain"
    itemProps={itemProps}
    expanded={expanded}
    onToggle={onToggle}
    indent
    trailing={flag.flaggedBy ? <span className="shrink-0 text-xs text-ink-2">{flag.flaggedBy}</span> : undefined}
  />
);

/** The four files as today: rendered or raw. */
const RawLogs: FC<{ file: LedgerFile; onFile: (file: LedgerFile) => void }> = ({ file, onFile }) => {
  return (
    <div className="space-y-2">
      <div role="group" aria-label="Log file" className={segmentGroup()}>
        {RAW_FILES.map(item => (
          <button key={item} type="button" aria-pressed={item === file} onClick={() => onFile(item)} className={segment({ class: "font-mono" })}>
            {LEDGER_PATHS[item]}
          </button>
        ))}
      </div>
      <RunDocument key={file} path={LEDGER_PATHS[file]} missing={RAW_MISSING[file]} />
    </div>
  );
};
