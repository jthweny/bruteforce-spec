import { useEffect, useMemo, useRef, useState, type FC } from "react";
import { RunDataContext, type RunData } from "../hooks/runData.ts";
import { FlowNavProvider } from "../hooks/useFlowNav.ts";
import { useHotkeys } from "../hooks/useHotkeys.ts";
import { InspectorProvider, useInspectorActions } from "../hooks/useInspector.ts";
import type { MetaState } from "../hooks/useMeta.ts";
import { useRunEvents } from "../hooks/useRunEvents.ts";
import { RunModelProvider, useRunModel } from "../hooks/useRunModel.ts";
import { RUN_TABS, runHref, type RunTab } from "../lib/route.ts";
import { isResearchRun } from "../lib/runModel.ts";
import { playNotificationChime } from "../lib/sound.ts";
import { NotFound } from "../shell/NotFound.tsx";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { Skeleton } from "../ui/Skeleton.tsx";
import { barLine } from "../ui/styles.ts";
import { RunBar } from "./RunBar.tsx";
import { FlowTab } from "./flow/FlowTab.tsx";
import { CallInspector } from "./inspector/CallInspector.tsx";
import { AnswerCard } from "./steer/AnswerCard.tsx";
import { FailureLine, StaleLine } from "./steer/FailureLine.tsx";
import { NeverAgainCard } from "./steer/NeverAgainCard.tsx";
import { ChampionTab } from "./tabs/ChampionTab.tsx";
import { FilesTab, openFilesPath } from "./tabs/FilesTab.tsx";
import { IntentTab } from "./tabs/IntentTab.tsx";
import { LogsTab } from "./tabs/LogsTab.tsx";
import { SpecTab } from "./tabs/SpecTab.tsx";

type RunPageProps = { id: string; tab: RunTab | undefined; call: string | undefined; meta: MetaState };
export const RunPage: FC<RunPageProps> = ({ id, tab, call, meta }) => {
  const events = useRunEvents(id);
  if (events.status === "missing") return <NotFound what={`No run called ${id} in ${meta.status === "ready" ? meta.meta.out : "the out folder"}.`} />;
  if (events.status === "loading") return <div className="space-y-2 pt-3"><Skeleton lines={2} /><p role="status" className="text-sm text-ink-2">{events.problem ?? `Loading ${id}`}</p></div>;
  return <LoadedRun id={id} tab={tab} call={call} detail={events.detail} live={events.live} problem={events.problem} />;
};

type LoadedRunProps = Omit<RunPageProps, "meta"> & { detail: RunData["detail"]; live: RunData["live"]; problem: string | undefined };
const LoadedRun: FC<LoadedRunProps> = ({ id, tab, call, detail, live, problem }) => {
  const files = useMemo(() => new Map(detail.files.map(file => [file.path, file])), [detail.files]);
  const running = detail.summary.status === "running";
  const research = isResearchRun(detail);
  const data = useMemo<RunData>(() => ({ runId: id, detail, live, files, running, research }), [id, detail, live, files, running, research]);
  const activeTab = tab ?? (detail.summary.status === "completed" ? "spec" : "calls");
  return <RunDataContext.Provider value={data}><RunModelProvider><InspectorProvider><FlowNavProvider>
    <RunContent data={data} tab={activeTab} call={call} problem={problem} />
  </FlowNavProvider></InspectorProvider></RunModelProvider></RunDataContext.Provider>;
};

type RunContentProps = { data: RunData; tab: RunTab; call: string | undefined; problem: string | undefined };
const RunContent: FC<RunContentProps> = ({ data, tab, call, problem }) => {
  const { detail, runId } = data;
  const { open } = useInspectorActions();
  const { blocks } = useRunModel();
  useHotkeys(Object.fromEntries(RUN_TABS.map((key, index) => [String(index + 1), (event: KeyboardEvent) => {
    event.preventDefault();
    location.hash = runHref(runId, key, { call });
  }])));
  const status = detail.summary.status;
  const waiting = status === "awaiting-answers";
  const previous = useRef<{ status: typeof status; done: ReadonlySet<string>; merges: ReadonlySet<string> } | undefined>(undefined);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const done = new Set(blocks.filter(block => block.state === "done").map(block => block.key));
    const merges = new Set(detail.files.filter(file => /^merges\/round-\d+\.md$/.test(file.path)).map(file => file.path));
    const old = previous.current;
    previous.current = { status, done, merges };
    if (status !== old?.status && status !== "running") {
      setAnnouncement(waiting ? "Waiting for your answers" : `Run ${status}`);
      if (old?.status === "running") {
        if (waiting) playNotificationChime("pause");
        else if (status === "completed") playNotificationChime("done");
        else if (status === "failed") playNotificationChime("failed");
      }
    } else if (old) {
      const merged = [...merges].find(path => !old.merges.has(path));
      const finished = blocks.findLast(block => done.has(block.key) && !old.done.has(block.key));
      if (merged) setAnnouncement(`Round ${Number(/\d+/.exec(merged)?.[0])} merged`);
      else if (finished) setAnnouncement(`${finished.title} finished`);
    }
  }, [detail.files, blocks, status, waiting]);
  const newest = detail.calls.at(-1);
  const Panel = PANELS[tab];
  return <article>
    <RunBar tab={tab} call={call} />
    {problem && <p role="status" className={barLine({ tone: "wait", class: "-mx-4" })}>{problem}</p>}
    <FailureLine />
    <StaleLine />
    <AnswerCard />
    <NeverAgainCard />
    <p className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>
    {!(waiting && tab === "intent") && <section aria-labelledby={`tab-${tab}`} className="pt-3">
      <ErrorBoundary resetKey={tab} onOpenCall={newest && (() => open(newest.id))} onRaw={() => openFilesPath("state.json")}><Panel /></ErrorBoundary>
    </section>}
    <ErrorBoundary resetKey={call} onRaw={call && (() => openFilesPath(`calls/${call}.json`)) || undefined}><CallInspector /></ErrorBoundary>
  </article>;
};

const PANELS: Record<RunTab, FC> = { calls: FlowTab, spec: SpecTab, champion: ChampionTab, intent: IntentTab, logs: LogsTab, files: FilesTab };
