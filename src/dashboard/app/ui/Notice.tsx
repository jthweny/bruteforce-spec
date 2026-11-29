import type { FC, ReactNode } from "react";
import { tv } from "../lib/cn.ts";

const notice = tv({
  base: "text-sm",
  variants: {
    tone: {
      plain: "text-ink-2",
      bad: "bg-bad-soft text-bad",
      wait: "bg-wait-soft text-wait",
    },
    compact: {
      true: "rounded-control px-3 py-2",
      false: "rounded-panel p-3",
    },
  },
  /* Plain notes have no background, so they sit flush with the text around them. */
  compoundVariants: [{ tone: "plain", class: "px-0" }],
  defaultVariants: { tone: "plain", compact: false },
});

type NoticeProps = {
  children: ReactNode;
  tone?: "plain" | "bad" | "wait";
  compact?: boolean;
  /** "alert" for failures the reader must see, "status" for messages that change quietly. */
  role?: "alert" | "status";
  className?: string;
};

/** Empty, loading and error states: plain in ink-2, failures on bad-soft, needs-you on wait-soft. */
export const Notice: FC<NoticeProps> = ({ children, tone, compact, role, className }) => {
  return (
    <p role={role} className={notice({ tone, compact, class: className })}>
      {children}
    </p>
  );
};
