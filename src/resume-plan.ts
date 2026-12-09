import { STAGE_CONTROL_KEYS, type StageControlKey } from "./contracts.ts";
import { normalizeOptions, parseStagePairs, resumeSettings, UNMUTATE_MODEL, validateSettings, type Settings } from "./settings.ts";
import { minimumCalls } from "./call-budget.ts";
import type { CallRecord } from "./caller.ts";
import type { ResumeView } from "./dashboard/api.ts";
import type { RunState } from "./store.ts";

const LIMITS: Record<string, true> = { "max-rounds": true, "max-calls": true, "time-limit": true, "call-timeout": true, parallel: true, "max-prompt-chars": true };
const EDITABLE: Record<string, true> = {
  "seed-models": true, "finish-model": true, "judge-model": true, "review-model": true,
  model: true, thinking: true, "stage-models": true, "stage-thinking": true, "stage-parallel": true,
  "loopback-top": true, "web-research-min": true, "web-research-calls": true, "max-angle-checks": true,
  "no-review": true, "no-search": true, build: true, "verify-cmd": true, "e2e-cmd": true, "build-agents": true,
  "auto-approve": true, "max-approve": true,
};
const STAGE_MAPS = [["stage-models", "stageModels"], ["stage-thinking", "stageThinking"], ["stage-parallel", "stageParallel"]] as const;
const STAGE_FOR: Readonly<Record<string, StageControlKey | undefined>> = {
  "context-scan": "scan", "deep-scan": "scout", memory: "memory", intent: "intent",
  "blind-seeds": "seeds", "first-judge": "judges", loopback: "loopback", "web-research": "research",
  "angle-check": "angles", "challenge-rounds": "rounds", "drift-check": "merge", compress: "write",
  "coverage-check": "write", "fresh-review": "review", propose: "propose", build: "build", verify: "build", done: "build",
};
const CALL_STAGE: readonly [RegExp, StageControlKey][] = [
  [/^context-scan$/, "scan"], [/^scout(?:-|$)/, "scout"], [/^memory-/, "memory"], [/^intent$|^brainstorm-/, "intent"],
  [/^seed-|^rseed-/, "seeds"], [/^ranking-|^judge-|^rjudge-/, "judges"], [/^loopback-/, "loopback"], [/^web-|^research-l\d/, "research"],
  [/^critic-/, "angles"], [/^r\d+-/, "rounds"], [/^merge-|^round-/, "merge"], [/^compress|^coverage|^patch|^quick-spec|^research-report/, "write"],
  [/^review/, "review"], [/^build-/, "build"],
];
function isBuildFinished(state: RunState): boolean {
  return state.written.effects.includes("build-applied")
    || Boolean(state.buildSummary?.rolledBack)
    || (state.written.effects.includes("reached:done") && !state.calls.failed.some(id => id.startsWith("build-")));
}
export function hasUnfinishedBuild(state: RunState): boolean {
  return state.settings.build
    && !isBuildFinished(state)
    && (state.stage === "build" || state.stage === "verify" || state.calls.failed.some(id => id.startsWith("build-")));
}
function reached(state: RunState, calls: readonly CallRecord[], options?: { keepGoing?: boolean }): Set<StageControlKey> {
  if (options?.keepGoing && state.written.spec > 0) {
    return new Set(STAGE_CONTROL_KEYS.slice(0, state.settings.quickSpec ? 11 : 9));
  }
  const buildDone = isBuildFinished(state);
  const result = new Set<StageControlKey>();
  for (const marker of state.written.effects) {
    const stage = marker.startsWith("reached:") ? STAGE_FOR[marker.slice(8)] : undefined;
    if (stage) result.add(stage === "build" && !buildDone ? "propose" : stage);
  }
  const pass = state.pass ?? 1;
  for (const call of calls) {
    const callPass = /-p(\d+)$/.exec(call.id)?.[1];
    if (pass > 1 && Number(callPass ?? 1) < pass) continue;
    for (const [pattern, stage] of CALL_STAGE) {
      if (pattern.test(call.id)) result.add(stage === "build" && !buildDone ? "propose" : stage);
    }
  }
  const maxIndex = Math.max(-1, ...[...result].map(stage => STAGE_CONTROL_KEYS.indexOf(stage)));
  for (let index = 0; index <= maxIndex; index++) result.add(STAGE_CONTROL_KEYS[index]!);
  return result;
}
function upcomingFrom(done: ReadonlySet<StageControlKey>, settings: Settings, state: RunState): StageControlKey[] {
  return STAGE_CONTROL_KEYS.filter(stage => {
    if (done.has(stage)) return false;
    // A research-only run ends when its report is written: it has no loopback, angle checks, rounds, review, items or build.
    if (settings.researchOnly && ["loopback", "angles", "rounds", "merge", "review", "propose", "build"].includes(stage)) return false;
    if (stage === "scan" && !settings.autoScan) return false;
    if (stage === "scout" && !settings.deepScan) return false;
    if (stage === "memory" && !settings.memory) return false;
    if (stage === "intent" && settings.noAsk) return false;
    if (stage === "loopback" && (!settings.loopbackTop || settings.quickSpec)) return false;
    if (stage === "research" && (settings.noSearch || settings.webResearchCalls === 0 || settings.webResearchMin === 0 || settings.quickSpec)) return false;
    if (stage === "angles" && (!settings.maxAngleChecks || settings.quickSpec)) return false;
    if (["seeds", "judges", "rounds", "merge"].includes(stage) && settings.quickSpec) return false;
    if (stage === "rounds" && settings.maxRounds === 0) return false;
    if (stage === "merge" && (settings.maxRounds === 0 && !state.written.effects.includes("reached:challenge-rounds"))) return false;
    if (stage === "review" && settings.noReview) return false;
    if (stage === "propose" && !settings.propose) return false;
    if (stage === "build" && (!settings.build || (settings.propose && state.written.effects.includes("proposals-decided") && !state.proposalSummary?.approved.length))) return false;
    return true;
  });
}
export function upcomingStages(state: RunState, calls: readonly CallRecord[], options?: { keepGoing?: boolean }): StageControlKey[] {
  return upcomingFrom(reached(state, calls, options), state.settings, state);
}
export type ResumePlan = { settings: Settings; overrides: Record<string, unknown>; upcoming: StageControlKey[] };
function validateSettingsChange(name: string, upcoming: readonly StageControlKey[], state: RunState): void {
  if (LIMITS[name]) return;
  if (!EDITABLE[name]) throw new Error(`Unknown or permanently locked resume setting: ${name}. On this resume choose limits, remaining stages, a follow-up or more rounds.`);
  if (name === "model" && state.settings.backend === undefined) return;
  if (name === "model" && upcoming.length > 0) return;
  if (name === "seed-models" && upcoming.some(stage => ["scout", "seeds", "loopback", "rounds"].includes(stage))) return;
  if (name === "finish-model" && upcoming.some(stage => ["write", "propose", "build"].includes(stage))) return;
  if (name === "judge-model" && upcoming.some(stage => ["judges", "propose"].includes(stage))) return;
  if (name === "review-model" && upcoming.includes("review")) return;
  if (["stage-models", "stage-thinking", "stage-parallel"].includes(name)) return;
  if (name === "thinking" && upcoming.length > 0) return;
  if (["build", "verify-cmd", "e2e-cmd", "build-agents"].includes(name) && upcoming.includes("build")) return;
  if (["auto-approve", "max-approve"].includes(name) && upcoming.includes("propose")) return;
  if (name === "loopback-top" && upcoming.includes("loopback")) return;
  if (["web-research-min", "web-research-calls"].includes(name) && upcoming.includes("research")) return;
  if (name === "max-angle-checks" && upcoming.includes("angles")) return;
  if (name === "no-review" && upcoming.includes("review")) return;
  if (name === "no-search" && upcoming.includes("research")) return;
  throw new Error(`Setting ${name} is locked because its work has finished or is disabled. Pick another stage's saved model, or add a follow-up for a new pass.`);
}
export function prepareResume(state: RunState, calls: readonly CallRecord[], raw: Record<string, unknown>, options?: { keepGoing?: boolean }): ResumePlan {
  const done = reached(state, calls, options);
  const before = upcomingFrom(done, state.settings, state);
  const rawMaxRounds = raw["max-rounds"] ?? raw["--max-rounds"] ?? raw.maxRounds;
  const rawBuild = raw.build ?? raw["--build"];
  const rawNoReview = raw["no-review"] ?? raw["--no-review"] ?? raw.noReview;
  const rawNoSearch = raw["no-search"] ?? raw["--no-search"] ?? raw.noSearch;
  const previewSettings: Settings = {
    ...state.settings,
    ...(typeof rawMaxRounds === "number" || (typeof rawMaxRounds === "string" && /^\d+$/.test(rawMaxRounds)) ? { maxRounds: Number(rawMaxRounds) } : {}),
    ...(typeof rawBuild === "boolean" ? { build: rawBuild } : {}),
    ...(typeof rawNoReview === "boolean" ? { noReview: rawNoReview } : {}),
    ...(typeof rawNoSearch === "boolean" ? { noSearch: rawNoSearch } : {}),
  };
  const editable = [...new Set([...before, ...upcomingFrom(done, previewSettings, state)])];
  const scalarOptions = { ...raw };
  const stagePatches = [];
  for (const [name, value] of Object.entries(raw)) {
    const flag = name.replace(/^--/, "");
    validateSettingsChange(flag, editable, state);
    const field = STAGE_MAPS.find(([stageFlag]) => stageFlag === flag);
    if (!field) continue;
    stagePatches.push({ name: flag, key: field[1], entries: parseStagePairs(name, value) });
    delete scalarOptions[name];
  }
  const given = normalizeOptions(scalarOptions);
  const upcoming = upcomingFrom(done, { ...state.settings, ...given }, state);
  for (const { name, key, entries } of stagePatches) {
    const values: Record<string, unknown> = { ...state.settings[key] };
    if (!entries.length) for (const stage of upcoming) delete values[stage];
    for (const [stage, value] of entries) {
      if (!upcoming.includes(stage)) throw new Error(`${stage} has already run or is disabled; its model and stage controls are locked. Choose another stage or a follow-up.`);
      if (value === "") delete values[stage];
      else values[stage] = value;
    }
    Object.assign(given, normalizeOptions({ [name]: values }));
  }
  const limits = Object.fromEntries(Object.entries(raw).filter(([name]) => LIMITS[name.replace(/^--/, "")]));
  const merged: Settings = { ...resumeSettings(state.settings, limits), ...given };
  if (!Object.hasOwn(given, "maxCalls") && Object.keys(given).some(name => name !== "maxCalls")) {
    merged.maxCalls = Math.max(merged.maxCalls, minimumCalls(merged, UNMUTATE_MODEL), state.calls.started.length + (merged.build ? 8 : 4));
  }
  const settings = validateSettings(merged);
  return { settings, overrides: raw, upcoming };
}
const SCALAR: Readonly<Record<string, keyof Settings>> = {
  "max-rounds": "maxRounds", "max-calls": "maxCalls", "call-timeout": "callTimeout", "time-limit": "timeLimit",
  model: "model", "finish-model": "finishModel", "judge-model": "judgeModel", "review-model": "reviewModel", "seed-models": "seedModels",
  "verify-cmd": "verifyCmd", "e2e-cmd": "e2eCmd", "loopback-top": "loopbackTop", "web-research-calls": "webResearchCalls",
  "web-research-min": "webResearchMin", "max-angle-checks": "maxAngleChecks", "build-agents": "buildAgents", parallel: "parallel",
};
export function resumeView(state: RunState, calls: readonly CallRecord[]): ResumeView {
  const keepGoing = state.status === "completed" && !hasUnfinishedBuild(state);
  const upcoming = upcomingStages(state, calls, { keepGoing });
  const values: Record<string, string> = {};
  for (const [flag, key] of Object.entries(SCALAR)) {
    const value = state.settings[key];
    if (value !== undefined) values[flag] = Array.isArray(value) ? value.join(",") : String(value);
  }
  for (const [flag, key] of STAGE_MAPS) {
    values[flag] = Object.entries(state.settings[key]).map(([stage, value]) => `${stage}=${Array.isArray(value) ? value.join("|") : String(value)}`).join(",");
  }
  const locked: Record<string, string> = {};
  for (const stage of STAGE_CONTROL_KEYS.filter(stage => !upcoming.includes(stage))) locked[`stage-models:${stage}`] = `${stage} has already run or is disabled; its saved result cannot be overwritten.`;
  return { values, locked, upcoming };
}
