/**
 * Pure state and request builder for the unified New spec page: optional templates (off by default)
 * with stage locks, one-click conflict fixes, per-stage thinking and concurrency, shared vs. per-agent
 * model slots, validation, and the StartRunRequest + CLI preview.
 */
import { autoMaxCallsFor, minimumCalls, type CallBudgetInput } from "../../../call-budget.ts";
import { STAGE_CONTROL_KEYS, type StageControlKey, type Thinking } from "../../../contracts.ts";
import type { AppliedStrategy } from "./modelPrefs.ts";
import type { MemoryCheckMode, MemoryReviewMode, MemorySelectionMode } from "../../../memory.ts";
import { mimicGuidePathProblem } from "../../../mimic-guide-input.ts";
import { MAX_MIMIC_PAGES, mimicUrlProblem } from "../../../mimic-url.ts";
import { MAX_ROUND_WIDTH, roundWidth } from "../../../round-width.ts";
import type { IdeaInput, StartRunRequest } from "../../api.ts";
import type { BackendView, MetaView, SettingFieldView } from "./schema.ts";
import { EVOLVE_ASK_PROMPT, EVOLVE_SKIP_PROMPT, findTemplate, GOALS, type GoalOption, type GoalStep, type PinnableOption, type PinnableStage, type RunGoal, type StagePins } from "./templates.ts";

export type IdeaSource = "text" | "path" | "upload";
export type BackendName = BackendView["name"];
export type AutoSize = "small" | "medium" | "large";
export type ApprovalMode = "manual" | "auto";
export type FieldIndex = ReadonlyMap<string, SettingFieldView>;

export type Draft = {
  /** What the run is for: stop at spec.md, build it too, or research only; undefined (the default) leaves every stage manual. */
  goal?: RunGoal;
  /** Active template id, or undefined when no template is ticked (the default at start). */
  templateId?: string;
  ideaSource: IdeaSource;
  /** Prompt block injected by the active template (rendered as a subtle blue highlight, editable inline). */
  templatePrompt: string;
  /** User's freeform prompt text written in the open space below any injected `templatePrompt`. */
  ideaText: string;
  ideaPath: string;
  uploadName?: string;
  unmutate: boolean;
  autoScan: boolean;
  scanPrompt: string;
  contextPaths: readonly string[];
  deepScan: boolean;
  syncAgents: boolean;
  askQuestions: boolean;
  /** With the intent pause on: talk the idea through in batches (--brainstorm) instead of one set of questions. */
  brainstorm: boolean;
  quickSpec: boolean;
  freshReview: boolean;
  reviewItems: boolean;
  learnProposals: boolean;
  approval: ApprovalMode;
  autoSizes: readonly AutoSize[];
  build: boolean;
  memory: boolean;
  memoryMode: MemorySelectionMode;
  memoryCategories: readonly string[];
  memoryCheckOn: boolean;
  memoryReview: MemoryReviewMode;
  contradictPause: "only-on-conflict" | "always";
  neverAgain: boolean;
  passes: string;
  clone: boolean;
  backend?: BackendName;
  model: string;
  /** Run-wide default thinking level; "" means probe highest supported per model. */
  thinking: Thinking | "";
  /** Whole minutes; empty means no time limit. */
  minutes: string;
  webSearch: boolean;
  bell: boolean;
  /** Per-stage thinking overrides. */
  stageThinking: Readonly<Partial<Record<StageControlKey, Thinking>>>;
  /** Per-stage "at once" concurrency strings, as typed. */
  stageParallel: Readonly<Partial<Record<StageControlKey, string>>>;
  /** Model used by every agent in a stage when `stagePerAgent[stage]` is off. */
  stageSharedModel: Readonly<Partial<Record<StageControlKey, string>>>;
  /** When true, the stage expands individual model pickers for each parallel agent slot. */
  stagePerAgent: Readonly<Partial<Record<StageControlKey, boolean>>>;
  /** Individual agent slot models when `stagePerAgent[stage]` is on. */
  stageAgentModels: Readonly<Partial<Record<StageControlKey, readonly string[]>>>;
  /** What the last applied auto-select strategy put in each model picker; changing one afterwards can supersede it. */
  appliedStrategy?: AppliedStrategy;
  /** Plain value flags by CLI name, as typed. Empty means the flag's default. */
  flags: Readonly<Record<string, string>>;
};

/**
 * Every pipeline stage in execution order. Intent is shown attached to the Prompt box; the others are the
 * numbered rows below the goal, Prompt and Harness panels.
 */
export const STAGE_IDS = [
  "context",
  "scout",
  "intent",
  "seeds",
  "loopback",
  "research",
  "angles",
  "rounds",
  "write",
  "review",
  "implement",
  "verify",
  "repeat",
] as const;
export type StageId = (typeof STAGE_IDS)[number];

/** The one change that lets a blocked (non-pinned) stage run. */
export type Fix = { label: string; apply: (draft: Draft) => Draft };

/** Who pins a stage (a template's "[flow]" or a goal's label) and the plain reason shown beside it. */
export type StagePin = { by: string; reason: string };

export type StageStatus =
  | { state: "on"; heldBy?: StagePin }
  | { state: "off" }
  | { state: "blocked"; reason: string; fix: Fix }
  | { state: "locked"; by: string; reason: string };

const WHOLE = /^[1-9]\d*$/;
const DURATION = /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ON: StageStatus = { state: "on" };
const OFF: StageStatus = { state: "off" };
const PLANNING_STAGES: Readonly<Record<string, true>> = {
  seeds: true,
  loopback: true,
  research: true,
  angles: true,
  rounds: true,
};

/**
 * A row of the stage list: a listed pipeline stage (Intent sits with the Prompt instead), the judges where a goal
 * runs them as a step of their own, or a switch a goal has locked off.
 */
export type StageRowId = Exclude<StageId, "intent"> | "judges" | PinnableOption;

/** One headed group of the stage list; `steps` and `locked` exist only under a goal that runs a pipeline of its own. */
export type StageSection = {
  id: "context" | "plan" | "after" | "steps" | "locked";
  title: string;
  /** One line beside the title saying how to read the group; the three usual phases have none. */
  note?: string;
  rows: readonly StageRowId[];
};

const CONTEXT_SECTION: StageSection = { id: "context", title: "Gather context", rows: ["context", "scout"] };

/** The stage list of every run that writes a spec: three phases, every listed stage in run order. */
const SPEC_SECTIONS: readonly StageSection[] = [
  CONTEXT_SECTION,
  { id: "plan", title: "Plan the spec", rows: ["seeds", "loopback", "research", "angles", "rounds", "write"] },
  { id: "after", title: "After the spec", rows: ["review", "implement", "verify", "repeat"] },
];

/**
 * Every row a goal can lock, in the order its control sits on the page: Quick spec heads the planning stages and
 * the Fresh-eyes review closes the write stage.
 */
const LOCKABLE_ROWS: readonly (Exclude<PinnableStage, "intent"> | PinnableOption)[] = [
  "scout", "quickSpec", "seeds", "loopback", "research", "angles", "rounds", "freshReview", "review", "implement", "verify", "repeat",
];

const pickedGoal = (draft: Draft): GoalOption | undefined => {
  return draft.goal ? GOALS[draft.goal] : undefined;
};

/**
 * The stage list, top to bottom. Without a goal or preset that defines a condensed pipeline it is the three
 * usual phases. Under one (Research only, Bug hunter), the rows that can still be set come first in run order:
 * Gather context, then its own steps. Every locked-off row follows in one dimmed group, in its usual order.
 */
export const stageSections = (draft: Draft): readonly StageSection[] => {
  const template = findTemplate(draft.templateId);
  const goal = pickedGoal(draft);
  if (template?.steps) {
    return [
      CONTEXT_SECTION,
      {
        id: "steps",
        title: `${template.label} stages, in run order`,
        note: template.stepsNote ?? `Runs top to bottom for ${template.label}`,
        rows: template.steps.map(step => step.id),
      },
      {
        id: "locked",
        title: `Not part of ${template.label}`,
        note: `Locked off while ${template.label} is active; hover a row to see why`,
        rows: LOCKABLE_ROWS.filter(row => template.lockedOff?.[row] !== undefined || goal?.lockedOff?.[row] !== undefined),
      },
    ];
  }
  if (!goal?.steps) {
    return SPEC_SECTIONS;
  }
  return [
    CONTEXT_SECTION,
    {
      id: "steps",
      title: `${goal.label} stages, in run order`,
      note: `Runs top to bottom, then ${goal.label} ${goal.outcome}`,
      rows: goal.steps.map(step => step.id),
    },
    {
      id: "locked",
      title: `Not part of ${goal.label}`,
      note: `Locked off while ${goal.label} is picked; hover a row to see why`,
      rows: LOCKABLE_ROWS.filter(row => goal.lockedOff?.[row] !== undefined),
    },
  ];
};

/** A row's number in run order; undefined for a row the active goal or preset never runs. */
export const stageNumber = (row: StageRowId, draft: Draft): number | undefined => {
  const running = stageSections(draft).flatMap(section => (section.id === "locked" ? [] : section.rows));
  const index = running.indexOf(row);
  return index < 0 ? undefined : index + 1;
};

/** The name and one-line description a step has under the active preset or picked goal; undefined in the default spec pipeline. */
export const goalStep = (id: string, draft: Draft): GoalStep | undefined => {
  return findTemplate(draft.templateId)?.steps?.find(step => step.id === id)
    ?? pickedGoal(draft)?.steps?.find(step => step.id === id);
};

const list = (value: string): string[] => {
  return value.split(",").map(item => item.trim()).filter(Boolean);
};

const isZero = (draft: Draft, name: string): boolean => {
  return (draft.flags[name] ?? "").trim() === "0";
};

const withFlags = (draft: Draft, flags: Readonly<Record<string, string>>): Draft => {
  return { ...draft, flags: { ...draft.flags, ...flags } };
};

const unzero = (draft: Draft, name: string): string => {
  return isZero(draft, name) ? "" : draft.flags[name] ?? "";
};

const typedPositive = (raw: string | undefined): number | undefined => {
  const trimmed = raw?.trim() ?? "";
  return WHOLE.test(trimmed) ? Number(trimmed) : undefined;
};

const wholeMinutes = (draft: Draft): number | undefined => {
  return typedPositive(draft.minutes);
};

export const combinedPromptText = (draft: Draft): string => {
  const head = draft.templatePrompt.trim();
  const tail = draft.ideaText.trim();
  if (head && tail) {
    return `${head}\n\n${tail}`;
  }
  return head || tail;
};

const WEBSITE_REFERENCES = [
  ["mimic-url", mimicUrlProblem],
  ["mimic-guide", mimicGuidePathProblem],
] as const;

const requiresWebsiteReference = (draft: Draft): boolean => {
  return findTemplate(draft.templateId)?.changes.requiresWebsiteReference === true;
};

export const hasMimicGuide = (draft: Draft): boolean => {
  const path = draft.flags["mimic-guide"];
  return Boolean(path && requiresWebsiteReference(draft) && !mimicGuidePathProblem(path));
};

/** Web search for the run's agents: allowed in Harness and defaults or kept on by the picked goal, and never when Web research is locked off. */
export const webSearchEnabled = (draft: Draft): boolean => {
  return (draft.webSearch || stageHold("research", draft) !== undefined) && stageLock("research", draft) === undefined;
};

/** Leave rejected input in the editor for correction, never in storage, requests or copied commands. */
export const withoutInvalidReferences = (draft: Draft): Draft => {
  let flags: Record<string, string> | undefined;
  for (const [name, problemFor] of WEBSITE_REFERENCES) {
    const raw = draft.flags[name];
    if (raw && problemFor(raw)) {
      flags ??= { ...draft.flags };
      delete flags[name];
    }
  }
  return flags ? { ...draft, flags } : draft;
};

/** Attaches a context file to the run, or detaches it when it is already attached (a Use research tick). */
export const toggleContextPath = (draft: Draft, path: string): Draft => {
  const attached = draft.contextPaths.includes(path);
  return { ...draft, contextPaths: attached ? draft.contextPaths.filter(item => item !== path) : [...draft.contextPaths, path] };
};

export const applyTemplate = (draft: Draft, id: string): Draft => {
  const template = findTemplate(id);
  if (!template) {
    return draft;
  }
  const { changes } = template;
  return enforceGoal({
    ...draft,
    goal: template.goal,
    templateId: template.id,
    ideaSource: "text",
    templatePrompt: changes.prompt,
    unmutate: changes.unmutate,
    autoScan: changes.autoScan,
    deepScan: changes.deepScan,
    syncAgents: changes.syncAgents,
    askQuestions: changes.askQuestions,
    quickSpec: changes.quickSpec,
    freshReview: changes.freshReview,
    reviewItems: changes.reviewItems,
    ...(changes.reviewItems && changes.approval === "manual" ? { learnProposals: true } : {}),
    approval: changes.approval,
    build: changes.build,
    passes: changes.passes,
    clone: changes.clone ?? draft.clone,
  });
};

/**
 * Unticks the active template, keeping the goal. Any one-off tweak to `templatePrompt` is discarded (template
 * edits are never permanent), freeform notes written in `ideaText` below the highlight stay intact, and the
 * switches a template sets go back to their defaults, apart from those the goal pins.
 */
export const clearTemplate = (draft: Draft): Draft => {
  return enforceGoal({
    ...draft,
    templateId: undefined,
    templatePrompt: "",
    unmutate: true,
    autoScan: false,
    deepScan: false,
    syncAgents: false,
    askQuestions: true,
    quickSpec: false,
    freshReview: true,
    reviewItems: false,
    approval: "manual",
    build: false,
    passes: "1",
    clone: false,
  });
};

export const templateState = (draft: Draft, id: string): "active" | "customized" | "idle" => {
  if (draft.templateId !== id) {
    return "idle";
  }
  const template = findTemplate(id);
  if (!template) {
    return "idle";
  }
  const { changes } = template;
  const switchesMatch = draft.autoScan === changes.autoScan
    && draft.deepScan === changes.deepScan
    && draft.syncAgents === changes.syncAgents
    && draft.askQuestions === changes.askQuestions
    && draft.quickSpec === changes.quickSpec
    && draft.freshReview === changes.freshReview
    && draft.reviewItems === changes.reviewItems
    && (!changes.reviewItems || draft.approval === changes.approval)
    && draft.build === changes.build
    && draft.passes.trim() === changes.passes
    && (changes.clone === undefined || draft.clone === changes.clone);
  const promptMatches = draft.ideaSource === "text"
    && draft.templatePrompt === changes.prompt
    && (changes.requiresUserPrompt ? true : draft.ideaText.trim() === "");
  return switchesMatch && promptMatches ? "active" : "customized";
};

/** Switches who approves items; an unedited 15-item injected template prompt swaps to match your choice. */
export const selectApproval = (draft: Draft, approval: ApprovalMode): Draft => {
  if (approval === "auto" && findTemplate(draft.templateId)?.manualReviewReason) {
    return draft;
  }
  if (draft.ideaSource === "text" && draft.templatePrompt === EVOLVE_ASK_PROMPT && approval === "auto") {
    return { ...draft, approval, templatePrompt: EVOLVE_SKIP_PROMPT, ...(draft.templateId ? { templateId: "evolve-auto" } : {}) };
  }
  if (draft.ideaSource === "text" && draft.templatePrompt === EVOLVE_SKIP_PROMPT && approval === "manual") {
    return { ...draft, approval, templatePrompt: EVOLVE_ASK_PROMPT, ...(draft.templateId ? { templateId: "evolve-ask" } : {}) };
  }
  return { ...draft, approval };
};

const pinOf = (pins: StagePins | undefined, stage: StageId): string | undefined => {
  return pins?.[stage as PinnableStage];
};

const pinnedStages = (pins: StagePins | undefined): readonly StageId[] => {
  return STAGE_IDS.filter(stage => pinOf(pins, stage) !== undefined);
};

/** A stage the active template or picked goal keeps off; the template's lock wins as the more specific cause. */
const stageLock = (stage: StageId, draft: Draft): StagePin | undefined => {
  if (stage === "research" && hasMimicGuide(draft)) {
    return { by: "Signed-in walkthrough", reason: "Planning agents use the supplied references without web search or page fetches. Remove the walkthrough to allow web research." };
  }
  const template = findTemplate(draft.templateId);
  const templateReason = pinOf(template?.lockedOff, stage);
  if (template && templateReason) {
    return { by: `[${template.flow}]`, reason: templateReason };
  }
  const goal = draft.goal ? GOALS[draft.goal] : undefined;
  const goalReason = pinOf(goal?.lockedOff, stage);
  return goal && goalReason ? { by: goal.label, reason: goalReason } : undefined;
};

/** A stage the active recipe or picked goal keeps on. */
const stageHold = (stage: StageId, draft: Draft): StagePin | undefined => {
  if (stage === "review") {
    const template = findTemplate(draft.templateId);
    if (template?.manualReviewReason) {
      return { by: `[${template.flow}]`, reason: template.manualReviewReason };
    }
  }
  const goal = draft.goal ? GOALS[draft.goal] : undefined;
  const reason = pinOf(goal?.heldOn, stage);
  return goal && reason ? { by: goal.label, reason } : undefined;
};

/** A switch the active template or picked goal keeps off although it is not a stage of its own: Quick spec, or the Fresh-eyes review. */
export const optionLock = (option: PinnableOption, draft: Draft): StagePin | undefined => {
  const template = findTemplate(draft.templateId);
  const templateReason = template?.lockedOff?.[option];
  if (template && templateReason) {
    return { by: `[${template.flow}]`, reason: templateReason };
  }
  const goal = pickedGoal(draft);
  const reason = goal?.lockedOff?.[option];
  return goal && reason ? { by: goal.label, reason } : undefined;
};

/** Whether the spec is written in one quick call: picked, and not locked off by the goal. */
export const quickSpecOn = (draft: Draft): boolean => {
  return draft.quickSpec && !optionLock("quickSpec", draft);
};

/** Whether the fresh-eyes review runs: ticked, and not locked off by the goal. */
export const freshReviewOn = (draft: Draft): boolean => {
  return draft.freshReview && !optionLock("freshReview", draft);
};

/** The Research only goal is picked: the run sends `research-only` and ends at research-report.md. */
export const isResearchOnly = (draft: Draft): boolean => {
  return draft.goal === "research";
};

const FULL_PLANNING: Fix = { label: "Use full planning", apply: draft => ({ ...draft, quickSpec: false }) };
const ALLOW_SEARCH: Fix = { label: "Allow web search", apply: draft => ({ ...draft, webSearch: true }) };
const BUILD_ON: Fix = { label: "Turn on Implement", apply: draft => ({ ...draft, build: true }) };
const REVIEW_ON: Fix = { label: "Turn on item review", apply: draft => ({ ...draft, reviewItems: true }) };
const ASK_INSTEAD: Fix = {
  label: "Pause for intent questions instead (turns off item review)",
  apply: draft => ({ ...draft, reviewItems: false, askQuestions: true }),
};
const USE_AUTO: Fix = { label: "Use auto-approve", apply: draft => selectApproval(draft, "auto") };

const blocker = (stage: StageId, draft: Draft): { reason: string; fix: Fix } | undefined => {
  if (quickSpecOn(draft) && PLANNING_STAGES[stage] === true) {
    return { reason: "Quick spec writes spec.md in one call, so this deliberative stage is skipped.", fix: FULL_PLANNING };
  }
  if (stage === "research" && !draft.webSearch && !stageHold("research", draft)) {
    return { reason: "Allow web search is off in Harness and defaults above.", fix: ALLOW_SEARCH };
  }
  if (stage === "intent" && draft.reviewItems) {
    return { reason: "Item review already pauses once after spec.md, so the intent question pause is skipped (intent.md is still written).", fix: ASK_INSTEAD };
  }
  if (stage === "verify" && !draft.build) {
    return { reason: "Verification runs on merged worktree code, and Implement is off.", fix: BUILD_ON };
  }
  if (stage === "repeat" && !draft.reviewItems) {
    return { reason: "Passes and sandbox copies use the loop command, which reviews spec items each pass.", fix: REVIEW_ON };
  }
  return undefined;
};

export const stageSwitch = (stage: StageId, draft: Draft): boolean | undefined => {
  switch (stage) {
    case "scout":
      return draft.deepScan;
    case "intent":
      return draft.askQuestions;
    case "loopback":
      return !isZero(draft, "loopback-top");
    case "research":
      return !isZero(draft, "web-research-calls") && !isZero(draft, "web-research-min");
    case "angles":
      return !isZero(draft, "max-angle-checks");
    case "rounds":
      return !isZero(draft, "max-rounds");
    case "review":
      return draft.reviewItems;
    case "implement":
      return draft.build;
    case "context":
    case "seeds":
    case "write":
    case "verify":
    case "repeat":
      return undefined;
  }
};

/** Flips a stage's own switch; `setStageSwitch` checks goal and template pins first, goals apply them here. */
const switchStage = (stage: StageId, draft: Draft, on: boolean): Draft => {
  switch (stage) {
    case "scout":
      return { ...draft, deepScan: on };
    case "intent":
      return { ...draft, askQuestions: on };
    case "loopback":
      return withFlags(draft, { "loopback-top": on ? "" : "0" });
    case "research":
      return withFlags(draft, on ? { "web-research-calls": unzero(draft, "web-research-calls"), "web-research-min": unzero(draft, "web-research-min") } : { "web-research-calls": "0" });
    case "angles":
      return withFlags(draft, { "max-angle-checks": on ? "" : "0" });
    case "rounds":
      return withFlags(draft, { "max-rounds": on ? "" : "0" });
    case "review":
      return { ...draft, reviewItems: on };
    case "implement":
      return { ...draft, build: on };
    default:
      return draft;
  }
};

export const setStageSwitch = (stage: StageId, draft: Draft, on: boolean): Draft => {
  const pinned = on ? stageLock(stage, draft) : stageHold(stage, draft);
  return pinned ? draft : switchStage(stage, draft, on);
};

export const stageStatus = (stage: StageId, draft: Draft): StageStatus => {
  const locked = stageLock(stage, draft);
  if (locked) {
    return { state: "locked", ...locked };
  }
  const blocked = blocker(stage, draft);
  if (blocked) {
    return { state: "blocked", ...blocked };
  }
  const held = stageHold(stage, draft);
  if (held) {
    return { state: "on", heldBy: held };
  }
  return stageSwitch(stage, draft) === false ? OFF : ON;
};

/**
 * Stages whose switch is a 0 typed into one of their own counts. A goal never writes that 0: its lock alone keeps
 * the stage's flags out of the run, so the numbers typed there are back when the goal is unpicked, and a stage it
 * held on stays on.
 */
const COUNT_SWITCHED: Readonly<Partial<Record<StageId, true>>> = { loopback: true, research: true, angles: true, rounds: true };

/**
 * Applies the picked goal's pins to the switches: its held stages go on, and its locked stages go off where the
 * switch is a setting of its own that other stages read (Item review, Implement).
 */
const enforceGoal = (draft: Draft): Draft => {
  const goal = pickedGoal(draft);
  if (!goal) {
    return draft;
  }
  const lockedOff = pinnedStages(goal.lockedOff).reduce((next, stage) => (COUNT_SWITCHED[stage] ? next : switchStage(stage, next, false)), draft);
  return pinnedStages(goal.heldOn).reduce((next, stage) => switchStage(stage, next, true), lockedOff);
};

/**
 * Picks what the run is for, or `undefined` to set every stage by hand. A template from another goal is
 * unticked (`goalChangeNotice` names it and says why), and stages the old goal held on switch back off, apart
 * from one that is on unless a 0 switches it off (Web research).
 */
export const selectGoal = (draft: Draft, goal: RunGoal | undefined): Draft => {
  if (draft.goal === goal) {
    return draft;
  }
  const template = findTemplate(draft.templateId);
  const untemplated = template && template.goal !== goal ? clearTemplate(draft) : draft;
  const previous = draft.goal ? GOALS[draft.goal] : undefined;
  const released = pinnedStages(previous?.heldOn).reduce((next, stage) => (COUNT_SWITCHED[stage] ? next : switchStage(stage, next, false)), untemplated);
  return enforceGoal({ ...released, goal });
};

/** The sentence naming the template a goal change unticks and why, so it never disappears silently. */
export const goalChangeNotice = (draft: Draft, goal: RunGoal | undefined): string | undefined => {
  const template = findTemplate(draft.templateId);
  if (!template || template.goal === goal) {
    return undefined;
  }
  const from = GOALS[template.goal];
  const name = `“${template.label}” [${template.flow}]`;
  if (!goal) {
    return `Switched off ${name} together with ${from.label}.`;
  }
  return `Switched off ${name}: it ${from.outcome}, and ${GOALS[goal].label} ${GOALS[goal].outcome}.`;
};

/** Explains when picking a template switches goals or replaces a template from the other template section. */
export const templateChangeNotice = (draft: Draft, nextId: string | undefined): string | undefined => {
  if (!nextId || nextId === draft.templateId) {
    return undefined;
  }
  const next = findTemplate(nextId);
  if (!next) {
    return undefined;
  }
  const previous = findTemplate(draft.templateId);
  if (previous && previous.goal !== next.goal) {
    return `Switched from “${previous.label}” (${GOALS[previous.goal].label}) to “${next.label}” and picked ${GOALS[next.goal].label}.`;
  }
  if (previous && previous.kind !== next.kind) {
    return `Switched from “${previous.label}” to “${next.label}”.`;
  }
  if (!previous && draft.goal !== undefined && draft.goal !== next.goal) {
    return `Picked ${GOALS[next.goal].label} for “${next.label}”: it ${GOALS[next.goal].outcome}.`;
  }
  return undefined;
};

export const passesBlock = (draft: Draft): { reason: string; fix?: Fix } | undefined => {
  if (findTemplate(draft.templateId)?.manualReviewReason) {
    return { reason: "This recipe runs one pass so you can approve its changes before building." };
  }
  if (draft.approval === "manual") {
    return { reason: "Manual approval pauses every pass.", fix: USE_AUTO };
  }
  if (!draft.build) {
    return { reason: "Without Implement each pass would plan the same items again.", fix: BUILD_ON };
  }
  return undefined;
};

const passCount = (draft: Draft): number => {
  const value = draft.passes.trim();
  return WHOLE.test(value) && !passesBlock(draft) ? Number(value) : 1;
};

export const usesLoop = (draft: Draft): boolean => {
  return stageStatus("repeat", draft).state === "on" && (passCount(draft) > 1 || draft.clone);
};

export const controlActive = (control: StageControlKey, draft: Draft): boolean => {
  switch (control) {
    case "scan":
      return draft.autoScan;
    case "scout":
      return stageStatus("scout", draft).state === "on";
    case "memory":
      return draft.memory;
    case "intent":
      return true;
    case "seeds":
    case "judges":
      return stageStatus("seeds", draft).state === "on";
    case "loopback":
      return stageStatus("loopback", draft).state === "on";
    case "research":
      return stageStatus("research", draft).state === "on";
    case "angles":
      return stageStatus("angles", draft).state === "on";
    case "rounds":
    case "merge":
      return stageStatus("rounds", draft).state === "on";
    case "write":
      return true;
    case "review":
      return freshReviewOn(draft);
    case "propose":
      return stageStatus("review", draft).state === "on";
    case "build":
      return stageStatus("implement", draft).state === "on";
  }
};

const clampSlots = (value: number, max: number): number => {
  return Math.max(1, Math.min(max, Math.floor(value)));
};

const SCOUT_ROLE_HINTS = [
  "architecture & entry points",
  "contracts & invariants",
  "build, test & env",
  "UI, API & sharp edges",
] as const;

const RESEARCH_ROLE_HINTS = [
  "prior art & existing tools",
  "APIs, limits & edge cases",
  "benchmarks & failure modes",
] as const;

const CRITIC_ROLE_HINTS = [
  "core assumption",
  "simpler alternative",
  "outside view",
] as const;

const ROUND_ROLE_HINTS = [
  "edge cases & failure modes",
  "simpler path",
  "existing tools",
  "integration & boundaries",
  "scale & operational limits",
  "developer & user workflow",
] as const;

export const parallelSlotCount = (control: StageControlKey, draft: Draft): number => {
  const width = roundWidth(wholeMinutes(draft));
  const seeds = typedPositive(draft.flags["blind-seeds"]) ?? 5;
  switch (control) {
    case "scout":
      return clampSlots(typedPositive(draft.flags["scout-seeds"]) ?? 4, 8);
    case "seeds":
      return clampSlots(seeds, 26);
    case "judges":
      return clampSlots(typedPositive(draft.flags["judge-votes"]) ?? 3, 12);
    case "loopback": {
      const pct = typedPositive(draft.flags["loopback-top"]) ?? 15;
      return clampSlots(Math.max(1, Math.ceil((seeds * pct) / 100)), 12);
    }
    case "research":
      return clampSlots(typedPositive(draft.flags["web-research-calls"]) ?? Math.max(1, Math.floor(seeds / 2)), 12);
    case "angles":
      return clampSlots(typedPositive(draft.flags["angle-critics"]) ?? 3, 12);
    case "rounds":
      return clampSlots(typedPositive(draft.flags["seeds-per-round"]) ?? width, MAX_ROUND_WIDTH);
    case "build": {
      const globalParallel = typedPositive(draft.flags.parallel) ?? typedPositive(draft.flags["seeds-per-round"]) ?? width;
      return clampSlots(typedPositive(draft.flags["build-agents"]) ?? globalParallel, 12);
    }
    default:
      return 1;
  }
};

/** Web research layers the run does: one in the spec pipeline, the Research layers count (2 unless typed) under Research only. */
export const researchLayerCount = (draft: Draft): number => {
  return isResearchOnly(draft) ? typedPositive(draft.flags["research-layers"]) ?? 2 : 1;
};

export const parallelSlotLabels = (control: StageControlKey, draft: Draft): string[] => {
  const count = parallelSlotCount(control, draft);
  const rawLenses = list(draft.flags.lenses ?? "");
  const defaultLenses = ["plain", "plain", "plain", "simplest", "bend"];
  const lenses = rawLenses.length ? rawLenses : defaultLenses;
  const research = isResearchOnly(draft);

  return Array.from({ length: count }, (_, index) => {
    switch (control) {
      case "scout":
        return `Scout ${index + 1} · ${SCOUT_ROLE_HINTS[index % SCOUT_ROLE_HINTS.length]}`;
      case "seeds":
        return `Seed ${LETTERS[index] ?? String(index + 1)} · ${research ? "research brief" : lenses[index] ?? "plain"}`;
      case "judges":
        return `Judge ${index + 1} · ${research ? "rates the findings" : "blind order"}`;
      case "loopback":
        return `Contrarian ${index + 1} · #${index + 1} seed`;
      case "research":
        return `Researcher ${index + 1} · ${research ? "every layer" : RESEARCH_ROLE_HINTS[index % RESEARCH_ROLE_HINTS.length]}`;
      case "angles":
        return `Critic ${index + 1} · ${CRITIC_ROLE_HINTS[index % CRITIC_ROLE_HINTS.length]}`;
      case "rounds":
        return `Reviewer ${index + 1} · ${ROUND_ROLE_HINTS[index % ROUND_ROLE_HINTS.length]}`;
      case "build":
        return `Coder ${index + 1} · worktree ${index + 1}`;
      default:
        return `Agent ${index + 1}`;
    }
  });
};

export const parallelPlaceholder = (control: StageControlKey, draft: Draft): string => {
  const slots = parallelSlotCount(control, draft);
  const globalCap = typedPositive(draft.flags.parallel);
  return String(globalCap ? Math.min(slots, globalCap) : slots);
};

const FLAG_STAGE: Readonly<Record<string, StageId>> = {
  "scout-seeds": "scout",
  "blind-seeds": "seeds",
  "lenses": "seeds",
  "seed-models": "seeds",
  "judge-votes": "seeds",
  "loopback-top": "loopback",
  "web-research-calls": "research",
  "web-research-min": "research",
  "web-research-thinking": "research",
  "research-layers": "research",
  "angle-critics": "angles",
  "max-angle-checks": "angles",
  "seeds-per-round": "rounds",
  "quiet-rounds": "rounds",
  "max-rounds": "rounds",
  "review-model": "write",
  "max-approve": "review",
  "build-agents": "implement",
  "verify-cmd": "verify",
  "e2e-cmd": "verify",
};

/** Who holds Web research on while a 0 sits in one of its counts: the 0 that would otherwise switch the stage off. */
const zeroUnderHold = (draft: Draft, name: string): StagePin | undefined => {
  return isZero(draft, name) ? stageHold("research", draft) : undefined;
};

const FLAG_WHEN: Readonly<Record<string, (draft: Draft) => boolean>> = {
  "mimic-url": requiresWebsiteReference,
  "mimic-guide": requiresWebsiteReference,
  // Signing in is for one page: without a valid address there is nothing to open.
  "mimic-signed-in": draft => requiresWebsiteReference(draft) && Boolean(draft.flags["mimic-url"]) && !mimicUrlProblem(draft.flags["mimic-url"] ?? ""),
  "mimic-pages": draft => requiresWebsiteReference(draft) && Boolean(draft.flags["mimic-url"]?.trim()),
  // Research briefs are written without lenses.
  "lenses": draft => !isResearchOnly(draft),
  "research-layers": isResearchOnly,
  // A research run writes no spec, so it never takes one from a file; draftErrors says why instead.
  "spec-from": draft => !isResearchOnly(draft),
  // A goal that holds Web research on never sends the 0 that would switch it off; draftErrors says why instead.
  "web-research-calls": draft => !zeroUnderHold(draft, "web-research-calls"),
  "web-research-min": draft => !zeroUnderHold(draft, "web-research-min"),
  "review-model": freshReviewOn,
  "max-approve": draft => draft.approval === "auto",
};

const ZERO_OFF: Readonly<Record<string, true>> = {
  "loopback-top": true,
  "web-research-calls": true,
  "web-research-min": true,
  "max-angle-checks": true,
  "max-rounds": true,
};

const CONTROLLED: Readonly<Record<string, true>> = {
  "backend": true,
  "model": true,
  "thinking": true,
  "stage-thinking": true,
  "stage-parallel": true,
  "stage-models": true,
  "judge-model": true,
  "review-model": true,
  "finish-model": true,
  "seed-models": true,
  "web-research-thinking": true,
  "time-limit": true,
  "context": true,
  "mimic-url": true,
  "mimic-guide": true,
  "mimic-signed-in": true,
  "mimic-pages": true,
  "auto-scan": true,
  "scan-prompt": true,
  "deep-scan": true,
  "sync-agents": true,
  "propose": true,
  "learn-proposals": true,
  "quick-spec": true,
  "research-only": true,
  "auto-approve": true,
  "build": true,
  "memory": true,
  "memory-mode": true,
  "memory-categories": true,
  "memory-check": true,
  "memory-review": true,
  "never-again": true,
  "no-bell": true,
  "no-ask": true,
  "brainstorm": true,
  "no-review": true,
  "no-search": true,
  "no-hedge": true,
};

const RUN_FIELDS: readonly string[] = ["parallel", "max-calls", "call-timeout", "max-prompt-chars"];

export const flagIncluded = (name: string, draft: Draft): boolean => {
  const stage = FLAG_STAGE[name];
  if (stage === undefined) {
    return FLAG_WHEN[name]?.(draft) ?? true;
  }
  const status = stageStatus(stage, draft);
  if (status.state === "blocked" || status.state === "locked") {
    return false;
  }
  if (status.state === "off") {
    return ZERO_OFF[name] === true && isZero(draft, name);
  }
  return FLAG_WHEN[name]?.(draft) ?? true;
};

export const otherFields = (fields: FieldIndex): SettingFieldView[] => {
  return [...fields.values()].filter(field => CONTROLLED[field.name] === undefined && FLAG_STAGE[field.name] === undefined && !RUN_FIELDS.includes(field.name));
};

const LABELS: Readonly<Record<string, string>> = {
  "scout-seeds": "Scouts",
  "blind-seeds": "Seeds",
  "lenses": "Lenses",
  "judge-votes": "Judges per vote",
  "loopback-top": "Top",
  "web-research-calls": "Agents",
  "web-research-min": "Min searches each",
  "research-layers": "Research layers",
  "angle-critics": "Critics",
  "max-angle-checks": "Max checks",
  "seeds-per-round": "Reviewers per round",
  "quiet-rounds": "Quiet rounds to stop",
  "max-rounds": "Max rounds",
  "max-approve": "Max approved",
  "build-agents": "Worktree builders",
  "verify-cmd": "Verify cmd",
  "e2e-cmd": "E2E cmd",
  "parallel": "Parallel cap",
  "max-calls": "Max calls",
  "call-timeout": "Call timeout",
  "max-prompt-chars": "Max prompt chars",
  "min-thinking-tokens": "Min thinking tokens",
  "minutes": "Time limit",
  "passes": "Passes",
  "backend": "Harness",
  "idea": "Prompt",
  "mimic-url": "Website to mimic",
  "mimic-guide": "Signed-in walkthrough",
  "mimic-signed-in": "Capture signed in",
  "mimic-pages": "Pages to crawl",
};

/** What a count is called under Research only, where it means something narrower than in the spec pipeline. */
const RESEARCH_LABELS: Readonly<Record<string, string>> = {
  "web-research-calls": "Agents per layer",
  "judge-votes": "Judges",
};

export const fieldLabel = (name: string, draft?: Draft): string => {
  const underGoal = draft && isResearchOnly(draft) ? RESEARCH_LABELS[name] : undefined;
  return underGoal ?? LABELS[name] ?? (name.startsWith("parallel-") ? `${name.slice("parallel-".length)} at once` : name);
};

export const fieldDomId = (name: string): string => {
  return `setup-${name}`;
};

const RANGES: Readonly<Record<string, { min?: number; max: number }>> = {
  "scout-seeds": { max: 8 },
  "blind-seeds": { min: 3, max: 26 },
  "seeds-per-round": { max: MAX_ROUND_WIDTH },
  "loopback-top": { max: 100 },
  "research-layers": { max: 4 },
  "mimic-pages": { max: MAX_MIMIC_PAGES },
};

export const fieldError = (field: SettingFieldView, raw: string): string | undefined => {
  const value = raw.trim();
  if (!value) {
    return undefined;
  }
  switch (field.value) {
    case "number": {
      const min = RANGES[field.name]?.min ?? field.min ?? 1;
      const max = RANGES[field.name]?.max;
      const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (number >= min && (max === undefined || number <= max)) {
        return undefined;
      }
      return max === undefined ? `Use a whole number from ${min} up.` : `Use a whole number from ${min} to ${max}.`;
    }
    case "duration":
      return DURATION.test(value) ? undefined : "Use a time like 45m, 90s or 2h.";
    case "choice":
      return field.choices?.includes(value) ? undefined : `Use one of ${field.choices?.join(", ") ?? "the listed values"}.`;
    case "choices": {
      const unknown = list(value).filter(item => !field.choices?.includes(item));
      return unknown.length ? `Not a choice: ${unknown.join(", ")}. Use ${field.choices?.join(", ") ?? "the listed values"}.` : undefined;
    }
    default:
      return undefined;
  }
};

const NON_NEGATIVE = /^\d+$/;

const typedNonNegative = (raw: string | undefined): number | undefined => {
  const trimmed = raw?.trim() ?? "";
  return NON_NEGATIVE.test(trimmed) ? Number(trimmed) : undefined;
};

const callBudgetInput = (draft: Draft, fields: FieldIndex, backendDefaultModel?: string): CallBudgetInput => {
  const included = (name: string): string | undefined => (flagIncluded(name, draft) ? draft.flags[name] : undefined);
  const positive = (name: string, fallback: number): number => typedPositive(included(name)) ?? fallback;
  const nonNegative = (name: string, fallback: number): number => typedNonNegative(included(name)) ?? fallback;
  const seedsPerRound = positive("seeds-per-round", roundWidth(wholeMinutes(draft)));
  const stageModels: Partial<Record<StageControlKey, readonly string[]>> = {};
  for (const key of STAGE_CONTROL_KEYS) {
    const resolved = resolveStageModels(key, draft, backendDefaultModel);
    if (resolved?.length) {
      stageModels[key] = resolved;
    }
  }
  const seedModelsRaw = included("seed-models")?.trim() ?? "";
  const memoryCheck: MemoryCheckMode = !draft.memoryCheckOn
    ? "off"
    : draft.memoryReview === "auto"
      ? "auto"
      : draft.contradictPause === "always"
        ? "confirm-always"
        : "confirm";
  const webResearchCalls = typedNonNegative(included("web-research-calls"));
  const judgeModel = included("judge-model")?.trim() || undefined;
  const reviewModel = included("review-model")?.trim() || undefined;
  const finishModel = included("finish-model")?.trim() || undefined;
  const model = draft.model.trim() || undefined;
  const defaultSeeds = Number(fields.get("blind-seeds")?.default || "5") || 5;
  const defaultScoutSeeds = Number(fields.get("scout-seeds")?.default || "4") || 4;
  const defaultAngleCritics = Number(fields.get("angle-critics")?.default || "3") || 3;
  const defaultMaxAngleChecks = Number(fields.get("max-angle-checks")?.default || "3") || 3;
  const defaultJudgeVotes = Number(fields.get("judge-votes")?.default || "3") || 3;
  const defaultMaxRounds = Number(fields.get("max-rounds")?.default || "10") || 10;
  const defaultLoopbackTop = Number(fields.get("loopback-top")?.default || "15") || 15;
  const defaultWebResearchMin = Number(fields.get("web-research-min")?.default || "15") || 15;
  return {
    ...(model ? { model } : {}),
    ...(draft.thinking ? { thinking: draft.thinking } : {}),
    ...(judgeModel ? { judgeModel } : {}),
    ...(reviewModel ? { reviewModel } : {}),
    ...(finishModel ? { finishModel } : {}),
    seedModels: seedModelsRaw ? list(seedModelsRaw) : [],
    stageModels,
    blindSeeds: positive("blind-seeds", defaultSeeds),
    angleCritics: positive("angle-critics", defaultAngleCritics),
    maxAngleChecks: nonNegative("max-angle-checks", defaultMaxAngleChecks),
    loopbackTop: nonNegative("loopback-top", defaultLoopbackTop),
    webResearchMin: nonNegative("web-research-min", defaultWebResearchMin),
    ...(webResearchCalls !== undefined ? { webResearchCalls } : {}),
    seedsPerRound,
    judgeVotes: positive("judge-votes", defaultJudgeVotes),
    maxRounds: nonNegative("max-rounds", defaultMaxRounds),
    noReview: !draft.freshReview && !optionLock("freshReview", draft),
    noSearch: !webSearchEnabled(draft),
    noHedge: draft.unmutate,
    autoScan: draft.autoScan,
    deepScan: draft.deepScan,
    scoutSeeds: positive("scout-seeds", defaultScoutSeeds),
    propose: stageStatus("review", draft).state === "on",
    quickSpec: quickSpecOn(draft),
    build: stageStatus("implement", draft).state === "on",
    memory: draft.memory,
    memoryMode: draft.memoryMode,
    memoryCheck,
  };
};

export const draftErrors = (draft: Draft, fields: FieldIndex, backendDefaultModel?: string): Readonly<Record<string, string>> => {
  const errors: Record<string, string> = {};
  if (requiresWebsiteReference(draft)) {
    if (!draft.flags["mimic-url"] && !draft.flags["mimic-guide"]) {
      errors["mimic-url"] = "Enter a public page URL or the path to a signed-in walkthrough.";
    }
    for (const [name, problemFor] of WEBSITE_REFERENCES) {
      const raw = draft.flags[name];
      const problem = raw && problemFor(raw);
      if (problem) errors[name] = problem;
    }
  }
  for (const name of ["web-research-calls", "web-research-min"]) {
    const held = zeroUnderHold(draft, name);
    if (held) {
      errors[name] = `${held.by} answers its questions on the web, so this cannot be 0 (0 switches Web research off). Use 1 or more, or leave it empty for the default.`;
    }
  }
  if (isResearchOnly(draft) && draft.flags["spec-from"]?.trim()) {
    errors["spec-from"] = "Research only writes no spec, so it cannot take one from a file. Clear this, or pick another goal.";
  }
  for (const [name, raw] of Object.entries(draft.flags)) {
    const field = fields.get(name);
    if (!field || !flagIncluded(name, draft)) {
      continue;
    }
    const problem = fieldError(field, raw);
    if (problem) {
      errors[name] = problem;
    }
  }
  const rawMaxCalls = draft.flags["max-calls"]?.trim() ?? "";
  if (rawMaxCalls && errors["max-calls"] === undefined) {
    const budget = callBudgetInput(draft, fields, backendDefaultModel);
    const minCalls = minimumCalls(budget);
    if (Number(rawMaxCalls) < minCalls) {
      errors["max-calls"] = `Use at least ${minCalls} calls for these settings (including thinking probes and finishing), or leave empty for auto (${autoMaxCallsFor(budget)}).`;
    }
  }
  for (const [stage, raw] of Object.entries(draft.stageParallel)) {
    const key = stage as StageControlKey;
    const trimmed = raw?.trim() ?? "";
    if (!trimmed || !controlActive(key, draft)) {
      continue;
    }
    if (!WHOLE.test(trimmed)) {
      errors[`parallel-${key}`] = "Use a whole number from 1 up.";
    }
  }
  if (draft.minutes.trim() && !WHOLE.test(draft.minutes.trim())) {
    errors.minutes = "Use whole minutes above 0, or leave empty for no limit.";
  }
  if (stageStatus("repeat", draft).state === "on" && !passesBlock(draft) && draft.passes.trim() && !WHOLE.test(draft.passes.trim())) {
    errors.passes = "Use a whole number from 1 up.";
  }
  if (!draft.backend) {
    errors.backend = "Choose the harness that runs the model calls.";
  } else if (isResearchOnly(draft) && draft.backend === "openai") {
    errors.backend = "Research only needs a harness with web search (omp, claude or codex); openai has none. Pick another harness, or another goal.";
  }
  return errors;
};

export const flagPlaceholder = (name: string, draft: Draft, fields: FieldIndex, backendDefaultModel?: string): string => {
  const width = String(roundWidth(wholeMinutes(draft)));
  const typed = (flag: string): string => {
    return draft.flags[flag]?.trim() ?? "";
  };
  switch (name) {
    case "seeds-per-round":
      return width;
    case "parallel": {
      const stageMax = Math.max(
        0,
        ...Object.entries(draft.stageParallel)
          .filter(([key]) => controlActive(key as StageControlKey, draft))
          .map(([, val]) => typedPositive(val) ?? 0),
      );
      const base = Number(typed("seeds-per-round") || width);
      return String(Math.max(base, stageMax, typedPositive(draft.flags["build-agents"]) ?? 0));
    }
    case "build-agents":
      return typed("parallel") || typed("seeds-per-round") || width;
    case "web-research-calls": {
      const seeds = Number(typed("blind-seeds") || fields.get("blind-seeds")?.default || "5");
      return Number.isSafeInteger(seeds) ? String(Math.max(1, Math.floor(seeds / 2))) : "auto";
    }
    case "max-calls":
      return String(autoMaxCallsFor(callBudgetInput(draft, fields, backendDefaultModel)));
    default:
      return fields.get(name)?.default ?? "";
  }
};

export const ideaInput = (draft: Draft, uploadText: string | undefined): IdeaInput => {
  switch (draft.ideaSource) {
    case "path":
      return { kind: "path", path: draft.ideaPath.trim() };
    case "upload":
      return { kind: "text", text: uploadText ?? "" };
    case "text":
      return { kind: "text", text: combinedPromptText(draft) };
  }
};

export const ideaProblem = (draft: Draft, uploadText: string | undefined): string | undefined => {
  switch (draft.ideaSource) {
    case "text": {
      const active = findTemplate(draft.templateId);
      if (active?.changes.requiresUserPrompt && draft.templatePrompt === active.changes.prompt && !draft.ideaText.trim()) {
        return "Write what you want to design or build in the open space below the blue template prompt.";
      }
      if (combinedPromptText(draft)) {
        return undefined;
      }
      return isResearchOnly(draft)
        ? "Write the question or topic to research in the Prompt box above."
        : "Write the prompt in the Prompt box above (or tick a template to fill it).";
    }
    case "path":
      return draft.ideaPath.trim() ? undefined : "Enter the prompt file's path in the Prompt box above.";
    case "upload":
      if (draft.uploadName === undefined) {
        return "Pick the prompt file in the Prompt box above.";
      }
      if (uploadText === undefined) {
        return `Pick ${draft.uploadName} again in the Prompt box above: browsers do not keep file contents across reloads.`;
      }
      return uploadText.trim() ? undefined : `${draft.uploadName} is empty.`;
  }
};

const flagValue = (field: SettingFieldView, value: string): string | number | string[] => {
  switch (field.value) {
    case "number":
      return Number(value);
    case "models":
    case "paths":
    case "choices":
      return list(value);
    default:
      return value;
  }
};

const resolveStageModels = (control: StageControlKey, draft: Draft, backendDefaultModel: string | undefined): string[] | undefined => {
  if (!controlActive(control, draft)) {
    return undefined;
  }
  const shared = draft.stageSharedModel[control]?.trim() ?? "";
  if (!draft.stagePerAgent[control]) {
    return shared ? [shared] : undefined;
  }
  const count = parallelSlotCount(control, draft);
  const rawSlots = draft.stageAgentModels[control] ?? [];
  const hasAnyPick = shared.length > 0 || rawSlots.slice(0, count).some(item => Boolean(item?.trim()));
  if (!hasAnyPick) {
    return undefined;
  }
  const fallback = shared || draft.model.trim() || backendDefaultModel?.trim() || "";
  const resolved = Array.from({ length: count }, (_, index) => rawSlots[index]?.trim() || fallback);
  return resolved.every(Boolean) ? resolved : resolved.filter(Boolean).length ? resolved.filter(Boolean) : undefined;
};

const LOOP_DEFAULT_ON: Readonly<Record<string, true>> = {
  "deep-scan": true,
  "sync-agents": true,
  "build": true,
};

export const buildRequest = (
  draft: Draft,
  uploadText: string | undefined,
  fields: FieldIndex,
  backendDefaultModel?: string,
): StartRunRequest => {
  const loop = usesLoop(draft);
  const settings: StartRunRequest["settings"] = {};
  const toggle = (name: string, on: boolean): void => {
    if (on) {
      settings[name] = true;
    } else if (loop && LOOP_DEFAULT_ON[name] === true) {
      settings[name] = false;
    }
  };

  if (draft.backend) {
    settings.backend = draft.backend;
  }
  if (draft.model.trim()) {
    settings.model = draft.model.trim();
  }
  if (draft.thinking) {
    settings.thinking = draft.thinking;
  }
  const goal = pickedGoal(draft);
  if (goal?.flag) {
    settings[goal.flag] = true;
  }
  if (draft.contextPaths.length) {
    settings.context = [...draft.contextPaths];
  }
  toggle("auto-scan", draft.autoScan);
  if (draft.autoScan && draft.scanPrompt.trim()) {
    settings["scan-prompt"] = draft.scanPrompt.trim();
  }
  toggle("deep-scan", draft.deepScan);
  toggle("sync-agents", draft.deepScan && draft.syncAgents);
  toggle("no-hedge", draft.unmutate);
  toggle("memory", draft.memory);
  if (draft.memory) {
    if (draft.memoryMode !== "categories") {
      settings["memory-mode"] = draft.memoryMode;
    } else if (draft.memoryCategories.length) {
      settings["memory-categories"] = draft.memoryCategories.join(",");
    }
    const resolvedCheck: MemoryCheckMode = !draft.memoryCheckOn
      ? "off"
      : draft.memoryReview === "auto"
        ? "auto"
        : draft.contradictPause === "always"
          ? "confirm-always"
          : "confirm";
    settings["memory-check"] = resolvedCheck;
    settings["memory-review"] = draft.memoryReview;
    toggle("never-again", draft.neverAgain);
  }
  const reviewOn = stageStatus("review", draft).state === "on";
  const intentPauseOn = stageStatus("intent", draft).state === "on";
  toggle("no-ask", !reviewOn && !intentPauseOn);
  toggle("brainstorm", intentPauseOn && draft.brainstorm);
  toggle("quick-spec", quickSpecOn(draft));
  // A goal that locks the review off runs a pipeline without one, so there is nothing to skip.
  toggle("no-review", !draft.freshReview && !optionLock("freshReview", draft));
  toggle("propose", reviewOn);
  if (reviewOn && draft.approval === "manual" && !draft.learnProposals) {
    settings["learn-proposals"] = false;
  }
  if (reviewOn && draft.approval === "auto") {
    settings["auto-approve"] = [...draft.autoSizes];
  }
  toggle("build", stageStatus("implement", draft).state === "on");
  toggle("no-search", !webSearchEnabled(draft));
  toggle("no-bell", !draft.bell);
  for (const [name, raw] of Object.entries(withoutInvalidReferences(draft).flags)) {
    const field = fields.get(name);
    const value = raw.trim();
    if (!field || !value || !flagIncluded(name, draft)) {
      continue;
    }
    if (field.value === undefined) {
      toggle(name, value === "true");
      continue;
    }
    settings[name] = flagValue(field, value);
  }
  if (findTemplate(draft.templateId)?.manualReviewReason) {
    // Either project setting would skip the owner's review if inherited.
    settings["no-ask"] = false;
    settings["auto-approve"] = [];
    settings["sync-agents"] = draft.deepScan && draft.syncAgents;
  }

  const stageThinkingEntries = Object.entries(draft.stageThinking)
    .filter(([key, val]) => Boolean(val) && controlActive(key as StageControlKey, draft))
    .map(([key, val]) => `${key}=${val}`);
  if (stageThinkingEntries.length) {
    settings["stage-thinking"] = stageThinkingEntries.join(",");
  }

  const stageParallelEntries = Object.entries(draft.stageParallel)
    .filter(([key, val]) => WHOLE.test(val?.trim() ?? "") && controlActive(key as StageControlKey, draft))
    .map(([key, val]) => `${key}=${val!.trim()}`);
  if (stageParallelEntries.length) {
    settings["stage-parallel"] = stageParallelEntries.join(",");
  }

  const stageModelKeys: readonly StageControlKey[] = [
    "scan", "scout", "memory", "intent", "seeds", "judges", "loopback", "research", "angles", "rounds", "merge", "write", "review", "propose", "build",
  ];
  const stageModelEntries: string[] = [];
  for (const key of stageModelKeys) {
    const resolved = resolveStageModels(key, draft, backendDefaultModel);
    if (resolved?.length) {
      stageModelEntries.push(`${key}=${resolved.join("|")}`);
    }
  }
  if (stageModelEntries.length) {
    settings["stage-models"] = stageModelEntries.join(",");
  }

  const minutes = draft.minutes.trim();
  return {
    idea: ideaInput(draft, uploadText),
    settings,
    ...(loop ? { loops: passCount(draft), ...(draft.clone ? { clone: true } : {}) } : {}),
    ...(WHOLE.test(minutes) ? { timeLimitMinutes: Number(minutes) } : {}),
  };
};

const shellQuote = (value: string): string => {
  return /^[A-Za-z0-9_./:,=@%+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
};

export const equivalentCommand = (request: StartRunRequest): string => {
  const loop = request.loops !== undefined || request.clone === true;
  const parts = ["bruteforce-loop", loop ? "loop" : "new"];
  if (loop) {
    parts.push("--loops", String(request.loops ?? 1));
  }
  if (request.clone) {
    parts.push("--clone");
  }
  for (const [name, value] of Object.entries(request.settings)) {
    if (value === true) {
      parts.push(`--${name}`);
    } else if (value === false) {
      parts.push(`--${name}=false`);
    } else {
      parts.push(`--${name}`, shellQuote(Array.isArray(value) ? value.join(",") : String(value)));
    }
  }
  if (request.timeLimitMinutes !== undefined) {
    parts.push("--time-limit", `${request.timeLimitMinutes}m`);
  }
  parts.push("--", shellQuote(request.idea.kind === "path" ? request.idea.path : request.idea.text));
  return parts.join(" ");
};

/** No goal and no template at start (`goal`, `templateId` undefined) unless a template link was explicitly clicked. */
export const initialDraft = (meta: MetaView, initialTemplateId?: string): Draft => {
  const prefs = meta.memoryPrefs;
  const base: Draft = {
    templateId: undefined,
    ideaSource: "text",
    templatePrompt: "",
    ideaText: "",
    ideaPath: "",
    unmutate: true,
    autoScan: false,
    scanPrompt: "",
    contextPaths: [],
    deepScan: false,
    syncAgents: false,
    askQuestions: true,
    brainstorm: true,
    quickSpec: false,
    freshReview: true,
    reviewItems: false,
    learnProposals: prefs.learnFromProposals,
    approval: "manual",
    autoSizes: ["small", "medium"],
    build: false,
    memory: true,
    memoryMode: "categories",
    memoryCategories: ["general", "ui", "architecture", meta.projectCategoryId || "project"],
    memoryCheckOn: true,
    memoryReview: prefs.reviewMode,
    contradictPause: prefs.contradictPause,
    neverAgain: prefs.askNeverAgain,
    passes: "1",
    clone: false,
    backend: meta.detectedBackend ?? meta.backends.find(backend => backend.available)?.name,
    model: "",
    thinking: "",
    minutes: "",
    webSearch: true,
    bell: true,
    stageThinking: {},
    stageParallel: {},
    stageSharedModel: {},
    stagePerAgent: {},
    stageAgentModels: {},
    flags: {},
  };
  return initialTemplateId ? applyTemplate(base, initialTemplateId) : base;
};
