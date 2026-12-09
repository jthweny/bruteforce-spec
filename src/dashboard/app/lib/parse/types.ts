/**
 * The run model: what the Flow, the ledgers and the champion history show, built in the browser from
 * call records, run-folder files and (for live counts only) the live stream. Types only; the parsers in
 * lib/parse/*.ts and lib/runModel.ts produce these, the views in run/ read them.
 */
import type { MarkState, RailBlock } from "../format.ts";
import type { CallView, UnreadableCall } from "../schema.ts";

export type Severity = "must" | "should" | "nice";

/** Where a note came from, read from the `(…)` field of its notes.md line. */
export type NoteSource =
  | { kind: "round"; round: number; request: number; focus: string | undefined }
  | { kind: "judge"; judge: number; seed: string }
  | { kind: "follow-up"; n: number }
  | { kind: "other"; text: string };

export type NoteEntry = {
  kind: "note";
  id: string;
  severity: Severity;
  source: NoteSource;
  /** The raw `(…)` text. */
  sourceText: string;
  text: string;
  /** The whole ledger line, for Raw and "Open in Logs". */
  line: string;
};

export type DisputeEntry = {
  kind: "dispute";
  /** D-NNN */
  id: string;
  note: string;
  where: string;
  round: number | undefined;
  request: number | undefined;
  text: string;
  line: string;
};

export type DeviationEntry = {
  kind: "deviation";
  id: string;
  size: "small" | "big";
  seed: string;
  /** Set on judge-flagged entries: "first judge 2", "a judge in J-004 (vote 1)". */
  flaggedBy: string | undefined;
  change: string;
  why: string | undefined;
  gain: string | undefined;
  cost: string | undefined;
  literal: string | undefined;
  line: string;
};

export type RejectedTag = "approach" | "angle" | "loopback" | "challenger" | "note" | "other";

export type RejectedEntry = {
  kind: "rejected";
  id: string;
  tag: RejectedTag;
  /** The N- id of a `[note N-012]` entry. */
  note: string | undefined;
  /** The text after the tag. */
  text: string;
  /** First sentence and Summary only: the swapped-back reasons can be garbled. */
  firstSentence: string;
  summary: string | undefined;
  line: string;
};

export type DecisionEntry = {
  kind: "decision";
  /** J-NNN, or "Un-mutate" for the id-less un-mutate block. */
  id: string;
  title: string;
  body: string;
};

export type LedgerEntry = NoteEntry | DisputeEntry | DeviationEntry | RejectedEntry | DecisionEntry;

export type LedgerFile = "notes" | "deviations" | "decisions" | "rejected";

export const LEDGER_PATHS: Record<LedgerFile, string> = {
  notes: "notes.md",
  deviations: "deviations.md",
  decisions: "decisions.md",
  rejected: "rejected.md",
};

/** A seed's deviations: its own entries with the judge flags that repeat each, plus flags that repeat none. */
export type DeviationGroup = {
  seed: string;
  own: { entry: DeviationEntry; flags: DeviationEntry[] }[];
  /** Judge flags that match none of the seed's own entries. */
  unlogged: DeviationEntry[];
  flagCount: number;
};

/** Where a note stands for a champion version, as the CLI keeps it. */
export type NoteState =
  | { state: "merged"; version: number; round: number }
  | { state: "pending" }
  | { state: "rejected"; by: string };

export type Ledger = {
  /** Every entry by id (N-, D-, V-, X-, J-). */
  entries: ReadonlyMap<string, LedgerEntry>;
  notes: readonly NoteEntry[];
  disputes: readonly DisputeEntry[];
  deviations: readonly DeviationEntry[];
  rejected: readonly RejectedEntry[];
  decisions: readonly DecisionEntry[];
  /** Per file: false when the file exists but no entry was recognised (it then opens in Raw). */
  recognised: Readonly<Record<LedgerFile, boolean>>;
  /** Note id → the X- entry that rejected it. */
  rejectedNotes: ReadonlyMap<string, string>;
  deviationGroups: readonly DeviationGroup[];
  /** Every merge's added ids: round, the version it merged into, the ids. */
  merges: readonly { round: number; version: number; ids: readonly string[] }[];
  noteState: (id: string, version: number) => NoteState;
};

/** A blind seed column of the ApproachBoard. */
export type SeedModel = {
  id: string;
  /** 1-based seed slot. */
  index: number;
  call: CallView | undefined;
  lens: string;
  /** The model, only when it differs from the run's. */
  model: string | undefined;
  /** Parsed `##` sections of seeds/seed-NN.md (or the final answer); empty until fetched. */
  sections: readonly { heading: string; body: string }[];
  /** The raw answer, for the parse-miss fallback. */
  text: string | undefined;
  effortHours: number | undefined;
  /** V- entries tagged with this seed, its judge flags and unlogged ones. */
  deviations: DeviationGroup | undefined;
  isChampion: boolean;
};

export type Standings = {
  /** Seed ids, champion first, then rank total, first places, seed number. */
  order: readonly string[];
  totals: ReadonlyMap<string, number>;
  firstPlaces: ReadonlyMap<string, number>;
  winner: string | undefined;
  /** Seeds sharing the lowest total (empty unless tied). */
  tied: readonly string[];
  source: "rejected" | "ranks";
};

export type JudgeRanks = {
  judge: number;
  callId: string;
  call: CallView | undefined;
  /** seed → rank (1 = first). */
  ranks: ReadonlyMap<string, number>;
  /** seed → that judge's paragraph on it, blind letters already turned into seed ids. */
  reasons: ReadonlyMap<string, string>;
};

/** One vote of a head-to-head: tie, round challenger, angle challenger, loopback. */
export type VoteEntry = {
  callId: string;
  call: CallView | undefined;
  /** "for" the challenger (or the tied seed that must win), "against" (for the holder), "unreadable", or undefined while not voted. */
  choice: "for" | "against" | "unreadable" | undefined;
};

export type VoteResult = {
  key: string;
  /** The side the filled dots stand for. */
  challenger: string;
  holder: string;
  votes: readonly VoteEntry[];
  /** Votes the CLI asks for (judgeVotes). */
  total: number;
  outcome: "won" | "lost" | "pending";
  /** "2–1", "1–0, 2 to come". */
  tally: string;
  decisionId: string | undefined;
};

export type ApproachModel = {
  seeds: readonly SeedModel[];
  judgeCalls: readonly CallView[];
  standings: Standings | undefined;
  /** Present only when the blind-label map resolves for every judge. */
  matrix: readonly JudgeRanks[] | undefined;
  tieVote: VoteResult | undefined;
  /** "Champion seed-07 · total 12 · tied with seed-06 · more 1st places · seed-06 lost tie vote J-002" */
  caption: string | undefined;
  decisionId: string | undefined;
};

export type AngleCell = {
  critic: number;
  lens: string;
  callId: string;
  call: CallView | undefined;
  verdict: "holds" | "challenger" | undefined;
  /** The alternative it tried, one line. */
  alternative: string | undefined;
  xId: string | undefined;
  /** The closing verdict paragraph, never the opening heading lines. */
  reason: string | undefined;
};

export type AngleRow = {
  check: number;
  version: number;
  seed: string | undefined;
  cells: readonly AngleCell[];
  outcome:
    | { kind: "holds"; holds: number; total: number }
    | { kind: "vote"; vote: VoteResult; decision: string | undefined }
    | { kind: "pending" };
  decisionId: string | undefined;
};

export type FocusLabel = "missing" | "edges" | "tools" | "remove" | "builder" | "open";

export type RequestNote = {
  id: string;
  severity: Severity;
  /** Merged into the current champion version, not yet, or rejected. */
  state: NoteState;
};

export type RequestDispute = {
  note: string;
  state: "rejected" | "held" | "pending";
  rejectedBy: string | undefined;
};

export type RequestModel = {
  /** 1-based request index within the round. */
  index: number;
  /** r03-s2 */
  callId: string;
  /** r3·2 */
  label: string;
  call: CallView | undefined;
  focus: FocusLabel | undefined;
  notes: readonly RequestNote[];
  disputes: readonly RequestDispute[];
  /** The Challenger line when the request raised one. */
  challenger: string | undefined;
  vote: VoteResult | undefined;
};

export type MergeModel = {
  callId: string;
  call: CallView | undefined;
  /** The version the merge writes into. */
  targetVersion: number;
  /** The round's vote crowned a challenger, so the merge writes a new version. */
  crowned: boolean;
  /** request index → ids this merge took from it; undefined until merges/round-NN.md exists. */
  tookByRequest: ReadonlyMap<number, readonly string[]> | undefined;
  took: number | undefined;
  /** Notes from earlier rounds this merge took. */
  carried: readonly string[];
  /** "r1–r2" */
  carriedFrom: string | undefined;
  followUps: readonly { n: number; ids: readonly string[] }[];
  /** Ids cited before the merge and missing after it. */
  lost: readonly string[];
  beforePath: string | undefined;
  afterPath: string | undefined;
  /** Ids in round-NN-before.md, for counting live ids while the merge streams. */
  beforeIds: ReadonlySet<string>;
  /** The merge failed or never ran: shown as "?" with this text. */
  error: string | undefined;
};

export type RaisedRow = {
  id: string;
  kind: "note" | "dispute";
  severity: Severity | undefined;
  request: number;
  focus: FocusLabel | undefined;
  firstLine: string;
  fate: { kind: "merged"; version: number } | { kind: "rejected"; by: string } | { kind: "pending" };
};

export type RoundModel = {
  round: number;
  /** "r03" */
  key: string;
  fromVersion: number;
  /** Columns: seedsPerRound locked when the run started; unstarted requests have no call. */
  width: number;
  requests: readonly RequestModel[];
  merge: MergeModel | undefined;
  raised: readonly RaisedRow[];
  /** Other calls in the round's group, e.g. a sort call. */
  extraCalls: readonly CallView[];
  quiet: boolean;
  noteCount: number;
  mustCount: number;
  /** "r2 · from v1 · 8 req · 13 notes (3 must) · took 12 · r2·5 won 2–1 → v2" */
  summary: string;
  decisionId: string | undefined;
};

export type ProbeLine = {
  backend: string;
  model: string;
  /** The level that answered, e.g. "xhigh". */
  level: string | undefined;
  /** Levels refused before it, e.g. ["max"]. */
  refused: readonly string[];
  ok: boolean;
  calls: readonly CallView[];
};

export type UnmutateFile = {
  path: string;
  originalPath: string;
  added: number | undefined;
  removed: number | undefined;
  edited: boolean | undefined;
};

export type FinishPill = {
  label: "Drift" | "Compress" | "Quick spec" | "Coverage" | "Patch" | "Review" | "spec.md" | "Research report" | "research-report.md";
  calls: readonly CallView[];
  /** Coverage gaps (lost items). */
  gaps: number | undefined;
};

type BlockBase = {
  /** Stable across updates; the DOM id is `flow-${key}`. */
  key: string;
  rail: RailBlock | "other";
  /** 1-based number in the Flow. */
  number: number;
  title: string;
  calls: readonly CallView[];
  state: MarkState;
  startedAt: string | undefined;
  durationMs: number | undefined;
  /** The one-line summary shown when collapsed. */
  summary: string;
};

export type SetupBlock = BlockBase & {
  kind: "setup";
  probes: readonly ProbeLine[];
  scanCall: CallView | undefined;
  unmutateCall: CallView | undefined;
  unmutateFiles: readonly UnmutateFile[];
};
export type ScoutBlock = BlockBase & {
  kind: "scout";
  scoutCalls: readonly CallView[];
  scoutMergeCall: CallView | undefined;
};
export type MemoryBlock = BlockBase & {
  kind: "memory";
  searchCall: CallView | undefined;
  checkCall: CallView | undefined;
  injectedCount: number | undefined;
  suppressedCount: number | undefined;
  contradictionsFound: number | undefined;
};
export type IntentBlock = BlockBase & {
  kind: "intent";
  call: CallView | undefined;
  /** One call per brainstorm round after the first, in round order. */
  brainstormCalls: readonly CallView[];
  /** Rounds asked so far: 1 unless the run brainstormed. */
  rounds: number;
  questions: number;
  answered: "answered" | "skipped" | "waiting" | undefined;
  followUps: readonly string[];
};
export type ProposeBlock = BlockBase & {
  kind: "propose";
  seedCalls: readonly CallView[];
  itemsCall: CallView | undefined;
  mergeCall: CallView | undefined;
  judgeCall: CallView | undefined;
  approvedCount: number | undefined;
  rejectedCount: number | undefined;
  deferredCount: number | undefined;
  shadowMatch: { matched: number; total: number } | undefined;
};
export type ApproachBlock = BlockBase & { kind: "approach"; approach: ApproachModel };
export type LoopbackBlock = BlockBase & {
  kind: "loopback";
  loopbackCalls: readonly CallView[];
  voteCalls: readonly CallView[];
};
export type ResearchBlock = BlockBase & {
  kind: "research";
  researchCalls: readonly CallView[];
  /** The layer this block holds in a research-only run, where each layer is a block; undefined in the spec pipeline. */
  layer: number | undefined;
};
/** A research-only run's blind seeds: one research brief each. */
export type BriefsBlock = BlockBase & { kind: "briefs"; briefCalls: readonly CallView[] };
/** A research-only run's judges, each rating the findings once. */
export type RatingsBlock = BlockBase & { kind: "ratings"; judgeCalls: readonly CallView[] };
export type AnglesBlock = BlockBase & { kind: "angles"; rows: readonly AngleRow[] };
export type RoundBlock = BlockBase & { kind: "round"; round: RoundModel };
export type RoundsEndedBlock = BlockBase & { kind: "rounds-ended"; reason: string };
export type FinishBlock = BlockBase & {
  kind: "finish";
  pass: number;
  pills: readonly FinishPill[];
  reopenedBy: number | undefined;
  specPath: string | undefined;
  /** The pass's research-report.md, in a research-only run that has written it. */
  reportPath: string | undefined;
};
export type BuildBlock = BlockBase & {
  kind: "build";
  planCall: CallView | undefined;
  sliceCalls: readonly CallView[];
  fixCalls: readonly CallView[];
  mergedCount: number | undefined;
  slicesTotal: number | undefined;
  verified: boolean | undefined;
  commit: string | undefined;
  rolledBack: boolean | undefined;
};
export type CurateBlock = BlockBase & {
  kind: "curate";
  curateCalls: readonly CallView[];
  reviewMode: "manual" | "auto" | undefined;
  curatedOpsCount: number | undefined;
};
export type OtherBlock = BlockBase & { kind: "other"; unreadable: readonly UnreadableCall[] };

export type Block =
  | SetupBlock
  | ScoutBlock
  | MemoryBlock
  | IntentBlock
  | ProposeBlock
  | ApproachBlock
  | BriefsBlock
  | LoopbackBlock
  | ResearchBlock
  | RatingsBlock
  | AnglesBlock
  | RoundBlock
  | RoundsEndedBlock
  | FinishBlock
  | BuildBlock
  | CurateBlock
  | OtherBlock;
export type RailItem = {
  key: string;
  block: RailBlock;
  /** "Seeds", "Finish p1", "Setup–Seeds" once folded. */
  label: string;
  state: MarkState | "skipped";
  /** Flow block key to scroll to. */
  target: string | undefined;
  /** "r3/10 · quiet 1" on Rounds. */
  detail: string | undefined;
  /** The title: the deciding entry for skipped stages. */
  title: string | undefined;
  /** The last 6 round ticks on Rounds. */
  ticks: readonly { round: number; state: MarkState; target: string }[];
};

export type TimelineEvent = {
  key: string;
  kind: "picked" | "merge" | "crowning" | "current";
  /** "v1 · picked from seed-07", "r1 · merge +4", "r3 · r3·4 won 2–1 → v2", "Current". */
  label: string;
  version: number;
  round: number | undefined;
  /** The text this row reads. */
  path: string;
  /** The text its own diff compares against (before → after); undefined for the first row. */
  basePath: string | undefined;
  /** "final v1" when champions/v1.md equals this row's text. */
  aliases: readonly string[];
  /** Read heading for a crowning: "Replaced v2 with a new approach". */
  heading: string | undefined;
};

/** Where "Show in flow" sends an id. */
export type FlowTarget =
  | { kind: "block"; key: string }
  | { kind: "round"; round: number; request: number | undefined }
  | { kind: "seed"; seed: string }
  | { kind: "critic"; check: number; critic: number }
  | { kind: "caption" };

export type RunModel = {
  blocks: readonly Block[];
  rail: readonly RailItem[];
  ledger: Ledger;
  timeline: readonly TimelineEvent[];
  /** Where each ledger id was raised, for Show in flow. */
  targetOf: (id: string) => FlowTarget | undefined;
  /** Parser failures, by view, for the boundary/fallback lines. */
  misses: readonly { view: string; message: string }[];
  /** Why the challenge rounds ended: quiet, max rounds, max calls or the time limit; undefined while they run. */
  roundsEndedReason: string | undefined;
};

/** DOM ids of Flow targets, shared by the views that render them and the code that scrolls to them. */
export const flowDomId = (target: FlowTarget): string => {
  switch (target.kind) {
    case "block":
      return `flow-${target.key}`;
    case "round":
      return target.request === undefined ? `flow-round-${target.round}` : `flow-round-${target.round}-req-${target.request}`;
    case "seed":
      return `flow-seed-${target.seed}`;
    case "critic":
      return `flow-critic-${target.check}-${target.critic}`;
    case "caption":
      return "flow-approach-caption";
    default:
      return "flow";
  }
};
