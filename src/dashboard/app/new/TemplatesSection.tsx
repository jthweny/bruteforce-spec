import { useCallback, useLayoutEffect, useRef, useState, type ChangeEvent, type FC, type KeyboardEvent, type MouseEvent } from "react";
import type { RunsState } from "../hooks/useRuns.ts";
import { cn } from "../lib/cn.ts";
import { fieldDomId, isResearchOnly, templateState, type Draft, type IdeaSource } from "../lib/setup.ts";
import {
  findTemplate,
  GOALS,
  RUN_GOALS,
  taskTemplates,
  workflowStepIndex,
  workflowTemplatesFor,
  type GoalOption,
  type RunGoal,
  type SpecTemplate,
} from "../lib/templates.ts";
import { panel, segment, segmentGroup, tag } from "../ui/styles.ts";
import { CheckBoxTick } from "./CheckBoxTick.tsx";
import { IntentControls } from "./IntentControls.tsx";
import { PathInput } from "./PathInput.tsx";
import type { StageProps } from "./StageRow.tsx";
import { UseResearch } from "./UseResearch.tsx";
import { WebsiteReferenceField } from "./WebsiteReferenceField.tsx";

const SOURCES: readonly { value: IdeaSource; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "path", label: "File in repo" },
  { value: "upload", label: "Upload" },
];

const GOAL_TEMPLATES_ID = "setup-goal-templates";

/** The goals that open a 0..4 preset selector, as the hint under the cards names them. */
const GOALS_WITH_PRESETS = RUN_GOALS.filter(goal => workflowTemplatesFor(goal.id).length > 0).map(goal => goal.label).join(" and ");

type TemplatesSectionProps = StageProps & {
  /** Every run under the out folder; Use research offers the research reports of the finished ones. */
  runs: RunsState;
};

/**
 * Goal, compressed workflow presets, focused task templates, Prompt, research sources and intent in one panel:
 * 1. Top: "What should this run do?" with the goal cards. Just the spec locks every building stage off,
 *    Do everything automatically keeps Implement on, Research only stops at research-report.md, and pressing
 *    the picked card again unpicks it.
 * 2. Middle, only while a goal with presets is picked: that goal's independent 5-stop titration selector
 *    (0 = Off, 1..4 stepping from lightest/lowest-risk up to most automatic), showing one active preset at a time.
 * 3. Task templates strip: focused recipes (such as Match UI design) kept outside both 0..4 ladders so future
 *    misc templates scale cleanly without adding another goal card.
 * 4. Bottom: the attached Prompt editor the templates feed into, then Use research (reports of finished
 *    research runs to hand to this run as sources), and under it the intent pause.
 */
export const TemplatesSection: FC<TemplatesSectionProps> = ({ setup, runs }) => {
  const { draft, toggleGoal, toggleResearch } = setup;
  const activeTemplate = findTemplate(draft.templateId);
  /** Stepper rises in only when a goal card was clicked, never when a stored goal is restored on load. */
  const [clicked, setClicked] = useState(false);
  const onToggleGoal = useCallback((goal: RunGoal) => {
    setClicked(true);
    toggleGoal(goal);
  }, [toggleGoal]);

  return (
    <section aria-labelledby="setup-goal-heading" className={panel({ layer: "surface", class: "overflow-hidden" })}>
      <GoalChooser setup={setup} activeTemplate={activeTemplate} onToggle={onToggleGoal} />
      {draft.goal && workflowTemplatesFor(draft.goal).length > 0 ? (
        <GoalTemplates key={draft.goal} setup={setup} goal={draft.goal} activeTemplate={activeTemplate} rise={clicked} />
      ) : null}
      <TaskTemplatesRail setup={setup} activeTemplate={activeTemplate} />
      <AttachedPrompt setup={setup} activeTemplate={activeTemplate} />
      <UseResearch runs={runs} contextPaths={draft.contextPaths} onToggle={toggleResearch} />
      <IntentControls setup={setup} />
    </section>
  );
};

type GoalChooserProps = StageProps & {
  activeTemplate: SpecTemplate | undefined;
  onToggle: (goal: RunGoal) => void;
};

const GoalChooser: FC<GoalChooserProps> = ({ setup, activeTemplate, onToggle }) => {
  const { draft, goalNotice } = setup;
  const hint = draft.goal
    ? "Press the picked card again to unpick it and set every stage yourself."
    : `None picked: every stage below is yours to switch. Picking a goal locks the stages that contradict it; ${GOALS_WITH_PRESETS} also open a 0–4 preset selector.`;
  return (
    <div className="space-y-2 border-b border-line-strong/60 bg-sunken p-3">
      <h2 id="setup-goal-heading" className="text-md font-semibold tracking-heading text-ink">
        What should this run do?
      </h2>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
        {RUN_GOALS.map(goal => (
          <GoalCard
            key={goal.id}
            goal={goal}
            picked={draft.goal === goal.id}
            activeStep={workflowStepIndex(goal.id, draft.templateId)}
            hasActiveTask={activeTemplate?.kind === "task" && activeTemplate.goal === goal.id}
            onToggle={onToggle}
          />
        ))}
      </div>
      <p role="status" className={cn("text-xs", goalNotice ? "rounded-control bg-surface px-2 py-1 text-ink" : "text-ink-3")}>
        {goalNotice ?? hint}
      </p>
    </div>
  );
};

type GoalCardProps = {
  goal: GoalOption;
  picked: boolean;
  activeStep: number;
  hasActiveTask: boolean;
  onToggle: (goal: RunGoal) => void;
};

type GoalCardStatus = {
  stepCount: number;
  picked: boolean;
  activeStep: number;
  hasActiveTask: boolean;
};

/** The words at the card's right edge: its preset count while unpicked, then the active step, a task template, or Off. */
const goalCardStatus = ({ stepCount, picked, activeStep, hasActiveTask }: GoalCardStatus): string => {
  if (stepCount === 0) {
    return "No presets";
  }
  if (!picked) {
    return `${stepCount} presets`;
  }
  if (activeStep > 0) {
    return `Step ${activeStep}/${stepCount}`;
  }
  return hasActiveTask ? "Task" : "Off";
};

/** One goal as a radio-style card; a goal with presets opens its own 0..4 selector. Pressing it while picked unpicks it. */
const GoalCard: FC<GoalCardProps> = ({ goal, picked, activeStep, hasActiveTask, onToggle }) => {
  const stepCount = workflowTemplatesFor(goal.id).length;
  const hasPresets = stepCount > 0;
  const toggle = useCallback(() => {
    onToggle(goal.id);
  }, [goal.id, onToggle]);

  const highlightStatus = hasPresets && picked && (activeStep > 0 || hasActiveTask);

  return (
    <button
      type="button"
      aria-pressed={picked}
      aria-expanded={hasPresets ? picked : undefined}
      aria-controls={hasPresets && picked ? GOAL_TEMPLATES_ID : undefined}
      onClick={toggle}
      className={cn(
        "group flex items-start gap-2.5 rounded-control border p-2.5 text-left transition-[background-color,border-color,scale] duration-(--dur-press) active:scale-99",
        picked ? "border-accent bg-accent-soft" : "border-line-strong bg-surface hover:border-accent-line",
      )}
    >
      <GoalDot picked={picked} />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold text-ink">{goal.label}</span>
          <span className={cn("inline-flex shrink-0 items-center gap-1 text-xs tabular-nums", highlightStatus ? "font-mono font-medium text-accent" : "text-ink-3")}>
            {goalCardStatus({ stepCount, picked, activeStep, hasActiveTask })}
            {hasPresets ? (
              <svg
                aria-hidden="true"
                viewBox="0 0 10 10"
                className={cn("size-3 shrink-0 transition-transform duration-(--dur-small)", picked && "rotate-180")}
              >
                <path d="M2 3.5 5 6.5 8 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
              </svg>
            ) : null}
          </span>
        </span>
        <span className="block text-xs text-ink-2">{goal.description}</span>
      </span>
    </button>
  );
};

type GoalDotProps = {
  picked: boolean;
};

const GoalDot: FC<GoalDotProps> = ({ picked }) => {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border bg-surface transition-[border-color] duration-(--dur-press)",
        picked ? "border-accent" : "border-line-strong group-hover:border-accent",
      )}
    >
      <span
        className={cn(
          "size-2 rounded-full bg-accent transition-[opacity,scale] duration-(--dur-small)",
          picked ? "scale-100 opacity-100" : "scale-25 opacity-0",
        )}
      />
    </span>
  );
};

type GoalTemplatesProps = StageProps & {
  goal: RunGoal;
  activeTemplate: SpecTemplate | undefined;
  /** Rises in when opened by a click; a goal restored on page load shows at once. */
  rise: boolean;
};

/** Compressed one-of-many workflow selector for one goal: 0 (Off) plus steps 1..4 titrating up in automation. */
const GoalTemplates: FC<GoalTemplatesProps> = ({ setup, goal, activeTemplate, rise }) => {
  const { draft, selectTemplate } = setup;
  const option = GOALS[goal];
  const steps = workflowTemplatesFor(goal);
  const step = workflowStepIndex(goal, draft.templateId);
  const activeWorkflow = step > 0 ? steps[step - 1] : undefined;

  const pickStop = useCallback((index: number) => {
    if (index <= 0) {
      if (step > 0) {
        selectTemplate(undefined);
      }
      return;
    }
    const chosen = steps[index - 1];
    if (chosen && (index !== step || templateState(draft, chosen.id) !== "active")) {
      selectTemplate(chosen.id);
    }
  }, [draft, selectTemplate, step, steps]);

  const clearActive = useCallback(() => {
    selectTemplate(undefined);
  }, [selectTemplate]);

  return (
    <div
      id={GOAL_TEMPLATES_ID}
      role="group"
      aria-label={`${option.label} presets`}
      className={cn("space-y-2 border-b border-line bg-sunken/20 px-3 py-2.5", rise && "animate-rise")}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-ink">
            {option.label} presets {option.scaleHint ? <span className="font-normal text-ink-3">({option.scaleHint})</span> : null}
          </p>
          <p className="text-xs text-ink-3">
            0 stays off for manual settings; steps 1 to {steps.length} ramp up automation and scope.
          </p>
        </div>

        <TitrationStepper
          goalLabel={option.label}
          steps={steps}
          activeStep={step}
          onSelect={pickStop}
        />
      </div>

      {activeWorkflow ? (
        <ActiveTemplateCard
          template={activeWorkflow}
          state={templateState(draft, activeWorkflow.id)}
          stepBadge={`Step ${step}/${steps.length}`}
          onClear={clearActive}
        />
      ) : (
        <p className="text-xs text-ink-2">
          {activeTemplate?.kind === "task"
            ? `Off on this ladder while task template “${activeTemplate.label}” is active below. Pick step 1 to ${steps.length} to switch back to a general preset.`
            : `Off: using ${option.label} with your own stage settings below. Pick dot 1 to ${steps.length} or press the next arrow to choose a preset.`}
        </p>
      )}
    </div>
  );
};

type TitrationStepperProps = {
  goalLabel: string;
  steps: readonly SpecTemplate[];
  activeStep: number;
  onSelect: (step: number) => void;
};

/** 5-stop dot selector (0 = Off, 1..4 = ordered presets) with prev/next buttons and arrow-key stepping. */
const TitrationStepper: FC<TitrationStepperProps> = ({ goalLabel, steps, activeStep, onSelect }) => {
  const maxStep = steps.length;
  const dotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const progress = maxStep > 0 ? activeStep / maxStep : 0;

  const focusAndSelect = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(maxStep, next));
    onSelect(clamped);
    dotRefs.current[clamped]?.focus();
  }, [maxStep, onSelect]);

  const stepPrev = useCallback(() => {
    onSelect(Math.max(0, activeStep - 1));
  }, [activeStep, onSelect]);

  const stepNext = useCallback(() => {
    onSelect(Math.min(maxStep, activeStep + 1));
  }, [activeStep, maxStep, onSelect]);

  const onTrackKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      focusAndSelect(activeStep + 1);
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      focusAndSelect(activeStep - 1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusAndSelect(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusAndSelect(maxStep);
    }
  }, [activeStep, focusAndSelect, maxStep]);

  const stops = [undefined, ...steps];

  return (
    <div className="inline-flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={stepPrev}
        disabled={activeStep <= 0}
        aria-label={`Previous ${goalLabel} preset`}
        title="Previous step"
        className="inline-flex size-7 items-center justify-center rounded-control border border-line-strong bg-surface text-ink-2 transition-[background-color,border-color,color,transform] duration-(--dur-press) hover:border-accent-line hover:text-ink active:not-disabled:scale-97 disabled:opacity-40"
      >
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3">
          <path d="M7.5 2.5 4 6l3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </svg>
      </button>

      <div
        role="radiogroup"
        aria-label={`${goalLabel} preset level`}
        onKeyDown={onTrackKeyDown}
        className="relative flex items-start"
      >
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-5 top-2.5 h-px bg-line-strong">
          <div
            className="h-full w-full origin-left bg-accent transition-transform duration-(--dur-small) ease-(--ease-out)"
            style={{ transform: `scaleX(${progress})` }}
          />
        </div>

        {stops.map((template, index) => (
          <TitrationDot
            key={template?.id ?? "off"}
            index={index}
            total={maxStep}
            template={template}
            selected={activeStep === index}
            passed={index > 0 && index < activeStep}
            onSelect={onSelect}
            buttonRef={element => {
              dotRefs.current[index] = element;
            }}
          />
        ))}
      </div>

      <button
        type="button"
        onClick={stepNext}
        disabled={activeStep >= maxStep}
        aria-label={`Next ${goalLabel} preset`}
        title="Next step"
        className="inline-flex size-7 items-center justify-center rounded-control border border-line-strong bg-surface text-ink-2 transition-[background-color,border-color,color,transform] duration-(--dur-press) hover:border-accent-line hover:text-ink active:not-disabled:scale-97 disabled:opacity-40"
      >
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3">
          <path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </svg>
      </button>
    </div>
  );
};

type TitrationDotProps = {
  index: number;
  total: number;
  template: SpecTemplate | undefined;
  selected: boolean;
  passed: boolean;
  onSelect: (index: number) => void;
  buttonRef: (element: HTMLButtonElement | null) => void;
};

const TitrationDot: FC<TitrationDotProps> = ({ index, total, template, selected, passed, onSelect, buttonRef }) => {
  const isOff = index === 0;
  const handleClick = useCallback(() => {
    onSelect(index);
  }, [index, onSelect]);

  const title = isOff
    ? "0 · Off (manual stage settings)"
    : `${index}/${total} · ${template?.label ?? ""}${template?.stepNote ? ` (${template.stepNote})` : ""}`;

  return (
    <button
      ref={buttonRef}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={title}
      title={title}
      tabIndex={selected ? 0 : -1}
      onClick={handleClick}
      className="group/stop relative z-10 flex min-h-10 w-10 flex-col items-center gap-1 rounded-control text-center transition-transform duration-(--dur-press) active:scale-97"
    >
      <span className="flex h-5 items-center justify-center">
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-3.5 items-center justify-center rounded-full border transition-[background-color,border-color] duration-(--dur-press)",
            selected
              ? isOff
                ? "border-ink-2 bg-surface"
                : "border-accent bg-surface"
              : passed
                ? "border-accent-line bg-accent-soft group-hover/stop:border-accent"
                : "border-line-strong bg-surface group-hover/stop:border-accent",
          )}
        >
          <span
            className={cn(
              "size-1.5 rounded-full transition-[opacity,scale] duration-(--dur-small)",
              isOff ? "bg-ink-2" : "bg-accent",
              selected ? "scale-100 opacity-100" : "scale-25 opacity-0",
            )}
          />
        </span>
      </span>
      <span
        className={cn(
          "font-mono text-xs leading-none tabular-nums transition-colors duration-(--dur-press)",
          selected
            ? isOff
              ? "font-medium text-ink"
              : "font-semibold text-accent"
            : "text-ink-3 group-hover/stop:text-ink-2",
        )}
      >
        {isOff ? "Off" : String(index)}
      </span>
    </button>
  );
};

type ActiveTemplateCardProps = {
  template: SpecTemplate;
  state: "active" | "customized" | "idle";
  stepBadge?: string;
  onClear: () => void;
};

/** Compact summary for the single active preset (either a 1..4 workflow step or a ticked task template). */
const ActiveTemplateCard: FC<ActiveTemplateCardProps> = ({ template, state, stepBadge, onClear }) => {
  return (
    <div
      className={cn(
        "space-y-1 rounded-control border p-2.5 transition-[background-color,border-color] duration-(--dur-press)",
        state === "active" ? "border-accent-line bg-accent-soft" : "border-accent-line/70 bg-surface",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {stepBadge ? <span className="font-mono text-xs font-medium text-accent">{stepBadge}</span> : null}
          <span className="font-mono text-xs text-accent">[{template.flow}]</span>
          {template.stepNote ? <span className="text-xs text-ink-3">{template.stepNote}</span> : null}
        </div>
        <div className="flex items-center gap-1.5">
          {state === "customized" ? <span className={tag()}>Customized</span> : null}
          <button
            type="button"
            onClick={onClear}
            className="rounded-chip border border-line-strong bg-surface px-1.5 py-0.5 text-xs font-medium text-ink-2 transition-[background-color,border-color,color,transform] duration-(--dur-press) hover:border-accent-line hover:text-ink active:scale-97"
          >
            Turn off
          </button>
        </div>
      </div>
      <p className="text-sm font-medium text-ink">{template.label}</p>
      <p className="text-xs text-ink-2">{template.description}</p>
      <div className="flex flex-wrap gap-1 pt-0.5">
        {template.badges.map(badge => (
          <span key={badge} className={tag()}>{badge}</span>
        ))}
      </div>
    </div>
  );
};

type TaskTemplatesRailProps = StageProps & {
  activeTemplate: SpecTemplate | undefined;
};

const TaskTemplatesRail: FC<TaskTemplatesRailProps> = ({ setup, activeTemplate }) => {
  const { draft, toggleTemplate, selectTemplate } = setup;
  const tasks = taskTemplates();
  const clearActive = useCallback(() => {
    selectTemplate(undefined);
  }, [selectTemplate]);

  if (tasks.length === 0) {
    return null;
  }

  const activeTask = activeTemplate?.kind === "task" ? activeTemplate : undefined;

  return (
    <div className="space-y-2 border-b border-line bg-sunken/10 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span className="shrink-0 text-xs font-medium text-ink-2">Task templates</span>
        <div role="group" aria-label="Task templates" className="flex flex-wrap items-center gap-1.5">
          {tasks.map(template => (
            <TaskTemplatePill
              key={template.id}
              template={template}
              state={templateState(draft, template.id)}
              onToggle={toggleTemplate}
            />
          ))}
        </div>
        {!activeTask ? (
          <span className="text-xs text-ink-3">
            Focused jobs outside the 1–4 presets; picking one selects its goal and fills the prompt below.
          </span>
        ) : null}
      </div>

      {activeTask ? (
        <ActiveTemplateCard
          template={activeTask}
          state={templateState(draft, activeTask.id)}
          onClear={clearActive}
        />
      ) : null}
    </div>
  );
};

type TaskTemplatePillProps = {
  template: SpecTemplate;
  state: "active" | "customized" | "idle";
  onToggle: (id: string) => void;
};

const TaskTemplatePill: FC<TaskTemplatePillProps> = ({ template, state, onToggle }) => {
  const checked = state !== "idle";
  const handleClick = useCallback(() => {
    onToggle(template.id);
  }, [onToggle, template.id]);
  const goalCue = template.goal === "build" ? "builds code" : "spec only";

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={handleClick}
      title={checked ? "Click to untick and switch this template off" : `${template.description} (${GOALS[template.goal].label})`}
      className={cn(
        "group inline-flex items-center gap-1.5 rounded-control border px-2 py-1 text-left text-xs transition-[background-color,border-color,transform] duration-(--dur-press) active:scale-97",
        state === "active"
          ? "border-accent-line bg-accent-soft text-ink"
          : state === "customized"
            ? "border-accent-line/70 bg-surface text-ink"
            : "border-line-strong bg-surface text-ink hover:border-accent-line",
      )}
    >
      <CheckBoxTick checked={checked} />
      <span className="font-medium">{template.label}</span>
      <span className="text-ink-3">{goalCue}</span>
    </button>
  );
};

type AttachedPromptProps = StageProps & {
  activeTemplate: SpecTemplate | undefined;
};

/** Attached directly below the template controls with no gap, so template prompts and manual edits live in one unit. */
const AttachedPrompt: FC<AttachedPromptProps> = ({ setup, activeTemplate }) => {
  const { draft, set } = setup;
  const needsWebsite = activeTemplate?.changes.requiresWebsiteReference === true;
  const selectSource = useCallback((source: IdeaSource) => {
    set("ideaSource", source);
  }, [set]);
  const onUnmutate = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    set("unmutate", event.currentTarget.checked);
  }, [set]);

  return (
    <div className="space-y-2 p-3">
      {needsWebsite ? (
        <WebsiteReferenceField
          flags={draft.flags}
          errors={setup.errors}
          cwd={setup.meta.cwd}
          cloneParent={setup.request.clone ? setup.meta.out : undefined}
          siteMapping={setup.meta.siteMapping}
          setFlag={setup.setFlag}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={fieldDomId("idea")} className="text-sm font-medium text-ink">
            {needsWebsite && draft.ideaSource === "text" ? "Notes (optional)" : "Prompt"}
          </label>
          <div role="group" aria-label="Where the prompt comes from" className={segmentGroup()}>
            {SOURCES.map(source => (
              <SourceButton
                key={source.value}
                source={source.value}
                label={source.label}
                pressed={draft.ideaSource === source.value}
                onSelect={selectSource}
              />
            ))}
          </div>
          <span className="text-xs text-ink-3">{promptHint(draft, activeTemplate)}</span>
        </div>

        <label
          title="Before planning starts, an uncensored pass strips hedging and artificial caution from idea.md while preserving idea.original.md (--no-hedge)"
          className="flex items-center gap-1.5 text-sm text-ink-2"
        >
          <input type="checkbox" checked={draft.unmutate} onChange={onUnmutate} className="size-3.5 shrink-0 accent-accent" />
          Un-mutate first (strips hedging; keeps idea.original.md)
        </label>
      </div>

      <PromptInput setup={setup} activeTemplate={activeTemplate} />
    </div>
  );
};

/** The line beside the Prompt label saying what to write, given the template and goal in play. */
const promptHint = (draft: Draft, activeTemplate: SpecTemplate | undefined): string => {
  if (draft.templatePrompt) {
    return "Hover or press the blue template highlight to adjust it, or add more instructions in the space below";
  }
  if (activeTemplate) {
    return `Using [${activeTemplate.flow}] stage settings — write your brief below`;
  }
  if (isResearchOnly(draft)) {
    return "Research only: write the question or topic to research below";
  }
  return "No template picked: write your own brief below, or pick a goal preset or task template above";
};

type SourceButtonProps = {
  source: IdeaSource;
  label: string;
  pressed: boolean;
  onSelect: (source: IdeaSource) => void;
};

const SourceButton: FC<SourceButtonProps> = ({ source, label, pressed, onSelect }) => {
  const select = useCallback(() => {
    onSelect(source);
  }, [onSelect, source]);
  return (
    <button type="button" aria-pressed={pressed} onClick={select} className={segment()}>
      {label}
    </button>
  );
};

const PromptInput: FC<AttachedPromptProps> = ({ setup, activeTemplate }) => {
  const { draft, meta, uploadText, set, setUpload } = setup;
  const onPath = useCallback((value: string) => {
    set("ideaPath", value);
  }, [set]);
  const onUpload = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    if (!file) {
      setUpload(undefined);
      return;
    }
    void file.text().then(text => {
      setUpload({ name: file.name, text });
    });
  }, [setUpload]);

  switch (draft.ideaSource) {
    case "text":
      return <TextPromptBox setup={setup} activeTemplate={activeTemplate} />;
    case "path":
      return (
        <PathInput
          id={fieldDomId("idea")}
          labelText={`Prompt file, relative to ${meta.cwd}`}
          placeholder={`prompt file, relative to ${meta.cwd}`}
          value={draft.ideaPath}
          onChange={onPath}
          className="max-w-120"
        />
      );
    case "upload":
      return (
        <div className="flex flex-wrap items-center gap-2">
          <input
            id={fieldDomId("idea")}
            type="file"
            aria-label="Prompt file from this computer"
            accept=".md,.markdown,.txt,text/plain,text/markdown"
            onChange={onUpload}
            className="block text-sm text-ink file:mr-2 file:h-6 file:rounded-control file:border file:border-line-strong file:bg-surface file:px-2 file:text-sm file:font-medium file:text-ink hover:file:bg-sunken"
          />
          {draft.uploadName ? (
            <span className="text-sm text-ink-2">
              {uploadText === undefined ? `${draft.uploadName}: pick it again` : `${draft.uploadName}, ${uploadText.length} characters`}
            </span>
          ) : null}
        </div>
      );
  }
};

/**
 * Unified prompt box with two zones when a template injects prompt text:
 * 1. Top: the injected template prompt inside a subtle blue highlight (`bg-accent-soft`) that unlocks
 *    for inline editing when hovered or pressed.
 * 2. Bottom: an open writing gap (`min-h-28` below a template, `min-h-36` standalone) so it is obvious
 *    you can keep writing below the template.
 */
const TextPromptBox: FC<AttachedPromptProps> = ({ setup, activeTemplate }) => {
  const { draft, set } = setup;
  const [templateHovered, setTemplateHovered] = useState(false);
  const [templateFocused, setTemplateFocused] = useState(false);
  const templateAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const freeformAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const showTemplateBlock = draft.templatePrompt !== "" || templateFocused;
  const editableOnHoverOrFocus = templateHovered || templateFocused;
  const presetPrompt = activeTemplate?.changes.prompt;
  const templateModified = presetPrompt !== undefined && draft.templatePrompt !== presetPrompt;

  const syncTemplateHeight = useCallback(() => {
    const el = templateAreaRef.current;
    if (!el) {
      return;
    }
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useLayoutEffect(() => {
    syncTemplateHeight();
  }, [draft.templatePrompt, showTemplateBlock, syncTemplateHeight]);

  const onTemplateChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    set("templatePrompt", event.currentTarget.value);
  }, [set]);

  const onTemplateEnter = useCallback(() => {
    setTemplateHovered(true);
  }, []);

  const onTemplateLeave = useCallback(() => {
    setTemplateHovered(false);
  }, []);

  const onTemplateFocus = useCallback(() => {
    setTemplateFocused(true);
  }, []);

  const onTemplateBlur = useCallback(() => {
    setTemplateFocused(false);
    if (draft.templatePrompt.trim() === "") {
      set("templatePrompt", "");
    }
  }, [draft.templatePrompt, set]);

  const resetTemplatePrompt = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (presetPrompt !== undefined) {
      set("templatePrompt", presetPrompt);
    }
  }, [presetPrompt, set]);

  const onFreeformChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    set("ideaText", event.currentTarget.value);
  }, [set]);

  const handleOuterClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      freeformAreaRef.current?.focus();
    }
  }, []);

  return (
    <div
      onClick={handleOuterClick}
      className={cn(
        "cursor-text rounded-control border border-line-strong bg-surface p-2 transition-colors duration-(--dur-press)",
        !templateFocused && "focus-within:border-accent focus-within:outline-2 focus-within:outline-accent/25",
      )}
    >
      {showTemplateBlock ? (
        <div
          data-testid="injected-template-prompt"
          onMouseEnter={onTemplateEnter}
          onMouseLeave={onTemplateLeave}
          className={cn(
            "rounded-control border px-2.5 py-2 transition-[background-color,border-color,outline-color] duration-(--dur-press)",
            templateFocused
              ? "border-accent bg-accent-soft outline-2 outline-accent/25"
              : templateHovered
                ? "border-accent-line bg-accent-soft"
                : "border-accent-line/65 bg-accent-soft/65",
          )}
        >
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-xs text-accent">
              Template prompt{activeTemplate ? ` · [${activeTemplate.flow}]` : ""}
            </span>
            <div className="flex items-center gap-2">
              <span className={cn("text-xs transition-colors duration-(--dur-press)", editableOnHoverOrFocus ? "font-medium text-accent" : "text-ink-3")}>
                {templateFocused
                  ? "Editing for this run only (template stays unchanged)"
                  : templateHovered
                    ? "Click to adjust for this run only"
                    : templateModified
                      ? "Adjusted for this run only"
                      : "Hover or press to adjust for this run"}
              </span>
              {templateModified ? (
                <button
                  type="button"
                  onMouseDown={resetTemplatePrompt}
                  onClick={resetTemplatePrompt}
                  className="rounded-chip border border-accent-line bg-surface px-1.5 py-0.5 text-xs font-medium text-accent transition-colors duration-(--dur-press) hover:bg-sunken"
                >
                  Reset
                </button>
              ) : null}
            </div>
          </div>
          <textarea
            ref={templateAreaRef}
            aria-label="Injected template prompt"
            readOnly={!editableOnHoverOrFocus}
            rows={3}
            value={draft.templatePrompt}
            onChange={onTemplateChange}
            onFocus={onTemplateFocus}
            onBlur={onTemplateBlur}
            className="block w-full resize-none overflow-hidden bg-transparent text-sm leading-relaxed text-ink focus:outline-none"
          />
        </div>
      ) : null}

      <textarea
        ref={freeformAreaRef}
        id={fieldDomId("idea")}
        value={draft.ideaText}
        onChange={onFreeformChange}
        placeholder={freeformPlaceholder(draft, activeTemplate, showTemplateBlock)}
        className={cn(
          "block w-full resize-y bg-transparent px-1.5 py-1.5 text-sm leading-relaxed text-ink placeholder:text-ink-3 focus:outline-none",
          showTemplateBlock ? "mt-2 min-h-28 border-t border-line/70 pt-2.5" : "min-h-36",
        )}
      />
    </div>
  );
};

/** What the open writing space asks for: notes under a template prompt, a research question, or a rough brief. */
const freeformPlaceholder = (draft: Draft, activeTemplate: SpecTemplate | undefined, belowTemplate: boolean): string => {
  if (belowTemplate) {
    return activeTemplate?.changes.requiresUserPrompt
      ? "Describe what you want to design or build here below the template prompt…"
      : "Optional: write extra instructions, files to focus on, or constraints here below the template prompt…";
  }
  return isResearchOnly(draft)
    ? "What do you want researched? Write the question or topic here; research-report.md answers it with sources."
    : "What should be designed or improved? Write a rough brief here, or tick a template above to prefill it.";
};
