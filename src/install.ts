import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { which } from "./backends/process.ts";
import { PACKAGE_ROOT as ROOT } from "./paths.ts";

export const AGENTS = ["omp", "claude", "codex", "opencode", "cursor", "gemini", "openclaw"] as const;
export type Agent = (typeof AGENTS)[number];

export interface InstallContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Runs an agent's own CLI (for its `mcp add` command). */
  exec(command: string[]): Promise<{ code: number; output: string }>;
  /** How agents start the MCP server, e.g. ["bruteforce-spec", "mcp"]. */
  server: string[];
}

export function defaultContext(env: NodeJS.ProcessEnv = process.env): InstallContext {
  return {
    home: homedir(),
    env,
    exec(command) {
      const { promise, resolve } = Promise.withResolvers<{ code: number; output: string }>();
      execFile(command[0]!, command.slice(1), { timeout: 60_000, env }, (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, output: `${stdout}${stderr}`.trim() });
      });
      return promise;
    },
    // A PATH entry survives upgrades. Under npx/bunx the script sits in a cache folder,
    // so agents start it the same way; a plain checkout is started by absolute path.
    server: which("bruteforce-spec", env) ? ["bruteforce-spec", "mcp"]
      : /[\\/](?:_npx|bunx-[^\\/]*|\.bun[\\/]install[\\/]cache)[\\/]/.test(ROOT) ? ["npx", "-y", "bruteforce-spec", "mcp"]
      : [process.execPath, process.argv[1]!, "mcp"],
  };
}

/** The CLI each agent is started with; an agent counts as installed when it is on PATH or has its config folder. */
const AGENT_BINARIES: Record<Agent, string> = { omp: "omp", claude: "claude", codex: "codex", opencode: "opencode", cursor: "cursor", gemini: "gemini", openclaw: "openclaw" };
const configFolder = (agent: Agent, home: string): string => ({
  omp: join(home, ".omp"), claude: join(home, ".claude"), codex: join(home, ".codex"), opencode: join(home, ".config/opencode"),
  cursor: join(home, ".cursor"), gemini: join(home, ".gemini"), openclaw: join(home, ".openclaw"),
})[agent];

export function detectAgents(context: Pick<InstallContext, "home" | "env">): Agent[] {
  return AGENTS.filter(agent => which(AGENT_BINARIES[agent], context.env) || existsSync(configFolder(agent, context.home)));
}

async function place(from: string, to: string): Promise<string> {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(join(ROOT, from), to);
  return `copied ${from} to ${to}`;
}

/** Adds or replaces mcpServers["bruteforce-spec"] in a JSON config file (Cursor, omp). */
async function mergeJson(file: string, entry: Record<string, unknown>): Promise<string> {
  let config: Record<string, unknown> = {};
  if (existsSync(file)) {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object.`);
    config = Object.fromEntries(Object.entries(parsed));
  }
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  config.mcpServers = { ...servers, "bruteforce-spec": entry };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
  return `registered the MCP server in ${file}`;
}

/** Runs the agent's own `mcp add`, replacing an older bruteforce-spec entry first. */
async function viaCli(context: InstallContext, agent: Agent, remove: string[], add: string[]): Promise<string> {
  const binary = which(AGENT_BINARIES[agent], context.env);
  const manual = [AGENT_BINARIES[agent], ...add].map(arg => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
  if (!binary) return `skipped the MCP server: ${AGENT_BINARIES[agent]} is not on PATH. Register it later with: ${manual}`;
  if (remove.length) await context.exec([binary, ...remove]);
  const result = await context.exec([binary, ...add]);
  if (result.code === 0) return `registered the MCP server with: ${manual}`;
  // CLIs often print a generic first line ("The CLI command failed.") and the cause after it.
  const lines = result.output.split("\n").map(line => line.replace(/^\[[\w-]+\]\s*/, "").trim()).filter(Boolean);
  const reason = lines.find(line => /^(?:reason|error)\b/i.test(line))?.replace(/^(?:reason|error):?\s*/i, "") ?? lines[0] ?? `exit code ${result.code}`;
  return `could not register the MCP server: ${reason} Run when fixed: ${manual}`;
}

/** Installs the adapters and registers the MCP server for one agent, at user level. Returns what it did. */
export async function install(agent: Agent, context: InstallContext): Promise<string[]> {
  const { home, server } = context;
  const [command, ...args] = server;
  const skill = "skills/bruteforce-spec/SKILL.md";
  const shared = join(home, ".agents/skills/bruteforce-spec/SKILL.md");
  switch (agent) {
    case "omp": {
      const loader = join(home, ".omp/agent/extensions/bruteforce-spec.ts");
      await mkdir(dirname(loader), { recursive: true });
      await writeFile(loader, `export { default } from ${JSON.stringify(join(ROOT, "src/extension.ts"))};\n`);
      return [`wrote the /spec extension loader ${loader}`, await place(skill, join(home, ".claude/skills/bruteforce-spec/SKILL.md")),
        await mergeJson(join(home, ".omp/agent/mcp.json"), { type: "stdio", command, args })];
    }
    case "claude":
      return [await place("adapters/claude/commands/spec.md", join(home, ".claude/commands/spec.md")), await place(skill, join(home, ".claude/skills/bruteforce-spec/SKILL.md")),
        await viaCli(context, agent, ["mcp", "remove", "--scope", "user", "bruteforce-spec"], ["mcp", "add", "--scope", "user", "bruteforce-spec", "--", ...server])];
    case "codex":
      // Codex dropped custom prompt files; its skill is the command (`$bruteforce-spec` or /skills).
      return [await place(skill, shared), await viaCli(context, agent, ["mcp", "remove", "bruteforce-spec"], ["mcp", "add", "bruteforce-spec", "--", ...server])];
    case "opencode":
      return [await place("adapters/opencode/commands/spec.md", join(home, ".config/opencode/commands/spec.md")), await place(skill, shared),
        await viaCli(context, agent, ["mcp", "remove", "bruteforce-spec", "--global"], ["mcp", "add", "bruteforce-spec", "--global", "--", ...server])];
    case "cursor":
      // Cursor documents commands only per project (.cursor/commands); its skills work as /bruteforce-spec everywhere.
      return [await place(skill, shared), await mergeJson(join(home, ".cursor/mcp.json"), { type: "stdio", command, args })];
    case "gemini":
      return [await place("adapters/gemini/commands/spec.toml", join(home, ".gemini/commands/spec.toml")), await place(skill, shared),
        await viaCli(context, agent, ["mcp", "remove", "-s", "user", "bruteforce-spec"], ["mcp", "add", "-s", "user", "bruteforce-spec", ...server])];
    case "openclaw":
      // OpenClaw turns skills into /name commands; ~/.openclaw/skills is its shared skill folder.
      return [await place(skill, join(home, ".openclaw/skills/bruteforce-spec/SKILL.md")),
        await viaCli(context, agent, [], ["mcp", "set", "bruteforce-spec", JSON.stringify({ command, args })])];
  }
}
