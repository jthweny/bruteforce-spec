import { useCallback, useId, useMemo, useState, type FC } from "react";
import type { RunsState } from "../hooks/useRuns.ts";
import { cn } from "../lib/cn.ts";
import { formatDate } from "../lib/format.ts";
import { researchSources, type ResearchSource } from "../lib/runList.ts";
import { CheckBoxTick } from "./CheckBoxTick.tsx";

/** Reports listed before "Show N older"; a ticked one stays in view however old it is. */
const RECENT_SHOWN = 5;

type UseResearchProps = {
  runs: RunsState;
  /** The run's context files; a ticked report is one of them. */
  contextPaths: readonly string[];
  /** Adds the report at this path to the context files, or takes it out again. */
  onToggle: (reportPath: string) => void;
};

/**
 * Use research, attached under the Prompt: the research-report.md of every finished run that wrote one, newest
 * first. Ticking a report adds it to this run's context files, so its planning agents read it as a source;
 * unticking removes it. The control stays in place with one line when no report exists yet.
 */
export const UseResearch: FC<UseResearchProps> = ({ runs, contextPaths, onToggle }) => {
  const headingId = useId();
  const [showAll, setShowAll] = useState(false);
  const sources = useMemo(() => researchSources(runs.runs), [runs.runs]);
  const shown = showAll ? sources : sources.filter((source, index) => index < RECENT_SHOWN || contextPaths.includes(source.path));
  const older = sources.length - shown.length;
  const toggleAll = useCallback(() => {
    setShowAll(current => !current);
  }, []);

  return (
    <div className="space-y-1.5 border-t border-line px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span id={headingId} className="shrink-0 text-sm font-medium text-ink">Use research</span>
        {shown.length > 0 ? (
          <div role="group" aria-labelledby={headingId} className="flex flex-wrap items-center gap-1.5">
            {shown.map(source => (
              <ResearchPill key={source.path} source={source} checked={contextPaths.includes(source.path)} onToggle={onToggle} />
            ))}
          </div>
        ) : null}
        {older > 0 || (showAll && sources.length > RECENT_SHOWN) ? (
          <button type="button" aria-expanded={showAll} onClick={toggleAll} className="text-xs font-medium text-accent hover:underline">
            {showAll ? "Show fewer" : `Show ${older} older`}
          </button>
        ) : null}
      </div>
      <p className="text-xs text-ink-3">{researchNote(runs, sources.length)}</p>
    </div>
  );
};

/** What ticking does, or why there is nothing to tick yet. */
const researchNote = (runs: RunsState, reports: number): string => {
  if (reports > 0) {
    return "Each ticked report (a finished run's research-report.md) is sent to this run's planning agents as a source, as one of its context files. Untick it to leave it out.";
  }
  if (runs.runs === undefined) {
    return "Looking for research reports.";
  }
  return "No research reports yet: a finished Research only run adds its research-report.md here.";
};

type ResearchPillProps = {
  source: ResearchSource;
  checked: boolean;
  onToggle: (reportPath: string) => void;
};

/** One finished research run by name and start date; ticked means its report rides along as a context file. */
const ResearchPill: FC<ResearchPillProps> = ({ source, checked, onToggle }) => {
  const toggle = useCallback(() => {
    onToggle(source.path);
  }, [onToggle, source.path]);

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={toggle}
      title={checked
        ? `${source.path} is attached as a context file. Click to leave it out of this run.`
        : `Send ${source.path} to this run's planning agents as a source`}
      className={cn(
        "group inline-flex items-center gap-1.5 rounded-control border px-2 py-1 text-left text-xs transition-[background-color,border-color,transform] duration-(--dur-press) active:scale-97",
        checked ? "border-accent-line bg-accent-soft text-ink" : "border-line-strong bg-surface text-ink hover:border-accent-line",
      )}
    >
      <CheckBoxTick checked={checked} />
      <span className="max-w-56 truncate font-medium">{source.name}</span>
      <span className="shrink-0 text-ink-3 tabular-nums">{formatDate(source.createdAt)}</span>
    </button>
  );
};
