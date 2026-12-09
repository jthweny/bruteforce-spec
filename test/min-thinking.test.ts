import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { ompResult } from "../src/backends/omp.ts";
import { createRun, drive } from "../src/run.ts";
import { validateSettings } from "../src/settings.ts";
import { DEFAULT_HANDLERS, ScriptedModel, testSettings, type Handler, type Reply } from "./helpers.ts";

type SavedAttempt = { error?: string; thinkingTokens?: number };

/** A quick-spec run whose spec call thinks as `thinking` says; every other call sends no thinking. */
async function run(minThinkingTokens: number, thinking: (attempt: number) => Partial<Exclude<Reply, string>> = () => ({})) {
  const settings = await testSettings({ quickSpec: true, noReview: true, minThinkingTokens });
  const { folder } = await createRun(["Convert one website into a localhost connection."], settings);
  const spec: Handler = request => ({ text: DEFAULT_HANDLERS["quick-spec"]!(request) as string, ...thinking(request.attempt) });
  const model = new ScriptedModel({ "quick-spec": spec });
  const logs: string[] = [];
  const outcome = await drive(folder, { backend: model, ui: { log: line => { logs.push(line); }, stage() {} }, retryDelayMs: 0 });
  const record: { attempts: SavedAttempt[] } = JSON.parse(await folder.read("calls/quick-spec.json"));
  await rm(settings.out, { recursive: true, force: true });
  return { model, logs, outcome, attempts: record.attempts, specCalls: model.requests.filter(request => request.kind === "quick-spec") };
}

const SHORT = "Quick look.";
const LONG = "weigh it ".repeat(30);

test("an answer that follows too little thinking is asked for again, and the retry says how much is required", async () => {
  const { outcome, attempts, specCalls, model } = await run(50, attempt => ({ thinking: attempt === 1 ? SHORT : LONG }));
  expect(outcome.status).toBe("completed");
  expect(attempts.map(attempt => attempt.thinkingTokens)).toEqual([3, 68]);
  expect(attempts[0]?.error).toBe("The model thought for about 3 tokens before its answer; --min-thinking-tokens asks for 50.");
  expect(attempts[1]?.error).toBeUndefined();
  expect(specCalls[1]?.system).toContain("Spend at least 50 tokens of thinking");
  expect(specCalls[1]?.prompt).toContain("began its answer after about 3 thinking tokens, and at least 50 are required first");
  for (const probe of model.requests.filter(request => request.kind === "probe")) expect(probe.system).not.toContain("tokens of thinking");
});

test("a model that sends no thinking to count is left out: named once, never retried, no longer told to think", async () => {
  const { outcome, attempts, logs, model } = await run(50);
  expect(outcome.status).toBe("completed");
  expect(attempts).toHaveLength(1);
  expect(logs.filter(line => line.includes("sends no thinking to count, so --min-thinking-tokens is not applied to it."))).toHaveLength(1);
  const asked = model.requests.filter(request => request.kind !== "probe").map(request => request.system.includes("tokens of thinking"));
  expect(asked[0]).toBe(true);
  expect(asked.slice(1)).not.toContain(true);
});

test("a model that still falls short after being told is dropped from the minimum: one retry, a note in the run, no more repeats", async () => {
  const { outcome, attempts, logs } = await run(50, () => ({ thinking: SHORT }));
  expect(outcome.status).toBe("completed");
  expect(attempts).toHaveLength(2);
  expect(outcome.state.minThinkingDropped).toEqual({ "(omp default)": 3 });
  expect(logs.filter(line => line.includes("thought for at most about 3 tokens, even after being told that 50 are required") && line.includes("no longer applied to this model in this run"))).toHaveLength(1);
});

test("a provider's own thinking count is used, and no minimum means no instruction and no retry", async () => {
  const counted = await run(500, () => ({ thinkingTokens: 900 }));
  expect(counted.attempts.map(attempt => attempt.thinkingTokens)).toEqual([900]);
  const off = await run(0, () => ({ thinking: SHORT }));
  expect(off.attempts).toHaveLength(1);
  expect(off.model.requests.some(request => request.system.includes("tokens of thinking"))).toBe(false);
});

test("omp's reported reasoning tokens are added up over the turn, and the setting rejects values that are not a count", async () => {
  const turn = (reasoningTokens: number, text: string) => JSON.stringify({
    type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { output: 2000, reasoningTokens }, content: [{ type: "text", text }] },
  });
  expect(ompResult([turn(300, "Looking"), turn(500, "Done")].join("\n"))).toEqual({ text: "Done\n", thinkingTokens: 800 });
  const settings = await testSettings();
  await rm(settings.out, { recursive: true, force: true });
  for (const minThinkingTokens of [-1, 2.5]) expect(() => validateSettings({ ...settings, minThinkingTokens })).toThrow("--min-thinking-tokens must be a whole number, 0 or more.");
});
