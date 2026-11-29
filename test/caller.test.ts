import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Caller, rateLimitDelayMs, type RunContext } from "../src/caller.ts";
import { AwakeClock, startAwakeTimeout, type ClockEnv } from "../src/clock.ts";
import type { ModelBackend, ModelOutput, ModelRequest } from "../src/contracts.ts";
import { testSettings, silentUi } from "./helpers.ts";
import { RunFolder, type RunState } from "../src/store.ts";

async function context(folderName?: string, overrides: Parameters<typeof testSettings>[0] = {}): Promise<{ folder: RunFolder; state: RunState; run: RunContext }> {
  const settings = await testSettings(overrides);
  const folder = new RunFolder(folderName ?? await mkdtemp(join(tmpdir(), "caller-")));
  await mkdir(folder.file("calls"), { recursive: true });
  await folder.createLogs();
  const state: RunState = {
    version: 1, id: "t", createdAt: new Date().toISOString(), shortName: "t", idea:{kind:"text"}, context:[], settings,
    status:"running", stage:"intent", round:0,quietRounds:0,championVersion:0,championChanges:0,thinking:{},calls:{started:[],finished:[],failed:[]},
    parallel: settings.parallel, retryOnResume:[],written:{champion:0,spec:0,answers:false,effects:[]},activeMs:0,
  };
  return { folder, state, run: { folder, state, save: () => folder.saveState(state), elapsedMs: () => 0, interrupted: () => false, log() {} } };
}
function out(text: string, exitCode = 0, stderr = ""): ModelOutput { return {text,stderr,command:[],exitCode,timedOut:false}; }

describe("persisted model-call recovery", () => {
  test("parses the actual provider retry-after-ms text", () => { expect(rateLimitDelayMs('429 rate_limit_error retry-after-ms=1629000')).toBe(1629000); expect(rateLimitDelayMs("permission denied")).toBeUndefined(); });

  test("a quota notice sent as the answer is a rate limit: no format retry, and the next try waits out its reset", async () => {
    expect(rateLimitDelayMs("⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 32m41s.")).toBe((32 * 60 + 41) * 1000 + 1000);
    const { run } = await context(); run.state.thinking["(omp default)"] = "max";
    const notice = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0s.\n";
    const backend: ModelBackend = { async callModel(request) { return request.attempt === 1 ? out(notice) : out("## Verdict\nok"); } };
    const result = await new Caller(run, backend, 0).call({ id: "sort", kind: "sort" as const, prompt: "orig", parse: (text: string) => { if (!text.startsWith("## Verdict")) throw new Error("Text before first heading"); return text; } });
    expect(result.ok).toBe(true);
    const record = JSON.parse(await readFile(run.folder.file("calls/sort.json"), "utf8"));
    expect(record.attempts.map((attempt: { round: number; formatRetry: boolean }) => [attempt.round, attempt.formatRetry])).toEqual([[1, false], [2, false]]);
    expect(record.attempts[0].error).toStartWith("omp hit a rate limit: ⚠ Individual quota reached.");
    expect(run.state.cooldowns?.omp).toBeGreaterThan(0);
  });

  test("a spent quota on one provider does not hold back calls to another provider", async () => {
    const { run } = await context(); run.state.thinking["google-vertex/gemini-4-carbon"] = "max";
    run.state.cooldowns = { "antigravity-cli": Date.now() + 3_600_000 };
    const backend: ModelBackend = { async callModel() { return out("## Spec\nok"); } };
    const caller = new Caller(run, backend, 0);
    await caller.reopen([]);
    const started = Date.now();
    const result = await caller.call({ id: "compress", kind: "compress" as const, model: "google-vertex/gemini-4-carbon", prompt: "p", parse: (text: string) => text });
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a rate limit is retried after its window, and a failed call reopens on resume without repeating", async () => {
    const { run } = await context(); run.state.thinking["(omp default)"]="max";
    let count = 0;
    const backend: ModelBackend = { async callModel(request) { count++; return request.attempt === 1 ? out("", 1, "429 rate_limit_error retry-after-ms=1") : request.attempt <= 3 ? out("",1,"crash") : out("good"); } };
    const caller = new Caller(run, backend, 0);
    const sp = {id:"intent",kind:"intent" as const,prompt:"orig",parse:(text:string)=>text};
    expect((await caller.call(sp)).ok).toBe(false);
    expect(count).toBe(3);
    const resumed = new Caller(run, backend, 0);
    expect(await resumed.call(sp)).toEqual({ok:true,value:"good",text:"good"});
    expect(count).toBe(4);
    expect((await new Caller(run, backend, 0).call(sp)).ok).toBe(true);
    expect(count).toBe(4);
    expect(readFile(run.folder.file("calls/intent.4.out.md"),"utf8")).resolves.toBe("good");
  });

  test("committed no-answer failures remain decisions; uncommitted ones reopen", async () => {
    const { run } = await context(); run.state.thinking["(omp default)"]="max";
    const other: ModelBackend = { async callModel(){ return out("",1,"timeout"); } };
    const spec = {id:"round",kind:"round" as const,prompt:"orig",parse:(text:string)=>text};
    const one = await new Caller(run, other, 0).call(spec);
    expect(one.ok).toBe(false);
    run.state.written.effects.push("consumed:round");
    expect((await new Caller(run, other, 0).call(spec)).ok).toBe(false);
    expect((await new Caller(run, other, 0).record("round"))?.status).toBe("failed");
  });

  // Regression: the retry/cooldown wait must keep Node's event loop alive. A unref'd
  // timer let Node exit mid-retry with "Detected unsettled top-level await" whenever
  // every concurrent call was waiting at once. Built to a bundle and run under node
  // (not bun) because only node exits the loop when solely unref'd timers remain.
  test("a sole pending retry sleep does not let node exit early", async () => {
    const node = Bun.which("node");
    expect(node, "node must be on PATH to run bruteforce-spec").toBeTruthy();
    const dir = await mkdtemp(join(tmpdir(), "sleep-reg-"));
    const bundlePath = join(dir, "caller.bundle.mjs");
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/caller.ts")], target: "node", format: "esm" });
    expect(built.success).toBe(true);
    await writeFile(bundlePath, await built.outputs[0]!.text());
    const fixture = join(dir, "sole.mjs");
    await writeFile(fixture, `import { sleep } from ${JSON.stringify(bundlePath)};\nconst s = Date.now();\nawait sleep(500);\nprocess.stdout.write(Date.now() - s >= 450 ? "WAITED" : "SHORT");\n`);
    const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string; stderr: string }>();
    execFile(node!, [fixture], { timeout: 10_000 }, (error, stdout, stderr) => error && !stdout ? reject(error) : resolve({ stdout, stderr }));
    const { stdout, stderr } = await promise;
    expect(stdout).toBe("WAITED");
    expect(stderr).not.toContain("unsettled top-level await");
  });

  test("each attempt that spends the whole output limit retries one thinking level lower down to low, also after a resume", async () => {
    const { run } = await context(); run.state.thinking["(omp default)"] = "max";
    const levels: string[] = [];
    const capped: ModelBackend = { async callModel(request) { levels.push(request.thinking); return { ...out("", 0, "stopReason length"), outputLimit: true }; } };
    expect((await new Caller(run, capped, 0).call({ id: "seed-01", kind: "seed", prompt: "orig", parse: (text: string) => text })).ok).toBe(false);
    expect(levels).toEqual(["max", "xhigh", "high", "medium", "low"]);
    const answering: ModelBackend = { async callModel(request) { levels.push(request.thinking); return out("good"); } };
    expect((await new Caller(run, answering, 0).call({ id: "seed-01", kind: "seed", prompt: "orig", parse: (text: string) => text })).ok).toBe(true);
    expect(levels.at(-1)).toBe("low");
    expect((await new Caller(run, answering, 0).record("seed-01"))?.attempts.map(attempt => attempt.thinking)).toEqual(["max", "xhigh", "high", "medium", "low", "low"]);
  });

  test("fair reserve orders batch IDs before parallel execution", async () => {
    const { run } = await context(); run.state.thinking["(omp default)"]="max";
    const caller = new Caller(run, { async callModel(r){return out("yes");} },0);
    await caller.prepare(["seed-01","seed-02","seed-03"]);
    expect(run.state.calls.started).toEqual(["seed-01","seed-02","seed-03"]);
  });

  test("one rate-limit burst halves the parallel count once, and answered calls win it back", async () => {
    const { run } = await context(undefined, { parallel: 8 }); run.state.thinking["(omp default)"] = "max";
    const logs: string[] = [];
    run.log = line => { logs.push(line); };
    // Every first attempt is in flight when the provider says 429, as in one round of eight requests.
    const backend: ModelBackend = { async callModel(request) { return request.attempt === 1 ? out("", 1, "429 rate_limit_error retry-after-ms=200") : out("good"); } };
    const caller = new Caller(run, backend, 0);
    const specs = Array.from({ length: 8 }, (_, i) => ({ id: `r01-s${i + 1}`, kind: "round" as const, prompt: "p", parse: (text: string) => text }));
    const results = await caller.callBatch(specs);
    expect(results.every(result => result.ok)).toBe(true);
    expect(logs.filter(line => line.startsWith("Rate limit hit"))).toEqual(["Rate limit hit. At most 4 calls now run at once."]);
    // Four answered calls at 4 at once give back one slot; the next five would be needed for another.
    expect(run.state.parallel).toBe(5);
  });

  test("recovering a previously failed call clears its error and removes it from state.calls.failed", async () => {
    const { run } = await context(); run.state.thinking["(omp default)"] = "max";
    const failing: ModelBackend = { async callModel() { return out("", 1, "boom"); } };
    const spec = { id: "compress-p2", kind: "compress" as const, prompt: "orig", parse: (text: string) => text };
    expect((await new Caller(run, failing, 0).call(spec)).ok).toBe(false);
    expect(run.state.calls.failed).toEqual(["compress-p2"]);
    const recovering: ModelBackend = { async callModel() { return out("good"); } };
    expect((await new Caller(run, recovering, 0).call(spec)).ok).toBe(true);
    expect(run.state.calls.failed).toEqual([]);
    expect(run.state.calls.finished).toContain("compress-p2");
    const record = JSON.parse(await readFile(run.folder.file("calls/compress-p2.json"), "utf8"));
    expect(record.status).toBe("done");
    expect(record.error).toBeUndefined();
  });

  test("awake timeout ignores system sleep gaps and only fires after full awake time", () => {
    let now = 0;
    const scheduled: Array<{ fn: () => void; cleared: boolean }> = [];
    const clock: ClockEnv = {
      now: () => now,
      schedule: fn => {
        const entry = { fn, cleared: false };
        scheduled.push(entry);
        return { cancel: () => { entry.cleared = true; } };
      },
    };
    let timedOut = false;
    const timer = startAwakeTimeout(900_000, () => { timedOut = true; }, { tickMs: 1_000, gapMs: 15_000, clock });
    // 1 second awake, then a 17-minute clamshell sleep (1,020,000 ms), then a 2-second DarkWake.
    now += 1_020_000;
    scheduled.at(-1)!.fn();
    expect(timedOut).toBe(false);
    expect(timer.didSleep()).toBe(true);
    expect(timer.awakeMs()).toBe(1_000);
    // Still must not fire across another 17-minute sleep.
    now += 1_020_000;
    scheduled.at(-1)!.fn();
    expect(timedOut).toBe(false);
    expect(timer.awakeMs()).toBe(2_000);
    // Advance 898 seconds of real awake time (1s ticks) -> fires at 900s awake.
    for (let i = 0; i < 898; i++) {
      now += 1_000;
      scheduled.at(-1)!.fn();
    }
    expect(timedOut).toBe(true);
    timer.cancel();
  });

  test("AwakeClock resets settle window on repeated DarkWakes and excludes sleep from awakeMs", () => {
    let now = 0;
    const clock: ClockEnv = {
      now: () => now,
      schedule: () => ({ cancel: () => {} }),
    };
    const awake = new AwakeClock({ tickMs: 1_000, gapMs: 15_000, settleMs: 60_000, clock, background: false });
    now += 5_000;
    expect(awake.awakeMs()).toBe(5_000);
    expect(awake.wakeRemainingMs()).toBe(0);
    // 17-minute sleep -> 2-second DarkWake -> another 17-minute sleep.
    now += 1_020_000;
    expect(awake.sleepCount()).toBe(1);
    expect(awake.awakeMs()).toBe(6_000);
    expect(awake.wakeRemainingMs()).toBe(60_000);
    now += 2_000;
    expect(awake.wakeRemainingMs()).toBe(58_000);
    now += 1_020_000;
    expect(awake.sleepCount()).toBe(2);
    expect(awake.wakeRemainingMs()).toBe(60_000);
    // Sustained 60-second wake in 1-second ticks settles the clock.
    for (let i = 0; i < 60; i++) {
      now += 1_000;
      awake.sample();
    }
    expect(awake.wakeRemainingMs()).toBe(0);
    expect(awake.awakeMs()).toBe(69_000);
  });

  test("sleep-interrupted failures do not consume retry rounds and succeed once awake", async () => {
    const { run } = await context(); run.state.thinking["(omp default)"] = "max";
    let now = 0;
    const fakeClock: ClockEnv = {
      now: () => now,
      schedule: () => ({ cancel: () => {} }),
    };
    run.clock = new AwakeClock({ tickMs: 10, gapMs: 100, settleMs: 0, clock: fakeClock, background: false });
    let calls = 0;
    const backend: ModelBackend = {
      async callModel() {
        calls++;
        if (calls <= 4) {
          now += 60_000;
          return { ...out("", 1, "socket reset after sleep"), sleepInterrupted: true };
        }
        return out("recovered");
      },
    };
    const result = await new Caller(run, backend, 0).call({ id: "drift-1", kind: "vote", prompt: "orig", parse: (text: string) => text });
    expect(result).toEqual({ ok: true, value: "recovered", text: "recovered" });
    expect(calls).toBe(5);
  });
});
