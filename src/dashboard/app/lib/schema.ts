/**
 * Runtime checks for everything the server sends, run once where the JSON enters the app.
 * Calls and run summaries are parsed item by item: one bad record becomes an unreadable row, never a blank page.
 * Unknown kinds, stages and thinking levels map to "other" and keep their raw value for display.
 * The assertions at the bottom fail the type check if api.ts ever stops fitting the known lists.
 */
import { z } from "zod";
import { AUTO_SELECT_PROFILES, STAGE_CONTROL_KEYS } from "../../../contracts.ts";
import type {
  ActionResponse,
  BackendModelsResponse,
  BackendPricingResponse,
  CallRecord,
  DashboardMeta,
  HarnessScanProgress,
  LiveChunk,
  MemoryPrefs,
  MemoryStateResponse,
  ModelPrefsResponse,
  NeverAgainResponse,
  PathSuggestions,
  RunStatus,
  ScanContextResponse,
  Stage,
  StartRunResponse,
  SiteMappingCredentialUpdateResponse,
  SiteSignInState,
} from "../../api.ts";

export const STAGES = [
  "context-scan", "deep-scan", "un-mutate", "memory", "intent", "blind-seeds", "first-judge", "loopback", "web-research", "angle-check", "challenge-rounds", "drift-check", "compress", "coverage-check", "fresh-review", "propose", "build", "verify", "done",
] as const;
export const RUN_STATUSES = ["running", "awaiting-answers", "stopped", "paused", "failed", "completed"] as const;
export const CALL_KINDS = [
  "probe", "context-scan", "scout", "scout-merge", "un-mutate", "memory-search", "memory-check", "memory-scan", "memory-curate", "intent", "brainstorm", "propose-seed", "propose-merge", "spec-items", "taste-judge",
  "seed", "ranking", "loopback", "web-research", "research-seed", "research-judge", "research-report", "critic", "round", "merge", "vote", "sort", "compress", "quick-spec", "coverage", "patch", "review",
  "build-plan", "build-slice", "build-fix",
] as const;
export const THINKING = ["max", "xhigh", "high", "medium", "low"] as const;
export const PROPOSAL_VERDICTS = ["approve", "reject", "defer"] as const;
const FLAG_VALUES = ["model", "models", "number", "duration", "path", "paths", "choice", "choices", "text"] as const;
const BACKEND_NAMES = ["omp", "claude", "codex", "openai"] as const;

type Known<T extends readonly string[]> = T[number] | "other";

/** A string from a known list, or "other" when the server sends a value this page does not know. */
const knownOr = <T extends readonly [string, ...string[]]>(values: T) => {
  return z.string().transform((value): Known<T> => (values.includes(value) ? (value as T[number]) : "other"));
};

const attemptSchema = z.object({
  n: z.number(),
  round: z.number(),
  formatRetry: z.boolean(),
  promptFile: z.string(),
  outputFile: z.string().optional(),
  thinkingFile: z.string().optional(),
  command: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  exitCode: z.number().optional(),
  timedOut: z.boolean().optional(),
  error: z.string().optional(),
  /** The thinking level this attempt ran at; absent in older runs. */
  thinking: z.string().optional(),
  /** The model spent its whole output limit before it finished; the retry thinks one level lower. */
  outputLimit: z.boolean().optional(),
  /** Verified web_search + web_fetch requests counted for this attempt, when tools === "web". */
  backend: z.string().optional(),
  model: z.string().nullable().optional(),
  webRequests: z.number().optional(),
  /** Thinking tokens counted for this attempt, when the model sent thinking to count. */
  thinkingTokens: z.number().optional(),
});

const rawCallSchema = z.object({
  id: z.string(),
  kind: z.string(),
  model: z.string().nullable(),
  thinking: z.string(),
  tools: z.string(),
  status: z.enum(["running", "done", "failed"]),
  final: z.number().optional(),
  error: z.string().optional(),
  attempts: z.array(attemptSchema),
});

const callSchema = rawCallSchema.transform(call => ({
  ...call,
  kind: knownOr(CALL_KINDS).parse(call.kind),
  rawKind: call.kind,
  thinkingLevel: knownOr(THINKING).parse(call.thinking),
}));

const rawSummarySchema = z.object({
  id: z.string(),
  dir: z.string(),
  shortName: z.string(),
  createdAt: z.string(),
  status: z.enum(RUN_STATUSES),
  stage: z.string(),
  round: z.number(),
  calls: z.number(),
  maxCalls: z.number(),
  seedsPerRound: z.number(),
  parallel: z.number(),
  championVersion: z.number(),
  backend: z.string(),
  model: z.string().optional(),
  activeMs: z.number(),
  timeLimit: z.string().optional(),
  lastDecision: z.string().optional(),
  error: z.string().optional(),
  pause: z.object({ reason: z.literal("quota"), provider: z.string(), model: z.string().optional(), callId: z.string(), message: z.string(), resetsAt: z.string().optional(), at: z.string() }).optional(),
  pid: z.number().optional(),
  needsMemoryReview: z.boolean().optional().catch(undefined),
  /** The absolute path of research-report.md once a research-only run has written it. */
  researchReport: z.string().optional(),
});

export const runSummarySchema = rawSummarySchema.transform(summary => ({
  ...summary,
  stage: knownOr(STAGES).parse(summary.stage),
  rawStage: summary.stage,
}));

/** A run summary that did not fit; listed as "Cannot read <id>". */
export type UnreadableRun = { unreadable: true; id: string; message: string };

const issueMessage = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return issue ? `${issue.path.join(".") || "record"}: ${issue.message}` : "unknown shape";
};

const idOf = (value: unknown, fallback: string): string => {
  if (typeof value === "object" && value !== null && "id" in value && typeof value.id === "string") {
    return value.id;
  }
  return fallback;
};

export const runListSchema = z.array(z.unknown()).transform(items => items.map((item, index): RunSummaryView | UnreadableRun => {
  const parsed = runSummarySchema.safeParse(item);
  return parsed.success ? parsed.data : { unreadable: true, id: idOf(item, `run ${index + 1}`), message: issueMessage(parsed.error) };
}));

const fileSchema = z.object({ path: z.string(), size: z.number(), mtimeMs: z.number() });

const followUpSchema = z.object({
  n: z.number(),
  text: z.string().optional(),
  rounds: z.number(),
  afterRound: z.number(),
  pass: z.number(),
  at: z.string(),
});
const proposalItemSchema = z.object({
  id: z.string(),
  size: z.enum(["small", "medium", "large"]),
  kind: z.enum(["addition", "simplification"]),
  title: z.string(),
  summary: z.string(),
  specExcerpt: z.string().optional(),
  files: z.array(z.string()),
  impact: z.string(),
  effort: z.string(),
  risk: z.string(),
});

const shadowPredictionSchema = z.object({
  id: z.string(),
  verdict: z.enum(PROPOSAL_VERDICTS),
  reason: z.string(),
});

const proposalDecisionSchema = z.object({
  id: z.string(),
  verdict: z.enum(PROPOSAL_VERDICTS),
  reason: z.string(),
  source: z.enum(["user", "auto-judge"]),
});

export const proposalsArtifactSchema = z.object({
  proposals: z.array(proposalItemSchema),
  tasteHistoryCount: z.number().catch(0),
  shadowPredictions: z.array(shadowPredictionSchema).optional(),
  calibrationMatch: z.object({ matched: z.number(), total: z.number(), rate: z.number() }).optional(),
  decisions: z.array(proposalDecisionSchema).optional(),
  extraNotes: z.string().optional(),
});

export const memoryCheckArtifactSchema = z.object({
  mode: z.enum(["confirm", "confirm-always", "auto", "off"]),
  selectionMode: z.enum(["categories", "search", "all"]),
  selectedEntryIds: z.array(z.string()),
  summary: z.string(),
  contradictions: z.array(z.object({
    entryId: z.string(),
    category: z.string(),
    memoryText: z.string(),
    promptConflict: z.string(),
    reason: z.string(),
  })),
  suppressedEntryIds: z.array(z.string()).optional(),
  confirmedBy: z.enum(["user", "auto", "none"]).optional(),
});

export const memoryPrefsSchema = z.object({
  reviewMode: z.enum(["manual", "auto"]),
  contradictPause: z.enum(["only-on-conflict", "always"]),
  askNeverAgain: z.boolean(),
  learnFromProposals: z.boolean(),
});

export const memoryDiffOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    category: z.string(),
    categoryLabel: z.string().optional(),
    afterText: z.string(),
    reason: z.string(),
  }),
  z.object({
    op: z.literal("update"),
    entryId: z.string(),
    category: z.string(),
    beforeText: z.string(),
    afterText: z.string(),
    reason: z.string(),
  }),
  z.object({
    op: z.literal("remove"),
    entryId: z.string(),
    category: z.string(),
    beforeText: z.string(),
    reason: z.string(),
  }),
]);

export const pendingMemoryProposalSchema = z.object({
  id: z.string(),
  source: z.enum(["prompt-morph", "never-again", "harness-scan", "proposal-feedback"]),
  runId: z.string().optional(),
  runName: z.string().optional(),
  createdAt: z.string(),
  summary: z.string(),
  userFeedback: z.string().optional(),
  operations: z.array(memoryDiffOpSchema),
  status: z.enum(["pending", "approved", "dismissed"]),
  resolvedAt: z.string().optional(),
});

const HARNESS_AGENTS = ["omp", "claude", "codex", "opencode", "cursor", "gemini", "openclaw"] as const;

export const harnessScanProgressSchema = z.object({
  scanId: z.string(),
  phase: z.enum(["idle", "discovering", "scanning", "merging", "done", "failed"]),
  mode: z.enum(["new", "all"]),
  harnesses: z.array(z.enum(HARNESS_AGENTS)),
  filesScanned: z.number(),
  chunksDone: z.number(),
  chunksTotal: z.number(),
  candidatesFound: z.number(),
  chunks: z.array(z.object({
    id: z.string(),
    index: z.number(),
    harnesses: z.array(z.enum(HARNESS_AGENTS)),
    charCount: z.number(),
    status: z.enum(["queued", "running", "done", "failed"]),
    candidatesFound: z.number().optional(),
  })),
  summary: z.string().optional(),
  error: z.string().optional(),
  proposal: pendingMemoryProposalSchema.optional(),
  appliedCount: z.number().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});

export const memoryStateSchema = z.object({
  store: z.object({
    version: z.literal(1),
    nextId: z.number(),
    categories: z.array(z.object({
      id: z.string(),
      label: z.string(),
      description: z.string(),
      kind: z.enum(["global", "project"]),
      projectPath: z.string().optional(),
    })),
    entries: z.array(z.object({
      id: z.string(),
      category: z.string(),
      text: z.string(),
      source: z.enum(["seed", "prompt-morph", "never-again", "harness-scan", "proposal-feedback", "manual"]),
      createdAt: z.string(),
      updatedAt: z.string(),
    })),
    updatedAt: z.string(),
  }),
  currentProjectCategoryId: z.string(),
  prefs: memoryPrefsSchema,
  pending: z.array(pendingMemoryProposalSchema),
  harnesses: z.array(z.object({
    harness: z.enum(HARNESS_AGENTS),
    available: z.boolean(),
    totalFiles: z.number(),
    newFiles: z.number(),
  })),
  activeScan: harnessScanProgressSchema.optional(),
});

export const neverAgainResponseSchema = z.object({
  ok: z.literal(true),
  message: z.string(),
  proposal: pendingMemoryProposalSchema.optional(),
});
const stateSchema = z.object({
  quietRounds: z.number(),
  round: z.number().catch(0),
  championVersion: z.number().catch(0),
  report: z.string().optional(),
  lastDecision: z.string().optional(),
  pass: z.number().optional().catch(undefined),
  followUps: z.array(followUpSchema).optional().catch(undefined),
  proposalSummary: z.object({
    total: z.number(),
    approved: z.array(z.string()),
    rejected: z.array(z.string()),
    deferred: z.array(z.string()),
    autoApproved: z.boolean().optional(),
    shadowMatch: z.object({ matched: z.number(), total: z.number() }).optional(),
  }).optional().catch(undefined),
  buildSummary: z.object({
    slicesTotal: z.number(),
    mergedCount: z.number(),
    verified: z.boolean(),
    appliedToRepo: z.boolean(),
    commit: z.string().optional(),
    branch: z.string().optional(),
    rolledBack: z.boolean().optional(),
  }).optional().catch(undefined),
  memorySummary: z.object({
    selectionMode: z.enum(["categories", "search", "all"]),
    injectedCount: z.number(),
    contradictionsFound: z.number(),
    suppressedCount: z.number(),
    reviewMode: z.enum(["manual", "auto"]),
    curatedOpsCount: z.number().optional(),
    proposalId: z.string().optional(),
  }).optional().catch(undefined),
  neverAgain: z.object({
    asked: z.boolean(),
    status: z.enum(["pending", "proposed", "approved", "dismissed"]),
    proposalId: z.string().optional(),
    feedback: z.string().optional(),
  }).optional().catch(undefined),
  /** Thinking level per model key, as the run settled it after any step-down. */
  thinking: z.record(z.string(), z.string()).catch({}),
  calls: z.object({ started: z.array(z.string()), finished: z.array(z.string()), failed: z.array(z.string()) }).optional().catch(undefined),
  written: z.object({ effects: z.array(z.string()) }).optional().catch(undefined),
  settings: z.object({
    maxRounds: z.number(),
    callTimeout: z.string(),
    parallel: z.number(),
    maxCalls: z.number(),
    seedsPerRound: z.number().optional().catch(undefined),
    judgeVotes: z.number().optional().catch(undefined),
    blindSeeds: z.number().optional().catch(undefined),
    lenses: z.array(z.string()).optional().catch(undefined),
    angleCritics: z.number().optional().catch(undefined),
    quietRounds: z.number().optional().catch(undefined),
    noAsk: z.boolean().optional().catch(undefined),
    brainstorm: z.boolean().optional().catch(undefined),
    noHedge: z.boolean().optional().catch(undefined),
    deepScan: z.boolean().optional().catch(undefined),
    propose: z.boolean().optional().catch(undefined),
    learnProposals: z.boolean().optional().catch(undefined),
    quickSpec: z.boolean().optional().catch(undefined),
    /** A research-only run: it ends at research-report.md, with no champion, spec or build. Absent on runs made before it existed. */
    researchOnly: z.boolean().optional().catch(undefined),
    researchLayers: z.number().optional().catch(undefined),
    build: z.boolean().optional().catch(undefined),
    memory: z.boolean().optional().catch(undefined),
    neverAgain: z.boolean().optional().catch(undefined),
    model: z.string().optional().catch(undefined),
    judgeModel: z.string().optional().catch(undefined),
    stageThinking: z.record(z.string(), z.string()).optional().catch(undefined),
    stageParallel: z.record(z.string(), z.number()).optional().catch(undefined),
    stageModels: z.record(z.string(), z.array(z.string())).optional().catch(undefined),
    reviewModel: z.string().optional().catch(undefined),
    finishModel: z.string().optional().catch(undefined),
    seedModels: z.array(z.string()).optional().catch(undefined),
    timeLimit: z.string().optional().catch(undefined),
  }),
});

/** A call record that did not fit; listed under Other calls as "Unreadable call" with the zod message. */
export type UnreadableCall = { id: string; message: string };

const callListSchema = z.array(z.unknown()).transform(items => {
  const calls: CallView[] = [];
  const unreadable: UnreadableCall[] = [];
  items.forEach((item, index) => {
    const parsed = callSchema.safeParse(item);
    if (parsed.success) {
      calls.push(parsed.data);
    } else {
      unreadable.push({ id: idOf(item, `call ${index + 1}`), message: issueMessage(parsed.error) });
    }
  });
  return { calls, unreadable };
});

export const runDetailSchema = z.object({
  summary: runSummarySchema,
  state: stateSchema,
  calls: callListSchema,
  files: z.array(fileSchema),
  intent: z.string().optional(),
  resume: z.object({ values: z.record(z.string(), z.string()), locked: z.record(z.string(), z.string()), upcoming: z.array(z.string()) }).optional(),
  proposals: proposalsArtifactSchema.optional().catch(undefined),
  memoryCheck: memoryCheckArtifactSchema.optional().catch(undefined),
}).transform(detail => ({ ...detail, calls: detail.calls.calls, unreadableCalls: detail.calls.unreadable }));

export const siteMappingSecretsStatusSchema = z.object({
  browserbase: z.object({ apiKeyConfigured: z.boolean(), projectIdConfigured: z.boolean(), ready: z.boolean() }),
  brokerVault: z.object({ keyConfigured: z.boolean() }),
});
export const siteMappingCredentialUpdateResponseSchema = z.object({
  ok: z.literal(true),
  message: z.string(),
  status: siteMappingSecretsStatusSchema,
});
export const siteSignInStateSchema = z.object({
  ready: z.boolean(),
  signIns: z.array(z.object({ origin: z.string(), savedAt: z.string() })),
  pending: z.object({ origin: z.string(), liveViewUrl: z.string() }).optional(),
});

export const metaSchema = z.object({
  version: z.string(),
  cwd: z.string(),
  out: z.string(),
  settings: z.array(z.object({
    name: z.string(),
    value: z.enum(FLAG_VALUES).optional(),
    arg: z.string().optional(),
    choices: z.array(z.string()).readonly().optional(),
    help: z.string(),
    default: z.string().optional(),
    min: z.number().optional(),
  })),
  backends: z.array(z.object({ name: z.enum(BACKEND_NAMES), available: z.boolean(), defaultModel: z.string().optional() })),
  detectedBackend: z.enum(BACKEND_NAMES).optional(),
  tasteCount: z.number().catch(0),
  memoryPrefs: memoryPrefsSchema.catch({
    reviewMode: "manual",
    contradictPause: "only-on-conflict",
    askNeverAgain: true,
    learnFromProposals: true,
  }),
  projectCategoryId: z.string().catch("project"),
  siteMapping: siteMappingSecretsStatusSchema.catch({
    browserbase: { apiKeyConfigured: false, projectIdConfigured: false, ready: false },
    brokerVault: { keyConfigured: false },
  }),
});
export const backendModelsSchema = z.object({
  backend: z.enum(BACKEND_NAMES),
  defaultModel: z.string().optional(),
  runnerNote: z.string(),
  models: z.array(z.object({
    id: z.string(),
    label: z.string(),
    provider: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    detail: z.string().optional(),
    thinking: z.array(z.enum(THINKING)).optional(),
    hasPricing: z.boolean().optional(),
    inputPerMillion: z.number().optional(),
    outputPerMillion: z.number().optional(),
  })),
});

const catalogModelDeltaSchema = z.object({
  id: z.string(),
  label: z.string(),
  provider: z.string(),
  inputPerMillion: z.number().optional(),
  outputPerMillion: z.number().optional(),
});

const catalogPriceDeltaSchema = z.object({
  id: z.string(),
  label: z.string(),
  provider: z.string(),
  prevInputPerMillion: z.number(),
  prevOutputPerMillion: z.number(),
  inputPerMillion: z.number(),
  outputPerMillion: z.number(),
});

const providerConcurrencyStatusSchema = z.object({
  provider: z.string(),
  initialConcurrency: z.number(),
  settledConcurrency: z.number(),
  halvings: z.number(),
});

export const catalogDiffSchema = z.object({
  previousCheckedAt: z.string().optional(),
  checkedAt: z.string(),
  durationMs: z.number(),
  totalProviders: z.number(),
  totalModels: z.number(),
  pricedModels: z.number(),
  unpricedModels: z.number(),
  addedModels: z.array(catalogModelDeltaSchema),
  removedModels: z.array(catalogModelDeltaSchema),
  priceChanges: z.array(catalogPriceDeltaSchema),
  newlyPricedModels: z.array(catalogModelDeltaSchema),
  rateLimitedProviders: z.array(providerConcurrencyStatusSchema),
});

export const backendPricingSchema = z.object({
  backend: z.enum(BACKEND_NAMES),
  status: z.enum(["probing", "ready"]),
  checkedAt: z.string(),
  probedProviders: z.number(),
  pricedModelCount: z.number(),
  models: z.array(z.object({
    id: z.string(),
    label: z.string(),
    provider: z.string(),
    detail: z.string().optional(),
    thinking: z.array(z.enum(THINKING)).readonly().optional(),
    hasPricing: z.boolean(),
    pricingSource: z.enum(["endpoint", "harness-catalog", "included", "manual", "unpriced-relay"]),
    inputPerMillion: z.number().optional(),
    outputPerMillion: z.number().optional(),
    capabilityScore: z.number(),
    modelGroup: z.string().optional(),
    batchListing: z.literal(true).optional(),
  })),
  unpricedProviders: z.array(z.object({
    provider: z.string(),
    modelCount: z.number(),
    sampleModels: z.array(z.string()),
    reason: z.string(),
  })),
  overrides: z.record(z.string(), z.object({
    inputPerMillion: z.number(),
    outputPerMillion: z.number(),
  })),
  recheckDiff: catalogDiffSchema.optional(),
});

const strategyPicksSchema = z.object({
  stages: z.partialRecord(z.enum([...STAGE_CONTROL_KEYS, "default"]), z.string()),
  slots: z.partialRecord(z.enum(STAGE_CONTROL_KEYS), z.array(z.string())),
});

export const modelPrefsSchema = z.object({
  exclusions: z.object({ providers: z.array(z.string()), models: z.array(z.string()) }),
  strategyPicks: z.partialRecord(z.enum(AUTO_SELECT_PROFILES), strategyPicksSchema),
});

export const liveChunkSchema = z.object({ path: z.string(), offset: z.number(), text: z.string(), reset: z.boolean() });
export const pathSuggestionsSchema = z.object({ entries: z.array(z.object({ path: z.string(), dir: z.boolean() })) });
export const scanContextResponseSchema = z.object({
  summary: z.string(),
  files: z.array(z.object({ path: z.string(), reason: z.string() })),
});
export const startRunResponseSchema = z.object({ run: z.string() });
export const actionResponseSchema = z.object({ ok: z.literal(true), message: z.string() });
export const apiErrorSchema = z.object({ error: z.string() });

export type RunSummaryView = z.output<typeof runSummarySchema>;
export type RunListItem = RunSummaryView | UnreadableRun;
export type RunDetailView = z.output<typeof runDetailSchema>;
export type RunStateView = RunDetailView["state"];
export type CallView = z.output<typeof callSchema>;
export type CallKindName = CallView["kind"];
export type AttemptView = z.output<typeof attemptSchema>;
export type RunFileView = z.infer<typeof fileSchema>;
export type MetaView = z.infer<typeof metaSchema>;
export type SettingFieldView = MetaView["settings"][number];
export type BackendView = MetaView["backends"][number];
export type BackendModelsView = z.infer<typeof backendModelsSchema>;
export type BackendModelItemView = BackendModelsView["models"][number];
export type BackendPricingView = z.infer<typeof backendPricingSchema>;
export type PricedModelItemView = BackendPricingView["models"][number];
export type StageName = RunSummaryView["stage"];
export type RunStatusName = (typeof RUN_STATUSES)[number];
export type ProposalVerdictName = (typeof PROPOSAL_VERDICTS)[number];
export type ProposalsView = z.output<typeof proposalsArtifactSchema>;
export type MemoryCheckView = z.output<typeof memoryCheckArtifactSchema>;
export type MemoryPrefsView = z.output<typeof memoryPrefsSchema>;
export type MemoryDiffOpView = z.output<typeof memoryDiffOpSchema>;
export type PendingMemoryProposalView = z.output<typeof pendingMemoryProposalSchema>;
export type HarnessScanProgressView = z.output<typeof harnessScanProgressSchema>;
export type MemoryStateView = z.output<typeof memoryStateSchema>;
export type ModelPrefsView = z.output<typeof modelPrefsSchema>;
export const isUnreadableRun = (item: RunListItem): item is UnreadableRun => {
  return "unreadable" in item;
};

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Fits<Server, View> = [Server] extends [View] ? true : false;
type Assert<T extends true> = T;

/** Compile-time proof that the server's types still match the known lists and fit these schemas. */
export type ContractChecks = [
  Assert<Same<(typeof STAGES)[number], Stage>>,
  Assert<Same<RunStatusName, RunStatus>>,
  Assert<Same<(typeof CALL_KINDS)[number], CallRecord["kind"]>>,
  Assert<Same<(typeof THINKING)[number], CallRecord["thinking"]>>,
  Assert<Fits<CallRecord, z.input<typeof rawCallSchema>>>,
  Assert<Fits<DashboardMeta, MetaView>>,
  Assert<Fits<LiveChunk, z.infer<typeof liveChunkSchema>>>,
  Assert<Fits<PathSuggestions, z.infer<typeof pathSuggestionsSchema>>>,
  Assert<Fits<ScanContextResponse, z.infer<typeof scanContextResponseSchema>>>,
  Assert<Fits<StartRunResponse, z.infer<typeof startRunResponseSchema>>>,
  Assert<Fits<ActionResponse, z.infer<typeof actionResponseSchema>>>,
  Assert<Fits<SiteMappingCredentialUpdateResponse, z.infer<typeof siteMappingCredentialUpdateResponseSchema>>>,
  Assert<Fits<SiteSignInState, z.infer<typeof siteSignInStateSchema>>>,
  Assert<Fits<BackendModelsResponse, BackendModelsView>>,
  Assert<Fits<BackendPricingResponse, BackendPricingView>>,
  Assert<Fits<MemoryPrefs, MemoryPrefsView>>,
  Assert<Fits<HarnessScanProgress, HarnessScanProgressView>>,
  Assert<Fits<MemoryStateResponse, MemoryStateView>>,
  Assert<Fits<NeverAgainResponse, z.output<typeof neverAgainResponseSchema>>>,
  Assert<Fits<ModelPrefsResponse, ModelPrefsView>>,
];
