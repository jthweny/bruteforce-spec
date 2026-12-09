import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEBASE_MAP_END, CODEBASE_MAP_START, mergeAgentsDoc } from "../src/agents-map.ts";
import { ringTerminalBell } from "../src/bell.ts";
import { deleteWorktreeFile, editWorktreeFile, executeBuildToolCall, resolveWorktreeWritePath, writeWorktreeFile } from "../src/build-tools.ts";
import { serveDashboard } from "../src/dashboard/server.ts";
import type { FileText } from "../src/dashboard/app/hooks/useRunTexts.ts";
import { buildRunModel } from "../src/dashboard/app/lib/runModel.ts";
import { metaSchema, runDetailSchema } from "../src/dashboard/app/lib/schema.ts";
import { prepareCloneSandbox, runEvolutionLoop } from "../src/loop.ts";
import { WEBSITE_REFERENCE_FILE } from "../src/mimic-url.ts";
import { captureWebsiteReference, prepareWebsiteReference } from "../src/website-reference.ts";
import { createRun, drive, recordAnswers } from "../src/run.ts";
import { RunFolder } from "../src/store.ts";
import { appendTasteDecisions, loadTasteLedger, parseProposalAnswers, serializeProposalAnswers, type ProposalsArtifact, type TasteDecision } from "../src/taste.ts";
import { planBuildWaves } from "../src/worktree-builder.ts";
import { DEFAULT_HANDLERS, ScriptedModel, silentUi, testSettings } from "./helpers.ts";

const git = (args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> => {
  const { promise, resolve } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  execFile(
    "git",
    args,
    {
      cwd,
      env: {
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        ...process.env,
      },
    },
    (error, stdout, stderr) => {
      const code = error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0;
      resolve({ code, stdout, stderr });
    },
  );
  return promise;
};

const createTempGitRepo = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "bf-spec-git-repo-"));
  await git(["init"], dir);
  await writeFile(join(dir, "AGENTS.md"), "# Pinned Human Rules\n\n- Never delete user data.\n", "utf8");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src/index.ts"), "export const base = 1;\n", "utf8");
  await git(["add", "-A"], dir);
  await git(["commit", "-m", "initial commit"], dir);
  return dir;
};

describe("Deep Scout (AGENTS.md seeding & bounded merge)", () => {
  test("preserves human pinned rules while bounding repeated Codebase Map updates", () => {
    const original = "# Project Rules\n\n- Keep strict types.\n";
    const pass1 = mergeAgentsDoc(original, "### Map v1\n- `src/a.ts`");
    expect(pass1).toContain("# Project Rules\n\n- Keep strict types.");
    expect(pass1).toContain(CODEBASE_MAP_START);
    expect(pass1).toContain("### Map v1");
    expect(pass1).toContain(CODEBASE_MAP_END);

    const huge = `### Map v2\n${"- `src/item.ts` line of detail\n".repeat(400)}`;
    const pass2 = mergeAgentsDoc(pass1, huge, 600);
    expect(pass2).toContain("- Keep strict types.");
    expect(pass2).not.toContain("### Map v1");
    expect(pass2).toContain("### Map v2");
    const inside = pass2.slice(pass2.indexOf(CODEBASE_MAP_START), pass2.indexOf(CODEBASE_MAP_END));
    expect(inside.length).toBeLessThanOrEqual(700);
  });

  test("runs parallel personality scouts, syncs repo AGENTS.md safely, and feeds the map to seeds", async () => {
    const repoDir = await createTempGitRepo();
    try {
      const settings = await testSettings({
        deepScan: true,
        scoutSeeds: 3,
        syncAgents: true,
        maxRounds: 0,
        maxAngleChecks: 0,
        loopbackTop: 0,
        webResearchCalls: 0,
        noReview: true,
      });
      const { folder } = await createRun(["Add health endpoint"], settings, new Date(), repoDir);
      const model = new ScriptedModel();
      const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");

      const scoutRequests = model.requests.filter(req => req.kind === "scout");
      expect(scoutRequests).toHaveLength(3);
      expect(new Set(scoutRequests.map(req => /Your personality: ([^\n]+)/.exec(req.prompt)?.[1])).size).toBe(3);
      expect(scoutRequests.every(req => req.thinking === "low")).toBe(true);

      const synced = await readFile(join(repoDir, "AGENTS.md"), "utf8");
      expect(synced).toContain("# Pinned Human Rules\n\n- Never delete user data.");
      expect(synced).toContain("### Core files");

      const seedPrompt = model.requests.find(req => req.kind === "seed")?.prompt ?? "";
      expect(seedPrompt).toContain("File: AGENTS.md");
      expect(seedPrompt).toContain("### Core files");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});

describe("Portfolio Propose, Taste Ledger, Shadow Calibration & Auto-Judge", () => {
  test("writes spec.md first, pauses once at spec review, logs 1-line reasons to taste.jsonl, and scopes build strictly to approved items", async () => {
    const repoDir = await createTempGitRepo();
    try {
      const priorEntries: TasteDecision[] = Array.from({ length: 5 }, (_, i) => ({
        runId: `prior-${i + 1}`,
        at: new Date().toISOString(),
        proposalId: `P-0${i + 1}`,
        title: `Prior item ${i + 1}`,
        summary: "Prior summary",
        size: "small",
        kind: i % 2 === 0 ? "simplification" : "addition",
        verdict: i < 2 ? "approve" : "reject",
        reason: i < 2 ? "Clean leverage" : "Unneeded surface area",
        source: "user",
      }));
      await appendTasteDecisions(repoDir, priorEntries);

      const settings = await testSettings({
        noAsk: false,
        propose: true,
        build: true,
        maxRounds: 0,
        maxAngleChecks: 0,
        loopbackTop: 0,
        webResearchCalls: 0,
        noReview: true,
      });
      const { folder } = await createRun(["Improve project"], settings, new Date(), repoDir);
      const model = new ScriptedModel({
        "build-slice-1": async req => {
          await writeWorktreeFile(req.workDir!, "src/small-1.ts", "export const small1 = true;\n");
          return DEFAULT_HANDLERS["build-slice"]!(req);
        },
      });

      // First drive: runs full spec pipeline FIRST, writes spec.md, extracts 15 items + shadow predictions, pauses once.
      const first = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(first.status).toBe("awaiting-answers");
      expect(await folder.exists("spec.md")).toBe(true);
      expect(await folder.exists("proposals.md")).toBe(true);
      const seedCountAtPause = model.requests.filter(req => req.kind === "seed").length;
      expect(seedCountAtPause).toBe(5);
      const pausedArtifact = JSON.parse(await folder.read("proposals.json")) as ProposalsArtifact;
      expect(pausedArtifact.proposals).toHaveLength(15);
      expect(pausedArtifact.proposals.filter(p => p.size === "small")).toHaveLength(5);
      expect(pausedArtifact.proposals.filter(p => p.size === "medium")).toHaveLength(5);
      expect(pausedArtifact.proposals.filter(p => p.size === "large")).toHaveLength(5);
      expect(pausedArtifact.shadowPredictions).toHaveLength(15);

      // Submit CLI-style approval for P-01 and rejection for P-02 with 1-line reasons.
      const state = await folder.loadState();
      await recordAnswers(
        folder,
        state,
        "P-01: approve - removes dead weight cleanly\nP-02: reject - out of scope for CLI",
      );

      // Second drive: does NOT re-run seeds/compress; passes ONLY approved P-01 scope into build-plan.
      const second = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(second.status).toBe("completed");
      expect(model.requests.filter(req => req.kind === "seed")).toHaveLength(seedCountAtPause);
      expect(second.state.proposalSummary?.approved).toEqual(["P-01"]);
      expect(second.state.proposalSummary?.rejected).toEqual(["P-02"]);
      expect(second.state.proposalSummary?.shadowMatch?.matched).toBe(15);

      const buildPlanPrompt = model.requests.find(req => req.kind === "build-plan")?.prompt ?? "";
      expect(buildPlanPrompt).toContain("P-01: Small improvement 1");
      expect(buildPlanPrompt).toContain("Spec passage for small improvement 1");
      expect(buildPlanPrompt).not.toContain("P-02: Small improvement 2");
      expect(buildPlanPrompt).not.toContain("P-11: Large capability 1");

      const ledgerAfter = await loadTasteLedger(repoDir);
      expect(ledgerAfter).toHaveLength(7);
      expect(ledgerAfter.slice(-2).map(e => `${e.proposalId}:${e.verdict}:${e.reason}`)).toEqual([
        "P-01:approve:removes dead weight cleanly",
        "P-02:reject:out of scope for CLI",
      ]);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("a website-only run crawls the site once, plans from that reference and lets build agents read the whole captured site", async () => {
    const repoDir = await createTempGitRepo();
    const mimicUrl = "https://museum.example/visit";
    const settings = await testSettings({ mimicUrl, quickSpec: true, propose: true, build: true, noAsk: false, noReview: true });
    try {
      const { folder } = await createRun([], settings, new Date(), repoDir, (config, root) => prepareWebsiteReference(config, root,
        url => captureWebsiteReference(url, async () => ({
          url, contentType: "text/html", text: "<main><h1>Coastal pottery collection</h1><button>Reserve a visit</button></main>",
        })),
      ));
      expect(await folder.read(WEBSITE_REFERENCE_FILE)).toContain("Coastal pottery collection");
      let crawls = 0;
      const crawl = async (_settings: unknown, firstPage: string) => {
        crawls++;
        return {
          reference: `${firstPage}\n### /hours — Opening hours\n`, summary: "Captured 2 pages from https://museum.example.",
          files: [{ path: "source/src/Hours.tsx", text: "export const Hours = () => 'Open at nine';\n" }],
        };
      };
      let readByAgent = "";
      const model = new ScriptedModel({
        "build-slice": async req => {
          readByAgent = await executeBuildToolCall(req.workDir!, "read_file", { path: "site-reference/source/src/Hours.tsx" }, req.referenceDir);
          await writeWorktreeFile(req.workDir!, "src/feature.ts", "export const title = 'Coastal pottery collection';\n");
          return DEFAULT_HANDLERS["build-slice"]!(req);
        },
      });
      expect((await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0, crawl })).status).toBe("awaiting-answers");
      const snapshot = await folder.read(WEBSITE_REFERENCE_FILE);
      expect(snapshot).toContain("### /hours — Opening hours");
      expect(await folder.read("decisions.md")).toContain("### Site crawl\n\nCaptured 2 pages from https://museum.example.");
      expect(model.requests.find(req => req.kind === "quick-spec")?.prompt).toContain(snapshot);
      expect(model.requests.some(req => req.kind === "build-plan")).toBe(false);
      await recordAnswers(folder, await folder.loadState(), "P-01: approve - include the collection page");
      expect((await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0, crawl })).status).toBe("completed");
      expect(crawls).toBe(1);
      for (const kind of ["build-plan", "build-slice"]) expect(model.requests.find(req => req.kind === kind)?.prompt).toContain(snapshot);
      expect(model.requests.find(req => req.kind === "build-slice")?.prompt).toContain("The whole captured site is in site-reference/");
      expect(readByAgent).toContain("Open at nine");
      expect(await readFile(join(repoDir, "src/feature.ts"), "utf8")).toContain("Coastal pottery collection");
    } finally {
      await Promise.all([repoDir, settings.out].map(path => rm(path, { recursive: true, force: true })));
    }
  });

  test("a guide-only run uses signed-in behavior in planning and the approved build after the source file is removed", async () => {
    const repoDir = await createTempGitRepo();
    const mimicGuide = "owner-tour.md";
    const settings = await testSettings({
      mimicGuide, model: "fixture/model", noAsk: false, propose: true, build: true, noSearch: false,
      maxRounds: 0, loopbackTop: 0, maxAngleChecks: 1, webResearchMin: 1, webResearchCalls: 1, noReview: true,
    });
    const observation = "Owners can revoke a key; members see its name and status but cannot revoke it.";
    try {
      await writeFile(join(repoDir, mimicGuide), observation);
      const { folder } = await createRun([], settings, new Date(), repoDir);
      await rm(join(repoDir, mimicGuide));
      const model = new ScriptedModel();
      const first = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(first.status).toBe("awaiting-answers");
      expect(model.requests.find(req => req.kind === "seed")?.prompt).toContain(observation);
      expect(model.requests.some(req => req.kind === "build-plan" || req.tools === "web")).toBe(false);
      await recordAnswers(folder, first.state, "P-01: approve - include the observed permission boundary");
      expect((await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 })).status).toBe("completed");
      for (const kind of ["build-plan", "build-slice"]) expect(model.requests.find(req => req.kind === kind)?.prompt).toContain(observation);
      expect(model.requests.some(req => req.tools === "web")).toBe(false);
    } finally {
      await Promise.all([repoDir, settings.out].map(path => rm(path, { recursive: true, force: true })));
    }
  });

  test("a sandbox loop reuses its untracked signed-in walkthrough from the launching project", async () => {
    const repoDir = await createTempGitRepo();
    const out = await mkdtemp(join(tmpdir(), "bf-guide-loop-"));
    const guide = "team-tour.md";
    const observation = "The gallery owner sees unpublished exhibits; visitors see published ones only.";
    const snapshots: string[] = [];
    try {
      await writeFile(join(repoDir, guide), observation);
      const code = await runEvolutionLoop({
        ideaArgs: [], cwd: repoDir, clone: true, loops: 2, json: false, ui: { log() {}, stage() {}, emit() {} },
        rawSettings: { out, model: "fixture/model", "mimic-guide": guide, "quick-spec": true, "deep-scan": false, "sync-agents": false, build: false, "auto-approve": "small", "max-approve": 1, "no-review": true },
        driveIteration: async (runDir, buildRoot, iteration) => {
          expect(buildRoot).not.toBe(repoDir);
          if (iteration === 1) await rm(join(repoDir, guide));
          const folder = new RunFolder(runDir);
          snapshots.push(await folder.read(WEBSITE_REFERENCE_FILE));
          const outcome = await drive(folder, { backend: new ScriptedModel(), ui: silentUi, retryDelayMs: 0 });
          return { code: outcome.status === "completed" ? 0 : 1, paused: false };
        },
      });
      expect(code).toBe(0);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]).toContain(observation);
      expect(snapshots[1]).toEqual(snapshots[0]);
    } finally { await Promise.all([repoDir, out].map(path => rm(path, { recursive: true, force: true }))); }
  });

  test("quickSpec skips blind seeds and rounds while still writing spec.md before auto-approval", async () => {
    const repoDir = await createTempGitRepo();
    try {
      const settings = await testSettings({
        quickSpec: true,
        propose: true,
        autoApprove: ["small"],
        maxApprove: 1,
        noReview: true,
      });
      const { folder } = await createRun(["Fast spec check"], settings, new Date(), repoDir);
      const model = new ScriptedModel();
      const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");
      expect(await folder.exists("spec.md")).toBe(true);
      expect(model.requests.some(req => req.kind === "quick-spec")).toBe(true);
      expect(model.requests.some(req => req.kind === "seed")).toBe(false);
      expect(outcome.state.proposalSummary?.approved).toEqual(["P-01"]);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("auto-approve enforces size cap (holding large items) and maxApprove per-run cap without pausing", async () => {
    const repoDir = await createTempGitRepo();
    try {
      const settings = await testSettings({
        noAsk: false,
        propose: true,
        autoApprove: ["small", "medium"],
        maxApprove: 2,
        maxRounds: 0,
        maxAngleChecks: 0,
        loopbackTop: 0,
        webResearchCalls: 0,
        noReview: true,
      });
      const { folder } = await createRun(["Overnight improvements"], settings, new Date(), repoDir);
      const model = new ScriptedModel({
        // Judge tries to approve 3 small/medium AND a large P-11; TypeScript guardrails must cap at 2 and defer P-11.
        "taste-judge": request => {
          const match = /Required proposal ids \(judge every id once\): ([^\n]+)/.exec(request.prompt);
          const ids = (match?.[1] ?? "").split(",").map(s => s.trim()).filter(Boolean);
          const decisions = ids.map(id => ({
            id,
            verdict: ["P-01", "P-06", "P-07", "P-11"].includes(id) ? "approve" : "defer",
            reason: "Selected by judge",
          }));
          return `## Reasoning\nPicked top candidates.\n## Verdict\n${JSON.stringify({ decisions })}`;
        },
      });
      const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");
      expect(outcome.state.proposalSummary?.approved).toEqual(["P-01", "P-06"]);
      expect(outcome.state.proposalSummary?.deferred).toContain("P-07");
      expect(outcome.state.proposalSummary?.deferred).toContain("P-11");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("parseProposalAnswers supports structured dashboard JSON and flags missing reasons", () => {
    const proposals = [
      { id: "P-01", size: "small" as const, kind: "simplification" as const, title: "A", summary: "S", specExcerpt: "E1", files: ["a.ts"], impact: "I", effort: "10m", risk: "Low" },
      { id: "P-02", size: "medium" as const, kind: "addition" as const, title: "B", summary: "S", specExcerpt: "E2", files: ["b.ts"], impact: "I", effort: "1h", risk: "Low" },
    ];
    const encoded = serializeProposalAnswers([
      { id: "P-01", verdict: "approve", reason: "" },
      { id: "P-02", verdict: "reject", reason: "Not needed" },
    ], "Keep types strict");
    const parsed = parseProposalAnswers(encoded, proposals);
    expect(parsed.missingReasons).toEqual(["P-01"]);
    expect(parsed.extraNotes).toBe("Keep types strict");
    expect(parsed.decisions).toEqual([
      { id: "P-01", verdict: "approve", reason: "" },
      { id: "P-02", verdict: "reject", reason: "Not needed" },
    ]);
  });
});

describe("Worktree Builder, Build Tools, Verification & Loop Sandbox", () => {
  test("planBuildWaves separates overlapping file touches and respects dependsOn", () => {
    const waves = planBuildWaves([
      { id: "s1", title: "Contracts", files: ["src/types.ts"], dependsOn: [], instructions: "Define types" },
      { id: "s2", title: "Feature A", files: ["src/a.ts", "src/shared.ts"], dependsOn: ["s1"], instructions: "Build A" },
      { id: "s3", title: "Feature B", files: ["src/b.ts", "src/shared.ts"], dependsOn: ["s1"], instructions: "Build B" },
      { id: "s4", title: "Feature C", files: ["src/c.ts"], dependsOn: ["s1"], instructions: "Build C" },
    ]);
    expect(waves.map(w => w.map(s => s.id))).toEqual([
      ["s1"],
      ["s2", "s4"],
      ["s3"],
    ]);
  });

  test("build-tools sandbox blocks path traversal and .git writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bf-build-tools-"));
    try {
      await expect(resolveWorktreeWritePath(dir, "../escape.ts")).rejects.toThrow(/traverse|escapes/);
      await expect(resolveWorktreeWritePath(dir, ".git/config")).rejects.toThrow(/\.git/);
      await writeWorktreeFile(dir, "src/hello.ts", "export const x = 1;\n");
      await editWorktreeFile(dir, { path: "src/hello.ts", old_text: "x = 1", new_text: "x = 2" });
      expect(await readFile(join(dir, "src/hello.ts"), "utf8")).toBe("export const x = 2;\n");
      await deleteWorktreeFile(dir, "src/hello.ts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("executes parallel git worktree slices, merges, runs verify + E2E, and fast-forwards repo", async () => {
    const repoDir = await createTempGitRepo();
    try {
      const settings = await testSettings({
        build: true,
        verifyCmd: "test -f src/slice-a.ts && test -f src/slice-b.ts",
        e2eCmd: "grep -q 'sliceB = 2' src/slice-b.ts",
        maxRounds: 0,
        maxAngleChecks: 0,
        loopbackTop: 0,
        webResearchCalls: 0,
        noReview: true,
      });
      const { folder } = await createRun(["Build two parallel modules"], settings, new Date(), repoDir);
      const model = new ScriptedModel({
        "build-plan": () => `## Summary\nTwo disjoint parallel slices.\n## Slices\n${JSON.stringify({
          slices: [
            { id: "slice-a", title: "Module A", files: ["src/slice-a.ts"], dependsOn: [], instructions: "Write slice A" },
            { id: "slice-b", title: "Module B", files: ["src/slice-b.ts"], dependsOn: [], instructions: "Write slice B" },
          ],
        })}`,
        "build-slice-a": async req => {
          await writeWorktreeFile(req.workDir!, "src/slice-a.ts", "export const sliceA = 1;\n");
          return DEFAULT_HANDLERS["build-slice"]!(req);
        },
        "build-slice-b": async req => {
          await writeWorktreeFile(req.workDir!, "src/slice-b.ts", "export const sliceB = 2;\n");
          return DEFAULT_HANDLERS["build-slice"]!(req);
        },
      });
      const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");
      expect(outcome.state.buildSummary).toMatchObject({
        slicesTotal: 2,
        mergedCount: 2,
        verified: true,
        appliedToRepo: true,
      });
      expect(await readFile(join(repoDir, "src/slice-a.ts"), "utf8")).toBe("export const sliceA = 1;\n");
      expect(await readFile(join(repoDir, "src/slice-b.ts"), "utf8")).toBe("export const sliceB = 2;\n");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("rolls back built changes cleanly when verification still fails after bounded repair", async () => {
    const repoDir = await createTempGitRepo();
    try {
      const beforeSha = (await git(["rev-parse", "HEAD"], repoDir)).stdout.trim();
      const settings = await testSettings({
        build: true,
        verifyCmd: "exit 1",
        maxRounds: 0,
        maxAngleChecks: 0,
        loopbackTop: 0,
        webResearchCalls: 0,
        noReview: true,
      });
      const { folder } = await createRun(["Broken build"], settings, new Date(), repoDir);
      const model = new ScriptedModel({
        "build-slice-1": async req => {
          await writeWorktreeFile(req.workDir!, "src/broken.ts", "broken();\n");
          return DEFAULT_HANDLERS["build-slice"]!(req);
        },
      });
      const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");
      expect(outcome.state.buildSummary?.verified).toBe(false);
      expect(outcome.state.buildSummary?.rolledBack).toBe(true);
      expect((await git(["rev-parse", "HEAD"], repoDir)).stdout.trim()).toBe(beforeSha);
      expect(model.ids()).toContain("build-verify-fix");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("prepareCloneSandbox and runEvolutionLoop isolate overnight runs and write overnight-report.md", async () => {
    const repoDir = await createTempGitRepo();
    const outDir = await mkdtemp(join(tmpdir(), "bf-loop-out-"));
    try {
      await appendTasteDecisions(repoDir, [{
        runId: "seed-run",
        at: new Date().toISOString(),
        proposalId: "P-99",
        title: "No telemetry",
        summary: "Add analytics",
        size: "small",
        kind: "addition",
        verdict: "reject",
        reason: "Offline privacy rule",
        source: "user",
      }]);

      const clone = await prepareCloneSandbox(repoDir, undefined, outDir);
      expect((await loadTasteLedger(clone.cloneDir)).map(e => e.proposalId)).toEqual(["P-99"]);

      const logs: string[] = [];
      const code = await runEvolutionLoop({
        ideaArgs: [],
        rawSettings: {
          out: outDir,
          "auto-approve": "small,medium",
          "max-approve": 1,
          "max-rounds": 0,
          "max-angle-checks": 0,
          "loopback-top": 0,
          "web-research-calls": 0,
          "no-review": true,
        },
        loops: 1,
        clone: join(outDir, "custom-clone"),
        cwd: repoDir,
        ui: { log: line => logs.push(line), stage() {}, emit() {} },
        json: false,
        driveIteration: async runDir => {
          const folder = new RunFolder(runDir);
          const model = new ScriptedModel({
            "build-slice-1": async req => {
              await writeWorktreeFile(req.workDir!, "src/loop-win.ts", "export const loopWin = true;\n");
              return DEFAULT_HANDLERS["build-slice"]!(req);
            },
          });
          const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
          return { code: outcome.status === "completed" ? 0 : 1, paused: outcome.status === "awaiting-answers" };
        },
      });

      expect(code).toBe(0);
      const digest = await readFile(join(outDir, "overnight-report.md"), "utf8");
      expect(digest).toContain("# Evolution Loop Digest");
      expect(digest).toContain("## Large proposals held for your review");
      expect(await readFile(join(outDir, "custom-clone/src/loop-win.ts"), "utf8")).toBe("export const loopWin = true;\n");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("bell helper and dashboard runModel support deep-scan, propose, and build blocks", async () => {
    const chunks: string[] = [];
    expect(ringTerminalBell({ enabled: true, json: false, stream: { isTTY: true, write: c => { chunks.push(c); return true; } } })).toBe(true);
    expect(ringTerminalBell({ enabled: false, json: false, stream: { isTTY: true, write: c => { chunks.push(c); return true; } } })).toBe(false);
    expect(ringTerminalBell({ enabled: true, json: true, stream: { isTTY: true, write: c => { chunks.push(c); return true; } } })).toBe(false);
    expect(chunks).toEqual(["\x07"]);

    const repoDir = await createTempGitRepo();
    try {
      const settings = await testSettings({
        deepScan: true,
        scoutSeeds: 2,
        propose: true,
        autoApprove: ["small"],
        maxApprove: 1,
        build: true,
        maxRounds: 0,
        maxAngleChecks: 0,
        loopbackTop: 0,
        webResearchCalls: 0,
        noReview: true,
      });
      const { folder } = await createRun(["Dashboard integration check"], settings, new Date(), repoDir);
      const model = new ScriptedModel({
        "build-slice-1": async req => {
          await writeWorktreeFile(req.workDir!, "src/dash-built.ts", "export const built = 1;\n");
          return DEFAULT_HANDLERS["build-slice"]!(req);
        },
      });
      const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
      expect(outcome.status).toBe("completed");

      const dashboard = await serveDashboard({ cwd: repoDir, out: settings.out, port: 0, version: "test" });
      try {
        const res = await fetch(`${dashboard.url}/api/runs/${encodeURIComponent(outcome.state.id)}`);
        const detail = runDetailSchema.parse(await res.json());
        expect(detail.proposals?.proposals).toHaveLength(15);
        expect(detail.unreadableCalls).toEqual([]);
        const metaRes = await fetch(`${dashboard.url}/api/meta`);
        const parsedMeta = metaSchema.parse(await metaRes.json());
        expect(parsedMeta.tasteCount).toBe(15);

        const texts = new Map<string, FileText>();
        for (const file of detail.files) {
          if (!/\.md$/.test(file.path)) continue;
          texts.set(file.path, { status: "ready", text: await readFile(folder.file(file.path), "utf8") });
        }
        const runModel = buildRunModel({ detail, texts });
        expect(runModel.misses).toEqual([]);
        expect(runModel.blocks.flatMap(b => b.calls.map(c => c.id)).sort()).toEqual(detail.calls.map(c => c.id).sort());
        expect(runModel.rail.map(r => r.block)).toEqual(["setup", "scout", "intent", "seeds", "angles", "rounds", "finish", "propose", "build"]);
      } finally {
        await dashboard.close();
      }
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
