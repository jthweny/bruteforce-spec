import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../lib/http.ts";
import type { RunFileView } from "../lib/schema.ts";
import { useRunData } from "./runData.ts";
import { loadRunFile } from "./useRunFile.ts";

export type FileText =
  | { status: "missing" }
  | { status: "idle" }
  | { status: "loading"; text?: string }
  | { status: "ready"; text: string }
  | { status: "error"; message: string };

type Loaded = { mtimeMs: number; state: Extract<FileText, { status: "ready" | "error" }> };
type Request = { mtimeMs: number; controller: AbortController };

const MISSING: FileText = { status: "missing" };
const IDLE: FileText = { status: "idle" };
const LOADING: FileText = { status: "loading" };

/** One `path\tmtime` line per wanted file, so the effect reruns only when a path or its mtime changes. */
const wantedKey = (paths: readonly string[], files: ReadonlyMap<string, RunFileView>): string => {
  return paths
    .flatMap(path => {
      const file = files.get(path);
      return file ? [`${path}\t${file.mtimeMs}`] : [];
    })
    .join("\n");
};

const parseWanted = (key: string): Map<string, number> => {
  const wanted = new Map<string, number>();
  for (const line of key === "" ? [] : key.split("\n")) {
    const tab = line.lastIndexOf("\t");
    wanted.set(line.slice(0, tab), Number(line.slice(tab + 1)));
  }
  return wanted;
};

const textOf = (file: RunFileView | undefined, enabled: boolean, loaded: Loaded | undefined): FileText => {
  if (!file) {
    return MISSING;
  }
  if (!enabled) {
    return IDLE;
  }
  if (loaded?.mtimeMs === file.mtimeMs) {
    return loaded.state;
  }
  // A newer version is loading: the previous text stays on screen meanwhile.
  return loaded?.state.status === "ready" ? { status: "loading", text: loaded.state.text } : LOADING;
};

const sameText = (a: FileText | undefined, b: FileText): boolean => {
  if (a === b) {
    return true;
  }
  if (a?.status !== b.status) {
    return false;
  }
  return ("text" in a ? a.text : undefined) === ("text" in b ? b.text : undefined)
    && ("message" in a ? a.message : undefined) === ("message" in b ? b.message : undefined);
};

const sameMap = (previous: ReadonlyMap<string, FileText>, next: ReadonlyMap<string, FileText>): boolean => {
  if (previous.size !== next.size) {
    return false;
  }
  for (const [path, text] of next) {
    if (!sameText(previous.get(path), text)) {
      return false;
    }
  }
  return true;
};

/**
 * The texts of many files of the open run, through the shared file cache (3 requests at once across the app).
 * Each path has its own AbortController: a changed mtime or an unmount aborts its load, and an answer for an
 * older mtime than the one now wanted is dropped. The map keeps its identity while nothing in it changed.
 */
export const useRunTexts = (paths: readonly string[], enabled = true): ReadonlyMap<string, FileText> => {
  const { runId, files } = useRunData();
  const [loaded, setLoaded] = useState<{ runId: string; byPath: ReadonlyMap<string, Loaded> }>({ runId, byPath: new Map() });
  const requests = useRef(new Map<string, Request>());
  const key = enabled ? wantedKey(paths, files) : "";

  useEffect(() => {
    const current = requests.current;
    const wanted = parseWanted(key);
    for (const [path, request] of current) {
      if (wanted.get(path) !== request.mtimeMs) {
        request.controller.abort();
        current.delete(path);
      }
    }
    for (const [path, mtimeMs] of wanted) {
      if (current.has(path)) {
        continue;
      }
      const controller = new AbortController();
      current.set(path, { mtimeMs, controller });
      const settle = (state: Loaded["state"]): void => {
        if (controller.signal.aborted || current.get(path)?.controller !== controller) {
          return;
        }
        setLoaded(previous => {
          const base = previous.runId === runId ? previous.byPath : new Map<string, Loaded>();
          const stored = base.get(path);
          if (stored && stored.mtimeMs > mtimeMs) {
            return previous;
          }
          return { runId, byPath: new Map(base).set(path, { mtimeMs, state }) };
        });
      };
      loadRunFile(runId, path, mtimeMs, controller.signal).then(
        text => settle({ status: "ready", text }),
        (error: unknown) => settle({ status: "error", message: errorMessage(error) }),
      );
    }
  }, [runId, key]);

  // A new run starts over; leaving the page lets go of every load.
  useEffect(() => {
    const current = requests.current;
    return () => {
      for (const request of current.values()) {
        request.controller.abort();
      }
      current.clear();
    };
  }, [runId]);

  const result = useRef<ReadonlyMap<string, FileText>>(new Map());
  const byPath = loaded.runId === runId ? loaded.byPath : undefined;
  const next = new Map<string, FileText>();
  for (const path of paths) {
    next.set(path, textOf(files.get(path), enabled, byPath?.get(path)));
  }
  if (!sameMap(result.current, next)) {
    result.current = next;
  }
  return result.current;
};
