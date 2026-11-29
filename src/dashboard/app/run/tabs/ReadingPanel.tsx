import type { FC, ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { panel } from "../../ui/styles.ts";

type ReadingPanelProps = {
  /** The tab's controls, laid out in a header strip above the body. */
  toolbar?: ReactNode;
  /** Names the panel as a region for screen readers. */
  label?: string;
  /** The body runs edge to edge: for row lists, whose rows bring their own padding. */
  flush?: boolean;
  children: ReactNode;
  className?: string;
};

/**
 * A tab's reading column: one surface panel on the page canvas, its controls in a header strip.
 * Not overflow-hidden, so the document outline can stay sticky; flush lists clip without becoming a scroll container.
 */
export const ReadingPanel: FC<ReadingPanelProps> = ({ toolbar, label, flush = false, children, className }) => {
  return (
    <div role={label ? "region" : undefined} aria-label={label} className={panel({ layer: "surface", class: cn("min-w-0", flush && "overflow-clip", className) })}>
      {toolbar ? <div className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1.5">{toolbar}</div> : null}
      <div className={flush ? undefined : "px-5 py-4"}>{children}</div>
    </div>
  );
};
