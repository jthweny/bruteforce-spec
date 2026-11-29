/**
 * The HTTP contract between the dashboard server (src/dashboard/server.ts, Node or Bun)
 * and the browser app (src/dashboard/app). Types only, so the browser bundle pulls in no server code.
 *
 * Routes (all JSON unless noted; errors are `ApiError` with a 4xx/5xx status):
 *   GET  /api/meta                      → DashboardMeta
 *   GET  /api/runs                      → RunSummary[] (newest first)
 *   POST /api/runs        StartRunRequest   → StartRunResponse
 *   GET  /api/runs/:id                  → RunDetail
 *   GET  /api/runs/:id/file?path=<rel>  → text/plain file content (path relative to the run folder)
 *   GET  /api/runs/:id/events           → text/event-stream of RunEvent (see below)
 *   POST /api/runs/:id/answer  AnswerRequest → ActionResponse
 *   POST /api/runs/:id/resume  ResumeRequest → ActionResponse
 *   POST /api/runs/:id/stop                  → ActionResponse
 *   GET  /api/paths?prefix=<text>       → PathSuggestions (files and folders under the dashboard's cwd, for idea and context pickers)
 *   POST /api/scan-context ScanContextRequest → ScanContextResponse (read-only agent scan of cwd for relevant context files)
 *
 * POST bodies must be sent with `content-type: application/json`; the server rejects other
 * content types and any request whose Host or Origin is not the dashboard's own address.
 */
import type { CallRecord } from "../caller.ts";
import type { FlagValue } from "../flags.ts";
import type { StatusView } from "../run.ts";
import type { RunState, Stage } from "../store.ts";

export type ApiError = { error: string };

export type RunStatus = StatusView["status"];
export type { CallRecord, RunState, Stage };
export type CallAttempt = CallRecord["attempts"][number];

/** One run setting the start form can set, mirroring SETTING_FLAGS (src/flags.ts). */
export type SettingField = {
  /** The CLI flag name without dashes, e.g. "max-calls". */
  name: string;
  value?: FlagValue;
  arg?: string;
  choices?: readonly string[];
  help: string;
  default?: string;
};

export type BackendInfo = {
  name: "omp" | "claude" | "codex" | "openai";
  /** Installed on PATH (or configured, for openai). */
  available: boolean;
  /** The backend's own default model right now, if it has one. */
  defaultModel?: string;
};

export type DashboardMeta = {
  version: string;
  /** The folder the dashboard was started in; idea and context paths are relative to it. */
  cwd: string;
  /** The parent folder of the run folders it lists. */
  out: string;
  settings: SettingField[];
  backends: BackendInfo[];
  /** The backend `bruteforce-spec new` picks when none is named. */
  detectedBackend?: BackendInfo["name"];
};

export type RunSummary = {
  /** The run folder's name; the `:id` in every run route. */
  id: string;
  dir: string;
  shortName: string;
  createdAt: string;
  status: RunStatus;
  stage: Stage;
  round: number;
  calls: number;
  maxCalls: number;
  /** Requests each challenge round sends at once, before its merge. */
  seedsPerRound: number;
  /** Calls allowed at the same time right now; a rate limit halves it. */
  parallel: number;
  championVersion: number;
  backend: string;
  model?: string;
  /** Active run time so far, across resumes. */
  activeMs: number;
  /** The run's --time-limit as given, like "90m". */
  timeLimit?: string;
  lastDecision?: string;
  error?: string;
  /** Process id while a process holds the run lock. */
  pid?: number;
};

export type RunFile = { path: string; size: number; mtimeMs: number };

export type RunDetail = {
  summary: RunSummary;
  state: RunState;
  /** Every call record in calls/*.json, in start order. */
  calls: CallRecord[];
  /** Every file in the run folder, relative paths, sorted. Lock and temporary files are left out. */
  files: RunFile[];
  /** intent.md, when it exists. */
  intent?: string;
};

export type IdeaInput = { kind: "text"; text: string } | { kind: "path"; path: string };

export type StartRunRequest = {
  idea: IdeaInput;
  /** Keyed by CLI flag name (SettingField.name). true sets an on/off flag; lists are joined with commas. Unset keys keep their defaults. */
  settings: Record<string, string | number | boolean | string[]>;
  /** Soft cap on active time, in whole minutes. Sent to the CLI as --time-limit <n>m. */
  timeLimitMinutes?: number;
};
export type StartRunResponse = { run: string };

export type AnswerRequest = { answers: string };

/**
 * Only the limits a resume may change (RESUME_LIMITS in src/settings.ts), plus a follow-up. A follow-up or more rounds
 * also continue a completed run: it reopens its rounds and writes the spec again as a new pass.
 */
export type ResumeRequest = {
  maxCalls?: number;
  maxRounds?: number;
  timeLimitMinutes?: number;
  callTimeoutMinutes?: number;
  parallel?: number;
  /** How the spec should be adjusted, word for word; logged as a must note and merged in by the next rounds. */
  followUp?: string;
  /** Extra challenge rounds past the current cap. A completed run gets 3 when only followUp is given. */
  moreRounds?: number;
};

export type ActionResponse = { ok: true; message: string };

export type PathSuggestions = { entries: { path: string; dir: boolean }[] };

export type ScanContextRequest = {
  idea: IdeaInput;
  /** Optional specific prompt telling the scanner what information or files to look for. */
  prompt?: string;
  backend?: BackendInfo["name"];
  model?: string;
  /** Already selected context paths. */
  existing?: string[];
};
export type ScannedFile = { path: string; reason: string };
export type ScanContextResponse = { summary: string; files: ScannedFile[] };

/**
 * Live files: while an attempt runs, the backend streams into
 *   calls/<id>.<n>.thinking.md   the model's thinking (kept after the call)
 *   calls/<id>.<n>.out.md        the answer text so far (replaced by the final answer when the call ends)
 * Both are derived from the attempt's promptFile by swapping ".prompt.md". Either may not exist yet.
 */
export const liveFiles = (promptFile: string): { thinking: string; output: string } => {
  const base = promptFile.replace(/\.prompt\.md$/, "");
  return { thinking: `${base}.thinking.md`, output: `${base}.out.md` };
};

/**
 * Server-sent events on /api/runs/:id/events. Each SSE message has `event: <type>` and JSON `data`.
 * - "detail": a full RunDetail, sent on connect and whenever state.json, a call record or the file list changes.
 * - "chunk": text appended to a live file of a running attempt. Sent from offset 0 on connect.
 *   `reset: true` means the file was replaced (e.g. by the final answer): drop what you have and use `text`.
 */
export type LiveChunk = { path: string; offset: number; text: string; reset: boolean };
export type RunEvent = { type: "detail"; data: RunDetail } | { type: "chunk"; data: LiveChunk };
