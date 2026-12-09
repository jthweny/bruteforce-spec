import { useCallback, useEffect, useMemo, useRef, type ChangeEvent, type FC, type FormEvent } from "react";
import type { RunActions } from "../../hooks/useRunActions.ts";
import { useStoredDraft } from "../../hooks/useStoredDraft.ts";
import { cn } from "../../lib/cn.ts";
import { runHref } from "../../lib/route.ts";
import type { ProposalsView, ProposalVerdictName } from "../../lib/schema.ts";
import { Button } from "../../ui/Button.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { help, input, panel, segment, segmentGroup, tag } from "../../ui/styles.ts";

type ProposalDraftEntry = {
  verdict: ProposalVerdictName;
  reason: string;
};

type ProposalDraftState = {
  entries: Record<string, ProposalDraftEntry>;
  extra: string;
};

const EMPTY_PROPOSAL_DRAFT: ProposalDraftState = { entries: {}, extra: "" };

const REASON_CHIPS: Record<ProposalVerdictName, readonly string[]> = {
  approve: ["High leverage", "Clean simplification", "Fixes real pain", "Low risk win"],
  reject: ["Out of scope", "Too complex for gain", "Adds config bloat", "Already covered"],
  defer: ["Not right now", "Do smaller items first", "Needs separate spec"],
};

const SIZE_SECTIONS = [
  { size: "small" as const, title: "Small proposals", note: "Focused 1–2 file improvements" },
  { size: "medium" as const, title: "Medium proposals", note: "Cohesive feature or workflow upgrades" },
  { size: "large" as const, title: "Large proposals", note: "Cross-cutting or architectural capabilities" },
];

type ProposalDeckProps = {
  runId: string;
  proposals: ProposalsView;
  answer: RunActions["answer"];
};

export const ProposalDeck: FC<ProposalDeckProps> = ({ runId, proposals, answer }) => {
  const draftKey = `bruteforce-spec:proposals:${runId}:${proposals.proposals.length}`;
  const [draft, setDraft, clearDraft] = useStoredDraft<ProposalDraftState>(draftKey, EMPTY_PROPOSAL_DRAFT);
  const sending = answer.pending;
  const submittedRef = useRef(false);

  useEffect(() => {
    if (answer.state.status === "done" && submittedRef.current) {
      submittedRef.current = false;
      clearDraft();
    } else if (answer.state.status === "error") {
      submittedRef.current = false;
    }
  }, [answer.state.status, clearDraft]);
  const shadowMap = useMemo(() => {
    return new Map((proposals.shadowPredictions ?? []).map(item => [item.id, item]));
  }, [proposals.shadowPredictions]);

  const resolved = useMemo(() => {
    return proposals.proposals.map(item => {
      const saved = draft.entries[item.id];
      return {
        proposal: item,
        verdict: saved?.verdict ?? "defer",
        reason: saved?.reason ?? "",
        shadow: shadowMap.get(item.id),
      };
    });
  }, [draft.entries, proposals.proposals, shadowMap]);

  const counts = useMemo(() => {
    let approved = 0;
    let rejected = 0;
    let deferred = 0;
    const missingReasons: string[] = [];
    for (const row of resolved) {
      if (row.verdict === "approve") approved++;
      else if (row.verdict === "reject") rejected++;
      else deferred++;
      if ((row.verdict === "approve" || row.verdict === "reject") && !row.reason.trim()) {
        missingReasons.push(row.proposal.id);
      }
    }
    return { approved, rejected, deferred, missingReasons };
  }, [resolved]);

  const setRowVerdict = useCallback((id: string, verdict: ProposalVerdictName) => {
    setDraft(prev => ({
      ...prev,
      entries: {
        ...prev.entries,
        [id]: { verdict, reason: prev.entries[id]?.reason ?? "" },
      },
    }));
  }, [setDraft]);

  const setRowReason = useCallback((id: string, reason: string, fallbackVerdict: ProposalVerdictName) => {
    setDraft(prev => ({
      ...prev,
      entries: {
        ...prev.entries,
        [id]: { verdict: prev.entries[id]?.verdict ?? fallbackVerdict, reason },
      },
    }));
  }, [setDraft]);

  const onExtraChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const text = event.currentTarget.value;
    setDraft(prev => ({ ...prev, extra: text }));
  }, [setDraft]);

  const onApplyShadow = useCallback(() => {
    if (!proposals.shadowPredictions?.length) return;
    setDraft(prev => {
      const nextEntries = { ...prev.entries };
      for (const pred of proposals.shadowPredictions ?? []) {
        const existingReason = prev.entries[pred.id]?.reason;
        nextEntries[pred.id] = {
          verdict: pred.verdict,
          reason: existingReason && existingReason.trim() ? existingReason : pred.reason,
        };
      }
      return { ...prev, entries: nextEntries };
    });
  }, [proposals.shadowPredictions, setDraft]);

  const onSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending) return;
    const payload = JSON.stringify({
      kind: "proposal-decisions",
      decisions: resolved.map(row => ({
        id: row.proposal.id,
        verdict: row.verdict,
        reason: row.reason.trim(),
      })),
      ...(draft.extra.trim() ? { extra: draft.extra.trim() } : {}),
    });
    submittedRef.current = true;
    answer.run(payload);
  }, [answer, draft.extra, resolved, sending]);

  return (
    <form onSubmit={onSubmit} className={panel({ layer: "raised", class: "mt-3 space-y-3 p-3" })}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
        <div className="flex items-center gap-2">
          <StatusMark state="awaiting-answers" />
          <h2 className="text-sm font-medium text-ink">
            Review spec plan items
          </h2>
          <span className="font-mono text-xs text-ink-2">
            {counts.approved} approve · {counts.rejected} reject · {counts.deferred} defer
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <a href={runHref(runId, "spec")} className="inline-flex h-7 items-center rounded-control border border-line px-2 text-xs font-medium text-accent transition-colors duration-(--dur-press) hover:border-line-strong">
            Open spec.md
          </a>
          {proposals.shadowPredictions && proposals.shadowPredictions.length > 0 && (
            <>
              <span className={tag()}>
                Shadow judge ready ({proposals.tasteHistoryCount} past calls)
              </span>
              <Button size="sm" intent="quiet" disabled={sending} onClick={onApplyShadow}>
                Load shadow picks
              </Button>
            </>
          )}
        </div>
      </div>

      <p className={help()}>
        The full <span className="font-mono text-xs">spec.md</span> plan is saved. Only <strong className="font-medium text-ink">Approve</strong> items proceed to parallel worktree implementation; <strong className="font-medium text-ink">Reject</strong> items are logged to <span className="font-mono text-xs">.bruteforce-spec/taste.jsonl</span> so future runs skip them; <strong className="font-medium text-ink">Defer</strong> holds items for later.
      </p>

      {SIZE_SECTIONS.map(section => {
        const rows = resolved.filter(item => item.proposal.size === section.size);
        if (!rows.length) return null;
        return (
          <div key={section.size} className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-medium text-ink">{section.title}</h3>
              <span className="text-xs text-ink-3">{section.note}</span>
            </div>
            <div className="divide-y rounded-panel border bg-surface">
              {rows.map(row => (
                <ProposalRow
                  key={row.proposal.id}
                  id={row.proposal.id}
                  title={row.proposal.title}
                  kind={row.proposal.kind}
                  summary={row.proposal.summary}
                  specExcerpt={row.proposal.specExcerpt}
                  impact={row.proposal.impact}
                  effort={row.proposal.effort}
                  risk={row.proposal.risk}
                  files={row.proposal.files}
                  verdict={row.verdict}
                  reason={row.reason}
                  shadowVerdict={row.shadow?.verdict}
                  disabled={sending}
                  onVerdict={setRowVerdict}
                  onReason={setRowReason}
                />
              ))}
            </div>
          </div>
        );
      })}

      {counts.missingReasons.length > 0 && (
        <p role="status" className="rounded-control bg-wait-soft px-2.5 py-1.5 text-xs text-wait">
          Reminder: {counts.missingReasons.join(", ")} {counts.missingReasons.length === 1 ? "has" : "have"} no one-line reason yet. Adding a short why helps calibrate the auto-judge.
        </p>
      )}

      {answer.state.status === "error" && (
        <Notice tone="bad">{answer.state.message}</Notice>
      )}

      <div className="space-y-2 border-t pt-2.5">
        <label className="block space-y-1 text-xs text-ink-2">
          <span className="font-medium text-ink">
            Were these 15 ideas any good overall, and why did you add or reject items? (feeds future taste &amp; memory learning)
          </span>
          <input
            type="text"
            value={draft.extra}
            onChange={onExtraChange}
            disabled={sending}
            placeholder="Tell future runs what landed well, what missed the mark, and any guidance for the approved items…"
            aria-label="Were these 15 ideas any good overall, and why did you add or reject items?"
            className={input({ class: "w-full text-sm" })}
          />
        </label>
        <div className="flex justify-end">
          <Button type="submit" intent="primary" disabled={sending}>
            {sending
              ? "Saving decisions…"
              : counts.approved > 0
                ? `Continue with ${counts.approved} approved`
                : "Record ledger & finish"}
          </Button>
        </div>
      </div>
    </form>
  );
};

type ProposalRowProps = {
  id: string;
  title: string;
  kind: "addition" | "simplification";
  summary: string;
  specExcerpt: string | undefined;
  impact: string;
  effort: string;
  risk: string;
  files: readonly string[];
  verdict: ProposalVerdictName;
  reason: string;
  shadowVerdict: ProposalVerdictName | undefined;
  disabled: boolean;
  onVerdict: (id: string, verdict: ProposalVerdictName) => void;
  onReason: (id: string, reason: string, fallbackVerdict: ProposalVerdictName) => void;
};

const ProposalRow: FC<ProposalRowProps> = ({
  id,
  title,
  kind,
  summary,
  specExcerpt,
  impact,
  effort,
  risk,
  files,
  verdict,
  reason,
  shadowVerdict,
  disabled,
  onVerdict,
  onReason,
}) => {
  const onReasonInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onReason(id, event.currentTarget.value, verdict);
  }, [id, onReason, verdict]);

  return (
    <div className={cn("space-y-1.5 px-3 py-2.5", verdict === "approve" && "bg-accent-soft/50")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-xs font-medium text-ink-2">{id}</span>
            <span className="text-sm font-medium text-ink">{title}</span>
            {kind === "simplification" && <span className={tag()}>simplification</span>}
            {shadowVerdict && (
              <span className={tag()} title="Shadow judge prediction from your past taste ledger">
                judge: {shadowVerdict}
              </span>
            )}
          </div>
          <p className="text-sm text-ink-2">{summary}</p>
          {specExcerpt && specExcerpt !== summary && (
            <p className="border-l-2 border-line pl-2 text-xs text-ink-3 line-clamp-2" title={specExcerpt}>
              {specExcerpt}
            </p>
          )}
          <p className="text-xs text-ink-3">
            <span>Impact: {impact}</span>
            {" · "}
            <span>Effort: {effort}</span>
            {" · "}
            <span>Risk: {risk}</span>
            {files.length > 0 && (
              <>
                {" · "}
                <span className="font-mono">{files.slice(0, 3).join(", ")}{files.length > 3 ? ` +${files.length - 3}` : ""}</span>
              </>
            )}
          </p>
        </div>

        <div role="group" aria-label={`Decision for ${id}`} className={segmentGroup()}>
          {(["approve", "reject", "defer"] as const).map(option => (
            <button
              key={option}
              type="button"
              disabled={disabled}
              aria-pressed={verdict === option}
              onClick={() => onVerdict(id, option)}
              className={segment()}
            >
              {option === "approve" ? "Approve" : option === "reject" ? "Reject" : "Defer"}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          value={reason}
          onChange={onReasonInput}
          disabled={disabled}
          placeholder={verdict === "defer" ? "Optional note (why later)" : `One-line reason for ${verdict} (trains future loops)`}
          aria-label={`One-line reason for ${id}`}
          className={input({ class: "h-7 min-w-52 flex-1 text-xs" })}
        />
        <div className="flex flex-wrap items-center gap-1">
          {REASON_CHIPS[verdict].map(chipText => (
            <button
              key={chipText}
              type="button"
              disabled={disabled}
              onClick={() => onReason(id, chipText, verdict)}
              className="rounded-chip border border-line px-1.5 py-0.5 text-xs text-ink-2 transition-colors duration-(--dur-press) hover:border-line-strong hover:text-ink"
            >
              {chipText}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
