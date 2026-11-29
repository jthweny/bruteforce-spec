import type { FC } from "react";
import type { ActionState } from "../hooks/useAction.ts";
import { cn } from "../lib/cn.ts";

type ActionMessageProps = {
  state: ActionState;
  className?: string;
};

/** The outcome of an action, printed next to the button that ran it: ink on success, `bad` on failure. */
export const ActionMessage: FC<ActionMessageProps> = ({ state, className }) => {
  if (state.status === "idle" || state.status === "pending") {
    return <p role="status" className="sr-only" />;
  }
  return (
    <p role={state.status === "error" ? "alert" : "status"} className={cn("text-sm", state.status === "error" ? "text-bad" : "text-ink", className)}>
      {state.message}
    </p>
  );
};
