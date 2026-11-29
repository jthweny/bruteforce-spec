import { useCallback, useSyncExternalStore } from "react";
import type { LiveChunk } from "../../api.ts";
import { useRunData } from "./runData.ts";

/** Streamed text per run-relative path, for the attempts that are running now. One store per open run. */
export type LiveStore = {
  apply(chunk: LiveChunk): void;
  get(path: string): string | undefined;
  /** Grows on every change to the path's text, including drops. */
  version(path: string): number;
  /** The listener runs at most once per animation frame, and only for changes to this path. */
  subscribe(path: string, listener: () => void): () => void;
  /** Forgets a path's text, once its attempt has finished and the saved file replaces it. */
  drop(path: string): void;
  clear(): void;
};

export const TAIL_INTERVAL_MS = 250;
const TAIL_LINES = 3;
const TAIL_CHARS = 400;
const FRAME_MS = 16;

const nextFrame = (flush: () => void): void => {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(flush);
    return;
  }
  setTimeout(flush, FRAME_MS);
};

export const createLiveStore = (): LiveStore => {
  const texts = new Map<string, string>();
  const versions = new Map<string, number>();
  const listeners = new Map<string, Set<() => void>>();
  const changed = new Set<string>();
  let scheduled = false;

  const flush = (): void => {
    scheduled = false;
    const paths = [...changed];
    changed.clear();
    for (const path of paths) {
      for (const listener of listeners.get(path) ?? []) {
        listener();
      }
    }
  };
  const touch = (path: string): void => {
    versions.set(path, (versions.get(path) ?? 0) + 1);
    if (!listeners.has(path)) {
      return;
    }
    changed.add(path);
    if (!scheduled) {
      scheduled = true;
      nextFrame(flush);
    }
  };

  return {
    // Chunks arrive in order on one connection, and every new connection starts each file at offset 0,
    // so a chunk at offset 0 (or a reset) replaces the text and any other chunk extends it.
    apply(chunk) {
      const text = chunk.reset || chunk.offset === 0 ? chunk.text : `${texts.get(chunk.path) ?? ""}${chunk.text}`;
      texts.set(chunk.path, text);
      touch(chunk.path);
    },
    get(path) {
      return texts.get(path);
    },
    version(path) {
      return versions.get(path) ?? 0;
    },
    subscribe(path, listener) {
      let set = listeners.get(path);
      if (!set) {
        set = new Set();
        listeners.set(path, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(path) === set) {
          listeners.delete(path);
          changed.delete(path);
        }
      };
    },
    drop(path) {
      if (texts.delete(path)) {
        touch(path);
      }
    },
    clear() {
      for (const path of [...texts.keys()]) {
        texts.delete(path);
        touch(path);
      }
    },
  };
};

/** Wraps a listener so it runs at most once per `minIntervalMs`; the last change is never lost. */
const throttled = (listener: () => void, minIntervalMs: number): { call: () => void; cancel: () => void } => {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = (): void => {
    timer = undefined;
    last = Date.now();
    listener();
  };
  return {
    call: () => {
      if (timer !== undefined) {
        return;
      }
      const wait = last + minIntervalMs - Date.now();
      if (wait <= 0) {
        fire();
        return;
      }
      timer = setTimeout(fire, wait);
    },
    cancel: () => {
      clearTimeout(timer);
    },
  };
};

const useLiveSnapshot = <T>(path: string | undefined, minIntervalMs: number, read: (text: string | undefined) => T): T => {
  const { live } = useRunData();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (path === undefined) {
        return () => undefined;
      }
      if (minIntervalMs <= 0) {
        return live.subscribe(path, listener);
      }
      const limited = throttled(listener, minIntervalMs);
      const unsubscribe = live.subscribe(path, limited.call);
      return () => {
        limited.cancel();
        unsubscribe();
      };
    },
    [live, path, minIntervalMs],
  );
  return useSyncExternalStore(subscribe, () => read(path === undefined ? undefined : live.get(path)));
};

const identity = (text: string | undefined): string | undefined => text;

/** A path's streamed text, re-rendering at most once per `minIntervalMs` (0: once per animation frame). */
export const useLiveText = (path: string | undefined, minIntervalMs: number): string | undefined => {
  return useLiveSnapshot(path, minIntervalMs, identity);
};

/** The last 3 lines (at most 400 characters) of a text, found from the end so long streams stay cheap. */
export const liveTail = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") {
    end -= 1;
  }
  let cut = end;
  for (let line = 0; line < TAIL_LINES && cut >= 0; line += 1) {
    cut = text.lastIndexOf("\n", cut - 1);
  }
  return text.slice(Math.max(cut + 1, end - TAIL_CHARS), end);
};

const tailOf = (text: string | undefined): string | undefined => {
  return text === undefined ? undefined : liveTail(text);
};

/** The last lines of a path's streamed text, re-rendering at most every 250 ms. */
export const useLiveTail = (path: string | undefined): string | undefined => {
  return useLiveSnapshot(path, TAIL_INTERVAL_MS, tailOf);
};
