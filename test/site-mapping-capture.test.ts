import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { loadSettings } from "../src/settings.ts";
import { openRenderer, openSignIn, type BrowserbaseAccess } from "../src/site-mapping/browserbase.ts";
import { forgetSignIn, loadSignIns, saveSignIn, signInFor } from "../src/site-mapping/sign-ins.ts";
import { prepareWebsiteReference, type PageBrowser } from "../src/website-reference.ts";

type Call = { method: string; path: string; body: unknown };
type Command = { id: number; method: string; params: Record<string, unknown> };

const KEY = "bb_test_key_0123456789";
const calls: Call[] = [];
const navigated: unknown[] = [];
let fake: Server<undefined>;
let access: BrowserbaseAccess;
let root = "";

/** A Browserbase stand-in: its session API over HTTP and one scripted page over the DevTools protocol. */
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "bruteforce-site-mapping-"));
  fake = Bun.serve<undefined>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/cdp") return server.upgrade(request) ? undefined : new Response("upgrade failed", { status: 400 });
      if (request.headers.get("x-bb-api-key") !== KEY) return Response.json({ message: "Invalid API key" }, { status: 401 });
      calls.push({ method: request.method, path: url.pathname, body: request.method === "POST" ? await request.json().catch(() => undefined) : undefined });
      if (request.method === "POST" && url.pathname === "/v1/contexts") return Response.json({ id: "ctx_new" }, { status: 201 });
      if (request.method === "POST" && url.pathname === "/v1/sessions") return Response.json({ id: "ses_1", connectUrl: `ws://${server.url.host}/cdp?apiKey=never-log-this` }, { status: 201 });
      if (url.pathname === "/v1/sessions/ses_1/debug") return Response.json({ debuggerFullscreenUrl: "https://live.browserbase.example/ses_1" });
      if (request.method === "POST" && url.pathname === "/v1/sessions/ses_1") return Response.json({});
      if (request.method === "DELETE" && url.pathname.startsWith("/v1/contexts/")) return new Response(null, { status: 204 });
      return Response.json({ message: "Not found" }, { status: 404 });
    },
    websocket: {
      message(socket, raw) {
        const command = JSON.parse(String(raw)) as Command;
        const reply = (result: unknown): void => { socket.send(JSON.stringify({ id: command.id, result })); };
        const event = (method: string, params: unknown): void => { socket.send(JSON.stringify({ method, params, sessionId: "S1" })); };
        if (command.method === "Target.getTargets") return reply({ targetInfos: [{ type: "page", targetId: "T1" }] });
        if (command.method === "Target.attachToTarget") return reply({ sessionId: "S1" });
        if (command.method === "Network.getResponseBody") return reply({ body: JSON.stringify({ data: { orders: [{ id: 1, total: "12.50" }] } }), base64Encoded: false });
        if (command.method === "Runtime.evaluate") {
          return reply({ result: { value: String(command.params.expression).includes("outerHTML") ? "<html><body><main><h1>Orders</h1></main></body></html>" : "https://gallery.example/orders" } });
        }
        reply({});
        if (command.method !== "Page.navigate") return;
        navigated.push(command.params.url);
        const query = JSON.stringify({ operationName: "Orders", query: "query Orders { orders { id } }", variables: { email: "jo@gallery.example" } });
        event("Network.requestWillBeSent", { requestId: "r1", type: "Fetch", request: { method: "POST", url: "https://gallery.example/graphql", postData: query } });
        event("Network.responseReceived", { requestId: "r1", type: "Fetch", response: { status: 200, mimeType: "application/json" } });
        event("Network.loadingFinished", { requestId: "r1" });
        event("Network.requestWillBeSent", { requestId: "r2", type: "Image", request: { method: "GET", url: "https://gallery.example/logo.png" } });
        event("Network.responseReceived", { requestId: "r2", type: "Image", response: { status: 200, mimeType: "image/png" } });
        event("Network.loadingFinished", { requestId: "r2" });
        event("Page.loadEventFired", {});
      },
    },
  });
  access = { apiKey: KEY, projectId: "project-1", api: fake.url.origin };
});

beforeEach(() => {
  calls.length = 0;
  navigated.length = 0;
});

afterAll(async () => {
  await fake.stop(true);
  await rm(root, { recursive: true, force: true });
});

test("a renderer opens pages read-only in one session with the saved sign-in and keeps only the shapes of what their scripts sent and received", async () => {
  const renderer = await openRenderer(access, { domain: "gallery.example", contextId: "ctx_saved" });
  const [page, second] = await Promise.all([renderer.render("https://gallery.example/orders"), renderer.render("https://gallery.example/settings")]);
  await renderer.close();
  expect(navigated).toEqual(["https://gallery.example/orders", "https://gallery.example/settings"]);
  expect(second.html).toContain("Orders");
  expect(calls.filter(call => call.path === "/v1/sessions")).toHaveLength(1);
  expect(page).toEqual({
    url: "https://gallery.example/orders",
    html: "<html><body><main><h1>Orders</h1></main></body></html>",
    requests: [{
      method: "POST", url: "https://gallery.example/graphql", status: 200, contentType: "application/json", operation: "Orders",
      requestShape: "{ operationName: string, query: string, variables: { email: email } }",
      responseShape: "{ data: { orders: [{ id: number, total: string }] } }",
    }],
  });
  // One session for the whole capture, sized for its page count, read-only on the saved sign-in.
  expect(calls[0]).toEqual({ method: "POST", path: "/v1/sessions", body: {
    projectId: "project-1", timeout: 140,
    browserSettings: { solveCaptchas: false, context: { id: "ctx_saved", persist: false }, allowedDomains: ["gallery.example"] },
  } });
  // The session is released even though the page stays open on the provider's side.
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/v1/sessions/ses_1", body: { projectId: "project-1", status: "REQUEST_RELEASE" } });
});

test("a sign-in browser stays open for the user and saves into a new context only when it is closed", async () => {
  const session = await openSignIn(access, "https://gallery.example/login");
  expect(session.contextId).toBe("ctx_new");
  expect(session.liveViewUrl).toBe("https://live.browserbase.example/ses_1");
  expect(navigated).toEqual(["https://gallery.example/login"]);
  expect(calls.find(call => call.path === "/v1/sessions")?.body).toMatchObject({ browserSettings: { solveCaptchas: false, context: { id: "ctx_new", persist: true } } });
  expect(calls.some(call => call.path === "/v1/sessions/ses_1" && call.method === "POST")).toBe(false);
  await session.close();
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/v1/sessions/ses_1", body: { projectId: "project-1", status: "REQUEST_RELEASE" } });
});

test("a rejected key fails with the provider's reason and never echoes the key", async () => {
  const wrong = { ...access, apiKey: "bb_wrong_key_0123456789" };
  const failure = openRenderer(wrong, { domain: "gallery.example" });
  await expect(failure).rejects.toThrow("Browserbase answered 401: Invalid API key.");
  await expect(failure).rejects.not.toThrow("bb_wrong_key");
});

test("saved sign-ins are private files keyed by site, replaced and forgotten one site at a time", async () => {
  const env = { BRUTEFORCE_SPEC_SITE_MAPPING_DIR: join(root, "store") };
  expect(await loadSignIns(env)).toEqual([]);
  const first = { origin: "https://gallery.example", contextId: "ctx_1", savedAt: "2026-01-02T00:00:00.000Z" };
  expect(await saveSignIn(first, env)).toBeUndefined();
  await saveSignIn({ origin: "https://shop.example", contextId: "ctx_shop", savedAt: first.savedAt }, env);
  expect(await saveSignIn({ ...first, contextId: "ctx_2" }, env)).toEqual(first);
  expect((await signInFor("https://gallery.example", env))?.contextId).toBe("ctx_2");
  if (process.platform !== "win32") expect((await stat(join(root, "store", "sign-ins.json"))).mode & 0o777).toBe(0o600);
  expect((await forgetSignIn("https://gallery.example", env))?.contextId).toBe("ctx_2");
  expect((await loadSignIns(env)).map(item => item.origin)).toEqual(["https://shop.example"]);
});

test("a signed-in run needs both the keys and a sign-in saved for that site; keys alone only allow rendering", async () => {
  const dir = join(root, "run-store");
  const keys = { BROWSERBASE_API_KEY: KEY, BROWSERBASE_PROJECT_ID: "project-1", BRUTEFORCE_SPEC_SITE_MAPPING_DIR: dir };
  const browsers: (PageBrowser | undefined)[] = [];
  const capture = async (_address: string, browser?: PageBrowser) => {
    browsers.push(browser);
    return { reference: "# Website reference\n", files: [], summary: "" };
  };
  const signedIn = { mimicUrl: "https://gallery.example/orders", mimicSignedIn: true };
  await expect(prepareWebsiteReference(signedIn, root, capture, { BRUTEFORCE_SPEC_SITE_MAPPING_DIR: dir })).rejects.toThrow("Signed-in capture needs");
  await expect(prepareWebsiteReference(signedIn, root, capture, keys)).rejects.toThrow("a saved sign-in for https://gallery.example");
  expect(browsers).toEqual([]);
  await saveSignIn({ origin: "https://gallery.example", contextId: "ctx_saved", savedAt: "2026-01-02T00:00:00.000Z" }, keys);
  await prepareWebsiteReference(signedIn, root, capture, keys);
  await prepareWebsiteReference({ mimicUrl: signedIn.mimicUrl }, root, capture, keys);
  await prepareWebsiteReference({ mimicUrl: signedIn.mimicUrl }, root, capture, {});
  expect(browsers.map(browser => browser?.always)).toEqual([true, false, undefined]);
});

test("--mimic-signed-in belongs to one start: it needs a URL and is never inherited from a config file", async () => {
  const project = join(root, "project");
  const home = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(home, { recursive: true });
  await expect(loadSettings({ "mimic-signed-in": true }, project, home)).rejects.toThrow("--mimic-signed-in needs --mimic-url");
  await writeFile(join(project, "bruteforce-loop.json"), JSON.stringify({ mimicUrl: "https://gallery.example/", mimicSignedIn: true }));
  const inherited = await loadSettings({}, project, home);
  expect(inherited.mimicUrl).toBe("https://gallery.example/");
  expect(inherited.mimicSignedIn).toBeUndefined();
  expect((await loadSettings({ "mimic-signed-in": true }, project, home)).mimicSignedIn).toBe(true);
});
