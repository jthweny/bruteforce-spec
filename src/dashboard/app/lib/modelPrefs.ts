import type { AutoSelectProfile, StageControlKey, StrategyPickTarget } from "../../../contracts.ts";
import type { ModelExclusions, RememberedStrategyPicks } from "../../../backends/model-prefs.ts";

/** Short strategy names for chips beside pickers; the long button labels live in AutoBudgetDropdown. */
export const PROFILE_SHORT_LABELS: Readonly<Record<AutoSelectProfile, string>> = {
  cheap: "Cheap",
  smart: "Smart tiering",
  "max-quality": "Best models",
};

/** What the last applied auto-select strategy put in each picker, so later manual changes can supersede it. */
export type AppliedStrategy = {
  profile: AutoSelectProfile;
  stages: Partial<Record<StrategyPickTarget, string>>;
  slots: Partial<Record<StageControlKey, readonly string[]>>;
};

type ModelRef = { id: string; provider?: string | undefined };

export const providerOf = (model: ModelRef): string => {
  return model.provider ?? (model.id.includes("/") ? model.id.slice(0, model.id.indexOf("/")) : "");
};

/** Turned-off providers and model ids are hidden from every model picker and skipped by auto-selection. */
export const isModelExcluded = (model: ModelRef, exclusions: ModelExclusions | undefined): boolean => {
  if (!exclusions) {
    return false;
  }
  return exclusions.models.includes(model.id) || exclusions.providers.includes(providerOf(model));
};

/** The value the applied strategy put in this picker, or undefined when the strategy did not fill it. */
export const appliedPickValue = (
  applied: AppliedStrategy | undefined,
  target: StrategyPickTarget,
  slotIndex?: number,
): string | undefined => {
  if (!applied || !Object.hasOwn(applied.stages, target)) {
    return undefined;
  }
  if (slotIndex === undefined) {
    return applied.stages[target] ?? "";
  }
  return applied.slots[target as StageControlKey]?.[slotIndex] ?? "";
};

export type SupersedeState = {
  profile: AutoSelectProfile;
  /** True while this pick is saved as the strategy's future choice for this picker. */
  saved: boolean;
};

/** Shown beside a picker whose model differs from what the applied strategy chose for it. */
export const supersedeState = (
  applied: AppliedStrategy | undefined,
  picks: Partial<Record<AutoSelectProfile, RememberedStrategyPicks>> | undefined,
  target: StrategyPickTarget,
  slotIndex: number | undefined,
  value: string,
): SupersedeState | undefined => {
  const appliedValue = appliedPickValue(applied, target, slotIndex);
  if (!applied || appliedValue === undefined || !value || value === appliedValue) {
    return undefined;
  }
  const remembered = picks?.[applied.profile];
  const savedValue = slotIndex === undefined
    ? remembered?.stages[target]
    : remembered?.slots[target as StageControlKey]?.[slotIndex];
  return { profile: applied.profile, saved: savedValue === value };
};
