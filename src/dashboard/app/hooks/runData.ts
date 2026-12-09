import { createContext, useContext } from "react";
import type { RunDetailView, RunFileView } from "../lib/schema.ts";
import type { LiveStore } from "./liveStore.ts";

export type RunData = {
  runId: string;
  detail: RunDetailView;
  /** Stable for the run: a chunk changes the store, never this value. Read it with useLiveText. */
  live: LiveStore;
  files: ReadonlyMap<string, RunFileView>;
  /** Only a running run has live calls; a stopped one may still hold records that say running. */
  running: boolean;
  /** A research-only run: it ends at research-report.md and has no champion, spec or build. */
  research: boolean;
};

export const RunDataContext = createContext<RunData | null>(null);

/** The open run's detail, live text and file index, for every part of the run view. */
export const useRunData = (): RunData => {
  const context = useContext(RunDataContext);
  if (context === null) {
    throw new Error("useRunData must be used inside a run view.");
  }
  return context;
};
