import { useCallback, type ChangeEvent, type FC } from "react";
import type { StrategyPickTarget } from "../../../contracts.ts";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import { cn } from "../lib/cn.ts";
import { PROFILE_SHORT_LABELS, supersedeState } from "../lib/modelPrefs.ts";

type StrategyPickToggleProps = {
  setup: NewSpec;
  target: StrategyPickTarget;
  slotIndex?: number;
  /** The picker's current model id. */
  value: string;
  /** What the picker sets, for the tooltip, e.g. "Blind judges" or "Seed D · simplest". */
  subject: string;
};

/**
 * Appears beside a model picker once its model differs from what the applied auto-select strategy
 * chose. Ticked by default: the pick supersedes the strategy and is used the next time that strategy
 * is applied. Unticked: a one-off for this run only.
 */
export const StrategyPickToggle: FC<StrategyPickToggleProps> = ({ setup, target, slotIndex, value, subject }) => {
  const { draft, modelPrefs, keepStrategyPick } = setup;
  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    keepStrategyPick(target, slotIndex, event.currentTarget.checked);
  }, [keepStrategyPick, slotIndex, target]);

  const state = supersedeState(draft.appliedStrategy, modelPrefs.prefs?.strategyPicks, target, slotIndex, value);
  if (!state) {
    return null;
  }
  const strategy = PROFILE_SHORT_LABELS[state.profile];
  const hint = state.saved
    ? `Your pick replaces what ${strategy} chose for ${subject}. Applying ${strategy} again uses it. Untick to keep it a one-off for this run.`
    : `One-off: applying ${strategy} again picks its own model for ${subject}. Tick to make this ${strategy}'s pick from now on.`;

  return (
    <label
      title={hint}
      className={cn(
        "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border px-1.5 text-xs transition-colors duration-(--dur-press)",
        state.saved ? "border-accent-line bg-accent-soft text-ink" : "border-line bg-surface text-ink-3 hover:text-ink",
      )}
    >
      <input type="checkbox" checked={state.saved} onChange={onChange} className="size-3 shrink-0 accent-accent" />
      <span className="whitespace-nowrap">{state.saved ? `Supersedes ${strategy}` : `One-off · ${strategy} unchanged`}</span>
    </label>
  );
};
