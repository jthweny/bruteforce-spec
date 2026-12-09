import { readFile, rename, rm, writeFile } from "node:fs/promises";
import type { BuildSlice, SliceOutcome } from "./worktree-builder.ts";

export type PendingSlice = {
  slice: BuildSlice;
  branch: string;
  commit: string;
  filesChanged: string[];
  summary: string;
};

/** The Git refs needed after the temporary worktrees have been removed. */
export type WorktreeCheckpoint = {
  version: 1;
  runId: string;
  baseHead: string;
  integrationBranch: string;
  integrationSha: string;
  slices: readonly BuildSlice[];
  outcomes: SliceOutcome[];
  pending: PendingSlice[];
  verified: boolean;
  applied: boolean;
};

export type WorktreeCheckpointStore = {
  read(): Promise<WorktreeCheckpoint | undefined>;
  save(checkpoint: WorktreeCheckpoint): Promise<void>;
  clear(): Promise<void>;
};

export function fileWorktreeCheckpoint(path: string): WorktreeCheckpointStore {
  return {
    read: async () => {
      try {
        return parseCheckpoint(await readFile(path, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    save: async checkpoint => {
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
      await rename(temporary, path);
    },
    clear: () => rm(path, { force: true }),
  };
}

/** Checkpoint data can be written before a run stops. Refuse malformed or shell-like refs. */
function parseCheckpoint(raw: string): WorktreeCheckpoint {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The worktree checkpoint is not resumable.");
  const checkpoint = value as Partial<WorktreeCheckpoint>;
  if (checkpoint.version !== 1 || typeof checkpoint.runId !== "string" || !Array.isArray(checkpoint.slices) || !Array.isArray(checkpoint.outcomes)
    || !Array.isArray(checkpoint.pending) || checkpoint.pending.some(item => !item || typeof item.branch !== "string" || typeof item.commit !== "string")
    || typeof checkpoint.verified !== "boolean" || typeof checkpoint.applied !== "boolean") {
    throw new Error("The worktree checkpoint is not resumable.");
  }
  const refs = [checkpoint.integrationBranch, checkpoint.baseHead, checkpoint.integrationSha, ...checkpoint.pending.flatMap(item => [item?.branch, item?.commit])];
  for (const ref of refs) {
    if (typeof ref !== "string" || !/^[A-Za-z0-9._/-]+$/.test(ref) || ref.includes("..") || ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/")) {
      throw new Error("The worktree checkpoint contains an invalid Git ref.");
    }
  }
  return checkpoint as WorktreeCheckpoint;
}
