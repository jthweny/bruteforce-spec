import { useEffect, useState } from "react";
import { isInstant, prefersReducedMotion } from "../lib/motion.ts";

/** `entering`: the first frames after mounting; `open`: settled; `exiting`: still mounted while the exit plays. */
export type PresencePhase = "entering" | "open" | "exiting";

export type Presence = { mounted: boolean; phase: PresencePhase };

type PresenceState = Presence & { open: boolean; exitFor: number };

/**
 * Keeps an overlay mounted for `exitMs` after `open` turns false, so its exit can play. Interruptible: opening
 * again mid-exit cancels the unmount and the element transitions back from where it is. The exit is skipped
 * under reduced motion and when the close came from a key press (Esc), which never animates.
 */
export const usePresence = (open: boolean, exitMs: number): Presence => {
  const [state, setState] = useState<PresenceState>(() => {
    const phase = !open ? "exiting" : prefersReducedMotion() || isInstant() ? "open" : "entering";
    return { open, mounted: open, phase, exitFor: 0 };
  });

  /* Adjusted during render, so an instant close unmounts in the same commit instead of painting an exit frame. */
  let current = state;
  if (state.open !== open) {
    const still = prefersReducedMotion() || isInstant();
    const exitFor = open || still ? 0 : exitMs;
    current = open
      ? { open, mounted: true, phase: state.mounted || still ? "open" : "entering", exitFor }
      : { open, mounted: state.mounted && exitFor > 0, phase: "exiting", exitFor };
    setState(current);
  }

  const { phase, mounted, exitFor } = current;
  useEffect(() => {
    if (phase === "entering") {
      /* Two frames: the first paints the mounted start state, the second may move it. */
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          setState(previous => (previous.phase === "entering" ? { ...previous, phase: "open" } : previous));
        });
      });
      return () => {
        cancelAnimationFrame(frame);
      };
    }
    if (phase === "exiting" && mounted) {
      const timer = setTimeout(() => {
        setState(previous => (previous.phase === "exiting" ? { ...previous, mounted: false } : previous));
      }, exitFor);
      return () => {
        clearTimeout(timer);
      };
    }
    return undefined;
  }, [phase, mounted, exitFor]);

  return { mounted, phase };
};
