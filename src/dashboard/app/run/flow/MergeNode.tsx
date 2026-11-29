import type { FC } from "react";
import { useInspectorActions } from "../../hooks/useInspector.ts";
import type { CallState } from "../../lib/format.ts";
import type { CallView } from "../../lib/schema.ts";
import type { MergeModel, RoundModel } from "../../lib/parse/types.ts";
import { IdChip } from "../../ui/IdChip.tsx";
import { button } from "../../ui/styles.ts";
import { CallUnit } from "./CallUnit.tsx";

/** "Merge into v2", or "Merge into v3 (new)" when the round's vote crowned a challenger. */
export const mergeTitle = (round: RoundModel): string => {
  const merge = round.merge;
  if (merge === undefined) {
    return `Merge into v${round.fromVersion}`;
  }
  return merge.crowned ? `Merge into v${merge.targetVersion} (new)` : `Merge into v${merge.targetVersion}`;
};

const takenFrom = (merge: MergeModel): number => {
  return [...(merge.tookByRequest?.values() ?? [])].filter(ids => ids.length > 0).length;
};

/** The MergeNode's facts in one line, for the figure's caption and screen readers. */
export const mergeLine = (round: RoundModel): string => {
  const merge = round.merge;
  const parts = [mergeTitle(round)];
  if (merge === undefined) {
    return parts[0] ?? "";
  }
  if (merge.error !== undefined) {
    parts.push(`? ${merge.error}`);
  }
  if (merge.tookByRequest !== undefined && merge.took !== undefined) {
    const requests = takenFrom(merge);
    parts.push(`took ${merge.took} from ${requests} ${requests === 1 ? "request" : "requests"}`);
  }
  if (merge.carried.length > 0) {
    parts.push(`+${merge.carried.length} carried${merge.carriedFrom !== undefined ? ` from ${merge.carriedFrom}` : ""}`);
  }
  for (const followUp of merge.followUps) {
    parts.push(`+ follow-up ${followUp.n}${followUp.ids.length > 0 ? ` (${followUp.ids.join(", ")})` : ""}`);
  }
  if (merge.lost.length > 0) {
    parts.push(`lost ${merge.lost.join(", ")}`);
  }
  return parts.join(" · ");
};

type MergeNodeProps = {
  round: RoundModel;
  /** The state of a merge with no call record yet. */
  placeholder: CallState;
  /** Other calls in the round's group, beside the node. */
  extraCalls: readonly CallView[];
  /** Grid row for the block's roving focus. */
  row: number;
};

/** The centred merge: title, what it took, carried and lost ids, glyph and time, and a Changes button. */
export const MergeNode: FC<MergeNodeProps> = ({ round, placeholder, extraCalls, row }) => {
  const { open } = useInspectorActions();
  const merge = round.merge;
  const callId = merge?.callId ?? `${round.key}-merge`;
  const requests = merge === undefined ? 0 : takenFrom(merge);

  return (
    <div className="flex flex-wrap items-start justify-center gap-2">
      <div className="w-72 max-w-full min-w-0">
        <CallUnit
          callId={callId}
          call={merge?.call}
          variant="head"
          label={mergeTitle(round)}
          placeholder={placeholder}
          name={mergeLine(round)}
          cell={{ row, col: 0 }}
        >
          {merge !== undefined && (
            <div className="flex min-w-0 flex-col gap-0.5 text-sm text-ink-2">
              {merge.error !== undefined && (
                <p className="text-bad wrap-anywhere">
                  <span className="font-semibold">?</span> {merge.error}
                </p>
              )}
              {merge.tookByRequest !== undefined && merge.took !== undefined && (
                <p>Took {merge.took} from {requests} {requests === 1 ? "request" : "requests"}</p>
              )}
              {merge.carried.length > 0 && (
                <p>+{merge.carried.length} carried{merge.carriedFrom !== undefined ? ` from ${merge.carriedFrom}` : ""}</p>
              )}
              {merge.followUps.map(followUp => (
                <p key={followUp.n} className="flex flex-wrap items-center gap-1">
                  + follow-up {followUp.n}
                  {followUp.ids.map(id => <IdChip key={id} id={id} variant="ref" tabIndex={-1} />)}
                </p>
              ))}
              {merge.lost.length > 0 && (
                <p className="flex flex-wrap items-center gap-1">
                  Lost
                  {merge.lost.map(id => <IdChip key={id} id={id} variant="ref" tabIndex={-1} />)}
                </p>
              )}
              {merge.call !== undefined && (
                <div>
                  <button
                    type="button"
                    data-cell=""
                    data-row={row}
                    data-col={1}
                    tabIndex={-1}
                    onClick={() => open(callId, { section: "changes" })}
                    className={button({ intent: "quiet", size: "sm" })}
                  >
                    Changes
                  </button>
                </div>
              )}
            </div>
          )}
        </CallUnit>
      </div>
      {extraCalls.map((call, index) => (
        <CallUnit key={call.id} callId={call.id} call={call} variant="pill" cell={{ row, col: 2 + index }} />
      ))}
    </div>
  );
};
