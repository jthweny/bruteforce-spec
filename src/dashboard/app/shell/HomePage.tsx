import { useEffect, useState, type FC } from "react";
import type { MetaState } from "../hooks/useMeta.ts";
import type { RunsState } from "../hooks/useRuns.ts";
import { cn } from "../lib/cn.ts";
import { prefersReducedMotion } from "../lib/motion.ts";
import { IndexHeader } from "./IndexHeader.tsx";
import { riseStyle, RunList } from "./RunList.tsx";

type HomePageProps = {
  runs: RunsState;
  meta: MetaState;
  query: string;
  onQuery: (query: string) => void;
  /** This is the session's first Home, opened at boot: the entrance may play. */
  entrance: boolean;
};

/** No sidebar: the IndexHeader as one toolbar over the `table` run list, first row focused on load. */
export const HomePage: FC<HomePageProps> = ({ runs, meta, query, onQuery, entrance }) => {
  const phase = useEntrance(entrance, runs);
  return (
    <section aria-label="Runs" className="space-y-2 pb-8">
      <h1 className="sr-only">Runs</h1>
      <div className={cn(phase === "waiting" && "opacity-0", phase === "playing" && "animate-rise")} style={phase === "playing" ? HEADER_RISE : undefined}>
        <IndexHeader meta={meta} query={query} onQuery={onQuery} layout="toolbar" />
      </div>
      <RunList runs={runs} out={meta.status === "ready" ? meta.meta.out : undefined} query={query} density="table" focusFirst entering={phase === "playing"} />
    </section>
  );
};

/** The lead of the entrance: the toolbar rises 8 px over 240 ms; the table follows from 30 ms (RunList). */
const HEADER_RISE = riseStyle(0, 240, 8);

/** Longer than the last row's end (447 ms): after it the classes go, so rows the stream adds later never animate. */
const ENTRANCE_MS = 600;
/** A run list slower than this skips the entrance rather than keep the toolbar hidden. */
const WAIT_LIMIT_MS = 1000;

/** waiting: allowed, the list not loaded yet (the toolbar stays hidden). playing: classes on. off: nothing animates. */
type EntrancePhase = "waiting" | "playing" | "off";

/**
 * The one-time Home entrance: it starts when the run list first has data (never on the skeleton), ends on a timer,
 * and any key press ends it at once. Under reduced motion it never starts.
 */
const useEntrance = (allowed: boolean, runs: RunsState): EntrancePhase => {
  const [phase, setPhase] = useState<EntrancePhase>(() => (allowed && !prefersReducedMotion() ? "waiting" : "off"));
  if (phase === "waiting" && runs.runs !== undefined) {
    setPhase("playing");
  } else if (phase === "waiting" && runs.error !== undefined) {
    setPhase("off");
  }

  useEffect(() => {
    if (phase === "off") {
      return;
    }
    const end = (): void => {
      setPhase("off");
    };
    const timer = setTimeout(end, phase === "playing" ? ENTRANCE_MS : WAIT_LIMIT_MS);
    window.addEventListener("keydown", end, { capture: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", end, { capture: true });
    };
  }, [phase]);

  return phase;
};
