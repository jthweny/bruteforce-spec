import { useCallback, useEffect, useMemo, useRef, type FC, type FormEvent, type KeyboardEvent } from "react";
import { useHotkeys } from "../hooks/useHotkeys.ts";
import type { MetaState } from "../hooks/useMeta.ts";
import { STEPS, STEP_TITLES, useNewSpec, type NewSpec, type Step } from "../hooks/useNewSpec.ts";
import type { MetaView } from "../lib/schema.ts";
import { Button } from "../ui/Button.tsx";
import { Notice } from "../ui/Notice.tsx";
import { help, panel } from "../ui/styles.ts";
import { StepRow } from "./StepRow.tsx";
import { stepSummary } from "./stepSummary.ts";
import { BackendStep } from "./steps/BackendStep.tsx";
import { ContextStep } from "./steps/ContextStep.tsx";
import { IdeaStep } from "./steps/IdeaStep.tsx";
import { QuestionsStep } from "./steps/QuestionsStep.tsx";
import { ReviewStep } from "./steps/ReviewStep.tsx";
import { SettingsStep } from "./steps/SettingsStep.tsx";
import { TimeStep } from "./steps/TimeStep.tsx";

type NewSpecPageProps = {
  meta: MetaState;
};

export const NewSpecPage: FC<NewSpecPageProps> = ({ meta }) => {
  if (meta.status === "loading") {
    return <Notice role="status" className="py-4">Loading settings.</Notice>;
  }
  if (meta.status === "error") {
    return (
      <Notice role="alert" className="py-4 text-bad">
        Cannot load settings: {meta.message}
      </Notice>
    );
  }
  return <NewSpecSteps meta={meta.meta} />;
};

/** The open step's first field; a field marked `data-autofocus` goes ahead of it. */
const FIRST_FIELD = "input:not([type=radio]):not(:disabled), input[type=radio]:checked, textarea, select, summary, button:not(:disabled)";

type NewSpecStepsProps = {
  meta: MetaView;
};

/** Seven step rows: finished ones collapse to a summary with Edit, the open one shows its fields. */
const NewSpecSteps: FC<NewSpecStepsProps> = ({ meta }) => {
  const spec = useNewSpec(meta);
  const openRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const { next, skipToReview, step } = spec;

  useHotkeys(useMemo(() => ({ "Mod+Enter": (event: globalThis.KeyboardEvent) => {
    event.preventDefault();
    skipToReview();
  } }), [skipToReview]));

  /* Focus goes to the open step's first field; on Review to Start. */
  useEffect(() => {
    if (step === "review") {
      startRef.current?.focus();
      return;
    }
    const container = openRef.current;
    const target = container?.querySelector<HTMLElement>("[data-autofocus]") ?? container?.querySelector<HTMLElement>(FIRST_FIELD);
    target?.focus();
  }, [step]);

  const submit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    next();
  }, [next]);
  /* A held Enter never moves on or starts: only a fresh press does. */
  const ignoreRepeat = useCallback((event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Enter" && event.repeat) {
      event.preventDefault();
    }
  }, []);

  const isReview = step === "review";
  const starting = spec.start.status === "pending";
  const busy = spec.checking || starting;

  return (
    <section aria-labelledby="new-spec-title" className="max-w-180 py-4">
      <h1 id="new-spec-title" className="text-lg font-title tracking-title text-ink">
        New spec
      </h1>
      <p className="truncate font-mono text-sm text-ink-2" title={`from ${meta.cwd} into ${meta.out}`}>
        from {meta.cwd} into {meta.out}
      </p>
      <ol className={panel({ layer: "surface", class: "mt-3" })}>
        {STEPS.map((item, index) => (
          <StepRow
            key={item}
            number={index + 1}
            title={STEP_TITLES[item]}
            state={index === spec.stepIndex ? "open" : index <= spec.furthest ? "done" : "ahead"}
            summary={index === spec.stepIndex ? undefined : stepSummary(item, spec)}
            onEdit={() => spec.goTo(item)}
          >
            {index === spec.stepIndex ? (
              <form onSubmit={submit} onKeyDown={ignoreRepeat} noValidate className="space-y-3">
                <div ref={openRef}>
                  <StepBody step={item} spec={spec} />
                </div>
                {spec.error ? (
                  <p role="alert" className="text-sm text-bad">
                    {spec.error}
                  </p>
                ) : null}
                {isReview && spec.start.status === "error" ? (
                  <p role="alert" className="text-sm text-bad">
                    The run did not start: {spec.start.message}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-3">
                  {isReview ? (
                    <Button ref={startRef} type="submit" intent="primary" disabled={busy} aria-keyshortcuts="Enter" title="Start (Enter)">
                      {starting ? "Starting" : "Start"}
                    </Button>
                  ) : (
                    <Button type="submit" disabled={busy} aria-keyshortcuts="Enter" title="Next (Enter)">
                      {spec.checking ? "Checking" : "Next"}
                    </Button>
                  )}
                  {isReview ? null : <span className={help()}>Enter: next · ⌘/Ctrl+Enter: skip to Review</span>}
                </div>
              </form>
            ) : null}
          </StepRow>
        ))}
      </ol>
    </section>
  );
};

type StepBodyProps = {
  step: Step;
  spec: NewSpec;
};

const StepBody: FC<StepBodyProps> = ({ step, spec }) => {
  switch (step) {
    case "idea":
      return <IdeaStep spec={spec} />;
    case "context":
      return <ContextStep spec={spec} />;
    case "time":
      return <TimeStep spec={spec} />;
    case "backend":
      return <BackendStep spec={spec} />;
    case "questions":
      return <QuestionsStep spec={spec} />;
    case "settings":
      return <SettingsStep spec={spec} />;
    case "review":
      return <ReviewStep spec={spec} />;
    default:
      return null;
  }
};
