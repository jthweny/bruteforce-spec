import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, UNMUTATE_MODEL, autoMaxCallsFor, loadSettings, minimumCalls, normalizeOptions, resumeSettings, validateSettings } from "../src/settings.ts";
import { mimicGuidePathProblem } from "../src/mimic-guide-input.ts";
import type { CallRecord } from "../src/caller.ts";
import { hasUnfinishedBuild, prepareResume, resumeView } from "../src/resume-plan.ts";
import { createRun } from "../src/run.ts";

describe("settings", () => {
  test("flags win over the project file, which wins over the home file", async () => {
    const home = await mkdtemp(join(tmpdir(), "bruteforce-spec-home-"));
    const project = await mkdtemp(join(tmpdir(), "bruteforce-spec-project-"));
    await writeFile(join(home, "bruteforce-spec.json"), JSON.stringify({ model: "home-model", maxRounds: 4, judgeModel: "home-judge" }));
    await writeFile(join(project, "bruteforce-spec.json"), JSON.stringify({ model: "project-model", maxRounds: 6, out: "plans" }));
    const settings = await loadSettings({ "max-rounds": "8" }, project, home);
    expect(settings).toMatchObject({ model: "project-model", judgeModel: "home-judge", maxRounds: 8, out: join(project, "plans") });
    expect(settings.blindSeeds).toBe(DEFAULTS.blindSeeds);
  });

  test("ignores inherited guides and keeps a configured URL only on starts without a guide", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-mimic-settings-"));
    try {
      const home = join(dir, "home");
      await mkdir(home);
      const configuredUrl = "https://museum.example/visit";
      await writeFile(join(home, "bruteforce-spec.json"), JSON.stringify({ mimicGuide: "invalid\nDO_NOT_ECHO", mimicUrl: configuredUrl }));
      await writeFile(join(dir, "bruteforce-loop.json"), JSON.stringify({ "mimic-guide": "notes/inherited.md" }));
      const ordinary = await loadSettings({ "no-search": false }, dir, home);
      expect(ordinary.mimicGuide).toBeUndefined();
      expect(ordinary).toMatchObject({ mimicUrl: configuredUrl, noSearch: false });
      const guide = await loadSettings({ "mimic-guide": "  notes/screens.md  ", "no-search": false }, dir, home);
      expect(guide).toMatchObject({ mimicGuide: "notes/screens.md", noSearch: true });
      expect(guide.mimicUrl).toBeUndefined();
      expect(guide.maxCalls).toBe(autoMaxCallsFor(guide, UNMUTATE_MODEL));
      expect(resumeSettings(guide, { parallel: 2 })).toMatchObject({ mimicGuide: "notes/screens.md", noSearch: true });
      const explicitUrl = "https://library.example/catalogue";
      const both = await loadSettings({ mimicUrl: explicitUrl, mimicGuide: "  notes/api.txt  ", noSearch: false }, dir, home);
      expect(both).toMatchObject({ mimicUrl: explicitUrl, mimicGuide: "notes/api.txt", noSearch: true });
      expect(validateSettings({ ...both, noSearch: false }).noSearch).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("rejects empty, non-file and inline guide inputs without including their values", () => {
    for (const value of ["", "  ", "../private.md", "/private/guide.txt", "guide.json", "guide.md\n", "Notes\nDO_NOT_ECHO.md", "https://example.test/DO_NOT_ECHO.md"]) {
      const problem = mimicGuidePathProblem(value);
      expect(problem).toBeDefined();
      expect(problem).not.toContain("DO_NOT_ECHO");
      expect(() => normalizeOptions({ mimicGuide: value })).toThrow(new Error(problem));
      expect(() => validateSettings({ ...DEFAULTS, mimicGuide: value })).toThrow(new Error(problem));
    }
    expect(() => normalizeOptions({ mimicGuide: ["DO_NOT_ECHO"] })).toThrow("--mimic-guide must be a project-relative .md or .txt file path.");
  });

  test("on resume only the limits may change; a run from before models were saved may name one once", () => {
    expect(resumeSettings(DEFAULTS, { "max-calls": "120", parallel: "2", "time-limit": "3h" })).toMatchObject({ maxCalls: 120, parallel: 2, timeLimit: "3h" });
    expect(resumeSettings(DEFAULTS, { model: "anthropic/claude-opus-5-5" }).model).toBe("anthropic/claude-opus-5-5");
    expect(() => resumeSettings({ ...DEFAULTS, model: "first" }, { model: "other" })).toThrow(/Settings are locked/);
    // A newer run records its backend; with no model it used the backend's built-in default, which stays.
    expect(() => resumeSettings({ ...DEFAULTS, backend: "omp" }, { model: "other" })).toThrow(/Settings are locked/);
    expect(() => resumeSettings(DEFAULTS, { "judge-votes": "1" })).toThrow(/Settings are locked/);
    expect(() => resumeSettings({ ...DEFAULTS, mimicUrl: "https://museum.example/" }, { "mimic-url": "https://library.example/" })).toThrow(/Settings are locked/);
    expect(() => resumeSettings({ ...DEFAULTS, mimicGuide: "notes/screens.md" }, { "mimic-guide": "notes/replacement.md" })).toThrow(/Settings are locked/);
    expect(resumeSettings({ ...DEFAULTS, model: "first" }, { "finish-model": "google/gemini-4-neon" }).finishModel).toBe("google/gemini-4-neon");
    expect(resumeSettings(DEFAULTS, { "max-prompt-chars": "600000" }).maxPromptChars).toBe(600_000);
  });

  test("a call limit too small to finish a run is refused", async () => {
    await expect(loadSettings({ "max-calls": "10" }, await mkdtemp(join(tmpdir(), "bruteforce-spec-")), await mkdtemp(join(tmpdir(), "bruteforce-spec-")))).rejects.toThrow(/maxCalls must be at least/);
  });

  test("web-research settings validate bounds and choices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-"));
    const settings = await loadSettings({ "web-research-min": "20", "web-research-calls": "3", "web-research-thinking": "medium" }, dir, dir);
    expect(settings).toMatchObject({ webResearchMin: 20, webResearchCalls: 3, webResearchThinking: "medium" });
    expect(DEFAULTS.webResearchMin).toBe(15);
    expect(DEFAULTS.webResearchThinking).toBe("low");
    await expect(loadSettings({ "web-research-min": "-1" }, dir, dir)).rejects.toThrow(/integer|negative/);
    await expect(loadSettings({ "web-research-thinking": "ultra" }, dir, dir)).rejects.toThrow(/webResearchThinking/);
    const zeroed = await loadSettings({ "loopback-top": "0", "web-research-calls": "0", "max-angle-checks": "0", "max-rounds": "0", "build-agents": "2" }, dir, dir);
    expect(zeroed).toMatchObject({ loopbackTop: 0, webResearchCalls: 0, maxAngleChecks: 0, maxRounds: 0, buildAgents: 2 });
    await expect(loadSettings({ "build-agents": "0" }, dir, dir)).rejects.toThrow(/buildAgents/);
    const perStage = await loadSettings({
      thinking: "high",
      "stage-thinking": "scout=medium,research=max",
      "stage-parallel": "research=4,rounds=3",
      "stage-models": "research=model-a|model-b,angles=model-c",
    }, dir, dir);
    expect(perStage.thinking).toBe("high");
    expect(perStage.stageThinking).toEqual({ scout: "medium", research: "max" });
    expect(perStage.stageParallel).toEqual({ research: 4, rounds: 3 });
    expect(perStage.stageModels).toEqual({ research: ["model-a", "model-b"], angles: ["model-c"] });
  });

  test("auto maxCalls scales above minimumCalls for 0-round, quick-spec, and multi-model runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-"));
    const zeroRoundsMultiModel = await loadSettings({
      "max-rounds": "0",
      "blind-seeds": "15",
      "auto-scan": true,
      "no-hedge": true,
      "stage-models": "scan=m1,intent=m2,seeds=m3|m4|m5,judges=m6,angles=m7,write=m8,review=m9",
    }, dir, dir);
    expect(zeroRoundsMultiModel.maxCalls).toBeGreaterThanOrEqual(minimumCalls(zeroRoundsMultiModel, UNMUTATE_MODEL));

    const quickSpecMultiModel = await loadSettings({
      "quick-spec": true,
      "deep-scan": true,
      "auto-scan": true,
      "no-hedge": true,
      memory: true,
      propose: true,
      build: true,
      "stage-models": "scan=m1,scout=m2|m3|m4|m5,memory=m6,intent=m7,write=m8,review=m9,propose=m10,build=m11|m12|m13|m14",
    }, dir, dir);
    expect(quickSpecMultiModel.maxCalls).toBeGreaterThanOrEqual(minimumCalls(quickSpecMultiModel, UNMUTATE_MODEL));

    const lowThinking = await loadSettings({
      "quick-spec": true,
      thinking: "low",
      "no-review": true,
      "stage-models": "seeds=unused-a|unused-b|unused-c,angles=unused-d",
      "max-calls": "2",
    }, dir, dir);
    expect(lowThinking.maxCalls).toBe(2);
  });

  test("resumeSettings raises maxCalls for a new finishModel unless --max-calls is set explicitly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-"));
    const base = await loadSettings({ "max-rounds": "0", "deep-scan": true, memory: true, build: true }, dir, dir);
    const tight = { ...base, maxCalls: minimumCalls(base, UNMUTATE_MODEL) };
    const resumed = resumeSettings(tight, { "finish-model": "other/model" });
    expect(resumed.maxCalls).toBeGreaterThanOrEqual(minimumCalls(resumed, UNMUTATE_MODEL));
    expect(() => resumeSettings(tight, { "finish-model": "other/model", "max-calls": String(tight.maxCalls) })).toThrow(/maxCalls must be at least/);
  });

  test("saved-model resume changes only upcoming stages", async () => {
    const { createRun } = await import("../src/run.ts");
    const { prepareResume, resumeView } = await import("../src/resume-plan.ts");
    const settings = await loadSettings({ "max-rounds": "2", "no-search": true, "max-angle-checks": "0", "no-review": true, "thinking": "low", "no-ask": true, build: true });
    const { state } = await createRun(["Resume model"], settings);
    const prior = { id: "ranking-1", kind: "ranking", model: "old", thinking: "high", tools: "none", status: "done", attempts: [] } as import("../src/caller.ts").CallRecord;
    expect(() => prepareResume(state, [prior], { "judge-model": "new" })).toThrow(/locked/);
    const planned = prepareResume(state, [prior], { "stage-models": "rounds=openai/gpt-new,build=anthropic/claude-new", "stage-thinking": "rounds=high", parallel: 1 });
    expect(planned.settings.stageModels.rounds).toEqual(["openai/gpt-new"]);
    expect(planned.settings.stageModels.build).toEqual(["anthropic/claude-new"]);
    expect(planned.settings.parallel).toBe(1);
    expect(planned.settings.maxCalls).toBeGreaterThanOrEqual(settings.maxCalls);
    expect(resumeView(state, [prior]).upcoming).toContain("rounds");
    expect(() => prepareResume(state, [prior], { "stage-models": "judges=another" })).toThrow(/locked/);
  });

  test("resume merges only upcoming stage fields and resets only their map entries", async () => {
    const { createRun } = await import("../src/run.ts");
    const { prepareResume } = await import("../src/resume-plan.ts");
    const settings = await loadSettings({ build: true, thinking: "low", "seed-models": "seed-a,seed-b", "verify-cmd": "bun test" });
    const { state } = await createRun(["Upcoming edits"], settings);
    state.settings.stageModels = { seeds: ["keep-seed"], judges: ["keep-judge"], rounds: ["keep-round"], write: ["old-write"] };
    state.settings.stageThinking = { judges: "high", write: "medium" };
    state.settings.stageParallel = { judges: 2, write: 3 };
    const judge = { id: "ranking-1", kind: "ranking", model: null, thinking: "low", tools: "none", status: "done", attempts: [] } as import("../src/caller.ts").CallRecord;
    const plain = prepareResume(state, [judge], { parallel: 1 });
    expect(plain.settings.stageModels).toEqual(state.settings.stageModels);
    expect(plain.settings.stageThinking).toEqual(state.settings.stageThinking);
    const change = prepareResume(state, [judge], { "--max-rounds": "4", "--stage-models": "write=new-model,rounds=other", "stage-thinking": "write=high", "stage-parallel": "write=2" });
    expect(change.settings.maxRounds).toBe(4);
    expect(change.settings.stageModels).toMatchObject({ seeds: ["keep-seed"], judges: ["keep-judge"], rounds: ["other"], write: ["new-model"] });
    expect(change.settings.stageThinking).toMatchObject({ judges: "high", write: "high" });
    const partialReset = prepareResume(state, [judge], { "stage-models": "rounds=,build=new-build", "stage-thinking": "write=", "stage-parallel": "write=" });
    expect(partialReset.settings.stageModels).toEqual({ seeds: ["keep-seed"], judges: ["keep-judge"], write: ["old-write"], build: ["new-build"] });
    expect(partialReset.settings.stageThinking).toEqual({ judges: "high" });
    expect(partialReset.settings.stageParallel).toEqual({ judges: 2 });
    expect(() => prepareResume(state, [judge], { "stage-models": "judges=,build=new-build" })).toThrow(/locked/);
    const clear = prepareResume(state, [judge], { "--stage-models": "", "--stage-thinking": "", "--stage-parallel": "", "seed-models": "", "verify-cmd": "" });
    expect(clear.settings.stageModels).toEqual({ seeds: ["keep-seed"], judges: ["keep-judge"] });
    expect(clear.settings.stageThinking).toEqual({ judges: "high" });
    expect(clear.settings.stageParallel).toEqual({ judges: 2 });
    expect(clear.settings.seedModels).toEqual([]);
    expect(clear.settings.verifyCmd).toBeUndefined();

    const zeroRoundState = structuredClone(state);
    zeroRoundState.settings.maxRounds = 0;
    const enabledRounds = prepareResume(zeroRoundState, [judge], { "max-rounds": 3, "stage-models": "rounds=reopened-model" });
    expect(enabledRounds.settings.maxRounds).toBe(3);
    expect(enabledRounds.settings.stageModels.rounds).toEqual(["reopened-model"]);

    const finishedState = structuredClone(state);
    finishedState.written.spec = 1;
    finishedState.written.effects.push("reached:compress", "reached:done");
    const reopened = prepareResume(finishedState, [judge], { "finish-model": "openai/pass2", "stage-models": "write=openai/pass2-writer" }, { keepGoing: true });
    expect(reopened.settings.finishModel).toBe("openai/pass2");
    expect(reopened.settings.stageModels.write).toEqual(["openai/pass2-writer"]);
    expect(() => prepareResume(finishedState, [judge], { "stage-models": "judges=forbidden" }, { keepGoing: true })).toThrow(/locked/);

    const done = { id: "loopback-a", kind: "loopback", model: null, thinking: "low", tools: "none", status: "done", attempts: [] } as import("../src/caller.ts").CallRecord;
    expect(() => prepareResume(state, [done], { "loopback-top": "" })).toThrow(/locked/);
  });

  test("unfinished build stays editable on resume and Keep going unlocks post-round stages", async () => {
    const settings = await loadSettings({ build: true, propose: true, thinking: "low", "finish-model": "anthropic/claude-opus-5-5" });
    const { state } = await createRun(["Retry unfinished build"], settings);
    state.status = "completed";
    state.stage = "done";
    state.written.spec = 1;
    state.proposalSummary = { total: 15, approved: ["P-01"], rejected: [], deferred: [] };
    state.written.effects.push("reached:intent", "reached:build", "proposals-decided", "reached:done");
    state.calls.failed.push("build-slice-2");
    const buildPlan: CallRecord = { id: "build-plan", kind: "build-plan", model: "anthropic/claude-opus-5-5", thinking: "low", tools: "none", status: "done", attempts: [] };

    expect(hasUnfinishedBuild(state)).toBe(true);
    const view = resumeView(state, [buildPlan]);
    expect(view.upcoming).toEqual(["build"]);
    const retried = prepareResume(state, [buildPlan], { "stage-models": "build=antigravity-cli/gemini-4-carbon", "finish-model": "antigravity-cli/gemini-4-carbon" });
    expect(retried.settings.stageModels.build).toEqual(["antigravity-cli/gemini-4-carbon"]);
    expect(retried.settings.finishModel).toBe("antigravity-cli/gemini-4-carbon");
    expect(() => prepareResume(state, [buildPlan], { "stage-models": "write=other" })).toThrow(/locked/);

    const completedState = structuredClone(state);
    completedState.calls.failed = [];
    completedState.written.effects.push("build-applied");
    expect(hasUnfinishedBuild(completedState)).toBe(false);
    expect(resumeView(completedState, [buildPlan]).upcoming).toContain("build");
    expect(resumeView(completedState, [buildPlan]).upcoming).toContain("write");
  });
});
