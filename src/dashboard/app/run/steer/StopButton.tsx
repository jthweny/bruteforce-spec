import { useCallback, useEffect, useId, type FC, type FormEvent } from "react";
import type { ResumeForm } from "../../hooks/useResumeForm.ts";
import type { RunAction } from "../../hooks/useRunActions.ts";
import { formatDate } from "../../lib/format.ts";
import { ActionMessage } from "../../ui/ActionMessage.tsx";
import { Button } from "../../ui/Button.tsx";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { hidePopover, Popover } from "../../ui/Popover.tsx";
import { StatusMark } from "../../ui/StatusMark.tsx";
import { button } from "../../ui/styles.ts";
import { ResumeOptions } from "./ResumeOptions.tsx";
import { SteerFields } from "./SteerPopover.tsx";

type StopButtonProps = {
  stop: RunAction<[]>;
  stopping: boolean;
  /** When this tab asked the run to stop, from sessionStorage. */
  requestedAt: string | undefined;
  /** Calls still running, which finish before the run exits. */
  runningCalls: number;
  form: ResumeForm;
  /** Queues what the Steer fields hold; this tab sends it through resume once the run stops. */
  onQueue: () => void;
};

/**
 * Stop with a confirm popover and a "Stop, then continue with…" disclosure. After the stop succeeds,
 * or while the run folder holds the stop marker, it is a disabled "Stopping · 3 calls finishing".
 */
export const StopButton: FC<StopButtonProps> = ({ stop, stopping, requestedAt, runningCalls, form, onQueue }) => {
  const id = useId();
  const pending = stop.state.status === "pending";

  useEffect(() => {
    if (stop.state.status === "done") {
      hidePopover(id);
    }
  }, [id, stop.state.status]);

  const confirm = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (form.touched && form.invalid.length === 0 && !form.moreRoundsInvalid) {
      onQueue();
    }
    stop.run();
  }, [form.invalid.length, form.moreRoundsInvalid, form.touched, onQueue, stop]);
  const cancel = useCallback(() => {
    hidePopover(id);
  }, [id]);

  if (stopping) {
    const message = stop.state.status === "done" ? stop.state.message : requestedAt ? `Stop requested ${formatDate(requestedAt)}.` : "Stop requested.";
    return (
      <button type="button" disabled title={message} className={button({ intent: "secondary" })}>
        <StatusMark state="stopping" />
        Stopping · {runningCalls} {runningCalls === 1 ? "call" : "calls"} finishing
      </button>
    );
  }

  return (
    <Popover
      id={id}
      label="Stop the run"
      align="end"
      className="w-90"
      trigger={props => (
        <button type="button" {...props} className={button({ intent: "secondary" })}>
          Stop
        </button>
      )}
    >
      <form onSubmit={confirm} className="space-y-3">
        <p className="text-base text-ink">Running calls finish and are saved, then the run exits.</p>
        <Disclosure title="Stop, then continue with…">
          <div className="space-y-3">
            <ResumeOptions form={form} />
            <SteerFields form={form} disabled={pending} roundsPlaceholder="none" />
          </div>
        </Disclosure>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" intent="primary" disabled={pending}>
            {pending ? "Stopping" : "Stop the run"}
          </Button>
          <Button intent="quiet" onClick={cancel}>
            Cancel
          </Button>
        </div>
        <ActionMessage state={stop.state} />
      </form>
    </Popover>
  );
};
