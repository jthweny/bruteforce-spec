/**
 * Shared call-budget math for settings validation, auto --max-calls sizing, startup probes, and
 * the dashboard form. Zero Node imports so browser bundles and CLI share one rule.
 */
import type { StageControlKey, Thinking } from "./contracts.ts";
import type { MemoryCheckMode, MemorySelectionMode } from "./memory.ts";

/** Subset of run settings that determines active models and call budget. */
export interface CallBudgetInput {
  model?: string;
  thinking?: Thinking;
  judgeModel?: string;
  reviewModel?: string;
  finishModel?: string;
  seedModels: readonly string[];
  stageModels: Partial<Record<StageControlKey, readonly string[]>>;
  blindSeeds: number;
  angleCritics: number;
  maxAngleChecks: number;
  loopbackTop?: number;
  webResearchMin?: number;
  webResearchCalls?: number;
  seedsPerRound: number;
  judgeVotes: number;
  maxRounds: number;
  noReview: boolean;
  noSearch: boolean;
  noHedge: boolean;
  autoScan: boolean;
  deepScan: boolean;
  scoutSeeds: number;
  propose: boolean;
  quickSpec: boolean;
  build: boolean;
  memory: boolean;
  memoryMode: MemorySelectionMode;
  memoryCheck: MemoryCheckMode;
}

const DEFAULT_UNMUTATE_SENTINEL = "__unmutate__";

/** The base automatic call budget: room for every round at full width plus its merge, and the stages around them. */
export function autoMaxCalls(seedsPerRound: number, maxRounds: number): number {
  return 30 + maxRounds * (seedsPerRound + 1);
}

/**
 * Deduplicated model identifiers that can actually execute for these settings.
 * Empty string represents the harness default model; `unmutateModel` keeps the real ID out of browser code.
 */
export function activeModelKeys(input: CallBudgetInput, unmutateModel = DEFAULT_UNMUTATE_SENTINEL): string[] {
  const {
    model,
    judgeModel,
    reviewModel,
    finishModel,
    seedModels,
    stageModels,
    noReview,
    noHedge,
    quickSpec,
    autoScan,
    deepScan,
    memory,
    propose,
    build,
  } = input;
  const list: string[] = [];
  const add = (value: string | undefined): void => {
    list.push(value ?? "");
  };
  const addStage = (stage: StageControlKey, fallback: () => void): void => {
    const custom = stageModels[stage];
    if (custom?.length) {
      for (const item of custom) add(item);
    } else {
      fallback();
    }
  };
  const addSeedFallback = (): void => {
    if (seedModels.length) {
      for (const item of seedModels) add(item);
    } else {
      add(model);
    }
  };

  if (noHedge) add(unmutateModel);
  if (autoScan) addStage("scan", () => add(model));
  if (deepScan) {
    addStage("scout", () => {
      addSeedFallback();
      add(model);
    });
  }
  if (memory) addStage("memory", () => add(model));
  addStage("intent", () => add(model));
  if (!quickSpec) {
    // Champion-change note sorting calls `settings.model` directly.
    add(model);
    addStage("seeds", addSeedFallback);
    addStage("judges", () => add(judgeModel ?? model));
    if ((input.loopbackTop ?? 15) > 0) addStage("loopback", addSeedFallback);
    if (!input.noSearch && input.webResearchCalls !== 0 && (input.webResearchMin ?? 15) > 0) {
      addStage("research", () => add(model));
    }
    if (input.maxAngleChecks > 0) addStage("angles", () => add(model));
    if (input.maxRounds > 0) {
      addStage("rounds", addSeedFallback);
      addStage("merge", () => add(model));
    }
  }
  addStage("write", () => add(finishModel ?? model));
  if (!noReview) addStage("review", () => add(reviewModel ?? finishModel ?? model));
  if (propose) {
    addStage("propose", () => add(finishModel ?? model));
    add(judgeModel ?? model);
  }
  if (build) addStage("build", () => add(finishModel ?? model));
  return [...new Set(list)];
}

/** Minimum calls per model spent probing thinking levels (`low`/`medium` skip probes entirely). */
function minProbeCalls(input: CallBudgetInput, unmutateModel?: string): number {
  if (input.thinking === "low" || input.thinking === "medium") return 0;
  return activeModelKeys(input, unmutateModel).length;
}

/** Extra probe calls a model can take if `max` or `xhigh` is refused and probing steps down toward `high`. */
function extraProbeHeadroom(input: CallBudgetInput, unmutateModel?: string): number {
  if (input.thinking === "low" || input.thinking === "medium" || input.thinking === "high") return 0;
  const perModel = input.thinking === "xhigh" ? 1 : 2;
  return activeModelKeys(input, unmutateModel).length * perModel;
}

/** Smallest --max-calls that can cover thinking probes, mandatory stages, and the finishing reserve. */
export function minimumCalls(input: CallBudgetInput, unmutateModel = DEFAULT_UNMUTATE_SENTINEL): number {
  const deliberativeMin = input.quickSpec
    ? 1
    : input.blindSeeds + input.judgeVotes + (input.maxAngleChecks ? input.angleCritics : 0) + 3;
  const memoryReserve = input.memory
    ? (input.memoryMode === "search" ? 1 : 0) + (input.memoryCheck !== "off" ? 1 : 0) + 1
    : 0;
  return minProbeCalls(input, unmutateModel)
    + 1
    + Number(input.autoScan)
    + (input.deepScan ? input.scoutSeeds + 1 : 0)
    + Number(input.noHedge)
    + memoryReserve
    + deliberativeMin
    + Number(!input.noReview)
    + (input.propose ? 2 : 0)
    + (input.build ? 2 : 0);
}

/**
 * Automatic --max-calls when the user does not set one explicitly.
 * Preserves the standard round-width defaults while always scaling above `minimumCalls` plus probe and stage headroom.
 */
export function autoMaxCallsFor(input: CallBudgetInput, unmutateModel = DEFAULT_UNMUTATE_SENTINEL): number {
  const baseCalls = input.quickSpec ? 12 : autoMaxCalls(input.seedsPerRound, input.maxRounds);
  const extraCalls = (input.deepScan ? input.scoutSeeds + 1 : 0)
    + (input.memory ? 3 : 0)
    + (input.propose ? 3 : 0)
    + (input.build ? 8 : 0);
  const researchCalls = !input.quickSpec && !input.noSearch && input.webResearchCalls !== 0 && (input.webResearchMin ?? 15) > 0
    ? (input.webResearchCalls ?? Math.max(1, Math.floor(input.blindSeeds / 2)))
    : 0;
  const loopbackCount = !input.quickSpec && (input.loopbackTop ?? 15) > 0
    ? Math.max(1, Math.ceil((input.blindSeeds * (input.loopbackTop ?? 15)) / 100))
    : 0;
  const loopbackCalls = loopbackCount * (1 + input.judgeVotes);
  const roundCalls = input.quickSpec ? 0 : input.maxRounds * (input.seedsPerRound + 1);
  const needed = minimumCalls(input, unmutateModel)
    + extraProbeHeadroom(input, unmutateModel)
    + researchCalls
    + loopbackCalls
    + roundCalls
    + 4;
  return Math.max(baseCalls + extraCalls, needed);
}
