import { useCallback, useMemo, useState, type ChangeEvent, type FC, type FormEvent } from "react";
import { useMemory } from "../../hooks/useMemory.ts";
import type { RunActions } from "../../hooks/useRunActions.ts";
import { cn } from "../../lib/cn.ts";
import type { MemoryCheckView } from "../../lib/schema.ts";
import { Button } from "../../ui/Button.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { panel, tag } from "../../ui/styles.ts";

type MemoryContradictionCardProps = {
  memoryCheck: MemoryCheckView;
  answer: RunActions["answer"];
};

/**
 * Pause card shown when `state.stage === "memory"` awaits user confirmation:
 * - Highlights suspected contradictions between stored preference memories and the user's prompt.
 * - Reminds the user that their prompt supersedes memory by default.
 * - Displays the full non-contradicting memory alongside the highlighted items so everything is readable.
 */
export const MemoryContradictionCard: FC<MemoryContradictionCardProps> = ({ memoryCheck, answer }) => {
  const memory = useMemory();
  const [suppressed, setSuppressed] = useState<ReadonlySet<string>>(
    () => new Set(memoryCheck.contradictions.map(item => item.entryId)),
  );
  const [showFullMemory, setShowFullMemory] = useState(true);

  const sending = answer.pending;
  const allStoreEntries = memory.state?.store.entries ?? [];
  const categories = memory.state?.store.categories ?? [];
  const categoryLabels = useMemo(
    () => new Map(categories.map(cat => [cat.id, cat.label])),
    [categories],
  );

  const conflictSet = useMemo(
    () => new Set(memoryCheck.contradictions.map(item => item.entryId)),
    [memoryCheck.contradictions],
  );

  const nonContradictingEntries = useMemo(() => {
    const selectedSet = new Set(memoryCheck.selectedEntryIds);
    return allStoreEntries.filter(entry => selectedSet.has(entry.id) && !conflictSet.has(entry.id));
  }, [allStoreEntries, conflictSet, memoryCheck.selectedEntryIds]);

  const toggleSuppress = useCallback((entryId: string, checked: boolean) => {
    setSuppressed(prev => {
      const next = new Set(prev);
      if (checked) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }, []);

  const onSubmit = useCallback((event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    answer.run(JSON.stringify({ suppressedEntryIds: [...suppressed] }));
  }, [answer, sending, suppressed]);

  return (
    <form onSubmit={onSubmit} className={panel({ layer: "raised", class: "mt-3 space-y-3 p-3" })}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className={tag({ tone: "wait" })}>Memory contradiction check</span>
          <h2 className="text-sm font-medium text-ink">
            {memoryCheck.contradictions.length > 0
              ? `${memoryCheck.contradictions.length} stored ${memoryCheck.contradictions.length === 1 ? "preference conflicts" : "preferences conflict"} with your prompt`
              : "All selected memories fit your prompt"}
          </h2>
        </div>
        <button
          type="button"
          onClick={() => setShowFullMemory(current => !current)}
          className="text-xs font-medium text-accent hover:underline"
        >
          {showFullMemory
            ? `Hide non-contradicting memory (${nonContradictingEntries.length})`
            : `Read non-contradicting memory (${nonContradictingEntries.length})`}
        </button>
      </div>

      <p className="text-xs text-ink-2">
        Your prompt supersedes memory by default. Confirm which highlighted preferences below are genuine contradictions to suppress for this run (untick any item you still want injected).
      </p>

      {memoryCheck.contradictions.length > 0 ? (
        <div className="space-y-2">
          {memoryCheck.contradictions.map(item => {
            const isSuppressed = suppressed.has(item.entryId);
            return (
              <ContradictionRow
                key={item.entryId}
                entryId={item.entryId}
                categoryLabel={categoryLabels.get(item.category) ?? item.category}
                memoryText={item.memoryText}
                promptConflict={item.promptConflict}
                reason={item.reason}
                suppressed={isSuppressed}
                disabled={sending}
                onToggle={toggleSuppress}
              />
            );
          })}
        </div>
      ) : (
        <p className="rounded-control border border-line bg-surface px-2.5 py-2 text-xs text-ink-2">
          {memoryCheck.summary}
        </p>
      )}

      {showFullMemory && nonContradictingEntries.length > 0 ? (
        <div className="space-y-1.5 rounded-panel border border-line bg-surface p-2.5">
          <p className="text-xs font-medium text-ink-2">
            Active memories that do not contradict your prompt ({nonContradictingEntries.length})
          </p>
          <ul className="max-h-44 space-y-1 overflow-auto text-xs text-ink">
            {nonContradictingEntries.map(entry => (
              <li key={entry.id} className="flex items-start gap-2 rounded-chip px-1.5 py-1 hover:bg-sunken/50">
                <span className="shrink-0 font-mono text-ink-3">{entry.id}</span>
                <span className={tag()}>{categoryLabels.get(entry.category) ?? entry.category}</span>
                <span className="min-w-0 flex-1">{entry.text}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {answer.state.status === "error" ? <Notice tone="bad">{answer.state.message}</Notice> : null}

      <div className="flex items-center justify-end gap-2 border-t border-line pt-2">
        <Button type="submit" intent="primary" disabled={sending}>
          {sending
            ? "Continuing…"
            : suppressed.size > 0
              ? `Suppress ${suppressed.size} & continue`
              : "Keep all & continue"}
        </Button>
      </div>
    </form>
  );
};

type ContradictionRowProps = {
  entryId: string;
  categoryLabel: string;
  memoryText: string;
  promptConflict: string;
  reason: string;
  suppressed: boolean;
  disabled: boolean;
  onToggle: (entryId: string, suppressed: boolean) => void;
};

const ContradictionRow: FC<ContradictionRowProps> = ({
  entryId,
  categoryLabel,
  memoryText,
  promptConflict,
  reason,
  suppressed,
  disabled,
  onToggle,
}) => {
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onToggle(entryId, event.currentTarget.checked);
  }, [entryId, onToggle]);

  return (
    <label
      className={cn(
        "block rounded-control border p-2.5 text-xs transition-colors duration-(--dur-press)",
        suppressed
          ? "border-wait bg-wait-soft/75"
          : "border-line bg-surface",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={suppressed}
            disabled={disabled}
            onChange={handleChange}
            className="size-3.5 shrink-0 accent-accent"
          />
          <span className="font-medium text-ink">
            {suppressed ? "Confirmed contradiction (suppress for this run)" : "Not a contradiction (keep active)"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-ink-3">{entryId}</span>
          <span className={tag()}>{categoryLabel}</span>
        </div>
      </div>

      <div className="mt-1.5 space-y-1 pl-5">
        <div className="rounded-chip border border-del-mark bg-del-bg px-2 py-1 text-sm text-del-ink">
          <span className="font-medium">Memory: </span>
          {memoryText}
        </div>
        <div className="rounded-chip border border-accent-line bg-accent-soft px-2 py-1 text-sm text-ink">
          <span className="font-medium text-accent">Your prompt: </span>
          {promptConflict}
        </div>
        <p className="text-ink-2">{reason}</p>
      </div>
    </label>
  );
};
