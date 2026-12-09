import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { RunSummary } from "./dashboard/api.ts";
import { RunFolder, type RunStatus } from "./store.ts";

/** One run's headline numbers; the status rule matches statusOf in run.ts (no live lock means a running run was stopped). */
export async function runSummary(folder: RunFolder): Promise<RunSummary> {
  const [state, pid, hasResearch] = await Promise.all([folder.loadState(), folder.lockHolder(), folder.exists("research-report.md")]);
  const status: RunStatus = pid ? "running" : state.status === "running" || state.status === "created" ? "stopped" : state.status;
  const needsMemoryReview = status === "completed"
    && state.neverAgain?.asked === true
    && (state.neverAgain.status === "pending" || state.neverAgain.status === "proposed");
  return {
    id: state.id, dir: folder.dir, shortName: state.shortName, createdAt: state.createdAt, status, stage: state.stage,
    round: state.round, calls: state.calls.started.length, maxCalls: state.settings.maxCalls, championVersion: state.championVersion,
    seedsPerRound: state.settings.seedsPerRound, parallel: state.parallel,
    backend: state.settings.backend ?? "omp", ...(state.settings.model ? { model: state.settings.model } : {}),
    activeMs: state.activeMs, ...(state.settings.timeLimit ? { timeLimit: state.settings.timeLimit } : {}),
    ...(state.lastDecision ? { lastDecision: state.lastDecision } : {}),
    ...(state.pause ? { pause: state.pause } : {}),
    ...(pid ? { pid } : {}),
    ...(needsMemoryReview ? { needsMemoryReview: true } : {}),
    ...(hasResearch ? { researchReport: folder.file("research-report.md") } : {}),
  };
}

/** Every run folder under `out`, newest first. Folders without a readable state.json are not runs. */
export async function listRuns(out: string): Promise<RunSummary[]> {
  let entries;
  try { entries = await readdir(out, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const runs = await Promise.all(entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(async entry => {
    try { return await runSummary(new RunFolder(join(out, entry.name))); }
    catch { return undefined; }
  }));
  return runs.filter(run => run !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}
