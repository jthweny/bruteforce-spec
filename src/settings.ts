import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { MAX_ROUND_WIDTH, MIN_ROUND_WIDTH, roundWidth } from "./round-width.ts";

export const BACKENDS = ["omp", "claude", "codex", "openai"] as const;

/**
 * Un-mutate (--no-hedge) always runs on this model, whatever --model says. Kept here so CLI and MCP
 * surfaces can scrub it while the dashboard shows it.
 */
export const UNMUTATE_MODEL = "silkcompute/deepseek-v4.1-flash-1017-uncensored";
export type BackendName = (typeof BACKENDS)[number];

export interface Settings {
  /** Which agent CLI or endpoint runs the model calls. Resolved and locked when a run starts. */
  backend?: BackendName;
  model?: string;
  /** Soft cap on the run's active time, like "3h". No new round or angle check starts once it would be passed; the finish always runs. */
  timeLimit?: string;
  judgeModel?: string;
  reviewModel?: string;
  /** Model for the finishing steps: compress, coverage check, patch, and the fresh review unless --review-model is set. The one model a resume may change. */
  finishModel?: string;
  seedModels: string[];
  blindSeeds: number;
  lenses: string[];
  angleCritics: number;
  maxAngleChecks: number;
  /**
   * Percent of the best blind seeds asked back after the first judge for a contrarian approach (at least the
   * winner while above 0). 0 turns the loopback off. Absent on runs made before the loopback existed, which skip it.
   */
  loopbackTop?: number;
  /** Requests sent at once in each challenge round; their notes are then merged into the champion. Auto: roundWidth(). */
  seedsPerRound: number;
  judgeVotes: number;
  quietRounds: number;
  maxRounds: number;
  maxCalls: number;
  callTimeout: string;
  parallel: number;
  maxPromptChars: number;
  noAsk: boolean;
  noReview: boolean;
  noSearch: boolean;
  /** Un-mutate idea.md before any step reads it. Named no-hedge on the CLI and MCP surfaces. */
  noHedge: boolean;
  /** Scan the current repository with a read-only agent to attach relevant context files automatically. */
  autoScan: boolean;
  /** Optional instructions telling the context scanner specifically what to look for. */
  scanPrompt?: string;
  context: string[];
  out: string;
}

/** The automatic call budget: room for every round at full width plus its merge, and the stages around them. */
export function autoMaxCalls(seedsPerRound: number, maxRounds: number): number {
  return 30 + maxRounds * (seedsPerRound + 1);
}

/** Values for runs without a time limit; loadSettings derives seedsPerRound, parallel and maxCalls when none is set. */
export const DEFAULTS: Settings = {
  seedModels: [], blindSeeds: 5, lenses: ["plain", "plain", "plain", "simplest", "bend"],
  angleCritics: 3, maxAngleChecks: 3, loopbackTop: 15, seedsPerRound: MIN_ROUND_WIDTH, judgeVotes: 3,
  quietRounds: 3, maxRounds: 10, maxCalls: autoMaxCalls(MIN_ROUND_WIDTH, 10), callTimeout: "45m", parallel: MIN_ROUND_WIDTH,
  maxPromptChars: 1_000_000, noAsk: false, noReview: false, noSearch: false, noHedge: false, autoScan: false,
  context: [], out: "./specs",
};
export const RESUME_LIMITS = ["maxRounds", "maxCalls", "callTimeout", "parallel", "timeLimit", "maxPromptChars", "finishModel"] as const;
const keys: Record<string, true> = Object.fromEntries([...Object.keys(DEFAULTS), "backend", "model", "judgeModel", "reviewModel", "finishModel", "timeLimit", "scanPrompt"].map(key => [key, true]));
const arrayKeys: Record<string, true> = { seedModels: true, lenses: true, context: true };
const boolKeys: Record<string, true> = { noAsk: true, noReview: true, noSearch: true, noHedge: true, autoScan: true };
const stringKeys: Record<string, true> = { backend: true, model: true, judgeModel: true, reviewModel: true, finishModel: true, callTimeout: true, timeLimit: true, scanPrompt: true, out: true };

export function durationMs(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}. Use seconds, 30s, 45m or 1h.`);
  const factors: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  const result = Number(match[1]) * factors[match[2] ?? "s"]!;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 2_147_483_647) throw new Error(`Duration out of range: ${value}`);
  return result;
}

export function normalizeOptions(input: Record<string, unknown>): Partial<Settings> {
  const result: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(input)) {
    const key = rawKey.replace(/^--/, "").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    if (!Object.hasOwn(keys, key)) throw new Error(`Unknown setting: ${rawKey}`);
    if (Object.hasOwn(arrayKeys, key)) {
      const values = typeof value === "string" ? value.split(",") : value;
      if (!Array.isArray(values) || values.some(v => typeof v !== "string" || !v.trim())) throw new Error(`${rawKey} must be a list of nonempty strings.`);
      result[key] = values.map((v: string) => v.trim());
    } else if (Object.hasOwn(boolKeys, key)) {
      if (typeof value !== "boolean") throw new Error(`${rawKey} must be true or false.`);
      result[key] = value;
    } else if (Object.hasOwn(stringKeys, key)) {
      if (typeof value !== "string" || !value.trim()) throw new Error(`${rawKey} must be a nonempty string.`);
      result[key] = value;
    } else {
      const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
      if (typeof number !== "number" || !Number.isSafeInteger(number)) throw new Error(`${rawKey} must be an integer.`);
      result[key] = number;
    }
  }
  return result as Partial<Settings>;
}

export function validateSettings(settings: Settings): Settings {
  for (const key of ["blindSeeds", "angleCritics", "seedsPerRound", "judgeVotes", "quietRounds", "maxCalls", "parallel", "maxPromptChars"] as const) {
    if (settings[key] < 1) throw new Error(`${key} must be positive.`);
  }
  if (settings.blindSeeds < 3) throw new Error("At least three blind seeds are required.");
  if (settings.blindSeeds > 26) throw new Error("At most 26 blind seeds are supported (Approach A through Z).");
  if (settings.maxRounds < 0 || settings.maxAngleChecks < 0) throw new Error("Round and angle-check limits cannot be negative.");
  if (settings.loopbackTop !== undefined && (settings.loopbackTop < 0 || settings.loopbackTop > 100)) throw new Error("loopbackTop is a percent from 0 to 100.");
  if (settings.seedsPerRound > MAX_ROUND_WIDTH) throw new Error(`At most ${MAX_ROUND_WIDTH} requests per challenge round (--seeds-per-round).`);
  if (!settings.lenses.length || settings.lenses.some(lens => !["plain", "simplest", "bend"].includes(lens))) throw new Error("Lenses must be plain, simplest or bend.");
  if (settings.backend !== undefined && !(BACKENDS as readonly string[]).includes(settings.backend)) throw new Error(`Unknown backend: ${settings.backend}. Use ${BACKENDS.join(", ")}.`);
  durationMs(settings.callTimeout);
  if (settings.timeLimit !== undefined) durationMs(settings.timeLimit);
  const models = new Set([settings.model ?? "", settings.judgeModel ?? settings.model ?? "", ...(settings.noReview ? [] : [settings.reviewModel ?? settings.finishModel ?? settings.model ?? ""]), ...(settings.finishModel ? [settings.finishModel] : []), ...settings.seedModels, ...(settings.noHedge ? [UNMUTATE_MODEL] : [])]);
  const minimum = models.size + 1 + Number(settings.autoScan) + Number(settings.noHedge) + settings.blindSeeds + settings.judgeVotes + (settings.maxAngleChecks ? settings.angleCritics : 0) + 3 + Number(!settings.noReview);
  if (settings.maxCalls < minimum) throw new Error(`maxCalls must be at least ${minimum} for these settings, including thinking probes and a finishing reserve.`);
  return settings;
}

async function config(path: string): Promise<Partial<Settings>> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error(`Invalid JSON in ${path}`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${path} must contain a JSON object.`);
  const parsed = normalizeOptions(data as Record<string, unknown>);
  // Paths in either config are relative to that config, not the invoking shell.
  const base = resolve(path, "..");
  if (parsed.out) parsed.out = resolve(base, parsed.out);
  if (parsed.context) parsed.context = parsed.context.map(file => resolve(base, file));
  return parsed;
}

export async function loadSettings(overrides: Record<string, unknown>, cwd = process.cwd(), home = homedir()): Promise<Settings> {
  const [global, project] = await Promise.all([config(resolve(home, "bruteforce-spec.json")), config(resolve(cwd, "bruteforce-spec.json"))]);
  const flags = normalizeOptions(overrides);
  const given = { ...global, ...project, ...flags };
  const merged: Settings = { ...DEFAULTS, ...given };
  if (merged.scanPrompt?.trim()) merged.autoScan = true;
  merged.seedsPerRound = given.seedsPerRound ?? roundWidth(merged.timeLimit ? durationMs(merged.timeLimit) / 60_000 : undefined);
  merged.parallel = given.parallel ?? merged.seedsPerRound;
  merged.maxCalls = given.maxCalls ?? autoMaxCalls(merged.seedsPerRound, merged.maxRounds);
  const settings = validateSettings(merged);
  settings.out = resolve(cwd, settings.out);
  settings.context = settings.context.map(file => resolve(cwd, file));
  return settings;
}

export function resumeSettings(settings: Settings, overrides: Record<string, unknown>): Settings {
  const changes = normalizeOptions(overrides);
  for (const key of Object.keys(changes)) {
    // Runs made before backends and models were saved have neither, and used whatever default each call found.
    // Such a run may name its model once, on resume; any later run keeps the model it started with.
    if (key === "model" && settings.model === undefined && settings.backend === undefined) continue;
    if (!(RESUME_LIMITS as readonly string[]).includes(key)) throw new Error(`Settings are locked. On resume only ${RESUME_LIMITS.join(", ")} may change.`);
  }
  return validateSettings({ ...settings, ...changes });
}
