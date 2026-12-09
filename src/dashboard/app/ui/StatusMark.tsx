import { useLayoutEffect, useRef, useState, type FC, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { MARK_LABELS, type MarkState } from "../lib/format.ts";
import { isInstant, prefersReducedMotion } from "../lib/motion.ts";

type Glyph = "live" | "wait" | "failed" | "halted" | "check" | "queued" | "retry" | "unrun";

const GLYPHS: Record<MarkState, Glyph> = {
  "running": "live",
  "silent": "live",
  "awaiting-answers": "wait",
  "failed": "failed",
  "stopped": "halted",
  "paused": "wait",
  "stopping": "halted",
  "interrupted": "halted",
  "done": "check",
  "completed": "check",
  "queued": "queued",
  "retrying": "retry",
  "not-run": "unrun",
  "wont-start": "unrun",
};

/** The word's colour: only live, waiting and failed carry colour; finished things are ink. */
const WORD_TONES: Record<Glyph, string> = {
  live: "text-ink",
  wait: "text-wait",
  failed: "text-bad",
  halted: "text-ink",
  check: "text-ink",
  queued: "text-ink-2",
  retry: "text-ink",
  unrun: "text-ink-2",
};

const RING = 3.75;

/** Each glyph is a different shape, so colour is never the only cue. */
const SHAPES: Record<Glyph, ReactNode> = {
  live: (
    <g className="text-accent">
      <circle cx="5" cy="5" r="3" fill="currentColor" className="origin-center animate-live transform-fill" />
      <circle cx="5" cy="5" r="3" fill="currentColor" />
    </g>
  ),
  wait: (
    <g className="text-wait" fill="currentColor">
      <rect x="2" y="1.5" width="2" height="7" rx="0.5" />
      <rect x="6" y="1.5" width="2" height="7" rx="0.5" />
    </g>
  ),
  failed: <path d="M2 2 8 8M8 2 2 8" className="text-bad" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" fill="none" />,
  halted: <rect x="2" y="2" width="6" height="6" rx="0.75" className="text-ink-3" fill="currentColor" />,
  check: <path d="M1.5 5.25 4 7.75 8.5 2.25" className="text-ink" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />,
  queued: <circle cx="5" cy="5" r={RING} className="text-ink-3" stroke="currentColor" strokeWidth="1.25" strokeDasharray="2 1.6" fill="none" />,
  retry: (
    <g className="text-ink-2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <path d="M8.2 5a3.2 3.2 0 1 1-1-2.3" />
      <path d="M7.6 0.9 7.3 2.8 5.4 2.5" />
    </g>
  ),
  unrun: <circle cx="5" cy="5" r={RING} className="text-ink-3" stroke="currentColor" strokeWidth="1.25" strokeDasharray="0.01 1.9" strokeLinecap="round" fill="none" />,
};

/** The mark-in/mark-out keyframes run 180 ms; the overlap is dropped on a timer, so it cannot stick when animations are off. */
const SETTLE_MS = 200;

/**
 * True for a moment after the glyph changes from live to check at runtime: the call finished while on screen.
 * The previous glyph starts as the current one, so a mount (or a tab switch, which remounts) never plays it.
 * A layout effect, so the check never paints alone before the cross-fade starts.
 */
const useSettling = (glyph: Glyph): boolean => {
  const previous = useRef(glyph);
  const [settling, setSettling] = useState(false);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = glyph;
    if (before !== "live" || glyph !== "check" || prefersReducedMotion() || isInstant()) {
      return;
    }
    setSettling(true);
    const timer = setTimeout(() => {
      setSettling(false);
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      setSettling(false);
    };
  }, [glyph]);
  return settling && glyph === "check";
};

type StatusMarkProps = {
  state: MarkState;
  /** Shows the state's word beside the glyph: the RunBar and the drawer. Dense spots leave it off. */
  withWord?: boolean;
  /** Hover text; defaults to the state's word. */
  title?: string;
  className?: string;
};

/** A 10 px glyph for a run or call state; screen readers always get the word. A finishing call's dot cross-fades into the check. */
export const StatusMark: FC<StatusMarkProps> = ({ state, withWord = false, title, className }) => {
  const glyph = GLYPHS[state];
  const word = MARK_LABELS[state];
  const settling = useSettling(glyph);
  return (
    <span title={title ?? (withWord ? undefined : word)} className={cn("inline-flex shrink-0 items-center gap-1.5", withWord && cn("text-sm", WORD_TONES[glyph]), className)}>
      <svg aria-hidden="true" viewBox="0 0 10 10" className="size-2.5 shrink-0 overflow-visible">
        {settling ? (
          <>
            <g className="origin-center animate-mark-out transform-fill">{SHAPES.live}</g>
            <g className="origin-center animate-mark-in transform-fill">{SHAPES.check}</g>
          </>
        ) : (
          SHAPES[glyph]
        )}
      </svg>
      <span className={withWord ? undefined : "sr-only"}>{word}</span>
    </span>
  );
};
