import { useCallback, useEffect, useMemo, useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { attemptPath } from "../../hooks/useAttemptText.ts";
import { useClock } from "../../hooks/useClock.ts";
import { useInspector } from "../../hooks/useInspector.ts";
import { durationMs, shortCallLabel } from "../../lib/format.ts";
import type { CallView } from "../../lib/schema.ts";
import { Button } from "../../ui/Button.tsx";
import { barLine } from "../../ui/styles.ts";

/** A failed run: `bad-soft`, "seed-03 failed after 3 attempts · Open", the error clamped to 2 lines with "more". */
export const FailureLine: FC = () => {
  const { detail } = useRunData();
  const { open } = useInspector();
  const [expanded, setExpanded] = useState(false);
  const call = detail.calls.findLast(item => item.status === "failed");
  const error = call?.error ?? call?.attempts.at(-1)?.error ?? detail.summary.error;
  const openCall = useCallback(() => {
    if (call) {
      open(call.id);
    }
  }, [call, open]);
  const toggle = useCallback(() => {
    setExpanded(current => !current);
  }, []);

  if (detail.summary.status !== "failed") {
    return null;
  }
  const attempts = call?.attempts.length ?? 0;
  return (
    <div role="alert" className="-mx-4 bg-bad-soft px-4 py-1.5 text-bad">
      <p className="flex min-h-6 items-center gap-2 text-base">
        {call ? (
          <>
            <span>
              {shortCallLabel(call.id)} failed after {attempts} {attempts === 1 ? "attempt" : "attempts"}
            </span>
            <span aria-hidden="true">·</span>
            <Button intent="quiet" size="sm" onClick={openCall}>
              Open
            </Button>
          </>
        ) : (
          <span>The run failed</span>
        )}
      </p>
      {error ? (
        <div className="flex items-start gap-2">
          <p className={expanded ? "font-mono text-sm break-words whitespace-pre-wrap" : "line-clamp-2 font-mono text-sm break-words"}>{error}</p>
          <Button intent="quiet" size="sm" onClick={toggle} aria-expanded={expanded} className="shrink-0">
            {expanded ? "Less" : "More"}
          </Button>
        </div>
      ) : null}
    </div>
  );
};

const STALE_GRACE_MS = 2 * 60_000;
/** Chunk times are kept to this precision, so a stream does not re-render the line on every frame. */
const CHUNK_STEP_MS = 5_000;

/** Live files of the attempts open now: a chunk on any of them is progress. */
const livePaths = (calls: readonly CallView[]): string[] => {
  return calls.flatMap(call => {
    const attempt = call.attempts.at(-1);
    return call.status === "running" && attempt && attempt.finishedAt === undefined ? [attemptPath(attempt, "output"), attemptPath(attempt, "thinking")] : [];
  });
};

/**
 * A running run whose call records, file mtimes and live chunks have not changed for the call timeout plus
 * 2 minutes: "No progress for 52 min · pid 4123 may have exited". Resume refuses a running run, so no Continue.
 */
export const StaleLine: FC = () => {
  const { detail, live } = useRunData();
  const now = useClock();
  const [lastChunk, setLastChunk] = useState(0);
  const paths = useMemo(() => livePaths(detail.calls), [detail.calls]);
  const pathsKey = paths.join("\n");

  useEffect(() => {
    const onChunk = (): void => {
      const at = Date.now();
      setLastChunk(previous => (at - previous >= CHUNK_STEP_MS ? at : previous));
    };
    const unsubscribers = pathsKey === "" ? [] : pathsKey.split("\n").map(path => live.subscribe(path, onChunk));
    return () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
  }, [live, pathsKey]);

  const { summary, state, files } = detail;
  /* Call records are files in the folder, so the newest mtime covers them as well as every other write. */
  const lastWrite = files.reduce((newest, file) => Math.max(newest, file.mtimeMs), 0);
  const lastProgress = Math.max(lastWrite, lastChunk);
  const timeout = durationMs(state.settings.callTimeout);
  if (summary.status !== "running" || timeout === undefined || lastProgress === 0 || now - lastProgress < timeout + STALE_GRACE_MS) {
    return null;
  }
  const minutes = Math.floor((now - lastProgress) / 60_000);
  return (
    <p role="status" className={barLine({ tone: "wait", class: "-mx-4" })}>
      No progress for {minutes} min · {summary.pid === undefined ? "the run's process" : `pid ${summary.pid}`} may have exited
    </p>
  );
};
