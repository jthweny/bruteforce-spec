import type { PersonalityName } from "./prompts.ts";
import type { ProposalItem, ShadowPrediction } from "./taste.ts";
import type { BuildSlice } from "./worktree-builder.ts";
export type Thinking = "max" | "xhigh" | "high" | "medium" | "low";
export const THINKING_LEVELS_ORDER = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly Thinking[];
import type { MemoryDiffOp } from "./memory.ts";
import type { CandidateLesson } from "./memory-scan.ts";
export const STAGE_CONTROL_KEYS = [
  "scan",
  "scout",
  "memory",
  "intent",
  "seeds",
  "judges",
  "loopback",
  "research",
  "angles",
  "rounds",
  "merge",
  "write",
  "review",
  "propose",
  "build",
] as const;
export type StageControlKey = (typeof STAGE_CONTROL_KEYS)[number];
/** Auto model selection strategies offered under "bruteforce-loop selects models for you". */
export const AUTO_SELECT_PROFILES = ["cheap", "smart", "max-quality"] as const;
export type AutoSelectProfile = (typeof AUTO_SELECT_PROFILES)[number];
/** A stage's shared model picker, or the run-wide Default model. */
export type StrategyPickTarget = StageControlKey | "default";
export type CallKind = "probe" | "context-scan" | "scout" | "scout-merge" | "un-mutate" | "memory-search" | "memory-check" | "memory-scan" | "memory-curate" | "intent" | "brainstorm" | "propose-seed" | "propose-merge" | "spec-items" | "taste-judge" | "seed" | "ranking" | "loopback" | "web-research" | "research-seed" | "research-judge" | "research-report" | "critic" | "round" | "merge" | "vote" | "sort" | "compress" | "quick-spec" | "coverage" | "patch" | "review" | "build-plan" | "build-slice" | "build-fix";
export type ResponseKind = Exclude<CallKind, "probe">;
export type Priority = "must" | "should" | "nice";
export type ToolMode = "none" | "web" | "edit" | "scan" | "build";
export interface ContextFile { name: string; text: string }
export interface ScannedContextFile { path: string; reason: string }
export interface EditSeedFile { path: string; text: string }
export interface DeviationInput { change: string; why: string; gain: string; cost: string; size: "small" | "big"; literal?: string }
export interface Approach { text: string; deviations: DeviationInput[]; parts: string[]; steps: string[] }
export interface JudgedChange { approach?: string; change: string; size: "small" | "big" }
export interface NoteDecision { id: string; status: "keep" | "old"; reason?: string }
export interface DroppedNote { id: string; reason: string }
export interface CoverageItem { ref: string; status: "in" | "dropped" | "lost"; what?: string; reason?: string }
export interface Finding { severity: "blocker" | "minor"; text: string }
export interface ResponseMap {
  "context-scan": { summary: string; files: ScannedContextFile[] };
  "un-mutate": { summary: string };
  intent: { text: string; questions: string[] };
  /** One brainstorm round after a "Chat more" reply: playback, the calls it made, approaches, and its next questions. */
  brainstorm: { text: string; questions: string[] };
  seed: Approach;
  ranking: { ranking: string[]; reasons: string; keep: { approach: string; text: string }[]; changes: JudgedChange[] };
  /** A top seed asked back: its own approach's potential issues, and a contrarian approach that avoids them. */
  loopback: { issues: string; approach: Approach };
  /** Post-seeding web research: answers concrete questions and unknowns for downstream rounds. */
  "web-research": { questions: string[]; findings: string; sources: string[]; text: string };
  /** Research-only run: one blind brief of what must be found out. */
  "research-seed": { questions: string[]; text: string };
  /** Research-only run: one judge's rating of how well the findings are supported. */
  "research-judge": { supported: string; weak: string; gaps: string; priorities: string; text: string };
  /** Research-only run: the whole of research-report.md. */
  "research-report": { report: string };
  critic: { angle: "holds" | "challenger"; other: string; reasoning: string; challenger?: Approach };
  round: { additions: { priority: Priority; text: string }[]; disputes: { id: string; reason: string }[]; challenger?: Approach; claim?: string; cost?: string };
  /** The champion with a round's notes worked in: the same approach format as a seed. */
  merge: Approach;
  vote: { winner: "A" | "B" | "none"; differences: string; changes: JudgedChange[] };
  sort: { notes: NoteDecision[] };
  compress: { spec: string; dropped: DroppedNote[] };
  coverage: { items: CoverageItem[] };
  patch: { spec: string };
  review: { findings: Finding[]; text: string };
  scout: { summary: string; findings: string };
  "scout-merge": { summary: string; codebaseMap: string };
  "quick-spec": { spec: string };
  "spec-items": { summary: string; proposals: ProposalItem[] };
  "propose-seed": { summary: string; proposals: Omit<ProposalItem, "id">[] };
  "propose-merge": { summary: string; proposals: ProposalItem[] };
  "taste-judge": { reasoning: string; decisions: ShadowPrediction[] };
  "build-plan": { summary: string; slices: BuildSlice[] };
  "build-slice": { summary: string; verification: string };
  "build-fix": { summary: string; resolution: string };
  "memory-search": { summary: string; entryIds: string[] };
  "memory-check": { summary: string; contradictions: { entryId: string; promptConflict: string; reason: string }[] };
  "memory-scan": { summary: string; candidates: CandidateLesson[] };
  "memory-curate": { summary: string; operations: MemoryDiffOp[] };
}

/**
 * Brainstorm (--brainstorm) in intent.md. Round 1 is the intent step's own "## Questions". A "Chat more" reply to
 * round N is saved as "## From the user, brainstorm N"; the model's next round follows as "## Brainstorm round N+1"
 * with its Playback, Calls I made, Approaches and Questions as ### subsections. The final reply stays "## From the user".
 */
export const BRAINSTORM_ROUND_HEADING = "Brainstorm round";
export const BRAINSTORM_REPLY_HEADING = "From the user, brainstorm";
/** A detail line of the question above it, indented or not: "- Why I'm asking: …", "- Options: a | b | c", "- My pick: …". */
export const QUESTION_DETAIL = /^\s*(?:[-*+]\s+)?(?:Why I'm asking|Options|My pick):/i;

/** How far a brainstorm got: the latest round the model asked (1 is the intent step) and the latest one answered with "Chat more". */
export function brainstormProgress(intent: string): { asked: number; replied: number } {
  const highest = (heading: string): number => {
    let top = 0;
    for (const match of intent.matchAll(new RegExp(`^## ${heading} (\\d+)[ \\t]*$`, "gm"))) top = Math.max(top, Number(match[1]));
    return top;
  };
  return { asked: Math.max(1, highest(BRAINSTORM_ROUND_HEADING)), replied: highest(BRAINSTORM_REPLY_HEADING) };
}
export interface ValidationContext { labels?: string[]; noteIds?: string[]; inactiveNoteIds?: string[]; coverageRefs?: string[]; proposalIds?: string[]; memoryIds?: string[]; yourCall?: boolean }
export interface PromptInput {
  kind: ResponseKind;
  idea?: string;
  files?: string[];
  scanPrompt?: string;
  repoFiles?: string[];
  existingContext?: string[];
  intent?: string;
  /** Intent step: ask brainstorm-quality questions (--brainstorm). */
  brainstorm?: boolean;
  /** Brainstorm call: the round being asked (2 for the first "Chat more"). */
  round?: number;
  context?: ContextFile[];
  champion?: string;
  oldChampion?: string;
  notes?: string;
  deviations?: string;
  rejected?: string;
  decisions?: string;
  approaches?: { label: string; text: string }[];
  lens?: string;
  /** A name from PERSONALITIES (prompts.ts); absent for neutral stages. */
  personality?: PersonalityName;
  focus?: string;
  /** Loopback: the asked-back seed's own approach, the judges' reasons about it, and its place in the first judge. */
  ownApproach?: string;
  feedback?: string;
  standing?: { place: number; total: number };
  yourCall?: string;
  spec?: string;
  dropped?: string;
  coverageRefs?: { ref: string; text: string }[];
  lost?: CoverageItem[];
  /** Minimum combined web_search + web_fetch requests required for a web-research call. */
  minWebRequests?: number;
  /** Research-only run: the blind briefs, the layer being researched, and what earlier layers found. */
  researchBriefs?: string;
  layer?: { n: number; of: number };
  findings?: string;
  /** Research-only run: the judges' ratings the report writer follows. */
  ratings?: string;
  /** Deep-scan scout angle, existing AGENTS.md sections, and scout findings to merge. */
  scoutAngle?: string;
  existingAgentsPinned?: string;
  existingAgentsMap?: string;
  scoutFindings?: { id: string; angle: string; text: string }[];
  /** Propose & Taste-Judge inputs. */
  tasteHistory?: string;
  proposalCandidates?: { id: string; text: string }[];
  proposalsText?: string;
  proposalIds?: string[];
  allowedAutoSizes?: string[];
  maxApprove?: number;
  /** Worktree build inputs. */
  agentsMap?: string;
  websiteReference?: string;
  /** Where the build agent's file tools find the saved site: the recovered source and one outline per captured page. */
  referencePath?: string;
  slice?: BuildSlice;
  conflictFiles?: string[];
  conflictDiff?: string;
  failureReport?: string;
  /** Owner preference memory & harness transcript scan inputs. */
  memoryCatalog?: string;
  memoryEntries?: { id: string; category: string; text: string }[];
  transcriptChunk?: string;
  harnesses?: string[];
  curateSource?: "prompt-morph" | "never-again" | "harness-scan" | "proposal-feedback";
  projectCategoryId?: string;
  scanCandidates?: CandidateLesson[];
  userFeedback?: string;
}
export interface ModelRequest {
  id: string;
  kind: CallKind;
  attempt: number;
  model?: string;
  system: string;
  prompt: string;
  tools: ToolMode;
  /** Working folder: sandboxed edit folder when `tools === "edit"`, or the repository folder (read-only) when `tools === "scan"`. */
  workDir?: string;
  /** With `tools === "build"`: a folder outside the worktree the agent may read but is not building, such as the captured site. */
  referenceDir?: string;
  /** Relative paths inside `workDir` the agent is permitted to read and edit. */
  editFiles?: string[];
  /** Minimum combined web_search + web_fetch requests this call must execute. */
  minWebRequests?: number;
  thinking: Thinking;
  timeoutMs: number;
}
export interface ModelOutput {
  text: string;
  stderr: string;
  command: string[];
  exitCode: number;
  timedOut: boolean;
  /** The model spent its whole output token limit before it finished its answer. */
  outputLimit?: boolean;
  /** System sleep interrupted this attempt before it could finish normally. */
  sleepInterrupted?: boolean;
  /** Number of web_search / web_fetch tool calls executed during this attempt, when countable. */
  webRequests?: number;
  /** Thinking tokens the provider reported for this attempt. Absent when it reports none; the caller then counts the streamed thinking. */
  thinkingTokens?: number;
}
export type ModelStart = (command: string[], cwd: string) => Promise<void>;
/** One piece of a model's streamed reply: its thinking or its answer text, as it arrives. */
export type ModelChunk = { kind: "thinking" | "text"; text: string };
export type ModelStream = (chunk: ModelChunk) => void;
export interface ModelBackend {
  /** `onStream` gets the reply as it arrives; the returned `text` stays the authoritative answer. */
  callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput>;
  /**
   * The model the user has set as this backend's default right now, if any. A run
   * saves it when it starts, so a later change to that default can't switch models mid-run.
   */
  defaultModel?(): Promise<string | undefined>;
}
