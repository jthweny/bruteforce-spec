import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRun, drive } from "../src/run.ts";
import { DEFAULTS, resumeSettings } from "../src/settings.ts";
import { approach, block, fakeRun, round, ScriptedModel, silentUi, testSettings } from "./helpers.ts";

describe("recovery", () => {
  test("a round with no answered seed is not quiet and is retried on resume", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const failing = Object.fromEntries(Array.from({ length: DEFAULTS.seedsPerRound }, (_, s) => [`r01-s${s + 1}`, () => ({ exitCode: 1, stderr: "provider error" })]));
    const first = await drive(folder, { backend: new ScriptedModel(failing), ui: silentUi, retryDelayMs: 0 });
    expect(first.status).toBe("failed");
    expect(first.state.quietRounds).toBe(0);
    expect(await readFile(folder.file("decisions.md"), "utf8")).not.toContain("Round 1");

    const second = await drive(folder, { backend: new ScriptedModel({}), ui: silentUi, retryDelayMs: 0 });
    expect(second.status).toBe("completed");
    expect(await readFile(folder.file("decisions.md"), "utf8")).toContain("Round 1");
  });

  test("a resumed run keeps every earlier note id and never duplicates log entries", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    const stopping = {
      "r01-s1": () => { writeFileSync(folder.file("stop"), ""); return round({ additions: ["- [must] Rewrite absolute links to the localhost address."] }); },
    };
    const first = await drive(folder, { backend: new ScriptedModel(stopping), ui: silentUi, retryDelayMs: 0 });
    expect(first.status).toBe("stopped");
    const notesBefore = await readFile(folder.file("notes.md"), "utf8");
    const idsBefore = [...notesBefore.matchAll(/^- (N-\d+) /gm)].map(m => m[1]!);
    expect(new Set(idsBefore).size).toBe(idsBefore.length);

    const second = await drive(folder, { backend: new ScriptedModel({}), ui: silentUi, retryDelayMs: 0 });
    expect(second.status).toBe("completed");
    const notesAfter = await readFile(folder.file("notes.md"), "utf8");
    expect(notesAfter.startsWith(notesBefore)).toBe(true);
    const idsAfter = [...notesAfter.matchAll(/^- (N-\d+) /gm)].map(m => m[1]!);
    expect(new Set(idsAfter).size).toBe(idsAfter.length);
  });

  test("a round reserved just before a stop does not outlive a lower --max-rounds on resume", async () => {
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings());
    // The stop lands while round 1 is answering; round 1 commits, round 2 never sends a call.
    const first = await drive(folder, { backend: new ScriptedModel({ "r01-s1": () => { writeFileSync(folder.file("stop"), ""); return round(); } }), ui: silentUi, retryDelayMs: 0 });
    expect(first.status).toBe("stopped");
    // What an earlier build left behind: round 2's ids reserved, with no answer.
    const state = await folder.loadState();
    state.calls.started.push("r02-s1", "r02-s2");
    await folder.saveState(state);

    const second = new ScriptedModel({});
    const resumed = await drive(folder, { backend: second, ui: silentUi, retryDelayMs: 0, prepare: async loaded => { loaded.settings = resumeSettings(loaded.settings, { "max-rounds": "1" }); } });
    expect(resumed.status).toBe("completed");
    expect(second.ids()).not.toContain("r02-s1");
    expect(resumed.state.report).toContain("hit --max-rounds");
  });

  test("an unauthorized dropped champion step is lost and patched, not silently rejected", async () => {
    const { folder, outcome, model } = await fakeRun({
      coverage: request => {
        const refs = (JSON.parse(block(request.prompt, "required-refs") ?? "[]") as { ref: string }[]).map(item => item.ref);
        const target = refs.find(ref => ref.startsWith("champion:")) ?? refs[0]!;
        const items = refs.map(ref => ref === target ? { ref, status: "dropped", what: ref, reason: "the model left it out" } : { ref, status: "in" });
        return `## Verdict\n${JSON.stringify({ items })}`;
      },
    });
    expect(model.ids()).toContain("patch");
    expect(await readFile(folder.file("rejected.md"), "utf8")).not.toContain("[champion part]");
    expect(outcome.state.report).toContain("lost items were patched into the spec");
  });

  test("accepted deviations survive the coverage patch", async () => {
    const big = "- Change: serve any website, not just one\n- Why: one tool covers every site\n- Gain: no rebuild per site\n- Cost: more setup and a wider attack surface\n- Size: big\n- Literal: proxy only the one site you named";
    const { folder, model } = await fakeRun({
      "seed-01": () => approach("P1", { deviations: big }),
      coverage: request => {
        const refs = (JSON.parse(block(request.prompt, "required-refs") ?? "[]") as { ref: string }[]).map(item => item.ref);
        const target = refs.find(ref => ref.startsWith("champion:")) ?? refs[0]!;
        const items = refs.map(ref => ref === target ? { ref, status: "lost", what: ref, reason: "missing" } : { ref, status: "in" });
        return `## Verdict\n${JSON.stringify({ items })}`;
      },
    });
    expect(model.ids()).toContain("patch");
    const spec = await readFile(folder.file("spec.md"), "utf8");
    const differs = /## Where this differs from what you asked\s*\n([\s\S]*?)(?=^## )/m.exec(spec)?.[1] ?? "";
    expect(differs).toContain("V-001");
  });
  test("quota pause preserves a sibling answer before resume replays only the exhausted call", async () => {
    const settings = await testSettings({ maxRounds: 1 });
    const { folder } = await createRun(["recover a round after quota"], settings);
    const sibling = Promise.withResolvers<void>();
    const first = drive(folder, { backend: new ScriptedModel({
      "r01-s1": () => ({ exitCode: 1, stderr: "insufficient_quota: usage_limit_reached" }),
      "r01-s2": async () => { await sibling.promise; return round(); },
    }), ui: silentUi, retryDelayMs: 0 });
    await Bun.sleep(20);
    sibling.resolve();
    const interrupted = await first;
    expect(interrupted.status).toBe("paused");
    expect(interrupted.state.calls.finished).toContain("r01-s2");
    expect(interrupted.state.pause).toMatchObject({ reason: "quota", callId: "r01-s1" });
    const resumed = new ScriptedModel({});
    const recovered = await drive(folder, { backend: resumed, ui: silentUi, retryDelayMs: 0 });
    expect(recovered.status).toBe("completed");
    expect(resumed.ids().filter(id => id === "r01-s2")).toHaveLength(0);
  });

  test("missing provider credentials pause immediately without exhausting retries", async () => {
    const settings = await testSettings({ maxRounds: 1, finishModel: "anthropic/claude-opus-5-5" });
    const { folder } = await createRun(["recover after expired subscription"], settings);
    let attempts = 0;
    const paused = await drive(folder, { backend: new ScriptedModel({
      compress: () => {
        attempts++;
        return { exitCode: 1, stderr: "error: No API key found for anthropic." };
      },
    }), ui: silentUi, retryDelayMs: 0 });
    expect(paused.status).toBe("paused");
    expect(attempts).toBe(1);
    expect(paused.state.pause).toMatchObject({ reason: "quota", provider: "anthropic", model: "anthropic/claude-opus-5-5", callId: "compress" });
  });
});
