import { createContext, memo, use, useCallback, useRef, type FC, type MouseEvent, type ReactNode } from "react";
import { liveFiles } from "../../../api.ts";
import { useLiveTail } from "../../hooks/liveStore.ts";
import { clockJumped, useClockWhile } from "../../hooks/useClock.ts";
import { useInspectorActions, useIsOpenCall } from "../../hooks/useInspector.ts";
import { cn } from "../../lib/cn.ts";
import { CALL_STATE_LABELS, callDuration, callState, degradedTag, formatClock, openAttempt, retryLabel, shortCallLabel, type CallState } from "../../lib/format.ts";
import type { CallView } from "../../lib/schema.ts";
import { bucketFor } from "../../lib/timeline.ts";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { tag } from "../../ui/styles.ts";
import { TimelineBar, type BarState } from "../../ui/TimelineBar.tsx";
import { LiveTail } from "./LiveTail.tsx";

/** What every unit needs from the run, kept apart from RunData so a detail update does not re-render memoised units. */
export type CallUnitEnv = {
  /** Only a running run has live calls. */
  running: boolean;
  /** The thinking level most of the run's calls use. */
  usualThinking: string | undefined;
  /** The run's model. */
  runModel: string | undefined;
  /** Models whose finished calls in this run never left a thinking file: "this backend hides its thinking". */
  hidesThinking: ReadonlySet<string>;
};

export const CallUnitEnvContext = createContext<CallUnitEnv>({ running: false, usualThinking: undefined, runModel: undefined, hidesThinking: new Set() });

/** The key `hidesThinking` uses for a call's model; null is the backend's default model. */
export const modelKey = (call: CallView): string => call.model ?? "";

type CallUnitProps = {
  callId: string;
  call: CallView | undefined;
  /** head: a block unit with a body (seed head, request, critic cell); row: a 28 px list row; pill: a finish pill. */
  variant?: "head" | "row" | "pill";
  /** Shown name; defaults to the short call label (seed-07, r3·2). */
  label?: string;
  /** Extra content in the head row: a lens tag, a focus tag, Other calls' kind/model/thinking/tools cells. */
  meta?: ReactNode;
  /** Live tail lines while the call streams. */
  tail?: 0 | 2 | 3;
  /** Cells under 160 px lead with the size line. */
  narrow?: boolean;
  /** The state of a slot with no call record yet: queued, won't start, not run. */
  placeholder?: CallState;
  /** Puts the head button into its block's roving grid. */
  cell?: { row: number; col: number };
  /** Overrides the accessible name ("r3·2, edges, 3 notes, 2 merged"). */
  name?: string;
  className?: string;
  children?: ReactNode;
};

type UnitLook = {
  state: CallState;
  /** Compact time: "2:14". */
  time: string | undefined;
  /** Spoken time: "2 min". */
  spoken: string | undefined;
  /** Silent or retrying text; never empty while retrying. */
  status: readonly string[];
  /** Whether the LiveTail shows. */
  streaming: boolean;
};

const MINUTE = 60_000;

/** "45 s", "2 min", "1 h 5 min": the time in a unit's accessible name. */
const spokenDuration = (ms: number): string => {
  if (ms < MINUTE) {
    return `${Math.max(0, Math.round(ms / 1000))} s`;
  }
  const minutes = Math.round(ms / MINUTE);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** A block's time ceiling; undefined outside a block, where a unit measures against its own bucket. */
const BlockCeilingContext = createContext<number | undefined>(undefined);

/** A call is live only while it runs in a running run; a stopped run's open calls are interrupted. */
const isLiveCall = (call: CallView | undefined, env: CallUnitEnv): boolean => {
  return call !== undefined && call.status === "running" && env.running;
};

/**
 * Gives every unit in a block one time ceiling. It follows the clock only while a call in the block is live, and
 * the stepped value changes a few times per block, so memoised units (and their bars) do not re-render every tick.
 */
export const BlockCeiling: FC<{ calls: readonly CallView[]; children: ReactNode }> = ({ calls, children }) => {
  const env = use(CallUnitEnvContext);
  const live = calls.some(call => isLiveCall(call, env));
  const now = useClockWhile(live);
  let longest = 0;
  for (const call of calls) {
    if (isLiveCall(call, env) || call.attempts.at(-1)?.finishedAt !== undefined) {
      longest = Math.max(longest, callDuration(call, now));
    }
  }
  return <BlockCeilingContext.Provider value={bucketFor(longest)}>{children}</BlockCeilingContext.Provider>;
};

const BAR_STATES: Record<CallState, BarState> = {
  "running": "running",
  "silent": "silent",
  "retrying": "attempt-failed",
  "done": "done",
  "failed": "failed",
  "interrupted": "done",
  "queued": "queued",
  "not-run": "queued",
  "wont-start": "queued",
};

type UnitBarProps = {
  /** The call's elapsed time; undefined while it has none (queued, interrupted mid-attempt): an empty bar. */
  ms: number | undefined;
  state: CallState;
  live: boolean;
  track?: boolean;
  className: string;
};

/**
 * A unit's bar against its block's ceiling. Always mounted, so a call that finishes keeps the same bar: it settles
 * in place. The only consumer of the ceiling, so a ceiling step re-renders bars, not units.
 */
const UnitBar: FC<UnitBarProps> = ({ ms, state, live, track = false, className }) => {
  const ceiling = use(BlockCeilingContext) ?? bucketFor(ms ?? 0);
  return (
    <TimelineBar
      start={0}
      end={ms === undefined ? 0 : ms / ceiling}
      minShare={ms === undefined ? 0 : undefined}
      state={BAR_STATES[state]}
      motion={live ? "live" : "step"}
      snap={live && clockJumped()}
      muted
      track={track}
      className={className}
    />
  );
};

type UnitFacts = { look: UnitLook; live: boolean; ms: number | undefined };

/**
 * The unit's state, times and status lines. Only a live call subscribes to the clock and the live store; when it
 * finishes the subscriptions end but the unit stays the same component, so its StatusMark and bar change in place.
 */
const useUnitFacts = (call: CallView | undefined, placeholder: CallState | undefined, env: CallUnitEnv): UnitFacts => {
  const live = isLiveCall(call, env);
  const now = useClockWhile(live);
  const attempt = live && call !== undefined ? openAttempt(call) : undefined;
  const paths = attempt === undefined ? undefined : liveFiles(attempt.promptFile);
  const thinking = useLiveTail(paths?.thinking);
  const output = useLiveTail(paths?.output);

  if (!live || call === undefined) {
    const state = call === undefined ? (placeholder ?? "queued") : callState(call, { runRunning: env.running });
    const finished = call?.attempts.at(-1)?.finishedAt !== undefined;
    const ms = call !== undefined && finished ? callDuration(call, 0) : undefined;
    const look: UnitLook = {
      state,
      time: ms === undefined ? undefined : formatClock(ms),
      spoken: ms === undefined ? undefined : spokenDuration(ms),
      status: [],
      streaming: false,
    };
    return { look, live, ms };
  }

  const streamed = Boolean(thinking?.trim() || output?.trim());
  const state = callState(call, { runRunning: true, streamed });
  const ms = callDuration(call, now);
  let status: readonly string[] = [];
  if (state === "retrying") {
    const retry = retryLabel(call, now);
    status = [retry.label, retry.reason || "the attempt failed"];
  } else if (state === "silent") {
    status = [
      env.hidesThinking.has(modelKey(call))
        ? "this backend hides its thinking"
        : `no stream · ${formatClock(attempt === undefined ? ms : now - Date.parse(attempt.startedAt))}`,
    ];
  }
  const look: UnitLook = { state, time: formatClock(ms), spoken: spokenDuration(ms), status, streaming: state === "running" };
  return { look, live, ms };
};

/**
 * The clickable face of a call: only the head row opens the drawer. One component for every state, memoised on its
 * CallView: a call that finishes keeps its DOM, so the mark and bar animate the change instead of remounting.
 */
export const CallUnit: FC<CallUnitProps> = memo(props => {
  const env = use(CallUnitEnvContext);
  const facts = useUnitFacts(props.call, props.placeholder, env);
  return <UnitView {...props} env={env} {...facts} />;
});
CallUnit.displayName = "CallUnit";

type WithEnv = { env: CallUnitEnv };

/** Pill and head presses scale like buttons; full-width rows only change colour. */
const PRESS = "transition-[background-color,scale] duration-(--dur-press) ease-out active:scale-97";
/** The 2 px rail along a pill's or head's bottom edge; its host is relative and overflow-hidden, so it adds no height. */
const RAIL = "absolute inset-x-0 bottom-0 h-0.5";

const UnitView: FC<CallUnitProps & WithEnv & UnitFacts> = ({
  callId, call, variant = "head", label, meta, tail, narrow = false, cell, name, className, children, env, look, live, ms,
}) => {
  const { open } = useInspectorActions();
  const isOpen = useIsOpenCall(callId);
  const headRef = useRef<HTMLButtonElement>(null);
  const shown = label ?? shortCallLabel(callId);
  const spokenName = name ?? [shown, CALL_STATE_LABELS[look.state], look.spoken].filter(Boolean).join(", ");
  const retries = call !== undefined && call.attempts.length > 1 ? call.attempts.length : undefined;
  const degraded = call === undefined ? undefined : degradedTag(call, env.usualThinking, env.runModel);
  const tailLines = tail ?? (variant === "head" ? 3 : 0);

  const handleOpen = useCallback(() => {
    open(callId);
  }, [callId, open]);

  /* A click on empty body space acts as a head click; text stays selectable and chips stay their own buttons. */
  const handleBodyClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    const empty = target === event.currentTarget || (target instanceof Element && target.closest("[data-unit-space]") !== null);
    const selection = window.getSelection();
    if (empty && (selection === null || selection.isCollapsed)) {
      headRef.current?.click();
    }
  }, []);

  const cellProps = cell === undefined ? {} : { "data-cell": "", "data-row": cell.row, "data-col": cell.col };
  const facts = (
    <>
      {retries !== undefined ? <span className="font-mono text-xs text-ink-2 tabular-nums">×{retries}</span> : null}
      {degraded !== undefined ? <span className={tag()} title={`Runs at ${degraded}, below the run's usual`}>{degraded}</span> : null}
    </>
  );

  if (variant === "pill") {
    return (
      <button
        ref={headRef}
        type="button"
        aria-expanded={isOpen}
        aria-label={spokenName}
        title={look.status.join(" · ") || undefined}
        onClick={handleOpen}
        {...cellProps}
        className={cn(
          "relative inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-control border border-line bg-surface px-2 text-sm text-ink hover:bg-sunken",
          PRESS,
          isOpen && "ring-2 ring-accent",
          className,
        )}
      >
        <StatusMark state={look.state} />
        <span className="truncate font-medium">{shown}</span>
        {meta}
        {facts}
        {look.time !== undefined ? <span className="font-mono text-xs text-ink-2 tabular-nums">{look.time}</span> : null}
        <UnitBar ms={ms} state={look.state} live={live} className={RAIL} />
      </button>
    );
  }

  if (variant === "row") {
    return (
      <button
        ref={headRef}
        type="button"
        aria-expanded={isOpen}
        aria-label={spokenName}
        title={look.status.join(" · ") || undefined}
        onClick={handleOpen}
        {...cellProps}
        className={cn(
          "flex h-7 w-full min-w-0 items-center gap-3 rounded-control px-2 text-left text-sm text-ink transition-[background-color] duration-(--dur-press) ease-out hover:bg-sunken",
          isOpen && "ring-2 ring-accent ring-inset",
          className,
        )}
      >
        <span className="w-56 shrink-0 truncate font-mono">{shown}</span>
        <span className="flex min-w-0 flex-1 items-center gap-3 truncate text-ink-2">{meta}</span>
        {facts}
        {look.status.length > 0 ? <span className="max-w-64 truncate text-ink-2">{look.status.join(" · ")}</span> : null}
        <StatusMark state={look.state} />
        <UnitBar ms={ms} state={look.state} live={live} track className="h-1.5 w-18 shrink-0" />
        <span className="w-14 shrink-0 text-right font-mono text-ink-2 tabular-nums">{look.time}</span>
      </button>
    );
  }

  const showTail = look.streaming && tailLines > 0 && call !== undefined;
  const hasBody = children !== undefined || look.status.length > 0 || showTail;
  return (
    <div data-call-unit={callId} className={cn("min-w-0 rounded-control", isOpen && "ring-2 ring-accent", className)}>
      <button
        ref={headRef}
        type="button"
        aria-expanded={isOpen}
        aria-label={spokenName}
        onClick={handleOpen}
        {...cellProps}
        className={cn("relative flex h-7 w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-control px-2 text-left text-sm text-ink hover:bg-sunken", PRESS)}
      >
        <StatusMark state={look.state} />
        <span className="truncate font-mono font-semibold">{shown}</span>
        {meta}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {facts}
          {look.time !== undefined ? <span className="font-mono text-xs text-ink-2 tabular-nums">{look.time}</span> : null}
        </span>
        <UnitBar ms={ms} state={look.state} live={live} className={RAIL} />
      </button>
      {hasBody ? (
        <div onClick={handleBodyClick} className="min-w-0 px-2 pb-1.5 wrap-anywhere">
          {look.status.length > 0 ? (
            <div aria-hidden="true" data-unit-space="" className="min-w-0 text-sm text-ink-2">
              {look.status.map((line, index) => (
                <p key={index} className={cn("truncate", index > 0 && "font-mono")}>
                  {line}
                </p>
              ))}
            </div>
          ) : null}
          {showTail ? (
            <div data-unit-space="" className="cursor-pointer">
              <LiveTail call={call} lines={tailLines === 2 ? 2 : 3} narrow={narrow} />
            </div>
          ) : null}
          {children}
        </div>
      ) : null}
    </div>
  );
};
