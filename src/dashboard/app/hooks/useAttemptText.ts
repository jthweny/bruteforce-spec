import { useRef } from "react";
import { liveFiles } from "../../api.ts";
import type { AttemptView } from "../lib/schema.ts";
import { useLiveText } from "./liveStore.ts";
import { useRunData } from "./runData.ts";
import { useRunFile } from "./useRunFile.ts";

export type AttemptPart = "thinking" | "output";

export type AttemptText =
  | { status: "live"; text: string }
  | { status: "final"; text: string }
  | { status: "loading"; text: string }
  | { status: "none" }
  | { status: "error"; message: string };

export const attemptPath = (attempt: AttemptView, part: AttemptPart): string => {
  const paths = liveFiles(attempt.promptFile);
  return part === "output" ? attempt.outputFile ?? paths.output : attempt.thinkingFile ?? paths.thinking;
};

/**
 * The thinking or answer of one attempt: the streamed text while it runs,
 * the saved file once it has finished. The store drops a finished attempt's stream, so the last streamed
 * text is kept here and stays on screen until the file loads.
 */
export const useAttemptText = (attempt: AttemptView, part: AttemptPart, enabled = true): AttemptText => {
  const { runId, files, running: runRunning } = useRunData();
  const path = attemptPath(attempt, part);
  const running = attempt.finishedAt === undefined && runRunning;
  const streamed = useLiveText(path, 0);
  const lastStreamed = useRef<{ path: string; text: string } | undefined>(undefined);
  if (streamed !== undefined) {
    lastStreamed.current = { path, text: streamed };
  }
  const liveText = streamed ?? (lastStreamed.current?.path === path ? lastStreamed.current.text : undefined);
  const file = useRunFile(runId, files.get(path), enabled && (!running || liveText === undefined));

  if (running) {
    if (liveText !== undefined) {
      return { status: "live", text: liveText };
    }
    return file.status === "ready" ? { status: "live", text: file.text } : { status: "none" };
  }
  switch (file.status) {
    case "ready":
      return { status: "final", text: file.text };
    case "error":
      return { status: "error", message: file.message };
    case "missing":
      return liveText === undefined ? { status: "none" } : { status: "final", text: liveText };
    case "idle":
    case "loading":
      return { status: "loading", text: liveText ?? "" };
    default:
      return file;
  }
};
