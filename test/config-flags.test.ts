import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvolutionLoop } from "../src/loop.ts";
import { RunFolder } from "../src/store.ts";
import { planBuildWaves } from "../src/worktree-builder.ts";
import { DEFAULTS, loadSettings, normalizeOptions } from "../src/settings.ts";
import { SETTING_FLAGS } from "../src/flags.ts";
describe("settings", () => {
  test("quickSpec defaults to false and parses as a boolean flag", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-"));
    expect(DEFAULTS.quickSpec).toBe(false);
    const settings = await loadSettings({ "quick-spec": true }, dir, dir);
    expect(settings.quickSpec).toBe(true);
    const off = await loadSettings({ "quick-spec": false }, dir, dir);
    expect(off.quickSpec).toBe(false);
    expect(() => normalizeOptions({ "quick-spec": "yes" })).toThrow(/quick-spec must be true or false/);
    expect(SETTING_FLAGS.find(flag => flag.name === "quick-spec")?.help).toContain("quick-spec call");
  });

  test("explicit false settings are honored, not treated as absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bruteforce-spec-"));
    // A config file turning build on must not survive an explicit --build=false.
    await writeFile(join(dir, "bruteforce-spec.json"), JSON.stringify({ build: true, deepScan: true }));
    const settings = await loadSettings({ build: false, "deep-scan": false }, dir, dir);
    expect(settings.build).toBe(false);
    expect(settings.deepScan).toBe(false);
  });

  test("quick-spec can be turned off from a project config file too", async () => {
    const home = await mkdtemp(join(tmpdir(), "bruteforce-spec-home-"));
    const project = await mkdtemp(join(tmpdir(), "bruteforce-spec-project-"));
    await writeFile(join(home, "bruteforce-spec.json"), JSON.stringify({ quickSpec: true }));
    const fromHome = await loadSettings({}, project, home);
    expect(fromHome.quickSpec).toBe(true);
    const overridden = await loadSettings({ "quick-spec": false }, project, home);
    expect(overridden.quickSpec).toBe(false);
  });
});

describe("planBuildWaves", () => {
  test("keeps depended-on slices in earlier waves regardless of order", () => {
    const waves = planBuildWaves([
      { id: "b", title: "B", files: ["b.ts"], dependsOn: ["a"], instructions: "" },
      { id: "a", title: "A", files: ["a.ts"], dependsOn: [], instructions: "" },
    ]);
    expect(waves.map(w => w.map(s => s.id))).toEqual([["a"], ["b"]]);
  });

  test("an empty-files slice runs alone in its wave", () => {
    const waves = planBuildWaves([
      { id: "wide", title: "Wide", files: [], dependsOn: [], instructions: "" },
      { id: "narrow", title: "Narrow", files: ["n.ts"], dependsOn: [], instructions: "" },
    ]);
    expect(waves.map(w => w.map(s => s.id))).toEqual([["wide"], ["narrow"]]);
  });

  test("rejects dependency cycles", () => {
    expect(() => planBuildWaves([
      { id: "x", title: "X", files: ["x.ts"], dependsOn: ["y"], instructions: "" },
      { id: "y", title: "Y", files: ["y.ts"], dependsOn: ["x"], instructions: "" },
    ])).toThrow(/Dependency cycle/);
  });
});

describe("runEvolutionLoop settings defaults", () => {
  test("explicit false for deep-scan, sync-agents and build is honored, not overridden by loop defaults", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bf-loop-false-"));
    const out = await mkdtemp(join(tmpdir(), "bf-loop-false-out-"));
    try {
      const seen: string[] = [];
      await runEvolutionLoop({
        ideaArgs: ["improve the repo"],
        rawSettings: {
          out,
          "deep-scan": false,
          "sync-agents": false,
          build: false,
          "max-rounds": 0,
          "max-angle-checks": 0,
          "loopback-top": 0,
          "web-research-calls": 0,
          "no-ask": true,
          "no-review": true,
        },
        loops: 1,
        cwd,
        ui: { log() {}, stage() {}, emit() {} },
        json: false,
        driveIteration: async runDir => {
          const state = await new RunFolder(runDir).loadState();
          seen.push(
            `deepScan=${state.settings.deepScan}`,
            `syncAgents=${state.settings.syncAgents}`,
            `build=${state.settings.build}`,
            `propose=${state.settings.propose}`,
          );
          return { code: 0, paused: false };
        },
      });
      expect(seen).toEqual([
        "deepScan=false",
        "syncAgents=false",
        "build=false",
        "propose=true",
      ]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });

  test("loop defaults turn deep-scan, sync-agents and build on when unset", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bf-loop-defaults-"));
    const out = await mkdtemp(join(tmpdir(), "bf-loop-defaults-out-"));
    try {
      const seen: string[] = [];
      await runEvolutionLoop({
        ideaArgs: ["improve the repo"],
        rawSettings: { out, "max-rounds": 0, "max-angle-checks": 0, "loopback-top": 0, "web-research-calls": 0, "no-ask": true, "no-review": true },
        loops: 1,
        cwd,
        ui: { log() {}, stage() {}, emit() {} },
        json: false,
        driveIteration: async runDir => {
          const state = await new RunFolder(runDir).loadState();
          seen.push(`deepScan=${state.settings.deepScan}`, `syncAgents=${state.settings.syncAgents}`, `build=${state.settings.build}`);
          return { code: 0, paused: false };
        },
      });
      expect(seen).toEqual(["deepScan=true", "syncAgents=true", "build=true"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });
});
