import { useEffect, useState, type FC } from "react";
import type { MetaState } from "../hooks/useMeta.ts";
import type { RunsState } from "../hooks/useRuns.ts";
import { cn } from "../lib/cn.ts";
import { prefersReducedMotion } from "../lib/motion.ts";
import { NEW_HREF, templateHref } from "../lib/route.ts";
import { RUN_GOALS, taskTemplates, workflowTemplatesFor } from "../lib/templates.ts";
import { panel, tag } from "../ui/styles.ts";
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

/** The goals whose presets Home links to; a goal without presets (Research only) is picked on New spec itself. */
const PRESET_GOALS = RUN_GOALS.filter(goal => workflowTemplatesFor(goal.id).length > 0);

/** No sidebar: the IndexHeader as one toolbar over the `table` run list, first row focused on load. */
export const HomePage: FC<HomePageProps> = ({ runs, meta, query, onQuery, entrance }) => {
  const phase = useEntrance(entrance, runs);
  const tasteCount = meta.status === "ready" ? meta.meta.tasteCount : 0;
  return (
    <section aria-label="Runs" className="space-y-2 pb-8">
      <h1 className="sr-only">Runs</h1>
      <div className={cn(phase === "waiting" && "opacity-0", phase === "playing" && "animate-rise")} style={phase === "playing" ? HEADER_RISE : undefined}>
        <IndexHeader meta={meta} query={query} onQuery={onQuery} layout="toolbar" />
      </div>
      <div className={panel({ layer: "surface", class: "flex flex-wrap items-center justify-between gap-2 px-3 py-2" })}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <a href={NEW_HREF} className="text-sm font-medium text-ink hover:text-accent">
            Start a new spec →
          </a>
          {PRESET_GOALS.map(goal => (
            <div key={goal.id} className="flex flex-wrap items-center gap-1">
              <span className="text-xs text-ink-3">{goal.label}:</span>
              {workflowTemplatesFor(goal.id).map(template => (
                <a
                  key={template.id}
                  href={templateHref(template.id)}
                  title={`[${template.flow}] ${template.description}`}
                  className="inline-flex h-6 items-center rounded-chip border border-line bg-sunken/70 px-2 text-xs font-medium text-ink transition-colors duration-(--dur-press) hover:border-line-strong hover:text-accent"
                >
                  {template.label}
                </a>
              ))}
            </div>
          ))}
          {taskTemplates().length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-xs text-ink-3">Task templates:</span>
              {taskTemplates().map(template => (
                <a
                  key={template.id}
                  href={templateHref(template.id)}
                  title={`[${template.flow}] ${template.description}`}
                  className="inline-flex h-6 items-center rounded-chip border border-line bg-sunken/70 px-2 text-xs font-medium text-ink transition-colors duration-(--dur-press) hover:border-line-strong hover:text-accent"
                >
                  {template.label}
                </a>
              ))}
            </div>
          ) : null}
        </div>
        {tasteCount > 0 ? (
          <span className={tag()}>{tasteCount} taste {tasteCount === 1 ? "entry" : "entries"}</span>
        ) : null}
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
