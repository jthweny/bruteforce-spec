import { constants, copyFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { PACKAGE_ROOT } from "../paths.ts";
import { parse as parseYaml } from "yaml";
import type { ModelBackend, ModelOutput, ModelRequest, ModelStart, ModelStream } from "../contracts.ts";
import { execute, exists, field, jsonLines, jsonObject, lineSplitter, validateTimeout, withScratch } from "./process.ts";

/**
 * omp's agent folder. Under Bun, omp's own resolver (profiles, XDG); under
 * Node, the documented default: PI_CODING_AGENT_DIR, else ~/.omp[/profiles/<p>]/agent.
 */
export async function ompAgentDir(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.PI_CODING_AGENT_DIR) return resolve(env.PI_CODING_AGENT_DIR);
  if (env === process.env && process.versions.bun) {
    // Runtime-selected: omp's resolver only loads under Bun and is absent from the Node bundle.
    const module = "@oh-my-pi/pi-utils/dirs";
    try {
      const dirs: { getAgentDir(): string } = await import(module);
      return dirs.getAgentDir();
    } catch { /* not installed */ }
  }
  const profile = env.OMP_PROFILE ?? env.PI_PROFILE;
  return join(env.HOME || homedir(), ".omp", ...(profile ? ["profiles", profile] : []), "agent");
}

// omp 18.22's --no-tools does not disable custom-tool discovery. A private
// HOME/agent directory and explicit settings are necessary in every call.
const isolationSettings = {
  extensions: [],
  enabledProviders: [],
  includeWorkspaceTree: false,
  advisor: { enabled: false },
  memory: { backend: "off" },
  memories: { enabled: false },
  autolearn: { enabled: false },
  ttsr: { enabled: false, builtinRules: false },
  plan: { enabled: false, defaultOnStartup: false, autosave: false },
  goal: { enabled: false },
  prewalk: { enabled: false, auto: "off" },
  compaction: { enabled: false, midTurnEnabled: false },
  contextPromotion: { enabled: false },
  workspace: { additionalDirectories: [] },
  contextFiles: { extra: [] },
  mcp: { enableProjectConfig: false, notifications: false },
  retry: { enabled: true, modelFallback: false },
  model: {
    loopGuard: { enabled: false, checkAssistantContent: false, toolCallReminder: false },
    toolCallLoopGuard: { enabled: false },
  },
  features: { unexpectedStopDetection: "none" },
  recap: { enabled: false },
  composer: { predictions: false },
  startup: { checkUpdate: false },
  update: { auto: false },
  telemetry: { otlpExportEnabled: false },
  collab: { autoStart: "off" },
  skills: { enabled: false },
};

/** The planner's tools extension; omp loads it only for calls that request web, edit or scan tools, since omp rejects an extension beside --no-tools. */
export const WEB_TOOLS_EXTENSION = join(PACKAGE_ROOT, "src/web-tools.ts");

/**
 * Pure: the omp argv for one call. `root` holds system.md and isolation.yml.
 * `--mode json` prints every session event as NDJSON, so thinking and text stream as they arrive.
 */
export function ompCommand(executable: string, request: ModelRequest, root: string): string[] {
  const command = [executable, "-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-rules",
    "--no-context-files", "--no-title", "--no-lsp", "--thinking", request.thinking,
    "--system-prompt", join(root, "system.md"),
    "--config", join(root, "isolation.yml")];
  const tools = request.tools === "web" ? "web_search,web_fetch"
    : request.tools === "edit" ? "read,edit"
    : request.tools === "scan" ? "list_files,search_files,read_file"
    : request.tools === "build" ? "list_files,search_files,read_file,write_file,edit_file,delete_file"
    : undefined;
  if (tools) command.push("--trusted-extension", WEB_TOOLS_EXTENSION, "--tools", tools);
  else command.push("--no-tools");
  if (request.model) command.push("--model", request.model);
  return command;
}

/** Feeds `onStream` the thinking and text deltas of omp's `--mode json` events, with a break after each block. */
export function ompStream(onStream: ModelStream): { push(text: string): void; end(): void } {
  return lineSplitter(line => {
    const event = jsonObject(line);
    if (event?.type !== "message_update") return;
    const update = field(event, "assistantMessageEvent");
    const type = field(update, "type"), delta = field(update, "delta");
    if (type === "thinking_delta" && typeof delta === "string") onStream({ kind: "thinking", text: delta });
    else if (type === "text_delta" && typeof delta === "string") onStream({ kind: "text", text: delta });
    else if (type === "thinking_end") onStream({ kind: "thinking", text: "\n\n" });
    else if (type === "text_end") onStream({ kind: "text", text: "\n" });
  });
}

/** omp's sanitizeText: no ANSI escapes and no control characters except tab and newline. */
function sanitize(text: string): string {
  return text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, "").replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, "");
}

/**
 * Pure: the answer from omp's `--mode json` output, matching what text mode printed: from the last
 * assistant message_end, each text block plus "\n", with narration thinking blocks counted as text.
 * A message that ended in error, abort or at the output token limit has no answer; the reason goes to `error` (stderr).
 */
const OMP_WEB_TOOLS: Record<string, true> = { web_search: true, web_fetch: true };

export function ompResult(stdout: string): { text: string; error?: string; outputLimit?: boolean; webRequests?: number; thinkingTokens?: number } {
  const events = jsonLines(stdout);
  let webRequests = 0;
  for (const event of events) {
    if (event.type === "tool_execution_start" && typeof event.toolName === "string" && Object.hasOwn(OMP_WEB_TOOLS, event.toolName)) webRequests++;
  }
  if (webRequests === 0) {
    for (const event of events) {
      if (event.type !== "message_end" || field(event.message, "role") !== "assistant") continue;
      const content = field(event.message, "content");
      for (const block of Array.isArray(content) ? content : []) {
        const type = field(block, "type"), name = field(block, "name");
        if ((type === "toolCall" || type === "tool_use") && typeof name === "string" && Object.hasOwn(OMP_WEB_TOOLS, name)) webRequests++;
      }
    }
  }
  const web = webRequests ? { webRequests } : {};
  const message = events.findLast(event => event.type === "message_end" && field(event.message, "role") === "assistant")?.message;
  if (!message) return { text: "", error: "omp printed no final assistant message.", ...web };
  const stop = field(message, "stopReason"), errorMessage = field(message, "errorMessage");
  // "length" is the provider's max_tokens. Long thinking can spend all of it before the answer
  // starts, and an answer cut there is incomplete either way.
  if (stop === "length") return { text: "", error: "The model reached its output token limit before it finished its answer (stopReason length).", outputLimit: true, ...web };
  const failed = stop === "error" || stop === "aborted";
  const error = typeof errorMessage === "string" && errorMessage ? sanitize(errorMessage) : failed ? `Request ${String(stop)}` : undefined;
  if (failed) return { text: "", error, ...web };
  const content = field(message, "content");
  let text = "";
  for (const block of Array.isArray(content) ? content : []) {
    const type = field(block, "type");
    const part = type === "text" ? field(block, "text") : type === "thinking" && field(block, "narration") === true ? field(block, "thinking") : undefined;
    if (typeof part === "string") text += `${sanitize(part)}\n`;
  }
  // Some providers report how many output tokens were reasoning; one agent turn reports once per assistant message.
  let thought = 0;
  for (const event of events) {
    const reasoning = event.type === "message_end" && field(event.message, "role") === "assistant" ? field(field(event.message, "usage"), "reasoningTokens") : undefined;
    if (typeof reasoning === "number" && reasoning > 0) thought += reasoning;
  }
  return { text, ...(error ? { error } : {}), ...web, ...(thought ? { thinkingTokens: thought } : {}) };
}

/** omp's agent config.yml as an object, or undefined when there is none. */
async function readOmpConfig(agentDir: string): Promise<Record<string, unknown> | undefined> {
  for (const name of ["config.yml", "config.yaml"]) {
    const path = join(agentDir, name);
    if (!await exists(path)) continue;
    const parsed: unknown = parseYaml(await readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed)) : undefined;
  }
  return undefined;
}

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|auto)$/;

/** omp's default model role (`modelRoles.default`), without a thinking suffix: bruteforce-spec always sets thinking itself. */
export async function ompDefaultModel(agentDir: string): Promise<string | undefined> {
  const roles = (await readOmpConfig(agentDir))?.modelRoles;
  const model = roles && typeof roles === "object" && "default" in roles ? roles.default : undefined;
  return typeof model === "string" && model.trim() ? model.trim().replace(THINKING_SUFFIX, "") : undefined;
}

async function isolatedEnvironment(root: string, agentDir: string, sourceAgent: string, broker?: { url?: string; token?: string }) {
  const home = join(root, "home");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  if (await exists(join(sourceAgent, "agent.db"))) await symlink(join(sourceAgent, "agent.db"), join(agentDir, "agent.db"));
  // The model cache is SQLite in WAL mode: recent discoveries live in models.db-wal until a checkpoint.
  // Without it a call can miss a just-discovered model, re-run discovery and fail to start ("Model ... not found").
  for (const name of ["models.db", "models.db-wal"]) {
    const from = join(sourceAgent, name);
    if (await exists(from)) await copyFile(from, join(agentDir, name), constants.COPYFILE_FICLONE).catch(() => copyFile(from, join(agentDir, name)));
  }
  if (await exists(join(sourceAgent, "codex-client-version.json"))) {
    await copyFile(join(sourceAgent, "codex-client-version.json"), join(agentDir, "codex-client-version.json")).catch(() => {});
  }
  for (const token of ["auth-broker.token", "auth-gateway.token"]) {
    const src = join(dirname(sourceAgent), token);
    if (await exists(src)) await symlink(src, join(dirname(agentDir), token)).catch(() => {});
  }
  const settings: Record<string, unknown> = {
    model: {
      loopGuard: { enabled: false, checkAssistantContent: false, toolCallReminder: false },
      toolCallLoopGuard: { enabled: false },
    },
    retry: { enabled: true, modelFallback: false },
  };
  const source = await readOmpConfig(sourceAgent);
  for (const key of ["modelRoles", "modelPresets", "modelTags", "modelProviderOrder", "modelRoleStorage", "defaultThinkingLevel", "smol", "slow", "enabledModels", "enabledProviders", "disabledProviders", "providers", "auth"]) {
    if (source && key in source) settings[key] = source[key];
  }
  if (broker) settings.auth = typeof settings.auth === "object" && settings.auth ? { ...settings.auth, broker } : { broker };
  // JSON is valid YAML, and needs no YAML writer.
  await writeFile(join(agentDir, "config.yml"), JSON.stringify(settings, null, 2), { mode: 0o600 });
  for (const name of ["models.yml", "models.yaml", "models.json"]) {
    if (await exists(join(sourceAgent, name))) { await symlink(join(sourceAgent, name), join(agentDir, name)); break; }
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const file of [join(sourceAgent, ".env"), join(dirname(sourceAgent), ".env"), join(homedir(), ".env")]) {
    if (!await exists(file)) continue;
    for (const [key, value] of Object.entries(parseEnv(await readFile(file, "utf8")))) {
      if (!env[key] && /(?:_API_KEY|_TOKEN|_BASE_URL|_ENDPOINT|_ACCESS_KEY_ID|_SECRET_ACCESS_KEY|_SESSION_TOKEN|_PROJECT_ID|_REGION|_LOCATION)$/.test(key)) env[key] = value;
    }
  }
  // Google Vertex logs in with gcloud's application default credentials, which live under the real home folder.
  const gcloudDir = process.env.CLOUDSDK_CONFIG ?? (process.platform === "win32" ? join(process.env.APPDATA ?? homedir(), "gcloud") : join(homedir(), ".config/gcloud"));
  const adc = join(gcloudDir, "application_default_credentials.json");
  if (!env.GOOGLE_APPLICATION_CREDENTIALS && await exists(adc)) env.GOOGLE_APPLICATION_CREDENTIALS = adc;
  for (const key of Object.keys(env)) {
    if (/^(?:PI_|OMP_|OTEL_|NODE_OPTIONS$|BUN_OPTIONS$|LD_PRELOAD$|DYLD_)/.test(key) && !["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"].includes(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, PI_CONFIG_DIR: ".omp",
    OMP_PROFILE: "default", PI_PROFILE: "default", XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CACHE_HOME: join(home, ".cache"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"), GEMINI_CLI_HOME: home, OPENCODE_CONFIG_DIR: join(home, ".opencode"),
    OPENCODE_CONFIG: join(home, "no-opencode.json"), NO_COLOR: "1", PI_NO_THINKING_LOOP_GUARD: "1",
  });
  return env;
}

export class OmpModel implements ModelBackend {
  /** `sourceAgentDir` is the omp agent folder whose login and model settings each call borrows. */
  constructor(
    private executable = process.env.BRUTEFORCE_SPEC_OMP || "omp",
    private sourceAgentDir?: string,
    private baseEnv: NodeJS.ProcessEnv = process.env,
  ) {
    if (executable.includes("/") && !isAbsolute(executable)) this.executable = resolve(executable);
  }
  async defaultModel(): Promise<string | undefined> {
    return ompDefaultModel(this.sourceAgentDir ??= await ompAgentDir(this.baseEnv));
  }
  async callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput> {
    validateTimeout(request.timeoutMs);
    const sourceAgent = this.sourceAgentDir ??= await ompAgentDir(this.baseEnv);
    return withScratch(async (root, scratchCwd) => {
      const cwd = (request.tools === "edit" || request.tools === "scan" || request.tools === "build") && request.workDir ? request.workDir : scratchCwd;
      const broker = process.env.OMP_AUTH_BROKER_URL ? { url: process.env.OMP_AUTH_BROKER_URL, ...(process.env.OMP_AUTH_BROKER_TOKEN ? { token: process.env.OMP_AUTH_BROKER_TOKEN } : {}) } : undefined;
      const env = await isolatedEnvironment(root, join(root, "home/.omp/agent"), sourceAgent, broker);
      env.BRUTEFORCE_SPEC_WEB_TOOLS = request.tools === "web" ? "1" : "0";
      env.BRUTEFORCE_SPEC_MIN_WEB_REQUESTS = request.tools === "web" && request.minWebRequests ? String(request.minWebRequests) : "";
      env.BRUTEFORCE_SPEC_EDIT_DIR = request.tools === "edit" && request.workDir ? request.workDir : "";
      env.BRUTEFORCE_SPEC_EDIT_FILES = request.tools === "edit" && request.editFiles?.length ? JSON.stringify(request.editFiles) : "";
      env.BRUTEFORCE_SPEC_SCAN_DIR = request.tools === "scan" && request.workDir ? request.workDir : "";
      env.BRUTEFORCE_SPEC_BUILD_DIR = request.tools === "build" && request.workDir ? request.workDir : "";
      env.BRUTEFORCE_SPEC_REFERENCE_DIR = request.tools === "build" && request.referenceDir ? request.referenceDir : "";
      const command = ompCommand(this.executable, request, root);
      await Promise.all([writeFile(join(root, "system.md"), request.system, { mode: 0o600 }), writeFile(join(root, "isolation.yml"), JSON.stringify(isolationSettings, null, 2), { mode: 0o600 })]);
      await onStart?.([...command], cwd);
      const stream = onStream && ompStream(onStream);
      const output = await execute(command, cwd, env, request, stream?.push);
      stream?.end();
      // Partial NDJSON is no answer.
      if (output.timedOut) return { ...output, text: "" };
      const result = ompResult(output.text);
      return {
        ...output,
        text: result.text,
        exitCode: result.error ? (output.exitCode || 1) : output.exitCode,
        stderr: result.error ? `${output.stderr}\n${result.error}`.trim() : output.stderr,
        ...(request.tools === "web" ? { webRequests: result.webRequests ?? 0 } : {}),
        ...(result.thinkingTokens ? { thinkingTokens: result.thinkingTokens } : {}),
        ...(result.outputLimit ? { outputLimit: true } : {}),
        ...(output.sleepInterrupted && (!result.text.trim() || result.error || output.exitCode !== 0 || output.timedOut) ? { sleepInterrupted: true } : {}),
      };
    });
  }
}
