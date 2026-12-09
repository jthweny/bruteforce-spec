import { useCallback, useId, useState, type ChangeEvent, type FC } from "react";
import { cn } from "../lib/cn.ts";
import { stageStatus, type StageStatus } from "../lib/setup.ts";
import { segment, segmentGroup } from "../ui/styles.ts";
import { StageControls } from "./StageControls.tsx";
import { LockBar, type StageProps } from "./StageRow.tsx";

/**
 * The intent step, attached under the Prompt box: whether the run pauses after writing intent.md, and how it asks.
 * Questions is one batch of clarifying questions; Brainstorm talks the idea through in batches (adapted from the
 * superpowers brainstorming skill), with Start planning and Chat more about this after every batch.
 * The intent call always runs, so its thinking and model stay live even when the pause is off.
 */
export const IntentControls: FC<StageProps> = ({ setup }) => {
  const { draft, set, setStage, apply } = setup;
  const [hovered, setHovered] = useState(false);
  const status = stageStatus("intent", draft);
  const pauseOn = status.state === "on";
  const reasonId = useId();

  const onPause = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setStage("intent", event.currentTarget.checked);
  }, [setStage]);
  const pickQuestions = useCallback(() => {
    set("brainstorm", false);
  }, [set]);
  const pickBrainstorm = useCallback(() => {
    set("brainstorm", true);
  }, [set]);
  const fix = useCallback(() => {
    if (status.state === "blocked") {
      apply(status.fix);
    }
  }, [apply, status]);
  const enter = useCallback(() => {
    setHovered(true);
  }, []);
  const leave = useCallback(() => {
    setHovered(false);
  }, []);

  return (
    <div
      onMouseEnter={enter}
      onMouseLeave={leave}
      onFocus={enter}
      onBlur={leave}
      className="space-y-1.5 border-t border-line px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <label
          aria-describedby={reasonId}
          className={cn("flex items-center gap-1.5 text-sm font-medium", pauseOn ? "text-ink" : "text-ink-3", status.state === "locked" && "cursor-not-allowed")}
        >
          <input
            type="checkbox"
            role="switch"
            checked={pauseOn}
            disabled={status.state === "locked" || status.state === "blocked"}
            onChange={onPause}
            className="size-3.5 shrink-0 accent-accent"
          />
          Intent pause
        </label>
        <div role="group" aria-label="How the intent pause asks" className={segmentGroup({ class: cn(!pauseOn && "opacity-50") })}>
          <button type="button" aria-pressed={!draft.brainstorm} disabled={!pauseOn} onClick={pickQuestions} className={segment()}>
            Questions
          </button>
          <button type="button" aria-pressed={draft.brainstorm} disabled={!pauseOn} onClick={pickBrainstorm} className={segment()}>
            Brainstorm
          </button>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <StageControls setup={setup} control="intent" modelLabel="Intent model" thinkingLabel="Intent thinking" />
        </div>
      </div>
      <IntentNote id={reasonId} status={status} brainstorm={draft.brainstorm} expanded={hovered} onFix={fix} />
    </div>
  );
};

type IntentNoteProps = {
  id: string;
  status: StageStatus;
  brainstorm: boolean;
  expanded: boolean;
  onFix: () => void;
};

/** What the intent pause does as set, or why it cannot pause and the one change that lets it. */
const IntentNote: FC<IntentNoteProps> = ({ id, status, brainstorm, expanded, onFix }) => {
  if (status.state === "locked") {
    return <LockBar id={id} by={status.by} reason={status.reason} expanded={expanded} />;
  }
  if (status.state === "blocked") {
    return (
      <p id={id} className="text-xs text-ink-2">
        {status.reason}{" "}
        <button type="button" onClick={onFix} className="font-medium text-accent hover:underline">
          {status.fix.label}
        </button>
      </p>
    );
  }
  if (status.state === "off") {
    return <p id={id} className="text-xs text-ink-3">Writes intent.md and goes straight into planning without asking you anything.</p>;
  }
  return (
    <p id={id} className="text-xs text-ink-3">
      {brainstorm
        ? "Talk the idea through before planning (adapted from the superpowers brainstorming skill): the model plays back what it understood, lays out approaches with their trade-offs and its pick, and asks sharper questions in short batches. After each batch, choose Start planning or Chat more about this; questions you skip keep the model's assumption."
        : "Pauses once after intent.md is written with up to five clarifying questions; your answers outrank any model assumption."}
    </p>
  );
};
