import { tv } from "../lib/cn.ts";

/** Pressable controls: md is 28 px, sm 24 px. Only `primary` uses the accent, one per screen. A press scales to 0.97. */
export const button = tv({
  base: [
    "inline-flex items-center justify-center gap-1.5 rounded-control font-medium whitespace-nowrap select-none",
    "transition-[background-color,border-color,color,scale] duration-150 ease-out active:not-disabled:scale-97",
    "disabled:opacity-50",
  ],
  variants: {
    intent: {
      primary: "bg-accent text-on-accent hover:not-disabled:bg-accent-hover",
      secondary: "border border-line-strong bg-surface text-ink hover:not-disabled:border-ink-3 hover:not-disabled:bg-sunken",
      quiet: "text-ink-2 hover:not-disabled:bg-sunken hover:not-disabled:text-ink",
    },
    size: {
      md: "h-7 px-3 text-base",
      sm: "h-6 px-2 text-sm",
    },
  },
  defaultVariants: { intent: "secondary", size: "md" },
});

export const input = tv({
  base: [
    "w-full rounded-control border border-line-strong bg-surface px-2 text-base text-ink",
    "transition-[border-color] duration-100 hover:not-disabled:border-ink-3 focus-visible:border-accent",
    "disabled:bg-sunken",
  ],
  variants: {
    kind: {
      line: "h-7",
      area: "field-sizing-content min-h-14 max-h-64 resize-y py-1.5",
    },
    mono: { true: "font-mono text-sm" },
    invalid: { true: "border-bad" },
  },
  defaultVariants: { kind: "line" },
});

/**
 * A row of pressed-state buttons on a sunken track: Rendered/Raw, Read/Diff, the inspector sections.
 * The pressed one is a raised chip; the track is 24 px (20 px chips + 2 px padding), so it fits a 28 px header.
 * `alone` is a single toggle outside a track: pressed shows as a sunken fill instead.
 */
export const segment = tv({
  base: [
    "inline-flex h-5 items-center gap-1 rounded-chip px-2 text-sm font-medium text-ink-2",
    "transition-[background-color,color,box-shadow] duration-100 hover:text-ink",
    "aria-pressed:bg-raised aria-pressed:text-ink aria-pressed:shadow-lift aria-selected:bg-raised aria-selected:text-ink aria-selected:shadow-lift",
  ],
  variants: {
    alone: { true: "h-6 aria-pressed:bg-sunken aria-pressed:shadow-none" },
  },
});

export const segmentGroup = tv({ base: "inline-flex items-center gap-0.5 rounded-control bg-sunken p-0.5" });

/** Note chips by severity and state; 18 px tall, mono ids. */
export const chip = tv({
  base: "inline-flex h-4.5 shrink-0 items-center gap-1 rounded-chip px-1 font-mono text-xs whitespace-nowrap text-ink",
  variants: {
    kind: {
      plain: "border border-line bg-sunken",
      must: "border border-ink bg-sunken font-semibold",
      should: "border border-line bg-sunken",
      nice: "bg-sunken text-ink-2",
      rejected: "border border-line bg-sunken text-ink-2 line-through",
      pending: "border border-dashed border-ink-3 bg-surface",
      dispute: "border border-line bg-sunken",
    },
    interactive: { true: "hover:border-ink-3 hover:bg-surface" },
  },
  defaultVariants: { kind: "plain" },
});

/** An id inside running text: mono at 0.9em, ink-2, dotted underline; it takes the chip look on hover or focus. */
export const ref = tv({
  base: [
    "rounded-chip font-mono text-ref text-ink-2 underline decoration-ink-3 decoration-dotted underline-offset-2",
    "hover:bg-sunken hover:text-ink hover:no-underline focus-visible:bg-sunken focus-visible:no-underline",
  ],
});

/** Small text labels: lens, focus, severity, "quiet", "draft, streaming". */
export const tag = tv({
  base: "inline-flex h-4.5 items-center rounded-chip px-1 text-xs whitespace-nowrap",
  variants: {
    tone: {
      plain: "bg-sunken text-ink-2",
      ink: "border border-ink text-ink",
      live: "bg-accent-soft text-accent",
      wait: "bg-wait-soft text-wait",
      bad: "bg-bad-soft text-bad",
    },
  },
  defaultVariants: { tone: "plain" },
});

export const label = tv({ base: "block text-sm font-medium text-ink" });
export const help = tv({ base: "text-sm text-ink-2" });

/** The one-line status rows under the RunBar: stream trouble, stale run, failure, server lost. */
export const barLine = tv({
  base: "flex min-h-7 items-center gap-2 px-4 text-sm",
  variants: {
    tone: {
      wait: "bg-wait-soft text-wait",
      bad: "bg-bad-soft text-bad",
    },
  },
});

/** Panels. `raised` (the default): the drawer, popovers, the answer card. `surface`: in-page panels on the bg canvas. */
export const panel = tv({
  base: "border border-line",
  variants: {
    layer: {
      raised: "rounded-overlay bg-raised shadow-pop",
      surface: "rounded-panel bg-surface",
    },
  },
  defaultVariants: { layer: "raised" },
});
