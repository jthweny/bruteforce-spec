import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorktreeWritePath, writeWorktreeFile } from "../src/build-tools.ts";
import { executeWorktreeBuild, type BuildSlice } from "../src/worktree-builder.ts";
import { fileWorktreeCheckpoint } from "../src/build-recovery.ts";
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();

describe("worktree recovery", () => {
  test("completed slice refs survive interrupted execution without a second coding call", async () => {
    const repo = await mkdtemp(join(tmpdir(), "bf-recovery-"));
    await writeFile(join(repo, "base.txt"), "base\n");
    git(repo, "init");
    git(repo, "add", "base.txt");
    git(repo, "commit", "-m", "base");
    const path = join(repo, "checkpoint.json");
    const store = fileWorktreeCheckpoint(path);
    const slices: BuildSlice[] = [{ id: "report", title: "Report constants", files: ["constants.ts"], dependsOn: [], instructions: "write constants" }];
    const first = await executeWorktreeBuild({
      repoDir: repo, runId: "test-run", slices, timeoutMs: 2000, checkpoint: store,
      runSlice: async (_, dir) => { await writeFile(join(dir, "constants.ts"), 'export const TEST_FAILURE_FORCE = "force";\nexport const BUILD_FAILED_FORCE = "force";\n'); return { ok: true, summary: "wrote two constants" }; },
      runConflictFix: async () => ({ ok: false, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false, error: "not expected" }),
      verifyCmd: "test -f repaired.txt",
    });
    expect(first.verified).toBe(false);
    const savedBeforeLanding = await store.read();
    expect((await store.read())?.outcomes[0]?.status).toBe("merged");
    let edited = 0;
    let fixedByRepair = false;
    const result = await executeWorktreeBuild({
      repoDir: repo, runId: "test-run", slices, timeoutMs: 2000, checkpoint: store, resume: await store.read(),
      runSlice: async () => { edited++; return { ok: false as const, error: "must not rerun" }; },
      runConflictFix: async () => ({ ok: false as const, error: "no conflict" }),
      runVerifyFix: async (dir, _failure) => { edited++; await writeFile(join(dir, "repaired.txt"), "fixed\n"); fixedByRepair = true; return { ok: true as const, summary: "verification repaired" }; },
      verifyCmd: "test -f repaired.txt",
    });
    expect(edited).toBe(1);
    expect(result.verified).toBe(true);
    expect(result.integrationCommit).toBe(git(repo, "rev-parse", "HEAD").slice(0, 7));
    expect(fixedByRepair).toBe(true);
    expect(git(repo, "log", "-1", "--format=%s")).toBe("fix(spec): resolve verification failure");
    expect(result.slices).toHaveLength(1);
    expect(await readFile(join(repo, "constants.ts"), "utf8")).toContain("BUILD_FAILED_FORCE");
    await writeFile(join(repo, "base.txt"), "unstaged user edit\n");
    const dirtyRefused = await executeWorktreeBuild({
      repoDir: repo, runId: "test-dirty-worktree", slices, timeoutMs: 2000, checkpoint: store, resume: savedBeforeLanding,
      runSlice: async () => { edited++; return { ok: false as const, error: "must not repeat finished" }; },
      runConflictFix: async () => ({ ok: false as const, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false as const, error: "not expected" }),
      verifyCmd: "true",
    });
    expect(edited).toBe(1);
    expect(dirtyRefused.verified).toBe(true);
    expect(dirtyRefused.appliedToRepo).toBe(false);
    expect(dirtyRefused.integrationBranch).toBe(savedBeforeLanding?.integrationBranch);

    await writeFile(join(repo, "base.txt"), "base already advanced\n");
    git(repo, "add", "base.txt");
    git(repo, "commit", "-m", "preserve the user's base");
    const sourceHead = git(repo, "rev-parse", "HEAD");
    const refused = await executeWorktreeBuild({
      repoDir: repo, runId: "test-dirty", slices, timeoutMs: 2000, checkpoint: store, resume: savedBeforeLanding,
      runSlice: async () => { edited++; return { ok: false as const, error: "must not repeat finished" }; },
      runConflictFix: async () => ({ ok: false as const, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false as const, error: "not expected" }),
      verifyCmd: "true",
    });
    expect(edited).toBe(1);
    expect(refused.verified).toBe(true);
    expect(refused.appliedToRepo).toBe(false);
    expect(refused.integrationBranch).toBe(savedBeforeLanding?.integrationBranch);
    expect(git(repo, "rev-parse", "--verify", refused.integrationBranch!)).toBe(savedBeforeLanding!.integrationSha);
    expect((await store.read())?.integrationSha).toBe(savedBeforeLanding?.integrationSha);
    expect(git(repo, "rev-parse", "HEAD")).toBe(sourceHead);
    await expect(executeWorktreeBuild({
      repoDir: repo, runId: "test-plan", slices: [{ ...slices[0]!, title: "another plan" }], timeoutMs: 2000, checkpoint: store, resume: savedBeforeLanding,
      runSlice: async () => ({ ok: false as const, error: "must not execute another plan" }),
      runConflictFix: async () => ({ ok:false as const,error:"no conflict" }),
      runVerifyFix: async () => ({ ok:false as const,error:"not expected" }),
    })).rejects.toThrow(/plan differs/);
    expect((await store.read())?.applied).toBe(false);
  });
  test("a completed sibling stays committed and unstarted slices resume after quota interruption", async () => {
    const repo = await mkdtemp(join(tmpdir(), "bf-quota-recovery-"));
    await writeFile(join(repo, "base.txt"), "base\n");
    git(repo, "init");
    git(repo, "add", "base.txt");
    git(repo, "commit", "-m", "base");
    const store = fileWorktreeCheckpoint(join(repo, "checkpoint.json"));
    const slices: BuildSlice[] = [
      { id: "one", title: "first", files: ["one.txt"], dependsOn: [], instructions: "one" },
      { id: "two", title: "second", files: ["two.txt"], dependsOn: [], instructions: "two" },
    ];
    let calls = 0;
    let verifications = 0;
    await expect(executeWorktreeBuild({
      repoDir: repo, runId: "test-quota", slices, maxParallel: 2, timeoutMs: 2000, checkpoint: store,
      runSlice: async (slice, dir) => {
        calls++;
        if (slice.id === "one") { await writeFile(join(dir, "one.txt"), "one\n"); return { ok: true, summary: "one saved" }; }
        throw new Error("usage_limit_reached");
      },
      runConflictFix: async () => ({ ok: false, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false, error: "not expected" }),
    })).rejects.toThrow(/usage_limit_reached/);
    const checkpoint = await store.read();
    expect(calls).toBe(2);
    expect(checkpoint?.pending.map(item => item.slice.id)).toEqual(["one"]);
    const saved = checkpoint!;
    expect(git(repo, "rev-parse", "--verify", saved.pending[0]!.branch)).toBe(saved.pending[0]!.commit);
    const invalid = { ...checkpoint!, pending: undefined } as unknown as Parameters<typeof store.save>[0];
    await fileWorktreeCheckpoint(join(repo, "bad.json")).save(invalid);
    await expect(fileWorktreeCheckpoint(join(repo, "bad.json")).read()).rejects.toThrow(/not resumable/);
    const resumed = await executeWorktreeBuild({
      repoDir: repo, runId: "test-quota", slices, timeoutMs: 2000, checkpoint: store, resume: checkpoint,
      runSlice: async (slice, dir) => {
        calls++;
        expect(slice.id).toBe("two");
        await writeFile(join(dir, "two.txt"), "two\n");
        return { ok: true, summary: "two saved" };
      },
      runConflictFix: async () => ({ ok: false, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false, error: "not expected" }),
      verifyCmd: "test -f one.txt && test -f two.txt",
      onVerifyStage: async () => { verifications++; },
    });
    expect(calls).toBe(3);
    expect(verifications).toBe(1);
    expect(resumed.appliedToRepo).toBe(true);
    expect(resumed.slices.map(item => item.status)).toEqual(["merged", "merged"]);
    expect(await readFile(join(repo, "one.txt"), "utf8")).toBe("one\n");
    expect(await readFile(join(repo, "two.txt"), "utf8")).toBe("two\n");
    expect(await store.read()).toBeUndefined();
    expect(() => git(repo, "show-ref", "--verify", `refs/heads/${checkpoint!.pending[0]!.branch}`)).toThrow();
  });

  test("a failed prerequisite skips dependents, retains the checkpoint, and resumes cleanly", async () => {
    const repo = await mkdtemp(join(tmpdir(), "bf-prerequisite-recovery-"));
    await writeFile(join(repo, "base.txt"), "base\n");
    git(repo, "init");
    git(repo, "add", "base.txt");
    git(repo, "commit", "-m", "base");
    const store = fileWorktreeCheckpoint(join(repo, "checkpoint.json"));
    const slices: BuildSlice[] = [
      { id: "first", title: "first", files: ["first.txt"], dependsOn: [], instructions: "first" },
      { id: "second", title: "second", files: ["second.txt"], dependsOn: ["first"], instructions: "second" },
    ];
    let verified = false;
    let called = 0;
    const result = await executeWorktreeBuild({
      repoDir: repo, runId: "failed-prerequisite", slices, timeoutMs: 2000, checkpoint: store,
      runSlice: async () => {
        called++;
        return { ok: false as const, error: "provider failed" };
      },
      runConflictFix: async () => ({ ok: false as const, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false as const, error: "not expected" }),
      onVerifyStage: async () => { verified = true; },
    });
    expect(called).toBe(1);
    expect(verified).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.appliedToRepo).toBe(false);
    expect(result.slices.map(item => [item.id, item.status])).toEqual([["first", "failed"], ["second", "failed"]]);
    const saved = await store.read();
    expect(saved?.integrationSha.slice(0, 7)).toBe(result.integrationCommit);

    const resumed = await executeWorktreeBuild({
      repoDir: repo, runId: "failed-prerequisite", slices, timeoutMs: 2000, checkpoint: store, resume: saved,
      runSlice: async (slice, dir) => {
        called++;
        await writeFile(join(dir, `${slice.id}.txt`), `${slice.id}\n`);
        return { ok: true, summary: `${slice.id} built` };
      },
      runConflictFix: async () => ({ ok: false as const, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false as const, error: "not expected" }),
      verifyCmd: "test -f first.txt && test -f second.txt",
      onVerifyStage: async () => { verified = true; },
    });
    expect(called).toBe(3);
    expect(verified).toBe(true);
    expect(resumed.appliedToRepo).toBe(true);
    expect(await store.read()).toBeUndefined();
  });

  test("detaches attached node_modules symlink before git add/commit so node_modules/ .gitignore never commits the symlink", async () => {
    const repo = await mkdtemp(join(tmpdir(), "bf-nm-symlink-"));
    await writeFile(join(repo, ".gitignore"), "node_modules/\n");
    await writeFile(join(repo, "base.txt"), "base\n");
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(repo, "node_modules", "pkg", "index.js"), "export const ok = 1;\n");
    git(repo, "init");
    git(repo, "add", ".gitignore", "base.txt");
    git(repo, "commit", "-m", "base");

    const slices: BuildSlice[] = [
      { id: "change", title: "change", files: ["feature.txt"], dependsOn: [], instructions: "write feature" },
    ];
    const result = await executeWorktreeBuild({
      repoDir: repo, runId: "nm-detach", slices, timeoutMs: 2000,
      runSlice: async (_slice, dir) => {
        // Confirm symlink is available during slice execution
        expect(await readFile(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toContain("ok = 1");
        await writeFile(join(dir, "feature.txt"), "hello\n");
        return { ok: true, summary: "wrote feature" };
      },
      runConflictFix: async () => ({ ok: false, error: "no conflict" }),
      runVerifyFix: async () => ({ ok: false, error: "not expected" }),
    });
    expect(result.appliedToRepo).toBe(true);
    const tracked = git(repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
    expect(tracked).toContain("feature.txt");
    expect(tracked).not.toContain("node_modules");
  });

  test("resolveWorktreeWritePath blocks dangling symlinks and symlinks targeting .git or node_modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "bf-sandbox-wt-"));
    const outside = await mkdtemp(join(tmpdir(), "bf-sandbox-out-"));
    await mkdir(join(root, ".git", "hooks"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await symlink(join(outside, "escaped.txt"), join(root, "dangling.txt"));
    await symlink(join(root, ".git", "hooks"), join(root, "git-hooks"));
    await symlink(join(root, "node_modules", "pkg"), join(root, "nm-pkg"));

    await expect(writeWorktreeFile(root, "dangling.txt", "pwned")).rejects.toThrow("dangling symlink");
    await expect(readFile(join(outside, "escaped.txt"), "utf8")).rejects.toThrow();
    await expect(resolveWorktreeWritePath(root, "git-hooks/pre-commit")).rejects.toThrow(".git or node_modules");
    await expect(resolveWorktreeWritePath(root, "nm-pkg/index.js")).rejects.toThrow(".git or node_modules");
  });
});
