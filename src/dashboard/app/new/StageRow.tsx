import { createContext, useCallback, useContext, useId, useState, type ChangeEvent, type FC, type ReactNode } from "react";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import { cn } from "../lib/cn.ts";
import { stageNumber, stageStatus, stageSwitch, type StageId, type StagePin, type StageRowId } from "../lib/setup.ts";

export type StageProps = { setup: NewSpec };

/** Rows of a roomy group are taller and their controls larger. */
const RoomyContext = createContext(false);

type StageGroupProps = {
  title: string;
  /** Controls for the whole group, or a line on how to read it, shown at the right of its heading. */
  aside?: ReactNode;
  /** The group holds the steps the picked goal still runs, the ones the user sets most: its rows get more room. */
  roomy?: boolean;
  children: ReactNode;
};

/** A run phase heading over its stage rows. */
export const StageGroup: FC<StageGroupProps> = ({ title, aside, roomy = false, children }) => {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="border-t border-line first:border-t-0">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2 bg-sunken/60 px-3 py-1">
        <h2 id={headingId} className={cn("text-sm font-medium", roomy ? "text-ink" : "text-ink-2")}>{title}</h2>
        {aside}
      </div>
      <RoomyContext.Provider value={roomy}>
        <ol className="border-t border-line">{children}</ol>
      </RoomyContext.Provider>
    </section>
  );
};

type RowFrameProps = {
  /** The row's place in run order; blank for a row the picked goal never runs. */
  number: number | undefined;
  /** The first line of the left column: the stage's switch and name, or its name alone. */
  heading: ReactNode;
  /** What the row does, in one line. */
  hint: string;
  locked: boolean;
  /** Hover or focus anywhere over the row; a locked row opens its reason with it. */
  onHover: (hovered: boolean) => void;
  children: ReactNode;
};

/** The two columns every row of the stage list shares: number, name and description on the left, settings on the right. */
const RowFrame: FC<RowFrameProps> = ({ number, heading, hint, locked, onHover, children }) => {
  const roomy = useContext(RoomyContext);
  const enter = useCallback(() => {
    onHover(true);
  }, [onHover]);
  const leave = useCallback(() => {
    onHover(false);
  }, [onHover]);

  return (
    <li
      onMouseEnter={enter}
      onMouseLeave={leave}
      onFocus={enter}
      onBlur={leave}
      className={cn(
        "flex flex-col gap-1 border-t border-line px-3 first:border-t-0 sm:flex-row sm:gap-3",
        roomy ? "py-3.5" : "py-2",
        locked && "cursor-not-allowed",
      )}
    >
      <div className="shrink-0 sm:w-48">
        <div className="flex h-6 items-center gap-2">
          <span className="w-4 shrink-0 text-right font-mono text-xs tabular-nums text-ink-3">{number}</span>
          {heading}
        </div>
        <p className="pl-6 text-xs text-ink-3">{hint}</p>
      </div>
      <div className="group/stage relative min-w-0 flex-1 pl-6 sm:py-0.5 sm:pl-0">{children}</div>
    </li>
  );
};

type RowSettingsProps = {
  /** The row cannot run as set: its settings are dimmed and out of reach. */
  dimmed: boolean;
  children: ReactNode;
};

/** A row's settings in one wrapping line; in a roomy group they are spaced out and a size larger, so each is easy to press. */
const RowSettings: FC<RowSettingsProps> = ({ dimmed, children }) => {
  const roomy = useContext(RoomyContext);
  return (
    <div
      inert={dimmed}
      className={cn("flex flex-wrap items-center", roomy ? "gap-x-4 gap-y-2.5 [zoom:1.1]" : "gap-x-3 gap-y-1.5", dimmed && "opacity-45")}
    >
      {children}
    </div>
  );
};

type StageRowProps = StageProps & {
  /** The stage whose switch, locks and blockers the row shows. */
  id: Exclude<StageId, "intent">;
  /** The row's own place in the list when it is not the stage's, as for Judges under a goal that runs them as a step of their own. */
  row?: StageRowId;
  title: string;
  /** What the stage does, in one line. */
  hint: string;
  children?: ReactNode;
};

/**
 * One pipeline stage: its number, switch and name, what it does, and its settings inline.
 * - Blocked stages (conflicting with another stage switch) dim with a one-click fix.
 * - Locked stages (the picked goal or active template contradicts them) cannot be turned on; hovering anywhere
 *   over the stage reveals the written reason and what to pick instead.
 * - Held stages (the picked goal needs them) stay on with a disabled switch and say why under their settings.
 */
export const StageRow: FC<StageRowProps> = ({ setup, id, row = id, title, hint, children }) => {
  const { draft, setStage, apply } = setup;
  const roomy = useContext(RoomyContext);
  const [hovered, setHovered] = useState(false);
  const status = stageStatus(id, draft);
  const switchedOn = stageSwitch(id, draft);
  const greyed = status.state !== "on";
  const locked = status.state === "locked";
  const held = status.state === "on" ? status.heldBy : undefined;
  const pinned = locked || held !== undefined;
  const reasonId = useId();

  const onSwitch = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setStage(id, event.currentTarget.checked);
  }, [id, setStage]);

  const enable = useCallback(() => {
    if (status.state === "blocked") {
      apply(status.fix);
      return;
    }
    if (status.state === "off") {
      setStage(id, true);
    }
  }, [apply, id, setStage, status]);

  const titleClass = cn("truncate font-medium", roomy ? "text-base" : "text-sm", greyed ? "text-ink-3" : "text-ink");
  const action = status.state === "blocked" ? status.fix.label : `Turn on ${title}`;
  const heading = switchedOn === undefined ? (
    <span className={titleClass}>{title}</span>
  ) : (
    <label
      aria-describedby={greyed || held ? reasonId : undefined}
      className={cn("flex min-w-0 items-center gap-1.5", pinned && "cursor-not-allowed")}
    >
      <input
        type="checkbox"
        role="switch"
        checked={status.state === "on" && (switchedOn || held !== undefined)}
        disabled={status.state === "blocked" || pinned}
        onChange={onSwitch}
        className={cn("size-3.5 shrink-0 accent-accent", pinned && "cursor-not-allowed")}
      />
      <span className={titleClass}>{title}</span>
    </label>
  );

  return (
    <RowFrame number={stageNumber(row, draft)} heading={heading} hint={hint} locked={locked} onHover={setHovered}>
      <RowSettings dimmed={greyed}>{children}</RowSettings>

      {held ? (
        <p id={reasonId} className="mt-1 text-xs text-ink-3">{held.reason}</p>
      ) : locked ? (
        <LockBar id={reasonId} by={status.by} reason={status.reason} expanded={hovered} />
      ) : greyed ? (
        <>
          <p id={reasonId} className="mt-1 text-xs text-ink-2 transition-colors duration-(--dur-press) group-hover/stage:text-ink">
            {status.state === "blocked" ? status.reason : "Off."} <span className="font-medium text-accent">{action}</span>
          </p>
          <button
            type="button"
            onClick={enable}
            aria-label={action}
            aria-describedby={reasonId}
            title={status.state === "blocked" ? `${status.reason} Click: ${action}.` : `Click to turn on ${title}.`}
            className="absolute inset-0 rounded-control transition-colors duration-(--dur-press) hover:bg-sunken/50"
          />
        </>
      ) : null}
    </RowFrame>
  );
};

type LockedOptionRowProps = {
  title: string;
  /** What the switch does, in one line. */
  hint: string;
  /** Who locked it off and why, for its yellow bar. */
  lock: StagePin;
  /** The switch as it sits elsewhere on the page, shown dimmed. */
  children: ReactNode;
};

/**
 * A switch that is not a stage of its own (Quick spec, the Fresh-eyes review), listed among the rows the picked goal
 * locks off so it stays visible with its reason.
 */
export const LockedOptionRow: FC<LockedOptionRowProps> = ({ title, hint, lock, children }) => {
  const [hovered, setHovered] = useState(false);
  const reasonId = useId();
  return (
    <RowFrame
      number={undefined}
      heading={<span className="truncate text-sm font-medium text-ink-3">{title}</span>}
      hint={hint}
      locked
      onHover={setHovered}
    >
      <RowSettings dimmed>{children}</RowSettings>
      <LockBar id={reasonId} by={lock.by} reason={lock.reason} expanded={hovered} />
    </RowFrame>
  );
};

type LockBarProps = {
  id: string;
  by: string;
  reason: string;
  /** Shows the full reason; callers pass hover or focus anywhere over what is locked. */
  expanded: boolean;
};

/** The one yellow "Locked off by …" bar for a stage the picked goal or active template keeps off. */
export const LockBar: FC<LockBarProps> = ({ id, by, reason, expanded }) => {
  return (
    <div
      id={id}
      role="status"
      className={cn(
        "mt-1.5 rounded-control border px-2.5 py-1.5 text-xs transition-[background-color,border-color,color] duration-(--dur-press)",
        expanded ? "border-wait bg-wait-soft text-wait" : "border-wait/40 bg-wait-soft/65 text-wait",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5 font-medium">
        <span>Locked off by {by}</span>
        {!expanded ? <span className="font-normal opacity-80">— hover to see why</span> : null}
      </div>
      {expanded ? <p className="mt-1 leading-relaxed text-ink">{reason}</p> : null}
    </div>
  );
};
