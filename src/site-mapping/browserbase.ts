import { field } from "../backends/process.ts";
import { jsonShape } from "../json-shape.ts";
import { Cdp } from "./cdp.ts";

const API = "https://api.browserbase.com";
const MAX_REQUESTS = 60;
const MAX_BODIES = 24;
const LOAD_MS = 30_000;
const QUIET_MS = 800;
const SETTLE_MS = 10_000;
const SIGN_IN_SECONDS = 1_800;

export type BrowserbaseAccess = { apiKey: string; projectId: string; /** Test double for the Browserbase API origin. */ api?: string };
/** One request the rendered page made itself. Bodies are reduced to field shapes here and never leave this module. */
export type RenderedRequest = { method: string; url: string; status: number; contentType: string; operation?: string; requestShape?: string; responseShape?: string };
export type RenderedPage = { url: string; html: string; requests: RenderedRequest[] };
/** One remote browser that opens pages one after another, so a crawl shares a single session. */
export type PageRenderer = { render(address: string): Promise<RenderedPage>; close(): Promise<void> };
type Tracked = { method: string; url: string; body: string; kind: string; status?: number; contentType?: string };
/** What one navigation collects. Events that arrive between navigations belong to no visit and are dropped. */
type Visit = { tracked: Map<string, Tracked>; inflight: Set<string>; requests: RenderedRequest[]; bodies: Promise<void>[]; lastActivity: number; loaded: PromiseWithResolvers<void> };
export type SignInSession = {
  contextId: string;
  liveViewUrl: string;
  close(): Promise<void>;
  discard(): Promise<void>;
  deleteContext(contextId: string): Promise<void>;
};

class BrowserbaseError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const text = (value: unknown): string => typeof value === "string" ? value : "";
function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export function browserbaseAccess(env: NodeJS.ProcessEnv = process.env): BrowserbaseAccess | undefined {
  const apiKey = env.BROWSERBASE_API_KEY?.trim();
  const projectId = env.BROWSERBASE_PROJECT_ID?.trim();
  return apiKey && projectId ? { apiKey, projectId } : undefined;
}

async function call(access: BrowserbaseAccess, method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>): Promise<unknown> {
  const response = await fetch(`${access.api ?? API}${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    headers: { "x-bb-api-key": access.apiKey, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => { throw new Error("Could not reach Browserbase."); });
  const raw = await response.text();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : undefined; }
  catch { data = undefined; }
  if (!response.ok) {
    const reason = text(field(data, "message")).slice(0, 200);
    throw new BrowserbaseError(response.status, `Browserbase answered ${response.status}${reason ? `: ${reason}` : ""}.`);
  }
  return data;
}

export async function createContext(access: BrowserbaseAccess): Promise<string> {
  const id = text(field(await call(access, "POST", "/v1/contexts", { projectId: access.projectId }), "id"));
  if (!id) throw new Error("Browserbase did not return a context.");
  return id;
}

export async function deleteContext(access: BrowserbaseAccess, contextId: string): Promise<void> {
  await call(access, "DELETE", `/v1/contexts/${encodeURIComponent(contextId)}`);
}

type SessionOptions = { contextId?: string; persist?: boolean; allowedDomain?: string; timeoutSeconds: number };

/** CAPTCHA solving stays off: a person completes CAPTCHA and 2FA in the live view, or the capture reports the wall. */
async function openSession(access: BrowserbaseAccess, options: SessionOptions): Promise<{ id: string; connectUrl: string }> {
  const session = await call(access, "POST", "/v1/sessions", {
    projectId: access.projectId,
    timeout: options.timeoutSeconds,
    browserSettings: {
      solveCaptchas: false,
      ...(options.contextId ? { context: { id: options.contextId, persist: options.persist === true } } : {}),
      ...(options.allowedDomain ? { allowedDomains: [options.allowedDomain] } : {}),
    },
  });
  const id = text(field(session, "id"));
  const connectUrl = text(field(session, "connectUrl"));
  if (!id || !/^wss?:\/\//i.test(connectUrl)) throw new Error("Browserbase did not return a session to connect to.");
  return { id, connectUrl };
}

async function releaseSession(access: BrowserbaseAccess, sessionId: string): Promise<void> {
  await call(access, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}`, { projectId: access.projectId, status: "REQUEST_RELEASE" });
}

/** The session's first page, attached so page commands and events can be addressed to it. */
async function attachPage(cdp: Cdp): Promise<string> {
  const targets = field(await cdp.send("Target.getTargets"), "targetInfos");
  const open = Array.isArray(targets) ? targets.find(target => field(target, "type") === "page") : undefined;
  const targetId = text(field(open, "targetId")) || text(field(await cdp.send("Target.createTarget", { url: "about:blank" }), "targetId"));
  const sessionId = text(field(await cdp.send("Target.attachToTarget", { targetId, flatten: true }), "sessionId"));
  if (!sessionId) throw new Error("The remote browser has no page to use.");
  return sessionId;
}

/** A JSON request body's field shape, plus its GraphQL operation name when it has one. */
function requestDetails(body: string): Pick<RenderedRequest, "operation" | "requestShape"> {
  const requestShape = jsonShape(body);
  if (!requestShape) return {};
  const operation = text(field(JSON.parse(body), "operationName"));
  return { requestShape, ...(/^\w{1,60}$/.test(operation) ? { operation } : {}) };
}

/**
 * Opens one Browserbase session that renders pages of `domain`, each with a single GET: the page's own scripts
 * run, then the rendered HTML and the requests those scripts made are returned. Nothing is clicked, typed or
 * submitted. With `contextId` pages open with a saved sign-in, read-only: the session cannot change what the
 * context holds. Pages render one at a time, in the order `render` was called.
 */
export async function openRenderer(access: BrowserbaseAccess, options: { domain: string; contextId?: string; pages?: number }): Promise<PageRenderer> {
  const session = await openSession(access, {
    timeoutSeconds: Math.min(21_600, 120 + 20 * (options.pages ?? 1)), allowedDomain: options.domain,
    ...(options.contextId ? { contextId: options.contextId, persist: false } : {}),
  });
  let cdp: Cdp | undefined;
  let page: string;
  try {
    cdp = await Cdp.connect(session.connectUrl);
    page = await attachPage(cdp);
    await cdp.send("Page.enable", {}, page);
    await cdp.send("Network.enable", {}, page);
  } catch (error) {
    cdp?.close();
    await releaseSession(access, session.id).catch(() => undefined);
    throw error;
  }
  const browser = cdp;
  let visit: Visit | undefined;
  browser.onEvent(event => {
    const current = visit;
    if (!current || event.sessionId !== page) return;
    if (event.method === "Page.loadEventFired") return current.loaded.resolve();
    const id = text(field(event.params, "requestId"));
    if (!id || !event.method.startsWith("Network.")) return;
    // Elapsed time comes from the monotonic clock, which a changed system time cannot stall.
    current.lastActivity = performance.now();
    if (event.method === "Network.requestWillBeSent") {
      const request = field(event.params, "request");
      current.tracked.set(id, { method: text(field(request, "method")), url: text(field(request, "url")), body: text(field(request, "postData")), kind: text(field(event.params, "type")) });
      current.inflight.add(id);
    } else if (event.method === "Network.responseReceived") {
      const entry = current.tracked.get(id);
      const response = field(event.params, "response");
      if (!entry) return;
      entry.status = Number(field(response, "status"));
      entry.contentType = text(field(response, "mimeType"));
      entry.kind = text(field(event.params, "type")) || entry.kind;
    } else if (event.method === "Network.loadingFailed") {
      current.inflight.delete(id);
    } else if (event.method === "Network.loadingFinished") {
      current.inflight.delete(id);
      const entry = current.tracked.get(id);
      if (!entry || entry.status === undefined || !/^(?:XHR|Fetch)$/.test(entry.kind) || !/^[A-Z]{3,7}$/.test(entry.method) || current.requests.length >= MAX_REQUESTS) return;
      const record: RenderedRequest = { method: entry.method, url: entry.url, status: entry.status, contentType: entry.contentType ?? "", ...requestDetails(entry.body) };
      current.requests.push(record);
      if (!/json/i.test(record.contentType) || current.bodies.length >= MAX_BODIES) return;
      current.bodies.push(browser.send("Network.getResponseBody", { requestId: id }, page).then(result => {
        const body = text(field(result, "body"));
        const shape = jsonShape(field(result, "base64Encoded") === true ? Buffer.from(body, "base64").toString("utf8") : body);
        if (shape) record.responseShape = shape;
      }, () => undefined));
    }
  });
  const open = async (address: string): Promise<RenderedPage> => {
    const current: Visit = { tracked: new Map(), inflight: new Set(), requests: [], bodies: [], lastActivity: performance.now(), loaded: Promise.withResolvers<void>() };
    visit = current;
    try {
      const failure = text(field(await browser.send("Page.navigate", { url: address }, page, LOAD_MS), "errorText"));
      if (failure) throw new Error(`The remote browser could not open the page (${failure.slice(0, 120)}).`);
      await Promise.race([current.loaded.promise, sleep(LOAD_MS)]);
      const deadline = performance.now() + SETTLE_MS;
      while (performance.now() < deadline && (current.inflight.size > 0 || performance.now() - current.lastActivity < QUIET_MS)) await sleep(200);
      const read = async (expression: string): Promise<string> =>
        text(field(field(await browser.send("Runtime.evaluate", { expression, returnByValue: true }, page), "result"), "value"));
      const html = await read("document.documentElement.outerHTML");
      const url = await read("location.href");
      await Promise.all(current.bodies);
      if (!html || !URL.canParse(url)) throw new Error("The remote browser returned no page.");
      return { url, html, requests: current.requests };
    } finally { visit = undefined; }
  };
  let last: Promise<unknown> = Promise.resolve();
  return {
    render(address) {
      const shown = last.then(() => open(address));
      last = shown.catch(() => undefined);
      return shown;
    },
    async close() {
      browser.close();
      await releaseSession(access, session.id).catch(() => undefined);
    },
  };
}

/**
 * Opens `address` in a session the user drives through Browserbase's live view, to sign in personally. The
 * connection stays open until `close()`, which ends the session so Browserbase saves its cookies into the context.
 */
export async function openSignIn(access: BrowserbaseAccess, address: string): Promise<SignInSession> {
  const contextId = await createContext(access);
  try {
    const session = await openSession(access, { contextId, persist: true, timeoutSeconds: SIGN_IN_SECONDS });
    let cdp: Cdp | undefined;
    try {
      cdp = await Cdp.connect(session.connectUrl);
      await cdp.send("Page.navigate", { url: address }, await attachPage(cdp), LOAD_MS);
      const liveViewUrl = text(field(await call(access, "GET", `/v1/sessions/${encodeURIComponent(session.id)}/debug`), "debuggerFullscreenUrl"));
      if (!/^https:\/\//i.test(liveViewUrl)) throw new Error("Browserbase did not return a live view for the session.");
      const connection = cdp;
      let released = false;
      const release = async (tolerateAlreadyEnded: boolean): Promise<void> => {
        if (released) return;
        try {
          await releaseSession(access, session.id);
          released = true;
        } catch (error) {
          if (tolerateAlreadyEnded && error instanceof BrowserbaseError && (error.status === 404 || error.status === 409 || error.status === 410)) {
            released = true;
            return;
          }
          throw error;
        }
      };
      return {
        contextId, liveViewUrl,
        close: async () => {
          connection.close();
          await release(true);
        },
        discard: async () => {
          try {
            try { connection.close(); } catch { /* already closed */ }
            await release(true).catch(() => undefined);
          } finally {
            await deleteContext(access, contextId).catch(() => undefined);
          }
        },
        deleteContext: (id: string) => deleteContext(access, id),
      };
    } catch (error) {
      cdp?.close();
      await releaseSession(access, session.id).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await deleteContext(access, contextId).catch(() => undefined);
    throw error;
  }
}
