import { useCallback, useState, type ChangeEvent, type FC } from "react";
import { cn } from "../lib/cn.ts";
import { runHref } from "../lib/route.ts";
import type { MemoryDiffOpView, PendingMemoryProposalView } from "../lib/schema.ts";
import { Button } from "./Button.tsx";
import { tag } from "./styles.ts";

type MemoryDiffViewProps = {
  proposal: PendingMemoryProposalView;
  categoryLabels?: ReadonlyMap<string, string>;
  busy?: boolean;
  /** Use "secondary" on #/new so Start run stays the single primary button on that screen. */
  approveIntent?: "primary" | "secondary";
  showRunLink?: boolean;
  onResolve: (proposalId: string, action: "approve" | "dismiss", selectedIndices?: number[]) => void;
};

/**
 * Baby-red (`bg-del-bg text-del-ink`) and baby-green (`bg-add-bg text-add-ink`) diff card for
 * proposed memory changes from "Never again" feedback, prompt preference morphing, or harness scans.
 */
export const MemoryDiffView: FC<MemoryDiffViewProps> = ({
  proposal,
  categoryLabels,
  busy = false,
  approveIntent = "secondary",
  showRunLink = false,
  onResolve,
}) => {
  const [selected, setSelected] = useState<ReadonlySet<number>>(
    () => new Set(proposal.operations.map((_, index) => index)),
  );

  const toggleIndex = useCallback((index: number, checked: boolean) => {
    setSelected(previous => {
      const next = new Set(previous);
      if (checked) {
        next.add(index);
      } else {
        next.delete(index);
      }
      return next;
    });
  }, []);

  const handleApprove = useCallback(() => {
    onResolve(proposal.id, "approve", [...selected].sort((a, b) => a - b));
  }, [onResolve, proposal.id, selected]);

  const handleDismiss = useCallback(() => {
    onResolve(proposal.id, "dismiss");
  }, [onResolve, proposal.id]);

  if (proposal.status !== "pending") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-sunken/50 px-2.5 py-1.5 text-xs text-ink-2">
        <span>
          Memory diff {proposal.status === "approved" ? "approved and saved to memory" : "dismissed"}: {proposal.summary}
        </span>
        <span className={tag()}>{proposal.status}</span>
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-panel border border-line-strong bg-surface p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className={tag({ tone: "wait" })}>
            {proposal.source === "never-again"
              ? "Post-run feedback diff"
              : proposal.source === "harness-scan"
                ? "Chat scan diff"
                : "Morphed preference diff"}
          </span>
          <span className="text-xs font-medium text-ink">{proposal.summary}</span>
          {showRunLink && proposal.runId ? (
            <a href={runHref(proposal.runId, "spec")} className="font-mono text-xs text-accent hover:underline">
              {proposal.runName ?? proposal.runId}
            </a>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            intent={approveIntent}
            disabled={busy || selected.size === 0}
            onClick={handleApprove}
          >
            {busy ? "Applying…" : `Approve (${selected.size}/${proposal.operations.length})`}
          </Button>
          <Button size="sm" intent="quiet" disabled={busy} onClick={handleDismiss}>
            Dismiss
          </Button>
        </div>
      </div>

      <div className="space-y-1.5">
        {proposal.operations.map((op, index) => (
          <DiffOpRow
            key={`${proposal.id}-${index}`}
            index={index}
            op={op}
            categoryLabel={categoryLabels?.get(op.category) ?? op.category}
            checked={selected.has(index)}
            disabled={busy}
            onToggle={toggleIndex}
          />
        ))}
      </div>
    </div>
  );
};

type DiffOpRowProps = {
  index: number;
  op: MemoryDiffOpView;
  categoryLabel: string;
  checked: boolean;
  disabled: boolean;
  onToggle: (index: number, checked: boolean) => void;
};

const DiffOpRow: FC<DiffOpRowProps> = ({ index, op, categoryLabel, checked, disabled, onToggle }) => {
  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onToggle(index, event.currentTarget.checked);
  }, [index, onToggle]);

  return (
    <label
      className={cn(
        "block rounded-control border border-line p-2 text-xs transition-opacity duration-(--dur-press)",
        !checked && "opacity-55",
      )}
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={onChange}
            className="size-3.5 shrink-0 accent-accent"
          />
          <span className={tag()}>{categoryLabel}</span>
          {"entryId" in op ? <span className="font-mono text-ink-3">{op.entryId}</span> : <span className="font-mono text-add-ink">new</span>}
        </div>
        <span className="text-ink-3">{op.reason}</span>
      </div>

      <div className="space-y-1 pl-5 font-sans text-sm">
        {(op.op === "remove" || op.op === "update") && op.beforeText ? (
          <div className="flex items-start gap-2 rounded-chip border border-del-mark bg-del-bg px-2 py-1 text-del-ink">
            <span className="select-none font-mono font-semibold">−</span>
            <span className="min-w-0 flex-1 leading-snug">{op.beforeText}</span>
          </div>
        ) : null}

        {op.op === "add" || op.op === "update" ? (
          <div className="flex items-start gap-2 rounded-chip border border-add-mark bg-add-bg px-2 py-1 text-add-ink">
            <span className="select-none font-mono font-semibold">+</span>
            <span className="min-w-0 flex-1 leading-snug">{op.afterText}</span>
          </div>
        ) : null}
      </div>
    </label>
  );
};
