import type { CallRecord } from "../caller.ts";
import type { BackendModelInfo, BackendModelsCatalog } from "../backends/models.ts";
import type { BackendModelPrefs, ExclusionChange, StrategyPickChange } from "../backends/model-prefs.ts";
import type { BackendPricingCatalog, CatalogDiffSummary, CatalogModelDelta, CatalogPriceDelta, ManualPricingMap, PricedModelInfo, ProviderConcurrencyStatus, UnpricedProviderInfo } from "../backends/pricing.ts";
import type { StageControlKey, Thinking } from "../contracts.ts";
import type { FlagValue } from "../flags.ts";
import type { MemoryCheckArtifact, MemoryPrefs, MemoryReviewMode, MemoryStoreData, PendingMemoryProposal } from "../memory.ts";
import type { HarnessScanMode, HarnessScanProgress, HarnessSourceStatus } from "../memory-scan.ts";
import type { StatusView } from "../run.ts";
import type { RunPause, RunState, Stage } from "../store.ts";
import type { ProposalsArtifact } from "../taste.ts";
import type { Chain } from "../chain.ts";

export type ApiError = { error: string };
export type RunStatus = StatusView["status"];
export type { CallRecord, RunState, Stage };
export type CallAttempt = CallRecord["attempts"][number];
export type { BackendModelInfo, HarnessScanMode, HarnessScanProgress, HarnessSourceStatus, MemoryCheckArtifact, MemoryPrefs, MemoryStoreData, PendingMemoryProposal, CatalogDiffSummary, CatalogModelDelta, CatalogPriceDelta, PricedModelInfo, ProviderConcurrencyStatus, UnpricedProviderInfo, ManualPricingMap };
export type SettingField = { name: string; value?: FlagValue; arg?: string; choices?: readonly string[]; help: string; default?: string; min?: number };
export type BackendInfo = { name: "omp" | "claude" | "codex" | "openai"; available: boolean; defaultModel?: string };
export type SiteMappingSecretsStatus = {
  browserbase: { apiKeyConfigured: boolean; projectIdConfigured: boolean; ready: boolean };
  brokerVault: { keyConfigured: boolean };
};
export type CredentialValueUpdate =
  | { action: "set"; value: string }
  | { action: "clear" };
export type BrokerKeyUpdate = CredentialValueUpdate | { action: "generate" };
export type SiteMappingCredentialUpdateRequest = {
  browserbaseApiKey?: CredentialValueUpdate;
  browserbaseProjectId?: CredentialValueUpdate;
  brokerVaultKey?: BrokerKeyUpdate;
};
export type SiteMappingCredentialUpdateResponse = { ok: true; message: string; status: SiteMappingSecretsStatus };
/** A site the user signed in to for capture. The Browserbase context id stays on the server. */
export type SiteSignIn = { origin: string; savedAt: string };
/** Saved sign-ins, the live browser that is open for signing in right now, and whether the Browserbase keys are set on the server. */
export type SiteSignInState = { ready: boolean; signIns: SiteSignIn[]; pending?: { origin: string; liveViewUrl: string } };
export type SiteSignInRequest =
  | { action: "start"; url: string }
  | { action: "save" }
  | { action: "cancel" }
  | { action: "forget"; origin: string };
export type DashboardMeta = { version: string; cwd: string; out: string; settings: SettingField[]; backends: BackendInfo[]; detectedBackend?: BackendInfo["name"]; tasteCount: number; memoryPrefs: MemoryPrefs; projectCategoryId: string; siteMapping: SiteMappingSecretsStatus };
export type BackendModelsResponse = BackendModelsCatalog;
export type BackendPricingResponse = BackendPricingCatalog;
export type RunSummary = {
  id: string; dir: string; shortName: string; createdAt: string; status: RunStatus; stage: Stage; round: number; calls: number; maxCalls: number;
  seedsPerRound: number; parallel: number; championVersion: number; backend: string; model?: string; activeMs: number; timeLimit?: string;
  lastDecision?: string; error?: string; pause?: RunPause; pid?: number; needsMemoryReview?: boolean;
  /** Absolute path of research-report.md once a research-only run has written it; a later run takes it as a context file. */
  researchReport?: string;
};
export type RunFile = { path: string; size: number; mtimeMs: number };
export type ResumeView = { values: Record<string, string>; locked: Record<string, string>; upcoming: StageControlKey[] };
export type RunDetail = { summary: RunSummary; state: RunState; calls: CallRecord[]; files: RunFile[]; intent?: string; resume?: ResumeView; proposals?: ProposalsArtifact; memoryCheck?: MemoryCheckArtifact };
export type ScannedFile = { path: string; reason: string };
export const liveFiles = (promptFile: string): { thinking: string; output: string } => {
  const base = promptFile.replace(/\.prompt\.md$/, "");
  return { thinking: `${base}.thinking.md`, output: `${base}.out.md` };
};
export type LiveChunk = { path: string; offset: number; text: string; reset: boolean };
export type RunEvent = { type: "detail"; data: RunDetail } | { type: "chunk"; data: LiveChunk };
export type IdeaInput = { kind: "text"; text: string } | { kind: "path"; path: string };
export type StartRunRequest = { idea: IdeaInput; settings: Record<string, string | number | boolean | string[]>; timeLimitMinutes?: number; loops?: number; clone?: boolean };
export type StartRunResponse = { run: string };
/** One slot of a sequence: the same request a single run takes, the mode card it came from, and whether it builds the spec of a step before it. */
export type SequenceStepRequest = { label: string; mode: string; request: StartRunRequest; buildsPreviousSpec?: boolean };
export type SequenceStartRequest = { name?: string; steps: SequenceStepRequest[] };
/** A sequence as stored: its steps in run order, each with its status and the folder name of the run it started. */
export type SequenceView = Chain;
export type AnswerRequest = { answers: string; chatMore?: boolean };
export type ResumeRequest = { settings?: StartRunRequest["settings"]; maxCalls?: number; maxRounds?: number; timeLimitMinutes?: number; callTimeoutMinutes?: number; parallel?: number; followUp?: string; moreRounds?: number };
export type ActionResponse = { ok: true; message: string };
export type PathSuggestions = { entries: { path: string; dir: boolean }[] };
export type ScanContextRequest = { idea: IdeaInput; prompt?: string; backend?: BackendInfo["name"]; model?: string; existing?: string[] };
export type ScanContextResponse = { summary: string; files: ScannedFile[] };
export type MemoryEditRequest = { action: "add-entry" | "update-entry" | "delete-entry" | "add-category"; selectedIds?: string[]; entryId?: string; category?: string; categoryLabel?: string; id?: string; label?: string; text?: string; description?: string };
export type MemoryStateResponse = { store: MemoryStoreData; currentProjectCategoryId: string; prefs: MemoryPrefs; pending: PendingMemoryProposal[]; harnesses: HarnessSourceStatus[]; activeScan?: HarnessScanProgress };
export type MemoryPrefPatch = Partial<MemoryPrefs> & { operation?: "set-review-mode" };
export type ResolveMemoryProposalRequest = { action?: "approve" | "dismiss"; selectedOpIndices?: number[] };
export type StartHarnessScanRequest = { mode: HarnessScanMode; harnesses?: string[]; backend?: BackendInfo["name"]; reviewMode?: MemoryReviewMode; parallel?: number; thinking?: Thinking; model?: string };
export type NeverAgainRequest = { dismiss?: boolean; feedback?: string; selectedOpIndices?: number[]; backend?: BackendInfo["name"]; thinking?: Thinking; model?: string };
export type NeverAgainResponse = { ok: true; message: string; proposal?: PendingMemoryProposal };
export type ModelPrefsResponse = BackendModelPrefs;
export type ModelExclusionRequest = { backend: BackendInfo["name"] } & ExclusionChange;
export type StrategyPickRequest = { backend: BackendInfo["name"] } & StrategyPickChange;
export type PricingOverrideRequest = { backend?: BackendInfo["name"]; targetKey: string; inputPerMillion?: number; outputPerMillion?: number; clear?: boolean };
