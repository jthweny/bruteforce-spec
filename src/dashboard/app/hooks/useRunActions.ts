import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ResumeRequest } from "../../api.ts";
import { postJson, runPath } from "../lib/http.ts";
import { actionResponseSchema, type RunStatusName } from "../lib/schema.ts";
import { useRunData } from "./runData.ts";
import { useAction, type ActionState } from "./useAction.ts";

/** sessionStorage key for the time this tab asked the run to stop. */
const stopKey = (id: string): string => {
  return `bruteforce-spec:stop:${id}`;
};
const STOP_EVENT = "bruteforce:stop-request";

const readStopAt = (id: string): string | null => {
  try {
    return sessionStorage.getItem(stopKey(id));
  } catch {
    return null;
  }
};

const writeStopAt = (id: string, value: string | null): void => {
  try {
    if (value === null) {
      sessionStorage.removeItem(stopKey(id));
    } else {
      sessionStorage.setItem(stopKey(id), value);
    }
  } catch {
    /* Storage refused: the `stop` marker in the run folder still shows the stop. */
  }
  window.dispatchEvent(new Event(STOP_EVENT));
};

const subscribeStop = (onChange: () => void): (() => void) => {
  window.addEventListener(STOP_EVENT, onChange);
  return () => {
    window.removeEventListener(STOP_EVENT, onChange);
  };
};

/** A guarded POST and its outcome; `pending` also holds after a success until the run's status changes. */
export type RunAction<Args extends unknown[]> = {
  state: ActionState;
  run: (...args: Args) => void;
  reset: () => void;
  pending: boolean;
};

export type RunActions = {
  stop: RunAction<[]>;
  answer: RunAction<[answers: string]>;
  resume: RunAction<[request: ResumeRequest]>;
};

/**
 * Stop, answer and resume for one run; each keeps its own outcome for the control that ran it.
 * Every one passes the shared re-entry guard: ignored while pending, and after a success until the run's status changes.
 */
export const useRunActions = (id: string, status: RunStatusName): RunActions => {
  const stopRun = useCallback(async () => {
    const result = await postJson(runPath(id, "stop"), {}, actionResponseSchema);
    writeStopAt(id, new Date().toISOString());
    return result.message;
  }, [id]);
  const answerRun = useCallback(async (answers: string) => {
    const result = await postJson(runPath(id, "answer"), { answers }, actionResponseSchema);
    return result.message;
  }, [id]);
  const resumeRun = useCallback(async (limits: ResumeRequest) => {
    const result = await postJson(runPath(id, "resume"), limits, actionResponseSchema);
    return result.message;
  }, [id]);

  return {
    stop: useAction(stopRun, { status }),
    answer: useAction(answerRun, { status }),
    resume: useAction(resumeRun, { status }),
  };
};

/**
 * A running run is stopping when its folder holds the `stop` marker, or this tab asked it to stop
 * (the request time is kept per run in sessionStorage). The CLI clears the marker when the run starts again.
 */
export const useStopping = (): { stopping: boolean; requestedAt: string | undefined } => {
  const { runId, detail, files } = useRunData();
  const getStopAt = useCallback(() => readStopAt(runId), [runId]);
  const stopAt = useSyncExternalStore(subscribeStop, getStopAt);
  const running = detail.summary.status === "running";

  useEffect(() => {
    if (!running && stopAt !== null) {
      writeStopAt(runId, null);
    }
  }, [runId, running, stopAt]);

  return { stopping: running && (files.has("stop") || stopAt !== null), requestedAt: stopAt ?? undefined };
};
