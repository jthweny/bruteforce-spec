import { useEffect, useRef, type FC, type KeyboardEvent, type ReactNode } from "react";
import { useInspectorActions } from "../../hooks/useInspector.ts";
import { cn } from "../../lib/cn.ts";
import { formatClock, type MarkState } from "../../lib/format.ts";
import { useFlash } from "../../lib/motion.ts";
import { flowDomId, type Block } from "../../lib/parse/types.ts";
import { ErrorBoundary } from "../../ui/ErrorBoundary.tsx";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { openFilesPath } from "../tabs/FilesTab.tsx";
import { BlockCeiling } from "./CallUnit.tsx";

export type BlockViewProps<B extends Block> = { block: B; open: boolean; onToggle: () => void };
type StageBlockProps = BlockViewProps<Block> & { children: ReactNode; headerExtra?: ReactNode; summary?: string };

/** The round sweep marks a stage or round finishing while it is watched, never a block that loads finished. */
const finishedRunning = (previous: MarkState, next: MarkState): boolean => previous === "running" && next === "done";

/**
 * One stage or round: a surface panel on the bg canvas. Its header (2 px inset, so its 6 px corners sit concentric
 * in the panel's 8 px) toggles the body; the body's units share the block's time ceiling.
 */
export const StageBlock: FC<StageBlockProps> = ({ block, open, onToggle, headerExtra, summary, children }) => {
  const { open: openCall } = useInspectorActions();
  const sweep = useFlash(block.state, 600, finishedRunning);
  const first = block.calls[0];
  const id = flowDomId({ kind: "block", key: block.key });
  return (
    <section id={id} className="scroll-target min-w-0 rounded-panel border border-line bg-surface">
      <div className={cn("flex min-w-0 items-center gap-2 rounded-control p-0.5 pr-2", sweep && "flash-sweep")}>
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            onClick={onToggle}
            className="flex h-7 w-full min-w-0 items-center gap-2 rounded-control px-1.5 text-left transition-[background-color] duration-(--dur-press) ease-out hover:bg-sunken"
          >
            <span aria-hidden="true" className="w-3 text-ink-2">{open ? "▾" : "▸"}</span>
            <span className="font-mono text-xs text-ink-2 tabular-nums">{block.number}</span>
            <span className="shrink-0 font-heading tracking-heading text-ink">{block.title}</span>
            <StatusMark state={block.state} />
            <span className="shrink-0 text-xs text-ink-2 tabular-nums">{block.calls.length} calls{block.durationMs !== undefined && ` · ${formatClock(block.durationMs)}`}</span>
            {!open && <span className="truncate text-sm text-ink-2" title={summary ?? block.summary}>{summary ?? block.summary}</span>}
          </button>
        </h2>
        {headerExtra}
      </div>
      {open && <ErrorBoundary resetKey={block.key} onOpenCall={first && (() => openCall(first.id))} onRaw={first && (() => openFilesPath(`calls/${first.id}.json`))}>
        <BlockCeiling calls={block.calls}>
          <BlockGrid id={`${id}-body`}>{children}</BlockGrid>
        </BlockCeiling>
      </ErrorBoundary>}
    </section>
  );
};

type BlockGridProps = { id: string; children: ReactNode };
const BlockGrid: FC<BlockGridProps> = ({ id, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const update = (): void => {
      const items = Array.from(root.querySelectorAll<HTMLElement>("[data-cell]:not(:disabled)"));
      const focused = items.find(item => item === document.activeElement);
      const current = focused ?? items.find(item => item.tabIndex === 0) ?? items[0];
      for (const item of items) item.tabIndex = item === current ? 0 : -1;
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.matches("[data-cell]")) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-cell]:not(:disabled)"));
    const row = Number(target.dataset.row);
    const col = Number(target.dataset.col);
    let next: HTMLElement | undefined;
    if (event.key === "Home" || event.key === "End") next = event.key === "Home" ? items[0] : items.at(-1);
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const peers = items.filter(item => Number(item.dataset.row) === row);
      next = peers[peers.indexOf(target) + (event.key === "ArrowLeft" ? -1 : 1)];
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const direction = event.key === "ArrowUp" ? -1 : 1;
      const peers = items.filter(item => (Number(item.dataset.row) - row) * direction > 0);
      next = peers.sort((a, b) => (Number(a.dataset.row) - Number(b.dataset.row)) * direction || Math.abs(Number(a.dataset.col) - col) - Math.abs(Number(b.dataset.col) - col))[0];
    }
    if (!next) return;
    event.preventDefault();
    target.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  };
  return <div id={id} ref={ref} onKeyDown={onKeyDown} className="min-w-0 px-2 pb-2">{children}</div>;
};
