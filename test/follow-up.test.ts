import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRun, drive, recordFollowUp, type FollowUpRequest } from "../src/run.ts";
import { block, fakeRun, round, ScriptedModel, silentUi, testSettings } from "./helpers.ts";

const keep = (request: Omit<FollowUpRequest, "explicit">): FollowUpRequest => ({ ...request, explicit: { maxCalls: false, timeLimit: false } });

describe("keeping a run going", () => {
  test("a follow-up on a finished run reopens the rounds, merges the feedback in and writes the spec again as pass 2", async () => {
    const { folder, outcome } = await fakeRun();
    expect(outcome.status).toBe("completed");
    const firstSpec = await readFile(folder.file("spec.md"), "utf8");
    const roundsBefore = outcome.state.round;

    const feedback = "Also serve the site's API under /api, with the same localhost address.";
    const second = new ScriptedModel({});
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0, prepare: async state => { await recordFollowUp(folder, state, keep({ text: feedback })); } });
    expect(resumed.status).toBe("completed");

    // The feedback is in the intent word for word, logged as a must note, and worked in by the first new round's merge.
    expect(await readFile(folder.file("intent.md"), "utf8")).toContain(`## From the user, follow-up 1\n\n${feedback}`);
    const notes = await readFile(folder.file("notes.md"), "utf8");
    const noteId = /^- (N-\d+) \[must\] \(follow-up 1 from the user\) Also serve/m.exec(notes)?.[1];
    expect(noteId).toBeDefined();
    const firstNewRound = `r${String(roundsBefore + 1).padStart(2, "0")}`;
    expect(second.ids()).toEqual(expect.arrayContaining([`${firstNewRound}-s1`, `${firstNewRound}-merge`]));
    expect(block(second.requests.find(request => request.id === `${firstNewRound}-merge`)!.prompt, "notes")).toContain(`${noteId} [must]`);
    expect(block(second.requests.find(request => request.id === `${firstNewRound}-s1`)!.prompt, "intent")).toContain(feedback);

    // A new finishing pass under new ids; the first pass is kept, never replayed.
    expect(second.ids()).toEqual(expect.arrayContaining(["compress-p2", "coverage-p2", "review-p2"]));
    expect(second.ids()).not.toContain("compress");
    expect(await readFile(folder.file("passes/pass-1/spec.md"), "utf8")).toBe(firstSpec);
    expect(await folder.exists("passes/pass-1/review.md")).toBe(true);
    expect(await readFile(folder.file("spec.md"), "utf8")).toContain(noteId!);
    expect(resumed.state.pass).toBe(2);
    expect(resumed.state.report).toContain("finishing pass 2");
    expect(await readFile(folder.file("decisions.md"), "utf8")).toContain("Follow-up 1");
  });

  test("more rounds alone give a quiet finished run exactly that many new rounds", async () => {
    const { folder, outcome } = await fakeRun();
    const last = outcome.state.round;
    const second = new ScriptedModel({});
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0, prepare: async state => { await recordFollowUp(folder, state, keep({ moreRounds: 2 })); } });
    expect(resumed.status).toBe("completed");
    const round = (n: number) => `r${String(n).padStart(2, "0")}-s1`;
    expect(second.ids()).toEqual(expect.arrayContaining([round(last + 1), round(last + 2)]));
    expect(second.ids()).not.toContain(round(last + 3));
    expect(resumed.state.settings.maxRounds).toBe(last + 2);
  });

  test("a follow-up on a stopped run is merged in by the next round without starting a new pass", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const first = await drive(folder, { backend: new ScriptedModel({ "r01-s1": () => { writeFileSync(folder.file("stop"), ""); return round(); } }), ui: silentUi, retryDelayMs: 0 });
    expect(first.status).toBe("stopped");

    const second = new ScriptedModel({});
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0, prepare: async state => { await recordFollowUp(folder, state, keep({ text: "Keep it working offline." })); } });
    expect(resumed.status).toBe("completed");
    expect(resumed.state.pass ?? 1).toBe(1);
    expect(second.ids()).toContain("compress");
    const merges = second.requests.filter(request => request.kind === "merge");
    expect(merges.some(request => (block(request.prompt, "notes") ?? "").includes("(follow-up 1 from the user) Keep it working offline."))).toBe(true);
  });

  test("a follow-up grows the call budget to fit its rounds, but keeps a limit the user set", async () => {
    const { folder, outcome } = await fakeRun();
    const state = structuredClone(outcome.state);
    const before = state.settings.maxCalls;
    await recordFollowUp(folder, state, keep({ moreRounds: 6 }));
    expect(state.settings.maxCalls).toBeGreaterThanOrEqual(state.calls.started.length + 6 * (state.settings.seedsPerRound + 1));
    expect(state.settings.maxCalls).toBeGreaterThan(before);

    const { folder: other, outcome: done } = await fakeRun();
    const kept = structuredClone(done.state);
    kept.settings.maxCalls = 50;
    await recordFollowUp(other, kept, { moreRounds: 6, explicit: { maxCalls: true, timeLimit: false } });
    expect(kept.settings.maxCalls).toBe(50);
  });

  test("a follow-up needs text or rounds, and waits for the intent answers", async () => {
    const { folder, outcome } = await fakeRun();
    await expect(recordFollowUp(folder, structuredClone(outcome.state), keep({ text: "  " }))).rejects.toThrow(/needs feedback text, more rounds/);
    const waiting = structuredClone(outcome.state);
    waiting.status = "awaiting-answers";
    await expect(recordFollowUp(folder, waiting, keep({ text: "more" }))).rejects.toThrow(/waiting for your decisions/);
  });

  test("a finishing call that failed on its format is asked again when the run is resumed", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const broken = await drive(folder, { backend: new ScriptedModel({ compress: () => "## Goal\nNot the spec format." }), ui: silentUi, retryDelayMs: 0 });
    expect(broken.status).toBe("failed");
    expect(broken.state.error).toContain("compress step failed");
    const second = new ScriptedModel({});
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0 });
    expect(resumed.status).toBe("completed");
    expect(second.ids()).toContain("compress");
  });
});
