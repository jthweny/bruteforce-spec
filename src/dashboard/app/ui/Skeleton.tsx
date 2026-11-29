import type { FC } from "react";
import { cn } from "../lib/cn.ts";

/** Real row heights: chip lines 18 px, list rows 28 px, two-line rows 40 px. */
const ROW_HEIGHTS = { 18: "h-4.5", 28: "h-7", 40: "h-10" } as const;

/** Varied bar widths, so a stack of lines reads as text rather than a block. */
const WIDTHS = ["w-full", "w-11/12", "w-5/6", "w-3/4"] as const;

type SkeletonProps = {
  lines: number;
  height?: keyof typeof ROW_HEIGHTS;
  className?: string;
};

/** Still `sunken` bars at the final row heights, so nothing jumps when the content lands. No shimmer. */
export const Skeleton: FC<SkeletonProps> = ({ lines, height = 28, className }) => {
  return (
    <div className={className}>
      <span className="sr-only">Loading</span>
      <div aria-hidden="true">
        {Array.from({ length: lines }, (_, index) => (
          <div key={index} className={cn("py-1", ROW_HEIGHTS[height])}>
            <div className={cn("h-full rounded-chip bg-sunken", WIDTHS[index % WIDTHS.length])} />
          </div>
        ))}
      </div>
    </div>
  );
};
