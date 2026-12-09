import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PricedModelInfo } from "../../../backends/pricing.ts";
import { applyAutoModelsToDraft } from "../hooks/useNewSpec.ts";
import { AutoBudgetDropdown, effectiveBudgetFor } from "../new/AutoBudgetDropdown.tsx";
import { planAutoModelSelection } from "./budgetPlanner.ts";
import { initialDraft, type Draft } from "./setup.ts";
import { inertSetup, META } from "./setupFixture.ts";

const MODELS: readonly PricedModelInfo[] = [
  {
    id: "anthropic/claude-opus",
    label: "Claude Opus",
    provider: "anthropic",
    hasPricing: true,
    pricingSource: "endpoint",
    inputPerMillion: 15,
    outputPerMillion: 75,
    capabilityScore: 98,
    modelGroup: "claude-opus",
  },
  {
    id: "openai/gpt-5",
    label: "GPT-5",
    provider: "openai",
    hasPricing: true,
    pricingSource: "endpoint",
    inputPerMillion: 5,
    outputPerMillion: 20,
    capabilityScore: 90,
    modelGroup: "gpt-5",
  },
  {
    id: "google/gemini-flash",
    label: "Gemini Flash",
    provider: "google",
    hasPricing: true,
    pricingSource: "endpoint",
    inputPerMillion: 0.5,
    outputPerMillion: 2,
    capabilityScore: 72,
    modelGroup: "gemini-flash",
  },
];

const baseDraft = (): Draft => ({
  ...initialDraft(META),
  ideaText: "Build a reliable scheduler",
  flags: { "blind-seeds": "2", "max-rounds": "2" },
});

describe("budgetPlanner per-agent manual locks and effectiveBudget", () => {
  test("preserves manual per-agent stage locks even when stageSharedModel is empty and estimates across active slots", () => {
    const draft: Draft = {
      ...baseDraft(),
      stagePerAgent: { seeds: true },
      stageAgentModels: { seeds: ["anthropic/claude-opus", "google/gemini-flash"] },
    };

    const plan = planAutoModelSelection({
      models: MODELS,
      profile: "cheap",
      draft,
      manualStageLocks: { seeds: true },
    });
    expect(plan).toBeDefined();

    const seeds = plan!.allocations.find(item => item.stage === "seeds");
    expect(seeds).toBeDefined();
    expect(seeds!.preservedManual).toBe(true);
    expect(seeds!.slotModelIds).toEqual(["anthropic/claude-opus", "google/gemini-flash"]);
    expect(plan!.preservedManualCount).toBe(1);

    // 2 seed calls across 2 slots (18k in, 6.5k out per call):
    // opus call = 0.018*15 + 0.0065*75 = 0.27 + 0.4875 = 0.7575
    // flash call = 0.018*0.5 + 0.0065*2 = 0.009 + 0.013 = 0.022
    // total across 2 calls = 0.7795
    expect(seeds!.estimatedCalls).toBe(2);
    expect(seeds!.estimatedUsd).toBeCloseTo(0.7795, 5);

    const applied = applyAutoModelsToDraft(draft, plan!, false);
    expect(applied.stagePerAgent.seeds).toBe(true);
    expect(applied.stageAgentModels.seeds).toEqual(["anthropic/claude-opus", "google/gemini-flash"]);
    expect(applied.stageSharedModel.seeds).toBeUndefined();
    // Unlocked stages still receive auto-selected models.
    expect(applied.stageSharedModel.write).toBe("google/gemini-flash");
  });

  test("estimates partial per-agent manual slots using shared model or default model fallback", () => {
    const draft: Draft = {
      ...baseDraft(),
      stagePerAgent: { seeds: true },
      stageSharedModel: { seeds: "openai/gpt-5" },
      stageAgentModels: { seeds: ["anthropic/claude-opus", ""] },
    };

    const plan = planAutoModelSelection({
      models: MODELS,
      profile: "cheap",
      draft,
      manualStageLocks: { seeds: true },
    });
    expect(plan).toBeDefined();

    const seeds = plan!.allocations.find(item => item.stage === "seeds");
    expect(seeds!.preservedManual).toBe(true);
    // opus call (0.7575) + gpt-5 call (0.018*5 + 0.0065*20 = 0.09 + 0.13 = 0.22) = 0.9775
    expect(seeds!.estimatedUsd).toBeCloseTo(0.9775, 5);
  });

  test("overwriteManual replaces per-agent manual locks and clears stagePerAgent when auto-select picks a shared model", () => {
    const draft: Draft = {
      ...baseDraft(),
      stagePerAgent: { seeds: true },
      stageAgentModels: { seeds: ["anthropic/claude-opus", "openai/gpt-5"] },
    };

    const plan = planAutoModelSelection({
      models: MODELS,
      profile: "cheap",
      draft,
      manualStageLocks: { seeds: true },
      overwriteManual: true,
    });
    expect(plan).toBeDefined();
    expect(plan!.preservedManualCount).toBe(0);

    const seeds = plan!.allocations.find(item => item.stage === "seeds");
    expect(seeds!.preservedManual).toBe(false);
    expect(seeds!.modelId).toBe("google/gemini-flash");

    const applied = applyAutoModelsToDraft(draft, plan!, true);
    expect(applied.stagePerAgent.seeds).toBe(false);
    expect(applied.stageAgentModels.seeds).toBeUndefined();
    expect(applied.stageSharedModel.seeds).toBe("google/gemini-flash");
  });

  test("effectiveBudgetFor ignores any hidden budget cap under max-quality so best models are not downgraded", () => {
    expect(effectiveBudgetFor("max-quality", 0.05)).toBeUndefined();
    expect(effectiveBudgetFor("smart", 0.05)).toBe(0.05);
    expect(effectiveBudgetFor("cheap", 0.05)).toBe(0.05);

    const draft = baseDraft();
    const effective = effectiveBudgetFor("max-quality", 0.05);
    const maxQualityPlan = planAutoModelSelection({
      models: MODELS,
      profile: "max-quality",
      ...(effective !== undefined ? { maxBudgetUsd: effective } : {}),
      draft,
      manualStageLocks: {},
    });
    expect(maxQualityPlan).toBeDefined();
    expect(maxQualityPlan!.withinBudget).toBe(true);
    for (const item of maxQualityPlan!.allocations) {
      expect(item.modelId).toBe("anthropic/claude-opus");
    }

    const cappedSmartPlan = planAutoModelSelection({
      models: MODELS,
      profile: "smart",
      maxBudgetUsd: effectiveBudgetFor("smart", 0.05),
      draft,
      manualStageLocks: {},
    });
    expect(cappedSmartPlan).toBeDefined();
    const activeSmart = cappedSmartPlan!.allocations.filter(item => item.estimatedCalls > 0);
    expect(activeSmart.every(item => item.modelId === "google/gemini-flash")).toBe(true);
  });

  test("AutoBudgetDropdown ignores pricing belonging to a different backend", () => {
    const draft: Draft = { ...baseDraft(), backend: "claude" };
    const setup = inertSetup(draft);
    setup.pricingState = {
      ...setup.pricingState,
      probing: false,
      pricing: {
        backend: "omp",
        status: "ready",
        checkedAt: "2026-01-01T00:00:00.000Z",
        probedProviders: 3,
        pricedModelCount: 3,
        models: [...MODELS],
        unpricedProviders: [],
        overrides: {},
      },
    };
    const html = renderToStaticMarkup(createElement(AutoBudgetDropdown, { setup }));
    expect(html).toContain("0 / 0 priced");
    expect(html).not.toContain("3 / 3 priced");
  });
});
