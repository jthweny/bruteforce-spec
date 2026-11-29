/**
 * How many requests a challenge round sends at once. No imports, so the dashboard's browser
 * bundle, the terminal flow and the settings loader share one rule.
 */

/** Wider rounds find more per round; past 10 the merge step drowns in overlapping notes. */
export const MIN_ROUND_WIDTH = 6;
export const MAX_ROUND_WIDTH = 10;

/** The automatic width: 6 for runs up to an hour or without a limit, one more per extra hour, at most 10. */
export function roundWidth(timeLimitMinutes: number | undefined): number {
  if (!timeLimitMinutes) return MIN_ROUND_WIDTH;
  return Math.min(MAX_ROUND_WIDTH, Math.max(MIN_ROUND_WIDTH, MIN_ROUND_WIDTH - 1 + Math.ceil(timeLimitMinutes / 60)));
}
