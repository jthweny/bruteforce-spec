/**
 * Test fixtures for the New spec page: the settings a dashboard server sends (`META`, `FIELDS`) and a `NewSpec`
 * built from a draft with every action inert, so a section renders to static markup without the hook's fetches.
 */
import { SETTING_FLAGS } from "../../../flags.ts";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import type { MetaView } from "./schema.ts";
import { buildRequest, draftErrors, equivalentCommand, type Draft, type FieldIndex } from "./setup.ts";

export const META: MetaView = {
  version: "test",
  cwd: "/repo",
  out: "./specs",
  settings: SETTING_FLAGS.filter(flag => flag.name !== "out"),
  backends: [{ name: "omp", available: true, defaultModel: "model-a" }],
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

export const FIELDS: FieldIndex = new Map(META.settings.map(field => [field.name, field] as const));

const inert = (): void => {};
const inertAsync = async (): Promise<void> => {};
const refuse = async (): Promise<boolean> => false;

/** The page's state for `draft` as `useNewSpec` would derive it, with no models loaded and actions that do nothing. */
export const inertSetup = (draft: Draft): NewSpec => {
  const request = buildRequest(draft, undefined, FIELDS);
  return {
    meta: META,
    draft,
    catalog: undefined,
    modelsLoading: false,
    pricingState: { pricing: undefined, probing: false, rechecking: false, error: undefined, refreshPricing: inertAsync, saveOverride: refuse },
    modelPrefs: { prefs: undefined, error: undefined, setExcluded: inertAsync, resetExclusions: inertAsync, saveStrategyPick: inertAsync },
    manualStageLocks: {},
    uploadText: undefined,
    fields: FIELDS,
    errors: draftErrors(draft, FIELDS),
    error: undefined,
    contextError: undefined,
    request,
    command: equivalentCommand(request),
    scan: { status: "idle" },
    start: { status: "idle" },
    checking: false,
    set: inert,
    setBackend: inert,
    setDefaultModel: inert,
    setFlag: inert,
    setStage: inert,
    setStageThinking: inert,
    setStageParallel: inert,
    setStageSharedModel: inert,
    setStagePerAgent: inert,
    setStageAgentModel: inert,
    applyAutoModels: inert,
    keepStrategyPick: inert,
    resetManualStageLocks: inert,
    apply: inert,
    toggleGoal: inert,
    goalNotice: undefined,
    selectTemplate: inert,
    toggleTemplate: inert,
    selectApproval: inert,
    toggleAutoSize: inert,
    setUpload: inert,
    addContext: refuse,
    removeContext: inert,
    toggleResearch: inert,
    runScan: inertAsync,
    launch: inertAsync,
  };
};
