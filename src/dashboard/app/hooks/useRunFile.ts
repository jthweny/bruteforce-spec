import { useEffect, useState } from "react";
import { errorMessage, getText, runPath } from "../lib/http.ts";
import type { RunFileView } from "../lib/schema.ts";

export type FileState =
  | { status: "missing" }
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; text: string }
  | { status: "error"; message: string };

/** The dashboard speaks HTTP/1.1: 6 connections per host across all tabs, and each open event stream holds one. */
const MAX_IN_FLIGHT = 3;
let inFlight = 0;
const waiting: (() => void)[] = [];

const abortError = (): DOMException => new DOMException("The file load was cancelled.", "AbortError");

/** Resolves once one of the 3 request slots is free; rejects if `signal` aborts first. */
const takeSlot = (signal: AbortSignal): Promise<void> => {
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const start = (): void => {
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = (): void => {
      const index = waiting.indexOf(start);
      if (index >= 0) {
        waiting.splice(index, 1);
      }
      reject(abortError());
    };
    waiting.push(start);
    signal.addEventListener("abort", cancel, { once: true });
  });
};

/** Hands the slot straight to the next waiting request, or frees it. */
const releaseSlot = (): void => {
  const next = waiting.shift();
  if (next) {
    next();
    return;
  }
  inFlight -= 1;
};

const fetchQueued = async (url: string, signal: AbortSignal): Promise<string> => {
  await takeSlot(signal);
  try {
    return await getText(url, signal);
  } finally {
    releaseSlot();
  }
};

type CacheEntry = {
  text: Promise<string>;
  controller: AbortController;
  /** Callers still waiting on an unfinished load; the load is aborted when the last one lets go. */
  users: number;
  settled: boolean;
};

const CACHE_LIMIT = 300;
/** File contents by run, path and mtime: a file is fetched again only after it changes. */
const cache = new Map<string, CacheEntry>();

const startLoad = (key: string, url: string): CacheEntry => {
  const controller = new AbortController();
  const entry: CacheEntry = { text: fetchQueued(url, controller.signal), controller, users: 0, settled: false };
  entry.text.then(
    () => {
      entry.settled = true;
    },
    () => {
      entry.settled = true;
      if (cache.get(key) === entry) {
        cache.delete(key);
      }
    },
  );
  cache.set(key, entry);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  return entry;
};

/**
 * A run file's text at one mtime, through a cache shared by the whole app, at most 3 requests at once.
 * Passing `signal` lets the caller give up: the request itself is aborted once no caller still needs it.
 * Without a signal the load always runs to the end.
 */
export const loadRunFile = (runId: string, path: string, mtimeMs: number, signal?: AbortSignal): Promise<string> => {
  if (signal?.aborted) {
    return Promise.reject(abortError());
  }
  const key = `${runId}\n${path}\n${mtimeMs}`;
  let entry = cache.get(key);
  if (entry) {
    // Most recently used last, so the limit evicts the oldest.
    cache.delete(key);
    cache.set(key, entry);
  } else {
    entry = startLoad(key, `${runPath(runId, "file")}?path=${encodeURIComponent(path)}`);
  }
  entry.users += 1;
  if (!signal) {
    return entry.text;
  }
  const loaded = entry;
  signal.addEventListener(
    "abort",
    () => {
      loaded.users -= 1;
      if (loaded.users === 0 && !loaded.settled) {
        loaded.controller.abort();
        if (cache.get(key) === loaded) {
          cache.delete(key);
        }
      }
    },
    { once: true },
  );
  return loaded.text;
};

type Loaded = { path: string; mtimeMs: number; state: FileState };

const MISSING: FileState = { status: "missing" };
const IDLE: FileState = { status: "idle" };
const LOADING: FileState = { status: "loading" };

/**
 * One run file's text. `file` is its entry in RunDetail.files (undefined when the run has no such file);
 * while a newer version loads, the previous text of the same path stays on screen.
 */
export const useRunFile = (runId: string, file: RunFileView | undefined, enabled = true): FileState => {
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
  const path = file?.path;
  const mtimeMs = file?.mtimeMs;

  useEffect(() => {
    if (path === undefined || mtimeMs === undefined || !enabled) {
      return;
    }
    const controller = new AbortController();
    loadRunFile(runId, path, mtimeMs, controller.signal).then(
      text => {
        if (!controller.signal.aborted) {
          setLoaded({ path, mtimeMs, state: { status: "ready", text } });
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoaded({ path, mtimeMs, state: { status: "error", message: errorMessage(error) } });
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [runId, path, mtimeMs, enabled]);

  if (!file) {
    return MISSING;
  }
  if (!enabled) {
    return IDLE;
  }
  if (loaded?.path !== file.path) {
    return LOADING;
  }
  if (loaded.mtimeMs === file.mtimeMs || loaded.state.status === "ready") {
    return loaded.state;
  }
  return LOADING;
};
