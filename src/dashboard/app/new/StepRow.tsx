import { useId, type FC, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { Button } from "../ui/Button.tsx";

type StepRowProps = {
  number: number;
  title: string;
  /** done: a 32 px summary row with Edit; open: the step's fields; ahead: not reached yet. */
  state: "done" | "open" | "ahead";
  summary?: string;
  onEdit?: () => void;
  /** The open step's body; its title labels it. */
  children?: ReactNode;
};

const NUMBER = "w-5 shrink-0 font-mono text-xs text-ink-2 tabular-nums";

/** One of the seven New spec steps. */
export const StepRow: FC<StepRowProps> = ({ number, title, state, summary, onEdit, children }) => {
  const titleId = useId();

  if (state === "open") {
    return (
      <li role="group" aria-labelledby={titleId} aria-current="step" className="border-b border-line px-3 pb-4 last:border-b-0">
        <div className="flex h-8 items-center gap-2">
          <span className={NUMBER}>{number}</span>
          <h2 id={titleId} className="text-md font-heading tracking-heading text-ink">
            {title}
          </h2>
        </div>
        <div className="pl-7">{children}</div>
      </li>
    );
  }
  return (
    <li className="flex h-8 items-center gap-2 border-b border-line px-3 last:border-b-0">
      <span className={NUMBER}>{number}</span>
      <span className={cn("shrink-0 text-base", state === "done" ? "font-medium text-ink" : "text-ink-2")}>{title}</span>
      {state === "done" ? (
        <>
          <span title={summary} className="min-w-0 flex-1 truncate text-sm text-ink-2">
            {summary}
          </span>
          <Button intent="quiet" size="sm" onClick={onEdit} aria-label={`Edit ${title}`}>
            Edit
          </Button>
        </>
      ) : null}
    </li>
  );
};
