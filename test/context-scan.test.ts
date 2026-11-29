import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCommand } from "../src/backends/claude.ts";
import { codexCommand } from "../src/backends/codex.ts";
import { ompCommand } from "../src/backends/omp.ts";
import { OpenAIModel, openaiRequest } from "../src/backends/openai.ts";
import { scanRepositoryContext, verifyScannedFiles } from "../src/context-scan.ts";
import type { ModelRequest } from "../src/contracts.ts";
import { createRun, drive } from "../src/run.ts";
import { listRepoFiles, readRepoFile, resolveRepoPath, searchRepoFiles } from "../src/scan-tools.ts";
import { loadSettings } from "../src/settings.ts";
import { wizardArgs, wizardOptions } from "../src/wizard.ts";
import { block, ScriptedModel, silentUi, testSettings } from "./helpers.ts";

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-repo-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(dir, ".git"), { recursive: true });
  await writeFile(join(dir, "src", "auth.ts"), "export function verifyToken(token: string) {\n  return token.startsWith('tok_');\n}\n");
  await writeFile(join(dir, "src", "routes.ts"), "export const ROUTES = ['/login', '/refresh'];\n");
  await writeFile(join(dir, "src", "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  await writeFile(join(dir, "README.md"), "# Auth Service\nHandles tokens and sessions.\n");
  await writeFile(join(dir, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
  await writeFile(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  return dir;
}

describe("read-only repository scanner tools", () => {
  test("lists, searches, and reads repo files while blocking traversal, symlinks outside repo, .git, and binaries", async () => {
    const repo = await makeTempRepo();
    const outside = await mkdtemp(join(tmpdir(), "bruteforce-spec-outside-"));
    await writeFile(join(outside, "secret.txt"), "top-secret\n");
    await symlink(join(outside, "secret.txt"), join(repo, "escape.txt"));

    const listed = await listRepoFiles(repo);
    expect(listed.files).toEqual(["README.md", "src/auth.ts", "src/logo.bin", "src/routes.ts"]);
    expect(listed.files.some(file => file.includes("node_modules") || file.includes(".git") || file.includes("escape"))).toBe(false);

    const search = await searchRepoFiles(repo, "verifyToken");
    expect(search).toContain("src/auth.ts:1: export function verifyToken");
    expect(search).not.toContain("logo.bin");

    const read = await readRepoFile(repo, "src/auth.ts", 1, 2);
    expect(read).toContain("[src/auth.ts lines 1-2 of 4]");
    expect(read).toContain("1: export function verifyToken");

    await expect(resolveRepoPath(repo, "../secret.txt")).rejects.toThrow();
    await expect(resolveRepoPath(repo, "/etc/passwd")).rejects.toThrow();
    await expect(resolveRepoPath(repo, ".git/HEAD")).rejects.toThrow();
    await expect(resolveRepoPath(repo, "escape.txt")).rejects.toThrow(/escapes/);
    await expect(readRepoFile(repo, "src/logo.bin")).rejects.toThrow(/binary/);
  });

  test("verifyScannedFiles drops nonexistent, binary, out-of-repo, and duplicate paths", async () => {
    const repo = await makeTempRepo();
    const verified = await verifyScannedFiles(repo, [
      { path: "./src/auth.ts", reason: "Token check" },
      { path: "src/auth.ts", reason: "Duplicate" },
      { path: "src/logo.bin", reason: "Binary file" },
      { path: "../outside.txt", reason: "Traversal" },
      { path: "does-not-exist.ts", reason: "Hallucinated" },
      { path: "README.md", reason: "Overview" },
    ]);
    expect(verified).toEqual([
      { path: "src/auth.ts", reason: "Token check" },
      { path: "README.md", reason: "Overview" },
    ]);
  });
});

describe("context scanning across backends", () => {
  const sampleRequest = (workDir: string): ModelRequest => ({
    id: "context-scan",
    kind: "context-scan",
    attempt: 1,
    model: "test-model",
    system: "Scan the repository.",
    prompt: "Find auth files.",
    tools: "scan",
    workDir,
    thinking: "high",
    timeoutMs: 30_000,
  });

  test("omp, claude, codex, and openai configure read-only scan tools", () => {
    const req = sampleRequest("/tmp/repo");
    const omp = ompCommand("omp", req, "/tmp/root");
    expect(omp).toContain("--tools");
    expect(omp[omp.indexOf("--tools") + 1]).toBe("list_files,search_files,read_file");
    expect(omp).not.toContain("--no-tools");

    const claude = claudeCommand("claude", req);
    expect(claude[claude.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    expect(claude[claude.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep");

    const codex = codexCommand("codex", req, "/tmp/root", "/tmp/repo");
    expect(codex[codex.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(codex).not.toContain("features.shell_tool=false");
    expect(codex).toContain("features.multi_agent=false");

    const openai = openaiRequest({ baseUrl: "http://127.0.0.1:9999/v1", model: "test-model" }, req);
    const toolNames = (openai.body.tools as { function: { name: string } }[]).map(tool => tool.function.name);
    expect(toolNames).toEqual(["list_files", "search_files", "read_file"]);
  });

  test("OpenAIModel executes read-only scan tool calls against the repo and returns verified files", async () => {
    const repo = await makeTempRepo();
    let turn = 0;
    const seenTools: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = await request.json() as { messages: { role: string; content: string }[] };
        turn++;
        if (turn === 1) {
          return Response.json({
            choices: [{
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "c1", type: "function", function: { name: "search_files", arguments: JSON.stringify({ query: "verifyToken" }) } },
                  { id: "c2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/auth.ts" }) } },
                ],
              },
            }],
          });
        }
        for (const msg of body.messages) {
          if (msg.role === "tool") seenTools.push(msg.content);
        }
        return Response.json({
          choices: [{
            message: {
              role: "assistant",
              content: '## Summary\nFound the token verification module.\n## Files\n{"files":[{"path":"src/auth.ts","reason":"Verifies auth tokens"}]}',
            },
          }],
        });
      },
    });
    try {
      const backend = new OpenAIModel({ baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test-model" });
      const result = await scanRepositoryContext({
        idea: "Add JWT support to token verification",
        prompt: "Look for token verification code",
        repoDir: repo,
        backend,
      });
      expect(turn).toBe(2);
      expect(seenTools.some(text => text.includes("src/auth.ts:1:"))).toBe(true);
      expect(seenTools.some(text => text.includes("export function verifyToken"))).toBe(true);
      expect(result.files).toEqual([{ path: "src/auth.ts", reason: "Verifies auth tokens" }]);
    } finally {
      await server.stop(true);
    }
  });
});

describe("pipeline auto-scan, settings, and wizard options", () => {
  test("--scan-prompt implies autoScan and wizardOptions/wizardArgs serialize both flags", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-settings-"));
    const home = await mkdtemp(join(tmpdir(), "bruteforce-spec-home-"));
    const settings = await loadSettings({ "scan-prompt": "database models" }, cwd, home);
    expect(settings.autoScan).toBe(true);
    expect(settings.scanPrompt).toBe("database models");

    const answers = {
      idea: { kind: "text" as const, text: "Build an API" },
      context: ["README.md"],
      autoScan: true,
      scanPrompt: "auth routes",
      ask: true,
      settings: {},
    };
    expect(wizardOptions(answers)).toMatchObject({ context: ["README.md"], "auto-scan": true, "scan-prompt": "auth routes" });
    expect(wizardArgs(answers)).toEqual(["--context", "README.md", "--auto-scan", "--scan-prompt", "auth routes", "Build an API"]);
  });

  test("Pipeline runs context-scan before intent, copies verified files into context/, and skips re-scanning on resume", async () => {
    const repo = await makeTempRepo();
    const settings = await testSettings({ autoScan: true, scanPrompt: "token verification and routes", noAsk: false });
    const { folder } = await createRun(["Add token refresh endpoint"], settings, new Date(), repo);

    let scanPromptSeen = "";
    let intentContextSeen = "";
    const model = new ScriptedModel({
      "context-scan": request => {
        scanPromptSeen = request.prompt;
        expect(request.tools).toBe("scan");
        expect(request.workDir).toBe(repo);
        return '## Summary\nFound auth and routing files.\n## Files\n{"files":[{"path":"src/auth.ts","reason":"Token verification"},{"path":"src/routes.ts","reason":"API routes"},{"path":"missing.ts","reason":"Missing"}]}';
      },
      intent: request => {
        intentContextSeen = block(request.prompt, "context") ?? "";
        return "## What you asked for\nAdd token refresh.\n## What I think you are really after\nRefresh tokens safely.\n## Must keep\nExisting routes.\n## Assumptions\nNone\n## Done means\nRefresh works.\n## Questions\nNone";
      },
    });

    // First drive pauses at awaiting-answers after context-scan + intent.
    const first = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
    expect(first.status).toBe("awaiting-answers");
    expect(scanPromptSeen).toContain("<focus>\ntoken verification and routes\n</focus>");
    expect(intentContextSeen).toContain("verifyToken");
    expect(intentContextSeen).toContain("/refresh");
    expect(first.state.context.map(item => item.name)).toEqual(["src/auth.ts", "src/routes.ts"]);
    expect(await readFile(folder.file("decisions.md"), "utf8")).toContain("### Context scan");

    // Resuming must NOT re-run context-scan.
    const scanCallsBefore = model.requests.filter(req => req.kind === "context-scan").length;
    expect(scanCallsBefore).toBe(1);
    const second = await drive(folder, {
      backend: model,
      ui: silentUi,
      retryDelayMs: 0,
      prepare: async state => { state.written.answers = true; },
    });
    expect(second.status).toBe("completed");
    expect(model.requests.filter(req => req.kind === "context-scan").length).toBe(1);
  }, 30_000);
});
