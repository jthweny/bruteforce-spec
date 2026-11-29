import type { FC } from "react";
import type { RunsState } from "../hooks/useRuns.ts";
import { barLine } from "../ui/styles.ts";

type ServerBannerProps = {
  runs: RunsState;
};

/** One amber line while the run list cannot be fetched; the last list stays and polling clears it by itself. */
export const ServerBanner: FC<ServerBannerProps> = ({ runs }) => {
  if (runs.error === undefined) {
    return null;
  }
  return (
    <p role="alert" className={barLine({ tone: "wait", class: "-mx-4" })}>
      <span className="truncate" title={runs.error}>
        Lost the dashboard server: {runs.error}. Retrying.
      </span>
    </p>
  );
};
