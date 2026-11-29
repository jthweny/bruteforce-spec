import { memo, type FC } from "react";
import { cn } from "../lib/cn.ts";

/** What a bar shows. Colour is never the only signal: every caller puts a StatusMark or a word beside it. */
export type BarState = "running" | "silent" | "done" | "failed" | "attempt-failed" | "wait" | "queued";

/** live: grows linearly with the 1 s clock. step: the axis rescaled. none: no transition. */
export type BarMotion = "live" | "step" | "none";

/** Default smallest visible bar, as a share of its track: a 50 ms call can still be seen and clicked. */
export const MIN_BAR_SHARE = 0.01;

type TimelineBarProps = {
  /** Where the bar starts and ends on its track, 0..1. */
  start: number;
  end: number;
  state: BarState;
  motion?: BarMotion;
  /** The moving 45° stripe while running; only for bars at least 6 px tall. */
  stripes?: boolean;
  /** A woken background tab: jump to the current length without sweeping. */
  snap?: boolean;
  /** Draw the sunken track behind the bar. */
  track?: boolean;
  /** Finished bars rest at 40% so live work leads. */
  muted?: boolean;
  /** Smallest visible length as a share of the track, so a 50 ms call can still be seen and clicked. */
  minShare?: number;
  /** Sizes the track: height, width, radius. */
  className?: string;
};

const FILLS: Record<BarState, string> = {
  "running": "bg-accent",
  "silent": "bg-accent-soft ring-1 ring-inset ring-accent-line",
  "done": "bg-bar-done",
  "failed": "bg-bad",
  "attempt-failed": "bg-bad-soft ring-1 ring-inset ring-bad",
  "wait": "bg-wait-soft ring-1 ring-inset ring-wait",
  "queued": "border border-dashed border-line-strong",
};

const TRANSFORM_TIMING: Record<BarMotion, string> = {
  live: "transform 1000ms linear",
  step: "transform 320ms var(--ease-in-out)",
  none: "transform 0s",
};

const clamp = (value: number): number => {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
};

/**
 * A bar on a track, moved only with transforms. The outer window is shifted so its right edge sits at `end`;
 * the inner one, inside it, so its left edge sits at `start`. Their overlap is the bar, so the stripe inside is
 * never stretched, and both wrappers share one transition so their edges move together. The element stays the
 * same across state changes, so a finishing call settles in place instead of remounting.
 */
export const TimelineBar: FC<TimelineBarProps> = memo(({ start, end, state, motion = "none", stripes = false, snap = false, track = false, muted = false, minShare = MIN_BAR_SHARE, className }) => {
  const right = Math.max(clamp(end), Math.min(1, clamp(start) + minShare));
  const left = Math.min(clamp(start), right - minShare);
  const transition = `${TRANSFORM_TIMING[motion]}, background-color var(--dur-small) var(--ease-out), opacity var(--dur-small) var(--ease-out)`;
  const running = state === "running";

  return (
    <div aria-hidden="true" data-snap={snap ? "" : undefined} className={cn("relative overflow-hidden", track && "rounded-chip bg-sunken", className)}>
      <div data-timeline="" className="absolute inset-0 overflow-hidden rounded-chip" style={{ transform: `translateX(${(right - 1) * 100}%)`, transition }}>
        <div
          data-timeline=""
          className={cn("absolute inset-0 overflow-hidden rounded-chip", FILLS[state], muted && state === "done" && "opacity-40")}
          style={{ transform: `translateX(${(1 - right + left) * 100}%)`, transition }}
        >
          {stripes && <span className={cn("timeline-stripe", !running && "opacity-0 [animation-play-state:paused]")} />}
        </div>
      </div>
    </div>
  );
});
TimelineBar.displayName = "TimelineBar";
