import type { FC } from "react";
import { cn } from "../lib/cn.ts";

type CheckBoxTickProps = {
  checked: boolean;
};

/** The tactile tick on checkbox pills (task templates, Use research); its border follows the hover of a `group` parent. */
export const CheckBoxTick: FC<CheckBoxTickProps> = ({ checked }) => {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-3.5 shrink-0 items-center justify-center rounded-chip border transition-[background-color,border-color,color] duration-(--dur-press)",
        checked
          ? "border-accent bg-accent text-on-accent"
          : "border-line-strong bg-surface text-transparent group-hover:border-accent",
      )}
    >
      <svg viewBox="0 0 12 12" className="size-2.5">
        <path d="M2.5 6.2 5 8.7 9.5 3.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </svg>
    </span>
  );
};
