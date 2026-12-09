import { useCallback, useMemo, useState, type ChangeEvent, type FC, type FormEvent } from "react";
import type { Thinking } from "../../../../contracts.ts";
import { useRunData } from "../../hooks/runData.ts";
import { useBackendModels } from "../../hooks/useBackendModels.ts";
import { useMemory } from "../../hooks/useMemory.ts";
import { errorMessage, postJson } from "../../lib/http.ts";
import { neverAgainResponseSchema, type BackendView } from "../../lib/schema.ts";
import { ModelPicker } from "../../new/ModelPicker.tsx";
import { ThinkingToggle } from "../../new/ThinkingToggle.tsx";
import { Button } from "../../ui/Button.tsx";
import { MemoryDiffView } from "../../ui/MemoryDiffView.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { input, panel, tag } from "../../ui/styles.ts";

const BACKEND_NAMES: Readonly<Record<string, BackendView["name"]>> = {
  omp: "omp",
  claude: "claude",
  codex: "codex",
  openai: "openai",
};

/**
 * Post-run "Never again" feedback & baby-red / baby-green memory diff approval panel.
 * Appears prominently when a spec or worktree implementation finishes so you can say what
 * you liked, disliked, or never want repeated and approve the exact memory diff before saving.
 */
export const NeverAgainCard: FC = () => {
  const { runId, detail } = useRunData();
  const memory = useMemory();
  const [feedback, setFeedback] = useState("");
  const [thinking, setThinking] = useState<Thinking | undefined>("high");
  const [model, setModel] = useState(detail.summary.model ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [expandedManually, setExpandedManually] = useState(false);

  const backend = BACKEND_NAMES[detail.summary.backend];
  const { catalog, loading: modelsLoading } = useBackendModels(backend);

  const categories = memory.state?.store.categories ?? [];
  const categoryLabels = useMemo(
    () => new Map(categories.map(cat => [cat.id, cat.label])),
    [categories],
  );

  const runProposals = useMemo(
    () => (memory.state?.pending ?? []).filter(prop => prop.runId === runId && prop.status === "pending"),
    [memory.state?.pending, runId],
  );

  const isCompleted = detail.summary.status === "completed";
  const neverAgainState = detail.state.neverAgain;
  const awaitingFeedback = neverAgainState?.asked === true
    && (neverAgainState.status === "pending" || neverAgainState.status === "proposed");

  const onFeedbackChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    setFeedback(event.currentTarget.value);
  }, []);

  const handleSubmit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!feedback.trim() || submitting) return;
    setSubmitting(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const response = await postJson(
        `/api/runs/${encodeURIComponent(runId)}/never-again`,
        {
          feedback: feedback.trim(),
          ...(backend ? { backend } : {}),
          ...(model.trim() ? { model: model.trim() } : {}),
          thinking: thinking ?? "high",
        },
        neverAgainResponseSchema,
      );
      setMessage(response.message);
      setFeedback("");
      await memory.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }, [backend, feedback, memory, model, runId, submitting, thinking]);

  const handleDismissRun = useCallback(async () => {
    setSubmitting(true);
    try {
      await postJson(
        `/api/runs/${encodeURIComponent(runId)}/never-again`,
        { dismiss: true },
        neverAgainResponseSchema,
      );
      setExpandedManually(false);
      await memory.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }, [memory, runId]);

  const handleResolveProposal = useCallback((proposalId: string, action: "approve" | "dismiss", selectedOpIndices?: number[]) => {
    void memory.resolveProposal(proposalId, {
      action,
      ...(selectedOpIndices ? { selectedOpIndices } : {}),
    });
  }, [memory]);

  if (!isCompleted) {
    return null;
  }

  if (!awaitingFeedback && runProposals.length === 0 && !expandedManually) {
    return (
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-panel border border-line bg-surface px-3 py-1.5 text-xs text-ink-2">
        <span>
          Want future agents to remember what worked well or what went wrong in this run?
        </span>
        <Button size="sm" intent="quiet" onClick={() => setExpandedManually(true)}>
          Give post-run memory feedback
        </Button>
      </div>
    );
  }

  return (
    <section
      aria-labelledby="never-again-heading"
      className={panel({ layer: "raised", class: "mt-3 space-y-2.5 border-accent-line/80 p-3" })}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className={tag({ tone: "live" })}>Post-run memory feedback</span>
          <h2 id="never-again-heading" className="text-sm font-medium text-ink">
            Teach future runs what to repeat — and what mistakes to never make again
          </h2>
        </div>
        {runProposals.length === 0 ? (
          <Button size="sm" intent="quiet" disabled={submitting} onClick={() => void handleDismissRun()}>
            Skip for this run
          </Button>
        ) : null}
      </div>

      <p className="text-xs text-ink-2">
        Tell future agents what they got right, what felt awkward, or what went wrong in this spec or implementation. The memory curator converts your note into a baby-red and baby-green diff below — nothing changes your saved preferences until you click <strong className="font-medium text-ink">Approve</strong>.
      </p>

      {runProposals.map(proposal => (
        <MemoryDiffView
          key={proposal.id}
          proposal={proposal}
          categoryLabels={categoryLabels}
          busy={memory.busy}
          approveIntent="primary"
          onResolve={handleResolveProposal}
        />
      ))}

      <form onSubmit={e => void handleSubmit(e)} className="space-y-2">
        <textarea
          value={feedback}
          onChange={onFeedbackChange}
          disabled={submitting}
          rows={2}
          placeholder="What did you like, dislike, or never want an agent to do again after seeing this spec or implementation?"
          aria-label="Never again feedback"
          className={input({ kind: "area", class: "w-full text-sm" })}
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <ThinkingToggle
              label="Curator thinking"
              value={thinking}
              defaultLabel="high (default)"
              defaultHint="Default curator thinking level (high)"
              onChange={level => setThinking(level ?? "high")}
            />
            <ModelPicker
              label="Curator model"
              value={model}
              inheritedLabel={catalog?.defaultModel ? `Default (${catalog.defaultModel.split("/").at(-1)})` : "Run model"}
              models={catalog?.models ?? []}
              loading={modelsLoading}
              onChange={setModel}
              className="w-52"
            />
          </div>

          <Button
            type="submit"
            intent={runProposals.length > 0 ? "secondary" : "primary"}
            disabled={submitting || !feedback.trim()}
          >
            {submitting ? "Generating memory diff…" : "Propose memory diff"}
          </Button>
        </div>
      </form>

      {message ? <p role="status" className="text-xs text-ink-2">{message}</p> : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
    </section>
  );
};
