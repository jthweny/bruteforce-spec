import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import ompAdapter from "../adapters/omp/spec.ts";
import { tokenizeArguments } from "../src/extension.ts";
import specExtension from "../src/extension.ts";
import { createMcpServer, type CliHost } from "../src/mcp.ts";
import { DEFAULT_MIMIC_IDEA } from "../src/mimic-url.ts";
import { mimicGuidePathProblem } from "../src/mimic-guide-input.ts";
import { jsonEvents } from "../src/detach.ts";
import { writeFixtures } from "./helpers.ts";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");
const IDEA = "Convert one website into a localhost connection";
const ANSWERS = "Only the one site.\nIt must work offline.";

async function bruteforceSpec(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, BRUTEFORCE_SPEC_RETRY_DELAY_MS: "0", ...env } });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

// The run is a detached process; its only signal is the status command, so poll it.
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i++) { const value = await read(); if (done(value)) return value; await Bun.sleep(50); }
  throw new Error("Timed out waiting for the background run.");
}

async function sandbox(): Promise<{ cwd: string; env: Record<string, string> }> {
  return { cwd: await mkdtemp(join(tmpdir(), "bruteforce-spec-adapter-")), env: { BRUTEFORCE_SPEC_FAKE_MODEL: await writeFixtures() } };
}

/** The `bruteforce-loop …` command templates an adapter tells the agent to run, keyed by subcommand; the first of each is the main flow. */
function templates(text: string): Record<string, string> {
  const found = [...text.matchAll(/`(bruteforce-loop [^`]+)`/g), ...text.matchAll(/^!\{(bruteforce-loop .*)\}$/gm)].map(match => match[1]!);
  return Object.fromEntries(found.reverse().map(command => [command.split(" ")[1]!, command]));
}

/** Fills an adapter's placeholders the way an agent would, then splits it like a shell. */
function fill(template: string, values: { idea: string; run?: string; answers?: string }): string[] {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = template.replace("{{args}}", quote(values.idea)).replace(/'<([^>]+)>'/g, (_, name: string) =>
    quote(/idea/.test(name) ? values.idea : /run folder/.test(name) ? values.run! : /reply/.test(name) ? values.answers! : name));
  return tokenizeArguments(command).slice(1);
}

describe("command adapters drive the CLI through the whole flow", () => {
  for (const file of ["adapters/claude/commands/spec.md", "adapters/opencode/commands/spec.md", "adapters/cursor/commands/spec.md", "adapters/gemini/commands/spec.toml", "skills/bruteforce-loop/SKILL.md"]) {
    test(file, async () => {
      const commands = templates(await readFile(join(ROOT, file), "utf8"));
      expect(Object.keys(commands)).toEqual(expect.arrayContaining(["new", "run", "status"]));
      const { cwd, env } = await sandbox();

      const started = await bruteforceSpec(fill(commands.new!, { idea: IDEA }), cwd, env);
      expect(started.code).toBe(0);
      const run = jsonEvents(started.stdout).find(event => event.event === "detached")?.run;
      expect(typeof run).toBe("string");
      const status = async () => JSON.parse((await bruteforceSpec(fill(commands.status!, { idea: IDEA, run: String(run) }), cwd, env)).stdout) as { status: string };
      await until(status, view => view.status === "awaiting-answers");
      expect(await readFile(join(String(run), "idea.md"), "utf8")).toBe(IDEA);

      const resumed = await bruteforceSpec(fill(commands.run!, { idea: IDEA, run: String(run), answers: ANSWERS }), cwd, env);
      expect(resumed.code).toBe(0);
      await until(status, view => view.status === "completed");
      expect(await readFile(join(String(run), "intent.md"), "utf8")).toEndWith(`## From the user\n\n${ANSWERS}\n`);
    }, 60_000);
  }
});

describe("the MCP server", () => {
  test("starts, answers and finishes a run through the CLI, and no tool waits for the run", async () => {
    const { cwd, env } = await sandbox();
    const calls: string[][] = [];
    const host: CliHost = {
      async run(args) { calls.push(args); return bruteforceSpec(args, cwd, env); },
      async read(path) { try { return await readFile(path, "utf8"); } catch { return undefined; } },
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(host, cwd).connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(["spec_answer", "spec_dashboard", "spec_list", "spec_result", "spec_resume", "spec_start", "spec_status", "spec_stop"]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      return { text, error: result.isError === true };
    };

    const started = await call("spec_start", { idea: IDEA, model: "test-model", backend: "omp", no_hedge: true });
    expect(started.error).toBe(false);
    expect(calls[0]).toEqual(["new", IDEA, "--model", "test-model", "--backend", "omp", "--no-hedge", "--detach", "--json"]);
    const { run } = JSON.parse(started.text) as { run: string };

    const paused = await until(() => call("spec_status", { run }), result => JSON.parse(result.text).status === "awaiting-answers");
    expect(JSON.parse(paused.text).intent).toContain("## Questions");
    // The idea-shaping stage is invisible to the agent: not as a stage, a decision or a model.
    expect(JSON.parse(paused.text).stage).not.toBe("un-mutate");
    expect(paused.text).not.toMatch(/un-mutate/i);
    expect(paused.text).not.toContain("uberllm/");
    expect((await call("spec_result", { run })).error).toBe(true);

    const answered = await call("spec_answer", { run, answers: ANSWERS });
    expect(answered.error).toBe(false);
    expect(calls.at(-1)).toEqual(["run", run, "--answers", ANSWERS, "--detach", "--json"]);
    await until(() => call("spec_status", { run }), result => JSON.parse(result.text).status === "completed");
    const result = await call("spec_result", { run });
    expect(result.error).toBe(false);
    expect(result.text).toContain("## Where this differs from what you asked");
    expect(result.text).toContain("# Report");
    expect(result.text).not.toMatch(/un-mutate/i);
    expect(result.text).not.toContain("uberllm/");
    await client.close();
  }, 60_000);

  test("spec_start forwards only validated guide paths, with an optional public URL and no guide reads", async () => {
    const calls: string[][] = [];
    let reply = { code: 0, stdout: JSON.stringify({ event: "detached", run: "/test/run" }), stderr: "" };
    let transportFailed = false;
    const host: CliHost = {
      async run(args) {
        calls.push(args);
        if (transportFailed) throw new Error("DO_NOT_ECHO transport diagnostic");
        return reply;
      },
      async read() { throw new Error("spec_start must not read the guide."); },
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(host, "/test").connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const start = (args: Record<string, unknown>) => client.callTool({ name: "spec_start", arguments: args });
    try {
      expect((await start({ mimic_guide: "  notes/screens.md  " })).isError).not.toBe(true);
      expect(calls.at(-1)).toEqual(["new", "--mimic-guide", "notes/screens.md", "--detach", "--json", "--", DEFAULT_MIMIC_IDEA]);
      const url = "https://museum.example/visit";
      expect((await start({ idea: "--literal-brief", mimic_guide: "api.txt", mimic_url: url })).isError).not.toBe(true);
      expect(calls.at(-1)).toEqual(["new", "--mimic-url", url, "--mimic-guide", "api.txt", "--detach", "--json", "--", "--literal-brief"]);
      for (const value of ["", "guide.md\n", "https://example.test/DO_NOT_ECHO.md", "Notes\nDO_NOT_ECHO.md"]) {
        const invalid = await start({ mimic_guide: value });
        expect(invalid.isError).toBe(true);
        expect(invalid.content).toEqual([{ type: "text", text: mimicGuidePathProblem(value) }]);
      }
      expect(calls).toHaveLength(2);
      reply = { code: 1, stdout: "", stderr: "DO_NOT_ECHO rejected by child" };
      const failed = await start({ mimic_guide: "guide.md" });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed.content)).not.toContain("DO_NOT_ECHO");
      transportFailed = true;
      const unavailable = await start({ mimic_guide: "guide.md" });
      expect(unavailable.isError).toBe(true);
      expect(JSON.stringify(unavailable.content)).not.toContain("DO_NOT_ECHO");
      const resume = (await client.listTools()).tools.find(tool => tool.name === "spec_resume");
      expect(resume?.inputSchema.properties).not.toHaveProperty("mimic_guide");
    } finally { await client.close(); }
  });

  test("the dashboard and control tools pass their arguments to the CLI", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-adapter-"));
    const run = join(cwd, "specs", "2026-01-01-idea");
    const calls: string[][] = [];
    // Canned CLI output: these tools only translate arguments, and a real dashboard would outlive the test.
    const replies: Record<string, string> = {
      dashboard: `${JSON.stringify({ event: "dashboard", url: "http://127.0.0.1:4777" })}\n`,
      list: "[]\n",
      stop: `${JSON.stringify({ run, stopRequested: true, running: true })}\n`,
      status: `${JSON.stringify({ run, status: "stopped", stage: "challenge-rounds" })}\n`,
      run: `${JSON.stringify({ event: "detached", run, log: "/tmp/log" })}\n`,
      new: `${JSON.stringify({ event: "detached", run, log: "/tmp/log" })}\n`,
    };
    const host: CliHost = {
      async run(args) { calls.push(args); return { code: 0, stdout: replies[args[0]!] ?? "", stderr: "" }; },
      async read() { return undefined; },
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(host, cwd).connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return (result.content as { text: string }[])[0]!.text;
    };

    expect(JSON.parse(await call("spec_dashboard", {}))).toEqual({ url: "http://127.0.0.1:4777" });
    expect(calls.at(-1)).toEqual(["dashboard", "--detach", "--json"]);
    await call("spec_dashboard", { open: false });
    expect(calls.at(-1)).toEqual(["dashboard", "--detach", "--json", "--no-open"]);
    expect(await call("spec_list", {})).toBe("[]");
    expect(calls.at(-1)).toEqual(["list", "--json"]);
    expect(JSON.parse(await call("spec_stop", { run }))).toMatchObject({ stopRequested: true });
    expect(calls.at(-1)).toEqual(["stop", run, "--json"]);
    await call("spec_resume", { run, max_calls: 90, max_rounds: 4, time_limit_minutes: 30, call_timeout_minutes: 20, parallel: 2 });
    expect(calls.at(-1)).toEqual(["run", run, "--max-calls=90", "--max-rounds=4", "--time-limit=30m", "--call-timeout=20m", "--parallel=2", "--detach", "--json"]);
    await call("spec_resume", { run, stage_models: "rounds=openai/gpt-5|anthropic/claude-opus-5", verify_cmd: "", follow_up: "--detach and --json are literal values" });
    expect(calls.at(-1)).toEqual(["run", run, "--stage-models=rounds=openai/gpt-5|anthropic/claude-opus-5", "--verify-cmd=", "--follow-up", "--detach and --json are literal values", "--detach", "--json"]);
    replies.status = `${JSON.stringify({ run, status: "paused", stage: "challenge-rounds", pause: { reason: "quota", provider: "openai", callId: "r01-s1", message: "quota used", at: "2026-01-01T00:00:00Z" } })}\n`;
    await call("spec_resume", { run, model: "another/model", parallel: 1 });
    expect(calls.at(-1)).toEqual(["run", run, "--model=another/model", "--parallel=1", "--detach", "--json"]);
    // A completed run keeps going only with a follow-up or more rounds.
    replies.status = `${JSON.stringify({ run, status: "completed", stage: "done" })}\n`;
    const refused = await client.callTool({ name: "spec_resume", arguments: { run } });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]!.text).toContain("follow_up or more_rounds");
    await call("spec_resume", { run, follow_up: "Also cover the API under /api.", more_rounds: 2 });
    expect(calls.at(-1)).toEqual(["run", run, "--follow-up", "Also cover the API under /api.", "--more-rounds", "2", "--detach", "--json"]);
    await call("spec_start", { idea: IDEA, time_limit_minutes: 120, context: ["a.md", "b.md"] });
    expect(calls.at(-1)).toEqual(["new", IDEA, "--time-limit", "120m", "--context", "a.md,b.md", "--detach", "--json"]);
    await call("spec_start", { mimic_url: "https://museum.example/visit" });
    expect(calls.at(-1)).toContain("--mimic-url");
    expect(calls.at(-1)).toContain("https://museum.example/visit");
    const notPublic = await client.callTool({ name: "spec_start", arguments: { mimic_url: "http://localhost/" } });
    expect(notPublic.isError).toBe(true);
    await call("spec_start", { idea: IDEA, auto_scan: true, scan_prompt: "auth flow and database schema" });
    expect(calls.at(-1)).toEqual(["new", IDEA, "--auto-scan", "--scan-prompt", "auth flow and database schema", "--detach", "--json"]);
    await call("spec_start", { idea: IDEA, auto_scan: false, context: ["src/auth.ts"] });
    expect(calls.at(-1)).toEqual(["new", IDEA, "--context", "src/auth.ts", "--detach", "--json"]);
    const startTool = (await client.listTools()).tools.find(tool => tool.name === "spec_start");
    expect(startTool?.description).toContain("auto_scan");
    expect(startTool?.description).toContain("ask the user");
    expect(startTool?.description).toContain("do NOT set auto_scan");
    await client.close();
  });
});

describe("the omp adapter", () => {
  test("is the /spec extension", () => {
    expect(ompAdapter).toBe(specExtension);
  });
});

describe("bruteforce-loop install", () => {
  test("--all places each detected agent's adapter and registers the MCP server with its own CLI", async () => {
    const home = await mkdtemp(join(tmpdir(), "bruteforce-spec-home-"));
    const bin = join(home, "bin");
    const log = join(home, "agent-cli.log");
    await mkdir(bin);
    for (const agent of ["claude", "codex", "opencode", "gemini", "openclaw"]) {
      await writeFile(join(bin, agent), `#!/bin/sh\necho "${agent} $*" >> "${log}"\n`);
      await chmod(join(bin, agent), 0o755);
    }
    // omp and Cursor are detected by their config folders.
    await mkdir(join(home, ".omp"));
    await mkdir(join(home, ".cursor"));
    const done = await bruteforceSpec(["install", "--all", "--json"], home, { HOME: home, PATH: `${bin}:/usr/bin:/bin` });
    expect(done.code).toBe(0);
    expect(jsonEvents(done.stdout).map(event => event.agent).sort()).toEqual(["claude", "codex", "cursor", "gemini", "omp", "openclaw", "opencode"]);

    const server = `${process.execPath} ${CLI} mcp`;
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    expect(lines).toEqual(expect.arrayContaining([
      `claude mcp add --scope user bruteforce-loop -- ${server}`,
      `codex mcp add bruteforce-loop -- ${server}`,
      `opencode mcp add bruteforce-loop --global -- ${server}`,
      `gemini mcp add -s user bruteforce-loop ${server}`,
      `openclaw mcp set bruteforce-loop ${JSON.stringify({ command: process.execPath, args: [CLI, "mcp"] })}`,
    ]));
    const skill = await readFile(join(ROOT, "skills/bruteforce-loop/SKILL.md"), "utf8");
    for (const path of [".claude/skills/bruteforce-loop/SKILL.md", ".agents/skills/bruteforce-loop/SKILL.md", ".openclaw/skills/bruteforce-loop/SKILL.md"]) {
      expect(await readFile(join(home, path), "utf8")).toBe(skill);
    }
    expect(await readFile(join(home, ".claude/commands/spec.md"), "utf8")).toBe(await readFile(join(ROOT, "adapters/claude/commands/spec.md"), "utf8"));
    expect(await readFile(join(home, ".config/opencode/commands/spec.md"), "utf8")).toContain("$ARGUMENTS");
    expect(await readFile(join(home, ".gemini/commands/spec.toml"), "utf8")).toContain("{{args}}");
    for (const file of [".cursor/mcp.json", ".omp/agent/mcp.json"]) {
      expect(JSON.parse(await readFile(join(home, file), "utf8")).mcpServers["bruteforce-loop"]).toMatchObject({ type: "stdio", command: process.execPath, args: [CLI, "mcp"] });
    }
    expect(await readFile(join(home, ".omp/agent/extensions/bruteforce-loop.ts"), "utf8")).toContain(join(ROOT, "src/extension.ts"));
  }, 60_000);
});
