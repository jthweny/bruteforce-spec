import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext, ExecResult, RegisteredCommand } from "@oh-my-pi/pi-coding-agent";
import { setImmediate } from "node:timers/promises";
import specExtension, { createProcessHost, registerSpecCommand, tokenizeArguments, type BackgroundProcess, type ProcessSnapshot, type SpecProcessHost } from "../src/extension.ts";
import projectExtension from "../.omp/extensions/spec.ts";

const run = "/tmp/spec project/run's folder";
function statusResult(status = "running", stage = "intent", extra: Record<string, unknown> = {}): ExecResult {
  return { code: 0, killed: false, stderr: "", stdout: JSON.stringify({ run, stage, round: 0, calls: 1, championVersion: 0, status, ...extra }) };
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function fixture(hasUI = true) {
  let handler!: RegisteredCommand["handler"];
  let complete: RegisteredCommand["getArgumentCompletions"];
  const events = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  let timerId = 0;
  const timers = new Map<Timer, (...args: unknown[]) => void>();
  const notices: { text: string; type?: string }[] = [];
  const headless: string[] = [];
  const launches: { args: string[]; cwd: string }[] = [];
  const statusCalls: { run: string; cwd: string; signal: AbortSignal }[] = [];
  const editorCalls: { title: string; prefill?: string; signal?: AbortSignal }[] = [];
  let disposals = 0;
  const state = {
    snapshot: { stdout: JSON.stringify({ event: "created", run }) + "\n", stderr: "", exitCode: null } as ProcessSnapshot,
    status: statusResult(),
    intent: "# Intent\nKeep offline operation.\n\n## Questions\n1. Which devices?\n2. What budget?\n",
    answer: undefined as string | undefined,
    start: undefined as (() => Promise<BackgroundProcess>) | undefined,
    query: undefined as (() => Promise<ExecResult>) | undefined,
    editor: undefined as (() => Promise<string | undefined>) | undefined,
  };
  const child: BackgroundProcess = {
    async snapshot() { return { ...state.snapshot }; },
    async dispose() { disposals++; },
  };
  const host: SpecProcessHost = {
    async start(args, cwd) {
      launches.push({ args, cwd });
      return state.start ? state.start() : child;
    },
    async status(run, cwd, signal) {
      statusCalls.push({ run, cwd, signal });
      return state.query ? state.query() : state.status;
    },
    async readReview() { return state.intent; },
  };
  const ctx = {
    cwd: "/tmp/user project",
    hasUI,
    ui: {
      notify(text: string, type?: string) { notices.push({ text, type }); },
      async editor(title: string, prefill?: string, options?: { signal?: AbortSignal }) {
        editorCalls.push({ title, prefill, signal: options?.signal });
        return state.editor ? state.editor() : state.answer;
      },
    },
    setInterval(callback: (...args: unknown[]) => void) {
      const timer = ++timerId as unknown as Timer;
      timers.set(timer, callback);
      return timer;
    },
    clearTimer(timer: Timer) { timers.delete(timer); },
  } as unknown as ExtensionCommandContext;
  const pi: Pick<ExtensionAPI, "registerCommand" | "on" | "exec" | "sendMessage"> = {
    registerCommand(name, command) { expect(name).toBe("spec"); handler = command.handler; complete = command.getArgumentCompletions; },
    on: ((event: string, callback: (event: unknown, ctx: unknown) => Promise<void>) => { events.set(event, callback); }) as ExtensionAPI["on"],
    async exec() { throw new Error("The injected host must own process execution."); },
    sendMessage(payload) { headless.push(typeof payload === "string" ? payload : "content" in payload ? String(payload.content) : ""); },
  };
  registerSpecCommand(pi, host);
  const shutdown = () => events.get("session_shutdown")!({}, ctx);
  cleanups.push(async () => { await shutdown(); await setImmediate(); });
  return {
    state, child, ctx, notices, headless, launches, statusCalls, editorCalls, timers,
    get disposals() { return disposals; },
    invoke(args = "idea.md") { return handler(args, ctx); },
    shutdown,
    complete(prefix: string) { return complete?.(prefix) ?? null; },
    startSession(models: unknown) { return events.get("session_start")!({}, { ...ctx, models }); },
    async tick() { for (const callback of [...timers.values()]) callback(); await setImmediate(); },
  };
}

describe("shell-safe argument parsing", () => {
  test("groups quotes and escapes without expanding shell syntax", () => {
    expect(tokenizeArguments(`'idea file.md' --model "provider/a b" --context one\\ file.md '$HOME; $(touch /tmp/pwned)'`)).toEqual([
      "idea file.md", "--model", "provider/a b", "--context", "one file.md", "$HOME; $(touch /tmp/pwned)",
    ]);
    expect(tokenizeArguments(`a"b c"d '' "" 'back\\slash' "keep\\q"`)).toEqual(["ab cd", "", "", "back\\slash", "keep\\q"]);
    expect(tokenizeArguments("first\nsecond\tthird")).toEqual(["first", "second", "third"]);
  });
  test("rejects malformed quoting, dangling escapes and NUL", () => {
    for (const input of ["'unfinished", '"unfinished', "last\\", "a\0b"]) expect(() => tokenizeArguments(input)).toThrow();
  });
});

describe("/spec argument completion", () => {
  const opus = { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" };
  const models = {
    list: () => [{ provider: "amazon-bedrock", id: "anthropic.claude-opus-4-8", name: "Claude Opus 4.8" }, opus, { provider: "openai", id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }],
    resolve: (spec: string) => spec === "opus" ? opus : undefined,
  };
  const values = (items: { value: string }[] | null) => items?.map(item => item.value) ?? null;

  test("an alias completes to the full model id it means, first, keeping the idea and earlier flags", async () => {
    const f = fixture();
    await f.startSession(models);
    expect(values(f.complete(`'my idea.md' --no-ask --model opus`))![0]).toBe(`'my idea.md' --no-ask --model anthropic/claude-opus-5-5 `);
    // Claude Code takes a bare id, and only Anthropic models.
    expect(values(f.complete(`idea.md --backend claude --model opus`))).toEqual(["idea.md --backend claude --model claude-opus-5-5 "]);
    expect(values(f.complete(`idea.md --seed-models anthropic/claude-opus-5-5,gpt`))).toEqual(["idea.md --seed-models anthropic/claude-opus-5-5,openai/gpt-6.1-sol"]);
  });

  test("after the idea, flags are offered; nothing interrupts typing the idea itself", () => {
    const f = fixture();
    expect(f.complete("")).toBeNull();
    expect(f.complete(`"an idea --`)).toBeNull();
    expect(values(f.complete("idea.md --mod"))).toEqual(["idea.md --model "]);
    expect(f.complete("idea.md --model x --mo")).toBeNull();
    expect(values(f.complete("idea.md --backend c"))).toEqual(["idea.md --backend claude ", "idea.md --backend codex "]);
    expect(values(f.complete("idea.md --lenses plain,si"))).toEqual(["idea.md --lenses plain,simplest"]);
  });
});

describe("background command lifecycle", () => {
  test("project entrypoint exports the runnable extension factory", () => {
    expect(projectExtension).toBe(specExtension);
  });
  test("handler returns while launch is pending and forwards literal argv", async () => {
    const f = fixture();
    const launching = Promise.withResolvers<BackgroundProcess>();
    f.state.start = () => launching.promise;
    await f.invoke(`'idea; $(touch nope).md' --model 'provider/model' --no-search --out 'output dir'`);
    expect(f.launches).toEqual([{ args: ["new", "idea; $(touch nope).md", "--model", "provider/model", "--no-search", "--out", "output dir", "--json"], cwd: f.ctx.cwd }]);
    expect(f.statusCalls).toHaveLength(0);
    launching.resolve(f.child);
    await setImmediate();
    expect(f.notices.some((entry) => entry.text.includes(`run folder: ${run}`))).toBe(true);
    expect(f.timers.size).toBe(1);
  });
  test("rejects invalid input before spawning", async () => {
    const f = fixture();
    await f.invoke('"bad quote');
    await f.invoke("");
    expect(f.launches).toHaveLength(0);
    expect(f.notices.every((notice) => notice.type === "error")).toBe(true);
  });
  test("only reports stage changes and never overlaps status requests", async () => {
    const f = fixture();
    const pending = Promise.withResolvers<ExecResult>();
    f.state.query = () => pending.promise;
    await f.invoke();
    await setImmediate();
    await f.tick();
    await f.tick();
    expect(f.statusCalls).toHaveLength(1);
    pending.resolve(statusResult());
    await setImmediate();
    f.state.query = undefined;
    await f.tick();
    expect(f.notices.filter((notice) => notice.text.startsWith("Bruteforce Spec: intent;"))).toHaveLength(1);
    f.state.status = statusResult("running", "seeds");
    await f.tick();
    expect(f.notices.filter((notice) => notice.text.startsWith("Bruteforce Spec: seeds;"))).toHaveLength(1);
  });
  test("shows full intent and collects multiline answers verbatim without polling over the dialog", async () => {
    const f = fixture();
    const dialog = Promise.withResolvers<string | undefined>();
    f.state.status = statusResult("awaiting-answers");
    f.state.snapshot.exitCode = 0;
    f.state.editor = () => dialog.promise;
    await f.invoke();
    await setImmediate();
    expect(f.notices.some((notice) => notice.text.includes(f.state.intent))).toBe(true);
    expect(f.editorCalls).toHaveLength(1);
    await f.tick();
    expect(f.statusCalls).toHaveLength(1);
    const answer = "  Keep these spaces.\n\nUse 'quotes', $HOME and $(literal).\n";
    dialog.resolve(answer);
    await setImmediate();
    expect(f.launches[1]?.args).toEqual(["run", run, "--answers", answer, "--json"]);
    expect(f.disposals).toBe(1);
  });
  test("waits for the paused worker to exit before resuming", async () => {
    const f = fixture();
    f.state.status = statusResult("awaiting-answers");
    f.state.answer = "";
    await f.invoke();
    await setImmediate();
    expect(f.editorCalls).toHaveLength(0);
    f.state.snapshot.exitCode = 0;
    await f.tick();
    expect(f.launches[1]?.args).toEqual(["run", run, "--answers", "", "--json"]);
  });
  test("cancellation leaves the run paused and prints a safely quoted resume command", async () => {
    const f = fixture();
    f.state.status = statusResult("awaiting-answers");
    f.state.snapshot.exitCode = 0;
    await f.invoke();
    await setImmediate();
    expect(f.launches).toHaveLength(1);
    expect(f.timers.size).toBe(0);
    expect(f.notices.some((notice) => notice.text.includes("left paused") && notice.text.includes("run'\\''s folder") && notice.text.includes("--answers"))).toBe(true);
  });
  test("headless mode never opens a UI dialog and prints manual continuation", async () => {
    const f = fixture(false);
    f.state.status = statusResult("awaiting-answers");
    f.state.snapshot.exitCode = 0;
    await f.invoke();
    await setImmediate();
    expect(f.editorCalls).toHaveLength(0);
    expect(f.notices).toHaveLength(0);
    expect(f.headless.some((text) => text.includes("intent.md") && text.includes("--answers"))).toBe(true);
    expect(f.timers.size).toBe(0);
  });
  test("completion displays spec and report and clears the timer", async () => {
    const f = fixture();
    f.state.status = statusResult("completed", "done", { report: "12 calls. Champion changed once." });
    await f.invoke("idea.md --no-ask");
    await setImmediate();
    expect(f.notices.some((notice) => notice.text.includes(`${run}/spec.md`) && notice.text.includes("12 calls"))).toBe(true);
    expect(f.timers.size).toBe(0);
    expect(f.disposals).toBe(1);
  });
  test("stopped runs report continuation without killing the process", async () => {
    const f = fixture();
    f.state.status = statusResult("stopped", "rounds");
    await f.invoke();
    await setImmediate();
    expect(f.notices.some((notice) => notice.type === "warning" && notice.text.includes("Resume with:"))).toBe(true);
    expect(f.timers.size).toBe(0);
  });
  test("launch failures and pre-creation exit errors are surfaced", async () => {
    const f = fixture();
    f.state.start = async () => { throw new Error("spawn denied"); };
    await f.invoke();
    await setImmediate();
    expect(f.notices.some((notice) => notice.text.includes("spawn denied"))).toBe(true);
    f.state.start = undefined;
    f.state.snapshot = { stdout: '{"event":"failed","error":"bad settings"}\n', stderr: "", exitCode: 1 };
    await f.invoke();
    await setImmediate();
    expect(f.notices.some((notice) => notice.text.includes("bad settings"))).toBe(true);
    expect(f.timers.size).toBe(0);
  });
  test("status errors and malformed responses clear polling and provide recovery", async () => {
    for (const result of [
      { code: 1, killed: false, stderr: "state unreadable", stdout: "" },
      { code: 0, killed: false, stderr: "", stdout: "not json" },
      { code: 0, killed: false, stderr: "", stdout: "{}" },
      statusResult("failed", "intent", { error: "model failed" }),
    ]) {
      const f = fixture();
      f.state.status = result;
      await f.invoke();
      await setImmediate();
      expect(f.notices.some((notice) => notice.type === "error" && notice.text.includes("Check or resume:"))).toBe(true);
      expect(f.timers.size).toBe(0);
    }
  });
  test("serializes answer dialogs for simultaneous runs", async () => {
    const f = fixture();
    const first = Promise.withResolvers<string | undefined>();
    const second = Promise.withResolvers<string | undefined>();
    f.state.status = statusResult("awaiting-answers");
    f.state.snapshot.exitCode = 0;
    let calls = 0;
    f.state.editor = () => ++calls === 1 ? first.promise : second.promise;
    await f.invoke("first idea");
    await f.invoke("second idea");
    await setImmediate();
    expect(f.editorCalls).toHaveLength(1);
    first.resolve(undefined);
    await setImmediate();
    expect(f.editorCalls).toHaveLength(2);
    second.resolve(undefined);
    await setImmediate();
    expect(f.timers.size).toBe(0);
  });
  test("dialog failures are reported without launching a continuation", async () => {
    const f = fixture();
    f.state.status = statusResult("awaiting-answers");
    f.state.snapshot.exitCode = 0;
    f.state.editor = async () => { throw new Error("editor unavailable"); };
    await f.invoke();
    await setImmediate();
    expect(f.launches).toHaveLength(1);
    expect(f.notices.some((notice) => notice.type === "error" && notice.text.includes("editor unavailable"))).toBe(true);
    expect(f.timers.size).toBe(0);
  });
  test("detects an exited worker even if its persisted state still says running", async () => {
    const f = fixture();
    f.state.snapshot.exitCode = 1;
    f.state.snapshot.stderr = "worker crashed";
    await f.invoke();
    await setImmediate();
    expect(f.notices.some((notice) => notice.type === "error" && notice.text.includes("worker crashed"))).toBe(true);
    expect(f.timers.size).toBe(0);
  });
  test("shutdown aborts in-flight status, clears timers and suppresses late output", async () => {
    const f = fixture();
    const pending = Promise.withResolvers<ExecResult>();
    f.state.query = () => pending.promise;
    await f.invoke();
    await setImmediate();
    const count = f.notices.length;
    await f.shutdown();
    expect(f.statusCalls[0]?.signal.aborted).toBe(true);
    expect(f.timers.size).toBe(0);
    pending.resolve(statusResult("completed", "done"));
    await setImmediate();
    expect(f.notices).toHaveLength(count);
    expect(f.disposals).toBe(1);
  });
  test("shutdown aborts the editor and never resumes from a late answer", async () => {
    const f = fixture();
    const dialog = Promise.withResolvers<string | undefined>();
    f.state.status = statusResult("awaiting-answers");
    f.state.snapshot.exitCode = 0;
    f.state.editor = () => dialog.promise;
    await f.invoke();
    await setImmediate();
    await f.shutdown();
    expect(f.editorCalls[0]?.signal?.aborted).toBe(true);
    dialog.resolve("late answer");
    await setImmediate();
    expect(f.launches).toHaveLength(1);
  });
  test("shutdown during launch disposes observation without stopping the detached worker", async () => {
    const f = fixture();
    const pending = Promise.withResolvers<BackgroundProcess>();
    f.state.start = () => pending.promise;
    await f.invoke();
    await f.shutdown();
    pending.resolve(f.child);
    await setImmediate();
    expect(f.disposals).toBe(1);
    expect(f.timers.size).toBe(0);
    expect(f.statusCalls).toHaveLength(0);
  });
});

test("native host uses the installed pi.exec status signature and literal arguments", async () => {
  const calls: { command: string; args: string[]; options: unknown }[] = [];
  const host = createProcessHost({
    async exec(command, args, options) { calls.push({ command, args, options }); return statusResult(); },
  });
  const abort = new AbortController();
  await host.status(run, "/tmp/a directory", abort.signal);
  expect(calls[0]?.args.slice(1)).toEqual(["status", run, "--json"]);
  expect(calls[0]?.args[0]).toMatch(/\/src\/cli\.ts$/);
  expect(calls[0]?.options).toEqual({ cwd: "/tmp/a directory", signal: abort.signal, timeout: 15_000 });
});
