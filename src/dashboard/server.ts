import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { backendDefaultModel, backendExecutable, createBackend, detectBackend } from "../backends/index.ts";
import { listBackendModels } from "../backends/models.ts";
import { applyExclusionChange, applyStrategyPickChange, loadModelPrefs } from "../backends/model-prefs.ts";
import { discoverBackendPricing, saveManualPricingOverride } from "../backends/pricing.ts";
import { which } from "../backends/process.ts";
import type { CallRecord } from "../caller.ts";
import { scanRepositoryContext } from "../context-scan.ts";
import { detach, jsonEvents, startDetached, type DetachedRun } from "../detach.ts";
import { chainDir, createChain, listChains, readChain, requestChainStop, type ChainStepInput } from "../chain.ts";
import type { Thinking } from "../contracts.ts";
import { brokerVaultKeyProblem, loadSavedCredentials, siteMappingSecretsStatus, updateSavedCredentials, type SiteMappingEnvChanges } from "../env.ts";
import { resumeArgs } from "../resume-args.ts";
import { browserbaseAccess, deleteContext, openSignIn, type SignInSession } from "../site-mapping/browserbase.ts";
import { forgetSignIn, loadSignIns, saveSignIn } from "../site-mapping/sign-ins.ts";
import { SETTING_FLAGS } from "../flags.ts";
import { THINKING_LEVELS_ORDER } from "../contracts.ts";
import { AGENTS, type Agent } from "../install.ts";
import {
  applyMemoryDiffOps,
  formatMemoriesForCatalog,
  loadMemoryPrefs,
  loadMemoryStore,
  loadPendingMemoryProposals,
  projectCategoryForRepo,
  resolvePendingMemoryProposal,
  saveMemoryPrefs,
  saveMemoryStore,
  stagePendingMemoryProposal,
  type MemoryCheckArtifact,
  type MemoryPrefs,
} from "../memory.ts";
import {
  inspectHarnessSources,
  normalizeCuratedOps,
  runHarnessMemoryScan,
  type HarnessScanProgress,
} from "../memory-scan.ts";
import { parseResponse } from "../parse.ts";
import { PACKAGE_ROOT } from "../paths.ts";
import { buildPrompt, SYSTEM_PROMPT } from "../prompts.ts";
import { runSummary, listRuns } from "../runs.ts";
import { BACKENDS } from "../settings.ts";
import { mimicGuidePathProblem } from "../mimic-guide-input.ts";
import { DEFAULT_MIMIC_IDEA, mimicUrlProblem } from "../mimic-url.ts";
import { RunFolder } from "../store.ts";
import { hasUnfinishedBuild, prepareResume, resumeView } from "../resume-plan.ts";
import { DEFAULT_PROPOSE_IDEA, loadTasteLedger, type ProposalsArtifact } from "../taste.ts";
import {
  liveFiles,
  type ActionResponse,
  type AnswerRequest,
  type BackendInfo,
  type BackendModelsResponse,
  type BackendPricingResponse,
  type DashboardMeta,
  type LiveChunk,
  type MemoryEditRequest,
  type MemoryStateResponse,
  type NeverAgainRequest,
  type NeverAgainResponse,
  type PathSuggestions,
  type ModelExclusionRequest,
  type ModelPrefsResponse,
  type PricingOverrideRequest,
  type ResolveMemoryProposalRequest,
  type ResumeRequest,
  type RunDetail,
  type RunFile,
  type ScanContextRequest,
  type ScanContextResponse,
  type StartHarnessScanRequest,
  type SiteMappingCredentialUpdateRequest,
  type SiteMappingCredentialUpdateResponse,
  type SiteSignInRequest,
  type SiteSignInState,
  type SequenceStartRequest,
  type SequenceView,
  type StartRunRequest,
  type StrategyPickRequest,
  type StartRunResponse,
} from "./api.ts";

export interface DashboardOptions { out: string; cwd: string; port: number; version: string; openSignIn?: typeof openSignIn }
export interface Dashboard { url: string; close(): Promise<void> }

/** The file a live dashboard records itself in, so `bruteforce-spec dashboard --detach` and the MCP tool reuse it. */
export const DASHBOARD_FILE = ".dashboard.json";
export type DashboardRecord = { pid: number; url: string; port: number };

const BODY_LIMIT = 1024 * 1024;
const POLL_MS = 400;
const HEARTBEAT_MS = 15_000;
/** The dashboard always passes its own --out, so the form never sets it. */
const FORM_FLAGS = SETTING_FLAGS.filter(flag => flag.name !== "out");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".map": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8",
};

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const credentialValueUpdateSchema = z.union([
  z.object({ action: z.literal("set"), value: z.string().min(1).max(512) }).strict(),
  z.object({ action: z.literal("clear") }).strict(),
]);
const siteMappingCredentialUpdateSchema = z.object({
  browserbaseApiKey: credentialValueUpdateSchema.optional(),
  browserbaseProjectId: credentialValueUpdateSchema.optional(),
  brokerVaultKey: z.union([credentialValueUpdateSchema, z.object({ action: z.literal("generate") }).strict()]).optional(),
}).strict().refine(value => Object.values(value).some(Boolean));
const siteSignInRequestSchema = z.union([
  z.object({ action: z.literal("start"), url: z.string().min(1).max(2048) }).strict(),
  z.object({ action: z.literal("save") }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
  z.object({ action: z.literal("forget"), origin: z.string().min(1).max(300) }).strict(),
]);

function siteMappingCredentialChanges(input: unknown): SiteMappingEnvChanges {
  const parsed = siteMappingCredentialUpdateSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "Credential update is invalid.");
  const request: SiteMappingCredentialUpdateRequest = parsed.data;
  const changes: SiteMappingEnvChanges = {};
  if (request.browserbaseApiKey?.action === "set") {
    if (!/^[A-Za-z0-9._~+/=-]{16,512}$/.test(request.browserbaseApiKey.value)) throw new HttpError(400, "Browserbase API key is invalid.");
    changes.browserbaseApiKey = request.browserbaseApiKey.value;
  } else if (request.browserbaseApiKey?.action === "clear") changes.browserbaseApiKey = null;
  if (request.browserbaseProjectId?.action === "set") {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(request.browserbaseProjectId.value)) throw new HttpError(400, "Browserbase project ID is invalid.");
    changes.browserbaseProjectId = request.browserbaseProjectId.value;
  } else if (request.browserbaseProjectId?.action === "clear") changes.browserbaseProjectId = null;
  if (request.brokerVaultKey?.action === "set") {
    const problem = brokerVaultKeyProblem(request.brokerVaultKey.value);
    if (problem) throw new HttpError(400, problem);
    changes.brokerVaultKey = request.brokerVaultKey.value;
  } else if (request.brokerVaultKey?.action === "generate") changes.brokerVaultKey = randomBytes(32).toString("base64");
  else if (request.brokerVaultKey?.action === "clear") changes.brokerVaultKey = null;
  return changes;
}

/** Serves the dashboard on 127.0.0.1 only. `port` 0 picks a free port; a busy port falls back to a free one. */
export async function serveDashboard(options: DashboardOptions): Promise<Dashboard> {
  const cwd = resolve(options.cwd);
  await loadSavedCredentials();
  const out = resolve(options.out);
  const baseMeta = await dashboardMeta(options.version, cwd, out);
  const assets = staticAssets();
  const streams = new Set<() => void>();
  const modelCache = new Map<BackendInfo["name"], { expiresAt: number; value: BackendModelsResponse }>();
  const pricingCache = new Map<BackendInfo["name"], { expiresAt: number; value: BackendPricingResponse }>();
  const pricingInFlight = new Map<BackendInfo["name"], Promise<BackendPricingResponse>>();
  let credentialWriteTail: Promise<void> = Promise.resolve();
  const saveCredentials = (changes: SiteMappingEnvChanges) => {
    const saved = credentialWriteTail.then(() => updateSavedCredentials(changes));
    credentialWriteTail = saved.then(() => undefined, () => undefined);
    return saved;
  };
  const startSignIn = options.openSignIn ?? openSignIn;
  let pendingSignIn: { origin: string; session: SignInSession } | undefined;
  let signInTail: Promise<void> = Promise.resolve();
  let closing = false;
  const signInState = async (): Promise<SiteSignInState> => ({
    ready: browserbaseAccess() !== undefined,
    signIns: (await loadSignIns()).map(({ origin, savedAt }) => ({ origin, savedAt })),
    ...(pendingSignIn ? { pending: { origin: pendingSignIn.origin, liveViewUrl: pendingSignIn.session.liveViewUrl } } : {}),
  });
  /** One sign-in browser at a time: the user signs in through Browserbase's live view, then saves or cancels it here. */
  const changeSignIn = async (request: SiteSignInRequest): Promise<SiteSignInState> => {
    const access = browserbaseAccess();
    if (request.action === "start") {
      if (closing) throw new HttpError(503, "The dashboard is closing.");
      const problem = mimicUrlProblem(request.url);
      if (problem) throw new HttpError(400, problem);
      if (!access) throw new HttpError(400, "Add the Browserbase API key and project ID first.");
      if (pendingSignIn) throw new HttpError(409, "A sign-in browser is already open. Save or cancel it first.");
      const address = request.url.trim();
      const session = await startSignIn(access, address);
      if (closing) {
        await session.discard();
        throw new HttpError(503, "The dashboard is closing.");
      }
      pendingSignIn = { origin: new URL(address).origin, session };
    } else if (request.action === "forget") {
      const removed = await forgetSignIn(request.origin);
      if (removed && access) await deleteContext(access, removed.contextId).catch(() => undefined);
    } else {
      const pending = pendingSignIn;
      if (!pending) throw new HttpError(409, "No sign-in browser is open.");
      if (request.action === "save") {
        // Ending the session is what makes Browserbase store its cookies in the context.
        // Keep `pendingSignIn` intact until close and save succeed so a failure remains retryable or cancellable.
        await pending.session.close();
        const replaced = await saveSignIn({ origin: pending.origin, contextId: pending.session.contextId, savedAt: new Date().toISOString() });
        pendingSignIn = undefined;
        if (replaced?.contextId) await pending.session.deleteContext(replaced.contextId).catch(() => undefined);
      } else {
        pendingSignIn = undefined;
        await pending.session.discard();
      }
    }
    return signInState();
  };
  const queueSignIn = (request: SiteSignInRequest): Promise<SiteSignInState> => {
    if (closing && request.action === "start") {
      return Promise.reject(new HttpError(503, "The dashboard is closing."));
    }
    const changed = signInTail.then(() => changeSignIn(request)).catch((error: unknown) => {
      throw error instanceof HttpError ? error : new HttpError(502, (error as Error).message);
    });
    signInTail = changed.then(() => undefined, () => undefined);
    return changed;
  };
  const scanListeners = new Set<(progress: HarnessScanProgress) => void>();
  let activeScan: HarnessScanProgress | undefined;
  let port = 0;

  const warmPricing = (backendName: BackendInfo["name"], force = false): Promise<BackendPricingResponse> => {
    if (!force) {
      const cached = pricingCache.get(backendName);
      if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
    }
    if (!force) {
      const existing = pricingInFlight.get(backendName);
      if (existing) return existing;
    }
    const job = discoverBackendPricing(backendName, process.env, { forceLive: force })
      .then(catalog => {
        pricingCache.set(backendName, { expiresAt: Date.now() + 180_000, value: catalog });
        modelCache.delete(backendName);
        return catalog;
      })
      .finally(() => {
        if (pricingInFlight.get(backendName) === job) {
          pricingInFlight.delete(backendName);
        }
      });
    pricingInFlight.set(backendName, job);
    return job;
  };

  const backendParam = (raw: string | null | undefined): BackendInfo["name"] => {
    const name = raw || baseMeta.detectedBackend || "omp";
    if (!(BACKENDS as readonly string[]).includes(name)) throw new HttpError(400, `Unknown backend: ${name}.`);
    return name as BackendInfo["name"];
  };

  /** Preference writes validate their input; report those problems as 400s instead of server errors. */
  const badRequestOnError = async <T,>(write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  };

  // Kick off parallel provider pricing discovery immediately when bruteforce-loop starts.
  const bootBackend = (baseMeta.detectedBackend ?? baseMeta.backends.find(b => b.available)?.name ?? "omp") as BackendInfo["name"];
  void warmPricing(bootBackend).catch(() => {});

  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      const status = error instanceof HttpError ? error.status : 500;
      if (response.headersSent) { response.end(); return; }
      json(response, status, { error: (error as Error).message });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // DNS rebinding: a page on another name that resolves here must not reach the API.
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, "Wrong Host header.");
    const url = new URL(request.url ?? "/", `http://${host}`);
    const method = request.method ?? "GET";
    if (method === "POST") {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) throw new HttpError(403, "Cross-origin requests are not allowed.");
      if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) throw new HttpError(415, "POST bodies must be application/json.");
    }
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      return serveAsset(response, await assets, path);
    }
    if (path === "/api/meta" && method === "GET") {
      const [ledger, memoryPrefs] = await Promise.all([
        loadTasteLedger(cwd).catch(() => []),
        loadMemoryPrefs(),
      ]);
      const projCat = projectCategoryForRepo(cwd);
      return json(response, 200, {
        ...baseMeta,
        tasteCount: ledger.length,
        memoryPrefs,
        projectCategoryId: projCat.id,
        siteMapping: siteMappingSecretsStatus(),
      } satisfies DashboardMeta);
    }
    if (path === "/api/site-mapping/credentials" && method === "POST") {
      const changes = siteMappingCredentialChanges(await body<unknown>(request));
      const status = await badRequestOnError(() => saveCredentials(changes));
      return json(response, 200, {
        ok: true,
        message: "Site-mapping credentials saved.",
        status,
      } satisfies SiteMappingCredentialUpdateResponse);
    }
    if (path === "/api/site-mapping/sign-in" && method === "GET") return json(response, 200, await signInState() satisfies SiteSignInState);
    if (path === "/api/site-mapping/sign-in" && method === "POST") {
      const parsed = siteSignInRequestSchema.safeParse(await body<unknown>(request));
      if (!parsed.success) throw new HttpError(400, "Sign-in request is invalid.");
      return json(response, 200, await queueSignIn(parsed.data) satisfies SiteSignInState);
    }
    if (path === "/api/models" && method === "GET") {
      const requested = (url.searchParams.get("backend") ?? baseMeta.detectedBackend ?? "omp") as BackendInfo["name"];
      if (!(BACKENDS as readonly string[]).includes(requested)) throw new HttpError(400, `Unknown backend: ${requested}.`);
      const cached = modelCache.get(requested);
      if (cached && cached.expiresAt > Date.now()) return json(response, 200, cached.value);
      const catalog = await listBackendModels(requested);
      modelCache.set(requested, { expiresAt: Date.now() + 60_000, value: catalog });
      return json(response, 200, catalog satisfies BackendModelsResponse);
    }
    if (path === "/api/pricing" && method === "GET") {
      const requested = (url.searchParams.get("backend") ?? baseMeta.detectedBackend ?? "omp") as BackendInfo["name"];
      if (!(BACKENDS as readonly string[]).includes(requested)) throw new HttpError(400, `Unknown backend: ${requested}.`);
      const force = url.searchParams.get("refresh") === "1";
      const peek = url.searchParams.get("peek") === "1";
      if (!force) {
        const cached = pricingCache.get(requested);
        if (cached && cached.expiresAt > Date.now()) {
          return json(response, 200, cached.value satisfies BackendPricingResponse);
        }
      }
      const job = warmPricing(requested, force);
      if (peek && pricingInFlight.has(requested)) {
        return json(response, 200, {
          backend: requested,
          status: "probing",
          checkedAt: new Date().toISOString(),
          probedProviders: 0,
          pricedModelCount: 0,
          models: [],
          unpricedProviders: [],
          overrides: {},
        } satisfies BackendPricingResponse);
      }
      return json(response, 200, (await job) satisfies BackendPricingResponse);
    }
    if (path === "/api/pricing/override" && method === "POST") {
      const req = await body<PricingOverrideRequest>(request);
      const targetBackend = (req.backend ?? baseMeta.detectedBackend ?? "omp") as BackendInfo["name"];
      if (!(BACKENDS as readonly string[]).includes(targetBackend)) throw new HttpError(400, `Unknown backend: ${targetBackend}.`);
      await saveManualPricingOverride(
        req.targetKey,
        req.clear
          ? undefined
          : {
              inputPerMillion: Number(req.inputPerMillion ?? 0),
              outputPerMillion: Number(req.outputPerMillion ?? 0),
            },
      );
      // Re-price from the last snapshot instead of re-scanning every provider over the network.
      const repriced = await discoverBackendPricing(targetBackend, process.env, { preferSnapshot: true });
      pricingCache.set(targetBackend, { expiresAt: Date.now() + 180_000, value: repriced });
      return json(response, 200, repriced satisfies BackendPricingResponse);
    }
    if (path === "/api/model-prefs" && method === "GET") {
      return json(response, 200, (await loadModelPrefs(backendParam(url.searchParams.get("backend")))) satisfies ModelPrefsResponse);
    }
    if (path === "/api/model-prefs/exclusion" && method === "POST") {
      const req = await body<ModelExclusionRequest>(request);
      const backend = backendParam(req.backend);
      if (req.kind === "reset") {
        return json(response, 200, await applyExclusionChange({ kind: "reset" }, backend));
      }
      if (req.kind !== "provider" && req.kind !== "model") throw new HttpError(400, "kind must be provider, model or reset.");
      const change = { kind: req.kind, key: String(req.key ?? ""), excluded: req.excluded === true };
      return json(response, 200, await badRequestOnError(() => applyExclusionChange(change, backend)));
    }
    if (path === "/api/model-prefs/strategy-pick" && method === "POST") {
      const req = await body<StrategyPickRequest>(request);
      const backend = backendParam(req.backend);
      const change = {
        profile: req.profile,
        target: req.target,
        ...(req.slotIndex === undefined ? {} : { slotIndex: req.slotIndex }),
        ...(typeof req.modelId === "string" ? { modelId: req.modelId } : {}),
      };
      return json(response, 200, await badRequestOnError(() => applyStrategyPickChange(change, backend)));
    }
    if (path === "/api/memory" && method === "GET") {
      return json(response, 200, await memoryState());
    }
    if (path === "/api/memory/prefs" && method === "POST") {
      const patch = await body<Partial<MemoryPrefs>>(request);
      return json(response, 200, await saveMemoryPrefs(patch));
    }
    if (path === "/api/memory/edit" && method === "POST") {
      return json(response, 200, await editMemory(await body<MemoryEditRequest>(request)));
    }
    if (path === "/api/memory/scan" && method === "POST") {
      return json(response, 200, await triggerHarnessScan(await body<StartHarnessScanRequest>(request)));
    }
    if (path === "/api/memory/scan/events" && method === "GET") {
      return scanEvents(request, response);
    }
    const propMatch = /^\/api\/memory\/proposals\/([^/]+)$/.exec(path);
    if (propMatch && method === "POST") {
      return json(response, 200, await handleResolveProposal(decodeURIComponent(propMatch[1]!), await body<ResolveMemoryProposalRequest>(request)));
    }
    if (path === "/api/paths" && method === "GET") return json(response, 200, await suggestPaths(cwd, url.searchParams.get("prefix") ?? ""));
    if (path === "/api/scan-context" && method === "POST") return json(response, 200, await scanContext(await body<ScanContextRequest>(request)));
    if (path === "/api/runs" && method === "GET") return json(response, 200, await listRuns(out));
    if (path === "/api/runs" && method === "POST") return json(response, 200, await startRun(await body<StartRunRequest>(request)));
    if (path === "/api/sequences" && method === "GET") return json(response, 200, await listChains(out) satisfies SequenceView[]);
    if (path === "/api/sequences" && method === "POST") return json(response, 200, await startSequence(await body<SequenceStartRequest>(request)));
    const sequence = /^\/api\/sequences\/([^/]+)(?:\/(resume|stop))?$/.exec(path);
    if (sequence) {
      const found = await readChain(out, decodeURIComponent(sequence[1]!));
      if (!found) throw new HttpError(404, "No such sequence.");
      if (!sequence[2] && method === "GET") return json(response, 200, found satisfies SequenceView);
      if (sequence[2] === "stop" && method === "POST") {
        await requestChainStop(chainDir(out, found.id));
        return json(response, 200, { ok: true, message: "Stop requested. The running step finishes its current calls and stops; the sequence stops with it." } satisfies ActionResponse);
      }
      if (sequence[2] === "resume" && method === "POST") return json(response, 200, await walkSequence(found.id));
      throw new HttpError(405, "Method not allowed.");
    }
    const match = /^\/api\/runs\/([^/]+)(?:\/(file|events|answer|resume|stop|never-again))?$/.exec(path);
    if (!match) throw new HttpError(404, "Not found.");
    const folder = await runFolder(decodeURIComponent(match[1]!));
    const action = match[2];
    if (!action && method === "GET") return json(response, 200, await runDetail(folder));
    if (action === "file" && method === "GET") return sendFile(response, folder, url.searchParams.get("path") ?? "");
    if (action === "events" && method === "GET") return events(request, response, folder);
    if (action === "answer" && method === "POST") return json(response, 200, await answer(folder, await body<AnswerRequest>(request)));
    if (action === "resume" && method === "POST") return json(response, 200, await resume(folder, await body<ResumeRequest>(request)));
    if (action === "stop" && method === "POST") return json(response, 200, await stopRun(folder));
    if (action === "never-again" && method === "POST") return json(response, 200, await handleNeverAgain(folder, await body<NeverAgainRequest>(request)));
    throw new HttpError(405, "Method not allowed.");
  }

  async function runFolder(id: string): Promise<RunFolder> {
    if (!id || id.startsWith(".") || id.includes("/") || id.includes("\\")) throw new HttpError(404, "No such run.");
    const folder = new RunFolder(join(out, id));
    if (!await folder.exists("state.json")) throw new HttpError(404, "No such run.");
    return folder;
  }

  /** The idea a start request names, or the default one its settings imply when the prompt is blank. */
  async function resolveIdea(request: StartRunRequest, isLoop: boolean): Promise<string> {
    const hasMimicSource = request.settings?.["mimic-guide"] !== undefined || Boolean(request.settings?.["mimic-url"]);
    const defaultIdea = hasMimicSource ? DEFAULT_MIMIC_IDEA : isLoop || request.settings?.propose === true ? DEFAULT_PROPOSE_IDEA : undefined;
    const blankIdea = request.idea?.kind === "text" && typeof request.idea.text === "string" && !request.idea.text.trim();
    return defaultIdea && (blankIdea || (hasMimicSource && request.idea === undefined)) ? defaultIdea : ideaArg(cwd, request.idea);
  }

  /** Starts the process that walks a sequence's steps; it outlives this server like any run does. */
  async function walkSequence(id: string): Promise<SequenceView> {
    const dir = chainDir(out, id);
    const child = await detach(["sequence", "run", dir, "--json"], cwd, stdout => jsonEvents(stdout).some(event => event.event === "sequence"));
    if (!jsonEvents(child.stdout).some(event => event.event === "sequence")) throw new HttpError(500, `The sequence did not start: ${child.stdout.trim().slice(-300) || "no output"}`);
    const chain = await readChain(out, id);
    if (!chain) throw new HttpError(404, "No such sequence.");
    return chain;
  }

  /** Validates every slot the way a single run is validated, saves the sequence, and starts walking it. */
  async function startSequence(request: SequenceStartRequest): Promise<SequenceView> {
    if (!Array.isArray(request.steps) || request.steps.length < 2) throw new HttpError(400, "A sequence needs at least two steps.");
    const steps: ChainStepInput[] = [];
    for (const [index, step] of request.steps.entries()) {
      if (!step || typeof step.label !== "string" || !step.label.trim() || typeof step.mode !== "string" || !step.request) throw new HttpError(400, `Step ${index + 1} needs a label, a mode and a run request.`);
      if (step.request.loops !== undefined || step.request.clone) throw new HttpError(400, `Step ${index + 1} (${step.label}): repeating loops and the clone sandbox are not available inside a sequence.`);
      steps.push({
        label: step.label.trim(), mode: step.mode,
        args: [...settingArgs(step.request.settings ?? {}), ...minutes("time-limit", step.request.timeLimitMinutes)],
        idea: await resolveIdea(step.request, false),
        ...(step.buildsPreviousSpec ? { buildsPreviousSpec: true } : {}),
      });
    }
    const chain = await badRequestOnError(() => createChain(out, cwd, typeof request.name === "string" ? request.name : "", steps));
    return walkSequence(chain.id);
  }

  async function startRun(request: StartRunRequest): Promise<StartRunResponse> {
    if (request.loops !== undefined && (!Number.isInteger(request.loops) || request.loops < 1)) {
      throw new HttpError(400, "loops must be a positive whole number.");
    }
    if (request.clone !== undefined && typeof request.clone !== "boolean") {
      throw new HttpError(400, "clone must be true or false.");
    }
    const isLoop = request.loops !== undefined || request.clone === true;
    const hasGuide = request.settings?.["mimic-guide"] !== undefined;
    const resolvedIdea = await resolveIdea(request, isLoop);
    const args = [...settingArgs(request.settings ?? {}), ...minutes("time-limit", request.timeLimitMinutes), "--out", out];
    if (isLoop) {
      args.push(...count("loops", request.loops ?? 1));
      if (request.clone) args.push("--clone");
    }
    args.push("--", resolvedIdea);
    const result = await startDetached(isLoop ? "loop" : "new", args, cwd);
    if (!result.ok && hasGuide) throw new HttpError(500, "The run did not start. Check the local guide file and run settings.");
    return { run: basename(started(result)) };
  }

  async function scanContext(request: ScanContextRequest): Promise<ScanContextResponse> {
    const idea = await ideaArg(cwd, request.idea);
    const ideaText = request.idea?.kind === "path" ? await readFile(idea, "utf8") : idea ?? "";
    const prompt = typeof request.prompt === "string" ? request.prompt.trim() || undefined : undefined;
    const backendName = request.backend ?? detectBackend() ?? (process.env.BRUTEFORCE_SPEC_FAKE_MODEL ? "omp" : undefined);
    if (!backendName || !(BACKENDS as readonly string[]).includes(backendName)) {
      throw new HttpError(400, "No available model backend to run the context scanner.");
    }
    const model = typeof request.model === "string" && request.model.trim()
      ? request.model.trim()
      : await backendDefaultModel(backendName).catch(() => undefined);
    const existing = Array.isArray(request.existing) ? request.existing.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : undefined;
    return scanRepositoryContext({
      idea: ideaText,
      ...(prompt ? { prompt } : {}),
      repoDir: cwd,
      backend: createBackend(backendName),
      ...(model ? { model } : {}),
      ...(existing?.length ? { existing } : {}),
    });
  }

  async function answer(folder: RunFolder, request: AnswerRequest): Promise<ActionResponse> {
    if (typeof request.answers !== "string") throw new HttpError(400, "answers must be a string.");
    if (request.chatMore !== undefined && typeof request.chatMore !== "boolean") throw new HttpError(400, "chatMore must be true or false.");
    const summary = await runSummary(folder);
    if (summary.status !== "awaiting-answers") throw new HttpError(409, `The run is ${summary.status}, not waiting for answers.`);
    started(await startDetached("run", [folder.dir, "--answers", request.answers, ...(request.chatMore ? ["--chat-more"] : [])], cwd, folder.dir));
    return { ok: true, message: request.chatMore ? "Answers saved; the next brainstorm round is on its way." : "Answers saved; the run continues in the background." };
  }

  async function resume(folder: RunFolder, request: ResumeRequest): Promise<ActionResponse> {
    const summary = await runSummary(folder);
    if (request.followUp !== undefined && typeof request.followUp !== "string") throw new HttpError(400, "followUp must be text.");
    const followUp = request.followUp?.trim() ? request.followUp : undefined;
    const keepGoing = followUp !== undefined || request.moreRounds !== undefined;
    const detail = await runDetail(folder);
    const unfinishedBuild = hasUnfinishedBuild(detail.state);
    const resumable = summary.status === "stopped" || summary.status === "paused" || summary.status === "failed" || (summary.status === "completed" && (keepGoing || unfinishedBuild));
    if (!resumable) {
      throw new HttpError(409, summary.status === "completed"
        ? "The run is complete. Add a follow-up or more rounds to keep it going."
        : `The run is ${summary.status}; only a stopped, failed or completed run can be continued.`);
    }
    const args = [
      ...count("max-calls", request.maxCalls), ...count("max-rounds", request.maxRounds), ...minutes("time-limit", request.timeLimitMinutes),
      ...minutes("call-timeout", request.callTimeoutMinutes), ...count("parallel", request.parallel),
      ...count("more-rounds", request.moreRounds), ...(followUp === undefined ? [] : ["--follow-up", followUp]),
      ...(request.settings ? (() => { try { return resumeArgs(request.settings); } catch (error) { throw new HttpError(400, (error as Error).message); } })() : []),
    ];
    const settings = { ...(request.settings ?? {}) };
    for (const [name, value] of [["max-calls", request.maxCalls], ["max-rounds", request.maxRounds], ["parallel", request.parallel]] as const) {
      if (value !== undefined) settings[name] = value;
    }
    if (request.timeLimitMinutes !== undefined) settings["time-limit"] = `${request.timeLimitMinutes}m`;
    if (request.callTimeoutMinutes !== undefined) settings["call-timeout"] = `${request.callTimeoutMinutes}m`;
    try { prepareResume(detail.state, detail.calls, settings, { keepGoing }); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : String(error)); }
    started(await startDetached("run", [folder.dir, ...args], cwd, folder.dir));
    return { ok: true, message: keepGoing ? "Follow-up saved; the run keeps going in the background." : "The run continues in the background." };
  }

  async function stopRun(folder: RunFolder): Promise<ActionResponse> {
    await folder.requestStop();
    const running = await folder.lockHolder();
    return { ok: true, message: running ? "Stop requested. The run finishes its current calls, saves and exits." : "Stop flag written. The run is not running now." };
  }

  async function memoryState(): Promise<MemoryStateResponse> {
    const [store, prefs, proposals, harnesses] = await Promise.all([
      loadMemoryStore(cwd),
      loadMemoryPrefs(),
      loadPendingMemoryProposals(),
      inspectHarnessSources(),
    ]);
    const projCat = projectCategoryForRepo(cwd);
    return {
      store,
      currentProjectCategoryId: projCat.id,
      prefs,
      pending: proposals.filter(item => item.status === "pending"),
      harnesses,
      ...(activeScan ? { activeScan } : {}),
    };
  }

  async function editMemory(req: MemoryEditRequest): Promise<MemoryStateResponse> {
    const store = await loadMemoryStore(cwd);
    if (req.action === "add-category") {
      const id = req.id?.trim().toLowerCase().replace(/[^a-z0-9:_-]+/g, "-").replace(/^-+|-+$/g, "") ?? "";
      const label = req.label?.trim() ?? "";
      if (!id || !label) throw new HttpError(400, "Category id and label are required.");
      if (!store.categories.some(cat => cat.id === id)) {
        const updated = {
          ...store,
          categories: [
            ...store.categories,
            {
              id,
              label,
              description: req.description?.trim() || `Custom category (${label}).`,
              kind: id.startsWith("project:") ? ("project" as const) : ("global" as const),
            },
          ],
        };
        await saveMemoryStore(updated, "manual-add-category");
      }
      return memoryState();
    }
    if (req.action === "add-entry") {
      if (!req.text?.trim() || !req.category) throw new HttpError(400, "Memory text and category are required.");
      const applied = applyMemoryDiffOps(
        store,
        [{ op: "add", category: req.category, ...(req.categoryLabel ? { categoryLabel: req.categoryLabel } : {}), afterText: req.text, reason: "Added manually in dashboard." }],
        "manual",
        cwd,
      );
      await saveMemoryStore(applied.store, "manual-add-entry");
      return memoryState();
    }
    if (req.action === "update-entry") {
      const existing = store.entries.find(item => item.id === req.entryId);
      if (!existing) throw new HttpError(404, `No memory entry ${req.entryId}.`);
      if (!req.text?.trim()) throw new HttpError(400, "Memory text cannot be empty.");
      const applied = applyMemoryDiffOps(
        store,
        [{ op: "update", entryId: existing.id, category: req.category ?? existing.category, beforeText: existing.text, afterText: req.text, reason: "Edited manually in dashboard." }],
        "manual",
        cwd,
      );
      await saveMemoryStore(applied.store, "manual-update-entry");
      return memoryState();
    }
    if (req.action === "delete-entry") {
      const existing = store.entries.find(item => item.id === req.entryId);
      if (!existing) throw new HttpError(404, `No memory entry ${req.entryId}.`);
      const applied = applyMemoryDiffOps(
        store,
        [{ op: "remove", entryId: existing.id, category: existing.category, beforeText: existing.text, reason: "Removed manually in dashboard." }],
        "manual",
        cwd,
      );
      await saveMemoryStore(applied.store, "manual-delete-entry");
      return memoryState();
    }
    throw new HttpError(400, "Invalid memory edit action.");
  }

  async function handleResolveProposal(proposalId: string, req: ResolveMemoryProposalRequest): Promise<MemoryStateResponse> {
    if (req.action !== "approve" && req.action !== "dismiss") {
      throw new HttpError(400, "action must be approve or dismiss.");
    }
    const resolved = await resolvePendingMemoryProposal(
      proposalId,
      req.action,
      Array.isArray(req.selectedOpIndices) ? req.selectedOpIndices : undefined,
      cwd,
    );
    if (resolved.proposal.runId) {
      const targetRun = new RunFolder(join(out, resolved.proposal.runId));
      if (await targetRun.exists("state.json")) {
        try {
          const st = await targetRun.loadState();
          if (st.neverAgain) {
            st.neverAgain = { ...st.neverAgain, status: req.action === "approve" ? "approved" : "dismissed" };
            await targetRun.saveState(st);
          }
        } catch { /* ignore concurrent run state write */ }
      }
    }
    if (activeScan?.proposal?.id === proposalId) {
      activeScan = { ...activeScan, proposal: resolved.proposal };
      for (const listener of scanListeners) listener(activeScan);
    }
    return memoryState();
  }

  async function triggerHarnessScan(req: StartHarnessScanRequest): Promise<HarnessScanProgress> {
    if (activeScan && (activeScan.phase === "discovering" || activeScan.phase === "scanning" || activeScan.phase === "merging")) {
      return activeScan;
    }
    const backendName = req.backend ?? detectBackend() ?? (process.env.BRUTEFORCE_SPEC_FAKE_MODEL ? "omp" : undefined);
    if (!backendName || !(BACKENDS as readonly string[]).includes(backendName)) {
      throw new HttpError(400, "No available model harness to run the memory scanner.");
    }
    const prefs = await loadMemoryPrefs();
    const mode = req.mode === "all" ? "all" : "new";
    const reviewMode = req.reviewMode === "auto" || req.reviewMode === "manual" ? req.reviewMode : prefs.reviewMode;
    const parallel = typeof req.parallel === "number" && Number.isInteger(req.parallel) && req.parallel >= 1 ? Math.min(16, req.parallel) : 4;
    const thinking: Thinking = req.thinking && (THINKING_LEVELS_ORDER as readonly string[]).includes(req.thinking) ? req.thinking : "high";
    const model = typeof req.model === "string" && req.model.trim()
      ? req.model.trim()
      : await backendDefaultModel(backendName).catch(() => undefined);
    const harnesses = Array.isArray(req.harnesses)
      ? req.harnesses.filter((item): item is Agent => (AGENTS as readonly string[]).includes(item))
      : undefined;

    const initialProgress: HarnessScanProgress = {
      scanId: `scan-${Date.now().toString(36)}`,
      phase: "discovering",
      mode,
      harnesses: harnesses?.length ? harnesses : [...AGENTS],
      filesScanned: 0,
      chunksDone: 0,
      chunksTotal: 0,
      candidatesFound: 0,
      chunks: [],
      startedAt: new Date().toISOString(),
    };
    activeScan = initialProgress;
    void runHarnessMemoryScan({
      ...(harnesses?.length ? { harnesses } : {}),
      mode,
      reviewMode,
      parallel,
      backend: createBackend(backendName),
      ...(model ? { model } : {}),
      thinking,
      timeoutMs: 180_000,
      repoDir: cwd,
      onProgress: progress => {
        activeScan = progress;
        for (const listener of scanListeners) listener(progress);
      },
    });
    return activeScan;
  }

  function scanEvents(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.write(": connected\n\n");
    const send = (progress: HarnessScanProgress) => {
      response.write(`event: progress\ndata: ${JSON.stringify(progress)}\n\n`);
    };
    if (activeScan) send(activeScan);
    const listener = (progress: HarnessScanProgress) => send(progress);
    scanListeners.add(listener);
    const heartbeat = setInterval(() => response.write(": ping\n\n"), HEARTBEAT_MS);
    const stop = () => {
      scanListeners.delete(listener);
      clearInterval(heartbeat);
      streams.delete(stop);
      response.end();
    };
    streams.add(stop);
    request.on("close", stop);
  }

  async function handleNeverAgain(folder: RunFolder, req: NeverAgainRequest): Promise<NeverAgainResponse> {
    const state = await folder.loadState();
    if (req.dismiss) {
      state.neverAgain = { asked: true, status: "dismissed" };
      await folder.saveState(state);
      return { ok: true, message: "Dismissed Never again prompt for this run." };
    }
    const feedback = typeof req.feedback === "string" ? req.feedback.trim() : "";
    if (!feedback) {
      throw new HttpError(400, "Write what you liked, disliked, or never want repeated first.");
    }
    const backendName = req.backend ?? state.settings.backend ?? detectBackend() ?? (process.env.BRUTEFORCE_SPEC_FAKE_MODEL ? "omp" : undefined);
    if (!backendName || !(BACKENDS as readonly string[]).includes(backendName)) {
      throw new HttpError(400, "No available model harness to generate memory diffs.");
    }
    const thinking: Thinking = req.thinking && (THINKING_LEVELS_ORDER as readonly string[]).includes(req.thinking) ? req.thinking : "high";
    const model = typeof req.model === "string" && req.model.trim()
      ? req.model.trim()
      : state.settings.model ?? await backendDefaultModel(backendName).catch(() => undefined);
    const [idea, spec, store] = await Promise.all([
      folder.readOptional("idea.md"),
      folder.readOptional("spec.md"),
      loadMemoryStore(state.sourceDir || cwd),
    ]);
    const projCat = projectCategoryForRepo(state.sourceDir || cwd);
    const prompt = buildPrompt({
      kind: "memory-curate",
      curateSource: "never-again",
      idea: idea ?? "",
      spec: spec ? spec.slice(0, 6_000) : "",
      userFeedback: feedback,
      memoryCatalog: formatMemoriesForCatalog(store),
      projectCategoryId: projCat.id,
    });
    const outCall = await createBackend(backendName).callModel({
      id: "never-again-curate",
      kind: "memory-curate",
      attempt: 1,
      ...(model ? { model } : {}),
      system: SYSTEM_PROMPT,
      prompt,
      tools: "none",
      thinking,
      timeoutMs: 180_000,
    });
    if (outCall.timedOut || outCall.exitCode !== 0) {
      throw new HttpError(500, outCall.stderr.trim() || "Generating Never again memory diff failed.");
    }
    const curated = parseResponse("memory-curate", outCall.text);
    const validOps = normalizeCuratedOps(curated.operations, store.entries, projCat.id);
    if (!validOps.length) {
      state.neverAgain = { asked: true, status: "approved", feedback };
      await folder.saveState(state);
      return { ok: true, message: curated.summary || "Existing memory already covers that feedback — no diff needed." };
    }
    const proposal = await stagePendingMemoryProposal({
      source: "never-again",
      runId: state.id,
      runName: state.shortName,
      summary: curated.summary,
      userFeedback: feedback,
      operations: validOps,
    });
    state.neverAgain = { asked: true, status: "proposed", proposalId: proposal.id, feedback };
    await folder.saveState(state);
    return {
      ok: true,
      message: `Proposed ${validOps.length} memory ${validOps.length === 1 ? "change" : "changes"} — review the diff and click Approve.`,
      proposal,
    };
  }

  function events(request: IncomingMessage, response: ServerResponse, folder: RunFolder): void {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.write(": connected\n\n");
    const send = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let signature = "";
    let calls: CallRecord[] = [];
    const tails = new Map<string, Tail>();
    let busy = false;
    let closed = false;
    const poll = async () => {
      if (busy || closed) return;
      busy = true;
      try {
        const files = await listFiles(folder.dir);
        const next = filesSignature(files);
        if (next !== signature) {
          const detail = await runDetail(folder, files);
          signature = next;
          calls = detail.calls;
          if (!closed) send("detail", detail);
        }
        const running = new Set(calls.flatMap(record => record.status === "running"
          ? record.attempts.filter(attempt => !attempt.finishedAt).flatMap(attempt => Object.values(liveFiles(attempt.promptFile)))
          : []));
        // Paths that just stopped running get one last read, so the final answer's reset still goes out.
        for (const path of new Set([...running, ...tails.keys()])) {
          const result = await tailFile(folder.dir, path, tails.get(path));
          if (result?.chunk && !closed) send("chunk", result.chunk);
          if (!running.has(path)) tails.delete(path);
          else if (result) tails.set(path, result.tail);
        }
      } catch { /* the run is mid-write; the next poll sees it whole */ }
      finally { busy = false; }
    };
    const timer = setInterval(poll, POLL_MS);
    const heartbeat = setInterval(() => response.write(": ping\n\n"), HEARTBEAT_MS);
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(heartbeat);
      streams.delete(stop);
      response.end();
    };
    streams.add(stop);
    request.on("close", stop);
    void poll();
  }

  try { port = await listen(server, options.port); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port === 0) throw error;
    port = await listen(server, 0);
  }
  const url = `http://127.0.0.1:${port}`;
  const recordFile = join(out, DASHBOARD_FILE);
  await mkdir(out, { recursive: true });
  await writeFile(recordFile, `${JSON.stringify({ pid: process.pid, url, port } satisfies DashboardRecord)}\n`);

  return {
    url,
    async close() {
      closing = true;
      for (const stop of [...streams]) stop();
      // Wait for any in-flight sign-in action to finish, then discard any browser nobody saved.
      await signInTail;
      if (pendingSignIn) await queueSignIn({ action: "cancel" }).catch(() => undefined);
      const { promise, resolve: done } = Promise.withResolvers<void>();
      server.close(() => done());
      server.closeAllConnections();
      await promise;
      try {
        const record = JSON.parse(await readFile(recordFile, "utf8")) as DashboardRecord;
        if (record.pid === process.pid && record.port === port) await rm(recordFile, { force: true });
      } catch { /* already gone or replaced */ }
    },
  };
}

function listen(server: Server, port: number): Promise<number> {
  const { promise, resolve: done, reject } = Promise.withResolvers<number>();
  const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
  const onListening = () => { server.off("error", onError); done((server.address() as AddressInfo).port); };
  server.once("error", onError);
  server.once("listening", onListening);
  server.listen(port, "127.0.0.1");
  return promise;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const text = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(text);
}

async function body<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "The request body is too large.");
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new HttpError(400, "The request body is not valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "The request body must be a JSON object.");
  return value as T;
}

function started(run: DetachedRun): string {
  if (!run.ok) throw new HttpError(500, `${run.error} (log: ${run.log})`);
  return run.run;
}

/** CLI arguments for the start form's settings, checked against SETTING_FLAGS so nothing else reaches the command line. */
function settingArgs(settings: StartRunRequest["settings"]): string[] {
  if (typeof settings !== "object" || Array.isArray(settings)) throw new HttpError(400, "settings must be an object.");
  const args: string[] = [];
  for (const [name, value] of Object.entries(settings)) {
    const flag = FORM_FLAGS.find(item => item.name === name);
    if (!flag) throw new HttpError(400, `Unknown setting: ${name}.`);
    const bad = (expected: string) => new HttpError(400, `${name} must be ${expected}.`);
    if (!flag.value) {
      if (typeof value !== "boolean") throw bad("true or false");
      args.push(value ? `--${name}` : `--${name}=false`);
      continue;
    }
    let text: string;
    switch (flag.value) {
      case "number": {
        const min = flag.min ?? 1;
        const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
        if (!Number.isInteger(number) || number < min) throw bad(min === 0 ? "a whole number, 0 or more" : "a positive whole number");
        text = String(number);
        break;
      }
      case "models": case "paths": case "choices": {
        const items = typeof value === "string" ? value.split(",") : Array.isArray(value) && value.every(item => typeof item === "string") ? value : undefined;
        if (!items) throw bad("a list of strings");
        const trimmed = items.map(item => item.trim()).filter(Boolean);
        if (flag.choices && trimmed.some(item => !flag.choices!.includes(item))) throw bad(`some of ${flag.choices.join(", ")}`);
        if (!trimmed.length) {
          if (name === "auto-approve") args.push("--auto-approve=");
          continue;
        }
        text = trimmed.join(",");
        break;
      }
      default:
        if (typeof value !== "string") throw bad("a string");
        if (name === "mimic-guide") {
          const problem = mimicGuidePathProblem(value);
          if (problem) throw new HttpError(400, problem);
        }
        text = value.trim();
        if (name === "mimic-url") {
          const problem = mimicUrlProblem(text);
          if (problem) throw new HttpError(400, problem);
        }
        if (!text) continue;
        if (flag.choices && !flag.choices.includes(text)) throw bad(`one of ${flag.choices.join(", ")}`);
    }
    args.push(`--${name}=${text}`);
  }
  return args;
}

function count(flag: string, value: number | undefined): string[] {
  if (value === undefined) return [];
  if (!Number.isInteger(value) || value <= 0) throw new HttpError(400, `${flag} must be a positive whole number.`);
  return [`--${flag}`, String(value)];
}

function minutes(flag: string, value: number | undefined): string[] {
  const [, n] = count(flag, value);
  return n ? [`--${flag}`, `${n}m`] : [];
}

async function ideaArg(cwd: string, idea: StartRunRequest["idea"]): Promise<string> {
  if (idea?.kind === "text") {
    if (typeof idea.text !== "string" || !idea.text.trim()) throw new HttpError(400, "The idea is empty.");
    return idea.text;
  }
  if (idea?.kind === "path") {
    if (typeof idea.path !== "string" || !idea.path.trim()) throw new HttpError(400, "The idea path is empty.");
    const path = resolve(cwd, idea.path);
    try { if ((await stat(path)).isFile()) return path; } catch { /* reported below */ }
    throw new HttpError(400, `Not a file: ${idea.path}`);
  }
  throw new HttpError(400, "idea must be { kind: \"text\", text } or { kind: \"path\", path }.");
}

async function dashboardMeta(version: string, cwd: string, out: string): Promise<DashboardMeta> {
  const env = process.env;
  const backends = await Promise.all(BACKENDS.map(async (name): Promise<BackendInfo> => {
    const available = name === "openai"
      ? Boolean(env.BRUTEFORCE_SPEC_OPENAI_BASE_URL || env.OPENAI_BASE_URL || env.BRUTEFORCE_SPEC_OPENAI_API_KEY || env.OPENAI_API_KEY)
      : (() => { const executable = backendExecutable(name, env); return executable.includes("/") || Boolean(which(executable, env)); })();
    const defaultModel = available ? await backendDefaultModel(name, env).catch(() => undefined) : undefined;
    return { name, available, ...(defaultModel ? { defaultModel } : {}) };
  }));
  const detected = detectBackend(env);
  const projCat = projectCategoryForRepo(cwd);
  return {
    version,
    cwd,
    out,
    settings: FORM_FLAGS.map(flag => ({ ...flag })),
    backends,
    ...(detected ? { detectedBackend: detected } : {}),
    tasteCount: 0,
    memoryPrefs: await loadMemoryPrefs(),
    projectCategoryId: projCat.id,
    siteMapping: siteMappingSecretsStatus(env),
  };
}

/** Every file in the run folder except the lock and temporary files, sorted by path. */
async function listFiles(dir: string, prefix = ""): Promise<RunFile[]> {
  const files: RunFile[] = [];
  let entries;
  try { entries = await readdir(join(dir, prefix), { withFileTypes: true }); }
  catch { return files; }
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { files.push(...await listFiles(dir, path)); continue; }
    if (!entry.isFile() || path === "run.lock" || entry.name.endsWith(".tmp")) continue;
    try { const info = await stat(join(dir, path)); files.push({ path, size: info.size, mtimeMs: info.mtimeMs }); }
    catch { /* removed between readdir and stat */ }
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Changes when state.json, a call record or the set of files changes; live files growing do not count. */
function filesSignature(files: RunFile[]): string {
  return files.map(file => file.path === "state.json" || file.path === "proposals.json" || file.path === "memory-check.json" || /^calls\/[^/]+\.json$/.test(file.path) ? `${file.path}:${file.size}:${file.mtimeMs}` : file.path).join("\n");
}

async function runDetail(folder: RunFolder, listed?: RunFile[]): Promise<RunDetail> {
  const files = listed ?? await listFiles(folder.dir);
  const [summary, state, intent, proposalsRaw, memoryCheckRaw] = await Promise.all([
    runSummary(folder),
    folder.loadState(),
    folder.readOptional("intent.md"),
    folder.readOptional("proposals.json"),
    folder.readOptional("memory-check.json"),
  ]);
  let proposals: ProposalsArtifact | undefined;
  if (proposalsRaw) {
    try {
      const parsed: unknown = JSON.parse(proposalsRaw);
      if (parsed && typeof parsed === "object" && "proposals" in parsed && Array.isArray(parsed.proposals)) {
        proposals = parsed as ProposalsArtifact;
      }
    } catch { /* ignore unreadable proposals.json */ }
  }
  let memoryCheck: MemoryCheckArtifact | undefined;
  if (memoryCheckRaw) {
    try {
      const parsed: unknown = JSON.parse(memoryCheckRaw);
      if (parsed && typeof parsed === "object" && "contradictions" in parsed && Array.isArray((parsed as MemoryCheckArtifact).contradictions)) {
        memoryCheck = parsed as MemoryCheckArtifact;
      }
    } catch { /* ignore unreadable memory-check.json */ }
  }
  const calls = (await Promise.all(files.filter(file => /^calls\/[^/]+\.json$/.test(file.path)).map(async file => {
    try { return JSON.parse(await folder.read(file.path)) as CallRecord; }
    catch { return undefined; }
  }))).filter(record => record !== undefined);
  const startedAt = (record: CallRecord) => record.attempts[0]?.startedAt ?? "";
  calls.sort((a, b) => startedAt(a).localeCompare(startedAt(b)) || a.id.localeCompare(b.id));
  return {
    summary,
    state,
    calls,
    files,
    ...(intent === undefined ? {} : { intent }),
    ...(memoryCheck === undefined ? {} : { memoryCheck }),
    resume: resumeView(state, calls),
    ...(proposals === undefined ? {} : { proposals }),
  };
}

async function sendFile(response: ServerResponse, folder: RunFolder, path: string): Promise<void> {
  if (!path || isAbsolute(path)) throw new HttpError(400, "path must be relative to the run folder.");
  const target = resolve(folder.dir, path);
  if (!inside(folder.dir, target)) throw new HttpError(400, "path must stay inside the run folder.");
  let real: string;
  try { real = await realpath(target); }
  catch { throw new HttpError(404, `No such file: ${path}`); }
  // A symlink inside the run folder may still point outside it.
  if (!inside(await realpath(folder.dir), real)) throw new HttpError(400, "path must stay inside the run folder.");
  if (!(await stat(real)).isFile()) throw new HttpError(404, `Not a file: ${path}`);
  response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(await readFile(real));
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

type Tail = { offset: number; ino: number };

/** Reads what a live file gained since `tail`; a smaller or replaced file is sent whole with reset. */
async function tailFile(dir: string, path: string, tail: Tail | undefined): Promise<{ chunk?: LiveChunk; tail: Tail } | undefined> {
  let handle;
  try { handle = await open(join(dir, path), "r"); }
  catch { return undefined; }
  try {
    const info = await handle.stat();
    const reset = tail !== undefined && (info.ino !== tail.ino || info.size < tail.offset);
    const from = tail && !reset ? tail.offset : 0;
    if (info.size <= from && !reset) return { tail: { offset: from, ino: info.ino } };
    const buffer = Buffer.alloc(info.size - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    // Stop before a character the writer has only half written; the next read starts there.
    const end = completeUtf8(buffer.subarray(0, bytesRead));
    if (end === 0 && !reset) return { tail: { offset: from, ino: info.ino } };
    return { chunk: { path, offset: from, text: buffer.toString("utf8", 0, end), reset }, tail: { offset: from + end, ino: info.ino } };
  } finally { await handle.close(); }
}

function completeUtf8(bytes: Uint8Array): number {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 4); i--) {
    const byte = bytes[i]!;
    if ((byte & 0xc0) === 0x80) continue;
    const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return i + size > bytes.length ? i : bytes.length;
  }
  return bytes.length;
}

/** Files and folders under cwd matching a typed prefix: its folder part, then the start of a name. */
async function suggestPaths(cwd: string, prefix: string): Promise<PathSuggestions> {
  const slash = prefix.lastIndexOf("/");
  const dirPart = slash === -1 ? "" : prefix.slice(0, slash + 1);
  const name = prefix.slice(slash + 1);
  const dir = resolve(cwd, dirPart || ".");
  if (isAbsolute(dirPart) || (dir !== cwd && !inside(cwd, dir))) return { entries: [] };
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return { entries: [] }; }
  const found = entries
    .filter(entry => entry.name.startsWith(name))
    // Dotfiles and node_modules only when the typed name asks for them.
    .filter(entry => !(entry.name.startsWith(".") || entry.name === "node_modules") || name.startsWith(".") || (entry.name === "node_modules" && name.length >= 4))
    .map(entry => ({ path: `${dirPart}${entry.name}${entry.isDirectory() ? "/" : ""}`, dir: entry.isDirectory() }))
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, 50);
  return { entries: found };
}

type Asset = { contentType: string; body: Uint8Array };
type Assets = (path: string) => Promise<Asset | undefined>;

const MISSING_BUILD = `<!doctype html><meta charset="utf-8"><title>bruteforce-spec</title><p>The dashboard app is not built. Run <code>bun run build</code> in the bruteforce-spec checkout, then reload.</p>`;

/**
 * From source under Bun the app is built in memory; the Node bundle serves dist/dashboard.
 * build.ts is imported by a computed path so the Node bundle never pulls in the Tailwind plugin.
 */
async function staticAssets(): Promise<Assets> {
  const buildModule = new URL(`./${["build", "ts"].join(".")}`, import.meta.url);
  if (process.versions.bun && import.meta.url.endsWith(".ts") && existsSync(buildModule)) {
    try {
      const { buildDashboardAssets } = await import(buildModule.href) as { buildDashboardAssets(): Promise<{ path: string; contentType: string; body: Uint8Array }[]> };
      const built = new Map((await buildDashboardAssets()).map(asset => [asset.path, asset]));
      return async path => built.get(path);
    } catch (error) {
      process.stderr.write(`Could not build the dashboard app: ${(error as Error).message}\n`);
    }
  }
  const root = join(PACKAGE_ROOT, "dist", "dashboard");
  if (existsSync(join(root, "index.html"))) {
    return async path => {
      const target = resolve(root, `.${path}`);
      if (!inside(root, target)) return undefined;
      try {
        if (!(await stat(target)).isFile()) return undefined;
        return { contentType: CONTENT_TYPES[extname(target)] ?? "application/octet-stream", body: await readFile(target) };
      } catch { return undefined; }
    };
  }
  const page = { contentType: CONTENT_TYPES[".html"]!, body: new TextEncoder().encode(MISSING_BUILD) };
  return async path => path === "/index.html" ? page : undefined;
}

/** Built chunks, styles and fonts carry a content hash in their name, so the browser may keep them for good. */
const HASHED_ASSET = /-[a-z0-9]{8}\.[a-z0-9]+$/;

async function serveAsset(response: ServerResponse, assets: Assets, path: string): Promise<void> {
  // Unknown paths are app routes: the single-page app handles them.
  const found = path !== "/" ? await assets(path) : undefined;
  const asset = found || await assets("/index.html");
  if (!asset) throw new HttpError(404, "Not found.");
  const cache = found && HASHED_ASSET.test(path) ? "public, max-age=31536000, immutable" : "no-cache";
  response.writeHead(200, { "content-type": asset.contentType, "cache-control": cache });
  response.end(asset.body);
}

/** The recorded dashboard for `out`, if any; liveness is the caller's to check. */
export async function readDashboardRecord(out: string): Promise<DashboardRecord | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(out, DASHBOARD_FILE), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const { pid, url, port } = raw as Partial<DashboardRecord>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    if (url !== `http://127.0.0.1:${port}`) return undefined;
    return { pid, url, port };
  } catch { return undefined; }
}
