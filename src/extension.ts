import type { ExtensionAPI, ExtensionCommandContext, ExecResult } from "@oh-my-pi/pi-coding-agent";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SPEC_USAGE, specCompletions, type ModelSource } from "./completions.ts";
import { formatMemoryCheck, type MemoryCheckArtifact } from "./memory.ts";
// Inside omp, process.execPath is the compiled omp binary, not bun, so look bun up on PATH.
// Without bun (an npm install), run the bundled CLI with node.
const bun = Bun.which("bun") ?? (/^bun(?:\.exe)?$/.test(basename(process.execPath)) ? process.execPath : undefined);
const bundle = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const [runtimePath, cliPath] = bun || !existsSync(bundle) ? [bun ?? "bun", fileURLToPath(new URL("./cli.ts", import.meta.url))] : [Bun.which("node") ?? "node", bundle];
type CommandAPI = Pick<ExtensionAPI, "registerCommand" | "on" | "exec" | "sendMessage">;
type CommandContext = Pick<ExtensionCommandContext, "cwd" | "hasUI" | "ui" | "setInterval" | "clearTimer">;

export interface ProcessSnapshot {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
}
export interface BackgroundProcess {
  snapshot(): Promise<ProcessSnapshot>;
  dispose(): Promise<void>;
}
export interface SpecProcessHost {
  start(args: string[], cwd: string): Promise<BackgroundProcess>;
  status(run: string, cwd: string, signal: AbortSignal): Promise<ExecResult>;
  readReview(run: string, file: "intent.md" | "proposals.md" | "memory-check.json"): Promise<string>;
}

/** argv only: quotes and escapes group text, never expand shell expressions. */
export function tokenizeArguments(input: string): string[] {
  if (input.includes("\0")) throw new Error("Arguments cannot contain NUL characters.");
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index]!;
    if (char === "\\" && quote !== "'") {
      const next = input[index + 1];
      if (next === undefined) throw new Error("Incomplete escape at the end of /spec arguments.");
      if (quote === '"' && next !== '"' && next !== "\\" && next !== "$" && next !== "`" && next !== "\n") {
        token += char;
      } else {
        index++;
        if (next !== "\n") token += next;
      }
      started = true;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else token += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/u.test(char)) {
      if (started) tokens.push(token);
      token = "";
      started = false;
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) throw new Error(`Unclosed ${quote} quote in /spec arguments.`);
  if (started) tokens.push(token);
  return tokens;
}

/** pi.exec has no detach or streaming option. Files prevent broken pipes when omp exits. */
export function createProcessHost(pi: Pick<ExtensionAPI, "exec">): SpecProcessHost {
  return {
    async start(args, cwd) {
      const directory = await mkdtemp(join(tmpdir(), "bruteforce-spec-extension-"));
      const stdoutPath = join(directory, "stdout");
      const stderrPath = join(directory, "stderr");
      const descriptors: number[] = [];
      try {
        descriptors.push(openSync(stdoutPath, "wx", 0o600));
        descriptors.push(openSync(stderrPath, "wx", 0o600));
        const child = spawn(runtimePath, [cliPath, ...args], {
          cwd,
          detached: true,
          shell: false,
          stdio: ["ignore", descriptors[0]!, descriptors[1]!],
        });
        let exitCode: number | null = null;
        let error: string | undefined;
        child.on("error", (cause) => { error = cause.message; exitCode = -1; });
        child.on("exit", (code, signal) => {
          exitCode = code ?? -1;
          if (signal) error = `Planner exited from signal ${signal}.`;
        });
        child.unref();
        return {
          async snapshot() {
            const [stdout, stderr] = await Promise.all([readFile(stdoutPath, "utf8"), readFile(stderrPath, "utf8")]);
            return { stdout, stderr, exitCode, error };
          },
          async dispose() { await rm(directory, { recursive: true, force: true }); },
        };
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      } finally {
        for (const descriptor of descriptors) closeSync(descriptor);
      }
    },
    status(run, cwd, signal) {
      return pi.exec(runtimePath, [cliPath, "status", run, "--json"], { cwd, signal, timeout: 15_000 });
    },
    readReview(run, file) { return readFile(join(run, file), "utf8"); },
  };
}

interface RunStatus {
  run: string;
  stage: string;
  round: number;
  calls: number;
  championVersion: number;
  status: "running" | "awaiting-answers" | "paused" | "stopped" | "failed" | "completed";
  report?: unknown;
  error?: string;
  pause?: { provider?: string; model?: string; resetsAt?: string; message?: string };
  brainstorm?: boolean;
}
function parseStatus(text: string): RunStatus {
  const data: unknown = JSON.parse(text.trim());
  if (!data || typeof data !== "object") throw new Error("Planner status is not an object.");
  const value = data as Record<string, unknown>;
  if (typeof value.run !== "string" || typeof value.stage !== "string" ||
      !["round", "calls", "championVersion"].every((key) => typeof value[key] === "number") ||
      !["running", "awaiting-answers", "paused", "stopped", "failed", "completed"].includes(String(value.status))) {
    throw new Error("Planner returned an invalid status response.");
  }
  return value as unknown as RunStatus;
}
function quoteArg(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
const START_PLANNING = "Start planning";
const CHAT_MORE = "Chat more about this";
function resumeCommand(run: string): string {
  return `${quoteArg(runtimePath)} ${quoteArg(cliPath)} run ${quoteArg(run)}`;
}
function jsonEvents(output: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === "object") events.push(value as Record<string, unknown>);
    } catch { /* A write may be between chunks; the next snapshot includes the complete line. */ }
  }
  return events;
}

interface Watch {
  ctx: CommandContext;
  process?: BackgroundProcess;
  run?: string;
  timer?: Timer;
  abort: AbortController;
  busy: boolean;
  closed: boolean;
  stage?: string;
  brainstorm?: boolean;
}

export function registerSpecCommand(pi: CommandAPI, host: SpecProcessHost = createProcessHost(pi)): void {
  const watches = new Set<Watch>();
  let shutdown = false;
  let dialogs: Promise<void> = Promise.resolve();
  // Completion has no context argument; the session's model query arrives with session_start.
  let models: ModelSource | undefined;

  function notify(watch: Watch, text: string, type: "info" | "warning" | "error" = "info") {
    if (shutdown || watch.closed) return;
    if (watch.ctx.hasUI) watch.ctx.ui.notify(text, type);
    else pi.sendMessage({ customType: "bruteforce-spec", content: text, display: true }, { triggerTurn: false });
  }
  function close(watch: Watch) {
    if (watch.closed) return;
    watch.closed = true;
    if (watch.timer !== undefined) watch.ctx.clearTimer(watch.timer);
    watch.abort.abort();
    watches.delete(watch);
    void watch.process?.dispose().catch(() => {});
  }
  function fail(watch: Watch, error: unknown) {
    const recovery = watch.run ? `\nRun folder: ${watch.run}\nCheck or resume: ${resumeCommand(watch.run)}` : "";
    notify(watch, `Bruteforce Spec: ${error instanceof Error ? error.message : String(error)}${recovery}`, "error");
    close(watch);
  }
  async function collectAnswers(watch: Watch) {
    const run = watch.run!;
    const file = watch.stage === "memory"
      ? "memory-check.json"
      : watch.stage === "propose"
        ? "proposals.md"
        : "intent.md";
    const resume = `${resumeCommand(run)} --answers ${quoteArg("YOUR ANSWERS")}`;
    if (!watch.ctx.hasUI) {
      notify(watch, `Bruteforce Spec paused. Read ${join(run, file)} and answer with:\n${resume}`);
      close(watch);
      return;
    }
    const rawReview = await host.readReview(run, file);
    if (watch.closed || shutdown) return;
    let review = rawReview;
    if (file === "memory-check.json") {
      try {
        review = formatMemoryCheck(JSON.parse(rawReview) as MemoryCheckArtifact);
      } catch {
        review = rawReview;
      }
    }
    const heading = file === "memory-check.json"
      ? 'Memory preferences conflict with your prompt. Enter IDs to suppress (e.g. M-001), "none" to keep all, or submit empty to suppress listed conflicts:'
      : file === "proposals.md"
        ? `Review the spec plan at ${join(run, "spec.md")}. Give one decision per line, e.g. P-01: approve - reason.`
        : "Bruteforce Spec intent and questions:";
    notify(watch, `${heading}\n\n${review}`);
    const answer = await watch.ctx.ui.editor("Bruteforce Spec: answers (submit to continue, Escape to leave paused)", "", { signal: watch.abort.signal });
    if (watch.closed || shutdown) return;
    if (answer === undefined) {
      notify(watch, `Bruteforce Spec left paused at ${run}. Resume with:\n${resume}`);
      close(watch);
      return;
    }
    if (answer.includes("\0")) throw new Error("Answers cannot contain NUL characters; the run is still paused.");
    const next = watch.brainstorm && file === "intent.md"
      ? await watch.ctx.ui.select("Bruteforce Spec: what next?", [START_PLANNING, CHAT_MORE], { signal: watch.abort.signal })
      : START_PLANNING;
    if (watch.closed || shutdown) return;
    if (next === undefined) {
      notify(watch, `Bruteforce Spec left paused at ${run}. Resume with:\n${resume}`);
      close(watch);
      return;
    }
    await watch.process?.dispose();
    watch.process = undefined;
    const child = await host.start(["run", run, "--answers", answer, ...(next === CHAT_MORE ? ["--chat-more"] : []), "--json"], watch.ctx.cwd);
    if (watch.closed || shutdown) { await child.dispose(); return; }
    watch.process = child;
    watch.stage = undefined;
    notify(watch, `Bruteforce Spec resumed: ${run}`);
  }
  async function poll(watch: Watch) {
    if (watch.closed || watch.busy || !watch.process) return;
    watch.busy = true;
    try {
      const snapshot = await watch.process.snapshot();
      if (watch.closed) return;
      const events = jsonEvents(snapshot.stdout);
      if (!watch.run) {
        const created = events.find((event) => event.event === "created");
        if (typeof created?.run === "string" && isAbsolute(created.run)) {
          watch.run = created.run;
          notify(watch, `Bruteforce Spec run folder: ${watch.run}`);
        } else {
          if (snapshot.exitCode !== null) {
            const failure = events.find((event) => event.event === "failed");
            throw new Error(snapshot.error ?? ((typeof failure?.error === "string" ? failure.error : snapshot.stderr.trim()) || "Planner exited before reporting a run folder."));
          }
          return;
        }
      }
      const result = await host.status(watch.run, watch.ctx.cwd, watch.abort.signal);
      if (watch.closed) return;
      if (result.code !== 0 || result.killed) throw new Error(result.stderr.trim() || "Could not read planner status; the detached run may still be running.");
      const status = parseStatus(result.stdout);
      watch.brainstorm = status.brainstorm === true;
      if (status.run !== watch.run) throw new Error("Planner status refers to a different run folder.");
      if (status.stage !== watch.stage) {
        watch.stage = status.stage;
        notify(watch, `Bruteforce Spec: ${status.stage}; round ${status.round}; ${status.calls} calls; champion v${status.championVersion}.`);
      }
      if (status.status === "awaiting-answers") {
        if (snapshot.exitCode === null) return;
        const dialog = dialogs.then(async () => {
          if (!watch.closed && !shutdown) await collectAnswers(watch);
        });
        dialogs = dialog.catch(() => {});
        await dialog;
      } else if (status.status === "completed") {
        const report = status.report === undefined ? "" : `\n${typeof status.report === "string" ? status.report : JSON.stringify(status.report, null, 2)}`;
        notify(watch, `Bruteforce Spec complete: ${join(watch.run, "spec.md")}${report}`);
        close(watch);
      } else if (status.status === "paused") {
        const detail = [status.pause?.provider, status.pause?.model, status.pause?.resetsAt ? `resets ${status.pause.resetsAt}` : undefined].filter(Boolean).join(" · ");
        notify(watch, `Bruteforce Spec paused on quota${detail ? ` (${detail})` : ""}: ${watch.run}\nResume with: ${resumeCommand(watch.run)}`, "warning");
        close(watch);
      } else if (status.status === "stopped") {
        notify(watch, `Bruteforce Spec stopped: ${watch.run}\nResume with: ${resumeCommand(watch.run)}`, "warning");
        close(watch);
      } else if (status.status === "failed" || snapshot.exitCode !== null) {
        const failure = events.findLast((event) => event.event === "failed");
        throw new Error(status.error ?? snapshot.error ?? ((typeof failure?.error === "string" ? failure.error : snapshot.stderr.trim()) || "Planner exited before completing the run."));
      }
    } catch (error) {
      if (!watch.closed) fail(watch, error);
    } finally {
      watch.busy = false;
    }
  }
  async function start(watch: Watch, args: string[]) {
    try {
      const child = await host.start(["new", ...args, "--json"], watch.ctx.cwd);
      if (watch.closed || shutdown) { await child.dispose(); return; }
      watch.process = child;
      watch.timer = watch.ctx.setInterval(() => { void poll(watch); }, 3_000);
      await poll(watch);
    } catch (error) { if (!watch.closed) fail(watch, error); }
  }
  pi.registerCommand("spec", {
    description: `Turn an idea into a spec in the background: /spec ${SPEC_USAGE}`,
    getArgumentCompletions: prefix => specCompletions(prefix, models),
    handler: async (args, ctx) => {
      models ??= ctx.models;
      const watch: Watch = { ctx, abort: new AbortController(), busy: false, closed: false };
      if (shutdown) return;
      try {
        const tokens = tokenizeArguments(args);
        if (tokens.length === 0) throw new Error(`Usage: /spec ${SPEC_USAGE}`);
        watches.add(watch);
        notify(watch, "Bruteforce Spec starting in the background.");
        void start(watch, tokens);
      } catch (error) { fail(watch, error); }
    },
  });
  pi.on("session_start", async (_event, ctx) => { models = ctx.models; });
  pi.on("session_shutdown", async () => {
    shutdown = true;
    for (const watch of watches) close(watch);
  });
}

export default function specExtension(pi: ExtensionAPI): void { registerSpecCommand(pi); }
