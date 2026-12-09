import { useMemo, type FC } from "react";
import { useHotkeys } from "../hooks/useHotkeys.ts";
import type { MetaState } from "../hooks/useMeta.ts";
import { useNewSpec } from "../hooks/useNewSpec.ts";
import type { RunsState } from "../hooks/useRuns.ts";
import type { MetaView } from "../lib/schema.ts";
import { stageSections, type StageRowId, type StageSection } from "../lib/setup.ts";
import { Notice } from "../ui/Notice.tsx";
import { panel, tag } from "../ui/styles.ts";
import { ImplementStage, RepeatStage, ReviewStage, VerifyStage } from "./AfterStages.tsx";
import { ContextStage, ScoutStage } from "./ContextStages.tsx";
import { HarnessSection } from "./HarnessSection.tsx";
import { LaunchBar } from "./LaunchBar.tsx";
import { MemorySection } from "./MemorySection.tsx";
import { AnglesStage, FreshReviewRow, JudgesStage, LoopbackStage, PlanningDepth, QuickSpecRow, ResearchStage, RoundsStage, SeedsStage, WriteStage } from "./PlanStages.tsx";
import { StageGroup, type StageProps } from "./StageRow.tsx";
import { TemplatesSection } from "./TemplatesSection.tsx";
type NewSpecPageProps = {
  meta: MetaState;
  /** Every run under the out folder; Use research offers the research reports of the finished ones. */
  runs: RunsState;
  template?: string;
};

export const NewSpecPage: FC<NewSpecPageProps> = ({ meta, runs, template }) => {
  if (meta.status === "loading") {
    return (
      <Notice role="status" className="py-4">
        Loading settings.
      </Notice>
    );
  }
  if (meta.status === "error") {
    return (
      <Notice tone="bad" compact role="alert" className="my-4">
        Cannot load settings: {meta.message}. Retrying.
      </Notice>
    );
  }
  return <SetupForm meta={meta.meta} runs={runs} requestedTemplate={template} />;
};

type SetupFormProps = {
  meta: MetaView;
  runs: RunsState;
  requestedTemplate: string | undefined;
};

/**
 * Unified New spec setup: Memory pinned to the top, then what the run should do (goal cards, their templates,
 * the Prompt attached flush underneath, Use research and the intent pause under it), then Harness & defaults
 * ahead of every stage model picker, then the stage list.
 */
const SetupForm: FC<SetupFormProps> = ({ meta, runs, requestedTemplate }) => {
  const setup = useNewSpec(meta, requestedTemplate);
  const { launch } = setup;
  const hotkeys = useMemo(() => ({
    "Mod+Enter": () => {
      void launch();
    },
  }), [launch]);
  useHotkeys(hotkeys);

  return (
    <section aria-labelledby="setup-title" className="mx-auto max-w-7xl space-y-2.5 py-3 lg:[zoom:1.05]">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h1 id="setup-title" className="text-lg font-title tracking-title text-ink">
            New spec
          </h1>
          <p className="text-sm text-ink-2">
            Pick what this run should do and write the prompt, then choose the harness and adjust any stage below. Memory at the top carries your preferences into every run.
          </p>
          <p title={`${meta.cwd} → ${meta.out}`} className="truncate font-mono text-xs text-ink-3">
            {meta.cwd} → {meta.out}
          </p>
        </div>
        {meta.tasteCount > 0 ? <span className={tag()}>{meta.tasteCount} taste decisions logged</span> : null}
      </header>

      <MemorySection setup={setup} />
      <TemplatesSection setup={setup} runs={runs} />
      <HarnessSection setup={setup} />
      <StageList setup={setup} />

      <LaunchBar setup={setup} />
    </section>
  );
};

/** Every row of the stage list by id; `stageSections` decides which appear, in which group and in which order. */
const STAGE_ROWS: Readonly<Record<StageRowId, FC<StageProps>>> = {
  context: ContextStage,
  scout: ScoutStage,
  seeds: SeedsStage,
  loopback: LoopbackStage,
  research: ResearchStage,
  judges: JudgesStage,
  angles: AnglesStage,
  rounds: RoundsStage,
  write: WriteStage,
  review: ReviewStage,
  implement: ImplementStage,
  verify: VerifyStage,
  repeat: RepeatStage,
  quickSpec: QuickSpecRow,
  freshReview: FreshReviewRow,
};

/**
 * Every pipeline stage in run order under its phase heading. Under a goal that runs a pipeline of its own
 * (Research only) the steps that still run come first, roomier, and the rows it locks off follow in one dimmed group.
 */
export const StageList: FC<StageProps> = ({ setup }) => {
  return (
    <div className={panel({ layer: "surface", class: "overflow-hidden" })}>
      {stageSections(setup.draft).map(section => (
        <StageGroup
          key={section.id}
          title={section.title}
          aside={<SectionAside setup={setup} section={section} />}
          roomy={section.id === "steps"}
        >
          {section.rows.map(row => {
            const Row = STAGE_ROWS[row];
            return <Row key={row} setup={setup} />;
          })}
        </StageGroup>
      ))}
    </div>
  );
};

type SectionAsideProps = StageProps & {
  section: StageSection;
};

/** The right of a group's heading: the planning depth on Plan the spec, or the group's one-line note. */
const SectionAside: FC<SectionAsideProps> = ({ setup, section }) => {
  if (section.id === "plan") {
    return <PlanningDepth setup={setup} />;
  }
  return section.note ? <span className="text-xs text-ink-3">{section.note}</span> : null;
};
