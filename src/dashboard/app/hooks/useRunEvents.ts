import { useEffect, useMemo, useState } from "react";
import { errorMessage, getJson, isNotFound, parseEvent, runPath } from "../lib/http.ts";
import { liveChunkSchema, runDetailSchema, type CallView, type RunDetailView } from "../lib/schema.ts";
import { createLiveStore, type LiveStore } from "./liveStore.ts";
import { attemptPath } from "./useAttemptText.ts";

export type RunEventsState =
  | { status: "loading"; problem: string | undefined }
  | { status: "missing" }
  | { status: "ready"; detail: RunDetailView; live: LiveStore; problem: string | undefined };

const RETRY_MS = 3000;
/** A tab hidden this long lets go of its event stream, which holds one of the browser's 6 connections. */
export const HIDDEN_CLOSE_MS = 60_000;

const messageData = (event: Event): unknown => {
  return event instanceof MessageEvent ? event.data : undefined;
};

const sameCall = (previous: CallView, next: CallView): boolean => {
  return previous.status === next.status
    && previous.attempts.length === next.attempts.length
    && previous.attempts.at(-1)?.finishedAt === next.attempts.at(-1)?.finishedAt;
};

/**
 * Keeps the previous CallView object for every call whose id, status, attempt count and last finish are
 * unchanged, and the previous `calls` array when every call is, so memoised units skip.
 */
export const reuseCalls = (previous: RunDetailView | undefined, next: RunDetailView): RunDetailView => {
  if (!previous) {
    return next;
  }
  const before = new Map(previous.calls.map(call => [call.id, call]));
  const calls = next.calls.map(call => {
    const old = before.get(call.id);
    return old && sameCall(old, call) ? old : call;
  });
  const unchanged = calls.length === previous.calls.length && calls.every((call, index) => call === previous.calls[index]);
  return { ...next, calls: unchanged ? previous.calls : calls };
};

/** Finished attempts read their saved files, so their streamed text is no longer needed. */
const dropFinished = (live: LiveStore, detail: RunDetailView): void => {
  for (const call of detail.calls) {
    for (const attempt of call.attempts) {
      if (attempt.finishedAt !== undefined) {
        live.drop(attemptPath(attempt, "output"));
        live.drop(attemptPath(attempt, "thinking"));
      }
    }
  }
};

/**
 * The run's detail, kept current from /api/runs/:id/events, with streamed text written into a store
 * that stays the same object for the run. Reconnects after the server comes back; closes the stream
 * after the tab has been hidden for 60 s and reopens it, refetching the detail, once the tab is visible.
 */
export const useRunEvents = (id: string): RunEventsState => {
  const live = useMemo(() => createLiveStore(), [id]);
  const [detail, setDetail] = useState<RunDetailView | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  const [shownId, setShownId] = useState(id);
  if (shownId !== id) {
    // Another run: never reuse its calls or show its state.
    setShownId(id);
    setDetail(undefined);
    setProblem(undefined);
    setMissing(false);
  }

  useEffect(() => {
    let active = true;
    let paused = false;
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

    const showDetail = (next: RunDetailView): void => {
      dropFinished(live, next);
      setDetail(previous => reuseCalls(previous, next));
    };
    const onDetail = (event: Event): void => {
      const next = parseEvent(runDetailSchema, messageData(event));
      if (next) {
        showDetail(next);
      }
    };
    const onChunk = (event: Event): void => {
      const chunk = parseEvent(liveChunkSchema, messageData(event));
      if (chunk) {
        live.apply(chunk);
      }
    };
    const onOpen = (): void => {
      setProblem(undefined);
    };
    const onError = (): void => {
      if (source?.readyState !== EventSource.CLOSED) {
        // The browser retries on its own; say so meanwhile.
        setProblem(`Lost the live connection to ${location.host}. Retrying.`);
        return;
      }
      source.close();
      void check(true);
    };
    const connect = (): void => {
      if (!active || paused) {
        return;
      }
      source?.close();
      source = new EventSource(runPath(id, "events"));
      source.addEventListener("open", onOpen);
      source.addEventListener("detail", onDetail);
      source.addEventListener("chunk", onChunk);
      source.addEventListener("error", onError);
    };
    // A closed stream means the server refused it: find out why before connecting again.
    // On a tab coming back, `wait` is false: refetch and reconnect at once.
    const check = async (wait: boolean): Promise<void> => {
      try {
        const next = await getJson(runPath(id), runDetailSchema);
        if (!active || paused) {
          return;
        }
        showDetail(next);
        if (wait) {
          timer = setTimeout(connect, RETRY_MS);
        } else {
          connect();
        }
      } catch (error) {
        if (!active || paused) {
          return;
        }
        if (isNotFound(error)) {
          setMissing(true);
          return;
        }
        setProblem(`${errorMessage(error)} Retrying.`);
        timer = setTimeout(() => void check(true), RETRY_MS);
      }
    };
    const pause = (): void => {
      paused = true;
      clearTimeout(timer);
      source?.close();
      source = undefined;
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        clearTimeout(hiddenTimer);
        hiddenTimer = setTimeout(pause, HIDDEN_CLOSE_MS);
        return;
      }
      clearTimeout(hiddenTimer);
      if (paused) {
        paused = false;
        void check(false);
      }
    };

    connect();
    document.addEventListener("visibilitychange", onVisibility);
    if (document.visibilityState === "hidden") {
      onVisibility();
    }
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(hiddenTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      source?.close();
      live.clear();
    };
  }, [id, live]);

  if (missing) {
    return { status: "missing" };
  }
  if (!detail) {
    return { status: "loading", problem };
  }
  return { status: "ready", detail, live, problem };
};
