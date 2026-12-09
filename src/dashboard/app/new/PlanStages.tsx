import { useCallback, type ChangeEvent, type FC } from "react";
import { freshReviewOn, goalStep, isResearchOnly, optionLock, quickSpecOn, webSearchEnabled } from "../lib/setup.ts";
import { segment, segmentGroup } from "../ui/styles.ts";
import { FlagField } from "./FlagField.tsx";
import { StageControls } from "./StageControls.tsx";
import { LockedOptionRow, StageRow, type StageProps } from "./StageRow.tsx";

/** Full planning runs every deliberative stage below; Quick spec writes spec.md in one call and skips them. */
export const PlanningDepth: FC<StageProps> = ({ setup }) => {
  const { draft, set } = setup;
  const quickSpec = quickSpecOn(draft);
  const full = useCallback(() => {
    set("quickSpec", false);
  }, [set]);
  const quick = useCallback(() => {
    set("quickSpec", true);
  }, [set]);
  return (
    <div role="group" aria-label="How the spec is planned" className={segmentGroup()}>
      <button
        type="button"
        aria-pressed={!quickSpec}
        onClick={full}
        title="Runs the planning stages enabled below before writing spec.md"
        className={segment()}
      >
        Full planning
      </button>
      <button
        type="button"
        aria-pressed={quickSpec}
        onClick={quick}
        title="Writes spec.md directly from the brief and context in one call (--quick-spec)"
        className={segment()}
      >
        Quick spec
      </button>
    </div>
  );
};

/** Quick spec among the rows the picked goal locks off: the planning-depth switch, dimmed, with the reason. */
export const QuickSpecRow: FC<StageProps> = ({ setup }) => {
  const lock = optionLock("quickSpec", setup.draft);
  if (!lock) {
    return null;
  }
  return (
    <LockedOptionRow
      title="Quick spec"
      hint="Writes spec.md straight from the brief in one call instead of running the planning stages"
      lock={lock}
    >
      <PlanningDepth setup={setup} />
    </LockedOptionRow>
  );
};

export const SeedsStage: FC<StageProps> = ({ setup }) => {
  const step = goalStep("seeds", setup.draft);
  if (step) {
    return (
      <StageRow setup={setup} id="seeds" title={step.title} hint={step.hint}>
        <FlagField setup={setup} name="blind-seeds" width="xs" />
        <StageControls setup={setup} control="seeds" modelLabel="Seed model" thinkingLabel="Seed thinking" parallel />
        <span className="w-full text-xs text-ink-3">
          Each seed writes one brief. Lenses shape competing spec approaches, so briefs are written without them.
        </span>
      </StageRow>
    );
  }
  return (
    <StageRow
      setup={setup}
      id="seeds"
      title="Blind seeds & judges"
      hint="Isolated agents write competing approaches under distinct thinking styles; blind judges rank them without seeing who wrote what"
    >
      <FlagField setup={setup} name="blind-seeds" width="xs" />
      <FlagField setup={setup} name="lenses" width="xl" />
      <StageControls setup={setup} control="seeds" modelLabel="Seed model" thinkingLabel="Seed thinking" parallel />

      <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line/70 pt-1.5">
        <FlagField setup={setup} name="judge-votes" width="xs" />
        <StageControls setup={setup} control="judges" modelLabel="Judge model" thinkingLabel="Judge thinking" parallel />
      </div>
    </StageRow>
  );
};

export const LoopbackStage: FC<StageProps> = ({ setup }) => {
  return (
    <StageRow
      setup={setup}
      id="loopback"
      title="Loopback"
      hint="Asks the top-ranked seeds back to critique their own design and pitch a contrarian challenger in a blind head-to-head vote"
    >
      <FlagField setup={setup} name="loopback-top" width="xs" suffix="% of seeds" />
      <StageControls setup={setup} control="loopback" parallel />
    </StageRow>
  );
};

export const ResearchStage: FC<StageProps> = ({ setup }) => {
  const step = goalStep("research", setup.draft);
  if (step) {
    return (
      <StageRow setup={setup} id="research" title={step.title} hint={step.hint}>
        <FlagField setup={setup} name="web-research-calls" width="xs" />
        <FlagField setup={setup} name="web-research-min" width="xs" />
        <FlagField setup={setup} name="research-layers" width="xs" />
        <StageControls setup={setup} control="research" builtInThinking="low" parallel />
        <span className="w-full text-xs text-ink-3">
          Research layers (1 to 4): layer 1 answers the seeds' questions; each later layer re-reads the findings so far, verifies weak claims, fills gaps and looks for contradicting sources. Agents per layer and Min searches each apply to every layer.
        </span>
      </StageRow>
    );
  }
  return (
    <StageRow
      setup={setup}
      id="research"
      title="Web research"
      hint={webSearchEnabled(setup.draft)
        ? "Parallel research agents run live web searches and page fetches on open questions from the seeds, adding web-research.md to context"
        : "Planning agents do not search the web or fetch pages for this run."}
    >
      <FlagField setup={setup} name="web-research-calls" width="xs" />
      <FlagField setup={setup} name="web-research-min" width="xs" />
      <StageControls setup={setup} control="research" builtInThinking="low" parallel />
    </StageRow>
  );
};

/** The judges as a step of their own, where the picked goal runs them after the research they rate. */
export const JudgesStage: FC<StageProps> = ({ setup }) => {
  const step = goalStep("judges", setup.draft);
  if (!step) {
    return null;
  }
  return (
    <StageRow setup={setup} id="seeds" row="judges" title={step.title} hint={step.hint}>
      <FlagField setup={setup} name="judge-votes" width="xs" />
      <StageControls setup={setup} control="judges" modelLabel="Judge model" thinkingLabel="Judge thinking" parallel />
    </StageRow>
  );
};

export const AnglesStage: FC<StageProps> = ({ setup }) => {
  return (
    <StageRow
      setup={setup}
      id="angles"
      title="Angle checks"
      hint="Critics attack the leading approach's core premise (core assumption, simpler alternative, outside view) before rounds refine details"
    >
      <FlagField setup={setup} name="angle-critics" width="xs" />
      <FlagField setup={setup} name="max-angle-checks" width="xs" />
      <StageControls setup={setup} control="angles" parallel />
    </StageRow>
  );
};

export const RoundsStage: FC<StageProps> = ({ setup }) => {
  return (
    <StageRow
      setup={setup}
      id="rounds"
      title="Challenge rounds"
      hint="Parallel reviewers probe edge cases, simpler paths and scale limits each round; one merge folds every unmerged note into champion.md"
    >
      <FlagField setup={setup} name="seeds-per-round" width="xs" />
      <FlagField setup={setup} name="quiet-rounds" width="xs" />
      <FlagField setup={setup} name="max-rounds" width="xs" />
      <StageControls setup={setup} control="rounds" modelLabel="Reviewer model" thinkingLabel="Round thinking" parallel />

      <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line/70 pt-1.5">
        <StageControls setup={setup} control="merge" modelLabel="Merge model" thinkingLabel="Merge thinking" />
      </div>
    </StageRow>
  );
};

export const WriteStage: FC<StageProps> = ({ setup }) => {
  const { draft } = setup;
  const step = goalStep("write", draft);
  if (step && isResearchOnly(draft)) {
    return (
      <StageRow setup={setup} id="write" title={step.title} hint={step.hint}>
        <StageControls setup={setup} control="write" modelLabel="Report model" thinkingLabel="Report thinking" />
      </StageRow>
    );
  }
  const defaultHint = quickSpecOn(draft)
    ? "Writes spec.md straight from the prompt and context in a single call, then runs an optional fresh-eyes review"
    : "Runs drift check, compresses champion.md and notes into spec.md, checks coverage so nothing was lost, and runs a fresh-eyes review";

  return (
    <StageRow setup={setup} id="write" title={step?.title ?? "Write spec.md"} hint={step?.hint ?? defaultHint}>
      <StageControls setup={setup} control="write" modelLabel="Spec model" thinkingLabel="Spec thinking" />

      <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line/70 pt-1.5">
        <FreshReviewControls setup={setup} />
      </div>
    </StageRow>
  );
};

/** The Fresh-eyes review switch and its model: part of the write stage, or a row of its own once a goal locks it off. */
const FreshReviewControls: FC<StageProps> = ({ setup }) => {
  const { draft, set } = setup;
  const reviewOn = freshReviewOn(draft);
  const onReview = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("freshReview", event.currentTarget.checked);
  }, [set]);
  return (
    <>
      <label
        title="A model with zero prior context reads spec.md cold and flags any blocker ambiguities before implementation (off: --no-review)"
        className="flex items-center gap-1.5 text-sm text-ink-2"
      >
        <input type="checkbox" checked={reviewOn} onChange={onReview} className="size-3.5 shrink-0 accent-accent" />
        Fresh-eyes review
      </label>
      <StageControls setup={setup} control="review" modelLabel="Review model" thinkingLabel="Review thinking" disabled={!reviewOn} />
    </>
  );
};

/** The Fresh-eyes review among the rows the picked goal locks off, dimmed, with the reason. */
export const FreshReviewRow: FC<StageProps> = ({ setup }) => {
  const lock = optionLock("freshReview", setup.draft);
  if (!lock) {
    return null;
  }
  return (
    <LockedOptionRow
      title="Fresh-eyes review"
      hint="A model with no prior context reads the finished spec.md cold and flags blocker ambiguities"
      lock={lock}
    >
      <FreshReviewControls setup={setup} />
    </LockedOptionRow>
  );
};
