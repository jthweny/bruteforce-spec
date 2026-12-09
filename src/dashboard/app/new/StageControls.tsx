import { useCallback, type ChangeEvent, type FC } from "react";
import type { StageControlKey, Thinking } from "../../../contracts.ts";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import { stageLabel } from "../lib/budgetPlanner.ts";
import { describeModel } from "../lib/modelFilter.ts";
import { fieldDomId, parallelPlaceholder, parallelSlotLabels } from "../lib/setup.ts";
import { input } from "../ui/styles.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { StrategyPickToggle } from "./StrategyPickToggle.tsx";
import { ThinkingToggle } from "./ThinkingToggle.tsx";

type StageControlsProps = {
  setup: NewSpec;
  control: StageControlKey;
  modelLabel?: string;
  thinkingLabel?: string;
  /** Built-in default thinking when this stage has one ("low" on Deep scout and Web research). */
  builtInThinking?: Thinking;
  /** True when this stage fans out across multiple parallel agents (enables "At once" + "Pick per agent"). */
  parallel?: boolean;
  /** Hide "At once" when the row already renders its own concurrency box (e.g. Implement's build-agents). */
  showAtOnce?: boolean;
  disabled?: boolean;
};

/**
 * Shared execution bar for a stage: optional parallel "At once" cap, Thinking toggle, searchable
 * ModelPicker, and, on parallel multi-agent stages, a "Pick per agent" checkbox that expands
 * role-labelled model pickers for each individual agent slot.
 */
export const StageControls: FC<StageControlsProps> = ({
  setup,
  control,
  modelLabel = "Model",
  thinkingLabel = "Thinking",
  builtInThinking,
  parallel = false,
  showAtOnce = parallel,
  disabled = false,
}) => {
  const {
    draft,
    catalog,
    modelsLoading,
    errors,
    meta,
    setStageThinking,
    setStageParallel,
    setStageSharedModel,
    setStagePerAgent,
    setStageAgentModel,
  } = setup;

  const models = catalog?.models ?? [];
  const harnessDefault = catalog?.defaultModel ?? meta.backends.find(item => item.name === draft.backend)?.defaultModel;
  const effectiveRunModel = draft.model.trim() || harnessDefault || "harness default";
  const runModelDisplay = describeModel(draft.model.trim() || harnessDefault, models, "harness default");
  const inheritedLabel = `Default (${runModelDisplay.primary})`;

  const defaultThinkingLabel = builtInThinking
    ? `${builtInThinking} (stage)`
    : draft.thinking
      ? `${draft.thinking} (run)`
      : "auto";
  const defaultThinkingHint = builtInThinking
    ? `Defaults to ${builtInThinking} thinking on this stage so scouts/research stay fast unless raised here.`
    : draft.thinking
      ? `Follows the run default (${draft.thinking}) set in Harness & defaults.`
      : "Follows the highest thinking level each model supports (max → xhigh → high).";

  const perAgent = Boolean(parallel && draft.stagePerAgent[control]);
  const sharedModel = draft.stageSharedModel[control] ?? "";
  const sharedDisplay = describeModel(sharedModel || draft.model.trim() || harnessDefault, models, "harness default");
  const slotLabels = parallel && perAgent ? parallelSlotLabels(control, draft) : [];
  const parallelFieldKey = `parallel-${control}`;
  const parallelError = errors[parallelFieldKey];

  const onThinking = useCallback((level: Thinking | undefined) => {
    setStageThinking(control, level);
  }, [control, setStageThinking]);

  const onParallel = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setStageParallel(control, event.currentTarget.value);
  }, [control, setStageParallel]);

  const onSharedModel = useCallback((model: string) => {
    setStageSharedModel(control, model);
  }, [control, setStageSharedModel]);

  const onPerAgent = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setStagePerAgent(control, event.currentTarget.checked);
  }, [control, setStagePerAgent]);

  return (
    <>
      {showAtOnce ? (
        <label
          htmlFor={fieldDomId(parallelFieldKey)}
          title={parallelError ?? "Maximum requests from this stage running at the same time (also bounded by Parallel cap in Harness and defaults)"}
          className="flex items-center gap-1.5 text-sm text-ink-2"
        >
          <span className="whitespace-nowrap">At once</span>
          <input
            id={fieldDomId(parallelFieldKey)}
            value={draft.stageParallel[control] ?? ""}
            disabled={disabled}
            onChange={onParallel}
            placeholder={parallelPlaceholder(control, draft)}
            inputMode="numeric"
            aria-invalid={parallelError !== undefined}
            className={input({ mono: true, invalid: parallelError !== undefined, class: "h-6 w-12 px-1.5" })}
          />
        </label>
      ) : null}

      <ThinkingToggle
        label={thinkingLabel}
        value={draft.stageThinking[control]}
        defaultLabel={defaultThinkingLabel}
        defaultHint={defaultThinkingHint}
        onChange={onThinking}
        disabled={disabled}
      />

      <ModelPicker
        label={perAgent ? `${modelLabel} fallback` : modelLabel}
        value={sharedModel}
        onChange={onSharedModel}
        models={models}
        loading={modelsLoading}
        inheritedLabel={inheritedLabel}
        disabled={disabled}
      />

      <StrategyPickToggle setup={setup} target={control} value={sharedModel} subject={stageLabel(control)} />

      {parallel ? (
        <label
          title={`Pick a separate model for each individual parallel agent in this stage instead of sharing ${effectiveRunModel}`}
          className="flex items-center gap-1.5 text-sm text-ink-2"
        >
          <input
            type="checkbox"
            checked={perAgent}
            disabled={disabled}
            onChange={onPerAgent}
            className="size-3.5 shrink-0 accent-accent"
          />
          <span className="whitespace-nowrap">Pick per agent</span>
        </label>
      ) : null}

      {perAgent && slotLabels.length ? (
        <div className="mt-0.5 grid w-full grid-cols-1 gap-1.5 rounded-control border border-line bg-sunken/50 p-2 sm:grid-cols-2">
          {slotLabels.map((slotLabel, index) => (
            <AgentSlotPicker
              key={`${control}-${index}`}
              setup={setup}
              control={control}
              slotIndex={index}
              slotLabel={slotLabel}
              inheritedLabel={`Stage (${sharedDisplay.primary})`}
              disabled={disabled}
            />
          ))}
        </div>
      ) : null}
    </>
  );
};

type AgentSlotPickerProps = {
  setup: NewSpec;
  control: StageControlKey;
  slotIndex: number;
  slotLabel: string;
  inheritedLabel: string;
  disabled: boolean;
};

const AgentSlotPicker: FC<AgentSlotPickerProps> = ({
  setup,
  control,
  slotIndex,
  slotLabel,
  inheritedLabel,
  disabled,
}) => {
  const { draft, catalog, modelsLoading, setStageAgentModel } = setup;
  const value = draft.stageAgentModels[control]?.[slotIndex] ?? "";
  const handleChange = useCallback((model: string) => {
    setStageAgentModel(control, slotIndex, model);
  }, [control, setStageAgentModel, slotIndex]);

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
      <ModelPicker
        label={slotLabel}
        value={value}
        onChange={handleChange}
        models={catalog?.models ?? []}
        loading={modelsLoading}
        inheritedLabel={inheritedLabel}
        disabled={disabled}
        className="justify-between"
      />
      <StrategyPickToggle setup={setup} target={control} slotIndex={slotIndex} value={value} subject={slotLabel} />
    </div>
  );
};
