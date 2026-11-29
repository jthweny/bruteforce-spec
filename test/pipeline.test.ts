import { describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FORMAT_RETRY } from "../src/caller.ts";
import type { ModelBackend } from "../src/contracts.ts";
import { addBlockers, UNMUTATE_MODEL } from "../src/pipeline.ts";
import { PERSONALITIES, PERSONALITY_ORDER } from "../src/prompts.ts";
import { createRun, drive } from "../src/run.ts";
import { loadSettings } from "../src/settings.ts";
import { APPEND_ONLY } from "../src/store.ts";
import { approach, approaches, block, callRecords, compress, critic, fakeRun, INTENT, pick, round, ScriptedModel, silentUi, testSettings, vote, type Handler } from "./helpers.ts";

const challenger = (name: string) => approach(name, { heading: "###" });
const failing: Handler = () => ({ exitCode: 1, stderr: "provider error" });
/** A first judge that ranks Plan `first`, then Plan `second`, then the rest by name. */
const rankFirst = (first: string, second: string): Handler => request => {
  const blocks = approaches(request.prompt);
  const score = (label: string) => blocks[label]!.includes(`Plan ${first}:`) ? 0 : blocks[label]!.includes(`Plan ${second}:`) ? 1 : 2;
  const ranking = Object.keys(blocks).sort((a, b) => score(a) - score(b) || blocks[a]!.localeCompare(blocks[b]!));
  return `## Reasons\n${ranking.map(label => `${label}: it serves the one site.`).join("\n")}\n## Parts worth keeping\nNone\n## Verdict\n${JSON.stringify({ ranking })}`;
};

describe("a full fake run", () => {
  test("the shortest run makes 37 stage calls and ends with a spec", async () => {
    const { folder, outcome, model } = await fakeRun();
    expect(outcome.status).toBe("completed");
    const stageCalls = outcome.state.calls.started.filter(id => !id.startsWith("probe-"));
    // One loopback and its vote, then three quiet rounds of six parallel requests with no notes to merge; without --no-hedge there is no un-mutate call.
    expect(stageCalls).toHaveLength(37);
    expect(stageCalls).toEqual(expect.arrayContaining(["intent", "seed-05", "judge-3", "loopback-seed-01", "loopback-seed-01-vote-j3", "angle-v1-critic-3", "r03-s6", "compress", "coverage", "review"]));
    expect(stageCalls).not.toContain("un-mutate");
    expect(model.requests.map(request => request.model)).not.toContain(UNMUTATE_MODEL);
    expect(await folder.readOptional("idea.original.md")).toBeUndefined();
    expect(outcome.state.report).not.toContain("Un-mutate:");
    expect(stageCalls.filter(id => id.endsWith("-merge"))).toEqual([]);
    expect(model.ids()).not.toContain("r04-s1");
    const spec = await readFile(folder.file("spec.md"), "utf8");
    expect(spec).toStartWith("## Where this differs from what you asked\nNothing.");
    expect(outcome.state.report).toContain("passed its angle check");
    expect(outcome.state.report).toContain("Loopback: champion v1 (seed-01) held against 1 contrarian approach.");
    expect(outcome.state.report).toContain("ended after 3 quiet rounds");
  });
});

describe("the un-mutate stage (--no-hedge)", () => {
  const idea = "Convert one website into a localhost connection.";

  test("gives the agent the edit tool on idea.md only and leaves context files untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-un-mutate-"));
    const context = join(dir, "notes.md");
    writeFileSync(context, "Colour is #223344. Nothing else changes.\n");
    const intents: string[] = [];
    const { folder, outcome, model } = await fakeRun({
      "un-mutate": request => {
        expect(request.tools).toBe("edit");
        expect(request.editFiles).toEqual(["idea.md"]);
        expect(request.system).toContain("Use the edit tool");
        expect(request.prompt).not.toContain("context/1-notes.md");
        writeFileSync(join(request.workDir!, "idea.md"), "A connection to one website over localhost.\n");
        return "## Done\nEdited idea.md.";
      },
      intent: request => { intents.push(request.prompt); return INTENT; },
    }, { context: [context], noHedge: true });
    const seed = await readFile(folder.file("idea.md"), "utf8");
    expect(seed).toBe("A connection to one website over localhost.\n");
    expect(intents[0]).toContain("A connection to one website over localhost.");
    expect(intents[0]).toContain("Colour is #223344. Nothing else changes.");
    expect(await readFile(folder.file("idea.original.md"), "utf8")).toBe(idea);
    expect(model.requests.find(request => request.id === "un-mutate")!.model).toBe(UNMUTATE_MODEL);
    expect(await readFile(folder.file("context/1-notes.md"), "utf8")).toBe("Colour is #223344. Nothing else changes.\n");
    expect(await folder.readOptional("context/1-notes.md.original")).toBeUndefined();
    expect(outcome.state.report).toContain("(edited)");
  });

  test("leaves files untouched when the agent decides no changes are needed", async () => {
    const intents: string[] = [];
    const { folder, outcome } = await fakeRun({
      "un-mutate": () => "## Done\nNo changes needed.",
      intent: request => { intents.push(request.prompt); return INTENT; },
    }, { noHedge: true });
    expect(await readFile(folder.file("idea.md"), "utf8")).toBe(idea);
    expect(await readFile(folder.file("idea.original.md"), "utf8")).toBe(idea);
    expect(intents[0]).toContain(idea);
    expect(outcome.state.report).toContain("(no changes needed)");
  });

  test("resets the staging folder before a fresh retry round after a failed attempt", async () => {
    const seen: string[] = [];
    const { folder } = await fakeRun({
      "un-mutate#1": request => {
        writeFileSync(join(request.workDir!, "idea.md"), "Corrupted partial edit");
        return { exitCode: 1, stderr: "provider error" };
      },
      "un-mutate#2": request => {
        seen.push(readFileSync(join(request.workDir!, "idea.md"), "utf8"));
        writeFileSync(join(request.workDir!, "idea.md"), "Clean edit on retry.\n");
        return "## Done\nEdited idea.md.";
      },
    }, { noHedge: true });
    expect(seen).toEqual([idea]);
    expect(await readFile(folder.file("idea.md"), "utf8")).toBe("Clean edit on retry.\n");
  });

  test("no other call, before or after it, sees any trace of the stage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-un-mutate-"));
    const context = join(dir, "README.md");
    writeFileSync(context, "# Tool\n## Un-mutate\nKeeps idea.original.md.\n## Use\n- Un-mutate, intent and the answer pause: questions come first.\n- Pass --no-hedge. Runs go in ./specs.\n");
    const { folder, outcome, model } = await fakeRun({ "un-mutate": () => "## Done\nNo changes needed." }, { context: [context], noHedge: true });
    expect(outcome.status).toBe("completed");
    const others = model.requests.filter(request => request.id !== "un-mutate");
    expect(others.length).toBeGreaterThan(20);
    for (const request of others) expect(`${request.system ?? ""}\n${request.prompt}`).not.toMatch(/un-?mutat|no[-_ ]?hedge|\.original|silkcompute/i);
    expect(others.find(request => request.id === "intent")!.prompt).toContain("Runs go in ./specs.");
    // The dashboard still shows it in decisions.md.
    expect(await readFile(folder.file("decisions.md"), "utf8")).toContain("### Un-mutate\n");
  });
});

describe("parallel rounds and the merge", () => {
  const mustNotes: Record<string, Handler> = { "r01-s1": () => round({ additions: ["- [must] Rewrite absolute links to the localhost address."] }), "r01-s4": () => round({ additions: ["- [should] Keep cookies scoped to the one site."] }) };

  test("a round sends every request at once, then one merge works the round's notes into the champion", async () => {
    // Round 1's requests answer only once all six are in flight, so a run that sent them one by one would never finish.
    const allStarted = Promise.withResolvers<void>();
    let started = 0;
    const inner = new ScriptedModel({ ...mustNotes, merge: () => approach("MERGED (N-001) (N-002)") });
    const backend: ModelBackend = {
      async callModel(request, onStart) {
        if (request.id.startsWith("r01-s")) {
          if (++started === 6) allStarted.resolve();
          await allStarted.promise;
        }
        return inner.callModel(request, onStart);
      },
    };
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const outcome = await drive(folder, { backend, ui: silentUi, retryDelayMs: 0 });
    expect(outcome.status).toBe("completed");
    expect(started).toBe(6);

    const ids = inner.ids();
    expect(ids.indexOf("r01-merge")).toBeGreaterThan(Math.max(...[1, 2, 3, 4, 5, 6].map(s => ids.indexOf(`r01-s${s}`))));
    const merge = inner.requests.find(request => request.id === "r01-merge")!;
    expect(block(merge.prompt, "notes")).toContain("N-001 [must]");
    expect(block(merge.prompt, "notes")).toContain("N-002 [should]");
    // Round 2 reviews the merged text, sees the notes as merged, and brings nothing new, so nothing is merged again.
    const round2 = inner.requests.find(request => request.id === "r02-s1")!;
    expect(block(round2.prompt, "champion")).toContain("Plan MERGED");
    expect(block(round2.prompt, "notes")).toContain("(merged into the champion)");
    expect(ids).not.toContain("r02-merge");

    expect(outcome.state.championVersion).toBe(1);
    expect(await readFile(folder.file("champion.md"), "utf8")).toContain("Plan MERGED");
    expect(await readFile(folder.file("merges/round-01.md"), "utf8")).toContain("Plan MERGED");
    expect(await readFile(folder.file("merges/round-01-before.md"), "utf8")).toStartWith("## Summary\nPlan P");
    expect(await readFile(folder.file("decisions.md"), "utf8")).toContain("Merged into the champion: N-001, N-002.");
  });

  test("a resumed run does not merge a round twice and remembers which notes are merged", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const stopping: Record<string, Handler> = { ...mustNotes, merge: () => { writeFileSync(folder.file("stop"), ""); return approach("MERGED"); } };
    const first = await drive(folder, { backend: new ScriptedModel(stopping), ui: silentUi, retryDelayMs: 0 });
    expect(first.status).toBe("stopped");

    const second = new ScriptedModel({});
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0 });
    expect(resumed.status).toBe("completed");
    expect(second.ids()).not.toContain("r01-merge");
    expect(block(second.requests.find(request => request.id === "r02-s1")!.prompt, "notes")).toContain("N-001 [must] (round 1, seed 1, missing requirements) Rewrite absolute links to the localhost address. (merged into the champion)");
    expect((await readFile(folder.file("decisions.md"), "utf8")).match(/Merged into the champion/g)).toHaveLength(1);
  });

  test("the round width follows the time limit unless it is set", async () => {
    const empty = () => mkdtemp(join(tmpdir(), "bruteforce-spec-"));
    const width = async (options: Record<string, unknown>) => {
      const settings = await loadSettings(options, await empty(), await empty());
      return [settings.seedsPerRound, settings.parallel, settings.maxCalls];
    };
    expect(await width({})).toEqual([6, 6, 100]);
    expect(await width({ "time-limit": "90m" })).toEqual([7, 7, 110]);
    expect(await width({ "time-limit": "8h" })).toEqual([10, 10, 140]);
    expect(await width({ "time-limit": "8h", "seeds-per-round": "3", parallel: "2" })).toEqual([3, 2, 70]);
    await expect(width({ "seeds-per-round": "11" })).rejects.toThrow(/At most 10/);
  });
});

describe("the blind vote", () => {
  const roundWithChallenger = { "r01-s1": () => round({ challenger: challenger("NEWCORE") }) };

  test("a challenger with 2 of 3 votes wins and is installed as champion v2", async () => {
    const { folder, outcome } = await fakeRun({ ...roundWithChallenger, "r01-s1-vote-j1": pick("NEWCORE"), "r01-s1-vote-j2": pick("NEWCORE"), "r01-s1-vote-j3": pick("P") });
    expect(outcome.state.championVersion).toBe(2);
    expect(await readFile(folder.file("champion.md"), "utf8")).toBe(await readFile(folder.file("challengers/r01-s1.md"), "utf8"));
    expect(await readFile(folder.file("champions/v1.md"), "utf8")).toContain("Plan P");
  });

  test("a challenger with 1 of 3 loses, and a failed vote counts for the champion", async () => {
    const { folder, outcome, model } = await fakeRun({ ...roundWithChallenger, "r01-s1-vote-j1": pick("NEWCORE"), "r01-s1-vote-j2": failing, "r01-s1-vote-j3": () => vote("none") });
    expect(outcome.state.championVersion).toBe(1);
    expect(model.ids().filter(id => id === "r01-s1-vote-j2")).toHaveLength(3);
    expect(await readFile(folder.file("rejected.md"), "utf8")).toContain("[challenger] r01-s1 lost the vote with 1 of 3");
    expect(await folder.exists("champions/v1.md")).toBe(false);
  });

  test("judges are never told which approach is the champion, and the order differs between judges", async () => {
    const { model } = await fakeRun({ ...roundWithChallenger, "r01-s1-vote-j1": pick("NEWCORE"), "r01-s1-vote-j2": pick("NEWCORE") });
    const prompts = model.requests.filter(request => request.id.startsWith("r01-s1-vote-")).map(request => request.prompt);
    expect(prompts).toHaveLength(3);
    for (const prompt of prompts) expect(prompt).not.toMatch(/champion|incumbent|seed-\d|r\d\d-s\d/i);
    const firstSlot = prompts.map(prompt => approaches(prompt).A!.includes("NEWCORE"));
    expect(new Set(firstSlot).size).toBe(2);
  });
});

describe("the first judge", () => {
  test("a tie in rank totals goes to one head-to-head vote", async () => {
    const { folder, outcome, model } = await fakeRun({ "judge-1": rankFirst("P1", "P2"), "judge-2": rankFirst("P2", "P1"), "judge-3": failing, "tie-1-j1": pick("Plan P2"), "tie-1-j2": pick("Plan P2") });
    expect(model.ids().filter(id => id.startsWith("tie-1-"))).toHaveLength(3);
    expect(outcome.state.championVersion).toBe(1);
    expect(await readFile(folder.file("champion.md"), "utf8")).toContain("Plan P2:");
    expect(await readFile(folder.file("rejected.md"), "utf8")).toContain("seed-01 lost the first judge with rank total 3 against 3 for seed-02");
  });
});

describe("personalities", () => {
  test("each blind seed, round request and critic thinks differently; judges stay neutral", async () => {
    const { model } = await fakeRun({}, { loopbackTop: 0 });
    const personalityOf = (prompt: string) => /^Your personality: (.+?) It shapes how you think/m.exec(prompt)?.[1];
    // Parallel calls reach the model in any order; read them by id.
    const byId = (prefix: string) => model.requests.filter(request => request.id.startsWith(prefix)).sort((a, b) => a.id.localeCompare(b.id)).map(request => personalityOf(request.prompt));
    expect(byId("seed-")).toEqual(PERSONALITY_ORDER.slice(0, 5).map(name => PERSONALITIES[name]));
    const round1 = byId("r01-s");
    expect(new Set(round1).size).toBe(6);
    // Round 2 sends the same six focuses with other personalities.
    const round2 = byId("r02-s");
    expect(round2.every((personality, s) => personality !== round1[s])).toBe(true);
    const critics = model.requests.filter(request => request.kind === "critic").map(request => personalityOf(request.prompt));
    expect(new Set(critics).size).toBe(3);
    for (const request of model.requests.filter(request => ["ranking", "vote", "merge", "compress", "coverage", "review", "intent"].includes(request.kind))) {
      expect(request.prompt).not.toContain("Your personality:");
    }
  });
});

describe("the loopback", () => {
  test("the winning seed is asked back on its own model and personality, and its contrarian can take the champion", async () => {
    const { folder, outcome, model } = await fakeRun({
      ranking: rankFirst("P3", "P1"),
      "loopback-seed-03-vote-j1": pick("CONTRA"), "loopback-seed-03-vote-j2": pick("CONTRA"), "loopback-seed-03-vote-j3": pick("P3"),
    }, { seedModels: ["m1", "m2", "m3"] });
    const asked = model.requests.filter(request => request.kind === "loopback");
    expect(asked.map(request => request.id)).toEqual(["loopback-seed-03"]);
    const request = asked[0]!;
    expect(request.model).toBe("m3");
    expect(model.requests.find(item => item.id === "seed-03")!.model).toBe("m3");
    expect(request.prompt).toContain("Blind judges ranked it #1.");
    expect(block(request.prompt, "your-approach")).toContain("Plan P3:");
    expect(block(request.prompt, "judge-feedback")).toContain("judge 1: your approach: it serves the one site.");
    expect(request.prompt).toContain(PERSONALITIES[PERSONALITY_ORDER[2]!]);
    expect(outcome.state.championVersion).toBe(2);
    expect(await readFile(folder.file("champion.md"), "utf8")).toContain("Plan CONTRA");
    expect(await readFile(folder.file("loopbacks/seed-03.md"), "utf8")).toContain("## Potential issues");
    expect(outcome.state.report).toContain("Loopback: champion v1 (seed-03) was replaced by v2 (loopback-seed-03).");
    // The new champion gets its own angle check; the replaced v1 never needs one.
    expect(model.ids()).toContain("angle-v2-critic-1");
    expect(model.ids()).not.toContain("angle-v1-critic-1");
  });

  test("--loopback-top asks back that share of the seeds, best first", async () => {
    const { model } = await fakeRun({ ranking: rankFirst("P4", "P2") }, { loopbackTop: 40 });
    expect(model.ids().filter(id => /^loopback-seed-\d+$/.test(id))).toEqual(["loopback-seed-04", "loopback-seed-02"]);
    expect(model.requests.find(request => request.id === "loopback-seed-02")!.prompt).toContain("Blind judges ranked it #2.");
  });

  test("0 turns it off, and runs made before it existed never get one", async () => {
    const off = await fakeRun({}, { loopbackTop: 0 });
    expect(off.model.ids().some(id => id.startsWith("loopback-"))).toBe(false);
    expect(off.outcome.state.report).toContain("Loopback: off (--loopback-top 0).");
    const older = await fakeRun({}, { loopbackTop: undefined });
    expect(older.model.ids().some(id => id.startsWith("loopback-"))).toBe(false);
    expect(older.outcome.state.report).not.toContain("Loopback:");
  });
});

describe("the angle check", () => {
  test("every new champion gets exactly one check, and critics that hold never change it", async () => {
    const { outcome, model } = await fakeRun({ "r01-s1": () => round({ challenger: challenger("NEWCORE") }), "r01-s1-vote-j1": pick("NEWCORE"), "r01-s1-vote-j2": pick("NEWCORE") });
    const critics = model.ids().filter(id => id.startsWith("angle-"));
    expect(critics.sort()).toEqual(["angle-v1-critic-1", "angle-v1-critic-2", "angle-v1-critic-3", "angle-v2-critic-1", "angle-v2-critic-2", "angle-v2-critic-3"]);
    expect(outcome.state.championVersion).toBe(2);
    expect(outcome.state.report).toContain("The final champion passed its angle check.");
  });

  test("the limit stops further checks and the report says so", async () => {
    const { outcome, model } = await fakeRun({ "r01-s1": () => round({ challenger: challenger("NEWCORE") }), "r01-s1-vote-j1": pick("NEWCORE"), "r01-s1-vote-j2": pick("NEWCORE") }, { maxAngleChecks: 1 });
    expect(model.ids().filter(id => id.startsWith("angle-v2"))).toEqual([]);
    expect(outcome.state.report).toContain("not angle-checked: the limit of 1 checks was reached");
  });

  test("a critic's challenger goes through the same blind vote", async () => {
    const { folder, outcome, model } = await fakeRun({
      "angle-v1-critic-2": () => critic(challenger("ANGLE")),
      "angle-v1-critic-2-vote-j1": pick("ANGLE"), "angle-v1-critic-2-vote-j2": pick("ANGLE"), "angle-v1-critic-2-vote-j3": pick("P"),
    });
    const votes = model.requests.filter(request => request.id.startsWith("angle-v1-critic-2-vote-"));
    expect(votes).toHaveLength(3);
    for (const request of votes) expect(request.prompt).not.toMatch(/champion|incumbent|critic/i);
    expect(outcome.state.championVersion).toBe(2);
    expect(await readFile(folder.file("champion.md"), "utf8")).toContain("Plan ANGLE");
    expect(model.ids()).toContain("angle-v2-critic-1");
  });
});

describe("format checks", () => {
  test("an approach with no Build effort heading fails the format check", async () => {
    const { folder, outcome, model } = await fakeRun({ "seed-02": () => approach("NOEFFORT", { effort: false }) });
    expect(outcome.status).toBe("completed");
    expect(model.ids().filter(id => id === "seed-02")).toHaveLength(6);
    const record = (await callRecords(folder)).find(item => item.id === "seed-02");
    expect(record?.status).toBe("failed");
  });

  test("a badly formatted answer gets one retry, then the call fails", async () => {
    const { outcome, model } = await fakeRun({ intent: () => "Sure! Here is what you want." });
    expect(outcome.status).toBe("failed");
    const intents = model.requests.filter(request => request.id === "intent");
    expect(intents).toHaveLength(6);
    expect(intents.map(request => request.prompt.includes(FORMAT_RETRY))).toEqual([false, true, false, true, false, true]);
    expect(intents[1]!.prompt).toContain("<previous-answer>\nSure! Here is what you want.\n</previous-answer>");
  });

  test("a format retry that comes back right is used", async () => {
    const { outcome, model } = await fakeRun({ "intent#1": () => "No headings here." });
    expect(outcome.status).toBe("completed");
    expect(model.ids().filter(id => id === "intent")).toHaveLength(2);
  });
});

describe("stop rule and limits", () => {
  test("round 10 ends stage 4 when rounds never go quiet", async () => {
    let n = 0;
    const { outcome, model } = await fakeRun({ round: () => round({ additions: [`- [must] Handle redirect case ${++n} for the one site.`] }) });
    expect(model.ids()).toContain("r10-s2");
    expect(model.ids()).not.toContain("r11-s1");
    expect(outcome.state.report).toContain("hit --max-rounds; the rounds never went quiet");
  });

  test("--max-calls keeps enough calls back to always finish with a spec", async () => {
    let n = 0;
    const { folder, outcome } = await fakeRun({ round: () => round({ additions: [`- [must] Handle redirect case ${++n} for the one site.`] }) }, { maxCalls: 30 });
    expect(outcome.status).toBe("completed");
    expect(outcome.state.calls.started.length).toBeLessThanOrEqual(30);
    expect(await folder.exists("spec.md")).toBe(true);
    expect(outcome.state.report).toContain("Stage 4 ended early");
  });

  test("--time-limit stops starting rounds in time to finish with a spec", async () => {
    // A mocked clock: every model call takes exactly 10 minutes, one at a time.
    let clock = Date.parse("2026-01-01T00:00:00Z");
    setSystemTime(clock);
    try {
      let n = 0;
      const inner = new ScriptedModel({ round: () => round({ additions: [`- [must] Handle redirect case ${++n} for the one site.`] }) });
      const backend: ModelBackend = { async callModel(request, onStart) { clock += 600_000; setSystemTime(clock); return inner.callModel(request, onStart); } };
      const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings({ timeLimit: "5h", parallel: 1 }));
      const outcome = await drive(folder, { backend, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");
      expect(await folder.exists("spec.md")).toBe(true);
      expect(outcome.state.report).toContain("to finish within --time-limit 5h");
      // 16 calls before stage 5 (two are model probes) take 160 min. A round (6 requests one at a time, then a merge: 70
      // min) starts only while it and the 4 finishing calls (40 min) fit in 300 min; round 2 then would not.
      expect(inner.ids()).toEqual(expect.arrayContaining(["r01-s6", "r01-merge"]));
      expect(inner.ids()).not.toContain("r02-s1");
      expect(outcome.state.activeMs).toBeLessThanOrEqual(5 * 3_600_000);
    } finally { setSystemTime(); }
  });
});

describe("thinking level", () => {
  test("falls back from max and every command carries the level saved in state.json", async () => {
    const { folder, outcome } = await fakeRun({ probe: request => request.thinking === "max" ? { exitCode: 1, stderr: "unsupported thinking level" } : "ready" });
    expect(outcome.state.thinking["(omp default)"]).toBe("xhigh");
    const done = (await callRecords(folder)).filter(record => record.status === "done");
    expect(done.length).toBeGreaterThan(20);
    for (const record of done) {
      for (const attempt of record.attempts) expect(attempt.command?.join(" ")).toContain("--thinking xhigh");
    }
  });
});

describe("notes, protection and resume", () => {
  const busy: Record<string, Handler> = {
    "judge-1": request => {
      const blocks = approaches(request.prompt);
      const labels = Object.keys(blocks).sort((a, b) => blocks[a]!.localeCompare(blocks[b]!));
      return `## Reasons\n${labels.map(label => `${label}: it works for the one site.`).join("\n")}\n## Parts worth keeping\n- ${labels[1]}: log every forwarded request to a file.\n## Verdict\n${JSON.stringify({ ranking: labels })}`;
    },
    "r01-s1": () => round({ additions: ["- [must] Rewrite absolute links to the localhost address.", "- [nice] Show a status page."] }),
    "r01-s2": () => round({ disputes: ["- N-001: logging every request leaks private data."], challenger: challenger("NEWCORE") }),
    "r01-s2-vote-j1": pick("NEWCORE"), "r01-s2-vote-j2": pick("NEWCORE"),
    sort: () => `## Verdict\n${JSON.stringify({ notes: [{ id: "N-001", status: "keep" }, { id: "N-002", status: "keep" }, { id: "N-003", status: "old", reason: "the new core has no status page" }] })}`,
    compress: request => compress(request, ["N-001"]),
  };

  test("every note ends up in the spec or in rejected.md with a reason", async () => {
    const { folder, outcome } = await fakeRun(busy);
    expect(outcome.status).toBe("completed");
    const notes = [...(await readFile(folder.file("notes.md"), "utf8")).matchAll(/^- (N-\d+) /gm)].map(match => match[1]!);
    expect(notes).toEqual(["N-001", "N-002", "N-003"]);
    const spec = await readFile(folder.file("spec.md"), "utf8");
    const rejected = await readFile(folder.file("rejected.md"), "utf8");
    for (const id of notes) expect(spec.includes(id) || new RegExp(`\\[note ${id}\\] \\S+`).test(rejected)).toBe(true);
    expect(rejected).toContain("[note N-003] belonged to the old approach");
    expect(rejected).toContain("[note N-001] dropped at compress: it conflicts");
    expect(await readFile(folder.file("notes.md"), "utf8")).toContain("- D-001 disputes N-001 (round 1, seed 2)");
  });

  test("champion.md only changes through a won vote", async () => {
    // "Plan P" names only the seeds (Plan P1..P5); a bare "P" also matches every approach's "Parts" heading.
    const { folder, outcome } = await fakeRun({ "r01-s1": () => round({ challenger: challenger("NEWCORE") }), "r02-s1": () => round({ challenger: challenger("OTHER") }), vote: pick("Plan P") });
    expect(outcome.state.championVersion).toBe(1);
    const champion = await readFile(folder.file("champion.md"), "utf8");
    const seedFiles = await Promise.all([1, 2, 3, 4, 5].map(n => readFile(folder.file(`seeds/seed-0${n}.md`), "utf8")));
    expect(seedFiles).toContain(champion);
    await expect(folder.write("champion.md", "overwrite")).rejects.toThrow(/dedicated writer/);
    await expect(folder.writeOnce("champion.md", "overwrite")).rejects.toThrow(/dedicated writer/);
  });

  test("a stopped run resumes without repeating a finished call, and logs stay append-only", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const stopping: Record<string, Handler> = {
      ...busy,
      "r01-s1": request => { writeFileSync(folder.file("stop"), ""); return busy["r01-s1"]!(request); },
    };
    const first = new ScriptedModel(stopping);
    const stopped = await drive(folder, { backend: first, ui: silentUi, retryDelayMs: 0 });
    expect(stopped.status).toBe("stopped");
    const before = Object.fromEntries(await Promise.all(APPEND_ONLY.map(async name => [name, await readFile(folder.file(name), "utf8")] as const)));
    const finishedBefore = new Set(stopped.state.calls.finished);
    expect(finishedBefore.has("r01-s1")).toBe(true);

    const second = new ScriptedModel(busy);
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0 });
    expect(resumed.status).toBe("completed");
    for (const id of second.ids()) expect(finishedBefore.has(id)).toBe(false);
    for (const name of APPEND_ONLY) expect((await readFile(folder.file(name), "utf8")).startsWith(before[name]!)).toBe(true);
    const all = [...first.ids(), ...second.ids()];
    expect(all.filter(id => id === "r01-s2")).toHaveLength(1);
  });
});

describe("changes to the idea and drift", () => {
  test("a big deviation in the champion is listed at the top with the literal version", async () => {
    const big = "- Change: serve any website, not just one\n- Why: one tool covers every site\n- Gain: no rebuild per site\n- Cost: more setup and a wider attack surface\n- Size: big\n- Literal: proxy only the one site you named";
    const { folder, outcome, model } = await fakeRun({ "seed-01": () => approach("P1", { deviations: big }) });
    const compressPrompt = model.requests.find(request => request.id === "compress")!.prompt;
    expect(compressPrompt).toContain("Big deviation V-001");
    expect(compressPrompt).toContain("Literal version: proxy only the one site you named");
    const spec = await readFile(folder.file("spec.md"), "utf8");
    expect(spec).toStartWith("## Your call");
    expect(spec).toContain("- V-001: accepted.");
    expect(outcome.state.report).toContain("V-001 [big] (seed-01) Change: serve any website, not just one");
  });

  test("after two champion changes, a former champion that wins the drift check goes under Your call", async () => {
    const { folder, outcome, model } = await fakeRun({
      "r01-s1": () => round({ challenger: challenger("NEWA") }), "r01-s1-vote-j1": pick("NEWA"), "r01-s1-vote-j2": pick("NEWA"),
      "r02-s1": () => round({ challenger: challenger("NEWB") }), "r02-s1-vote-j1": pick("NEWB"), "r02-s1-vote-j2": pick("NEWB"),
      "drift-v1-j1": pick("Plan P1"), "drift-v1-j2": pick("Plan P1"),
    });
    expect(outcome.state.championVersion).toBe(3);
    expect(model.ids().filter(id => id.startsWith("drift-")).sort()).toEqual(["drift-v1-j1", "drift-v1-j2", "drift-v1-j3", "drift-v2-j1", "drift-v2-j2", "drift-v2-j3"]);
    expect(block(model.requests.find(request => request.id === "compress")!.prompt, "your-call")).toContain("former champion v1 (seed-01");
    expect(await readFile(folder.file("spec.md"), "utf8")).toStartWith("## Your call");
    expect(outcome.state.report).toContain("1 former champions won");
  });
});

describe("the finish model", () => {
  test("runs compress, coverage and the review, and nothing before them", async () => {
    // Coverage must return every required ref; losing one makes the patch call run too.
    const coverage: Handler = request => `## Verdict\n${JSON.stringify({ items: (JSON.parse(block(request.prompt, "required-refs")!) as { ref: string }[]).map((item, i) => i ? { ref: item.ref, status: "in" } : { ref: item.ref, status: "lost", what: "the proxy" }) })}`;
    const { model } = await fakeRun({ coverage }, { model: "main", finishModel: "fin" });
    const byModel = (name: string) => [...new Set(model.requests.filter(request => request.model === name && request.kind !== "probe").map(request => request.kind))].sort();
    expect(byModel("fin")).toEqual(["compress", "coverage", "patch", "review"]);
    expect(byModel("main")).not.toContain("compress");
  });
});

describe("fresh review blockers", () => {
  test("are listed under Your call by the script", async () => {
    const { folder } = await fakeRun({ review: () => "## Findings\n- [blocker] The spec never says which port to use.\n- [minor] Name the config file." });
    const spec = await readFile(folder.file("spec.md"), "utf8");
    expect(spec).toStartWith("## Your call\n\n### Blockers from the fresh review");
    expect(spec).toContain("- The spec never says which port to use.");
    expect(spec).not.toContain("Name the config file.");
  });

  test("join an existing Your call section", () => {
    const spec = "## Your call\nPick a version.\n## Where this differs from what you asked\nNothing.";
    expect(addBlockers(spec, [{ severity: "blocker", text: "No port." }])).toBe("## Your call\nPick a version.\n\n### Blockers from the fresh review\n\nA fresh reader with no background found these. Decide each one before building. Details are in review.md.\n\n- No port.\n\n## Where this differs from what you asked\nNothing.");
  });
});
