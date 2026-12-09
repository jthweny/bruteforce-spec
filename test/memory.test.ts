import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelBackend, ModelOutput, ModelRequest } from "../src/contracts.ts";
import { serveDashboard } from "../src/dashboard/server.ts";
import { finish, type CliUi } from "../src/execute.ts";
import {
  applyMemoryDiffOps,
  loadMemoryPrefs,
  loadMemoryStore,
  resolvePendingMemoryProposal,
  saveMemoryPrefs,
  saveMemoryStore,
  stagePendingMemoryProposal,
} from "../src/memory.ts";
import { buildEpisodeSegmentsFromTranscript, inspectHarnessSources, runHarnessMemoryScan } from "../src/memory-scan.ts";
import { createRun, drive, recordAnswers } from "../src/run.ts";
import { loadSettings } from "../src/settings.ts";

class ScriptedMemoryBackend implements ModelBackend {
  readonly seenKinds: string[] = [];

  constructor(private readonly respond: (req: ModelRequest) => string) {}

  async callModel(req: ModelRequest): Promise<ModelOutput> {
    this.seenKinds.push(req.kind);
    if (req.kind === "probe") {
      return { text: "ready", stderr: "", command: ["fake"], exitCode: 0, timedOut: false };
    }
    return {
      text: this.respond(req),
      stderr: "",
      command: ["fake"],
      exitCode: 0,
      timedOut: false,
    };
  }
}

const VALID_QUICK_SPEC = [
  "## Where this differs from what you asked",
  "None.",
  "## Goal",
  "Build a fast single-button toolbar.",
  "## The approach",
  "Use one button component.",
  "## Parts",
  "- Toolbar.tsx: renders the button.",
  "## How it works",
  "1. Render button.",
  "## Build order",
  "1. Create Toolbar.tsx.",
  "## Edge cases and failures",
  "- Disabled click ignored.",
  "## Out of scope",
  "None.",
  "## Risks and open questions",
  "None.",
  "## Approaches we rejected",
  "None.",
  "## Done means",
  "- Button renders cleanly.",
].join("\n");

describe("owner preference memory & harness scanner", () => {
  let tempRoot = "";
  let prevMemEnv: string | undefined;
  let prevHarnessEnv: string | undefined;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "bf-memory-test-"));
    prevMemEnv = process.env.BRUTEFORCE_SPEC_MEMORY_DIR;
    prevHarnessEnv = process.env.BRUTEFORCE_SPEC_HARNESS_SESSIONS_DIR;
    process.env.BRUTEFORCE_SPEC_MEMORY_DIR = join(tempRoot, "memory");
    process.env.BRUTEFORCE_SPEC_HARNESS_SESSIONS_DIR = join(tempRoot, "harnesses");
  });

  afterEach(async () => {
    if (prevMemEnv === undefined) delete process.env.BRUTEFORCE_SPEC_MEMORY_DIR;
    else process.env.BRUTEFORCE_SPEC_MEMORY_DIR = prevMemEnv;
    if (prevHarnessEnv === undefined) delete process.env.BRUTEFORCE_SPEC_HARNESS_SESSIONS_DIR;
    else process.env.BRUTEFORCE_SPEC_HARNESS_SESSIONS_DIR = prevHarnessEnv;
    await rm(tempRoot, { recursive: true, force: true });
  });

  test("seeds global categories, isolates per-project categories, and persists sticky Manual -> Auto review default", async () => {
    const repoA = join(tempRoot, "project-alpha");
    const repoB = join(tempRoot, "project-beta");
    const storeA = await loadMemoryStore(repoA);
    expect(storeA.categories.map(c => c.id)).toContain("general");
    expect(storeA.categories.map(c => c.id)).toContain("ui");
    expect(storeA.categories.map(c => c.id)).toContain("red-teaming");

    const storeB = await loadMemoryStore(repoB);
    const projectCats = storeB.categories.filter(c => c.kind === "project");
    expect(projectCats.length).toBe(2);
    expect(projectCats[0]!.id).not.toBe(projectCats[1]!.id);

    const initialPrefs = await loadMemoryPrefs();
    expect(initialPrefs.reviewMode).toBe("manual");
    await saveMemoryPrefs({ reviewMode: "auto" });
    expect((await loadMemoryPrefs()).reviewMode).toBe("auto");

    const added = applyMemoryDiffOps(
      storeB,
      [{ op: "add", category: "ui", afterText: "Keep baby-red and baby-green memory diffs inline.", reason: "Clarity" }],
      "manual",
      repoB,
    );
    expect(added.appliedCount).toBe(1);
    await saveMemoryStore(added.store, "test-add");
  });

  test("parallel harness scanner extracts follow-up adjustments and skips already-scanned bytes on [Rescan new]", async () => {
    const ompDir = join(tempRoot, "harnesses", "omp", "proj");
    const codexDir = join(tempRoot, "harnesses", "codex", "2026");
    await mkdir(ompDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    const ompSession = join(ompDir, "session-1.jsonl");
    await writeFile(
      ompSession,
      [
        JSON.stringify({ role: "user", content: "Build the settings view." }),
        JSON.stringify({ role: "assistant", content: "Added two separate buttons for New and Evolve." }),
        JSON.stringify({ role: "user", content: "Do not split into two buttons — compress them into one scannable page." }),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(codexDir, "rollout-1.jsonl"),
      [
        JSON.stringify({ role: "user", content: "Style dark mode." }),
        JSON.stringify({ role: "assistant", content: "Added dark: classes." }),
        JSON.stringify({ role: "user", content: "Never use dark: classes; bind theme tokens once in styles.css." }),
      ].join("\n") + "\n",
    );

    const sourcesBefore = await inspectHarnessSources();
    expect(sourcesBefore.find(s => s.harness === "omp")?.newFiles).toBe(1);
    expect(sourcesBefore.find(s => s.harness === "codex")?.newFiles).toBe(1);

    const backend = new ScriptedMemoryBackend(req => {
      if (req.kind === "memory-scan") {
        return [
          "## Summary",
          "Found follow-up adjustment preferences.",
          "## Candidates",
          JSON.stringify({
            candidates: [
              {
                category: "ui",
                scope: "global",
                rule: "Bind theme colors through CSS variables rather than per-component dark: utilities.",
                evidence: "Follow-up corrected dark: classes.",
              },
            ],
          }),
        ].join("\n");
      }
      return [
        "## Summary",
        "Deduplicated harness scan candidates into 1 new UI rule.",
        "## Operations",
        JSON.stringify({
          operations: [
            {
              op: "add",
              category: "ui",
              afterText: "Bind theme colors through CSS variables rather than per-component dark: utilities.",
              reason: "Prevents light/dark drift.",
            },
          ],
        }),
      ].join("\n");
    });

    const firstScan = await runHarnessMemoryScan({
      harnesses: ["omp", "codex"],
      mode: "new",
      reviewMode: "manual",
      parallel: 2,
      backend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(firstScan.phase).toBe("done");
    expect(firstScan.filesScanned).toBe(2);
    expect(firstScan.proposal?.operations.length).toBe(1);

    // Second [Rescan new] with no new turns should read 0 files and make 0 model calls.
    backend.seenKinds.length = 0;
    const secondNewScan = await runHarnessMemoryScan({
      harnesses: ["omp", "codex"],
      mode: "new",
      reviewMode: "manual",
      parallel: 2,
      backend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(secondNewScan.filesScanned).toBe(0);
    expect(backend.seenKinds).toEqual([]);

    // Appending a new follow-up turn to ompSession is picked up incrementally by [Rescan new].
    await appendFile(
      ompSession,
      `${JSON.stringify({ role: "user", content: "Also remove the overlapping native title tooltip on locked rows." })}\n`,
    );
    const incrementalScan = await runHarnessMemoryScan({
      harnesses: ["omp", "codex"],
      mode: "new",
      reviewMode: "auto",
      parallel: 2,
      backend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(incrementalScan.filesScanned).toBe(1);
    expect(incrementalScan.appliedCount).toBe(1);
  });

  test("pipeline pauses on memory contradiction when confirm is on, suppresses confirmed conflict, and stages Never again", async () => {
    const outDir = join(tempRoot, "specs");
    const settings = await loadSettings(
      {
        out: outDir,
        "quick-spec": true,
        "no-ask": true,
        "no-review": true,
        memory: true,
        "memory-check": "confirm",
        "memory-review": "manual",
        "never-again": true,
      },
      tempRoot,
      tempRoot,
    );

    const { folder, state } = await createRun(
      ["Split the workflow into two separate pages with duplicate buttons."],
      settings,
      new Date("2026-12-01T12:00:00Z"),
      tempRoot,
    );

    const backend = new ScriptedMemoryBackend(req => {
      switch (req.kind) {
        case "memory-check":
          return [
            "## Summary",
            "Prompt explicitly asks for two separate pages, which conflicts with M-004.",
            "## Contradictions",
            JSON.stringify({
              contradictions: [
                {
                  entryId: "M-004",
                  promptConflict: "Split the workflow into two separate pages",
                  reason: "M-004 prefers collating workflows onto one scannable page.",
                },
              ],
            }),
          ].join("\n");
        case "intent":
          return [
            "## What you asked for",
            "Split workflow into two pages.",
            "## What I think you are really after",
            "Clear separation.",
            "## Must keep",
            "- Two pages.",
            "## Assumptions",
            "- Web app.",
            "## Done means",
            "- Both pages work.",
            "## Questions",
            "None.",
          ].join("\n");
        case "quick-spec":
          return VALID_QUICK_SPEC;
        case "memory-curate":
          return [
            "## Summary",
            "Proposed project-specific preference from run.",
            "## Operations",
            JSON.stringify({
              operations: [
                {
                  op: "add",
                  category: "project",
                  afterText: "Keep multi-step onboarding wizard split across dedicated routes in this app.",
                  reason: "Scoped to this repository.",
                },
              ],
            }),
          ].join("\n");
        default:
          throw new Error(`Unexpected kind: ${req.kind}`);
      }
    });

    const ui = { log() {}, stage() {} };
    const firstPass = await drive(folder, { backend, ui, retryDelayMs: 0 });
    expect(firstPass.status).toBe("awaiting-answers");
    expect(firstPass.state.stage).toBe("memory");

    // Confirm suppressing M-004 so the user's prompt wins.
    const secondPass = await drive(folder, {
      backend,
      ui,
      retryDelayMs: 0,
      prepare: s => recordAnswers(folder, s, JSON.stringify({ suppressedEntryIds: ["M-004"] })),
    });
    expect(secondPass.status).toBe("completed");
    expect(secondPass.state.memorySummary?.suppressedCount).toBe(1);
    expect(secondPass.state.memorySummary?.curatedOpsCount).toBe(1);
    expect(secondPass.state.neverAgain?.asked).toBe(true);
    expect(secondPass.state.neverAgain?.status).toBe("proposed");

    const memContext = await folder.read("context/1-memory.md");
    expect(memContext).not.toContain("[M-004]");
    expect(memContext).toContain("[M-001]");

    const approved = await resolvePendingMemoryProposal(secondPass.state.memorySummary!.proposalId!, "approve", undefined, tempRoot);
    expect(approved.appliedCount).toBe(1);
  });

  test("dashboard /api/memory and /api/runs/:id/never-again endpoints serve diffs and sticky prefs", async () => {
    const outDir = join(tempRoot, "specs");
    await mkdir(outDir, { recursive: true });
    await stagePendingMemoryProposal({
      source: "prompt-morph",
      summary: "Test pending diff",
      operations: [{ op: "add", category: "general", afterText: "Prefer explicit return types.", reason: "Clarity" }],
    });

    const dashboard = await serveDashboard({ out: outDir, cwd: tempRoot, port: 0, version: "test" });
    try {
      const headers = { "content-type": "application/json", origin: dashboard.url };
      const memRes = await (await fetch(`${dashboard.url}/api/memory`)).json() as { pending: { id: string }[]; prefs: { reviewMode: string } };
      expect(memRes.pending.length).toBe(1);
      expect(memRes.prefs.reviewMode).toBe("manual");

      const prefRes = await (await fetch(`${dashboard.url}/api/memory/prefs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reviewMode: "auto" }),
      })).json() as { reviewMode: string };
      expect(prefRes.reviewMode).toBe("auto");

      const metaRes = await (await fetch(`${dashboard.url}/api/meta`)).json() as { memoryPrefs: { reviewMode: string } };
      expect(metaRes.memoryPrefs.reviewMode).toBe("auto");

      const approveRes = await (await fetch(`${dashboard.url}/api/memory/proposals/${memRes.pending[0]!.id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "approve" }),
      })).json() as { pending: unknown[]; store: { entries: { text: string }[] } };
      expect(approveRes.pending.length).toBe(0);
      expect(approveRes.store.entries.some(e => e.text === "Prefer explicit return types.")).toBe(true);
    } finally {
      await dashboard.close();
    }
  });

  test("episode windowing keeps segments small while attaching forward resolution turns so unclear mid-chat prompts include their final conclusion", () => {
    const rawJsonl = [
      { role: "user", content: "Turn 1: Let us rework the setup view." },
      { role: "assistant", content: "Opened setup files." },
      { role: "user", content: "Turn 2: Maybe put a second button for Evolve beside New?" },
      { role: "assistant", content: "Added two buttons: New and Evolve." },
      { role: "user", content: "Turn 3: Hmm let me look at the spacing." },
      { role: "assistant", content: "Adjusted padding." },
      { role: "user", content: "Turn 4: Still thinking about the header." },
      { role: "assistant", content: "Updated header." },
      { role: "user", content: "Turn 5: Actually no — two separate buttons is confusing. Collate everything into one New spec page and use templates instead." },
      { role: "assistant", content: "Replaced duplicate buttons with unified New spec + Templates." },
      { role: "user", content: "Turn 6: Much better, keep that single-page compression pattern." },
    ].map(line => JSON.stringify(line)).join("\n");

    const segments = buildEpisodeSegmentsFromTranscript("omp", "S1", "chat.jsonl", rawJsonl);
    expect(segments.length).toBe(2);
    // Segment 1 has primary turns #1-#4 AND carries the forward lookahead showing Turn 5 & Turn 6's reversal!
    expect(segments[0]!.text).toContain("Primary user turns #1–#4 of 6");
    expect(segments[0]!.text).toContain("LATER USER TURNS & FINAL RESOLUTION");
    expect(segments[0]!.text).toContain("Turn 5: Actually no — two separate buttons is confusing");
    expect(segments[0]!.text).toContain("Turn 6: Much better");
    // Segment 2 carries Turn #4 as preceding overlap context before Turns #5-#6!
    expect(segments[1]!.text).toContain("PRECEDING TURN #4 FOR CONTEXT ONLY");
    expect(segments[1]!.text).toContain("Primary user turns #5–#6 of 6");
  });

  test("memory contradiction pause finishes cleanly on CLI without ENOENT and bare resume applies default suppression", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "bf-mem-cli-repo-"));
    const outDir = await mkdtemp(join(tmpdir(), "bf-mem-cli-out-"));
    try {
      const settings = await loadSettings(
        {
          out: outDir,
          memory: true,
          "memory-check": "confirm",
          "no-ask": true,
          "quick-spec": true,
          "no-review": true,
          "no-bell": true,
        },
        repoDir,
        repoDir,
      );
      const { folder } = await createRun(["Use a separate modal for every control."], settings, new Date("2026-12-09T00:00:00Z"), repoDir);
      const backend = new ScriptedMemoryBackend(req => {
        if (req.kind === "memory-check") {
          return [
            "## Summary",
            "1 conflict found.",
            "## Contradictions",
            JSON.stringify({
              contradictions: [{ entryId: "M-001", promptConflict: "separate modal", reason: "Clashes with single-screen rule" }],
            }),
          ].join("\n");
        }
        return "";
      });
      const paused = await drive(folder, { backend, ui: { log() {}, stage() {} }, retryDelayMs: 0 });
      expect(paused.status).toBe("awaiting-answers");
      expect(paused.state.stage).toBe("memory");

      const emitted: Record<string, unknown>[] = [];
      const ui: CliUi = { log() {}, stage() {}, emit: event => emitted.push(event) };
      expect(await finish(folder, paused, ui, true)).toBe(0);
      expect(emitted).toContainEqual({ event: "paused", run: folder.dir, memoryCheck: folder.file("memory-check.json") });

      // Bare resume (answers === undefined) while awaiting-answers suppresses the listed contradiction and unlocks memoryAnswers.
      const loaded = await folder.loadState();
      await recordAnswers(folder, loaded, undefined);
      expect(loaded.written.memoryAnswers).toBe(true);
      const updated = JSON.parse(await folder.read("memory-check.json")) as { suppressedEntryIds?: string[]; confirmedBy?: string };
      expect(updated.suppressedEntryIds).toEqual(["M-001"]);
      expect(updated.confirmedBy).toBe("user");
    } finally {
      await rm(repoDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });
  test("loadMemoryStore backs up corrupt store.json into snapshots/ and rethrows non-ENOENT I/O errors", async () => {
    const memDir = process.env.BRUTEFORCE_SPEC_MEMORY_DIR!;
    await mkdir(memDir, { recursive: true });
    const storePath = join(memDir, "store.json");
    const corruptPayload = "{\"version\":1,\"entries\":[BROKEN";
    await writeFile(storePath, corruptPayload, "utf8");

    const recovered = await loadMemoryStore(tempRoot);
    expect(recovered.version).toBe(1);
    expect(recovered.entries.length).toBeGreaterThan(0);

    const backups = (await readdir(join(memDir, "snapshots"))).filter(name => name.startsWith("corrupt-") && name.endsWith("-store.json"));
    expect(backups.length).toBe(1);
    expect(await readFile(join(memDir, "snapshots", backups[0]!), "utf8")).toBe(corruptPayload);

    // Non-ENOENT I/O error (EISDIR) must rethrow instead of silently wiping store.json.
    const ioMemDir = join(tempRoot, "memory-io-err");
    await mkdir(join(ioMemDir, "store.json"), { recursive: true });
    await expect(
      loadMemoryStore(tempRoot, { ...process.env, BRUTEFORCE_SPEC_MEMORY_DIR: ioMemDir }),
    ).rejects.toThrow();
  });

  test("harness scan fails on total chunk failure, defers watermarks past curate, and only watermarks files whose chunks all succeeded", async () => {
    const ompDir = join(tempRoot, "harnesses", "omp", "proj");
    await mkdir(ompDir, { recursive: true });
    const sessionA = join(ompDir, "session-a.jsonl");
    const sessionB = join(ompDir, "session-b.jsonl");
    // Pad prompts so sessionA and sessionB pack into separate >8.5k-char chunks.
    const makeLargeSession = (tag: string): string =>
      Array.from({ length: 8 }, (_, i) => [
        JSON.stringify({ role: "user", content: `${tag} turn ${i + 1}: ${"x".repeat(1_200)} keep design concise.` }),
        JSON.stringify({ role: "assistant", content: `Acknowledged ${tag} turn ${i + 1}.` }),
      ]).flat().join("\n") + "\n";
    await writeFile(sessionA, makeLargeSession("FILE_ALPHA"), "utf8");
    await writeFile(sessionB, makeLargeSession("FILE_BETA"), "utf8");

    // 1. All chunks fail -> phase: "failed", clear error, no watermarks saved.
    const allFailBackend: ModelBackend = {
      async callModel(): Promise<ModelOutput> {
        return { text: "", stderr: "rate limit 429", command: ["fake"], exitCode: 1, timedOut: false };
      },
    };
    const failedScan = await runHarnessMemoryScan({
      harnesses: ["omp"],
      mode: "new",
      reviewMode: "manual",
      parallel: 1,
      backend: allFailBackend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(failedScan.phase).toBe("failed");
    expect(failedScan.error).toContain("failed");
    expect((await inspectHarnessSources()).find(s => s.harness === "omp")?.newFiles).toBe(2);

    // 2. Chunks succeed with candidates, but memory-curate fails -> phase: "failed", no watermarks saved.
    const curateFailBackend: ModelBackend = {
      async callModel(req): Promise<ModelOutput> {
        if (req.kind === "memory-scan") {
          return {
            text: "## Summary\nFound 1.\n## Candidates\n" + JSON.stringify({
              candidates: [{ category: "ui", scope: "global", rule: "Keep layouts concise.", evidence: "User asked." }],
            }),
            stderr: "",
            command: ["fake"],
            exitCode: 0,
            timedOut: false,
          };
        }
        return { text: "", stderr: "curate failed", command: ["fake"], exitCode: 1, timedOut: false };
      },
    };
    const curateFailed = await runHarnessMemoryScan({
      harnesses: ["omp"],
      mode: "new",
      reviewMode: "manual",
      parallel: 2,
      backend: curateFailBackend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(curateFailed.phase).toBe("failed");
    expect(curateFailed.error).toContain("curate failed");
    expect((await inspectHarnessSources()).find(s => s.harness === "omp")?.newFiles).toBe(2);

    // 3. Partial chunk failure: chunks containing FILE_ALPHA succeed, chunks containing FILE_BETA fail.
    //    Only sessionA's watermark advances; sessionB stays unread for the next [Rescan new].
    const partialBackend: ModelBackend = {
      async callModel(req): Promise<ModelOutput> {
        if (req.kind === "memory-scan") {
          if (req.prompt.includes("FILE_BETA")) {
            return { text: "", stderr: "transient beta failure", command: ["fake"], exitCode: 1, timedOut: false };
          }
          return {
            text: "## Summary\nNo new rules.\n## Candidates\n" + JSON.stringify({ candidates: [] }),
            stderr: "",
            command: ["fake"],
            exitCode: 0,
            timedOut: false,
          };
        }
        return { text: "", stderr: "", command: ["fake"], exitCode: 0, timedOut: false };
      },
    };
    const partialScan = await runHarnessMemoryScan({
      harnesses: ["omp"],
      mode: "new",
      reviewMode: "manual",
      parallel: 2,
      backend: partialBackend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(partialScan.phase).toBe("done");
    const watermarkRaw = JSON.parse(await readFile(join(process.env.BRUTEFORCE_SPEC_MEMORY_DIR!, "scan-watermarks.json"), "utf8")) as Record<string, unknown>;
    expect(watermarkRaw[sessionA]).toBeDefined();
    expect(watermarkRaw[sessionB]).toBeUndefined();
    expect((await inspectHarnessSources()).find(s => s.harness === "omp")?.newFiles).toBe(1);
  });

  test("harness scan reads .json transcripts from offset 0 even when >96KB or rewritten after prior scan", async () => {
    const geminiDir = join(tempRoot, "harnesses", "gemini", "proj", "chats");
    await mkdir(geminiDir, { recursive: true });
    const jsonSession = join(geminiDir, "session-1.json");

    // Make the JSON file > 96 KB (MAX_READ_BYTES_PER_FILE) so byte-tail slicing would break JSON.parse.
    const messages = [
      { role: "user", content: `Initial large context: ${"a".repeat(105_000)}` },
      { role: "model", content: "Understood." },
      { role: "user", content: "Always keep dark tokens synced across both CSS selectors." },
    ];
    await writeFile(jsonSession, JSON.stringify({ messages }), "utf8");

    const seenPrompts: string[] = [];
    const backend = new ScriptedMemoryBackend(req => {
      seenPrompts.push(req.prompt);
      return "## Summary\nNo new rules.\n## Candidates\n" + JSON.stringify({ candidates: [] });
    });

    const first = await runHarnessMemoryScan({
      harnesses: ["gemini"],
      mode: "new",
      reviewMode: "manual",
      parallel: 1,
      backend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(first.phase).toBe("done");
    expect(seenPrompts.some(p => p.includes("Always keep dark tokens synced"))).toBe(true);

    // Grow the .json transcript in place; mode: "new" must still read from offset 0 so JSON.parse succeeds.
    seenPrompts.length = 0;
    messages.push({ role: "user", content: "Never use arbitrary Tailwind pixel brackets in components." });
    await writeFile(jsonSession, JSON.stringify({ messages }), "utf8");

    const second = await runHarnessMemoryScan({
      harnesses: ["gemini"],
      mode: "new",
      reviewMode: "manual",
      parallel: 1,
      backend,
      thinking: "high",
      timeoutMs: 10_000,
      repoDir: tempRoot,
    });
    expect(second.phase).toBe("done");
    expect(seenPrompts.some(p => p.includes("Never use arbitrary Tailwind pixel brackets"))).toBe(true);
  });
});
