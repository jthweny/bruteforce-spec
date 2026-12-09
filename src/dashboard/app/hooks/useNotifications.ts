import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { NEW_HREF, runHref } from "../lib/route.ts";
import { isUnreadableRun, type RunListItem, type RunSummaryView } from "../lib/schema.ts";
import { useMemory } from "./useMemory.ts";
import type { RunsState } from "./useRuns.ts";

export type NotificationTone = "info" | "wait" | "bad" | "done";

export type DashboardNotification = {
  id: string;
  title: string;
  detail: string;
  href: string;
  tone: NotificationTone;
  createdAt: string;
  /** Persistent items remain actionable until their underlying run/proposal is answered or dismissed. */
  persistent: boolean;
  read: boolean;
};

export type NotificationsContextValue = {
  items: readonly DashboardNotification[];
  toasts: readonly DashboardNotification[];
  badgeCount: number;
  markRead: (id: string) => void;
  markAllRead: () => void;
  dismissToast: (id: string) => void;
};

const NotificationsContext = createContext<NotificationsContextValue | undefined>(undefined);
const DISMISSED_KEY = "bf-notifications-read-v1";

function loadReadIds(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveReadIds(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...ids].slice(-200)));
  } catch {
    // Ignore storage quota issues.
  }
}

/** What a completed run has ready, as its completion notice says it. */
function completedDetail(run: RunSummaryView): string {
  if (run.needsMemoryReview) {
    return "Finished — post-run memory feedback is ready.";
  }
  return run.researchReport === undefined ? "Spec and verification completed." : "research-report.md is ready to read.";
}

type NotificationsProviderProps = {
  runs: RunsState;
  children: ReactNode;
};

export const NotificationsProvider: FC<NotificationsProviderProps> = ({ runs, children }) => {
  const memory = useMemory();
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(() => loadReadIds());
  const [events, setEvents] = useState<readonly DashboardNotification[]>([]);
  const [toasts, setToasts] = useState<readonly DashboardNotification[]>([]);

  const prevRunStates = useRef<Map<string, RunSummaryView["status"]> | undefined>(undefined);
  const prevScanPhase = useRef<string | undefined>(undefined);

  const pushToastAndEvent = useCallback((item: DashboardNotification) => {
    setEvents(prev => [item, ...prev.filter(existing => existing.id !== item.id)].slice(0, 40));
    setToasts(prev => [item, ...prev.filter(existing => existing.id !== item.id)].slice(0, 4));
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(item => item.id !== id));
  }, []);

  useEffect(() => {
    if (!toasts.length) return;
    const timer = setTimeout(() => {
      setToasts(prev => prev.slice(0, -1));
    }, 5_500);
    return () => clearTimeout(timer);
  }, [toasts]);

  // Watch live run transitions (started, paused for input, completed, failed).
  useEffect(() => {
    if (!runs.runs) return;
    const validRuns = runs.runs.filter((item): item is RunSummaryView => !isUnreadableRun(item));
    if (!prevRunStates.current) {
      prevRunStates.current = new Map(validRuns.map(run => [run.id, run.status]));
      return;
    }
    const previous = prevRunStates.current;
    const nextMap = new Map<string, RunSummaryView["status"]>();

    for (const run of validRuns) {
      nextMap.set(run.id, run.status);
      const oldStatus = previous.get(run.id);
      if (oldStatus === undefined && run.status === "running") {
        pushToastAndEvent({
          id: `event-start-${run.id}`,
          title: `Run started · ${run.shortName}`,
          detail: `Running on ${run.backend}${run.model ? ` (${run.model.split("/").at(-1)})` : ""}.`,
          href: runHref(run.id, "calls"),
          tone: "info",
          createdAt: new Date().toISOString(),
          persistent: false,
          read: false,
        });
      } else if (oldStatus && oldStatus !== run.status) {
        if (run.status === "awaiting-answers") {
          const what = run.stage === "memory"
            ? "Memory contradiction check needs confirmation."
            : run.stage === "propose"
              ? "15-item spec plan is ready for your approval."
              : "Clarifying intent questions are waiting for your answers.";
          pushToastAndEvent({
            id: `event-wait-${run.id}-${run.stage}`,
            title: `Waiting for you · ${run.shortName}`,
            detail: what,
            href: runHref(run.id, "calls"),
            tone: "wait",
            createdAt: new Date().toISOString(),
            persistent: false,
            read: false,
          });
        } else if (run.status === "completed") {
          pushToastAndEvent({
            id: `event-done-${run.id}`,
            title: `Completed · ${run.shortName}`,
            detail: completedDetail(run),
            href: runHref(run.id, "spec"),
            tone: "done",
            createdAt: new Date().toISOString(),
            persistent: false,
            read: false,
          });
        } else if (run.status === "failed") {
          pushToastAndEvent({
            id: `event-fail-${run.id}`,
            title: `Failed · ${run.shortName}`,
            detail: run.error ?? `Stopped with an error at ${run.stage}.`,
            href: runHref(run.id, "calls"),
            tone: "bad",
            createdAt: new Date().toISOString(),
            persistent: false,
            read: false,
          });
        }
      }
    }
    prevRunStates.current = nextMap;
  }, [pushToastAndEvent, runs.runs]);
  // Watch harness memory scan completion.
  useEffect(() => {
    const scan = memory.scanProgress;
    if (!scan) return;
    const prev = prevScanPhase.current;
    prevScanPhase.current = scan.phase;
    if (prev && prev !== "done" && scan.phase === "done") {
      pushToastAndEvent({
        id: `scan-done-${scan.scanId}`,
        title: "Harness memory scan finished",
        detail: scan.summary ?? `Scanned ${scan.filesScanned} transcript files.`,
        href: NEW_HREF,
        tone: scan.proposal ? "wait" : "done",
        createdAt: new Date().toISOString(),
        persistent: false,
        read: false,
      });
    } else if (prev && prev !== "failed" && scan.phase === "failed") {
      pushToastAndEvent({
        id: `scan-fail-${scan.scanId}`,
        title: "Harness memory scan failed",
        detail: scan.error ?? "Check harness logs and try again.",
        href: NEW_HREF,
        tone: "bad",
        createdAt: new Date().toISOString(),
        persistent: false,
        read: false,
      });
    }
  }, [memory.scanProgress, pushToastAndEvent]);

  // Persistent actionable items:
  // 1. Paused runs waiting on user input
  // 2. Past or recent runs with pending manual memory diffs or unanswered "Never again" prompts
  // 3. Standalone harness scan memory diffs awaiting approval
  const persistentItems = useMemo<DashboardNotification[]>(() => {
    const result: DashboardNotification[] = [];
    const validRuns = (runs.runs ?? []).filter((item: RunListItem): item is RunSummaryView => !isUnreadableRun(item));
    const pendingProposals = memory.state?.pending ?? [];
    const pendingByRun = new Map(
      pendingProposals.filter(prop => Boolean(prop.runId)).map(prop => [prop.runId!, prop]),
    );

    for (const run of validRuns) {
      if (run.status === "awaiting-answers") {
        const detail = run.stage === "memory"
          ? "Confirm highlighted prompt vs. memory contradictions"
          : run.stage === "propose"
            ? "Approve or reject the 15 proposed improvements"
            : "Answer clarifying intent questions to continue";
        result.push({
          id: `waiting-${run.id}`,
          title: `Needs input · ${run.shortName}`,
          detail,
          href: runHref(run.id, "calls"),
          tone: "wait",
          createdAt: run.createdAt,
          persistent: true,
          read: false,
        });
      } else if (run.status === "completed") {
        const staged = pendingByRun.get(run.id);
        if (staged) {
          result.push({
            id: `mem-diff-${staged.id}`,
            title: `Approve memory diff · ${run.shortName}`,
            detail: `${staged.operations.length} proposed memory ${staged.operations.length === 1 ? "change" : "changes"} waiting for review`,
            href: runHref(run.id, "spec"),
            tone: "wait",
            createdAt: staged.createdAt,
            persistent: true,
            read: false,
          });
        } else if (run.needsMemoryReview) {
          result.push({
            id: `never-again-${run.id}`,
            title: `Post-run feedback · ${run.shortName}`,
            detail: "Share what worked well or went wrong in this completed run to update memory",
            href: runHref(run.id, "spec"),
            tone: "info",
            createdAt: run.createdAt,
            persistent: true,
            read: readIds.has(`never-again-${run.id}`),
          });
        }
      }
    }

    for (const prop of pendingProposals) {
      if (prop.runId) continue;
      result.push({
        id: `mem-diff-${prop.id}`,
        title: "Harness scan memory diff waiting",
        detail: prop.summary,
        href: NEW_HREF,
        tone: "wait",
        createdAt: prop.createdAt,
        persistent: true,
        read: false,
      });
    }

    return result;
  }, [memory.state?.pending, readIds, runs.runs]);

  const items = useMemo<readonly DashboardNotification[]>(() => {
    const seen = new Set(persistentItems.map(item => item.id));
    const transient = events
      .filter(item => !seen.has(item.id))
      .map(item => ({ ...item, read: readIds.has(item.id) }));
    return [...persistentItems, ...transient];
  }, [events, persistentItems, readIds]);

  const badgeCount = useMemo(
    () => items.filter(item => !item.read).length,
    [items],
  );

  const markRead = useCallback((id: string) => {
    setReadIds(prev => {
      const next = new Set(prev);
      next.add(id);
      saveReadIds(next);
      return next;
    });
  }, []);

  const markAllRead = useCallback(() => {
    setReadIds(prev => {
      const next = new Set(prev);
      for (const item of items) next.add(item.id);
      saveReadIds(next);
      return next;
    });
  }, [items]);

  const value = useMemo<NotificationsContextValue>(() => ({
    items,
    toasts,
    badgeCount,
    markRead,
    markAllRead,
    dismissToast,
  }), [badgeCount, dismissToast, items, markAllRead, markRead, toasts]);

  return createElement(NotificationsContext.Provider, { value }, children);
};

export const useNotifications = (): NotificationsContextValue => {
  const ctx = useContext(NotificationsContext);
  if (!ctx) {
    throw new Error("useNotifications must be used inside NotificationsProvider.");
  }
  return ctx;
};
