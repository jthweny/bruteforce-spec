/**
 * Runtime checks for everything the server sends, run once where the JSON enters the app.
 * Calls and run summaries are parsed item by item: one bad record becomes an unreadable row, never a blank page.
 * Unknown kinds, stages and thinking levels map to "other" and keep their raw value for display.
 * The assertions at the bottom fail the type check if api.ts ever stops fitting the known lists.
 */
import { z } from "zod";
import type {
  ActionResponse, CallRecord, DashboardMeta, LiveChunk, PathSuggestions, RunStatus, ScanContextResponse, Stage, StartRunResponse,
} from "../../api.ts";

export const STAGES = [
  "context-scan", "un-mutate", "intent", "blind-seeds", "first-judge", "loopback", "angle-check", "challenge-rounds", "drift-check", "compress", "coverage-check", "fresh-review", "done",
] as const;
export const RUN_STATUSES = ["running", "awaiting-answers", "stopped", "failed", "completed"] as const;
export const CALL_KINDS = ["probe", "context-scan", "un-mutate", "intent", "seed", "ranking", "loopback", "critic", "round", "merge", "vote", "sort", "compress", "coverage", "patch", "review"] as const;
export const THINKING = ["max", "xhigh", "high", "medium", "low"] as const;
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
  pid: z.number().optional(),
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

const stateSchema = z.object({
  quietRounds: z.number(),
  round: z.number().catch(0),
  championVersion: z.number().catch(0),
  report: z.string().optional(),
  lastDecision: z.string().optional(),
  pass: z.number().optional().catch(undefined),
  followUps: z.array(followUpSchema).optional().catch(undefined),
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
    noHedge: z.boolean().optional().catch(undefined),
    model: z.string().optional().catch(undefined),
    judgeModel: z.string().optional().catch(undefined),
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
}).transform(detail => ({ ...detail, calls: detail.calls.calls, unreadableCalls: detail.calls.unreadable }));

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
  })),
  backends: z.array(z.object({ name: z.enum(BACKEND_NAMES), available: z.boolean(), defaultModel: z.string().optional() })),
  detectedBackend: z.enum(BACKEND_NAMES).optional(),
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
export type StageName = RunSummaryView["stage"];
export type RunStatusName = (typeof RUN_STATUSES)[number];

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
];
