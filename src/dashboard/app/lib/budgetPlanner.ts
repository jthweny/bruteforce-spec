import type { AutoSelectProfile, StageControlKey } from "../../../contracts.ts";
import type { ModelExclusions, RememberedStrategyPicks } from "../../../backends/model-prefs.ts";
import type { PricedModelInfo } from "../../../backends/pricing.ts";
import { isModelExcluded } from "./modelPrefs.ts";
import { controlActive, goalStep, isResearchOnly, parallelSlotCount, quickSpecOn, researchLayerCount, type Draft } from "./setup.ts";
import type { GoalStepId } from "./templates.ts";
export type StageTier = "frontier" | "balanced" | "economy";

export type StageAllocationItem = {
  stage: StageControlKey;
  stageLabel: string;
  tier: StageTier;
  modelId: string;
  modelLabel: string;
  estimatedCalls: number;
  estimatedUsd: number;
  /** Kept because the user picked this stage's model by hand. */
  preservedManual: boolean;
  /** Came from a pick the user saved for this strategy. */
  remembered: boolean;
  /** Remembered per-agent slot models; "" keeps a slot on `modelId`. */
  slotModelIds?: readonly string[];
};

export type AutoBudgetPlan = {
  profile: AutoSelectProfile;
  defaultModelId: string;
  defaultRemembered: boolean;
  allocations: StageAllocationItem[];
  totalEstimatedUsd: number;
  withinBudget: boolean;
  preservedManualCount: number;
  rememberedCount: number;
  /** Highest-ranked eligible listing, shown so the ranking is visible. */
  topModel: PricedModelInfo;
};

/** Balanced stages take the cheapest model within this many rank points of the best; economy stages within the larger gap. */
const BALANCED_GAP = 12;
const ECONOMY_GAP = 30;

const STAGE_META: Readonly<Record<StageControlKey, { label: string; tier: StageTier; avgInputTokens: number; avgOutputTokens: number }>> = {
  scan: { label: "Context scan", tier: "economy", avgInputTokens: 12_000, avgOutputTokens: 1_500 },
  scout: { label: "Deep scout", tier: "economy", avgInputTokens: 22_000, avgOutputTokens: 3_000 },
  memory: { label: "Memory prompt scan", tier: "economy", avgInputTokens: 8_000, avgOutputTokens: 1_200 },
  intent: { label: "Intent clarify", tier: "balanced", avgInputTokens: 14_000, avgOutputTokens: 2_200 },
  seeds: { label: "Blind seeds", tier: "balanced", avgInputTokens: 18_000, avgOutputTokens: 6_500 },
  judges: { label: "Blind judges", tier: "frontier", avgInputTokens: 36_000, avgOutputTokens: 4_000 },
  loopback: { label: "Loopback contrarian", tier: "balanced", avgInputTokens: 24_000, avgOutputTokens: 6_000 },
  research: { label: "Web research", tier: "economy", avgInputTokens: 20_000, avgOutputTokens: 3_500 },
  angles: { label: "Angle critics", tier: "frontier", avgInputTokens: 30_000, avgOutputTokens: 5_000 },
  rounds: { label: "Challenge rounds", tier: "balanced", avgInputTokens: 32_000, avgOutputTokens: 4_500 },
  merge: { label: "Champion merge", tier: "frontier", avgInputTokens: 38_000, avgOutputTokens: 7_500 },
  write: { label: "Write & compress spec", tier: "frontier", avgInputTokens: 45_000, avgOutputTokens: 9_000 },
  review: { label: "Fresh review", tier: "frontier", avgInputTokens: 28_000, avgOutputTokens: 3_500 },
  propose: { label: "15-item spec review", tier: "balanced", avgInputTokens: 26_000, avgOutputTokens: 4_000 },
  build: { label: "Worktree build", tier: "frontier", avgInputTokens: 48_000, avgOutputTokens: 12_000 },
};

const ALL_STAGES: readonly StageControlKey[] = [
  "scan", "scout", "memory", "intent", "seeds", "judges", "loopback", "research", "angles", "rounds", "merge", "write", "review", "propose", "build",
];

/** Maps StageControlKey onto its stage-list row id when custom step titles apply (avoiding review = Fresh review vs Item review). */
const STEP_ROW_FOR_CONTROL: Readonly<Partial<Record<StageControlKey, GoalStepId>>> = {
  seeds: "seeds",
  judges: "judges",
  research: "research",
  write: "write",
  propose: "review",
  build: "implement",
};

function callCostUsd(model: PricedModelInfo, inputTokens: number, outputTokens: number): number {
  const inp = model.inputPerMillion ?? 0;
  const outp = model.outputPerMillion ?? 0;
  return (inputTokens / 1_000_000) * inp + (outputTokens / 1_000_000) * outp;
}

function blendedPerMillion(model: PricedModelInfo): number {
  // Typical spec call has ~4x input tokens to 1x output tokens, but output costs more.
  return (model.inputPerMillion ?? 0) * 0.7 + (model.outputPerMillion ?? 0) * 0.3;
}

function estimateStageCalls(stage: StageControlKey, draft: Draft): number {
  if (!controlActive(stage, draft)) return 0;
  const rounds = Math.max(0, Number.parseInt(draft.flags["max-rounds"] || "4", 10) || 4);
  const effectiveRounds = Math.min(rounds, 4);
  switch (stage) {
    case "scout":
      return parallelSlotCount("scout", draft) + 1;
    case "memory":
      return 2;
    case "seeds":
      return parallelSlotCount("seeds", draft);
    case "judges":
      // The spec pipeline's judges also vote on challengers; a research run's only rate the findings once.
      return parallelSlotCount("judges", draft) * (isResearchOnly(draft) ? 1 : 2);
    case "loopback":
      return parallelSlotCount("loopback", draft);
    case "research":
      return parallelSlotCount("research", draft) * researchLayerCount(draft);
    case "angles":
      return parallelSlotCount("angles", draft);
    case "rounds":
      return parallelSlotCount("rounds", draft) * effectiveRounds;
    case "merge":
      return Math.max(1, effectiveRounds);
    case "write":
      return quickSpecOn(draft) || isResearchOnly(draft) ? 1 : 2;
    case "build":
      return parallelSlotCount("build", draft) + 1;
    default:
      return 1;
  }
}

export const stageLabel = (stage: StageControlKey): string => {
  return STAGE_META[stage].label;
};

const cheapestFirst = (a: PricedModelInfo, b: PricedModelInfo): number => {
  return blendedPerMillion(a) - blendedPerMillion(b) || b.capabilityScore - a.capabilityScore || a.id.localeCompare(b.id);
};

/** Of equally ranked listings, the one sold at its model's usual price, so "best models" avoids deep-discount relays. */
const standardPriceListing = (candidates: readonly PricedModelInfo[], pool: readonly PricedModelInfo[]): PricedModelInfo => {
  const typicalPrice = (model: PricedModelInfo): number => {
    const prices = pool.filter(item => item.modelGroup === model.modelGroup).map(blendedPerMillion).sort((a, b) => a - b);
    return prices[Math.floor(prices.length / 2)] ?? blendedPerMillion(model);
  };
  return [...candidates].sort((a, b) => {
    const gap = Math.abs(blendedPerMillion(a) - typicalPrice(a)) - Math.abs(blendedPerMillion(b) - typicalPrice(b));
    return gap || cheapestFirst(a, b);
  })[0]!;
};

/**
 * Stage-by-stage model allocations from priced, non-batch listings the user has not turned off.
 * Listings are ordered by `capabilityScore` (see `rankCatalogCapabilities`): frontier stages get the
 * top-ranked model, balanced and economy stages the cheapest model within 12 / 30 rank points of it.
 * Picks the user saved for this strategy replace the computed choice; manually locked stages are kept
 * unless `overwriteManual`.
 */
export function planAutoModelSelection(options: {
  models: readonly PricedModelInfo[];
  profile: AutoSelectProfile;
  maxBudgetUsd?: number;
  draft: Draft;
  manualStageLocks: Readonly<Partial<Record<StageControlKey, true>>>;
  overwriteManual?: boolean;
  exclusions?: ModelExclusions;
  remembered?: RememberedStrategyPicks;
}): AutoBudgetPlan | undefined {
  const eligible = options.models.filter(m => (
    m.hasPricing
    && m.inputPerMillion !== undefined
    && m.outputPerMillion !== undefined
    && !m.batchListing
    && !isModelExcluded(m, options.exclusions)
  ));
  if (!eligible.length) return undefined;

  const topScore = Math.max(...eligible.map(m => m.capabilityScore));
  const topListings = eligible.filter(m => m.capabilityScore === topScore);
  const cheapestWithin = (gap: number): PricedModelInfo => {
    return eligible.filter(m => m.capabilityScore >= topScore - gap).sort(cheapestFirst)[0]!;
  };
  const frontierPick = options.profile === "max-quality"
    ? standardPriceListing(topListings, eligible)
    : [...topListings].sort(cheapestFirst)[0]!;
  const balancedPick = cheapestWithin(BALANCED_GAP);
  const economyPick = cheapestWithin(ECONOMY_GAP);

  const pickForTier = (tier: StageTier): PricedModelInfo => {
    if (options.profile === "cheap") return economyPick;
    if (options.profile === "max-quality") return frontierPick;
    switch (tier) {
      case "frontier":
        return frontierPick;
      case "balanced":
        return balancedPick;
      case "economy":
        return economyPick;
    }
  };

  const byId = new Map(options.models.map(m => [m.id, m]));
  const usableRemembered = (id: string | undefined): string | undefined => {
    const trimmed = id?.trim();
    if (!trimmed) return undefined;
    return isModelExcluded(byId.get(trimmed) ?? { id: trimmed }, options.exclusions) ? undefined : trimmed;
  };
  const callCostFor = (modelId: string, stage: StageControlKey): number => {
    const known = byId.get(modelId);
    const meta = STAGE_META[stage];
    return known?.hasPricing ? callCostUsd(known, meta.avgInputTokens, meta.avgOutputTokens) : 0;
  };

  const rememberedDefault = usableRemembered(options.remembered?.stages.default);
  const defaultModelId = rememberedDefault ?? (
    options.profile === "cheap"
      ? economyPick.id
      : options.profile === "max-quality"
        ? frontierPick.id
        : balancedPick.id
  );

  let preservedManualCount = 0;
  let allocations: StageAllocationItem[] = ALL_STAGES.map(stage => {
    const meta = STAGE_META[stage];
    const calls = estimateStageCalls(stage, options.draft);
    const stepRow = STEP_ROW_FOR_CONTROL[stage];
    const label = (stepRow ? goalStep(stepRow, options.draft)?.title : undefined) ?? meta.label;
    const manualModelId = options.draft.stageSharedModel[stage]?.trim() ?? "";
    const perAgentOn = Boolean(options.draft.stagePerAgent[stage]);
    const rawAgentSlots = options.draft.stageAgentModels[stage] ?? [];
    const hasManualAgentSlots = perAgentOn && rawAgentSlots.some(id => id.trim().length > 0);
    const isLockedManual = !options.overwriteManual
      && options.manualStageLocks[stage] === true
      && (Boolean(manualModelId) || hasManualAgentSlots);

    if (isLockedManual) {
      preservedManualCount++;
      if (perAgentOn) {
        const slotCount = Math.max(1, parallelSlotCount(stage, options.draft));
        const slotFallback = manualModelId || defaultModelId;
        const activeSlots = Array.from({ length: slotCount }, (_, idx) => rawAgentSlots[idx]?.trim() || slotFallback);
        const perCallUsd = activeSlots.reduce((sum, id) => sum + callCostFor(id, stage), 0) / activeSlots.length;
        const slotModelIds = hasManualAgentSlots ? rawAgentSlots.map(id => id.trim()) : undefined;
        const primaryModelId = manualModelId || activeSlots[0]!;
        return {
          stage,
          stageLabel: label,
          tier: meta.tier,
          modelId: primaryModelId,
          modelLabel: byId.get(primaryModelId)?.label ?? primaryModelId,
          estimatedCalls: calls,
          estimatedUsd: perCallUsd * calls,
          preservedManual: true,
          remembered: false,
          ...(slotModelIds ? { slotModelIds } : {}),
        };
      }
      return {
        stage,
        stageLabel: label,
        tier: meta.tier,
        modelId: manualModelId,
        modelLabel: byId.get(manualModelId)?.label ?? manualModelId,
        estimatedCalls: calls,
        estimatedUsd: callCostFor(manualModelId, stage) * calls,
        preservedManual: true,
        remembered: false,
      };
    }
    const rememberedId = usableRemembered(options.remembered?.stages[stage]);
    const chosenId = rememberedId ?? pickForTier(meta.tier).id;
    const rememberedSlots = options.remembered?.slots[stage]?.map(id => usableRemembered(id) ?? "");
    const slotModelIds = rememberedSlots?.some(Boolean) ? rememberedSlots : undefined;
    const perCallUsd = slotModelIds
      ? slotModelIds.reduce((sum, id) => sum + callCostFor(id || chosenId, stage), 0) / slotModelIds.length
      : callCostFor(chosenId, stage);
    return {
      stage,
      stageLabel: label,
      tier: meta.tier,
      modelId: chosenId,
      modelLabel: byId.get(chosenId)?.label ?? chosenId,
      estimatedCalls: calls,
      estimatedUsd: perCallUsd * calls,
      preservedManual: false,
      remembered: Boolean(rememberedId || slotModelIds),
      ...(slotModelIds ? { slotModelIds } : {}),
    };
  });

  // Under a $ cap, step down the costliest non-manual stages (remembered picks last) until the total fits.
  const cap = options.maxBudgetUsd;
  if (cap !== undefined && Number.isFinite(cap) && cap > 0) {
    for (let guard = 0; guard < 30; guard++) {
      const currentTotal = allocations.reduce((sum, item) => sum + item.estimatedUsd, 0);
      if (currentTotal <= cap) break;
      const candidates = allocations
        .map((item, idx) => ({ item, idx }))
        .filter(({ item }) => !item.preservedManual && item.estimatedCalls > 0 && item.modelId !== economyPick.id)
        .sort((a, b) => Number(a.item.remembered) - Number(b.item.remembered) || b.item.estimatedUsd - a.item.estimatedUsd);
      if (!candidates.length) break;
      const target = candidates[0]!;
      const nextModel = target.item.modelId === frontierPick.id && balancedPick.id !== frontierPick.id
        ? balancedPick
        : economyPick;
      allocations = allocations.map((entry, idx) => {
        if (idx !== target.idx) return entry;
        const { slotModelIds: _dropped, ...rest } = entry;
        return {
          ...rest,
          modelId: nextModel.id,
          modelLabel: nextModel.label,
          estimatedUsd: callCostFor(nextModel.id, entry.stage) * entry.estimatedCalls,
          remembered: false,
        };
      });
    }
  }

  const totalEstimatedUsd = Number(allocations.reduce((sum, item) => sum + item.estimatedUsd, 0).toFixed(4));
  const withinBudget = cap === undefined || cap <= 0 || totalEstimatedUsd <= cap;

  return {
    profile: options.profile,
    defaultModelId,
    defaultRemembered: Boolean(rememberedDefault),
    allocations,
    totalEstimatedUsd,
    withinBudget,
    preservedManualCount,
    rememberedCount: allocations.filter(item => item.remembered).length + Number(Boolean(rememberedDefault)),
    topModel: frontierPick,
  };
}
