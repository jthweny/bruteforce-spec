import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETTING_FLAGS } from "../src/flags.ts";
import { listBackendModels } from "../src/backends/models.ts";
import {
  computeCatalogDiff,
  discoverBackendPricing,
  headersForPricingUrl,
  normalizeRawModelPricing,
  rankCatalogCapabilities,
  runAdaptiveModelBatch,
  type PricedModelInfo,
} from "../src/backends/pricing.ts";
import type { Thinking } from "../src/contracts.ts";
import { planAutoModelSelection } from "../src/dashboard/app/lib/budgetPlanner.ts";
import type { MetaView } from "../src/dashboard/app/lib/schema.ts";
import { equivalentCommand, initialDraft } from "../src/dashboard/app/lib/setup.ts";
import { serveDashboard } from "../src/dashboard/server.ts";

const META: MetaView = {
  version: "test",
  cwd: "/repo",
  out: "./specs",
  settings: SETTING_FLAGS.filter(flag => flag.name !== "out"),
  backends: [{ name: "omp", available: true, defaultModel: "anthropic/claude-opus-4-6" }],
  detectedBackend: "omp",
  tasteCount: 0,
  memoryPrefs: {
    reviewMode: "manual",
    contradictPause: "only-on-conflict",
    askNeverAgain: true,
    learnFromProposals: true,
  },
  projectCategoryId: "project:repo-0001",
  siteMapping: {
    browserbase: { apiKeyConfigured: false, projectIdConfigured: false, ready: false },
    brokerVault: { keyConfigured: false },
  },
};

describe("provider pricing normalizer & smart auto-budget planner", () => {
  let tempRoot = "";
  let prevMemEnv: string | undefined;
  let prevFakeEnv: string | undefined;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "bf-pricing-test-"));
    prevMemEnv = process.env.BRUTEFORCE_SPEC_MEMORY_DIR;
    prevFakeEnv = process.env.BRUTEFORCE_SPEC_FAKE_MODEL;
    process.env.BRUTEFORCE_SPEC_MEMORY_DIR = join(tempRoot, "memory");
    process.env.BRUTEFORCE_SPEC_FAKE_MODEL = join(process.cwd(), "src/dashboard/app/dev/fake-model");
  });

  afterEach(async () => {
    if (prevMemEnv === undefined) delete process.env.BRUTEFORCE_SPEC_MEMORY_DIR;
    else process.env.BRUTEFORCE_SPEC_MEMORY_DIR = prevMemEnv;
    if (prevFakeEnv === undefined) delete process.env.BRUTEFORCE_SPEC_FAKE_MODEL;
    else process.env.BRUTEFORCE_SPEC_FAKE_MODEL = prevFakeEnv;
    await rm(tempRoot, { recursive: true, force: true });
  });

  test("normalizes heterogeneous provider pricing formats and skips unpriced relays", () => {
    // OpenRouter per-token decimals -> scaled to $/1M
    const openRouter = normalizeRawModelPricing({
      id: "anthropic/claude-sonnet-4-6",
      pricing: { prompt: "0.000003", completion: "0.000015" },
    });
    expect(openRouter?.rate).toEqual({ inputPerMillion: 3, outputPerMillion: 15 });

    // OMP catalog fixed $/1M
    const ompFixed = normalizeRawModelPricing({
      id: "fireworks/deepseek-v4",
      pricingStatus: "fixed",
      cost: { input: 0.14, output: 0.28 },
    });
    expect(ompFixed?.rate).toEqual({ inputPerMillion: 0.14, outputPerMillion: 0.28 });

    // LiteLLM flat per-token fields
    const liteLlm = normalizeRawModelPricing({
      input_cost_per_token: 0.0000015,
      output_cost_per_token: 0.000006,
    });
    expect(liteLlm?.rate).toEqual({ inputPerMillion: 1.5, outputPerMillion: 6 });

    // Unpriced relay (pricingStatus unknown or 0/0 without fixed/included) -> excluded (undefined)
    expect(
      normalizeRawModelPricing({
        id: "gemini-proxy/gemini-pro",
        pricingStatus: "unknown",
        cost: { input: 0, output: 0 },
      }),
    ).toBeUndefined();
    expect(
      normalizeRawModelPricing({
        id: "mystery-relay/model",
        pricing: { input: 0, output: 0 },
      }),
    ).toBeUndefined();
  });

  test("reads per-token prompt/completion decimals as per-token even when the payload says unit: 1M tokens", () => {
    const relay = normalizeRawModelPricing({
      id: "anthropic/claude-fable-5",
      pricing: { prompt: "0.000001679974", completion: "0.00000839987", input_usd: 1.679974, output_usd: 8.39987, unit: "1M tokens" },
    });
    expect(relay?.rate).toEqual({ inputPerMillion: 1.679974, outputPerMillion: 8.39987 });
  });

  test("ranks the newest generation of a family above older, pricier, legacy and speed-surcharged models", () => {
    const max: Thinking[] = ["low", "medium", "high", "xhigh", "max"];
    const listing = (id: string, label: string, input: number, output: number): PricedModelInfo => ({
      id, label, provider: id.slice(0, id.indexOf("/")), thinking: max, hasPricing: true, pricingSource: "endpoint",
      inputPerMillion: input, outputPerMillion: output, capabilityScore: 0,
    });
    const ranked = rankCatalogCapabilities([
      listing("openrouter/openai/gpt-6.2-astra", "GPT-6.2 Astra", 8, 40),
      listing("cheapai/gpt-6.2-astra", "GPT-6.2 Astra (CheapAI)", 1.36, 6.8),
      listing("openrouter/openai/gpt-6.2-astra:batch", "GPT-6.2 Astra (batch)", 4, 20),
      listing("openrouter/openai/gpt-6-astra", "GPT-6 Astra", 10, 50),
      listing("openrouter/openai/gpt-5.5-pro", "GPT-5.5 Pro", 30, 180),
      listing("venice/openai-gpt-54", "GPT-5.4 (Venice)", 2.5, 15),
      listing("nanogpt/openai/o1-pro", "OpenAI o1 Pro", 150, 600),
      listing("openrouter/openai/gpt-6.1-sol", "GPT-6.1 Sol", 2, 10),
      listing("nanogpt/openai/gpt-6.1-sol", "GPT 6.1 Sol", 2, 10),
      listing("devin/gpt-6-1-sol", "GPT-6.1 Sol", 2, 10),
      listing("venice/openai-gpt-61-sol-ultrafast", "GPT-6.1 Sol Ultrafast (Venice)", 12, 60),
    ]);
    const score = (id: string): number => ranked.find(m => m.id === id)!.capabilityScore;
    const astra = score("openrouter/openai/gpt-6.2-astra");

    expect(Math.max(...ranked.map(m => m.capabilityScore))).toBe(astra);
    // Every listing of the same model shares its rank, whatever the provider charges.
    expect(score("cheapai/gpt-6.2-astra")).toBe(astra);
    expect(astra).toBeGreaterThan(score("openrouter/openai/gpt-6-astra"));
    expect(score("openrouter/openai/gpt-6-astra")).toBeGreaterThan(score("openrouter/openai/gpt-5.5-pro"));
    expect(score("openrouter/openai/gpt-5.5-pro")).toBeGreaterThan(score("venice/openai-gpt-54"));
    expect(score("venice/openai-gpt-54")).toBeGreaterThan(score("nanogpt/openai/o1-pro"));
    // A speed surcharge does not make the same model rank higher.
    expect(score("venice/openai-gpt-61-sol-ultrafast")).toBe(score("openrouter/openai/gpt-6.1-sol"));
    expect(ranked.find(m => m.id === "openrouter/openai/gpt-6.2-astra:batch")?.batchListing).toBe(true);
  });

  test("auto-select honours turned-off providers and models, skips batch listings, and reuses picks saved for the strategy", () => {
    const max: Thinking[] = ["low", "medium", "high", "xhigh", "max"];
    const listing = (id: string, label: string, input: number, output: number): PricedModelInfo => ({
      id, label, provider: id.slice(0, id.indexOf("/")), thinking: max, hasPricing: true, pricingSource: "endpoint",
      inputPerMillion: input, outputPerMillion: output, capabilityScore: 0,
    });
    const models = rankCatalogCapabilities([
      listing("openrouter/openai/gpt-6.2-astra", "GPT-6.2 Astra", 8, 40),
      listing("devin/gpt-6-2-astra", "GPT-6.2 Astra", 8, 40),
      listing("cheapai/gpt-6.2-astra", "GPT-6.2 Astra (CheapAI)", 1.36, 6.8),
      listing("openrouter/openai/gpt-6.2-astra:batch", "GPT-6.2 Astra (batch)", 0.5, 2),
      listing("openrouter/openai/gpt-6-astra", "GPT-6 Astra", 10, 50),
      listing("openrouter/openai/gpt-5.5-pro", "GPT-5.5 Pro", 30, 180),
      listing("venice/openai-gpt-54", "GPT-5.4 (Venice)", 2.5, 15),
    ]);
    const draft = initialDraft(META);

    const best = planAutoModelSelection({ models, profile: "max-quality", draft, manualStageLocks: {} })!;
    // Usual-price listing of the newest flagship, not the discount relay or the batch endpoint.
    expect(best.topModel.id).toBe("devin/gpt-6-2-astra");
    expect(best.allocations.every(a => a.modelId === "devin/gpt-6-2-astra")).toBe(true);

    const smart = planAutoModelSelection({ models, profile: "smart", draft, manualStageLocks: {} })!;
    expect(smart.allocations.find(a => a.stage === "write")?.modelId).toBe("cheapai/gpt-6.2-astra");

    const filtered = planAutoModelSelection({
      models,
      profile: "smart",
      draft,
      manualStageLocks: {},
      exclusions: { providers: ["cheapai"], models: ["devin/gpt-6-2-astra"] },
    })!;
    const picked = new Set(filtered.allocations.map(a => a.modelId));
    expect(picked.has("cheapai/gpt-6.2-astra")).toBe(false);
    expect(picked.has("devin/gpt-6-2-astra")).toBe(false);
    expect(filtered.allocations.find(a => a.stage === "write")?.modelId).toBe("openrouter/openai/gpt-6.2-astra");

    const remembered = planAutoModelSelection({
      models,
      profile: "smart",
      draft,
      manualStageLocks: {},
      exclusions: { providers: ["cheapai"], models: [] },
      remembered: {
        stages: { judges: "openrouter/openai/gpt-5.5-pro", default: "venice/openai-gpt-54", merge: "cheapai/gpt-6.2-astra" },
        slots: { seeds: ["", "openrouter/openai/gpt-6-astra"] },
      },
    })!;
    const judges = remembered.allocations.find(a => a.stage === "judges")!;
    expect(judges.modelId).toBe("openrouter/openai/gpt-5.5-pro");
    expect(judges.remembered).toBe(true);
    expect(remembered.defaultModelId).toBe("venice/openai-gpt-54");
    expect(remembered.allocations.find(a => a.stage === "seeds")?.slotModelIds).toEqual(["", "openrouter/openai/gpt-6-astra"]);
    // A saved pick on a turned-off provider falls back to the computed choice (cheapest usual listing of the top model).
    expect(remembered.allocations.find(a => a.stage === "merge")?.modelId).toBe("devin/gpt-6-2-astra");
    expect(remembered.rememberedCount).toBe(3);
  });

  test("dashboard /api/model-prefs turns providers and models off and saves strategy picks per harness", async () => {
    const outDir = join(tempRoot, "specs");
    await mkdir(outDir, { recursive: true });
    const dashboard = await serveDashboard({ out: outDir, cwd: tempRoot, port: 0, version: "test" });
    const post = async (path: string, payload: unknown): Promise<Response> => {
      return fetch(`${dashboard.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: dashboard.url },
        body: JSON.stringify(payload),
      });
    };
    type Prefs = {
      exclusions: { providers: string[]; models: string[] };
      strategyPicks: Record<string, { stages: Record<string, string>; slots: Record<string, string[]> }>;
    };
    try {
      const empty = await (await fetch(`${dashboard.url}/api/model-prefs?backend=omp`)).json() as Prefs;
      expect(empty).toEqual({ exclusions: { providers: [], models: [] }, strategyPicks: {} });

      await post("/api/model-prefs/exclusion", { backend: "omp", kind: "provider", key: "cheapai", excluded: true });
      const off = await (await post("/api/model-prefs/exclusion", { backend: "omp", kind: "model", key: "venice/openai-gpt-54", excluded: true })).json() as Prefs;
      expect(off.exclusions).toEqual({ providers: ["cheapai"], models: ["venice/openai-gpt-54"] });

      await post("/api/model-prefs/strategy-pick", { backend: "omp", profile: "smart", target: "judges", modelId: "openrouter/openai/gpt-6.2-astra" });
      const withSlot = await (await post("/api/model-prefs/strategy-pick", { backend: "omp", profile: "smart", target: "seeds", slotIndex: 1, modelId: "devin/gpt-6-2-astra" })).json() as Prefs;
      expect(withSlot.strategyPicks.smart).toEqual({ stages: { judges: "openrouter/openai/gpt-6.2-astra" }, slots: { seeds: ["", "devin/gpt-6-2-astra"] } });

      // Picks are per harness; exclusions are shared.
      const claude = await (await fetch(`${dashboard.url}/api/model-prefs?backend=claude`)).json() as Prefs;
      expect(claude.strategyPicks).toEqual({});
      expect(claude.exclusions.providers).toEqual(["cheapai"]);

      const forgotten = await (await post("/api/model-prefs/strategy-pick", { backend: "omp", profile: "smart", target: "judges" })).json() as Prefs;
      expect(forgotten.strategyPicks.smart?.stages).toEqual({});
      const reset = await (await post("/api/model-prefs/exclusion", { backend: "omp", kind: "reset" })).json() as Prefs;
      expect(reset.exclusions).toEqual({ providers: [], models: [] });

      const bad = await post("/api/model-prefs/strategy-pick", { backend: "omp", profile: "fastest", target: "judges", modelId: "x" });
      expect(bad.status).toBe(400);
    } finally {
      await dashboard.close();
    }
  });

  test("smart auto-budget skips unpriced relays, steps down under $ cap, and preserves manual stage picks", () => {
    const models: PricedModelInfo[] = [
      {
        id: "anthropic/claude-opus-4-6",
        label: "Claude Opus 4.6",
        provider: "anthropic",
        thinking: ["low", "medium", "high", "xhigh", "max"],
        hasPricing: true,
        pricingSource: "endpoint",
        inputPerMillion: 15,
        outputPerMillion: 75,
        capabilityScore: 96,
      },
      {
        id: "openai/gpt-5.2",
        label: "GPT-5.2",
        provider: "openai",
        thinking: ["low", "medium", "high", "xhigh"],
        hasPricing: true,
        pricingSource: "endpoint",
        inputPerMillion: 1.5,
        outputPerMillion: 6,
        capabilityScore: 84,
      },
      {
        id: "fireworks/deepseek-v4-flash",
        label: "DeepSeek Flash",
        provider: "fireworks",
        thinking: ["low", "medium", "high"],
        hasPricing: true,
        pricingSource: "endpoint",
        inputPerMillion: 0.14,
        outputPerMillion: 0.28,
        capabilityScore: 68,
      },
      {
        id: "relay/free-looking-proxy",
        label: "Unpriced Relay",
        provider: "relay",
        hasPricing: false,
        pricingSource: "unpriced-relay",
        capabilityScore: 99,
      },
    ];

    const draft = {
      ...initialDraft(META),
      deepScan: true,
      stageSharedModel: { judges: "custom/my-handpicked-judge" },
    };

    const smart = planAutoModelSelection({
      models,
      profile: "smart",
      draft,
      manualStageLocks: { judges: true },
    })!;
    expect(smart).toBeDefined();
    // Relay must never be picked despite capabilityScore 99.
    expect(smart.allocations.some(a => a.modelId === "relay/free-looking-proxy")).toBe(false);
    // Manual lock on judges is preserved untouched!
    expect(smart.preservedManualCount).toBe(1);
    expect(smart.allocations.find(a => a.stage === "judges")?.modelId).toBe("custom/my-handpicked-judge");
    // Write/merge get frontier model while scout gets economy model.
    expect(smart.allocations.find(a => a.stage === "write")?.modelId).toBe("anthropic/claude-opus-4-6");
    expect(smart.allocations.find(a => a.stage === "scout")?.modelId).toBe("fireworks/deepseek-v4-flash");

    // Tight $0.15 budget cap steps down expensive frontier stages while still keeping manual lock.
    const capped = planAutoModelSelection({
      models,
      profile: "smart",
      maxBudgetUsd: 0.15,
      draft,
      manualStageLocks: { judges: true },
    })!;
    expect(capped.totalEstimatedUsd).toBeLessThan(smart.totalEstimatedUsd);
    expect(capped.allocations.find(a => a.stage === "judges")?.modelId).toBe("custom/my-handpicked-judge");
  });

  test("dashboard /api/pricing and /api/pricing/override turn an unpriced relay into an eligible manual-priced model, and CLI preview uses bruteforce-loop", async () => {
    const outDir = join(tempRoot, "specs");
    await mkdir(outDir, { recursive: true });
    const cmd = equivalentCommand({ idea: { kind: "text", text: "Test" }, settings: {} });
    expect(cmd.startsWith("bruteforce-loop new")).toBe(true);

    const dashboard = await serveDashboard({ out: outDir, cwd: tempRoot, port: 0, version: "test" });
    try {
      const initial = await (await fetch(`${dashboard.url}/api/pricing?backend=omp`)).json() as {
        pricedModelCount: number;
        unpricedProviders: { provider: string }[];
      };
      expect(initial.pricedModelCount).toBe(3);
      expect(initial.unpricedProviders.map(u => u.provider)).toEqual(["custom-relay"]);

      const updated = await (await fetch(`${dashboard.url}/api/pricing/override`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: dashboard.url },
        body: JSON.stringify({
          backend: "omp",
          targetKey: "custom-relay:*",
          inputPerMillion: 0.5,
          outputPerMillion: 1.5,
        }),
      })).json() as {
        pricedModelCount: number;
        unpricedProviders: unknown[];
      };
      expect(updated.pricedModelCount).toBe(4);
      expect(updated.unpricedProviders.length).toBe(0);
    } finally {
      await dashboard.close();
    }
  });

  test("runAdaptiveModelBatch launches models in parallel and halves concurrency on rate limits until settling below provider cap", async () => {
    const modelIds = Array.from({ length: 32 }, (_, i) => `model-${i}`);
    const providerRateLimitCap = 5;
    let inFlight = 0;
    let peakInFlight = 0;

    const batch = await runAdaptiveModelBatch(
      modelIds,
      async (id) => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        const overloaded = inFlight > providerRateLimitCap;
        inFlight--;
        if (overloaded) {
          return { kind: "rate-limited", retryAfterMs: 0 };
        }
        return { kind: "ok", value: `${id}:priced` };
      },
      { initialConcurrency: 32, retryDelayMs: 0 },
    );

    // Started all 32 at once, then halved 32 -> 16 -> 8 -> 4 (<= 5) and completed all 32 models!
    expect(peakInFlight).toBe(32);
    expect(batch.initialConcurrency).toBe(32);
    expect(batch.settledConcurrency).toBe(4);
    expect(batch.halvings).toBe(3);
    expect(batch.results).toEqual(modelIds.map(id => `${id}:priced`));
  });

  test("computeCatalogDiff and live provider recheck detect added models, removed models, price changes, and per-model rate-limited pricing", async () => {
    let generation = 1;
    let perModelInFlight = 0;
    let burstTriggered = false;
    let parkedFirst: (() => void) | undefined;
    const mockServer = createServer((req, res) => {
      const url = req.url ?? "/";
      res.setHeader("content-type", "application/json");
      if (url === "/v1/models") {
        const data = generation === 1
          ? [
              { id: "alpha-1", name: "Alpha 1", pricing: { prompt: "0.000001", completion: "0.000004" } },
              { id: "beta-1", name: "Beta 1" },
              { id: "beta-2", name: "Beta 2" },
              { id: "legacy-old", name: "Legacy Old", pricing: { prompt: "0.000002", completion: "0.000006" } },
            ]
          : [
              { id: "alpha-1", name: "Alpha 1", pricing: { prompt: "0.0000015", completion: "0.000006" } },
              { id: "beta-1", name: "Beta 1" },
              { id: "beta-2", name: "Beta 2" },
              { id: "gamma-new", name: "Gamma New", pricing: { prompt: "0.0000005", completion: "0.000002" } },
            ];
        // A relay re-selling another provider's model under that provider's own path ("anthropic/claude-z").
        res.end(JSON.stringify({ data: [...data, { id: "anthropic/claude-z", name: "Claude Z", pricing: { prompt: "0.000001", completion: "0.000005" } }] }));
        return;
      }
      if (url.startsWith("/v1/models/")) {
        perModelInFlight++;
        if (!burstTriggered && perModelInFlight === 1) {
          parkedFirst = () => {
            perModelInFlight--;
            res.end(JSON.stringify({ cost: { input: 0.4, output: 1.6 }, pricingStatus: "fixed" }));
          };
          return;
        }
        if (perModelInFlight > 1) {
          burstTriggered = true;
          perModelInFlight--;
          parkedFirst?.();
          parkedFirst = undefined;
          res.statusCode = 429;
          res.setHeader("retry-after", "0");
          res.end(JSON.stringify({ error: "rate limit" }));
          return;
        }
        perModelInFlight--;
        res.end(JSON.stringify({ cost: { input: 0.4, output: 1.6 }, pricingStatus: "fixed" }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>(resolve => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const fakeAgentDir = join(tempRoot, "omp-agent");
      await mkdir(fakeAgentDir, { recursive: true });
      await writeFile(
        join(fakeAgentDir, "models.yml"),
        [
          "providers:",
          "  testprov:",
          `    baseUrl: ${baseUrl}`,
          "    apiKey: test-key",
          "    models: []",
          "  anthropic:",
          "    models:",
          "      - id: claude-z",
          "        name: Claude Z",
          "        cost: { input: 10, output: 50 }",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(fakeAgentDir, "config.yml"),
        `modelRoles:\n  default: testprov/alpha-1\n`,
        "utf8",
      );

      const liveEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tempRoot,
        BRUTEFORCE_SPEC_FAKE_MODEL: undefined,
        PI_CODING_AGENT_DIR: fakeAgentDir,
        BRUTEFORCE_SPEC_MEMORY_DIR: join(tempRoot, "live-mem"),
      };
      delete liveEnv.BRUTEFORCE_SPEC_FAKE_MODEL;

      const firstScan = await discoverBackendPricing("omp", liveEnv, { forceLive: true });
      expect(firstScan.models.length).toBe(6);
      expect(firstScan.pricedModelCount).toBe(6);
      expect(firstScan.recheckDiff?.rateLimitedProviders.some(p => p.provider === "testprov" && p.settledConcurrency === 1)).toBe(true);
      // The relay's rate stays on the relay's listing and never overwrites the real provider's price.
      const claudeZ = firstScan.models.find(m => m.id === "anthropic/claude-z");
      expect([claudeZ?.inputPerMillion, claudeZ?.outputPerMillion]).toEqual([10, 50]);
      const relayClaudeZ = firstScan.models.find(m => m.id === "testprov/anthropic/claude-z");
      expect([relayClaudeZ?.inputPerMillion, relayClaudeZ?.outputPerMillion]).toEqual([1, 5]);

      generation = 2;
      const secondScan = await discoverBackendPricing("omp", liveEnv, { forceLive: true });
      const diff = secondScan.recheckDiff!;
      expect(diff.addedModels.map(m => m.id)).toEqual(["testprov/gamma-new"]);
      expect(diff.removedModels.map(m => m.id)).toEqual(["testprov/legacy-old"]);
      expect(diff.priceChanges.length).toBe(1);
      expect(diff.priceChanges[0]!.id).toBe("testprov/alpha-1");
      expect(diff.priceChanges[0]!.prevInputPerMillion).toBe(1);
      expect(diff.priceChanges[0]!.inputPerMillion).toBe(1.5);

      const directDiff = computeCatalogDiff(firstScan.models, secondScan.models, {
        previousCheckedAt: firstScan.checkedAt,
        checkedAt: secondScan.checkedAt,
        durationMs: 5,
        rateLimitedProviders: [],
      });
      expect(directDiff.addedModels.length).toBe(1);
      expect(directDiff.removedModels.length).toBe(1);
      expect(directDiff.priceChanges.length).toBe(1);
    } finally {
      await new Promise<void>(resolve => mockServer.close(() => resolve()));
    }
  });

  test("omp's own catalog decides which models exist: what only a provider's endpoint lists is never offered once models.db is readable", async () => {
    const listed = ["alpha-1", "beta-1", "gamma-new"].map(id => ({ id, name: id, pricing: { prompt: "0.000001", completion: "0.000004" } }));
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url !== "/v1/models") res.statusCode = 404;
      res.end(JSON.stringify(req.url === "/v1/models" ? { data: listed } : { error: "not found" }));
    });
    const listening = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/v1`;
    try {
      const agentDir = join(tempRoot, "omp-agent-catalog");
      await mkdir(agentDir, { recursive: true });
      // relay: omp discovers and has cached two models. relay-retry: the same endpoint with a fixed list of one.
      // fresh: discovery is on, but omp has not cached it yet.
      const provider = (name: string, lines: string[]) => [`  ${name}:`, `    baseUrl: ${baseUrl}`, "    apiKey: test-key", ...lines];
      await writeFile(join(agentDir, "models.yml"), [
        "providers:",
        ...provider("relay", ["    discovery:", "      type: openai-models-list", "    models:", "      - id: alpha-1", "        name: Alpha 1"]),
        ...provider("relay-retry", ["    models:", "      - id: alpha-1", "        name: Alpha 1 (retry route)"]),
        ...provider("fresh", ["    discovery:", "      type: openai-models-list"]),
        "",
      ].join("\n"), "utf8");
      const cache = new Database(join(agentDir, "models.db"));
      cache.run("CREATE TABLE model_cache (provider_id TEXT NOT NULL, updated_at INTEGER NOT NULL, models TEXT NOT NULL)");
      cache.run("INSERT INTO model_cache VALUES (?, ?, ?)", ["relay:openai-models-list-context-v10", 1, JSON.stringify([{ id: "alpha-1", name: "Alpha 1" }, { id: "beta-1", name: "Beta 1" }])]);
      cache.close();
      const memoryDir = join(tempRoot, "catalog-mem");
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempRoot, PI_CODING_AGENT_DIR: agentDir, BRUTEFORCE_SPEC_MEMORY_DIR: memoryDir };
      delete env.BRUTEFORCE_SPEC_FAKE_MODEL;

      const offered = ["fresh/alpha-1", "fresh/beta-1", "fresh/gamma-new", "relay-retry/alpha-1", "relay/alpha-1", "relay/beta-1"];
      const scan = await discoverBackendPricing("omp", env, { forceLive: true });
      expect(scan.models.map(model => model.id).sort()).toEqual(offered);
      // The endpoint's prices still reach the models omp can run.
      expect(scan.models.find(model => model.id === "relay-retry/alpha-1")?.inputPerMillion).toBe(1);

      // A snapshot saved by an earlier version lists the endpoint's models under the fixed provider too.
      const snapshotFile = join(memoryDir, "provider-catalog-snapshot-omp.json");
      const snapshot: { models: PricedModelInfo[] } = JSON.parse(await readFile(snapshotFile, "utf8"));
      const retry = snapshot.models.find(model => model.id === "relay-retry/alpha-1")!;
      snapshot.models.push({ ...retry, id: "relay-retry/beta-1", label: "beta-1" }, { ...retry, id: "relay/gamma-new", label: "gamma-new", provider: "relay" });
      await writeFile(snapshotFile, JSON.stringify(snapshot), "utf8");
      expect((await listBackendModels("omp", env)).models.map(model => model.id).sort()).toEqual(offered);
      expect((await discoverBackendPricing("omp", env)).models.map(model => model.id).sort()).toEqual(offered);
    } finally {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  });
  test("runAdaptiveModelBatch waits for sleeping retries and skips zombie retries after abort-provider", async () => {
    // Scenario A: item 0 sleeps on 429 while item 1 finishes immediately; batch must not resolve early.
    let settled = false;
    let postResolveCalls = 0;
    const calls = [0, 0];
    const batchA = await runAdaptiveModelBatch(
      ["a", "b"],
      async (item, idx) => {
        if (settled) postResolveCalls++;
        calls[idx] = (calls[idx] ?? 0) + 1;
        if (item === "a" && calls[idx] === 1) {
          return { kind: "rate-limited", retryAfterMs: 35 };
        }
        return { kind: "ok", value: `${item}-ok` };
      },
      { initialConcurrency: 2, retryDelayMs: 35 },
    );
    settled = true;
    expect(batchA.results).toEqual(["a-ok", "b-ok"]);
    expect(calls).toEqual([2, 1]);
    await Bun.sleep(60);
    expect(postResolveCalls).toBe(0);

    // Scenario B: item 0 sleeps on 429 while item 1 triggers abort-provider; item 0 must never retry.
    let settledB = false;
    let postAbortCalls = 0;
    const callsB = [0, 0];
    const batchB = await runAdaptiveModelBatch(
      ["a", "b"],
      async (item, idx) => {
        if (settledB) postAbortCalls++;
        callsB[idx] = (callsB[idx] ?? 0) + 1;
        if (item === "a") return { kind: "rate-limited", retryAfterMs: 35 };
        return { kind: "abort-provider" };
      },
      { initialConcurrency: 2, retryDelayMs: 35 },
    );
    settledB = true;
    expect(batchB.results).toEqual([undefined, undefined]);
    expect(callsB).toEqual([1, 1]);
    await Bun.sleep(60);
    expect(postAbortCalls).toBe(0);
  });

  test("headersForPricingUrl and live provider scanning never leak private relay API keys to cross-origin fallback endpoints", async () => {
    expect(headersForPricingUrl("http://127.0.0.1:4321/v1/models", "http://127.0.0.1:4321/v1", "secret")).toEqual({
      accept: "application/json",
      authorization: "Bearer secret",
    });
    expect(headersForPricingUrl("https://openrouter.ai/api/v1/models", "http://127.0.0.1:4321/v1", "secret")).toEqual({
      accept: "application/json",
    });
    expect(headersForPricingUrl("http://127.0.0.1:9999/v1/models", "http://127.0.0.1:4321/v1", "secret")).toEqual({
      accept: "application/json",
    });
    expect(headersForPricingUrl("https://openrouter.ai/api/v1/models", undefined, "secret")).toEqual({
      accept: "application/json",
    });

    const agentDir = join(tempRoot, "omp-agent-relay-auth");
    await mkdir(agentDir, { recursive: true });
    const relayBase = "http://127.0.0.1:43210/v1";
    await writeFile(
      join(agentDir, "models.yml"),
      [
        "providers:",
        "  openrouter:",
        `    baseUrl: ${relayBase}`,
        "    apiKey: private-relay-secret",
        "    models:",
        "      - id: demo-model",
        "        name: Demo Model",
        "",
      ].join("\n"),
      "utf8",
    );

    const seenRequests: { url: string; auth: string | undefined }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenRequests.push({ url, auth: headers.get("authorization") ?? undefined });
      if (url === `${relayBase}/models`) {
        return new Response(
          JSON.stringify({ data: [{ id: "demo-model", pricing: { prompt: "0.000001", completion: "0.000002" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const liveEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tempRoot,
        PI_CODING_AGENT_DIR: agentDir,
        BRUTEFORCE_SPEC_MEMORY_DIR: join(tempRoot, "relay-auth-mem"),
      };
      delete liveEnv.BRUTEFORCE_SPEC_FAKE_MODEL;

      await discoverBackendPricing("omp", liveEnv, { forceLive: true });
      const relayReq = seenRequests.find(r => r.url === `${relayBase}/models`);
      const publicFallbackReq = seenRequests.find(r => r.url === "https://openrouter.ai/api/v1/models");
      expect(relayReq?.auth).toBe("Bearer private-relay-secret");
      expect(publicFallbackReq).toBeDefined();
      expect(publicFallbackReq?.auth).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
