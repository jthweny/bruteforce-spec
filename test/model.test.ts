import { afterEach, describe, expect, test } from "bun:test";
import { waitForFile } from "./wait-file.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileModel } from "../src/backends/file.ts";
import { backendDefaultModel } from "../src/backends/index.ts";
import { listBackendModels } from "../src/backends/models.ts";
import { OmpModel } from "../src/backends/omp.ts";
import { OpenAIModel } from "../src/backends/openai.ts";
import { ClaudeModel } from "../src/backends/claude.ts";
import { CodexModel } from "../src/backends/codex.ts";
import { isPublicAddress, networkUrl } from "../src/web-tools.ts";
import { editAllowedFile, readAllowedFile } from "../src/edit-tools.ts";
import type { ModelRequest } from "../src/contracts.ts";
const dirs: string[] = [];
const env: Record<string, string | undefined> = {};
function patchEnv(key: string, value: string) { if (!(key in env)) env[key] = process.env[key]; process.env[key] = value; }
afterEach(async () => {
  for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; delete env[key]; }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function temp() { const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-test-")); dirs.push(dir); return dir; }
function request(patch: Partial<ModelRequest> = {}): ModelRequest { return { id: "seed-1", kind: "seed", attempt: 2, system: "Planner system-only", prompt: "prompt-input", tools: "none", thinking: "max", timeoutMs: 4000, ...patch }; }
async function fake(dir: string) { const exe = join(dir, "fake-omp"); await writeFile(exe, `#!/bin/sh\nexec ${process.execPath} run ${new URL("fake-omp.ts", import.meta.url).pathname} "$@"\n`, { mode: 0o755 }); return exe; }
interface Snapshot { stdin: string; cwd: string; files: string[]; config: Record<string, unknown>; overlay: Record<string, unknown>; home: { modelsDb: string | null; brokerToken: string | null }; env: Record<string, string | undefined> }
async function snapshot(root: string, req: ModelRequest, source?: string): Promise<Snapshot> {
  const path = join(root, "state");
  patchEnv("FAKE_OMP_SNAPSHOT", path);
  const pending = new OmpModel(await fake(root), source).callModel(req);
  await waitForFile(path);
  const state = JSON.parse(await readFile(path, "utf8")) as Snapshot;
  await writeFile(join(root, "asserted"), "");
  try { await pending; } finally { delete process.env.FAKE_OMP_SNAPSHOT; }
  return state;
}
describe("OmpModel", () => {
  test("isolated command input and config", async () => {
    const output = await new OmpModel(await fake(await temp())).callModel(request({ model: "slow" }), async command => {
      const config = Bun.YAML.parse(await readFile(command[command.indexOf("--config") + 1]!, "utf8")) as Record<string, unknown>;
      expect(config.advisor).toEqual({ enabled: false });
      expect(config.modelRoles).toBeUndefined();
    });
    expect(output.exitCode).toBe(0);
    expect(output.stderr).toContain("Planner system-only");
    expect(output.command).toContain("--no-tools");
    expect(output.command).toContain("slow");
    expect(JSON.parse(output.text).stdin).toBe(request().prompt);
    expect(output.command.join()).not.toContain(request().prompt);
    expect(output.command.join()).not.toContain(request().system);
  });
  test("hostile agent directory is not returned", async () => {
    const root = await temp(); const source = join(root, "source");
    await mkdir(join(source, "tools"), { recursive: true });
    await writeFile(join(source, "tools", "hidden.ts"), "throw Error");
    await writeFile(join(source, "models.db"), "sqlite-catalog");
    await writeFile(join(root, "auth-broker.token"), "broker-secret");
    await writeFile(join(source, "config.yml"), "modelRoles:\n  default: custom/model\nextensions: [hidden.ts]\nmcpServers: {hidden: {}}\n");
    const state = await snapshot(root, request(), source);
    expect(state.config.modelRoles).toEqual({ default: "custom/model" });
    expect(state.config.extensions).toBeUndefined();
    expect(state.overlay.model).toEqual({
      loopGuard: { enabled: false, checkAssistantContent: false, toolCallReminder: false },
      toolCallLoopGuard: { enabled: false },
    });
    expect(state.overlay.retry).toEqual({ enabled: true, modelFallback: false });
    expect(state.overlay.collab).toEqual({ autoStart: "off" });
    expect(state.home.modelsDb).toBe("sqlite-catalog");
    expect(state.home.brokerToken).toBe("broker-secret");
    expect(state.files).toEqual([]);
  });
  test("network-only tool lists", async () => {
    const output = await new OmpModel(await fake(await temp())).callModel(request({ tools: "web" }));
    expect(output.stderr).toContain("Planner system-only");
    expect(output.exitCode).toBe(0);
    const argv = output.command;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("web_search,web_fetch");
    expect(argv).not.toContain("read");
  });
  test("timeouts and missing executable", async () => {
    patchEnv("FAKE_OMP_SLEEP", "10000");
    const result = await new OmpModel(await fake(await temp())).callModel(request({ timeoutMs: 50 }));
    expect(result.exitCode).toBe(124); expect(result.timedOut).toBe(true);
    expect((await new OmpModel("/missing/fakeomp").callModel(request())).exitCode).toBe(127);
  });
  test("in-stream error forces non-zero exitCode and timeout discards stale earlier turns", async () => {
    const dir = await temp();
    const errExe = join(dir, "omp-in-stream-err");
    await writeFile(
      errExe,
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests", content: [] } })}'\nexit 0\n`,
      { mode: 0o755 },
    );
    const errOut = await new OmpModel(errExe, dir).callModel(request());
    expect(errOut.exitCode).toBe(1);
    expect(errOut.text).toBe("");
    expect(errOut.stderr).toContain("429 Too Many Requests");

    const staleExe = join(dir, "omp-stale-timeout");
    await writeFile(
      staleExe,
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "stale earlier turn" }] } })}'\nsleep 10\n`,
      { mode: 0o755 },
    );
    const timedOut = await new OmpModel(staleExe, dir).callModel(request({ timeoutMs: 80 }));
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).toBe(124);
    expect(timedOut.text).toBe("");
  });
});
describe("the default model a run saves at its start", () => {
  test("omp: modelRoles.default without a thinking suffix; a bedrock-style :0 is part of the id", async () => {
    const agent = await temp();
    await writeFile(join(agent, "config.yml"), "modelRoles:\n  default: anthropic/claude-opus-5-5:high\n");
    expect(await new OmpModel("omp", agent).defaultModel()).toBe("anthropic/claude-opus-5-5");
    await writeFile(join(agent, "config.yml"), "modelRoles:\n  default: amazon-bedrock/anthropic.claude-3-opus-v1:0\n");
    expect(await new OmpModel("omp", agent).defaultModel()).toBe("amazon-bedrock/anthropic.claude-3-opus-v1:0");
    expect(await new OmpModel("omp", await temp()).defaultModel()).toBeUndefined();
  });
  test("Claude Code: ANTHROPIC_MODEL, else settings.json", async () => {
    const dir = await temp();
    await writeFile(join(dir, "settings.json"), JSON.stringify({ model: "opus" }));
    expect(await new ClaudeModel("claude", { CLAUDE_CONFIG_DIR: dir }).defaultModel()).toBe("opus");
    expect(await new ClaudeModel("claude", { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_MODEL: "sonnet" }).defaultModel()).toBe("sonnet");
    expect(await new ClaudeModel("claude", { CLAUDE_CONFIG_DIR: await temp() }).defaultModel()).toBeUndefined();
  });
  test("Codex: the top-level model, not one inside a table", async () => {
    const dir = await temp();
    await writeFile(join(dir, "config.toml"), 'model_reasoning_effort = "xhigh"\nmodel = "gpt-5.6-sol"\n\n[profiles.fast]\nmodel = "gpt-mini"\n');
    expect(await new CodexModel("codex", { CODEX_HOME: dir }).defaultModel()).toBe("gpt-5.6-sol");
    await writeFile(join(dir, "config.toml"), '[profiles.fast]\nmodel = "gpt-mini"\n');
    expect(await new CodexModel("codex", { CODEX_HOME: dir }).defaultModel()).toBeUndefined();
  });
  test("OpenAI: BRUTEFORCE_SPEC_OPENAI_MODEL via OpenAIModel.defaultModel(), backendDefaultModel, and listBackendModels", async () => {
    expect(await new OpenAIModel({ baseUrl: "https://example.invalid/v1", model: "  gpt-5.4-custom  " }).defaultModel()).toBe("gpt-5.4-custom");
    expect(await new OpenAIModel({ baseUrl: "https://example.invalid/v1", model: "   " }).defaultModel()).toBeUndefined();
    expect(await new OpenAIModel({ baseUrl: "https://example.invalid/v1" }).defaultModel()).toBeUndefined();

    const openaiEnv: NodeJS.ProcessEnv = {
      BRUTEFORCE_SPEC_OPENAI_BASE_URL: "https://example.invalid/v1",
      BRUTEFORCE_SPEC_OPENAI_MODEL: "gpt-5.4-custom",
    };
    expect(await backendDefaultModel("openai", openaiEnv)).toBe("gpt-5.4-custom");
    const catalog = await listBackendModels("openai", openaiEnv);
    expect(catalog.defaultModel).toBe("gpt-5.4-custom");
    expect(catalog.models.some(m => m.id === "gpt-5.4-custom" && m.detail === "BRUTEFORCE_SPEC_OPENAI_MODEL")).toBe(true);
  });
});
describe("FileModel", () => {
  test("selects attempt id kind and probes", async () => {
    const dir = await temp();
    await writeFile(join(dir, "seed.md"), "kind");
    await writeFile(join(dir, "seed-1.2.md"), "attempt");
    await writeFile(join(dir, "seed-1.md"), "id");
    expect((await new FileModel(dir).callModel(request())).text).toBe("attempt");
    await rm(join(dir, "seed-1.2.md"));
    expect((await new FileModel(dir).callModel(request())).text).toBe("id");
    await rm(join(dir, "seed-1.md"));
    expect((await new FileModel(dir).callModel(request())).text).toBe("kind");
    expect((await new FileModel(dir).callModel(request({ kind: "probe" }))).text).toBe("ready");
  });
  test("default probe success and timeout output", async () => {
    const dir = await temp();
    await writeFile(join(dir, "seed.md"), "late");
    await writeFile(join(dir, "seed.json"), JSON.stringify({ delayMs: 20, exitCode: 3, stderr: "warning" }));
    const result = await new FileModel(dir).callModel(request({ timeoutMs: 10 }));
    expect(result.timedOut).toBe(true); expect(result.exitCode).toBe(124); expect(result.text).toBe("");
    await expect(new FileModel(dir).callModel(request({ id: "missing", kind: "intent" }))).rejects.toThrow("No model fixture");
  });
  test("streams the thinking fixture, then the answer in pieces spread over the delay", async () => {
    const dir = await temp();
    const answer = "The answer, in about eight pieces.";
    await writeFile(join(dir, "seed.md"), answer);
    await writeFile(join(dir, "seed.thinking.md"), "Thinking first.");
    await writeFile(join(dir, "seed.json"), JSON.stringify({ delayMs: 80 }));
    const chunks: { kind: string; text: string; at: number }[] = [];
    const started = Date.now();
    const result = await new FileModel(dir).callModel(request(), undefined, chunk => chunks.push({ ...chunk, at: Date.now() - started }));
    expect(result.text).toBe(answer);
    expect(chunks.filter(chunk => chunk.kind === "thinking").map(chunk => chunk.text).join("")).toBe("Thinking first.");
    expect(chunks.filter(chunk => chunk.kind === "text").map(chunk => chunk.text).join("")).toBe(answer);
    expect(chunks.findIndex(chunk => chunk.kind === "text")).toBeGreaterThan(chunks.findLastIndex(chunk => chunk.kind === "thinking"));
    expect(chunks.filter(chunk => chunk.kind === "text").length).toBeGreaterThanOrEqual(7);
    expect(chunks.at(-1)!.at).toBeGreaterThan(40);
    // A timed-out call streams only what came before the timeout.
    const late: string[] = [];
    const timedOut = await new FileModel(dir).callModel(request({ timeoutMs: 30 }), undefined, chunk => late.push(chunk.text));
    expect(timedOut.timedOut).toBe(true);
    expect(late.join("")).not.toContain(answer);
  });
});
test("fetch permits public HTTP and blocks local and file URLs", () => {
  expect(networkUrl("https://example.com").hostname).toBe("example.com");
  expect(isPublicAddress("127.0.0.1")).toBe(false); expect(isPublicAddress("8.8.8.8")).toBe(true);
  for (const url of ["file:///etc/passwd", "http://localhost", "http://127.0.0.1", "http://10.0.0.1"] ) expect(() => networkUrl(url)).toThrow();
});
describe("sandboxed edit tools", () => {
  test("reads and applies unique targeted edits only inside the allowlist", async () => {
    const dir = await temp();
    await mkdir(join(dir, "context"), { recursive: true });
    await writeFile(join(dir, "idea.md"), "Build a safe tool.\nKeep it fast.\n");
    await writeFile(join(dir, "context/1-notes.md"), "Port 8080.\n");
    await writeFile(join(dir, "secret.md"), "do not touch\n");
    const allowed = ["idea.md", "context/1-notes.md"];

    expect(await readAllowedFile(dir, allowed, "idea.md")).toBe("Build a safe tool.\nKeep it fast.\n");
    expect(await editAllowedFile(dir, allowed, { path: "idea.md", old_text: " safe", new_text: "" })).toBe("Edited idea.md.");
    expect(await readFile(join(dir, "idea.md"), "utf8")).toBe("Build a tool.\nKeep it fast.\n");

    // Ambiguous, missing, empty-file, and out-of-allowlist edits are rejected.
    await writeFile(join(dir, "idea.md"), "repeat\nrepeat\n");
    await expect(editAllowedFile(dir, allowed, { path: "idea.md", old_text: "repeat", new_text: "once" })).rejects.toThrow(/more than once/);
    await expect(editAllowedFile(dir, allowed, { path: "idea.md", old_text: "missing", new_text: "x" })).rejects.toThrow(/not found/);
    await expect(editAllowedFile(dir, allowed, { path: "idea.md", old_text: "repeat\nrepeat\n", new_text: "   " })).rejects.toThrow(/Refusing to empty/);
    await expect(readAllowedFile(dir, allowed, "secret.md")).rejects.toThrow(/not editable/);
    await expect(readAllowedFile(dir, allowed, "../secret.md")).rejects.toThrow(/not editable/);
    await expect(editAllowedFile(dir, allowed, { path: "/etc/passwd", old_text: "a", new_text: "b" })).rejects.toThrow(/not editable/);
  });
});
