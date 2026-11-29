import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DashboardMeta, RunDetail, RunSummary } from "../src/dashboard/api.ts";
import { serveDashboard, type Dashboard } from "../src/dashboard/server.ts";
import { writeFixtures } from "./helpers.ts";

let dashboard: Dashboard;
let out = "";
let cwd = "";

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-dashboard-"));
  out = join(cwd, "specs");
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src", "auth.ts"), "export const login = () => true;\n");
  await writeFile(join(cwd, "README.md"), "# Demo repo\n");
  // startDetached spawns process.argv[1]; under bun test that is the test runner, so point it at the CLI.
  process.argv[1] = join(import.meta.dir, "..", "src", "cli.ts");
  const fixtures = await writeFixtures({
    "context-scan.md": '## Summary\nFound the auth module and README.\n## Files\n{"files":[{"path":"src/auth.ts","reason":"Handles authentication"},{"path":"README.md","reason":"Project overview"},{"path":"missing.ts","reason":"Does not exist"}]}',
  });
  Object.assign(process.env, { BRUTEFORCE_SPEC_FAKE_MODEL: fixtures, BRUTEFORCE_SPEC_RETRY_DELAY_MS: "0", PI_CODING_AGENT_DIR: await mkdtemp(join(tmpdir(), "bruteforce-spec-agent-")) });
  dashboard = await serveDashboard({ out, cwd, port: 0, version: "test" });
});

afterAll(() => dashboard.close());

const api = (path: string, init?: RequestInit) => fetch(`${dashboard.url}${path}`, init);
const post = (path: string, body: unknown) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** A raw request, so the test can send a Host header fetch would not. */
function raw(path: string, headers: Record<string, string>): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  const req = request(`${dashboard.url}${path}`, { headers }, response => { response.resume(); resolve(response.statusCode ?? 0); });
  req.end();
  return promise;
}

describe("the dashboard server", () => {
  test("records itself and lists settings without --out", async () => {
    expect(JSON.parse(await readFile(join(out, ".dashboard.json"), "utf8"))).toMatchObject({ pid: process.pid, url: dashboard.url });
    const meta = await (await api("/api/meta")).json() as DashboardMeta;
    expect(meta.settings.map(field => field.name)).toContain("max-calls");
    expect(meta.settings.map(field => field.name)).not.toContain("out");
    expect(meta.backends.map(backend => backend.name)).toEqual(["omp", "claude", "codex", "openai"]);
  });

  test("starts a run that completes, and serves its files inside the folder only", async () => {
    // The start form's Un-mutate checkbox is on by default and sends --no-hedge.
    const started = await post("/api/runs", { idea: { kind: "text", text: "Convert one website into a localhost connection" }, settings: { "no-ask": true, "no-hedge": true }, timeLimitMinutes: 60 });
    expect(started.status, await started.clone().text()).toBe(200);
    const { run } = await started.json() as { run: string };
    // The run is a separate process; its folder is the only signal, so poll it.
    let summary: RunSummary | undefined;
    for (let i = 0; i < 300 && summary?.status !== "completed"; i++) {
      summary = (await (await api(`/api/runs/${run}`)).json() as RunDetail).summary;
      await Bun.sleep(50);
    }
    expect(summary).toMatchObject({ status: "completed", timeLimit: "60m" });
    const detail = await (await api(`/api/runs/${run}`)).json() as RunDetail;
    // The dashboard is the one place that surfaces the un-mutate stage and its call.
    expect(detail.calls.some(call => call.kind === "un-mutate")).toBe(true);
    expect(detail.state.report).toContain("Un-mutate:");
    expect((await (await api("/api/runs")).json() as RunSummary[]).map(item => item.id)).toEqual([run]);
    const spec = await api(`/api/runs/${run}/file?path=spec.md`);
    expect(spec.headers.get("content-type")).toStartWith("text/plain");
    expect(await spec.text()).toStartWith("## Where this differs");
    for (const path of ["../.dashboard.json", "/etc/passwd", "calls/../../.dashboard.json"]) {
      expect([400, 404]).toContain((await api(`/api/runs/${run}/file?path=${encodeURIComponent(path)}`)).status);
    }
    expect((await post(`/api/runs/${run}/answer`, { answers: "late" })).status).toBe(409);
  }, 30_000);

  test("rejects unknown settings, foreign hosts and non-JSON posts", async () => {
    expect((await post("/api/runs", { idea: { kind: "text", text: "x" }, settings: { out: "/tmp" } })).status).toBe(400);
    expect(await raw("/api/meta", { host: `evil.example:${new URL(dashboard.url).port}` })).toBe(403);
    expect((await api("/api/runs", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await api("/api/runs", { method: "POST", headers: { "content-type": "application/json", origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
  });

  test("streams a detail event over SSE", async () => {
    const [run] = await (await api("/api/runs")).json() as RunSummary[];
    const controller = new AbortController();
    const response = await api(`/api/runs/${run!.id}/events`, { signal: controller.signal });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("event: detail\ndata: ")) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    expect(text).toContain(`"id":"${run!.id}"`);
  });

  test("serves the app shell for unknown pages", async () => {
    const page = await api("/runs/anything");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toStartWith("text/html");
  });

  test("scans the repository for relevant context files via POST /api/scan-context and filters missing paths", async () => {
    const response = await post("/api/scan-context", {
      idea: { kind: "text", text: "Add session refresh to authentication" },
      prompt: "Find auth code",
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const result = await response.json() as { summary: string; files: { path: string; reason: string }[] };
    expect(result.summary).toContain("auth module");
    expect(result.files).toEqual([
      { path: "src/auth.ts", reason: "Handles authentication" },
      { path: "README.md", reason: "Project overview" },
    ]);
    expect((await post("/api/scan-context", { idea: { kind: "text", text: "   " } })).status).toBe(400);
  });
});
