import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AUTO_SELECT_PROFILES, STAGE_CONTROL_KEYS, type AutoSelectProfile, type StageControlKey, type StrategyPickTarget } from "../contracts.ts";
import { atomicWriteJson, resolveMemoryDir } from "../memory.ts";
import type { BackendName } from "../settings.ts";

/** Models the user picked after applying a strategy; applying that strategy again reuses them. */
export type RememberedStrategyPicks = {
  stages: Partial<Record<StrategyPickTarget, string>>;
  /** Per-agent slot models by stage; "" keeps a slot on the stage model. */
  slots: Partial<Record<StageControlKey, string[]>>;
};

/** Providers and exact model ids the user turned off: hidden from model pickers and skipped by auto-selection. */
export type ModelExclusions = {
  providers: string[];
  models: string[];
};

export type BackendModelPrefs = {
  exclusions: ModelExclusions;
  strategyPicks: Partial<Record<AutoSelectProfile, RememberedStrategyPicks>>;
};

/** Exclusions are global (they name providers and model ids); remembered picks are per harness because model ids differ. */
type ModelPrefsFile = {
  exclusions: ModelExclusions;
  strategyPicks: Partial<Record<BackendName, Partial<Record<AutoSelectProfile, RememberedStrategyPicks>>>>;
};

export type ExclusionChange =
  | { kind: "provider" | "model"; key: string; excluded: boolean }
  | { kind: "reset" };

export type StrategyPickChange = {
  profile: AutoSelectProfile;
  target: StrategyPickTarget;
  /** Set for a per-agent slot of a stage target. */
  slotIndex?: number;
  /** Empty or missing forgets the remembered pick. */
  modelId?: string;
};

const MAX_KEY_LENGTH = 300;
const MAX_SLOTS = 64;
const PROFILE_SET: Readonly<Record<string, true>> = Object.fromEntries(AUTO_SELECT_PROFILES.map(profile => [profile, true]));
const STAGE_SET: Readonly<Record<string, true>> = Object.fromEntries(STAGE_CONTROL_KEYS.map(stage => [stage, true]));

const prefsPath = (env: NodeJS.ProcessEnv): string => join(resolveMemoryDir(env), "model-prefs.json");

const stringList = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim()))];
};

const sanitizePicks = (raw: unknown): RememberedStrategyPicks => {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const stages: Partial<Record<StrategyPickTarget, string>> = {};
  const rawStages = record.stages && typeof record.stages === "object" ? (record.stages as Record<string, unknown>) : {};
  for (const [target, modelId] of Object.entries(rawStages)) {
    if ((target === "default" || Object.hasOwn(STAGE_SET, target)) && typeof modelId === "string" && modelId.trim()) {
      stages[target as StrategyPickTarget] = modelId.trim();
    }
  }
  const slots: Partial<Record<StageControlKey, string[]>> = {};
  const rawSlots = record.slots && typeof record.slots === "object" ? (record.slots as Record<string, unknown>) : {};
  for (const [stage, list] of Object.entries(rawSlots)) {
    if (!Object.hasOwn(STAGE_SET, stage) || !Array.isArray(list)) continue;
    const cleaned = list.slice(0, MAX_SLOTS).map(item => (typeof item === "string" ? item.trim() : ""));
    if (cleaned.some(Boolean)) slots[stage as StageControlKey] = cleaned;
  }
  return { stages, slots };
};

const sanitizeProfileMap = (raw: unknown): Partial<Record<AutoSelectProfile, RememberedStrategyPicks>> => {
  const out: Partial<Record<AutoSelectProfile, RememberedStrategyPicks>> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [profile, picks] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.hasOwn(PROFILE_SET, profile)) out[profile as AutoSelectProfile] = sanitizePicks(picks);
  }
  return out;
};

async function loadPrefsFile(env: NodeJS.ProcessEnv): Promise<ModelPrefsFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(prefsPath(env), "utf8"));
  } catch {
    return { exclusions: { providers: [], models: [] }, strategyPicks: {} };
  }
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const exclusions = record.exclusions && typeof record.exclusions === "object" ? (record.exclusions as Record<string, unknown>) : {};
  const strategyPicks: ModelPrefsFile["strategyPicks"] = {};
  if (record.strategyPicks && typeof record.strategyPicks === "object") {
    for (const [backend, profiles] of Object.entries(record.strategyPicks as Record<string, unknown>)) {
      strategyPicks[backend as BackendName] = sanitizeProfileMap(profiles);
    }
  }
  return {
    exclusions: { providers: stringList(exclusions.providers), models: stringList(exclusions.models) },
    strategyPicks,
  };
}

const viewFor = (file: ModelPrefsFile, backend: BackendName): BackendModelPrefs => ({
  exclusions: file.exclusions,
  strategyPicks: file.strategyPicks[backend] ?? {},
});

export async function loadModelPrefs(backend: BackendName, env: NodeJS.ProcessEnv = process.env): Promise<BackendModelPrefs> {
  return viewFor(await loadPrefsFile(env), backend);
}

/** Turns a provider or exact model id off (or back on), or turns everything back on with `reset`. */
export async function applyExclusionChange(
  change: ExclusionChange,
  backend: BackendName,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BackendModelPrefs> {
  const file = await loadPrefsFile(env);
  if (change.kind === "reset") {
    file.exclusions = { providers: [], models: [] };
  } else {
    const key = change.key.trim();
    if (!key || key.length > MAX_KEY_LENGTH) throw new Error("An exclusion needs a provider name or model id.");
    const listName = change.kind === "provider" ? "providers" : "models";
    const without = file.exclusions[listName].filter(item => item !== key);
    file.exclusions[listName] = change.excluded ? [...without, key].sort() : without;
  }
  await atomicWriteJson(prefsPath(env), file);
  return viewFor(file, backend);
}

/** Remembers (or forgets) the model a strategy should use for one stage, agent slot, or the Default model. */
export async function applyStrategyPickChange(
  change: StrategyPickChange,
  backend: BackendName,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BackendModelPrefs> {
  if (!Object.hasOwn(PROFILE_SET, change.profile)) throw new Error(`Unknown strategy: ${change.profile}.`);
  const isStage = Object.hasOwn(STAGE_SET, change.target);
  if (change.target !== "default" && !isStage) throw new Error(`Unknown stage: ${change.target}.`);
  const slotIndex = change.slotIndex;
  if (slotIndex !== undefined && (!isStage || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= MAX_SLOTS)) {
    throw new Error("slotIndex must be a whole number for a stage with parallel agents.");
  }
  const modelId = change.modelId?.trim() ?? "";
  if (modelId.length > MAX_KEY_LENGTH) throw new Error("Model id is too long.");

  const file = await loadPrefsFile(env);
  const profiles = file.strategyPicks[backend] ?? {};
  const picks = profiles[change.profile] ?? { stages: {}, slots: {} };

  if (slotIndex === undefined) {
    if (modelId) picks.stages[change.target] = modelId;
    else delete picks.stages[change.target];
  } else {
    const stage = change.target as StageControlKey;
    const slots = [...(picks.slots[stage] ?? [])];
    while (slots.length <= slotIndex) slots.push("");
    slots[slotIndex] = modelId;
    while (slots.length && !slots[slots.length - 1]) slots.pop();
    if (slots.length) picks.slots[stage] = slots;
    else delete picks.slots[stage];
  }

  profiles[change.profile] = picks;
  file.strategyPicks[backend] = profiles;
  await atomicWriteJson(prefsPath(env), file);
  return viewFor(file, backend);
}
