import { useEffect, useState } from "react";
import { errorMessage, getJson } from "../lib/http.ts";
import { runListSchema, type RunListItem } from "../lib/schema.ts";

export type RunsState = {
  /** Undefined until the first answer; kept while later polls fail. */
  runs: RunListItem[] | undefined;
  error: string | undefined;
};

const POLL_MS = 2500;
/** A tab hidden for a minute only needs the waiting count now and then. */
const HIDDEN_POLL_MS = 30_000;
const HIDDEN_AFTER_MS = 60_000;

/** Every run under the dashboard's out folder, newest first, polled; slower while the tab has been hidden a while. */
export const useRuns = (): RunsState => {
  const [state, setState] = useState<RunsState>({ runs: undefined, error: undefined });

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hiddenSince: number | undefined = document.visibilityState === "hidden" ? Date.now() : undefined;
    /** Bumped on every poll start, so an answer from a superseded poll schedules nothing. */
    let generation = 0;

    const delay = (): number => {
      return hiddenSince !== undefined && Date.now() - hiddenSince >= HIDDEN_AFTER_MS ? HIDDEN_POLL_MS : POLL_MS;
    };
    const poll = async (): Promise<void> => {
      generation += 1;
      const mine = generation;
      try {
        const runs = await getJson("/api/runs", runListSchema);
        if (active) {
          setState({ runs, error: undefined });
        }
      } catch (error) {
        if (active) {
          setState(current => ({ runs: current.runs, error: errorMessage(error) }));
        }
      }
      if (active && mine === generation) {
        timer = setTimeout(() => void poll(), delay());
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        hiddenSince = Date.now();
        return;
      }
      hiddenSince = undefined;
      clearTimeout(timer);
      void poll();
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return state;
};
