import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendModelsResponse, DashboardMeta, RunDetail, RunSummary } from "../src/dashboard/api.ts";
import { isKillablePid } from "../src/dashboard/launch.ts";
import { readDashboardRecord, serveDashboard, type Dashboard } from "../src/dashboard/server.ts";
import { savedCredentialsFile } from "../src/env.ts";
import { DEFAULT_MIMIC_IDEA } from "../src/mimic-url.ts";
import { mimicGuidePathProblem } from "../src/mimic-guide-input.ts";
import { openSignIn } from "../src/site-mapping/browserbase.ts";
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
  // The credentials and sign-ins a user saved on this machine must never reach a test dashboard.
  Object.assign(process.env, { BRUTEFORCE_SPEC_FAKE_MODEL: fixtures, BRUTEFORCE_SPEC_RETRY_DELAY_MS: "0", PI_CODING_AGENT_DIR: await mkdtemp(join(tmpdir(), "bruteforce-spec-agent-")), BRUTEFORCE_SPEC_SITE_MAPPING_DIR: join(cwd, "site-mapping") });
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
    const metaResponse = await api("/api/meta");
    const metaText = await metaResponse.text();
    const meta = JSON.parse(metaText) as DashboardMeta;
    expect(typeof meta.siteMapping.browserbase.ready).toBe("boolean");
    expect(typeof meta.siteMapping.brokerVault.keyConfigured).toBe("boolean");
    for (const name of ["BROWSERBASE_API_KEY", "BRUTEFORCE_SPEC_BROKER_KEY"] as const) {
      const value = process.env[name];
      if (value) expect(metaText).not.toContain(value);
    }
    expect(meta.settings.map(field => field.name)).toContain("max-calls");
    expect(meta.settings.map(field => field.name)).not.toContain("out");
    expect(meta.backends.map(backend => backend.name)).toEqual(["omp", "claude", "codex", "openai"]);
    const ompCatalog = await (await api("/api/models?backend=omp")).json() as BackendModelsResponse;
    expect(ompCatalog.backend).toBe("omp");
    expect(ompCatalog.models.length).toBeGreaterThan(0);
    expect(ompCatalog.runnerNote).toContain("omp");
    expect((await api("/api/models?backend=unknown")).status).toBe(400);
  });

  test("stores site-mapping credentials without returning their values", async () => {
    const names = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "BRUTEFORCE_SPEC_BROKER_KEY"] as const;
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    const apiKey = randomBytes(24).toString("base64url");
    const projectId = `project-${randomBytes(8).toString("hex")}`;
    const brokerKey = randomBytes(32).toString("base64");
    try {
      const saved = await post("/api/site-mapping/credentials", {
        browserbaseApiKey: { action: "set", value: apiKey },
        browserbaseProjectId: { action: "set", value: projectId },
        brokerVaultKey: { action: "set", value: brokerKey },
      });
      const savedText = await saved.text();
      expect(saved.status).toBe(200);
      expect(savedText).not.toContain(apiKey);
      expect(savedText).not.toContain(projectId);
      expect(savedText).not.toContain(brokerKey);
      expect(JSON.parse(savedText)).toMatchObject({
        ok: true,
        status: { browserbase: { ready: true }, brokerVault: { keyConfigured: true } },
      });
      const file = await readFile(savedCredentialsFile(), "utf8");
      expect(file).toContain(`BROWSERBASE_API_KEY=${apiKey}`);
      expect(file).toContain(`BROWSERBASE_PROJECT_ID=${projectId}`);
      expect(file).toContain(`BRUTEFORCE_SPEC_BROKER_KEY=${brokerKey}`);
      const metaText = await (await api("/api/meta")).text();
      expect(metaText).not.toContain(apiKey);
      expect(metaText).not.toContain(projectId);
      expect(metaText).not.toContain(brokerKey);
      expect(JSON.parse(metaText).siteMapping).toMatchObject({ browserbase: { ready: true }, brokerVault: { keyConfigured: true } });

      const invalid = randomBytes(12).toString("hex");
      const rejected = await post("/api/site-mapping/credentials", { browserbaseApiKey: { action: "set", value: `bad value ${invalid}` } });
      expect(rejected.status).toBe(400);
      expect(await rejected.text()).not.toContain(invalid);

      const generated = await post("/api/site-mapping/credentials", { brokerVaultKey: { action: "generate" } });
      const generatedText = await generated.text();
      expect(generated.status).toBe(200);
      const generatedFile = await readFile(savedCredentialsFile(), "utf8");
      const generatedKey = /^BRUTEFORCE_SPEC_BROKER_KEY=(.+)$/m.exec(generatedFile)?.[1];
      expect(generatedKey).toMatch(/^(?:[A-Za-z0-9+/]{4}){10}[A-Za-z0-9+/]{3}=$/);
      expect(generatedText).not.toContain(generatedKey ?? "missing-generated-key");

      const removed = await post("/api/site-mapping/credentials", {
        browserbaseApiKey: { action: "clear" },
        browserbaseProjectId: { action: "clear" },
        brokerVaultKey: { action: "clear" },
      });
      expect(JSON.parse(await removed.text()).status).toMatchObject({ browserbase: { ready: false }, brokerVault: { keyConfigured: false } });
    } finally {
      await rm(savedCredentialsFile(), { force: true });
      for (const name of names) {
        const value = previous[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("lists saved sign-ins without their context ids and refuses to open a browser it cannot open", async () => {
    const names = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "BRUTEFORCE_SPEC_SITE_MAPPING_DIR"] as const;
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    const store = await mkdtemp(join(tmpdir(), "bruteforce-spec-sign-ins-"));
    try {
      delete process.env.BROWSERBASE_API_KEY;
      delete process.env.BROWSERBASE_PROJECT_ID;
      process.env.BRUTEFORCE_SPEC_SITE_MAPPING_DIR = store;
      await writeFile(join(store, "sign-ins.json"), JSON.stringify([{ origin: "https://gallery.example", contextId: "ctx-kept-on-server", savedAt: "2026-01-02T00:00:00.000Z" }]));
      const listed = await (await api("/api/site-mapping/sign-in")).text();
      expect(JSON.parse(listed)).toEqual({ ready: false, signIns: [{ origin: "https://gallery.example", savedAt: "2026-01-02T00:00:00.000Z" }] });
      expect(listed).not.toContain("ctx-kept-on-server");

      const noKeys = await post("/api/site-mapping/sign-in", { action: "start", url: "https://gallery.example/login" });
      expect(noKeys.status).toBe(400);
      expect(await noKeys.text()).toContain("Add the Browserbase API key and project ID first");
      expect((await post("/api/site-mapping/sign-in", { action: "start", url: "http://127.0.0.1/login" })).status).toBe(400);
      expect((await post("/api/site-mapping/sign-in", { action: "save" })).status).toBe(409);
      expect((await post("/api/site-mapping/sign-in", { action: "open" })).status).toBe(400);

      const forgotten = await post("/api/site-mapping/sign-in", { action: "forget", origin: "https://gallery.example" });
      expect(await forgotten.json()).toEqual({ ready: false, signIns: [] });
    } finally {
      await rm(store, { recursive: true, force: true });
      for (const name of names) {
        const value = previous[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("starts a run that completes, and serves its files inside the folder only", async () => {
    const existing = (await (await api("/api/runs")).json() as RunSummary[]).map(item => item.id);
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
    expect((await (await api("/api/runs")).json() as RunSummary[]).map(item => item.id).sort()).toEqual([...existing, run].sort());
    const spec = await api(`/api/runs/${run}/file?path=spec.md`);
    expect(spec.headers.get("content-type")).toStartWith("text/plain");
    expect(await spec.text()).toStartWith("## Where this differs");
    for (const path of ["../.dashboard.json", "/etc/passwd", "calls/../../.dashboard.json"]) {
      expect([400, 404]).toContain((await api(`/api/runs/${run}/file?path=${encodeURIComponent(path)}`)).status);
    }
    expect((await post(`/api/runs/${run}/answer`, { answers: "late" })).status).toBe(409);
  }, 30_000);

  test("starts with a local guide and no idea or public URL", async () => {
    await writeFile(join(cwd, "screens.md"), "The saved-items screen shows a count and an empty state.");
    const response = await post("/api/runs", { settings: { "mimic-guide": "  screens.md  ", "no-search": false } });
    expect(response.status, await response.clone().text()).toBe(200);
    const { run } = await response.json() as { run: string };
    const { state } = await (await api(`/api/runs/${run}`)).json() as RunDetail;
    expect(state.settings).toMatchObject({ mimicGuide: "screens.md", noSearch: true });
    expect(state.settings.mimicUrl).toBeUndefined();
    expect(await readFile(join(out, run, "idea.md"), "utf8")).toBe(DEFAULT_MIMIC_IDEA);
  });

  test("rejects raw invalid guide paths before launch without echoing them", async () => {
    for (const value of ["", "guide.md\n", "../DO_NOT_ECHO.txt", "https://example.test/DO_NOT_ECHO.md"]) {
      const response = await post("/api/runs", { settings: { "mimic-guide": value } });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: mimicGuidePathProblem(value) });
    }
  });

  test("rejects unknown settings, foreign hosts and non-JSON posts", async () => {
    expect((await post("/api/runs", { idea: { kind: "text", text: "x" }, settings: { out: "/tmp" } })).status).toBe(400);
    expect(await (await post("/api/runs", { idea: { kind: "text", text: "x" }, settings: { "blind-seeds": 0 } })).json()).toEqual({ error: "blind-seeds must be a positive whole number." });
    expect(await (await post("/api/runs", { idea: { kind: "text", text: "x" }, settings: { "loopback-top": 0, "build-agents": 2 }, timeLimitMinutes: 0 })).json()).toEqual({ error: "time-limit must be a positive whole number." });
    const invalidWebsite = await post("/api/runs", { idea: { kind: "text", text: "Recreate the page" }, settings: { "mimic-url": "http://127.0.0.1/" } });
    expect(invalidWebsite.status).toBe(400);
    expect((await invalidWebsite.json()).error).toContain("public website");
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

  test("readDashboardRecord rejects untrusted URLs, invalid ports/PIDs, and isKillablePid refuses EPERM", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-record-"));
    try {
      const recordFile = join(dir, ".dashboard.json");
      for (const bad of [
        { pid: process.pid, port: 4777, url: "http://169.254.169.254:4777" },
        { pid: process.pid, port: 4777, url: "http://127.0.0.1:4778" },
        { pid: process.pid, port: 4777, url: "http://127.0.0.1:4777/extra" },
        { pid: process.pid, port: 4777, url: "http://127.0.0.1:4777 & calc" },
        { pid: process.pid, port: 4777, url: "https://127.0.0.1:4777" },
        { pid: process.pid, port: 0, url: "http://127.0.0.1:0" },
        { pid: process.pid, port: 65536, url: "http://127.0.0.1:65536" },
        { pid: process.pid, port: 4777.5, url: "http://127.0.0.1:4777.5" },
        { pid: 0, port: 4777, url: "http://127.0.0.1:4777" },
        { pid: -1, port: 4777, url: "http://127.0.0.1:4777" },
        { pid: 1.5, port: 4777, url: "http://127.0.0.1:4777" },
      ]) {
        await writeFile(recordFile, JSON.stringify(bad));
        expect(await readDashboardRecord(dir)).toBeUndefined();
      }

      const valid = { pid: process.pid, port: 4777, url: "http://127.0.0.1:4777" };
      await writeFile(recordFile, JSON.stringify(valid));
      expect(await readDashboardRecord(dir)).toEqual(valid);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const eperm = Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    const esrch = Object.assign(new Error("No such process"), { code: "ESRCH" });
    expect(isKillablePid(1, () => { throw eperm; })).toBe(false);
    expect(isKillablePid(999999, () => { throw esrch; })).toBe(false);
    expect(isKillablePid(0, () => {})).toBe(false);
    expect(isKillablePid(-1, () => {})).toBe(false);
    expect(isKillablePid(1.5, () => {})).toBe(false);
    expect(isKillablePid(process.pid, () => {})).toBe(true);
  });

  test("sign-in cleans up contexts even after clearing credentials, on releaseSession errors, and during close", async () => {
    const names = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "BRUTEFORCE_SPEC_SITE_MAPPING_DIR"] as const;
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-signin-lifecycle-"));
    const key = "bb_test_lifecycle_key_1234";
    let contextCounter = 0;
    let sessionCounter = 0;
    let releaseStatus = 200;
    let holdSessionOpen: PromiseWithResolvers<void> | undefined;
    const enteredSessionOpen = () => {
      const gate = Promise.withResolvers<void>();
      onSessionOpen = gate;
      return gate.promise;
    };
    let onSessionOpen: PromiseWithResolvers<void> | undefined;
    const deletedContexts: string[] = [];

    const fake = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/cdp") return server.upgrade(req) ? undefined : new Response("upgrade failed", { status: 400 });
        if (req.headers.get("x-bb-api-key") !== key) return Response.json({ message: "Unauthorized" }, { status: 401 });
        if (req.method === "POST" && url.pathname === "/v1/contexts") {
          return Response.json({ id: `ctx_${++contextCounter}` }, { status: 201 });
        }
        if (req.method === "POST" && url.pathname === "/v1/sessions") {
          onSessionOpen?.resolve();
          if (holdSessionOpen) await holdSessionOpen.promise;
          return Response.json({ id: `ses_${++sessionCounter}`, connectUrl: `ws://${server.url.host}/cdp` }, { status: 201 });
        }
        if (req.method === "GET" && url.pathname.endsWith("/debug")) {
          return Response.json({ debuggerFullscreenUrl: "https://live.browserbase.example/session" });
        }
        if (req.method === "POST" && url.pathname.startsWith("/v1/sessions/")) {
          return Response.json(releaseStatus >= 400 ? { message: "release status" } : {}, { status: releaseStatus });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/v1/contexts/")) {
          deletedContexts.push(url.pathname.slice("/v1/contexts/".length));
          return new Response(null, { status: 204 });
        }
        return Response.json({ message: "Not found" }, { status: 404 });
      },
      websocket: {
        message(socket, raw) {
          const cmd = JSON.parse(String(raw)) as { id: number; method: string };
          if (cmd.method === "Target.getTargets") socket.send(JSON.stringify({ id: cmd.id, result: { targetInfos: [{ type: "page", targetId: "T1" }] } }));
          else if (cmd.method === "Target.attachToTarget") socket.send(JSON.stringify({ id: cmd.id, result: { sessionId: "S1" } }));
          else socket.send(JSON.stringify({ id: cmd.id, result: {} }));
        },
      },
    });

    let localDashboard: Dashboard | undefined;
    try {
      process.env.BROWSERBASE_API_KEY = key;
      process.env.BROWSERBASE_PROJECT_ID = "proj-1";
      process.env.BRUTEFORCE_SPEC_SITE_MAPPING_DIR = join(dir, "site-mapping");

      localDashboard = await serveDashboard({
        out: join(dir, "specs"),
        cwd: dir,
        port: 0,
        version: "test",
        openSignIn: (access, address) => openSignIn({ ...access, api: fake.url.origin }, address),
      });
      const postLocal = (body: unknown) => fetch(`${localDashboard!.url}/api/site-mapping/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      // 1. Clearing credentials while sign-in is open AND failing releaseSession on cancel still deletes context.
      const started1 = await postLocal({ action: "start", url: "https://gallery.example/login" });
      expect(started1.status).toBe(200);
      delete process.env.BROWSERBASE_API_KEY;
      delete process.env.BROWSERBASE_PROJECT_ID;
      releaseStatus = 500;
      const cancelled1 = await postLocal({ action: "cancel" });
      expect(cancelled1.status).toBe(200);
      expect(deletedContexts).toEqual(["ctx_1"]);

      // 2. Failing releaseSession with 500 on save keeps pendingSignIn retryable; 409 (already ended) succeeds on retry.
      process.env.BROWSERBASE_API_KEY = key;
      process.env.BROWSERBASE_PROJECT_ID = "proj-1";
      const started2 = await postLocal({ action: "start", url: "https://gallery.example/login" });
      expect(started2.status).toBe(200);
      releaseStatus = 500;
      const failedSave = await postLocal({ action: "save" });
      expect(failedSave.status).toBe(502);
      // Retry save once Browserbase reports the session already ended (409).
      releaseStatus = 409;
      const saved2 = await postLocal({ action: "save" });
      expect(saved2.status).toBe(200);
      const savedState = await saved2.json() as { signIns: { origin: string }[]; pending?: unknown };
      expect(savedState.pending).toBeUndefined();
      expect(savedState.signIns.map(item => item.origin)).toEqual(["https://gallery.example"]);

      // 3. dashboard.close() while start is in flight rejects new starts, awaits signInTail, and deletes context.
      releaseStatus = 200;
      holdSessionOpen = Promise.withResolvers<void>();
      const entered = enteredSessionOpen();
      const inFlightStart = postLocal({ action: "start", url: "https://shop.example/login" });
      await entered;
      const closingPromise = localDashboard.close();
      const lateStart = await postLocal({ action: "start", url: "https://late.example/login" }).catch(() => undefined);
      if (lateStart) expect(lateStart.status).toBe(503);
      holdSessionOpen.resolve();
      const startRes = await inFlightStart.catch(() => undefined);
      if (startRes) expect(startRes.status).toBe(503);
      await closingPromise;
      localDashboard = undefined;
      expect(deletedContexts).toContain("ctx_3");
    } finally {
      if (localDashboard) await localDashboard.close();
      await fake.stop(true);
      await rm(dir, { recursive: true, force: true });
      for (const name of names) {
        const value = previous[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
