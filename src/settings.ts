import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { autoMaxCalls, autoMaxCallsFor, minimumCalls } from "./call-budget.ts";
import { MAX_ROUND_WIDTH, MIN_ROUND_WIDTH, roundWidth } from "./round-width.ts";
import { STAGE_CONTROL_KEYS, THINKING_LEVELS_ORDER, type StageControlKey, type Thinking } from "./contracts.ts";
import type { MemoryCheckMode, MemoryReviewMode, MemorySelectionMode } from "./memory.ts";
import { mimicGuidePathProblem } from "./mimic-guide-input.ts";
import { MAX_MIMIC_PAGES, mimicUrlProblem } from "./mimic-url.ts";
import { PROPOSAL_SIZES, type ProposalSize } from "./taste.ts";
export const BACKENDS = ["omp", "claude", "codex", "openai"] as const;

/**
 * Un-mutate (--no-hedge) always runs on this model, whatever --model says. Kept here so CLI and MCP
 * surfaces can scrub it while the dashboard shows it.
 */
export const UNMUTATE_MODEL = "uberllm/abliteration-ai/abliteration-abliterated-model-large-v2";
export type BackendName = (typeof BACKENDS)[number];

export interface Settings {
  /** Which agent CLI or endpoint runs the model calls. Resolved and locked when a run starts. */
  backend?: BackendName;
  model?: string;
  /** Default thinking level when a stage does not set its own; absent probes max -> xhigh -> high. */
  thinking?: Thinking;
  /** Per-stage thinking level overrides. */
  stageThinking: Partial<Record<StageControlKey, Thinking>>;
  /** Per-stage concurrent call caps ("at once" limit inside that stage). */
  stageParallel: Partial<Record<StageControlKey, number>>;
  /** Per-stage model or per-agent model rotation list (1 model = shared, N models = agent i uses slot i % N). */
  stageModels: Partial<Record<StageControlKey, string[]>>;
  /** Soft cap on the run's active time, like "3h". No new round or angle check starts once it would be passed; the finish always runs. */
  timeLimit?: string;
  judgeModel?: string;
  reviewModel?: string;
  /** Model for the finishing calls; remaining stage models may also be changed on resume. */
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
  /**
   * Minimum combined web_search + web_fetch requests each post-seeding web-research call must run.
   * 0 turns the stage off. Absent on runs made before web research existed, which skip it.
   */
  webResearchMin?: number;
  /** Explicit number of parallel web-research calls; absent means half the blind seeds made (at least 1). 0 turns it off. */
  webResearchCalls?: number;
  /** Thinking level for post-seeding web-research calls (default "low"). */
  webResearchThinking?: Thinking;
  /** Requests sent at once in each challenge round; their notes are then merged into the champion. Auto: roundWidth(). */
  seedsPerRound: number;
  judgeVotes: number;
  quietRounds: number;
  maxRounds: number;
  maxCalls: number;
  callTimeout: string;
  parallel: number;
  maxPromptChars: number;
  /**
   * Fewest thinking tokens a model must spend before it starts its answer; absent or 0 means no minimum.
   * Held only against models that send thinking to count, and never against calls that edit files.
   */
  minThinkingTokens?: number;
  noAsk: boolean;
  /**
   * The pause after the intent step becomes a brainstorm in batches: after each batch the user either starts
   * planning or chats more (`run --chat-more`), and the model plays back, lays out approaches and asks again.
   */
  brainstorm: boolean;
  noReview: boolean;
  noSearch: boolean;
  /** Un-mutate idea.md before any step reads it. Named no-hedge on the CLI and MCP surfaces. */
  noHedge: boolean;
  /** Scan the current repository with a read-only agent to attach relevant context files automatically. */
  autoScan: boolean;
  /** Optional instructions telling the context scanner specifically what to look for. */
  scanPrompt?: string;
  /** Run parallel personality scouts to synthesize a bounded AGENTS.md Codebase Map. */
  deepScan: boolean;
  /** Number of parallel scouts in --deep-scan (default 4). */
  scoutSeeds: number;
  /** Sync the merged Codebase Map section into <repoDir>/AGENTS.md. */
  syncAgents: boolean;
  /** Portfolio 5S/5M/5L proposal & approval mode. */
  propose: boolean;
  /** Bypass the deliberative rounds: one quick-spec call writes spec.md straight from the brief and context. */
  quickSpec: boolean;
  /**
   * Research instead of a spec: blind research briefs, web research in layers, judges that rate the findings and
   * one call that writes research-report.md. No spec is written and nothing is built.
   */
  researchOnly: boolean;
  /** Web-research layers in a research-only run: each later layer verifies and fills gaps in the ones before it. */
  researchLayers?: number;
  /** Path of a finished spec this run takes as its spec.md instead of planning one, so it goes straight to item review and the build. */
  specFrom?: string;
  /** Size tiers eligible for unattended taste-judge auto-approval. */
  autoApprove: ProposalSize[];
  /** Cap on proposals auto-approved per run. */
  maxApprove: number;
  /** Run worktree slice implementation & merge after the spec finishes. */
  build: boolean;
  /** Most worktree coding agents building at once; absent means --parallel, and it never exceeds it. */
  buildAgents?: number;
  /** Shell command to verify built changes in the integration worktree. */
  verifyCmd?: string;
  /** Optional E2E shell command run after verifyCmd. */
  e2eCmd?: string;
  /** Mute terminal BEL notifications on pause/finish. */
  noBell: boolean;
  /** Enable owner preference memory injection and curation for this run. */
  memory: boolean;
  /** How memories are chosen when `memory` is true. */
  memoryMode: MemorySelectionMode;
  /** Category IDs injected when `memoryMode === "categories"`. */
  memoryCategories: string[];
  /** How contradictions between memory and the current prompt are checked. */
  memoryCheck: MemoryCheckMode;
  /** Whether new memory updates stage for manual diff approval or auto-apply. */
  memoryReview: MemoryReviewMode;
  /** Ask post-run "Never again" feedback when the run finishes. */
  neverAgain: boolean;
  /** Learn from human item-approval reasons during `--propose`. */
  learnProposals: boolean;
  context: string[];
  mimicUrl?: string;
  mimicGuide?: string;
  /** Capture --mimic-url through the Browserbase sign-in the user saved for that site. Chosen per start, never inherited. */
  mimicSignedIn?: boolean;
  /** Most pages captured from --mimic-url by following its sitemap and same-site links; 1 keeps the one page given. */
  mimicPages?: number;
  out: string;
}

export { activeModelKeys, autoMaxCalls, autoMaxCallsFor, minimumCalls } from "./call-budget.ts";

/** Web-research layers a research-only run does unless --research-layers says otherwise, and the most it accepts. */
export const DEFAULT_RESEARCH_LAYERS = 2;
export const MAX_RESEARCH_LAYERS = 4;
/** Values for runs without a time limit; loadSettings derives seedsPerRound, parallel and maxCalls when none is set. */
export const DEFAULTS: Settings = {
  seedModels: [], blindSeeds: 5, lenses: ["plain", "plain", "plain", "simplest", "bend"],
  angleCritics: 3, maxAngleChecks: 3, loopbackTop: 15, webResearchMin: 15, webResearchThinking: "low", seedsPerRound: MIN_ROUND_WIDTH, judgeVotes: 3,
  maxPromptChars: 1_000_000, quietRounds: 3, maxRounds: 10, maxCalls: autoMaxCalls(MIN_ROUND_WIDTH, 10), callTimeout: "45m", parallel: MIN_ROUND_WIDTH, noAsk: false, brainstorm: false, noReview: false, noSearch: false, noHedge: false, autoScan: false,
  deepScan: false, scoutSeeds: 4, syncAgents: false, propose: false, learnProposals: true, quickSpec: false, researchOnly: false, autoApprove: [], maxApprove: 3, build: false, noBell: false,
  memory: false, memoryMode: "categories", memoryCategories: ["general", "ui", "architecture", "project"], memoryCheck: "confirm", memoryReview: "manual", neverAgain: false,
  stageThinking: {}, stageParallel: {}, stageModels: {},
  context: [], out: "./specs",
};
export const RESUME_LIMITS = ["maxRounds", "maxCalls", "callTimeout", "parallel", "timeLimit", "maxPromptChars", "finishModel"] as const;
const keys: Record<string, true> = Object.fromEntries([...Object.keys(DEFAULTS), "backend", "model", "thinking", "judgeModel", "reviewModel", "finishModel", "timeLimit", "scanPrompt", "mimicUrl", "mimicGuide", "mimicSignedIn", "mimicPages", "minThinkingTokens", "researchLayers", "specFrom", "webResearchCalls", "verifyCmd", "e2eCmd", "buildAgents"].map(key => [key, true]));
const arrayKeys: Record<string, true> = { seedModels: true, lenses: true, context: true, autoApprove: true, memoryCategories: true };
const boolKeys: Record<string, true> = { noAsk: true, brainstorm: true, noReview: true, noSearch: true, noHedge: true, autoScan: true, deepScan: true, syncAgents: true, propose: true, learnProposals: true, quickSpec: true, researchOnly: true, build: true, noBell: true, memory: true, neverAgain: true, mimicSignedIn: true };
const stringKeys: Record<string, true> = { backend: true, model: true, thinking: true, judgeModel: true, reviewModel: true, finishModel: true, callTimeout: true, timeLimit: true, scanPrompt: true, verifyCmd: true, e2eCmd: true, webResearchThinking: true, memoryMode: true, memoryCheck: true, memoryReview: true, specFrom: true, out: true };
const stageKeySet: Record<string, true> = Object.fromEntries(STAGE_CONTROL_KEYS.map(key => [key, true]));
const thinkingKeySet: Record<string, true> = Object.fromEntries(THINKING_LEVELS_ORDER.map(level => [level, true]));

export function parseStagePairs(rawKey: string, value: unknown): [StageControlKey, unknown][] {
  if (typeof value === "string") {
    if (!value.trim()) return [];
    return value.split(",").map(item => item.trim()).filter(Boolean).map(entry => {
      const eq = entry.indexOf("=");
      if (eq <= 0) throw new Error(`${rawKey} entries must look like stage=value (got "${entry}").`);
      const stage = entry.slice(0, eq).trim();
      if (!Object.hasOwn(stageKeySet, stage)) throw new Error(`Unknown stage "${stage}" in ${rawKey}. Use ${STAGE_CONTROL_KEYS.join(", ")}.`);
      return [stage as StageControlKey, entry.slice(eq + 1).trim()];
    });
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value).map(([stage, entry]) => {
      if (!Object.hasOwn(stageKeySet, stage)) throw new Error(`Unknown stage "${stage}" in ${rawKey}. Use ${STAGE_CONTROL_KEYS.join(", ")}.`);
      return [stage as StageControlKey, entry];
    });
  }
  throw new Error(`${rawKey} must be stage=value,... or an object.`);
}

export function durationMs(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}. Use seconds, 30s, 45m or 1h.`);
  const factors: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  const result = Number(match[1]) * factors[match[2] ?? "s"]!;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 2_147_483_647) throw new Error(`Duration out of range: ${value}`);
  return result;
}

const normalizeMimicGuide = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("--mimic-guide must be a project-relative .md or .txt file path.");
  const problem = mimicGuidePathProblem(value);
  if (problem) throw new Error(problem);
  return value.trim();
};

type InheritedMimicSource = "public-url" | "none";

export function normalizeOptions(input: Record<string, unknown>, inheritedMimic?: InheritedMimicSource): Partial<Settings> {
  const result: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(input)) {
    const key = rawKey.replace(/^--/, "").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    // A walkthrough or a signed-in capture must be selected for this start. Neither brings a configured website along.
    if (inheritedMimic !== undefined && (key === "mimicGuide" || key === "mimicSignedIn" || (inheritedMimic === "none" && key === "mimicUrl"))) continue;
    if (!Object.hasOwn(keys, key)) throw new Error(`Unknown setting: ${rawKey}`);
    if (Object.hasOwn(arrayKeys, key)) {
      if (typeof value === "string" && !value.trim() && (key === "seedModels" || key === "autoApprove" || key === "context")) {
        result[key] = [];
      } else {
        const values = typeof value === "string" ? value.split(",") : value;
        if (!Array.isArray(values) || values.some(v => typeof v !== "string" || !v.trim())) throw new Error(`${rawKey} must be a list of nonempty strings.`);
        result[key] = values.map((v: string) => v.trim());
      }
    } else if (key === "stageThinking") {
      const map: Partial<Record<StageControlKey, Thinking>> = {};
      for (const [stage, entry] of parseStagePairs(rawKey, value)) {
        if (typeof entry !== "string" || !Object.hasOwn(thinkingKeySet, entry)) throw new Error(`${rawKey} for ${stage} must be ${THINKING_LEVELS_ORDER.join(", ")}.`);
        map[stage] = entry as Thinking;
      }
      result[key] = map;
    } else if (key === "stageParallel") {
      const map: Partial<Record<StageControlKey, number>> = {};
      for (const [stage, entry] of parseStagePairs(rawKey, value)) {
        const number = typeof entry === "string" && /^\d+$/.test(entry) ? Number(entry) : entry;
        if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new Error(`${rawKey} for ${stage} must be a positive whole number.`);
        map[stage] = number;
      }
      result[key] = map;
    } else if (key === "stageModels") {
      const map: Partial<Record<StageControlKey, string[]>> = {};
      for (const [stage, entry] of parseStagePairs(rawKey, value)) {
        const items = typeof entry === "string" ? entry.split("|") : Array.isArray(entry) ? entry : undefined;
        if (!items || !items.length || items.some(item => typeof item !== "string" || !item.trim())) throw new Error(`${rawKey} for ${stage} must list one or more |-separated models.`);
        map[stage] = items.map((item: string) => item.trim());
      }
      result[key] = map;
    } else if (Object.hasOwn(boolKeys, key)) {
      if (typeof value !== "boolean") throw new Error(`${rawKey} must be true or false.`);
      result[key] = value;
    } else if (key === "mimicUrl") {
      if (typeof value !== "string") throw new Error("--mimic-url must be a public website URL.");
      const problem = mimicUrlProblem(value);
      if (problem) throw new Error(problem);
      result[key] = value.trim();
    } else if (key === "mimicGuide") {
      result[key] = normalizeMimicGuide(value);
    } else if (Object.hasOwn(stringKeys, key)) {
      if (typeof value !== "string" || (!value.trim() && !["verifyCmd", "e2eCmd", "model", "judgeModel", "reviewModel", "finishModel", "scanPrompt"].includes(key))) throw new Error(`${rawKey} must be a nonempty string.`);
      result[key] = key !== "out" && !value.trim() ? undefined : value;
    } else {
      const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
      if (typeof number !== "number" || !Number.isSafeInteger(number)) throw new Error(`${rawKey} must be an integer.`);
      result[key] = number;
    }
  }
  return result as Partial<Settings>;
}

export function validateSettings(settings: Settings): Settings {
  if (settings.mimicGuide !== undefined) {
    const mimicGuide = normalizeMimicGuide(settings.mimicGuide);
    if (!settings.noSearch || mimicGuide !== settings.mimicGuide) settings = { ...settings, mimicGuide, noSearch: true };
  }
  if (settings.mimicSignedIn && !settings.mimicUrl) throw new Error("--mimic-signed-in needs --mimic-url: it captures that page with your saved sign-in.");
  if (settings.mimicPages !== undefined && (settings.mimicPages < 1 || settings.mimicPages > MAX_MIMIC_PAGES)) throw new Error(`--mimic-pages must be from 1 to ${MAX_MIMIC_PAGES}.`);
  if (settings.minThinkingTokens !== undefined && (!Number.isSafeInteger(settings.minThinkingTokens) || settings.minThinkingTokens < 0)) throw new Error("--min-thinking-tokens must be a whole number, 0 or more.");
  if (settings.researchLayers !== undefined && (!Number.isSafeInteger(settings.researchLayers) || settings.researchLayers < 1 || settings.researchLayers > MAX_RESEARCH_LAYERS)) throw new Error(`--research-layers must be a whole number from 1 to ${MAX_RESEARCH_LAYERS}.`);
  if (settings.researchOnly) {
    const clash = settings.build ? "--build" : settings.propose ? "--propose" : settings.quickSpec ? "--quick-spec" : undefined;
    if (clash) throw new Error(`--research-only ends at research-report.md: it writes no spec and builds nothing, so it cannot run with ${clash}.`);
    if (settings.noSearch || settings.webResearchMin === 0 || settings.webResearchCalls === 0) throw new Error("--research-only needs web research: remove --no-search and keep --web-research-min and --web-research-calls above 0.");
    if (settings.backend === "openai") throw new Error("--research-only needs a backend with web search (omp, claude or codex); the openai backend has none.");
  }
  if (settings.specFrom !== undefined) {
    if (!settings.specFrom.trim()) throw new Error("--spec-from needs the path of a spec file.");
    const clash = settings.researchOnly ? "--research-only" : settings.quickSpec ? "--quick-spec" : undefined;
    if (clash) throw new Error(`--spec-from takes an existing spec as this run's spec.md, so it cannot run with ${clash}.`);
  }
  for (const key of ["blindSeeds", "angleCritics", "seedsPerRound", "judgeVotes", "quietRounds", "maxCalls", "parallel", "maxPromptChars", "scoutSeeds", "maxApprove"] as const) {
    if (settings[key] < 1) throw new Error(`${key} must be positive.`);
  }
  if (settings.scoutSeeds > 8) throw new Error("At most 8 scout seeds are supported (--scout-seeds).");
  if (settings.buildAgents !== undefined && settings.buildAgents < 1) throw new Error("buildAgents must be positive.");
  if (settings.autoApprove.some(size => !(PROPOSAL_SIZES as readonly string[]).includes(size))) {
    throw new Error(`autoApprove sizes must be ${PROPOSAL_SIZES.join(", ")}.`);
  }
  if (settings.blindSeeds < 3) throw new Error("At least three blind seeds are required.");
  if (settings.blindSeeds > 26) throw new Error("At most 26 blind seeds are supported (Approach A through Z).");
  if (settings.maxRounds < 0 || settings.maxAngleChecks < 0) throw new Error("Round and angle-check limits cannot be negative.");
  if (settings.loopbackTop !== undefined && (settings.loopbackTop < 0 || settings.loopbackTop > 100)) throw new Error("loopbackTop is a percent from 0 to 100.");
  if (settings.webResearchMin !== undefined && settings.webResearchMin < 0) throw new Error("webResearchMin cannot be negative.");
  if (settings.webResearchCalls !== undefined && settings.webResearchCalls < 0) throw new Error("webResearchCalls cannot be negative.");
  if (settings.thinking !== undefined && !Object.hasOwn(thinkingKeySet, settings.thinking)) {
    throw new Error(`thinking must be ${THINKING_LEVELS_ORDER.join(", ")}.`);
  }
  if (settings.webResearchThinking !== undefined && !Object.hasOwn(thinkingKeySet, settings.webResearchThinking)) {
    throw new Error("webResearchThinking must be low, medium, high, xhigh or max.");
  }
  for (const [stage, level] of Object.entries(settings.stageThinking)) {
    if (!Object.hasOwn(stageKeySet, stage) || !level || !Object.hasOwn(thinkingKeySet, level)) throw new Error(`Invalid stageThinking for ${stage}.`);
  }
  for (const [stage, count] of Object.entries(settings.stageParallel)) {
    if (!Object.hasOwn(stageKeySet, stage) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) throw new Error(`Invalid stageParallel for ${stage}.`);
  }
  for (const [stage, list] of Object.entries(settings.stageModels)) {
    if (!Object.hasOwn(stageKeySet, stage) || !Array.isArray(list) || !list.length || list.some(item => !item.trim())) throw new Error(`Invalid stageModels for ${stage}.`);
  }
  if (settings.seedsPerRound > MAX_ROUND_WIDTH) throw new Error(`At most ${MAX_ROUND_WIDTH} requests per challenge round (--seeds-per-round).`);
  if (!settings.lenses.length || settings.lenses.some(lens => !["plain", "simplest", "bend"].includes(lens))) throw new Error("Lenses must be plain, simplest or bend.");
  if (!["categories", "search", "all"].includes(settings.memoryMode)) throw new Error("memoryMode must be categories, search or all.");
  if (!["confirm", "confirm-always", "auto", "off"].includes(settings.memoryCheck)) throw new Error("memoryCheck must be confirm, confirm-always, auto or off.");
  if (!["manual", "auto"].includes(settings.memoryReview)) throw new Error("memoryReview must be manual or auto.");
  if (settings.backend !== undefined && !(BACKENDS as readonly string[]).includes(settings.backend)) throw new Error(`Unknown backend: ${settings.backend}. Use ${BACKENDS.join(", ")}.`);
  durationMs(settings.callTimeout);
  if (settings.timeLimit !== undefined) durationMs(settings.timeLimit);
  const minimum = minimumCalls(settings, UNMUTATE_MODEL);
  if (settings.maxCalls < minimum) throw new Error(`maxCalls must be at least ${minimum} for these settings, including thinking probes and a finishing reserve.`);
  return settings;
}

async function config(path: string, inheritedMimic: InheritedMimicSource): Promise<Partial<Settings>> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error(`Invalid JSON in ${path}`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${path} must contain a JSON object.`);
  const parsed = normalizeOptions(data as Record<string, unknown>, inheritedMimic);
  // Paths in either config are relative to that config, not the invoking shell.
  const base = resolve(path, "..");
  if (parsed.out) parsed.out = resolve(base, parsed.out);
  if (parsed.context) parsed.context = parsed.context.map(file => resolve(base, file));
  return parsed;
}

export async function loadSettings(overrides: Record<string, unknown>, cwd = process.cwd(), home = homedir()): Promise<Settings> {
  const flags = normalizeOptions(overrides);
  const inheritedMimic = flags.mimicGuide === undefined ? "public-url" : "none";
  const [globalLegacy, globalLoop, projectLegacy, projectLoop] = await Promise.all([
    config(resolve(home, "bruteforce-spec.json"), inheritedMimic),
    config(resolve(home, "bruteforce-loop.json"), inheritedMimic),
    config(resolve(cwd, "bruteforce-spec.json"), inheritedMimic),
    config(resolve(cwd, "bruteforce-loop.json"), inheritedMimic),
  ]);
  const given = { ...globalLegacy, ...globalLoop, ...projectLegacy, ...projectLoop, ...flags };
  const merged: Settings = { ...DEFAULTS, ...given };
  if (merged.mimicGuide !== undefined) merged.noSearch = true;
  if (merged.scanPrompt?.trim()) merged.autoScan = true;
  merged.seedsPerRound = given.seedsPerRound ?? roundWidth(merged.timeLimit ? durationMs(merged.timeLimit) / 60_000 : undefined);
  const maxStageParallel = Math.max(0, ...Object.values(merged.stageParallel).filter((n): n is number => typeof n === "number"));
  merged.parallel = given.parallel ?? Math.max(merged.seedsPerRound, maxStageParallel, merged.buildAgents ?? 0);
  merged.maxCalls = given.maxCalls ?? autoMaxCallsFor(merged, UNMUTATE_MODEL);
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
  const merged = { ...settings, ...changes };
  if (changes.maxCalls === undefined) {
    merged.maxCalls = Math.max(merged.maxCalls, minimumCalls(merged, UNMUTATE_MODEL));
  }
  return validateSettings(merged);
}
type StageModelSettings = Partial<Pick<Settings, "stageModels" | "seedModels" | "model" | "judgeModel" | "reviewModel" | "finishModel">>;

export function defaultStageModel(settings: StageModelSettings, stage: StageControlKey, index = 0): string | undefined {
  const custom = settings.stageModels?.[stage];
  if (custom?.length) return custom[index % custom.length];
  if (["scout", "seeds", "loopback", "rounds"].includes(stage)) return settings.seedModels?.length ? settings.seedModels[index % settings.seedModels.length] : settings.model;
  if (stage === "judges") return settings.judgeModel ?? settings.model;
  if (stage === "review") return settings.reviewModel ?? settings.finishModel ?? settings.model;
  if (["write", "propose", "build"].includes(stage)) return settings.finishModel ?? settings.model;
  return settings.model;
}
