import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, loadSettings, resumeSettings } from "../src/settings.ts";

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

  test("on resume only the limits may change; a run from before models were saved may name one once", () => {
    expect(resumeSettings(DEFAULTS, { "max-calls": "120", parallel: "2", "time-limit": "3h" })).toMatchObject({ maxCalls: 120, parallel: 2, timeLimit: "3h" });
    expect(resumeSettings(DEFAULTS, { model: "anthropic/claude-opus-5-5" }).model).toBe("anthropic/claude-opus-5-5");
    expect(() => resumeSettings({ ...DEFAULTS, model: "first" }, { model: "other" })).toThrow(/Settings are locked/);
    // A newer run records its backend; with no model it used the backend's built-in default, which stays.
    expect(() => resumeSettings({ ...DEFAULTS, backend: "omp" }, { model: "other" })).toThrow(/Settings are locked/);
    expect(() => resumeSettings(DEFAULTS, { "judge-votes": "1" })).toThrow(/Settings are locked/);
    expect(resumeSettings({ ...DEFAULTS, model: "first" }, { "finish-model": "google/gemini-4-neon" }).finishModel).toBe("google/gemini-4-neon");
    expect(resumeSettings(DEFAULTS, { "max-prompt-chars": "600000" }).maxPromptChars).toBe(600_000);
  });

  test("a call limit too small to finish a run is refused", async () => {
    await expect(loadSettings({ "max-calls": "10" }, await mkdtemp(join(tmpdir(), "bruteforce-spec-")), await mkdtemp(join(tmpdir(), "bruteforce-spec-")))).rejects.toThrow(/maxCalls must be at least/);
  });
});
