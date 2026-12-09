import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { THINKING_LEVELS_ORDER, type Thinking } from "../contracts.ts";
import { withoutSiteMappingSecrets } from "../env.ts";
import { resolveMemoryDir } from "../memory.ts";
import { UNMUTATE_MODEL, type BackendName } from "../settings.ts";
import { backendDefaultModel, backendExecutable } from "./index.ts";
import { ompAgentDir } from "./omp.ts";
import { openaiConfig } from "./openai.ts";
import { exists, field, which } from "./process.ts";

export interface BackendModelInfo {
  /** Exact value passed to `--model` for this harness. */
  id: string;
  /** Human-readable display name. */
  label: string;
  /** Provider or catalog group, like "google-vertex" or "anthropic". */
  provider?: string;
  /** Role names or short aliases matched by search, like "default", "plan", "opus". */
  aliases?: string[];
  /** Context window, role note, or short capability summary. */
  detail?: string;
  /** Thinking levels advertised for this model, when known. */
  thinking?: Thinking[];
  /** Whether verified per-token pricing is known for this model. */
  hasPricing?: boolean;
  /** Calculated USD per 1,000,000 input tokens when known. */
  inputPerMillion?: number;
  /** Calculated USD per 1,000,000 output tokens when known. */
  outputPerMillion?: number;
}

export interface BackendModelsCatalog {
  backend: BackendName;
  defaultModel?: string;
  /** Plain-language summary of how bruteforce-loop isolates and runs this harness. */
  runnerNote: string;
  models: BackendModelInfo[];
}

export type RawOmpProviderEntry = {
  provider: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  explicitModels: Record<string, unknown>[];
  /** models.yml gives this provider a `discovery` block, so omp also lists whatever its endpoint serves. */
  discovers: boolean;
};

const VALID_THINKING: Readonly<Record<string, Thinking>> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|auto)$/;

const ENV_KEY_TO_PROVIDER: Readonly<Record<string, readonly string[]>> = {
  ANTHROPIC_API_KEY: ["anthropic"],
  OPENAI_API_KEY: ["openai"],
  GEMINI_API_KEY: ["google"],
  GOOGLE_API_KEY: ["google"],
  GOOGLE_CLOUD_PROJECT: ["google-vertex"],
  OPENROUTER_API_KEY: ["openrouter"],
  FIREWORKS_API_KEY: ["fireworks"],
  GROQ_API_KEY: ["groq"],
  TOGETHER_API_KEY: ["together"],
  DEEPSEEK_API_KEY: ["deepseek"],
  XAI_API_KEY: ["xai"],
  MISTRAL_API_KEY: ["mistral"],
  CEREBRAS_API_KEY: ["cerebras"],
  AWS_ACCESS_KEY_ID: ["amazon-bedrock", "bedrock-mantle"],
  AWS_PROFILE: ["amazon-bedrock", "bedrock-mantle"],
};

export function harnessRunnerNote(backend: BackendName, env: NodeJS.ProcessEnv = process.env): string {
  switch (backend) {
    case "omp":
      return "Runs omp -p --mode json in a private temp HOME with extensions, skills, rules, memory and MCP off, borrowing only your model logins and roles.";
    case "claude":
      return "Runs claude -p --safe-mode --output-format stream-json in an empty temp folder with CLAUDE.md, skills, plugins, hooks and MCP off.";
    case "codex":
      return "Runs codex exec --json --ephemeral --ignore-user-config in a read-only sandbox, switching to workspace-write only inside build worktrees.";
    case "openai":
      return `Streams POST ${openaiConfig(env).baseUrl}/chat/completions with reasoning_effort and scoped tool loops.`;
  }
}

const FAKE_CATALOGS: Readonly<Record<BackendName, readonly BackendModelInfo[]>> = {
  omp: [
    { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6", provider: "anthropic", aliases: ["default", "opus"], detail: "200k context · role: default", thinking: [...THINKING_LEVELS_ORDER], hasPricing: true, inputPerMillion: 5, outputPerMillion: 25 },
    { id: "openai/gpt-5.2", label: "GPT-5.2", provider: "openai", aliases: ["plan", "gpt"], detail: "400k context · role: plan", thinking: ["low", "medium", "high", "xhigh"], hasPricing: true, inputPerMillion: 2.5, outputPerMillion: 10 },
    { id: "google-vertex/gemini-3-pro", label: "Gemini 3 Pro", provider: "google-vertex", aliases: ["smol", "gemini"], detail: "1M context · role: smol", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 1.25, outputPerMillion: 5 },
  ],
  claude: [
    { id: "opus", label: "Claude Opus (rolling alias)", provider: "anthropic", aliases: ["default", "latest opus"], detail: "Claude Code's current Opus model", thinking: [...THINKING_LEVELS_ORDER], hasPricing: true, inputPerMillion: 5, outputPerMillion: 25 },
    { id: "sonnet", label: "Claude Sonnet (rolling alias)", provider: "anthropic", aliases: ["latest sonnet"], detail: "Claude Code's current Sonnet model", thinking: [...THINKING_LEVELS_ORDER], hasPricing: true, inputPerMillion: 3, outputPerMillion: 15 },
    { id: "haiku", label: "Claude Haiku (rolling alias)", provider: "anthropic", aliases: ["fast"], detail: "Fastest Claude Code model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 0.8, outputPerMillion: 4 },
  ],
  codex: [
    { id: "gpt-5.2-codex", label: "GPT-5.2 Codex", provider: "codex", aliases: ["default", "codex"], detail: "Default Codex agent model", thinking: ["low", "medium", "high", "xhigh"], hasPricing: true, inputPerMillion: 2.5, outputPerMillion: 10 },
    { id: "o3", label: "o3", provider: "codex", aliases: ["reasoning"], detail: "Deep reasoning model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 2, outputPerMillion: 8 },
  ],
  openai: [
    { id: "gpt-5.2", label: "GPT-5.2", provider: "openai", aliases: ["default"], detail: "OpenAI-compatible chat completions", thinking: ["low", "medium", "high", "xhigh"], hasPricing: true, inputPerMillion: 2.5, outputPerMillion: 10 },
    { id: "o3", label: "o3", provider: "openai", aliases: ["reasoning"], detail: "OpenAI reasoning model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 2, outputPerMillion: 8 },
  ],
};

export const parseThinkingList = (raw: unknown): Thinking[] | undefined => {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (Array.isArray(field(raw, "efforts"))
          ? (field(raw, "efforts") as unknown[])
          : Array.isArray(field(raw, "effort_options"))
            ? (field(raw, "effort_options") as unknown[])
            : undefined)
      : undefined;
  if (!arr) return undefined;
  const levels: Thinking[] = [];
  for (const item of arr) {
    const key = typeof item === "string"
      ? item
      : typeof field(item, "id") === "string"
        ? String(field(item, "id"))
        : typeof field(item, "effort") === "string"
          ? String(field(item, "effort"))
          : undefined;
    const mapped = key ? VALID_THINKING[key] : undefined;
    if (mapped && !levels.includes(mapped)) levels.push(mapped);
  }
  return levels.length ? levels : undefined;
};

export const formatContextWindow = (tokens: unknown): string | undefined => {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M context` : `${Math.round(tokens / 1000)}k context`;
};

const extractDirectCost = (item: unknown, selector: string): { inputPerMillion: number; outputPerMillion: number } | undefined => {
  const cost = field(item, "cost");
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) return undefined;
  const inp = field(cost, "input");
  const outp = field(cost, "output");
  if (typeof inp !== "number" || typeof outp !== "number" || !Number.isFinite(inp) || !Number.isFinite(outp) || inp < 0 || outp < 0) {
    return undefined;
  }
  const pricingStatus = typeof field(item, "pricingStatus") === "string" ? String(field(item, "pricingStatus")) : "";
  if (inp === 0 && outp === 0 && pricingStatus !== "fixed" && !/:free\b/i.test(selector)) {
    return undefined;
  }
  return {
    inputPerMillion: Number(inp.toFixed(6)),
    outputPerMillion: Number(outp.toFixed(6)),
  };
};

const runStdout = (command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | undefined> =>
  new Promise(resolve => {
    let stdout = "";
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawn(command, args, { env: { ...withoutSiteMappingSecrets(env), NO_COLOR: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      finish(undefined);
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(undefined);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", () => finish(undefined));
    child.on("close", code => finish(code === 0 ? stdout : undefined));
  });

export const readOmpRolesAndOverrides = async (env: NodeJS.ProcessEnv): Promise<Map<string, string[]>> => {
  const rolesByModel = new Map<string, string[]>();
  const agentDir = await ompAgentDir(env);
  const addRole = (rawModel: unknown, roleName: string) => {
    if (typeof rawModel !== "string" || !rawModel.trim()) return;
    const id = rawModel.trim().replace(THINKING_SUFFIX, "");
    if (!id || id === UNMUTATE_MODEL) return;
    const list = rolesByModel.get(id) ?? [];
    if (!list.includes(roleName)) list.push(roleName);
    rolesByModel.set(id, list);
  };

  for (const name of ["config.yml", "config.yaml"]) {
    const path = join(agentDir, name);
    if (!await exists(path)) continue;
    try {
      const parsed: unknown = parseYaml(await readFile(path, "utf8"));
      const roles = field(parsed, "modelRoles");
      if (roles && typeof roles === "object" && !Array.isArray(roles)) {
        for (const [role, raw] of Object.entries(roles)) {
          addRole(raw, role);
        }
      }
      const taskCfg = field(parsed, "task");
      const agentOverrides = field(taskCfg, "agentModelOverrides");
      if (agentOverrides && typeof agentOverrides === "object" && !Array.isArray(agentOverrides)) {
        for (const [agentName, raw] of Object.entries(agentOverrides)) {
          addRole(raw, agentName);
        }
      }
    } catch { /* ignore unreadable user config */ }
    break;
  }

  const subPath = join(agentDir, "subagent-profiles.yml");
  if (await exists(subPath)) {
    try {
      const parsed: unknown = parseYaml(await readFile(subPath, "utf8"));
      const profiles = field(parsed, "profiles");
      if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) {
        for (const [profileName, cfg] of Object.entries(profiles)) {
          addRole(field(cfg, "model"), profileName);
        }
      }
    } catch { /* ignore unreadable subagent profiles */ }
  }

  return rolesByModel;
};

export async function readOmpDotEnv(agentDir: string): Promise<Record<string, string>> {
  const dotEnvPath = join(agentDir, ".env");
  const vars: Record<string, string> = {};
  if (!await exists(dotEnvPath)) return vars;
  try {
    const text = await readFile(dotEnvPath, "utf8");
    for (const line of text.split("\n")) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (match) {
        vars[match[1]!] = match[2]!.replace(/^['"]|['"]$/g, "");
      }
    }
  } catch { /* ignore unreadable .env */ }
  return vars;
}

export async function readOmpModelsYml(
  agentDir: string,
  env: NodeJS.ProcessEnv,
  dotEnvVars: Record<string, string>,
): Promise<RawOmpProviderEntry[]> {
  const ymlPath = join(agentDir, "models.yml");
  if (!await exists(ymlPath)) return [];
  try {
    const parsed: unknown = parseYaml(await readFile(ymlPath, "utf8"));
    const providers = field(parsed, "providers");
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) return [];
    const entries: RawOmpProviderEntry[] = [];
    for (const [provName, cfg] of Object.entries(providers as Record<string, unknown>)) {
      if (!cfg || typeof cfg !== "object") continue;
      const baseUrlRaw = typeof field(cfg, "baseUrl") === "string" ? String(field(cfg, "baseUrl")).trim().replace(/\/+$/, "") : undefined;
      const apiRaw = typeof field(cfg, "api") === "string" ? String(field(cfg, "api")).trim() : undefined;
      const rawKey = typeof field(cfg, "apiKey") === "string" ? String(field(cfg, "apiKey")).trim() : "";
      const resolvedKey = rawKey
        ? (env[rawKey] ?? dotEnvVars[rawKey] ?? (/^[A-Z0-9_]{6,}$/.test(rawKey) ? undefined : rawKey))
        : undefined;
      const modelsArr = Array.isArray(field(cfg, "models"))
        ? (field(cfg, "models") as unknown[]).filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
        : [];
      entries.push({
        provider: provName,
        ...(baseUrlRaw ? { baseUrl: baseUrlRaw } : {}),
        ...(resolvedKey ? { apiKey: resolvedKey } : {}),
        ...(apiRaw ? { api: apiRaw } : {}),
        explicitModels: modelsArr,
        discovers: Boolean(field(cfg, "discovery")),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

type SqliteDb = {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
};

async function openReadOnlySqlite(dbPath: string): Promise<SqliteDb | undefined> {
  if (!await exists(dbPath)) return undefined;
  try {
    const mod = await import("node:sqlite") as { DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => SqliteDb };
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return undefined;
  }
}

async function readOmpConfiguredProviderSet(
  agentDir: string,
  env: NodeJS.ProcessEnv,
  dotEnvVars: Record<string, string>,
  ymlProviders: readonly RawOmpProviderEntry[],
  rolesByModel: ReadonlyMap<string, string[]>,
): Promise<Set<string>> {
  const configured = new Set<string>();
  for (const entry of ymlProviders) {
    configured.add(entry.provider.toLowerCase());
  }
  for (const modelId of rolesByModel.keys()) {
    if (modelId.includes("/")) {
      configured.add(modelId.slice(0, modelId.indexOf("/")).toLowerCase());
    }
  }
  for (const [envKey, provs] of Object.entries(ENV_KEY_TO_PROVIDER)) {
    if (env[envKey] || dotEnvVars[envKey]) {
      for (const p of provs) configured.add(p);
    }
  }
  const home = env.HOME || homedir();
  if (await exists(join(home, ".aws", "credentials")) || await exists(join(home, ".aws", "config"))) {
    configured.add("amazon-bedrock");
    configured.add("bedrock-mantle");
  }

  const agentDb = await openReadOnlySqlite(join(agentDir, "agent.db"));
  if (agentDb) {
    try {
      const rows = agentDb
        .prepare("SELECT DISTINCT provider FROM auth_credentials WHERE disabled_cause IS NULL OR disabled_cause = ''")
        .all();
      for (const row of rows) {
        const prov = typeof row.provider === "string" ? row.provider.trim().toLowerCase() : "";
        if (!prov || prov.startsWith("mcp_oauth:") || prov === "exa" || prov === "tavily") continue;
        configured.add(prov);
      }
    } catch { /* ignore schema differences */ }
    finally {
      try { agentDb.close(); } catch { /* ignore */ }
    }
  }

  return configured;
}

export type DirectOmpModelRecord = {
  info: BackendModelInfo;
  rawItem: Record<string, unknown>;
};

/**
 * Reads the complete omp model catalog directly from local SQLite (`models.db`), `models.yml`,
 * `agent.db`, and `config.yml` in ~90ms without blocking on slow CLI subprocesses.
 */
export async function readDirectOmpCatalog(
  env: NodeJS.ProcessEnv,
  defaultModel: string | undefined,
  options?: { skipSnapshot?: boolean },
): Promise<{
  models: DirectOmpModelRecord[];
  ymlProviders: RawOmpProviderEntry[];
  configuredProviders: Set<string>;
  rolesByModel: Map<string, string[]>;
  /**
   * Whether a model that only a provider's endpoint lists may be offered. omp answers "Model not found" for an
   * id outside its own catalog, so once models.db is readable that catalog decides: an endpoint's list counts
   * only for a provider with a `discovery` block in models.yml that omp has not cached yet. Without models.db
   * the endpoint lists are all there is.
   */
  offersListed(provider: string): boolean;
}> {
  const agentDir = await ompAgentDir(env);
  const [rolesByModel, dotEnvVars] = await Promise.all([
    readOmpRolesAndOverrides(env),
    readOmpDotEnv(agentDir),
  ]);
  const ymlProviders = await readOmpModelsYml(agentDir, env, dotEnvVars);
  const configuredProviders = await readOmpConfiguredProviderSet(agentDir, env, dotEnvVars, ymlProviders, rolesByModel);

  const byId = new Map<string, DirectOmpModelRecord>();

  const upsertRawModel = (provider: string, item: Record<string, unknown>) => {
    const kind = field(item, "kind");
    if (typeof kind === "string" && kind !== "chat") return;
    const rawSelector = typeof field(item, "selector") === "string" ? String(field(item, "selector")).trim() : "";
    const rawId = typeof field(item, "id") === "string" ? String(field(item, "id")).trim() : "";
    const baseId = rawSelector || rawId;
    if (!baseId) return;
    const id = baseId.startsWith(`${provider}/`) ? baseId : `${provider}/${baseId}`;
    if (id === UNMUTATE_MODEL) return;

    const labelRaw = typeof field(item, "name") === "string" && String(field(item, "name")).trim()
      ? String(field(item, "name")).trim()
      : rawId || id;
    const shortId = id.includes("/") ? id.slice(id.indexOf("/") + 1) : undefined;
    const roles = rolesByModel.get(id) ?? [];
    const aliases = [...roles, ...(shortId && shortId !== labelRaw ? [shortId] : [])];
    const ctx = formatContextWindow(field(item, "contextWindow") ?? field(item, "context_length"));
    const detailParts = [...(roles.length ? [`role: ${roles.join(", ")}`] : []), ...(ctx ? [ctx] : [])];
    const thinking = parseThinkingList(field(item, "thinking"));
    const directCost = extractDirectCost(item, id);

    const existing = byId.get(id);
    const mergedCost = directCost ?? (existing?.info.hasPricing && existing.info.inputPerMillion !== undefined && existing.info.outputPerMillion !== undefined
      ? { inputPerMillion: existing.info.inputPerMillion, outputPerMillion: existing.info.outputPerMillion }
      : undefined);

    byId.set(id, {
      rawItem: existing ? { ...existing.rawItem, ...item } : item,
      info: {
        id,
        label: labelRaw,
        provider,
        ...(aliases.length ? { aliases } : existing?.info.aliases ? { aliases: existing.info.aliases } : {}),
        ...(detailParts.length ? { detail: detailParts.join(" · ") } : existing?.info.detail ? { detail: existing.info.detail } : {}),
        ...(thinking ? { thinking } : existing?.info.thinking ? { thinking: existing.info.thinking } : {}),
        ...(mergedCost
          ? {
              hasPricing: true,
              inputPerMillion: mergedCost.inputPerMillion,
              outputPerMillion: mergedCost.outputPerMillion,
            }
          : {}),
      },
    });
  };

  // 1. Read cached provider catalogs from ~/.omp/agent/models.db (latest entry per provider).
  const cachedProviders = new Set<string>();
  let cacheRead = false;
  const modelsDb = await openReadOnlySqlite(join(agentDir, "models.db"));
  if (modelsDb) {
    try {
      const rows = modelsDb.prepare(`
        SELECT provider_id, updated_at, models
        FROM model_cache m1
        WHERE updated_at = (
          SELECT MAX(m2.updated_at)
          FROM model_cache m2
          WHERE substr(m2.provider_id, 1, instr(m2.provider_id || ':', ':') - 1) = substr(m1.provider_id, 1, instr(m1.provider_id || ':', ':') - 1)
        )
      `).all();
      cacheRead = true;

      for (const row of rows) {
        const providerRaw = typeof row.provider_id === "string" ? row.provider_id.split(":")[0]!.trim() : "";
        if (!providerRaw) continue;
        cachedProviders.add(providerRaw);
        const provLower = providerRaw.toLowerCase();
        // Match exact configured provider or token-plan variant (e.g. xiaomi -> xiaomi-token-plan-*)
        const isConfigured = configuredProviders.size === 0
          || configuredProviders.has(provLower)
          || [...configuredProviders].some(cfgProv => provLower.startsWith(`${cfgProv}-`));
        if (!isConfigured) continue;

        if (typeof row.models !== "string") continue;
        try {
          const list = JSON.parse(row.models) as unknown;
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (item && typeof item === "object") {
              upsertRawModel(providerRaw, item as Record<string, unknown>);
            }
          }
        } catch { /* ignore malformed row */ }
      }
    } catch { /* ignore unreadable models.db */ }
    finally {
      try { modelsDb.close(); } catch { /* ignore */ }
    }
  }

  // 2. Overlay explicit user-configured models from ~/.omp/agent/models.yml (takes precedence!).
  for (const provEntry of ymlProviders) {
    for (const item of provEntry.explicitModels) {
      upsertRawModel(provEntry.provider, item);
    }
  }
  const uncachedDiscovery = new Set(ymlProviders.filter(entry => entry.discovers && !cachedProviders.has(entry.provider)).map(entry => entry.provider));
  const offersListed = (provider: string): boolean => !cacheRead || uncachedDiscovery.has(provider);

  // 3. Overlay any previously live-scanned models persisted in provider-catalog-snapshot-omp.json.
  const snapshotPath = join(resolveMemoryDir(env), "provider-catalog-snapshot-omp.json");
  if (!options?.skipSnapshot && await exists(snapshotPath)) {
    try {
      const snap = JSON.parse(await readFile(snapshotPath, "utf8")) as {
        models?: {
          id: string;
          label: string;
          provider: string;
          thinking?: Thinking[];
          hasPricing?: boolean;
          inputPerMillion?: number;
          outputPerMillion?: number;
        }[];
      };
      if (Array.isArray(snap.models)) {
        for (const sm of snap.models) {
          if (!sm.id || sm.id === UNMUTATE_MODEL) continue;
          const existing = byId.get(sm.id);
          if (!existing) {
            // A live scan saved what the provider's endpoint lists; omp runs only what its own catalog holds.
            if (!offersListed(sm.provider)) continue;
            const roles = rolesByModel.get(sm.id) ?? [];
            const shortId = sm.id.includes("/") ? sm.id.slice(sm.id.indexOf("/") + 1) : undefined;
            const aliases = [...roles, ...(shortId && shortId !== sm.label ? [shortId] : [])];
            byId.set(sm.id, {
              rawItem: sm as unknown as Record<string, unknown>,
              info: {
                id: sm.id,
                label: sm.label || sm.id,
                provider: sm.provider,
                ...(aliases.length ? { aliases } : {}),
                ...(roles.length ? { detail: `role: ${roles.join(", ")}` } : {}),
                ...(sm.thinking?.length ? { thinking: [...sm.thinking] } : {}),
                ...(sm.hasPricing && sm.inputPerMillion !== undefined && sm.outputPerMillion !== undefined
                  ? { hasPricing: true, inputPerMillion: sm.inputPerMillion, outputPerMillion: sm.outputPerMillion }
                  : {}),
              },
            });
          } else if (sm.hasPricing && sm.inputPerMillion !== undefined && sm.outputPerMillion !== undefined && !existing.info.hasPricing) {
            existing.info.hasPricing = true;
            existing.info.inputPerMillion = sm.inputPerMillion;
            existing.info.outputPerMillion = sm.outputPerMillion;
          }
        }
      }
    } catch { /* ignore unreadable snapshot */ }
  }

  // 4. Fallback to `omp models --json` ONLY if neither models.db nor models.yml exists.
  if (byId.size === 0 && ymlProviders.length === 0) {
    const stdout = await runOmpModelsJson(env);
    if (stdout) {
      try {
        const parsed: unknown = JSON.parse(stdout);
        const list = Array.isArray(field(parsed, "models")) ? (field(parsed, "models") as unknown[]) : [];
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const prov = typeof rec.provider === "string" && rec.provider.trim()
            ? rec.provider.trim()
            : typeof rec.selector === "string" && rec.selector.includes("/")
              ? rec.selector.slice(0, rec.selector.indexOf("/"))
              : "omp";
          upsertRawModel(prov, rec);
        }
      } catch { /* ignore */ }
    }
  }

  // 5. Ensure every role / agent override model and configured default model is present.
  for (const [id, roles] of rolesByModel) {
    if (byId.has(id) || id === UNMUTATE_MODEL) continue;
    const provider = id.includes("/") ? id.slice(0, id.indexOf("/")) : undefined;
    const shortId = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    byId.set(id, {
      rawItem: { id },
      info: {
        id,
        label: shortId,
        ...(provider ? { provider } : {}),
        aliases: roles,
        detail: `role: ${roles.join(", ")}`,
      },
    });
  }

  if (defaultModel && !byId.has(defaultModel) && defaultModel !== UNMUTATE_MODEL) {
    const provider = defaultModel.includes("/") ? defaultModel.slice(0, defaultModel.indexOf("/")) : undefined;
    byId.set(defaultModel, {
      rawItem: { id: defaultModel },
      info: {
        id: defaultModel,
        label: defaultModel,
        ...(provider ? { provider } : {}),
        aliases: ["default"],
        detail: "Configured default",
      },
    });
  }

  const sorted = [...byId.values()].sort((a, b) => {
    const aDefault = a.info.id === defaultModel ? 0 : 1;
    const bDefault = b.info.id === defaultModel ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    const aRole = rolesByModel.has(a.info.id) ? 0 : 1;
    const bRole = rolesByModel.has(b.info.id) ? 0 : 1;
    if (aRole !== bRole) return aRole - bRole;
    return a.info.label.localeCompare(b.info.label);
  });

  return { models: sorted, ymlProviders, configuredProviders, rolesByModel, offersListed };
}

const ompModelsJsonCache = new Map<string, { expiresAt: number; stdout: string }>();
const ompModelsJsonInFlight = new Map<string, Promise<string | undefined>>();

export async function runOmpModelsJson(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const exe = backendExecutable("omp", env);
  const available = exe.includes("/") || Boolean(which(exe, env));
  if (!available) return undefined;

  const cacheKey = `${exe}::${env.PI_CODING_AGENT_DIR ?? ""}`;
  const cached = ompModelsJsonCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.stdout;
  }
  const active = ompModelsJsonInFlight.get(cacheKey);
  if (active) {
    return active;
  }

  const job = runStdout(exe, ["models", "--json", "--no-extensions"], env, 15_000).then(stdout => {
    ompModelsJsonInFlight.delete(cacheKey);
    if (stdout) {
      ompModelsJsonCache.set(cacheKey, { expiresAt: Date.now() + 60_000, stdout });
    }
    return stdout;
  });
  ompModelsJsonInFlight.set(cacheKey, job);
  return job;
}

async function ompModels(env: NodeJS.ProcessEnv, defaultModel: string | undefined): Promise<BackendModelInfo[]> {
  const direct = await readDirectOmpCatalog(env, defaultModel);
  return direct.models.map(entry => entry.info);
}

const CLAUDE_ALIASES: readonly BackendModelInfo[] = [
  { id: "opus", label: "Opus (rolling alias)", provider: "anthropic", aliases: ["opus", "latest opus"], detail: "Claude Code's current flagship Opus model", thinking: [...THINKING_LEVELS_ORDER], hasPricing: true, inputPerMillion: 5, outputPerMillion: 25 },
  { id: "sonnet", label: "Sonnet (rolling alias)", provider: "anthropic", aliases: ["sonnet", "latest sonnet"], detail: "Claude Code's balanced everyday model", thinking: [...THINKING_LEVELS_ORDER], hasPricing: true, inputPerMillion: 3, outputPerMillion: 15 },
  { id: "haiku", label: "Haiku (rolling alias)", provider: "anthropic", aliases: ["haiku", "fast"], detail: "Claude Code's fastest model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 0.8, outputPerMillion: 4 },
  { id: "opusplan", label: "Opus Plan (rolling alias)", provider: "anthropic", aliases: ["plan"], detail: "Plans with Opus, executes with Sonnet", thinking: [...THINKING_LEVELS_ORDER], hasPricing: true, inputPerMillion: 5, outputPerMillion: 25 },
];

async function claudeModels(env: NodeJS.ProcessEnv, defaultModel: string | undefined): Promise<BackendModelInfo[]> {
  const byId = new Map<string, BackendModelInfo>();
  for (const alias of CLAUDE_ALIASES) byId.set(alias.id, { ...alias });

  const catalogDir = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "cache", "model-catalog");
  const names = await readdir(catalogDir).catch(() => [] as string[]);
  const candidates = await Promise.all(names.filter(name => name.endsWith(".json")).map(async name => {
    const path = join(catalogDir, name);
    const info = await stat(path).catch(() => undefined);
    return info ? { path, mtimeMs: info.mtimeMs } : undefined;
  }));
  const newest = candidates.filter((item): item is { path: string; mtimeMs: number } => item !== undefined).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];

  if (newest) {
    try {
      const parsed: unknown = JSON.parse(await readFile(newest.path, "utf8"));
      const config = field(field(parsed, "catalog"), "config");
      const list = Array.isArray(field(config, "models")) ? (field(config, "models") as unknown[]) : [];
      for (const item of list) {
        const id = typeof field(item, "id") === "string" ? String(field(item, "id")).trim() : "";
        if (!id || id === UNMUTATE_MODEL || field(item, "disabled") === true) continue;
        const label = typeof field(item, "name") === "string" && String(field(item, "name")).trim() ? String(field(item, "name")).trim() : id;
        const shortName = typeof field(item, "short_name") === "string" ? String(field(item, "short_name")).trim() : undefined;
        const description = typeof field(item, "description") === "string" ? String(field(item, "description")).trim() : undefined;
        const thinking = parseThinkingList(field(item, "thinking"));
        byId.set(id, {
          id,
          label,
          provider: "anthropic",
          ...(shortName ? { aliases: [shortName.toLowerCase()] } : {}),
          ...(description ? { detail: description } : {}),
          ...(thinking ? { thinking } : {}),
        });
      }
    } catch { /* ignore unreadable cache */ }
  }

  if (defaultModel && !byId.has(defaultModel)) {
    byId.set(defaultModel, { id: defaultModel, label: defaultModel, provider: "anthropic", aliases: ["default"], detail: "Configured default" });
  }
  return [...byId.values()].sort((a, b) => (a.id === defaultModel ? -1 : b.id === defaultModel ? 1 : 0));
}

const CODEX_FALLBACKS: readonly BackendModelInfo[] = [
  { id: "gpt-5.2-codex", label: "GPT-5.2 Codex", provider: "codex", aliases: ["codex"], detail: "Codex coding agent model", thinking: ["low", "medium", "high", "xhigh"], hasPricing: true, inputPerMillion: 2.5, outputPerMillion: 10 },
  { id: "o3", label: "o3", provider: "codex", aliases: ["reasoning"], detail: "OpenAI reasoning model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 2, outputPerMillion: 8 },
  { id: "o4-mini", label: "o4-mini", provider: "codex", aliases: ["fast"], detail: "Fast reasoning model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 1.1, outputPerMillion: 4.4 },
];

async function codexModels(env: NodeJS.ProcessEnv, defaultModel: string | undefined): Promise<BackendModelInfo[]> {
  const byId = new Map<string, BackendModelInfo>();
  const cachePath = join(env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
  if (await exists(cachePath)) {
    try {
      const parsed: unknown = JSON.parse(await readFile(cachePath, "utf8"));
      const list = Array.isArray(field(parsed, "models")) ? (field(parsed, "models") as unknown[]) : [];
      const visible = list
        .filter(item => field(item, "visibility") !== "hide")
        .sort((a, b) => (typeof field(a, "priority") === "number" ? Number(field(a, "priority")) : 999) - (typeof field(b, "priority") === "number" ? Number(field(b, "priority")) : 999));
      for (const item of visible) {
        const id = typeof field(item, "slug") === "string" ? String(field(item, "slug")).trim() : "";
        if (!id || id === UNMUTATE_MODEL) continue;
        const label = typeof field(item, "display_name") === "string" && String(field(item, "display_name")).trim() ? String(field(item, "display_name")).trim() : id;
        const description = typeof field(item, "description") === "string" ? String(field(item, "description")).trim() : undefined;
        const ctx = formatContextWindow(field(item, "context_window"));
        const detail = [description, ctx].filter(Boolean).join(" · ");
        const thinking = parseThinkingList(field(item, "supported_reasoning_levels"));
        byId.set(id, {
          id,
          label,
          provider: "codex",
          ...(detail ? { detail } : {}),
          ...(thinking ? { thinking } : {}),
        });
      }
    } catch { /* ignore unreadable cache */ }
  }
  if (!byId.size) {
    for (const fallback of CODEX_FALLBACKS) byId.set(fallback.id, { ...fallback });
  }
  if (defaultModel && !byId.has(defaultModel)) {
    byId.set(defaultModel, { id: defaultModel, label: defaultModel, provider: "codex", aliases: ["default"], detail: "Configured in config.toml" });
  }
  return [...byId.values()].sort((a, b) => (a.id === defaultModel ? -1 : b.id === defaultModel ? 1 : 0));
}

const OPENAI_SUGGESTIONS: readonly BackendModelInfo[] = [
  { id: "gpt-5.2", label: "GPT-5.2", provider: "openai", detail: "OpenAI flagship chat/reasoning model", thinking: ["low", "medium", "high", "xhigh"], hasPricing: true, inputPerMillion: 2.5, outputPerMillion: 10 },
  { id: "o3", label: "o3", provider: "openai", detail: "OpenAI reasoning model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 2, outputPerMillion: 8 },
  { id: "o4-mini", label: "o4-mini", provider: "openai", detail: "Fast OpenAI reasoning model", thinking: ["low", "medium", "high"], hasPricing: true, inputPerMillion: 1.1, outputPerMillion: 4.4 },
];

const isLoopbackUrl = (rawUrl: string): boolean => {
  try {
    const host = new URL(rawUrl).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
};

async function openaiModels(env: NodeJS.ProcessEnv, defaultModel: string | undefined): Promise<BackendModelInfo[]> {
  const config = openaiConfig(env);
  const byId = new Map<string, BackendModelInfo>();
  if (defaultModel && defaultModel !== UNMUTATE_MODEL) {
    byId.set(defaultModel, { id: defaultModel, label: defaultModel, provider: "openai", aliases: ["default"], detail: "BRUTEFORCE_SPEC_OPENAI_MODEL" });
  }
  if (isLoopbackUrl(config.baseUrl)) {
    try {
      const response = await fetch(`${config.baseUrl}/models`, {
        headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {},
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) {
        const parsed: unknown = await response.json();
        const data = Array.isArray(field(parsed, "data")) ? (field(parsed, "data") as unknown[]) : [];
        for (const item of data) {
          const id = typeof field(item, "id") === "string" ? String(field(item, "id")).trim() : "";
          if (!id || id === UNMUTATE_MODEL || byId.has(id)) continue;
          byId.set(id, { id, label: id, provider: "local", detail: `Served by ${config.baseUrl}` });
        }
      }
    } catch { /* local server offline */ }
  }
  if (!byId.size) {
    for (const suggestion of OPENAI_SUGGESTIONS) byId.set(suggestion.id, { ...suggestion });
  }
  return [...byId.values()];
}

/** Discovers the local model catalog for `backend` without making external network calls. */
export async function listBackendModels(backend: BackendName, env: NodeJS.ProcessEnv = process.env): Promise<BackendModelsCatalog> {
  const runnerNote = harnessRunnerNote(backend, env);
  if (env.BRUTEFORCE_SPEC_FAKE_MODEL) {
    const fake = FAKE_CATALOGS[backend].map(item => ({ ...item, ...(item.aliases ? { aliases: [...item.aliases] } : {}), ...(item.thinking ? { thinking: [...item.thinking] } : {}) }));
    return { backend, defaultModel: fake[0]?.id, runnerNote, models: fake };
  }
  const defaultModelRaw = await backendDefaultModel(backend, env);
  const defaultModel = defaultModelRaw === UNMUTATE_MODEL ? undefined : defaultModelRaw;
  const models = backend === "omp"
    ? await ompModels(env, defaultModel)
    : backend === "claude"
      ? await claudeModels(env, defaultModel)
      : backend === "codex"
        ? await codexModels(env, defaultModel)
        : await openaiModels(env, defaultModel);
  return {
    backend,
    ...(defaultModel ? { defaultModel } : {}),
    runnerNote,
    models,
  };
}
