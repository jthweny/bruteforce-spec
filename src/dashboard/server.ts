import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { backendDefaultModel, backendExecutable, createBackend, detectBackend } from "../backends/index.ts";
import { which } from "../backends/process.ts";
import type { CallRecord } from "../caller.ts";
import { scanRepositoryContext } from "../context-scan.ts";
import { startDetached, type DetachedRun } from "../detach.ts";
import { SETTING_FLAGS } from "../flags.ts";
import { PACKAGE_ROOT } from "../paths.ts";
import { runSummary, listRuns } from "../runs.ts";
import { BACKENDS } from "../settings.ts";
import { RunFolder } from "../store.ts";
import {
  liveFiles, type ActionResponse, type AnswerRequest, type BackendInfo, type DashboardMeta, type LiveChunk, type PathSuggestions,
  type ResumeRequest, type RunDetail, type RunFile, type ScanContextRequest, type ScanContextResponse, type StartRunRequest, type StartRunResponse,
} from "./api.ts";

export interface DashboardOptions { out: string; cwd: string; port: number; version: string }
export interface Dashboard { url: string; close(): Promise<void> }

/** The file a live dashboard records itself in, so `bruteforce-spec dashboard --detach` and the MCP tool reuse it. */
export const DASHBOARD_FILE = ".dashboard.json";
export type DashboardRecord = { pid: number; url: string; port: number };

const BODY_LIMIT = 1024 * 1024;
const POLL_MS = 400;
const HEARTBEAT_MS = 15_000;
/** The dashboard always passes its own --out, so the form never sets it. */
const FORM_FLAGS = SETTING_FLAGS.filter(flag => flag.name !== "out");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".map": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8",
};

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** Serves the dashboard on 127.0.0.1 only. `port` 0 picks a free port; a busy port falls back to a free one. */
export async function serveDashboard(options: DashboardOptions): Promise<Dashboard> {
  const out = resolve(options.out);
  const cwd = resolve(options.cwd);
  const meta = await dashboardMeta(options.version, cwd, out);
  const assets = staticAssets();
  const streams = new Set<() => void>();
  let port = 0;

  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      const status = error instanceof HttpError ? error.status : 500;
      if (response.headersSent) { response.end(); return; }
      json(response, status, { error: (error as Error).message });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // DNS rebinding: a page on another name that resolves here must not reach the API.
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, "Wrong Host header.");
    const url = new URL(request.url ?? "/", `http://${host}`);
    const method = request.method ?? "GET";
    if (method === "POST") {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) throw new HttpError(403, "Cross-origin requests are not allowed.");
      if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) throw new HttpError(415, "POST bodies must be application/json.");
    }
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      return serveAsset(response, await assets, path);
    }
    if (path === "/api/meta" && method === "GET") return json(response, 200, meta);
    if (path === "/api/paths" && method === "GET") return json(response, 200, await suggestPaths(cwd, url.searchParams.get("prefix") ?? ""));
    if (path === "/api/scan-context" && method === "POST") return json(response, 200, await scanContext(await body<ScanContextRequest>(request)));
    if (path === "/api/runs" && method === "GET") return json(response, 200, await listRuns(out));
    if (path === "/api/runs" && method === "POST") return json(response, 200, await startRun(await body<StartRunRequest>(request)));
    const match = /^\/api\/runs\/([^/]+)(?:\/(file|events|answer|resume|stop))?$/.exec(path);
    if (!match) throw new HttpError(404, "Not found.");
    const folder = await runFolder(decodeURIComponent(match[1]!));
    const action = match[2];
    if (!action && method === "GET") return json(response, 200, await runDetail(folder));
    if (action === "file" && method === "GET") return sendFile(response, folder, url.searchParams.get("path") ?? "");
    if (action === "events" && method === "GET") return events(request, response, folder);
    if (action === "answer" && method === "POST") return json(response, 200, await answer(folder, await body<AnswerRequest>(request)));
    if (action === "resume" && method === "POST") return json(response, 200, await resume(folder, await body<ResumeRequest>(request)));
    if (action === "stop" && method === "POST") return json(response, 200, await stopRun(folder));
    throw new HttpError(405, "Method not allowed.");
  }

  async function runFolder(id: string): Promise<RunFolder> {
    if (!id || id.startsWith(".") || id.includes("/") || id.includes("\\")) throw new HttpError(404, "No such run.");
    const folder = new RunFolder(join(out, id));
    if (!await folder.exists("state.json")) throw new HttpError(404, "No such run.");
    return folder;
  }

  async function startRun(request: StartRunRequest): Promise<StartRunResponse> {
    // The idea goes after "--", so an idea that starts with a dash stays text.
    const args = [...settingArgs(request.settings ?? {}), ...minutes("time-limit", request.timeLimitMinutes), "--out", out, "--", await ideaArg(cwd, request.idea)];
    return { run: basename(started(await startDetached("new", args, cwd))) };
  }

  async function scanContext(request: ScanContextRequest): Promise<ScanContextResponse> {
    const idea = await ideaArg(cwd, request.idea);
    const ideaText = request.idea?.kind === "path" ? await readFile(idea, "utf8") : idea;
    const prompt = typeof request.prompt === "string" ? request.prompt.trim() || undefined : undefined;
    const backendName = request.backend ?? detectBackend() ?? (process.env.BRUTEFORCE_SPEC_FAKE_MODEL ? "omp" : undefined);
    if (!backendName || !(BACKENDS as readonly string[]).includes(backendName)) {
      throw new HttpError(400, "No available model backend to run the context scanner.");
    }
    const model = typeof request.model === "string" && request.model.trim()
      ? request.model.trim()
      : await backendDefaultModel(backendName).catch(() => undefined);
    const existing = Array.isArray(request.existing) ? request.existing.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : undefined;
    return scanRepositoryContext({
      idea: ideaText,
      ...(prompt ? { prompt } : {}),
      repoDir: cwd,
      backend: createBackend(backendName),
      ...(model ? { model } : {}),
      ...(existing?.length ? { existing } : {}),
    });
  }

  async function answer(folder: RunFolder, request: AnswerRequest): Promise<ActionResponse> {
    if (typeof request.answers !== "string") throw new HttpError(400, "answers must be a string.");
    const summary = await runSummary(folder);
    if (summary.status !== "awaiting-answers") throw new HttpError(409, `The run is ${summary.status}, not waiting for answers.`);
    started(await startDetached("run", [folder.dir, "--answers", request.answers], cwd, folder.dir));
    return { ok: true, message: "Answers saved; the run continues in the background." };
  }

  async function resume(folder: RunFolder, request: ResumeRequest): Promise<ActionResponse> {
    const summary = await runSummary(folder);
    if (request.followUp !== undefined && typeof request.followUp !== "string") throw new HttpError(400, "followUp must be text.");
    const followUp = request.followUp?.trim() ? request.followUp : undefined;
    const keepGoing = followUp !== undefined || request.moreRounds !== undefined;
    const resumable = summary.status === "stopped" || summary.status === "failed" || (summary.status === "completed" && keepGoing);
    if (!resumable) {
      throw new HttpError(409, summary.status === "completed"
        ? "The run is complete. Add a follow-up or more rounds to keep it going."
        : `The run is ${summary.status}; only a stopped, failed or completed run can be continued.`);
    }
    const args = [
      ...count("max-calls", request.maxCalls), ...count("max-rounds", request.maxRounds), ...minutes("time-limit", request.timeLimitMinutes),
      ...minutes("call-timeout", request.callTimeoutMinutes), ...count("parallel", request.parallel),
      ...count("more-rounds", request.moreRounds), ...(followUp === undefined ? [] : ["--follow-up", followUp]),
    ];
    started(await startDetached("run", [folder.dir, ...args], cwd, folder.dir));
    return { ok: true, message: keepGoing ? "Follow-up saved; the run keeps going in the background." : "The run continues in the background." };
  }

  async function stopRun(folder: RunFolder): Promise<ActionResponse> {
    await folder.requestStop();
    const running = await folder.lockHolder();
    return { ok: true, message: running ? "Stop requested. The run finishes its current calls, saves and exits." : "Stop flag written. The run is not running now." };
  }

  function events(request: IncomingMessage, response: ServerResponse, folder: RunFolder): void {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.write(": connected\n\n");
    const send = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let signature = "";
    let calls: CallRecord[] = [];
    const tails = new Map<string, Tail>();
    let busy = false;
    let closed = false;
    const poll = async () => {
      if (busy || closed) return;
      busy = true;
      try {
        const files = await listFiles(folder.dir);
        const next = filesSignature(files);
        if (next !== signature) {
          const detail = await runDetail(folder, files);
          signature = next;
          calls = detail.calls;
          if (!closed) send("detail", detail);
        }
        const running = new Set(calls.flatMap(record => record.status === "running"
          ? record.attempts.filter(attempt => !attempt.finishedAt).flatMap(attempt => Object.values(liveFiles(attempt.promptFile)))
          : []));
        // Paths that just stopped running get one last read, so the final answer's reset still goes out.
        for (const path of new Set([...running, ...tails.keys()])) {
          const result = await tailFile(folder.dir, path, tails.get(path));
          if (result?.chunk && !closed) send("chunk", result.chunk);
          if (!running.has(path)) tails.delete(path);
          else if (result) tails.set(path, result.tail);
        }
      } catch { /* the run is mid-write; the next poll sees it whole */ }
      finally { busy = false; }
    };
    const timer = setInterval(poll, POLL_MS);
    const heartbeat = setInterval(() => response.write(": ping\n\n"), HEARTBEAT_MS);
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(heartbeat);
      streams.delete(stop);
      response.end();
    };
    streams.add(stop);
    request.on("close", stop);
    void poll();
  }

  try { port = await listen(server, options.port); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port === 0) throw error;
    port = await listen(server, 0);
  }
  const url = `http://127.0.0.1:${port}`;
  const recordFile = join(out, DASHBOARD_FILE);
  await mkdir(out, { recursive: true });
  await writeFile(recordFile, `${JSON.stringify({ pid: process.pid, url, port } satisfies DashboardRecord)}\n`);

  return {
    url,
    async close() {
      for (const stop of [...streams]) stop();
      const { promise, resolve: done } = Promise.withResolvers<void>();
      server.close(() => done());
      server.closeAllConnections();
      await promise;
      try {
        const record = JSON.parse(await readFile(recordFile, "utf8")) as DashboardRecord;
        if (record.pid === process.pid && record.port === port) await rm(recordFile, { force: true });
      } catch { /* already gone or replaced */ }
    },
  };
}

function listen(server: Server, port: number): Promise<number> {
  const { promise, resolve: done, reject } = Promise.withResolvers<number>();
  const onError = (error: Error) => { server.off("listening", onListening); reject(error); };
  const onListening = () => { server.off("error", onError); done((server.address() as AddressInfo).port); };
  server.once("error", onError);
  server.once("listening", onListening);
  server.listen(port, "127.0.0.1");
  return promise;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const text = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(text);
}

async function body<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "The request body is too large.");
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new HttpError(400, "The request body is not valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "The request body must be a JSON object.");
  return value as T;
}

function started(run: DetachedRun): string {
  if (!run.ok) throw new HttpError(500, `${run.error} (log: ${run.log})`);
  return run.run;
}

/** CLI arguments for the start form's settings, checked against SETTING_FLAGS so nothing else reaches the command line. */
function settingArgs(settings: StartRunRequest["settings"]): string[] {
  if (typeof settings !== "object" || Array.isArray(settings)) throw new HttpError(400, "settings must be an object.");
  const args: string[] = [];
  for (const [name, value] of Object.entries(settings)) {
    const flag = FORM_FLAGS.find(item => item.name === name);
    if (!flag) throw new HttpError(400, `Unknown setting: ${name}.`);
    const bad = (expected: string) => new HttpError(400, `${name} must be ${expected}.`);
    if (!flag.value) {
      if (typeof value !== "boolean") throw bad("true or false");
      if (value) args.push(`--${name}`);
      continue;
    }
    let text: string;
    switch (flag.value) {
      case "number":
        if (!(typeof value === "number" && Number.isInteger(value) && value > 0) && !(typeof value === "string" && /^[1-9]\d*$/.test(value))) throw bad("a positive whole number");
        text = String(value);
        break;
      case "models": case "paths": case "choices": {
        const items = typeof value === "string" ? value.split(",") : Array.isArray(value) && value.every(item => typeof item === "string") ? value : undefined;
        if (!items) throw bad("a list of strings");
        const trimmed = items.map(item => item.trim()).filter(Boolean);
        if (flag.choices && trimmed.some(item => !flag.choices!.includes(item))) throw bad(`some of ${flag.choices.join(", ")}`);
        if (!trimmed.length) continue;
        text = trimmed.join(",");
        break;
      }
      default:
        if (typeof value !== "string") throw bad("a string");
        text = value.trim();
        if (!text) continue;
        if (flag.choices && !flag.choices.includes(text)) throw bad(`one of ${flag.choices.join(", ")}`);
    }
    args.push(`--${name}`, text);
  }
  return args;
}

function count(flag: string, value: number | undefined): string[] {
  if (value === undefined) return [];
  if (!Number.isInteger(value) || value <= 0) throw new HttpError(400, `${flag} must be a positive whole number.`);
  return [`--${flag}`, String(value)];
}

function minutes(flag: string, value: number | undefined): string[] {
  const [, n] = count(flag, value);
  return n ? [`--${flag}`, `${n}m`] : [];
}

async function ideaArg(cwd: string, idea: StartRunRequest["idea"]): Promise<string> {
  if (idea?.kind === "text") {
    if (typeof idea.text !== "string" || !idea.text.trim()) throw new HttpError(400, "The idea is empty.");
    return idea.text;
  }
  if (idea?.kind === "path") {
    if (typeof idea.path !== "string" || !idea.path.trim()) throw new HttpError(400, "The idea path is empty.");
    const path = resolve(cwd, idea.path);
    try { if ((await stat(path)).isFile()) return path; } catch { /* reported below */ }
    throw new HttpError(400, `Not a file: ${idea.path}`);
  }
  throw new HttpError(400, "idea must be { kind: \"text\", text } or { kind: \"path\", path }.");
}

async function dashboardMeta(version: string, cwd: string, out: string): Promise<DashboardMeta> {
  const env = process.env;
  const backends = await Promise.all(BACKENDS.map(async (name): Promise<BackendInfo> => {
    const available = name === "openai"
      ? Boolean(env.BRUTEFORCE_SPEC_OPENAI_BASE_URL || env.OPENAI_BASE_URL || env.BRUTEFORCE_SPEC_OPENAI_API_KEY || env.OPENAI_API_KEY)
      : (() => { const executable = backendExecutable(name, env); return executable.includes("/") || Boolean(which(executable, env)); })();
    const defaultModel = available ? await backendDefaultModel(name, env).catch(() => undefined) : undefined;
    return { name, available, ...(defaultModel ? { defaultModel } : {}) };
  }));
  const detected = detectBackend(env);
  return { version, cwd, out, settings: FORM_FLAGS.map(flag => ({ ...flag })), backends, ...(detected ? { detectedBackend: detected } : {}) };
}

/** Every file in the run folder except the lock and temporary files, sorted by path. */
async function listFiles(dir: string, prefix = ""): Promise<RunFile[]> {
  const files: RunFile[] = [];
  let entries;
  try { entries = await readdir(join(dir, prefix), { withFileTypes: true }); }
  catch { return files; }
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { files.push(...await listFiles(dir, path)); continue; }
    if (!entry.isFile() || path === "run.lock" || entry.name.endsWith(".tmp")) continue;
    try { const info = await stat(join(dir, path)); files.push({ path, size: info.size, mtimeMs: info.mtimeMs }); }
    catch { /* removed between readdir and stat */ }
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Changes when state.json, a call record or the set of files changes; live files growing do not count. */
function filesSignature(files: RunFile[]): string {
  return files.map(file => file.path === "state.json" || /^calls\/[^/]+\.json$/.test(file.path) ? `${file.path}:${file.size}:${file.mtimeMs}` : file.path).join("\n");
}

async function runDetail(folder: RunFolder, listed?: RunFile[]): Promise<RunDetail> {
  const files = listed ?? await listFiles(folder.dir);
  const [summary, state, intent] = await Promise.all([runSummary(folder), folder.loadState(), folder.readOptional("intent.md")]);
  const calls = (await Promise.all(files.filter(file => /^calls\/[^/]+\.json$/.test(file.path)).map(async file => {
    try { return JSON.parse(await folder.read(file.path)) as CallRecord; }
    catch { return undefined; }
  }))).filter(record => record !== undefined);
  const startedAt = (record: CallRecord) => record.attempts[0]?.startedAt ?? "";
  calls.sort((a, b) => startedAt(a).localeCompare(startedAt(b)) || a.id.localeCompare(b.id));
  return { summary, state, calls, files, ...(intent === undefined ? {} : { intent }) };
}

async function sendFile(response: ServerResponse, folder: RunFolder, path: string): Promise<void> {
  if (!path || isAbsolute(path)) throw new HttpError(400, "path must be relative to the run folder.");
  const target = resolve(folder.dir, path);
  if (!inside(folder.dir, target)) throw new HttpError(400, "path must stay inside the run folder.");
  let real: string;
  try { real = await realpath(target); }
  catch { throw new HttpError(404, `No such file: ${path}`); }
  // A symlink inside the run folder may still point outside it.
  if (!inside(await realpath(folder.dir), real)) throw new HttpError(400, "path must stay inside the run folder.");
  if (!(await stat(real)).isFile()) throw new HttpError(404, `Not a file: ${path}`);
  response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(await readFile(real));
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

type Tail = { offset: number; ino: number };

/** Reads what a live file gained since `tail`; a smaller or replaced file is sent whole with reset. */
async function tailFile(dir: string, path: string, tail: Tail | undefined): Promise<{ chunk?: LiveChunk; tail: Tail } | undefined> {
  let handle;
  try { handle = await open(join(dir, path), "r"); }
  catch { return undefined; }
  try {
    const info = await handle.stat();
    const reset = tail !== undefined && (info.ino !== tail.ino || info.size < tail.offset);
    const from = tail && !reset ? tail.offset : 0;
    if (info.size <= from && !reset) return { tail: { offset: from, ino: info.ino } };
    const buffer = Buffer.alloc(info.size - from);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
    // Stop before a character the writer has only half written; the next read starts there.
    const end = completeUtf8(buffer.subarray(0, bytesRead));
    if (end === 0 && !reset) return { tail: { offset: from, ino: info.ino } };
    return { chunk: { path, offset: from, text: buffer.toString("utf8", 0, end), reset }, tail: { offset: from + end, ino: info.ino } };
  } finally { await handle.close(); }
}

function completeUtf8(bytes: Uint8Array): number {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 4); i--) {
    const byte = bytes[i]!;
    if ((byte & 0xc0) === 0x80) continue;
    const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return i + size > bytes.length ? i : bytes.length;
  }
  return bytes.length;
}

/** Files and folders under cwd matching a typed prefix: its folder part, then the start of a name. */
async function suggestPaths(cwd: string, prefix: string): Promise<PathSuggestions> {
  const slash = prefix.lastIndexOf("/");
  const dirPart = slash === -1 ? "" : prefix.slice(0, slash + 1);
  const name = prefix.slice(slash + 1);
  const dir = resolve(cwd, dirPart || ".");
  if (isAbsolute(dirPart) || (dir !== cwd && !inside(cwd, dir))) return { entries: [] };
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return { entries: [] }; }
  const found = entries
    .filter(entry => entry.name.startsWith(name))
    // Dotfiles and node_modules only when the typed name asks for them.
    .filter(entry => !(entry.name.startsWith(".") || entry.name === "node_modules") || name.startsWith(".") || (entry.name === "node_modules" && name.length >= 4))
    .map(entry => ({ path: `${dirPart}${entry.name}${entry.isDirectory() ? "/" : ""}`, dir: entry.isDirectory() }))
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, 50);
  return { entries: found };
}

type Asset = { contentType: string; body: Uint8Array };
type Assets = (path: string) => Promise<Asset | undefined>;

const MISSING_BUILD = `<!doctype html><meta charset="utf-8"><title>bruteforce-spec</title><p>The dashboard app is not built. Run <code>bun run build</code> in the bruteforce-spec checkout, then reload.</p>`;

/**
 * From source under Bun the app is built in memory; the Node bundle serves dist/dashboard.
 * build.ts is imported by a computed path so the Node bundle never pulls in the Tailwind plugin.
 */
async function staticAssets(): Promise<Assets> {
  const buildModule = new URL(`./${["build", "ts"].join(".")}`, import.meta.url);
  if (process.versions.bun && import.meta.url.endsWith(".ts") && existsSync(buildModule)) {
    try {
      const { buildDashboardAssets } = await import(buildModule.href) as { buildDashboardAssets(): Promise<{ path: string; contentType: string; body: Uint8Array }[]> };
      const built = new Map((await buildDashboardAssets()).map(asset => [asset.path, asset]));
      return async path => built.get(path);
    } catch (error) {
      process.stderr.write(`Could not build the dashboard app: ${(error as Error).message}\n`);
    }
  }
  const root = join(PACKAGE_ROOT, "dist", "dashboard");
  if (existsSync(join(root, "index.html"))) {
    return async path => {
      const target = resolve(root, `.${path}`);
      if (!inside(root, target)) return undefined;
      try {
        if (!(await stat(target)).isFile()) return undefined;
        return { contentType: CONTENT_TYPES[extname(target)] ?? "application/octet-stream", body: await readFile(target) };
      } catch { return undefined; }
    };
  }
  const page = { contentType: CONTENT_TYPES[".html"]!, body: new TextEncoder().encode(MISSING_BUILD) };
  return async path => path === "/index.html" ? page : undefined;
}

/** Built chunks, styles and fonts carry a content hash in their name, so the browser may keep them for good. */
const HASHED_ASSET = /-[a-z0-9]{8}\.[a-z0-9]+$/;

async function serveAsset(response: ServerResponse, assets: Assets, path: string): Promise<void> {
  // Unknown paths are app routes: the single-page app handles them.
  const found = path !== "/" ? await assets(path) : undefined;
  const asset = found || await assets("/index.html");
  if (!asset) throw new HttpError(404, "Not found.");
  const cache = found && HASHED_ASSET.test(path) ? "public, max-age=31536000, immutable" : "no-cache";
  response.writeHead(200, { "content-type": asset.contentType, "cache-control": cache });
  response.end(asset.body);
}

/** The recorded dashboard for `out`, if any; liveness is the caller's to check. */
export async function readDashboardRecord(out: string): Promise<DashboardRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(join(out, DASHBOARD_FILE), "utf8")) as Partial<DashboardRecord>;
    return typeof value.pid === "number" && typeof value.url === "string" && typeof value.port === "number" ? { pid: value.pid, url: value.url, port: value.port } : undefined;
  } catch { return undefined; }
}
