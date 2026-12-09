import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FC } from "react";
import type { ResumeRequest } from "../../api.ts";
import { useRunData } from "../hooks/runData.ts";
import { useClock } from "../hooks/useClock.ts";
import { useInspector } from "../hooks/useInspector.ts";
import { useResumeForm } from "../hooks/useResumeForm.ts";
import { useRunActions, useStopping, type RunAction } from "../hooks/useRunActions.ts";
import { cn } from "../lib/cn.ts";
import { formatClock, formatDate, formatLimit } from "../lib/format.ts";
import { useFlash } from "../lib/motion.ts";
import { HOME_HREF, RUN_TABS, runHref, runTabLabel, type RunTab } from "../lib/route.ts";
import type { RunDetailView } from "../lib/schema.ts";
import { Button } from "../ui/Button.tsx";
import { StatusMark } from "../ui/StatusMark.tsx";
import { barLine } from "../ui/styles.ts";
import { StageRail, StageShareStrip } from "./StageRail.tsx";
import { StopButton } from "./steer/StopButton.tsx";
import { SteerPopover } from "./steer/SteerPopover.tsx";

import { QuotaNotice } from "./steer/ResumeOptions.tsx";
type RunBarProps = {
  tab: RunTab;
  /** The call open in the drawer; tab links keep it. */
  call: string | undefined;
};

/** Which control last ran resume: Steer shows its outcome in its popover, the others under the bar. */
type ResumeSource = "continue" | "steer" | "queued";

/** Rows wrap below this width, so the rail never folds there. */
const WIDE_QUERY = "(min-width: 1024px)";

/** One accent wash on the champion badge, the length of the `flash-wash` animation. */
const CHAMPION_FLASH_MS = 1200;

/** A stable `fires` for useFlash: only a newer champion, the first one (0 → 1) included. */
const isNewChampion = (previous: number, next: number): boolean => {
  return next > previous;
};

/**
 * The sticky 64 px bar. Row 1: the run name, status, the tab links and the status action.
 * Row 2: the StageRail and the facts in a fixed order; a 3 px stage-share strip sits on the bottom border.
 * It owns the Steer form state and the queued follow-up.
 */
export const RunBar: FC<RunBarProps> = ({ tab, call }) => {
  const { runId, detail, research } = useRunData();
  const { summary } = detail;
  const actions = useRunActions(runId, summary.status);
  const form = useResumeForm(runId, detail.resume);
  const { stopping, requestedAt } = useStopping();
  const [queued, setQueued] = useState<ResumeRequest | undefined>(undefined);
  const [source, setSource] = useState<ResumeSource>("continue");
  const { resume } = actions;
  const { clear: clearForm } = form;
  /* At the top level, not inside the badge's branch: the badge mounts with the first champion, which must flash too. */
  const championFlash = useFlash(summary.championVersion, CHAMPION_FLASH_MS, isNewChampion);

  const queue = useCallback(() => {
    setQueued(form.request);
  }, [form.request]);
  const cancelQueued = useCallback(() => {
    setQueued(undefined);
  }, []);

  /* The queued follow-up goes out from this tab once the run has stopped; a closed tab only leaves the Steer draft. */
  const resumeRun = resume.run;
  useEffect(() => {
    if (queued === undefined || summary.status === "running" || summary.status === "awaiting-answers") {
      return;
    }
    setSource("queued");
    resumeRun(queued);
    setQueued(undefined);
  }, [queued, resumeRun, summary.status]);

  useEffect(() => {
    if (resume.state.status === "done") {
      clearForm();
    }
  }, [clearForm, resume.state.status]);

  const continueRun = useCallback(() => {
    setSource("continue");
    resumeRun(form.request);
  }, [form.request, resumeRun]);
  const steerResume: RunAction<[request: ResumeRequest]> = {
    ...resume,
    run: (request: ResumeRequest) => {
      setSource("steer");
      resumeRun(request);
    },
  };

  const runningCalls = detail.calls.filter(item => item.status === "running").length;
  const hasFailedBuildCalls = detail.calls.some(item => item.status === "failed" && item.id.startsWith("build-"));
  const unfinishedBuild = Boolean(
    detail.state.settings.build
    && !detail.state.written?.effects.includes("build-applied")
    && !detail.state.buildSummary?.rolledBack
    && (summary.stage === "build" || summary.stage === "verify" || hasFailedBuildCalls),
  );
  const canContinue = summary.status === "stopped" || summary.status === "paused" || summary.status === "failed" || (summary.status === "completed" && unfinishedBuild);
  const title = `${summary.id} · started ${formatDate(summary.createdAt)} · ${summary.backend} · ${summary.model ?? "default model"}`;
  const failedAction = actions.stop.state.status === "error" ? actions.stop.state : resume.state.status === "error" && source !== "steer" ? resume.state : undefined;
  return (
    <>
      <header className="sticky top-0 z-20 -mx-4 border-b border-line-solid bg-surface px-4 lg:h-16">
        <div className="flex min-h-9 flex-wrap items-center gap-x-3 lg:h-9 lg:flex-nowrap">
          <a href={HOME_HREF} className="text-base text-ink-2 hover:text-ink lg:hidden">
            Runs
          </a>
          <h1 title={title} className="min-w-0 truncate font-title text-md tracking-title text-ink">
            {summary.shortName}
          </h1>
          <StatusMark state={stopping ? "stopping" : summary.status} withWord className="shrink-0" />
          <TabLinks runId={runId} active={tab} call={call} research={research} />
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {summary.status === "running" ? (
              <StopButton stop={actions.stop} stopping={stopping} requestedAt={requestedAt} runningCalls={runningCalls} form={form} onQueue={queue} />
            ) : null}
            {canContinue ? (
              <>
                <Button intent="primary" onClick={continueRun} disabled={resume.pending}>
                  {summary.status === "paused" ? "Save and continue" : summary.status === "completed" && unfinishedBuild ? "Retry build" : "Continue"}
                </Button>
                <SteerPopover variant="continue" form={form} resume={steerResume} />
              </>
            ) : null}
            {summary.status === "completed" && !unfinishedBuild ? <SteerPopover variant="keep-going" form={form} resume={steerResume} /> : null}
          </div>
        </div>
        <FactsRow tab={tab} detail={detail} championFlash={championFlash} />
        <StageShareStrip />
      </header>
      <QuotaNotice />
      {queued !== undefined && summary.status === "running" ? (
        <p role="status" className={barLine({ class: "bg-sunken text-ink" })}>
          Follow-up queued · sends when the run stops ·
          <Button intent="quiet" size="sm" onClick={cancelQueued}>
            Cancel
          </Button>
        </p>
      ) : null}
      {failedAction ? (
        <p role="alert" className={barLine({ tone: "bad" })}>
          {failedAction.message}
        </p>
      ) : null}
    </>
  );
};

type TabLinksProps = {
  runId: string;
  active: RunTab;
  call: string | undefined;
  /** A research-only run: its second tab reads Report instead of Spec. */
  research: boolean;
};

/** Flow · Spec (Report on a research-only run) · Champion · Intent · Logs · Files as links, each keeping the open call; keys 1–6. */
const TabLinks: FC<TabLinksProps> = ({ runId, active, call, research }) => {
  return (
    <nav aria-label="Run sections" className="min-w-0 max-w-full self-stretch overflow-x-auto lg:shrink-0">
      <ul className="flex h-full">
        {RUN_TABS.map((tab, index) => (
          <li key={tab} className="flex">
            <a
              id={`tab-${tab}`}
              href={runHref(runId, tab, { call })}
              aria-current={tab === active ? "page" : undefined}
              aria-keyshortcuts={String(index + 1)}
              title={`${runTabLabel(tab, research)} (${index + 1})`}
              className={cn(
                "flex min-h-9 items-center border-b-2 px-2 text-base font-medium",
                tab === active ? "border-accent text-ink" : "border-transparent text-ink-2 hover:text-ink",
              )}
            >
              {runTabLabel(tab, research)}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
};

type FactsRowProps = {
  tab: RunTab;
  detail: RunDetailView;
  /** The champion badge washes once after a new champion. */
  championFlash: boolean;
};

/**
 * Row 2: the rail left, the facts right (calls, active time over the limit, champion, last decision, Follow).
 * It never wraps at 1024 px and up: the last decision truncates first, then the rail folds its finished blocks.
 */
const FactsRow: FC<FactsRowProps> = ({ tab, detail, championFlash }) => {
  const { summary } = detail;
  const rowRef = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState(false);
  /* The row width the unfolded rail needed; the rail unfolds once the row is that wide again. */
  const neededRef = useRef(0);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) {
      return;
    }
    const wide = window.matchMedia(WIDE_QUERY);
    const measure = (): void => {
      if (!wide.matches) {
        setFolded(false);
        return;
      }
      if (!folded && row.scrollWidth > row.clientWidth + 1) {
        neededRef.current = row.scrollWidth;
        setFolded(true);
      } else if (folded && row.clientWidth >= neededRef.current) {
        setFolded(false);
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    for (const child of row.children) {
      observer.observe(child);
    }
    wide.addEventListener("change", measure);
    measure();
    return () => {
      observer.disconnect();
      wide.removeEventListener("change", measure);
    };
  }, [folded]);

  return (
    <div ref={rowRef} className="flex min-h-7 flex-wrap items-center gap-x-3 lg:h-7 lg:flex-nowrap lg:overflow-hidden">
      <div className="min-w-0 max-w-full overflow-x-auto lg:shrink-0">
        <StageRail folded={folded} />
      </div>
      <dl className="ml-auto flex min-w-0 items-center gap-x-3 text-sm text-ink-2">
        <dt className="sr-only">Calls</dt>
        <dd title="Calls used of the most allowed" className="shrink-0 font-mono whitespace-nowrap tabular-nums">
          {summary.calls}/{summary.maxCalls}
        </dd>
        <dt className="sr-only">Active time</dt>
        <dd className="shrink-0 font-mono whitespace-nowrap tabular-nums">
          <ActiveTime detail={detail} />
        </dd>
        {summary.championVersion > 0 ? (
          <>
            <dt className="sr-only">Champion</dt>
            <dd className={cn("shrink-0 rounded-chip font-mono whitespace-nowrap", championFlash && "flash-wash")}>v{summary.championVersion}</dd>
          </>
        ) : null}
        {summary.lastDecision ? (
          <>
            <dt className="sr-only">Last decision</dt>
            <dd title={summary.lastDecision} className="min-w-0 truncate">
              {summary.lastDecision}
            </dd>
          </>
        ) : null}
      </dl>
      {tab === "calls" ? <FollowSwitch /> : null}
    </div>
  );
};

type ActiveTimeProps = {
  detail: RunDetailView;
};

/** Active time over the limit, ticking locally while running: activeMs plus the time since the last detail, never going down. */
const ActiveTime: FC<ActiveTimeProps> = ({ detail }) => {
  const { activeMs, status, timeLimit } = detail.summary;
  const now = useClock();
  const [arrival, setArrival] = useState({ detail, at: Date.now() });
  if (arrival.detail !== detail) {
    setArrival({ detail, at: Date.now() });
  }
  const shownRef = useRef(0);
  const ticking = status === "running" ? activeMs + Math.max(0, now - arrival.at) : activeMs;
  const shown = Math.max(ticking, shownRef.current);
  useEffect(() => {
    shownRef.current = shown;
  }, [shown]);

  return (
    <span title="Active time over the time limit">
      {formatClock(shown)}
      {timeLimit ? ` / ${formatLimit(timeLimit)}` : null}
    </span>
  );
};

/** On the Flow tab: "Follow", or "Follow paused · f" after manual input; `f` or a click resumes. */
const FollowSwitch: FC = () => {
  const { follow, followPaused, toggleFollow } = useInspector();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={follow && !followPaused}
      aria-keyshortcuts="f"
      title="Follow the newest block (f)"
      onClick={toggleFollow}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-control px-1.5 text-sm whitespace-nowrap hover:bg-sunken",
        follow && !followPaused ? "text-ink" : "text-ink-2",
      )}
    >
      <span aria-hidden="true" className={cn("size-2 rounded-full border", follow && !followPaused ? "border-accent bg-accent" : "border-ink-3")} />
      {followPaused ? "Follow paused · f" : "Follow"}
    </button>
  );
};
