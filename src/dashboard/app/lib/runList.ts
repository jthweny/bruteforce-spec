import { STAGE_LABELS, STATUS_LABELS } from "./format.ts";
import { isUnreadableRun, type RunListItem, type RunSummaryView } from "./schema.ts";

/** Waiting runs first, then running ones, then the rest. */
const RANK: Record<RunSummaryView["status"], number> = {
  "awaiting-answers": 0,
  "running": 1,
  "paused": 0,
  "stopped": 2,
  "failed": 2,
  "completed": 2,
};

const rankOf = (item: RunListItem): number => {
  return isUnreadableRun(item) ? 3 : RANK[item.status];
};

const createdAtOf = (item: RunListItem): number => {
  if (isUnreadableRun(item)) {
    return 0;
  }
  const time = Date.parse(item.createdAt);
  return Number.isNaN(time) ? 0 : time;
};

export const stageLabel = (run: RunSummaryView): string => {
  return run.stage === "other" ? run.rawStage : STAGE_LABELS[run.stage];
};

/** The words a filter query is matched against: name, id, status, stage, backend and model. */
const searchText = (item: RunListItem): string => {
  if (isUnreadableRun(item)) {
    return item.id.toLowerCase();
  }
  return [item.shortName, item.id, STATUS_LABELS[item.status], stageLabel(item), item.backend, item.model ?? ""].join(" ").toLowerCase();
};

/** Runs that match every word of the query, waiting first, then running, then the rest, each newest first. */
export const orderRuns = (runs: readonly RunListItem[], query: string): RunListItem[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const kept = words.length ? runs.filter(item => words.every(word => searchText(item).includes(word))) : [...runs];
  return kept.sort((a, b) => rankOf(a) - rankOf(b) || createdAtOf(b) - createdAtOf(a));
};

export const isWaiting = (item: RunListItem): boolean => {
  return !isUnreadableRun(item) && item.status === "awaiting-answers";
};

export const waitingCount = (runs: readonly RunListItem[] | undefined): number => {
  return runs?.filter(isWaiting).length ?? 0;
};

/** A finished run's research report, as Use research offers it to the next run. */
export type ResearchSource = {
  runId: string;
  name: string;
  createdAt: string;
  /** The absolute path of research-report.md, exactly as it goes into the next run's context files. */
  path: string;
};

/** A run with work still in flight may yet rewrite its report, so only these offer theirs. */
const FINISHED: Record<RunSummaryView["status"], boolean> = {
  "running": false,
  "awaiting-answers": false,
  "paused": false,
  "stopped": true,
  "failed": true,
  "completed": true,
};

/** The research reports of finished runs, newest first. */
export const researchSources = (runs: readonly RunListItem[] | undefined): ResearchSource[] => {
  const newestFirst = [...(runs ?? [])].sort((a, b) => createdAtOf(b) - createdAtOf(a));
  return newestFirst.flatMap(run => {
    if (isUnreadableRun(run) || run.researchReport === undefined || !FINISHED[run.status]) {
      return [];
    }
    return [{ runId: run.id, name: run.shortName, createdAt: run.createdAt, path: run.researchReport }];
  });
};
