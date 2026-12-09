import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Thinking } from "../contracts.ts";
import { resolveMemoryDir } from "../memory.ts";
import { UNMUTATE_MODEL, type BackendName } from "../settings.ts";
import { backendDefaultModel } from "./index.ts";
import {
  formatContextWindow,
  listBackendModels,
  parseThinkingList,
  readDirectOmpCatalog,
  type BackendModelInfo,
  type RawOmpProviderEntry,
} from "./models.ts";
import { openaiConfig } from "./openai.ts";
import { exists, field } from "./process.ts";

export type PricingSource = "endpoint" | "harness-catalog" | "included" | "manual" | "unpriced-relay";

export type ModelRate = {
  /** USD per 1,000,000 input tokens. */
  inputPerMillion: number;
  /** USD per 1,000,000 output tokens. */
  outputPerMillion: number;
};

export type PricedModelInfo = {
  id: string;
  label: string;
  provider: string;
  detail?: string;
  thinking?: readonly Thinking[];
  hasPricing: boolean;
  pricingSource: PricingSource;
  inputPerMillion?: number;
  outputPerMillion?: number;
  /**
   * 0..100 rank assigned by `rankCatalogCapabilities` across the whole catalog: version within the
   * model's family, the model's standard price across providers, and reasoning depth. Listings of the
   * same model on different providers share the generation and price parts.
   */
  capabilityScore: number;
  /** Provider-independent model name, e.g. "6.2 astra gpt", shared by every listing of the same model. */
  modelGroup?: string;
  /** Batch endpoints can take hours to answer, so auto-selection skips them. */
  batchListing?: true;
};

export type UnpricedProviderInfo = {
  provider: string;
  modelCount: number;
  sampleModels: string[];
  reason: string;
};

export type ManualPricingMap = Record<string, ModelRate>;

export type CatalogModelDelta = {
  id: string;
  label: string;
  provider: string;
  inputPerMillion?: number;
  outputPerMillion?: number;
};

export type CatalogPriceDelta = {
  id: string;
  label: string;
  provider: string;
  prevInputPerMillion: number;
  prevOutputPerMillion: number;
  inputPerMillion: number;
  outputPerMillion: number;
};

export type ProviderConcurrencyStatus = {
  provider: string;
  initialConcurrency: number;
  settledConcurrency: number;
  halvings: number;
};

export type CatalogDiffSummary = {
  previousCheckedAt?: string;
  checkedAt: string;
  durationMs: number;
  totalProviders: number;
  totalModels: number;
  pricedModels: number;
  unpricedModels: number;
  addedModels: CatalogModelDelta[];
  removedModels: CatalogModelDelta[];
  priceChanges: CatalogPriceDelta[];
  newlyPricedModels: CatalogModelDelta[];
  rateLimitedProviders: ProviderConcurrencyStatus[];
};

export type BackendPricingCatalog = {
  backend: BackendName;
  status: "probing" | "ready";
  checkedAt: string;
  probedProviders: number;
  pricedModelCount: number;
  models: PricedModelInfo[];
  unpricedProviders: UnpricedProviderInfo[];
  overrides: ManualPricingMap;
  recheckDiff?: CatalogDiffSummary;
};

export type AdaptiveWorkerResult<R> =
  | { kind: "ok"; value: R }
  | { kind: "rate-limited"; retryAfterMs?: number }
  | { kind: "abort-provider" };

export type AdaptiveBatchResult<R> = {
  results: (R | undefined)[];
  initialConcurrency: number;
  settledConcurrency: number;
  halvings: number;
};

/**
 * Runs all items for a single provider in parallel starting at full burst (`items.length`),
 * cutting concurrency in half (`N -> floor(N/2) -> ... -> 1`) once per epoch whenever the provider
 * signals a rate limit (`429` / `rate-limited`), until it finds the exact concurrency ceiling that
 * succeeds without rate-limiting on that provider.
 */
export async function runAdaptiveModelBatch<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<AdaptiveWorkerResult<R>>,
  options?: {
    initialConcurrency?: number;
    retryDelayMs?: number;
    maxRetriesAtOne?: number;
  },
): Promise<AdaptiveBatchResult<R>> {
  if (items.length === 0) {
    return { results: [], initialConcurrency: 0, settledConcurrency: 0, halvings: 0 };
  }

  const initialLimit = Math.max(1, Math.min(items.length, options?.initialConcurrency ?? items.length));
  const baseRetryDelayMs = options?.retryDelayMs ?? 30;
  const maxRetriesAtOne = options?.maxRetriesAtOne ?? 2;

  let limit = initialLimit;
  let epoch = 0;
  let halvings = 0;
  let active = 0;
  let retrying = 0;
  let aborted = false;

  const results: (R | undefined)[] = Array.from({ length: items.length }, () => undefined);
  const attemptsAtOne = new Uint8Array(items.length);
  const queue: number[] = items.map((_, i) => i);

  await new Promise<void>(resolveAll => {
    let resolved = false;
    const finishIfDone = () => {
      if (resolved) return;
      if ((aborted || queue.length === 0) && active === 0 && retrying === 0) {
        resolved = true;
        resolveAll();
      }
    };

    const pump = () => {
      if (aborted) {
        queue.length = 0;
        finishIfDone();
        return;
      }
      while (active < limit && queue.length > 0 && !aborted) {
        const idx = queue.shift()!;
        const dispatchedEpoch = epoch;
        active++;

        void worker(items[idx]!, idx)
          .catch((): AdaptiveWorkerResult<R> => ({ kind: "ok", value: undefined as unknown as R }))
          .then(async outcome => {
            active--;
            if (outcome.kind === "abort-provider") {
              aborted = true;
              queue.length = 0;
              finishIfDone();
              return;
            }

            if (outcome.kind === "rate-limited") {
              if (aborted) {
                finishIfDone();
                return;
              }
              if (dispatchedEpoch === epoch && limit > 1) {
                epoch++;
                limit = Math.max(1, Math.floor(limit / 2));
                halvings++;
              } else if (limit === 1) {
                attemptsAtOne[idx] = (attemptsAtOne[idx] ?? 0) + 1;
                if ((attemptsAtOne[idx] ?? 0) > maxRetriesAtOne) {
                  pump();
                  finishIfDone();
                  return;
                }
              }
              const waitMs = Math.min(250, outcome.retryAfterMs ?? baseRetryDelayMs);
              retrying++;
              try {
                if (waitMs > 0) {
                  await delay(waitMs);
                }
              } finally {
                retrying--;
              }
              if (aborted) {
                finishIfDone();
                return;
              }
              queue.unshift(idx);
              pump();
              finishIfDone();
              return;
            }

            results[idx] = outcome.value;
            pump();
            finishIfDone();
          });
      }
      finishIfDone();
    };

    pump();
  });

  return {
    results,
    initialConcurrency: initialLimit,
    settledConcurrency: limit,
    halvings,
  };
}

/**
 * Known public model/pricing catalog endpoints by provider slug,
 * probed in parallel alongside any custom `baseUrl` configured in the user's harness.
 */
const KNOWN_PRICING_ENDPOINTS: Readonly<Record<string, readonly string[]>> = {
  openrouter: ["https://openrouter.ai/api/v1/models"],
  venice: ["https://api.venice.ai/api/v1/models"],
  nanogpt: ["https://nanogpt.com/api/v1/models", "https://nano-gpt.com/api/v1/models"],
  together: ["https://api.together.xyz/v1/models"],
  fireworks: ["https://api.fireworks.ai/inference/v1/models"],
  deepseek: ["https://api.deepseek.com/models", "https://api.deepseek.com/v1/models"],
  groq: ["https://api.groq.com/openai/v1/models"],
  mistral: ["https://api.mistral.ai/v1/models"],
  cerebras: ["https://api.cerebras.ai/v1/models"],
  xai: ["https://api.x.ai/v1/models"],
};

/** Published first-party rates ($ / 1M tokens) for official Anthropic & OpenAI CLI harnesses. */
const FIRST_PARTY_RATES: Readonly<Record<string, ModelRate>> = {
  opus: { inputPerMillion: 15, outputPerMillion: 75 },
  "claude-opus-4-6": { inputPerMillion: 15, outputPerMillion: 75 },
  "claude-opus-5-5": { inputPerMillion: 15, outputPerMillion: 75 },
  opusplan: { inputPerMillion: 6, outputPerMillion: 30 },
  sonnet: { inputPerMillion: 3, outputPerMillion: 15 },
  "claude-sonnet-4-6": { inputPerMillion: 3, outputPerMillion: 15 },
  haiku: { inputPerMillion: 0.8, outputPerMillion: 4 },
  "claude-haiku-4-5": { inputPerMillion: 0.8, outputPerMillion: 4 },
  "gpt-5.2-codex": { inputPerMillion: 1.5, outputPerMillion: 6 },
  "gpt-5.2": { inputPerMillion: 1.5, outputPerMillion: 6 },
  o3: { inputPerMillion: 2, outputPerMillion: 8 },
  "o4-mini": { inputPerMillion: 1.1, outputPerMillion: 4.4 },
};

let fileWriteSeq = 0;

function overridesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMemoryDir(env), "pricing-overrides.json");
}

function snapshotPath(backend: BackendName, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMemoryDir(env), `provider-catalog-snapshot-${backend}.json`);
}

type PersistedCatalogSnapshot = {
  backend: BackendName;
  checkedAt: string;
  probedProviders: number;
  models: PricedModelInfo[];
  providerConcurrencyLimits?: Record<string, number>;
  lastDiff?: CatalogDiffSummary;
};

const SNAPSHOT_FRESH_MS = 10 * 60 * 1_000;

async function loadCatalogSnapshot(
  backend: BackendName,
  env: NodeJS.ProcessEnv,
): Promise<PersistedCatalogSnapshot | undefined> {
  const path = snapshotPath(backend, env);
  if (!await exists(path)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as PersistedCatalogSnapshot;
    if (parsed && parsed.backend === backend && Array.isArray(parsed.models)) {
      return parsed;
    }
  } catch { /* ignore unreadable snapshot */ }
  return undefined;
}

async function saveCatalogSnapshot(
  snapshot: PersistedCatalogSnapshot,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const file = snapshotPath(snapshot.backend, env);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++fileWriteSeq}.tmp`;
  await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

export async function loadManualPricingOverrides(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ManualPricingMap> {
  try {
    const raw = await readFile(overridesPath(env), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ManualPricingMap = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const inp = Number(field(val, "inputPerMillion"));
      const outp = Number(field(val, "outputPerMillion"));
      if (Number.isFinite(inp) && inp >= 0 && Number.isFinite(outp) && outp >= 0) {
        out[key] = { inputPerMillion: inp, outputPerMillion: outp };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function saveManualPricingOverride(
  targetKey: string,
  rate: ModelRate | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ManualPricingMap> {
  const cleanKey = targetKey.trim();
  if (!cleanKey) throw new Error("targetKey is required.");
  const current = await loadManualPricingOverrides(env);
  if (rate === undefined) {
    delete current[cleanKey];
  } else {
    if (!Number.isFinite(rate.inputPerMillion) || rate.inputPerMillion < 0 || !Number.isFinite(rate.outputPerMillion) || rate.outputPerMillion < 0) {
      throw new Error("Input and output rates must be non-negative numbers ($ / 1M tokens).");
    }
    current[cleanKey] = {
      inputPerMillion: Number(rate.inputPerMillion.toFixed(6)),
      outputPerMillion: Number(rate.outputPerMillion.toFixed(6)),
    };
  }
  const file = overridesPath(env);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++fileWriteSeq}.tmp`;
  await writeFile(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  await rename(tmp, file);
  return current;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.trim().replace(/^\$/, "");
    if (!cleaned) return undefined;
    const num = Number(cleaned);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function scaleRateToMillion(raw: number, keyHint: string, unitHint?: string): number {
  if (raw === 0) return 0;
  const lowerKey = keyHint.toLowerCase();
  const lowerUnit = (unitHint ?? "").toLowerCase();
  if (lowerKey.includes("per_1k") || lowerKey.includes("per1k") || lowerUnit.includes("1k") || lowerUnit.includes("thousand")) {
    return raw * 1_000;
  }
  if (lowerKey.includes("per_token") || lowerUnit === "token" || lowerUnit === "tokens") {
    return raw * 1_000_000;
  }
  // Nothing costs under $0.002 per 1M tokens, so smaller values are per-token decimals (OpenRouter-style
  // `prompt`/`completion`) even when the payload's `unit` says "1M tokens" for its other fields.
  return raw < 0.002 ? raw * 1_000_000 : raw;
}

export function normalizeRawModelPricing(
  raw: unknown,
): { rate: ModelRate; included?: boolean } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pricingStatus = typeof obj.pricingStatus === "string" ? obj.pricingStatus.toLowerCase() : undefined;

  if (pricingStatus === "included") {
    return { rate: { inputPerMillion: 0, outputPerMillion: 0 }, included: true };
  }
  if (pricingStatus === "unknown") {
    return undefined;
  }

  const unitHint = typeof obj.unit === "string"
    ? obj.unit
    : typeof obj.currency_unit === "string"
      ? obj.currency_unit
      : undefined;

  const topLevelInKeys = [
    "input_cost_per_million_tokens",
    "input_cost_per_token",
    "prompt_cost_per_token",
    "input_price",
    "prompt_price",
  ];
  const topLevelOutKeys = [
    "output_cost_per_million_tokens",
    "output_cost_per_token",
    "completion_cost_per_token",
    "output_price",
    "completion_price",
  ];

  for (const inKey of topLevelInKeys) {
    const inVal = toFiniteNumber(obj[inKey]);
    if (inVal === undefined || inVal < 0) continue;
    for (const outKey of topLevelOutKeys) {
      const outVal = toFiniteNumber(obj[outKey]);
      if (outVal === undefined || outVal < 0) continue;
      return {
        rate: {
          inputPerMillion: Number(scaleRateToMillion(inVal, inKey, unitHint).toFixed(6)),
          outputPerMillion: Number(scaleRateToMillion(outVal, outKey, unitHint).toFixed(6)),
        },
      };
    }
  }

  for (const containerKey of ["pricing", "cost", "price", "rates", "token_prices", "model_pricing"]) {
    const sub = obj[containerKey];
    if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
    const subObj = sub as Record<string, unknown>;
    const subUnit = typeof subObj.unit === "string" ? subObj.unit : unitHint;

    const inCandidates = ["input", "prompt", "input_per_million", "prompt_per_million", "input_cost_per_token", "in", "read", "text_input"];
    const outCandidates = ["output", "completion", "output_per_million", "completion_per_million", "output_cost_per_token", "out", "write", "text_output"];

    let foundIn: { val: number; key: string } | undefined;
    let foundOut: { val: number; key: string } | undefined;

    for (const k of inCandidates) {
      const v = toFiniteNumber(subObj[k]);
      if (v !== undefined && v >= 0) {
        foundIn = { val: v, key: k };
        break;
      }
    }
    for (const k of outCandidates) {
      const v = toFiniteNumber(subObj[k]);
      if (v !== undefined && v >= 0) {
        foundOut = { val: v, key: k };
        break;
      }
    }

    if (foundIn && foundOut) {
      if (foundIn.val === 0 && foundOut.val === 0 && pricingStatus !== "fixed") {
        const idStr = String(obj.id ?? obj.selector ?? "");
        if (!/:free\b/i.test(idStr)) continue;
      }
      return {
        rate: {
          inputPerMillion: Number(scaleRateToMillion(foundIn.val, foundIn.key, subUnit).toFixed(6)),
          outputPerMillion: Number(scaleRateToMillion(foundOut.val, foundOut.key, subUnit).toFixed(6)),
        },
      };
    }
  }

  return undefined;
}

const SPEED_TOKENS: Readonly<Record<string, true>> = { fast: true, ultrafast: true, turbo: true, priority: true, batch: true };
const VENDOR_TOKENS: Readonly<Record<string, true>> = {
  openai: true, anthropic: true, google: true, meta: true, amazon: true, microsoft: true, xai: true, mistralai: true,
};
/** Lines that continue another family's numbering: OpenAI's o-series came before GPT-5, so o1–o4 rank as old GPT versions. */
const FAMILY_ALIASES: Readonly<Record<string, string>> = { o: "gpt", chatgpt: "gpt" };
const THINKING_WEIGHT: Readonly<Record<Thinking, number>> = { max: 1, xhigh: 0.85, high: 0.7, medium: 0.5, low: 0.5 };
const PRICE_FLOOR = 0.05;
const PRICE_CEILING = 60;

type Lineage = { family: string; version: number | undefined };

/** Tokens of the display name without provider/region notes like "(Venice)" or "(US)". Bare ids keep only their last path part. */
const nameTokens = (model: PricedModelInfo): string[] => {
  const name = model.label.includes("/") && !/\s/.test(model.label) ? model.label.slice(model.label.lastIndexOf("/") + 1) : model.label;
  return name.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[~_/:,]+|-/g, " ").split(/\s+/).filter(Boolean);
};

/** "6.2" -> 6.2 and "5.10" -> 5.10, so minor versions order correctly within a major version. */
const versionValue = (text: string): number => {
  const [major = "0", minor = ""] = text.split(".");
  return Number(major) + (minor ? Number(minor) / (minor.length === 1 ? 10 : 100) : 0);
};

/** Family and version from a name: "GPT-6.2 Astra" -> gpt 6.2, "Claude 4.1 Opus" -> claude 4.1, "o3 Pro" -> gpt 3. Sizes like "70B" are not versions. */
const lineageOf = (tokens: readonly string[]): Lineage | undefined => {
  const meaningful = tokens.filter(token => !Object.hasOwn(VENDOR_TOKENS, token));
  const headMatch = meaningful[0] ? /^([a-z]+)(\d{1,2}(?:\.\d{1,2})?)?$/.exec(meaningful[0]) : null;
  if (!headMatch) return undefined;
  const base = headMatch[1]!;
  const family = Object.hasOwn(FAMILY_ALIASES, base) ? FAMILY_ALIASES[base]! : base;
  if (headMatch[2]) return { family, version: versionValue(headMatch[2]) };
  for (const token of meaningful.slice(1)) {
    const match = /^[a-z]?(\d{1,2}(?:\.\d{1,2})?)([a-z]?)$/.exec(token);
    if (match && !(match[2] && "bkm".includes(match[2]))) return { family, version: versionValue(match[1]!) };
  }
  return { family, version: undefined };
};

const listingBlendedPrice = (model: PricedModelInfo): number | undefined => {
  if (!model.hasPricing || model.inputPerMillion === undefined || model.outputPerMillion === undefined) return undefined;
  return model.inputPerMillion * 0.7 + model.outputPerMillion * 0.3;
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** Newest version in a family scores 1 and each older major version halves it; families with under 3 versions lean to neutral. */
const generationScore = (lineage: Lineage | undefined, versionsByFamily: ReadonlyMap<string, ReadonlySet<number>>): number => {
  if (!lineage || lineage.version === undefined) return 0.5;
  const versions = versionsByFamily.get(lineage.family);
  if (!versions?.size) return 0.5;
  const newest = Math.max(...versions);
  const confidence = Math.min(1, versions.size / 3);
  return confidence * 0.5 ** (newest - lineage.version) + (1 - confidence) * 0.5;
};

/** Log scale from $0.05 to $60 per 1M blended tokens. */
const priceScore = (blended: number | undefined): number => {
  if (blended === undefined) return 0.4;
  const span = Math.log10(PRICE_CEILING) - Math.log10(PRICE_FLOOR);
  return Math.min(1, Math.max(0, (Math.log10(Math.max(blended, PRICE_FLOOR)) - Math.log10(PRICE_FLOOR)) / span));
};

const thinkingScore = (thinking: readonly Thinking[] | undefined): number => {
  return thinking?.length ? Math.max(...thinking.map(level => THINKING_WEIGHT[level])) : 0.3;
};

/**
 * Ranks every listing from catalog data instead of a hand-kept list of model names, so new releases
 * rank correctly the day they appear: 45% generation (the newest version in a family, e.g. GPT-6.2
 * over GPT-5.5), 45% the model's standard price (median across providers, so discount relays and
 * "fast" surcharges do not move it), 10% reasoning depth of the listing.
 */
export function rankCatalogCapabilities(models: readonly PricedModelInfo[]): PricedModelInfo[] {
  const facts = models.map(model => {
    const tokens = nameTokens(model);
    return {
      model,
      group: tokens.filter(token => !Object.hasOwn(SPEED_TOKENS, token)).sort().join(" ") || model.id.toLowerCase(),
      lineage: lineageOf(tokens),
      batch: /:batch\b/i.test(model.id) || /\(batch\)/i.test(model.label),
    };
  });

  const pricesByGroup = new Map<string, number[]>();
  const versionsByFamily = new Map<string, Set<number>>();
  for (const fact of facts) {
    const blended = listingBlendedPrice(fact.model);
    if (blended !== undefined && blended > 0 && !fact.batch) {
      pricesByGroup.set(fact.group, [...(pricesByGroup.get(fact.group) ?? []), blended]);
    }
    if (fact.lineage?.version !== undefined) {
      const versions = versionsByFamily.get(fact.lineage.family) ?? new Set<number>();
      versions.add(fact.lineage.version);
      versionsByFamily.set(fact.lineage.family, versions);
    }
  }
  const groupPrice = new Map([...pricesByGroup].map(([group, prices]) => [group, median(prices)] as const));

  return facts.map(fact => {
    const score = 0.45 * generationScore(fact.lineage, versionsByFamily)
      + 0.45 * priceScore(groupPrice.get(fact.group))
      + 0.1 * thinkingScore(fact.model.thinking);
    return {
      ...fact.model,
      modelGroup: fact.group,
      ...(fact.batch ? { batchListing: true as const } : {}),
      capabilityScore: Math.round(score * 100),
    };
  });
}

export function computeCatalogDiff(
  previous: readonly PricedModelInfo[] | undefined,
  current: readonly PricedModelInfo[],
  meta: {
    previousCheckedAt?: string;
    checkedAt: string;
    durationMs: number;
    rateLimitedProviders: ProviderConcurrencyStatus[];
  },
): CatalogDiffSummary {
  const totalProviders = new Set(current.map(m => m.provider)).size;
  const pricedModels = current.filter(m => m.hasPricing).length;
  const unpricedModels = current.length - pricedModels;

  if (!previous) {
    return {
      checkedAt: meta.checkedAt,
      durationMs: meta.durationMs,
      totalProviders,
      totalModels: current.length,
      pricedModels,
      unpricedModels,
      addedModels: [],
      removedModels: [],
      priceChanges: [],
      newlyPricedModels: [],
      rateLimitedProviders: meta.rateLimitedProviders,
    };
  }

  const prevById = new Map<string, PricedModelInfo>();
  for (const m of previous) prevById.set(m.id, m);

  const currById = new Map<string, PricedModelInfo>();
  for (const m of current) currById.set(m.id, m);

  const addedModels: CatalogModelDelta[] = [];
  const removedModels: CatalogModelDelta[] = [];
  const priceChanges: CatalogPriceDelta[] = [];
  const newlyPricedModels: CatalogModelDelta[] = [];

  for (const curr of current) {
    const prev = prevById.get(curr.id);
    if (!prev) {
      addedModels.push({
        id: curr.id,
        label: curr.label,
        provider: curr.provider,
        ...(curr.inputPerMillion !== undefined ? { inputPerMillion: curr.inputPerMillion } : {}),
        ...(curr.outputPerMillion !== undefined ? { outputPerMillion: curr.outputPerMillion } : {}),
      });
      continue;
    }

    if (!prev.hasPricing && curr.hasPricing && curr.inputPerMillion !== undefined && curr.outputPerMillion !== undefined) {
      newlyPricedModels.push({
        id: curr.id,
        label: curr.label,
        provider: curr.provider,
        inputPerMillion: curr.inputPerMillion,
        outputPerMillion: curr.outputPerMillion,
      });
      continue;
    }

    if (
      prev.hasPricing
      && curr.hasPricing
      && prev.inputPerMillion !== undefined
      && prev.outputPerMillion !== undefined
      && curr.inputPerMillion !== undefined
      && curr.outputPerMillion !== undefined
      && (Math.abs(prev.inputPerMillion - curr.inputPerMillion) > 1e-6 || Math.abs(prev.outputPerMillion - curr.outputPerMillion) > 1e-6)
    ) {
      priceChanges.push({
        id: curr.id,
        label: curr.label,
        provider: curr.provider,
        prevInputPerMillion: prev.inputPerMillion,
        prevOutputPerMillion: prev.outputPerMillion,
        inputPerMillion: curr.inputPerMillion,
        outputPerMillion: curr.outputPerMillion,
      });
    }
  }

  for (const prev of previous) {
    if (!currById.has(prev.id)) {
      removedModels.push({
        id: prev.id,
        label: prev.label,
        provider: prev.provider,
        ...(prev.inputPerMillion !== undefined ? { inputPerMillion: prev.inputPerMillion } : {}),
        ...(prev.outputPerMillion !== undefined ? { outputPerMillion: prev.outputPerMillion } : {}),
      });
    }
  }

  return {
    ...(meta.previousCheckedAt ? { previousCheckedAt: meta.previousCheckedAt } : {}),
    checkedAt: meta.checkedAt,
    durationMs: meta.durationMs,
    totalProviders,
    totalModels: current.length,
    pricedModels,
    unpricedModels,
    addedModels,
    removedModels,
    priceChanges,
    newlyPricedModels,
    rateLimitedProviders: meta.rateLimitedProviders,
  };
}

type ConfiguredProviderEndpoint = {
  provider: string;
  baseUrl?: string;
  urls: string[];
  apiKey?: string;
};

function buildProviderEndpoints(
  ymlProviders: readonly RawOmpProviderEntry[],
  configuredProviders: ReadonlySet<string>,
): ConfiguredProviderEndpoint[] {
  const byProvider = new Map<string, ConfiguredProviderEndpoint>();

  for (const [slug, urls] of Object.entries(KNOWN_PRICING_ENDPOINTS)) {
    if (configuredProviders.size === 0 || configuredProviders.has(slug)) {
      byProvider.set(slug, { provider: slug, urls: [...urls] });
    }
  }

  for (const entry of ymlProviders) {
    const knownUrls = KNOWN_PRICING_ENDPOINTS[entry.provider.toLowerCase()] ?? [];
    const urls: string[] = [...knownUrls];
    if (entry.baseUrl && (entry.baseUrl.startsWith("http://") || entry.baseUrl.startsWith("https://"))) {
      urls.unshift(`${entry.baseUrl}/models`, `${entry.baseUrl}/pricing`);
    }
    if (urls.length > 0 || entry.baseUrl) {
      byProvider.set(entry.provider, {
        provider: entry.provider,
        ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
        urls: [...new Set(urls)],
        ...(entry.apiKey ? { apiKey: entry.apiKey } : {}),
      });
    }
  }

  return [...byProvider.values()];
}

type LiveDiscoveredModel = {
  id: string;
  rawId: string;
  label: string;
  provider: string;
  detail?: string;
  thinking?: Thinking[];
  rate?: ModelRate;
  included?: boolean;
};

type LiveProviderScanOutcome = {
  provider: string;
  /** False when no catalog endpoint answered (timeout, outage), so missing models are not reported as removed. */
  responded: boolean;
  models: LiveDiscoveredModel[];
  /** Rates keyed by the provider's own lower-cased model id; callers qualify them with the provider name. */
  ratesByRawId: Map<string, { rate: ModelRate; included?: boolean }>;
  concurrencyStatus?: ProviderConcurrencyStatus;
};

/** "provider/model" key for a provider-local id, matching catalog ids that already carry the prefix. */
const qualifiedRateKey = (provider: string, rawId: string): string => {
  const prefix = `${provider.toLowerCase()}/`;
  const lower = rawId.toLowerCase();
  return lower.startsWith(prefix) ? lower : `${prefix}${lower}`;
};

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const secs = Number(headerVal.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(250, Math.round(secs * 1_000));
  return undefined;
}

function parseUrlOrigin(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return undefined;
  }
}

/** Sends the configured Bearer key only to URLs matching the provider's own `baseUrl` origin. */
export function headersForPricingUrl(
  url: string,
  baseUrl: string | undefined,
  apiKey: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (!apiKey) return headers;
  const baseOrigin = parseUrlOrigin(baseUrl);
  const urlOrigin = parseUrlOrigin(url);
  if (baseOrigin && urlOrigin && baseOrigin === urlOrigin) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

/**
 * Probes one provider completely in parallel:
 * 1. Fetches catalog/pricing endpoints (`/models`, `/pricing`) concurrently to discover all live models + bulk rates.
 * 2. For any models still missing pricing on a provider with a `baseUrl`, probes `/models/<id>` in parallel all at once
 *    via `runAdaptiveModelBatch`, cutting concurrency in half on any `429` rate limit until the provider's ceiling is found!
 */
async function scanSingleProviderLive(
  endpoint: ConfiguredProviderEndpoint,
  knownRawIdsForProvider: readonly string[],
  savedConcurrencyLimit?: number,
): Promise<LiveProviderScanOutcome> {
  const models: LiveDiscoveredModel[] = [];
  const ratesByRawId = new Map<string, { rate: ModelRate; included?: boolean }>();
  const responses = await Promise.allSettled(
    endpoint.urls.slice(0, 3).map(async url => {
      const res = await fetch(url, {
        headers: headersForPricingUrl(url, endpoint.baseUrl, endpoint.apiKey),
        signal: AbortSignal.timeout(2_200),
      });
      if (!res.ok) return undefined;
      return (await res.json()) as unknown;
    }),
  );

  const seenRawIds = new Set<string>();

  for (const settled of responses) {
    if (settled.status !== "fulfilled" || !settled.value) continue;
    const payload = settled.value;
    const items: unknown[] = Array.isArray(payload)
      ? payload
      : Array.isArray(field(payload, "data"))
        ? (field(payload, "data") as unknown[])
        : Array.isArray(field(payload, "models"))
          ? (field(payload, "models") as unknown[])
          : payload && typeof payload === "object"
            ? Object.entries(payload as Record<string, unknown>)
                .map(([k, v]) => (v && typeof v === "object" ? { id: k, ...(v as Record<string, unknown>) } : null))
                .filter(Boolean)
            : [];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rawId = typeof field(item, "id") === "string"
        ? String(field(item, "id")).trim()
        : typeof field(item, "model") === "string"
          ? String(field(item, "model")).trim()
          : "";
      if (!rawId) continue;

      const fullId = rawId.startsWith(`${endpoint.provider}/`) ? rawId : `${endpoint.provider}/${rawId}`;
      if (fullId === UNMUTATE_MODEL) continue;

      const labelRaw = typeof field(item, "name") === "string" && String(field(item, "name")).trim()
        ? String(field(item, "name")).trim()
        : rawId;
      const ctx = formatContextWindow(field(item, "context_length") ?? field(item, "contextWindow"));
      const thinking = parseThinkingList(field(item, "thinking") ?? field(item, "supported_reasoning_levels"));
      const normalized = normalizeRawModelPricing(item);

      if (normalized) {
        ratesByRawId.set(rawId.toLowerCase(), normalized);
      }

      if (!seenRawIds.has(rawId)) {
        seenRawIds.add(rawId);
        models.push({
          id: fullId,
          rawId,
          label: labelRaw,
          provider: endpoint.provider,
          ...(ctx ? { detail: ctx } : {}),
          ...(thinking ? { thinking } : {}),
          ...(normalized ? { rate: normalized.rate, ...(normalized.included ? { included: true } : {}) } : {}),
        });
      }
    }
  }

  // Parallel per-model detail/pricing check for models on this provider that still lack pricing!
  let concurrencyStatus: ProviderConcurrencyStatus | undefined;
  if (endpoint.baseUrl && (endpoint.baseUrl.startsWith("http://") || endpoint.baseUrl.startsWith("https://"))) {
    const candidateRawIds = [
      ...new Set([
        ...models.filter(m => !m.rate).map(m => m.rawId),
        ...knownRawIdsForProvider.filter(rawId => !ratesByRawId.has(rawId.toLowerCase())),
      ]),
    ].slice(0, 128);

    if (candidateRawIds.length > 0) {
      const startLimit = savedConcurrencyLimit
        ? Math.max(1, Math.min(candidateRawIds.length, savedConcurrencyLimit))
        : Math.min(candidateRawIds.length, 64);

      // Probe 1 canary first if > 4 unpriced models so providers whose `/models/:id` route returns 404 or lacks pricing finish in ~100ms!
      let proceedAll = true;
      if (candidateRawIds.length > 4) {
        try {
          const canaryId = candidateRawIds[0]!;
          const canaryUrl = `${endpoint.baseUrl}/models/${encodeURIComponent(canaryId)}`;
          const canaryRes = await fetch(canaryUrl, {
            headers: headersForPricingUrl(canaryUrl, endpoint.baseUrl, endpoint.apiKey),
            signal: AbortSignal.timeout(1_200),
          });
          if (canaryRes.status === 404 || canaryRes.status === 401 || canaryRes.status === 403 || canaryRes.status === 405) {
            proceedAll = false;
          } else if (canaryRes.ok) {
            const canaryJson = (await canaryRes.json()) as unknown;
            const canaryNorm = normalizeRawModelPricing(canaryJson);
            if (!canaryNorm) {
              // Provider's /models/:id route doesn't expose pricing fields either — skip redundant calls.
              proceedAll = false;
            } else {
              ratesByRawId.set(canaryId.toLowerCase(), canaryNorm);
            }
          }
        } catch {
          proceedAll = false;
        }
      }

      if (proceedAll) {
        const batch = await runAdaptiveModelBatch(
          candidateRawIds,
          async (rawId): Promise<AdaptiveWorkerResult<{ rawId: string; norm: { rate: ModelRate; included?: boolean } } | undefined>> => {
            try {
              const detailUrl = `${endpoint.baseUrl}/models/${encodeURIComponent(rawId)}`;
              const res = await fetch(detailUrl, {
                headers: headersForPricingUrl(detailUrl, endpoint.baseUrl, endpoint.apiKey),
                signal: AbortSignal.timeout(1_400),
              });
              if (res.status === 429) {
                return { kind: "rate-limited", retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")) };
              }
              if (res.status === 404 || res.status === 401 || res.status === 403 || res.status === 405) {
                return { kind: "abort-provider" };
              }
              if (!res.ok) return { kind: "ok", value: undefined };
              const data = (await res.json()) as unknown;
              const norm = normalizeRawModelPricing(data);
              return { kind: "ok", value: norm ? { rawId, norm } : undefined };
            } catch {
              return { kind: "ok", value: undefined };
            }
          },
          { initialConcurrency: startLimit, retryDelayMs: 35 },
        );

        for (const hit of batch.results) {
          if (!hit) continue;
          ratesByRawId.set(hit.rawId.toLowerCase(), hit.norm);
        }

        if (batch.halvings > 0) {
          concurrencyStatus = {
            provider: endpoint.provider,
            initialConcurrency: batch.initialConcurrency,
            settledConcurrency: batch.settledConcurrency,
            halvings: batch.halvings,
          };
        }
      }
    }
  }

  return {
    provider: endpoint.provider,
    responded: responses.some(settled => settled.status === "fulfilled" && settled.value !== undefined),
    models,
    ratesByRawId,
    ...(concurrencyStatus ? { concurrencyStatus } : {}),
  };
}

function fakePricingCatalog(backend: BackendName, overrides: ManualPricingMap): BackendPricingCatalog {
  const models: PricedModelInfo[] = backend === "omp"
    ? [
        {
          id: "anthropic/claude-opus-4-6",
          label: "Claude Opus 4.6",
          provider: "anthropic",
          thinking: ["low", "medium", "high", "xhigh", "max"],
          hasPricing: true,
          pricingSource: "harness-catalog",
          inputPerMillion: 15,
          outputPerMillion: 75,
          capabilityScore: 95,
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
          capabilityScore: 86,
        },
        {
          id: "google-vertex/gemini-3-pro",
          label: "Gemini 3 Pro",
          provider: "google-vertex",
          thinking: ["low", "medium", "high"],
          hasPricing: true,
          pricingSource: "endpoint",
          inputPerMillion: 0.3,
          outputPerMillion: 1.2,
          capabilityScore: 74,
        },
        {
          id: "custom-relay/mystery-v1",
          label: "Mystery Relay Model",
          provider: "custom-relay",
          thinking: ["low", "medium", "high"],
          hasPricing: false,
          pricingSource: "unpriced-relay",
          capabilityScore: 55,
        },
      ]
    : [
        {
          id: backend === "claude" ? "opus" : "gpt-5.2",
          label: backend === "claude" ? "Claude Opus" : "GPT-5.2",
          provider: backend,
          thinking: ["low", "medium", "high", "xhigh", "max"],
          hasPricing: true,
          pricingSource: "harness-catalog",
          inputPerMillion: 5,
          outputPerMillion: 20,
          capabilityScore: 90,
        },
      ];

  const catalog = applyOverridesToCatalog(backend, models, 2, overrides);
  return {
    ...catalog,
    recheckDiff: computeCatalogDiff(undefined, catalog.models, {
      checkedAt: catalog.checkedAt,
      durationMs: 4,
      rateLimitedProviders: [],
    }),
  };
}

function applyOverridesToCatalog(
  backend: BackendName,
  baseModels: readonly PricedModelInfo[],
  probedProviders: number,
  overrides: ManualPricingMap,
  checkedAt = new Date().toISOString(),
  recheckDiff?: CatalogDiffSummary,
): BackendPricingCatalog {
  const overridden: PricedModelInfo[] = baseModels
    .filter(m => m.id !== UNMUTATE_MODEL)
    .map(model => {
      const modelOverride = overrides[model.id] ?? overrides[`${model.provider}:*`];
      if (modelOverride) {
        return {
          ...model,
          hasPricing: true,
          pricingSource: "manual",
          inputPerMillion: modelOverride.inputPerMillion,
          outputPerMillion: modelOverride.outputPerMillion,
        };
      }
      return model;
    });
  const models = rankCatalogCapabilities(overridden);

  const unpricedByProvider = new Map<string, string[]>();
  for (const model of models) {
    if (!model.hasPricing) {
      const list = unpricedByProvider.get(model.provider) ?? [];
      list.push(model.id);
      unpricedByProvider.set(model.provider, list);
    }
  }

  const unpricedProviders: UnpricedProviderInfo[] = [...unpricedByProvider.entries()]
    .map(([provider, ids]) => ({
      provider,
      modelCount: ids.length,
      sampleModels: ids.slice(0, 4),
      reason: "No pricing endpoint or verified cost metadata — excluded from auto-selection as a likely relay unless you set manual pricing.",
    }))
    .sort((a, b) => b.modelCount - a.modelCount || a.provider.localeCompare(b.provider));

  return {
    backend,
    status: "ready",
    checkedAt,
    probedProviders,
    pricedModelCount: models.filter(m => m.hasPricing).length,
    models,
    unpricedProviders,
    overrides,
    ...(recheckDiff ? { recheckDiff } : {}),
  };
}

export async function discoverBackendPricing(
  backend: BackendName,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    /** Re-scan every provider over the network even when a fresh snapshot exists. */
    forceLive?: boolean;
    /** Reuse the last snapshot at any age (after saving a manual price), so no network scan runs. */
    preferSnapshot?: boolean;
  },
): Promise<BackendPricingCatalog> {
  const startMs = performance.now();
  const overrides = await loadManualPricingOverrides(env);
  if (env.BRUTEFORCE_SPEC_FAKE_MODEL) {
    return fakePricingCatalog(backend, overrides);
  }

  const prevSnapshot = await loadCatalogSnapshot(backend, env);
  const snapshotAgeMs = prevSnapshot ? Date.now() - Date.parse(prevSnapshot.checkedAt) : Number.POSITIVE_INFINITY;
  const snapshotUsable = Boolean(options?.preferSnapshot) || (snapshotAgeMs >= 0 && snapshotAgeMs < SNAPSHOT_FRESH_MS);

  // Fast instant path (< 90ms): merge the persisted snapshot with the local harness catalog + manual overrides.
  if (!options?.forceLive && prevSnapshot && snapshotUsable && prevSnapshot.models.length > 0) {
    const localModels = await listBackendModels(backend, env);
    const byId = new Map<string, PricedModelInfo>();
    const runnable = new Set(localModels.models.map(model => model.id));
    for (const sm of prevSnapshot.models) {
      // The local catalog already holds every snapshot model omp can run; one it leaves out is only on a provider's endpoint list.
      if (backend === "omp" && !runnable.has(sm.id)) continue;
      byId.set(sm.id, sm);
    }
    for (const lm of localModels.models) {
      if (byId.has(lm.id)) continue;
      const provider = lm.provider ?? (lm.id.includes("/") ? lm.id.slice(0, lm.id.indexOf("/")) : backend);
      const hasLocalRate = lm.hasPricing && lm.inputPerMillion !== undefined && lm.outputPerMillion !== undefined;
      const rate = hasLocalRate ? { inputPerMillion: lm.inputPerMillion!, outputPerMillion: lm.outputPerMillion! } : undefined;
      byId.set(lm.id, {
        id: lm.id,
        label: lm.label,
        provider,
        ...(lm.detail ? { detail: lm.detail } : {}),
        ...(lm.thinking ? { thinking: lm.thinking } : {}),
        hasPricing: Boolean(rate),
        pricingSource: rate ? (rate.inputPerMillion === 0 && rate.outputPerMillion === 0 ? "included" : "harness-catalog") : "unpriced-relay",
        ...(rate ? { inputPerMillion: rate.inputPerMillion, outputPerMillion: rate.outputPerMillion } : {}),
        capabilityScore: 0,
      });
    }
    const mergedList = [...byId.values()];
    return applyOverridesToCatalog(
      backend,
      mergedList,
      prevSnapshot.probedProviders,
      overrides,
      prevSnapshot.checkedAt,
      prevSnapshot.lastDiff,
    );
  }

  // Full parallel live scan across ALL providers and per-provider models simultaneously!
  const catalogRates = new Map<string, { rate: ModelRate; source: PricingSource }>();
  const modelMap = new Map<string, BackendModelInfo>();
  const rateLimitedProviders: ProviderConcurrencyStatus[] = [];
  const nextConcurrencyLimits: Record<string, number> = { ...(prevSnapshot?.providerConcurrencyLimits ?? {}) };
  let probedProviders = 0;
  /** Providers probed live that did not answer; their previous listings are kept instead of being reported as removed. */
  const silentProviders = new Set<string>();

  if (backend === "omp") {
    const defaultModelRaw = await backendDefaultModel("omp", env);
    const defaultModel = defaultModelRaw === UNMUTATE_MODEL ? undefined : defaultModelRaw;
    const direct = await readDirectOmpCatalog(env, defaultModel, { skipSnapshot: true });

    const unpricedRawIdsByProvider = new Map<string, string[]>();

    for (const rec of direct.models) {
      modelMap.set(rec.info.id, rec.info);
      const norm = normalizeRawModelPricing(rec.rawItem);
      if (norm) {
        catalogRates.set(rec.info.id.toLowerCase(), {
          rate: norm.rate,
          source: norm.included ? "included" : "harness-catalog",
        });
      } else if (rec.info.hasPricing && rec.info.inputPerMillion !== undefined && rec.info.outputPerMillion !== undefined) {
        catalogRates.set(rec.info.id.toLowerCase(), {
          rate: { inputPerMillion: rec.info.inputPerMillion, outputPerMillion: rec.info.outputPerMillion },
          source: "harness-catalog",
        });
      } else if (rec.info.provider) {
        const rawId = rec.info.id.startsWith(`${rec.info.provider}/`)
          ? rec.info.id.slice(rec.info.provider.length + 1)
          : rec.info.id;
        const list = unpricedRawIdsByProvider.get(rec.info.provider) ?? [];
        list.push(rawId);
        unpricedRawIdsByProvider.set(rec.info.provider, list);
      }
    }

    const endpoints = buildProviderEndpoints(direct.ymlProviders, direct.configuredProviders);
    probedProviders = endpoints.length;

    // Launch ALL providers in parallel simultaneously!
    const liveOutcomes = await Promise.all(
      endpoints.map(ep =>
        scanSingleProviderLive(
          ep,
          unpricedRawIdsByProvider.get(ep.provider) ?? [],
          prevSnapshot?.providerConcurrencyLimits?.[ep.provider],
        ),
      ),
    );

    for (const outcome of liveOutcomes) {
      if (!outcome.responded) silentProviders.add(outcome.provider);
      if (outcome.concurrencyStatus) {
        rateLimitedProviders.push(outcome.concurrencyStatus);
        nextConcurrencyLimits[outcome.provider] = outcome.concurrencyStatus.settledConcurrency;
      }
      for (const [rawKey, norm] of outcome.ratesByRawId) {
        catalogRates.set(qualifiedRateKey(outcome.provider, rawKey), {
          rate: norm.rate,
          source: norm.included ? "included" : "endpoint",
        });
      }
      // Add the models the provider's /models endpoint lists, where omp's own catalog does not already decide what exists.
      if (!direct.offersListed(outcome.provider)) continue;
      for (const liveModel of outcome.models) {
        const existing = modelMap.get(liveModel.id);
        if (!existing) {
          const roles = direct.rolesByModel.get(liveModel.id) ?? [];
          const shortId = liveModel.rawId !== liveModel.label ? liveModel.rawId : undefined;
          const aliases = [...roles, ...(shortId ? [shortId] : [])];
          modelMap.set(liveModel.id, {
            id: liveModel.id,
            label: liveModel.label,
            provider: liveModel.provider,
            ...(aliases.length ? { aliases } : {}),
            ...(liveModel.detail ? { detail: liveModel.detail } : {}),
            ...(liveModel.thinking ? { thinking: liveModel.thinking } : {}),
          });
        }
      }
    }
  } else {
    const baseCatalog = await listBackendModels(backend, env);
    for (const item of baseCatalog.models) {
      modelMap.set(item.id, item);
    }
    if (backend === "openai") {
      const cfg = openaiConfig(env);
      probedProviders = 1;
      const outcome = await scanSingleProviderLive(
        {
          provider: "openai",
          baseUrl: cfg.baseUrl.replace(/\/+$/, ""),
          urls: [`${cfg.baseUrl.replace(/\/+$/, "")}/models`, `${cfg.baseUrl.replace(/\/+$/, "")}/pricing`],
          ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
        },
        baseCatalog.models.map(m => m.id),
        prevSnapshot?.providerConcurrencyLimits?.openai,
      );
      if (!outcome.responded) silentProviders.add("openai");
      if (outcome.concurrencyStatus) {
        rateLimitedProviders.push(outcome.concurrencyStatus);
        nextConcurrencyLimits.openai = outcome.concurrencyStatus.settledConcurrency;
      }
      for (const [rawKey, norm] of outcome.ratesByRawId) {
        // One provider only, so bare ids from the local catalog can match without colliding.
        const entry = { rate: norm.rate, source: norm.included ? "included" as const : "endpoint" as const };
        catalogRates.set(rawKey, entry);
        catalogRates.set(qualifiedRateKey("openai", rawKey), entry);
      }
      for (const liveModel of outcome.models) {
        if (!modelMap.has(liveModel.id)) {
          modelMap.set(liveModel.id, {
            id: liveModel.id,
            label: liveModel.label,
            provider: "openai",
            ...(liveModel.detail ? { detail: liveModel.detail } : {}),
            ...(liveModel.thinking ? { thinking: liveModel.thinking } : {}),
          });
        }
      }
    } else {
      probedProviders = 1;
      for (const [key, rate] of Object.entries(FIRST_PARTY_RATES)) {
        catalogRates.set(key.toLowerCase(), { rate, source: "harness-catalog" });
      }
    }
  }

  const baseModels: PricedModelInfo[] = [...modelMap.values()]
    .filter(item => item.id !== UNMUTATE_MODEL)
    .map(item => {
      const provider = item.provider ?? (item.id.includes("/") ? item.id.slice(0, item.id.indexOf("/")) : backend);
      const shortId = item.id.includes("/") ? item.id.slice(item.id.indexOf("/") + 1) : item.id;
      const hit = catalogRates.get(item.id.toLowerCase()) ?? catalogRates.get(`${provider}/${shortId}`.toLowerCase());

      if (hit) {
        return {
          id: item.id,
          label: item.label,
          provider,
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.thinking ? { thinking: item.thinking } : {}),
          hasPricing: true,
          pricingSource: hit.source,
          inputPerMillion: hit.rate.inputPerMillion,
          outputPerMillion: hit.rate.outputPerMillion,
          capabilityScore: 0,
        };
      }

      const firstParty = (provider === "anthropic" || provider === "openai" || provider === "codex")
        ? FIRST_PARTY_RATES[shortId.toLowerCase()]
        : undefined;
      if (firstParty) {
        return {
          id: item.id,
          label: item.label,
          provider,
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.thinking ? { thinking: item.thinking } : {}),
          hasPricing: true,
          pricingSource: "harness-catalog",
          inputPerMillion: firstParty.inputPerMillion,
          outputPerMillion: firstParty.outputPerMillion,
          capabilityScore: 0,
        };
      }

      return {
        id: item.id,
        label: item.label,
        provider,
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.thinking ? { thinking: item.thinking } : {}),
        hasPricing: false,
        pricingSource: "unpriced-relay",
        capabilityScore: 0,
      };
    });
  const carriedOver = (prevSnapshot?.models ?? []).filter(model => silentProviders.has(model.provider) && !modelMap.has(model.id));
  baseModels.push(...carriedOver);

  const checkedAt = new Date().toISOString();
  const withOverrides = applyOverridesToCatalog(backend, baseModels, probedProviders, overrides, checkedAt);
  const durationMs = Math.max(1, Math.round(performance.now() - startMs));

  const prevComparable = prevSnapshot
    ? applyOverridesToCatalog(backend, prevSnapshot.models, prevSnapshot.probedProviders, overrides, prevSnapshot.checkedAt).models
    : undefined;

  const diff = computeCatalogDiff(prevComparable, withOverrides.models, {
    ...(prevSnapshot?.checkedAt ? { previousCheckedAt: prevSnapshot.checkedAt } : {}),
    checkedAt,
    durationMs,
    rateLimitedProviders,
  });

  await saveCatalogSnapshot(
    {
      backend,
      checkedAt,
      probedProviders,
      models: baseModels,
      providerConcurrencyLimits: nextConcurrencyLimits,
      lastDiff: diff,
    },
    env,
  ).catch(() => {});

  return {
    ...withOverrides,
    recheckDiff: diff,
  };
}
