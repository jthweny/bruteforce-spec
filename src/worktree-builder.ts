import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { PendingSlice, WorktreeCheckpoint, WorktreeCheckpointStore } from "./build-recovery.ts";

export type BuildSlice = { id: string; title: string; files: string[]; dependsOn: string[]; instructions: string };
export type SliceStatus = "merged" | "no-changes" | "conflict-repaired" | "dropped" | "failed";
export type SliceOutcome = { id: string; title: string; status: SliceStatus; commit?: string; filesChanged: string[]; note?: string };
export type BuildExecutionSummary = {
  waves: string[][];
  slices: SliceOutcome[];
  mergedCount: number;
  verified: boolean;
  verifyOutput?: string;
  e2eVerified?: boolean;
  e2eOutput?: string;
  integrationCommit?: string;
  appliedToRepo: boolean;
  integrationBranch?: string;
  rolledBack: boolean;
};
export type WorktreeBuildCallbacks = {
  repoDir: string;
  runId: string;
  slices: readonly BuildSlice[];
  verifyCmd?: string;
  e2eCmd?: string;
  timeoutMs: number;
  syncedAgentsDoc?: string;
  maxParallel?: number;
  runSlice: (slice: BuildSlice, dir: string) => Promise<{ ok: true; summary: string } | { ok: false; error: string }>;
  runConflictFix: (slice: BuildSlice, dir: string, files: string[], diff: string) => Promise<{ ok: true; summary: string } | { ok: false; error: string }>;
  runVerifyFix: (dir: string, report: string) => Promise<{ ok: true; summary: string } | { ok: false; error: string }>;
  onVerifyStage?: () => Promise<void>;
  log?: (line: string) => void;
  /** Atomic integration/slice refs; no temporary worktree directory is needed to resume. */
  checkpoint?: WorktreeCheckpointStore;
  resume?: WorktreeCheckpoint;
};

type Result = { pending: PendingSlice } | { outcome: SliceOutcome };
type BuildContext = { options: WorktreeBuildCallbacks; root: string; integration: string; branch: string };
type CheckpointState = { verified: boolean; applied: boolean };

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "bruteforce-spec", GIT_AUTHOR_EMAIL: "bruteforce-spec@localhost", GIT_COMMITTER_NAME: "bruteforce-spec", GIT_COMMITTER_EMAIL: "bruteforce-spec@localhost", GIT_TERMINAL_PROMPT: "0" };
type CommandResult = { code: number; stdout: string; stderr: string };
const spawn = (cwd: string, exe: string, args: string[], timeout = 120_000, env: Record<string, string> = {}): Promise<CommandResult> => {
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  execFile(exe, args, { cwd, env: { ...GIT_ENV, ...env }, timeout, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0, stdout, stderr }));
  return promise;
};
const exec = (cwd: string, ...args: string[]): Promise<CommandResult> => spawn(cwd, "git", args);
const requireGit = async (cwd: string, ...args: string[]): Promise<string> => {
  const result = await exec(cwd, ...args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim() || "failed"}`);
  return result.stdout.trim();
};

const doneSuccessfully = (item: SliceOutcome): boolean => item.status === "merged" || item.status === "conflict-repaired";
const satisfied = (item: SliceOutcome): boolean => doneSuccessfully(item) || item.status === "no-changes";
const resolved = (item: SliceOutcome): boolean => satisfied(item) || item.status === "dropped";

/** Plan disjoint-file work in dependency order; disability of a prerequisite never authorizes its dependents. */
export const planBuildWaves = (slices: readonly BuildSlice[]): BuildSlice[][] => {
  if (!slices.length) return [];
  const remaining = new Map(slices.map(slice => [slice.id, slice]));
  const completed = new Set<string>();
  const result: BuildSlice[][] = [];
  while (remaining.size) {
    const ready = [...remaining.values()].filter(slice => slice.dependsOn.every(id => !remaining.has(id) || completed.has(id)));
    if (!ready.length) throw new Error(`Dependency cycle in build slices involving: ${[...remaining.keys()].join(", ")}`);
    const claimed = new Set<string>();
    const wave: BuildSlice[] = [];
    for (const slice of ready) {
      const owned = slice.files.map(file => file.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean);
      if (!owned.length) { if (!wave.length) { wave.push(slice); break; } continue; }
      if (owned.some(file => claimed.has(file))) continue;
      owned.forEach(file => claimed.add(file));
      wave.push(slice);
    }
    wave.forEach(slice => { remaining.delete(slice.id); completed.add(slice.id); });
    result.push(wave);
  }
  return result;
};

/** Every worker finishes and checkpoints its own result before the first sibling error propagates. */
const mapSettled = async <T, R>(items: T[], limit: number | undefined, run: (item: T) => Promise<R>): Promise<R[]> => {
  let cursor = 0;
  const output = new Array<R>(items.length);
  const errors: unknown[] = [];
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor++;
      try { output[index] = await run(items[index]!); }
      catch (error) { errors.push(error); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, limit ?? items.length)) }, worker));
  if (errors.length) throw errors[0];
  return output;
};

const attachNodeModules = async (repo: string, dir: string): Promise<boolean> => {
  try {
    if (!(await stat(join(repo, "node_modules"))).isDirectory()) return false;
    await lstat(join(dir, "node_modules"));
    return false;
  } catch {
    try {
      if (!(await stat(join(repo, "node_modules"))).isDirectory()) return false;
      await symlink(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
      return true;
    } catch { return false; }
  }
};
const detachNodeModules = async (dir: string, linked: boolean): Promise<void> => {
  if (linked) await unlink(join(dir, "node_modules")).catch(() => {});
};
const safeId = (slice: BuildSlice): string => slice.id.replace(/[^A-Za-z0-9._-]/g, "-");

/** Execute or reopen a build. Completed work resumes from committed slice refs, not reconstructed model answers. */
export const executeWorktreeBuild = async (options: WorktreeBuildCallbacks): Promise<BuildExecutionSummary> => {
  const saved = options.resume;
  if (saved && JSON.stringify(saved.slices) !== JSON.stringify(options.slices)) throw new Error("The resumed build plan differs from its saved checkpoint.");
  if (!options.slices.length) return { waves: [], slices: [], mergedCount: 0, verified: true, appliedToRepo: saved?.applied ?? false, rolledBack: false };
  const baseHead = saved?.baseHead ?? await requireGit(options.repoDir, "rev-parse", "HEAD");
  const branch = saved?.integrationBranch ?? `bf-spec/${options.runId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 32)}-${Date.now().toString(36)}`;
  const root = await mkdtemp(join(tmpdir(), "bf-spec-wt-"));
  const integration = join(root, "integration");
  const outcomes = structuredClone(saved?.outcomes ?? []);
  const pending = (saved?.pending ?? []).filter(built => !outcomes.some(item => item.id === built.slice.id && resolved(item)));
  const owned = [...new Set([branch, ...(saved?.pending ?? []).map(built => built.branch)])];
  let integrationHead = saved?.integrationSha ?? baseHead;
  const state: CheckpointState = { verified: saved?.verified ?? false, applied: saved?.applied ?? false };
  let queue: Promise<void> = Promise.resolve();
  const syncRef = async (head: string): Promise<void> => {
    integrationHead = await requireGit(options.repoDir, "rev-parse", head).then(sha => sha.trim());
    const ref = await exec(options.repoDir, "update-ref", `refs/heads/${branch}`, integrationHead);
    if (ref.code !== 0) throw new Error(ref.stderr.trim());
  };
  const persist = (head?: string): Promise<void> => {
    const next = async () => {
      await syncRef(head ?? integrationHead);
      await options.checkpoint?.save({ version: 1, runId: options.runId, baseHead, integrationBranch: branch,
        integrationSha: integrationHead, slices: options.slices, outcomes: structuredClone(outcomes), pending: structuredClone(pending), ...state });
    };
    const task = queue.then(next, next);
    queue = task;
    return task;
  };
  const context: BuildContext = { options, root, integration, branch };
  let applied = state.applied;
  try {
    const add = saved
      ? await exec(options.repoDir, "worktree", "add", "--detach", integration, integrationHead)
      : await exec(options.repoDir, "worktree", "add", "-b", branch, integration, integrationHead);
    if (add.code !== 0) throw new Error(add.stderr.trim());
    if (options.syncedAgentsDoc) {
      await writeFile(join(integration, "AGENTS.md"), options.syncedAgentsDoc, "utf8");
      if ((await exec(integration, "status", "--porcelain", "--", "AGENTS.md")).stdout.trim()) {
        await requireGit(integration, "add", "AGENTS.md");
        await requireGit(integration, "commit", "-m", "chore(spec): refresh AGENTS.md codebase map");
      }
    }
    await persist(await requireGit(integration, "rev-parse", "HEAD"));
    const waves = planBuildWaves(options.slices);
    const known = new Set(options.slices.map(slice => slice.id));
    for (const [index, wave] of waves.entries()) {
      const resolvedIds = new Set(outcomes.filter(resolved).map(item => item.id));
      const satisfiedIds = new Set(outcomes.filter(satisfied).map(item => item.id));
      const allScheduled = wave.filter(slice => !resolvedIds.has(slice.id));
      const ready = allScheduled.filter(slice => slice.dependsOn.every(dep => !known.has(dep) || satisfiedIds.has(dep)));
      const blocked = allScheduled.filter(slice => !ready.includes(slice) && !pending.some(built => built.slice.id === slice.id));
      const replaceOutcome = (outcome: SliceOutcome): void => {
        const existing = outcomes.findIndex(item => item.id === outcome.id && item.status === "failed");
        if (existing >= 0) outcomes.splice(existing, 1);
        if (!outcomes.some(item => item.id === outcome.id)) outcomes.push(outcome);
      };
      for (const blockedSlice of blocked) {
        const droppedDep = blockedSlice.dependsOn.some(dep => outcomes.some(item => item.id === dep && item.status === "dropped"));
        replaceOutcome({
          id: blockedSlice.id,
          title: blockedSlice.title,
          status: droppedDep ? "dropped" : "failed",
          filesChanged: [],
          note: droppedDep ? "Skipped because a prerequisite slice was dropped on merge conflict." : "A prerequisite failed. Resume can retry this slice after its dependencies.",
        });
      }
      if (!ready.length) { await persist(await requireGit(integration, "rev-parse", "HEAD")); continue; }
      options.log?.(`Build wave ${index + 1}/${waves.length}: ${ready.map(slice => slice.id).join(", ")}`);
      await persist(await requireGit(integration, "rev-parse", "HEAD"));
      const results = await mapSettled(ready, options.maxParallel, async slice => {
        const previous = pending.find(item => item.slice.id === slice.id);
        if (previous) return { pending: previous };
        replaceFailureAtIntake(outcomes, slice);
        return commitSlice(context, slice, owned, pending, persist);
      });
      for (const result of results) if ("outcome" in result && !outcomes.some(item => item.id === result.outcome.id)) outcomes.push(result.outcome);
      for (const slice of ready) {
        const built = pending.find(item => item.slice.id === slice.id);
        if (!built || outcomes.some(item => item.id === slice.id && resolved(item))) continue;
        outcomes.push(await mergeSlice(options, integration, built));
        const remove = pending.indexOf(built);
        if (remove >= 0) pending.splice(remove, 1);
        await persist(await requireGit(integration, "rev-parse", "HEAD"));
      }
      await persist(await requireGit(integration, "rev-parse", "HEAD"));
    }
    const mergedCount = outcomes.filter(doneSuccessfully).length;
    const incomplete = pending.length > 0 || outcomes.some(item => !resolved(item)) || !options.slices.every(slice => outcomes.some(item => item.id === slice.id));
    await persist(await requireGit(integration, "rev-parse", "HEAD"));
    if (!state.verified && mergedCount && !incomplete) {
      await options.onVerifyStage?.();
      const verification = await verifyBuild(options, integration);
      state.verified = verification.verified;
      await persist(await requireGit(integration, "rev-parse", "HEAD"));
      if (!state.verified) return await summarize(context, integration, waves, outcomes, state, integrationHead, { ...verification, rolledBack: true });
    }
    if (mergedCount && state.verified && !state.applied && !incomplete) {
      const head = await requireGit(options.repoDir, "rev-parse", "HEAD");
      const dirty = await exec(options.repoDir, "status", "--porcelain", "--untracked-files=no");
      const dirtyLines = dirty.stdout.split("\n").filter(Boolean);
      const syncedAgentsMatches = options.syncedAgentsDoc !== undefined
        && await readFile(join(options.repoDir, "AGENTS.md"), "utf8").catch(() => undefined) === options.syncedAgentsDoc;
      if (head === baseHead && dirtyLines.every(line => syncedAgentsMatches && line.slice(3) === "AGENTS.md")) {
        if (syncedAgentsMatches) {
          const tracked = (await exec(options.repoDir, "ls-files", "--error-unmatch", "--", "AGENTS.md")).code === 0;
          if (tracked) await exec(options.repoDir, "checkout", "--", "AGENTS.md");
          else await rm(join(options.repoDir, "AGENTS.md"), { force: true });
        }
        applied = (await exec(options.repoDir, "merge", "--ff-only", branch)).code === 0;
        if (!applied && syncedAgentsMatches && options.syncedAgentsDoc !== undefined) {
          await writeFile(join(options.repoDir, "AGENTS.md"), options.syncedAgentsDoc, "utf8");
        }
        state.applied = applied;
      }
    }
    await persist(await requireGit(integration, "rev-parse", "HEAD"));
    const finishedCleanly = state.applied || (!mergedCount && !incomplete);
    if (finishedCleanly) await options.checkpoint?.clear();
    return summarize(context, integration, waves, outcomes, state, integrationHead);
  } finally {
    await exec(options.repoDir, "worktree", "remove", "--force", integration).catch(() => {});
    const canCleanRefs = applied || (!outcomes.filter(doneSuccessfully).length && !pending.length && outcomes.every(resolved) && options.slices.every(slice => outcomes.some(item => item.id === slice.id))) || !options.checkpoint;
    if (canCleanRefs) for (const ref of owned) await exec(options.repoDir, "branch", "-D", ref).catch(() => {});
    await exec(options.repoDir, "worktree", "prune").catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
};

/** Used for an actual transient failed retry, not for a completed or intentionally dropped slice. */
function replaceFailureAtIntake(outcomes: SliceOutcome[], slice: BuildSlice): void {
  const index = outcomes.findIndex(item => item.id === slice.id && item.status === "failed");
  if (index >= 0) outcomes.splice(index, 1);
}

const outcome = (slice: BuildSlice, status: SliceStatus, note: string): Result => ({ outcome: { id: slice.id, title: slice.title, status, filesChanged: [], note } });

/** A commit is recorded before its worktree goes away; a quota interruption cannot hide a completed sibling. */
const commitSlice = async (context: BuildContext, slice: BuildSlice, owned: string[], pending: PendingSlice[], persist: () => Promise<void>): Promise<Result> => {
  const { options, root, branch: integration } = context;
  const base = await requireGit(context.integration, "rev-parse", "HEAD");
  const dir = join(root, `slice-${safeId(slice)}`);
  const branch = `${integration}-${options.resume ? "resume-" : ""}-${safeId(slice)}`;
  const added = await exec(options.repoDir, "worktree", "add", "-B", branch, dir, base);
  if (added.code !== 0) return outcome(slice, "failed", added.stderr.trim());
  owned.push(branch);
  let linked = false;
  let committed = false;
  try {
    linked = await attachNodeModules(options.repoDir, dir);
    const answer = await options.runSlice(slice, dir);
    await detachNodeModules(dir, linked);
    linked = false;
    if (!answer.ok) return outcome(slice, "failed", answer.error);
    const dirty = await exec(dir, "status", "--porcelain");
    if (!dirty.stdout.trim()) return outcome(slice, "no-changes", answer.summary);
    await requireGit(dir, "add", "-A");
    const commit = await exec(dir, "commit", "-m", `feat(spec): ${slice.title} (${slice.id})`);
    if (commit.code !== 0) return outcome(slice, "failed", commit.stderr.trim());
    const filesChanged = (await requireGit(dir, "diff", "--name-only", `${base}..HEAD`)).split("\n").filter(Boolean);
    const built = { slice, branch, commit: await requireGit(dir, "rev-parse", "HEAD"), filesChanged, summary: answer.summary };
    pending.push(built);
    try { await persist(); }
    catch (error) {
      pending.splice(pending.indexOf(built), 1);
      throw error;
    }
    committed = true;
    return { pending: built };
  } finally {
    await detachNodeModules(dir, linked);
    await exec(options.repoDir, "worktree", "remove", "--force", dir).catch(() => {});
    if (!committed) await exec(options.repoDir, "branch", "-D", branch).catch(() => {});
  }
};

const mergeSlice = async (options: WorktreeBuildCallbacks, integration: string, built: PendingSlice): Promise<SliceOutcome> => {
  const { slice } = built;
  const common = { id: slice.id, title: slice.title, commit: built.commit, filesChanged: built.filesChanged };
  const merge = await exec(integration, "merge", "--no-ff", "-m", `Merge ${slice.id}: ${slice.title}`, built.branch);
  if (merge.code === 0) return { ...common, status: "merged", note: built.summary };
  const files = (await exec(integration, "diff", "--name-only", "--diff-filter=U")).stdout.trim().split("\n").filter(Boolean);
  const diff = await exec(integration, "diff");
  let linked = await attachNodeModules(options.repoDir, integration);
  try {
    const fix = await options.runConflictFix(slice, integration, files, diff.stdout.slice(0, 24_000));
    await detachNodeModules(integration, linked);
    linked = false;
    if (fix.ok) {
      await exec(integration, "add", "-A");
      const unmerged = await exec(integration, "diff", "--name-only", "--diff-filter=U");
      if (!unmerged.stdout.trim() && (await exec(integration, "commit", "-m", `Merge ${slice.id} (conflicts resolved): ${slice.title}`)).code === 0) {
        return { ...common, status: "conflict-repaired", note: fix.summary };
      }
    }
  } finally { await detachNodeModules(integration, linked); }
  await exec(integration, "merge", "--abort");
  return { ...common, status: "dropped", note: `Merge conflict in ${files.join(", ") || "overlapping files"}; aborted slice cleanly.` };
};

type Verification = { verified: boolean; verifyOutput?: string; e2eVerified?: boolean; e2eOutput?: string };
const verifyBuild = async (options: WorktreeBuildCallbacks, dir: string): Promise<Verification> => {
  const check = async (): Promise<{ result: Verification; failure: string }> => {
    let output: string | undefined;
    const linked = await attachNodeModules(options.repoDir, dir);
    try {
      if (options.verifyCmd) {
        const result = await shell(options.verifyCmd, dir, options.repoDir, options.timeoutMs);
        output = `${result.stdout}\n${result.stderr}`.trim();
        if (result.code !== 0) return { result: { verified: false, verifyOutput: output }, failure: `Verify command (${options.verifyCmd}) failed:\n${output.slice(-12_000)}` };
      }
      if (options.e2eCmd) {
        const result = await shell(options.e2eCmd, dir, options.repoDir, options.timeoutMs);
        const e2eOutput = `${result.stdout}\n${result.stderr}`.trim();
        if (result.code !== 0) return { result: { verified: false, e2eVerified: false, e2eOutput, ...(output !== undefined ? { verifyOutput: output } : {}) }, failure: `E2E command (${options.e2eCmd}) failed:\n${e2eOutput.slice(-12_000)}` };
        return { result: { verified: true, ...(output !== undefined ? { verifyOutput: output } : {}), e2eVerified: true, e2eOutput }, failure: "" };
      }
      return { result: { verified: true, ...(output !== undefined ? { verifyOutput: output } : {}) }, failure: "" };
    } finally { await detachNodeModules(dir, linked); }
  };
  let { result, failure } = await check();
  if (!result.verified) {
    options.log?.("Verification failed; one bounded repair pass runs in the integration worktree.");
    const fix = await options.runVerifyFix(dir, failure);
    if (fix.ok) {
      await exec(dir, "add", "-A");
      if ((await exec(dir, "status", "--porcelain")).stdout.trim()) await exec(dir, "commit", "-m", "fix(spec): resolve verification failure");
      result = (await check()).result;
    }
  }
  return result;
};
const shell = (command: string, dir: string, repo: string, timeout: number): Promise<CommandResult> =>
  spawn(dir, "sh", ["-c", command], timeout, { PATH: `${join(repo, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`, CI: "1" });

const summarize = (context: BuildContext, _integration: string, waves: readonly BuildSlice[][], outcomes: SliceOutcome[], state: CheckpointState, integrationSha: string, extra: Partial<BuildExecutionSummary> = {}): BuildExecutionSummary => ({
  waves: waves.map(wave => wave.map(slice => slice.id)),
  slices: outcomes,
  mergedCount: outcomes.filter(doneSuccessfully).length,
  verified: !outcomes.some(item => !resolved(item)) && state.verified,
  appliedToRepo: state.applied,
  rolledBack: false,
  integrationCommit: integrationSha.slice(0, 7),
  ...(state.applied ? {} : { integrationBranch: context.branch }),
  ...extra,
});
