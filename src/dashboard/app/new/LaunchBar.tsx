import { useCallback, type FC } from "react";
import { fieldLabel } from "../lib/setup.ts";
import { Button } from "../ui/Button.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { panel } from "../ui/styles.ts";
import type { StageProps } from "./StageRow.tsx";

/** The exact CLI command this setup produces, any validation problems, and the Start button. */
export const LaunchBar: FC<StageProps> = ({ setup }) => {
  const { draft, command, errors, error, start, checking, launch } = setup;
  const onLaunch = useCallback(() => {
    void launch();
  }, [launch]);
  const problems = Object.keys(errors);
  const invalidReference = errors["mimic-url"] !== undefined || errors["mimic-guide"] !== undefined;
  const starting = start.status === "pending";
  const message = error ?? (problems.length ? `Fix before starting: ${problems.map(name => fieldLabel(name, draft)).join(", ")}. Point at a red box for details.` : undefined);
  return (
    <div className={panel({ class: "space-y-1.5 px-3 py-2" })}>
      {message ? <p role="alert" className="text-sm text-bad">{message}</p> : null}
      {start.status === "error" ? <p role="alert" className="text-sm text-bad">{start.message}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {invalidReference ? (
          <span className="flex-1 text-xs text-ink-2">Fix the website reference to preview the command.</span>
        ) : (
          <>
            <code title={command} className="min-w-0 flex-1 truncate font-mono text-xs text-ink-2">
              {command}
            </code>
            <CopyButton text={command} label="Copy command" />
          </>
        )}
        <span className="hidden font-mono text-xs text-ink-3 sm:inline">⌘/Ctrl+Enter</span>
        <Button intent="primary" disabled={checking || starting} onClick={onLaunch}>
          {starting ? "Starting…" : checking ? "Checking…" : "Start run"}
        </Button>
      </div>
    </div>
  );
};
