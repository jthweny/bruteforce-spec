import type { PersonalityName } from "./prompts.ts";
export type Thinking = "max" | "xhigh" | "high" | "medium" | "low";
export type CallKind = "probe" | "context-scan" | "un-mutate" | "intent" | "seed" | "ranking" | "loopback" | "critic" | "round" | "merge" | "vote" | "sort" | "compress" | "coverage" | "patch" | "review";
export type ResponseKind = Exclude<CallKind, "probe">;
export type Priority = "must" | "should" | "nice";
export type ToolMode = "none" | "web" | "edit" | "scan";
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
  seed: Approach;
  ranking: { ranking: string[]; reasons: string; keep: { approach: string; text: string }[]; changes: JudgedChange[] };
  /** A top seed asked back: its own approach's potential issues, and a contrarian approach that avoids them. */
  loopback: { issues: string; approach: Approach };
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
}
export interface ValidationContext { labels?: string[]; noteIds?: string[]; inactiveNoteIds?: string[]; coverageRefs?: string[]; yourCall?: boolean }
export interface PromptInput {
  kind: ResponseKind;
  idea?: string;
  files?: string[];
  scanPrompt?: string;
  repoFiles?: string[];
  existingContext?: string[];
  intent?: string;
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
  /** Relative paths inside `workDir` the agent is permitted to read and edit. */
  editFiles?: string[];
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
