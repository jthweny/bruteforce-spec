import { PASS_SUFFIX, ROUND_CALL_ID, TIE_ID } from "./parse/patterns.ts";
import type { Block, FinishPill } from "./parse/types.ts";
import type { CallView, RunDetailView } from "./schema.ts";

export const FINISH_LABELS: Readonly<Partial<Record<CallView["kind"], FinishPill["label"]>>> = {
  vote: "Drift", compress: "Compress", coverage: "Coverage", patch: "Patch", review: "Review",
};

type BlockGroup = Pick<Block, "key" | "kind" | "rail" | "title"> & { calls: CallView[]; round?: number; pass?: number };

/** Each recorded call belongs to exactly one block, ordered by that block's first call. */
export const groupCalls = (detail: RunDetailView): BlockGroup[] => {
  const groups = new Map<string, BlockGroup>();
  let currentRound = 0;
  for (const call of detail.calls) {
    const match = ROUND_CALL_ID.exec(call.id);
    if (match) currentRound = Number(match[1]);
    const group = groupFor(call, currentRound);
    const previous = groups.get(group.key);
    if (previous) previous.calls.push(call);
    else groups.set(group.key, { ...group, calls: [call] });
  }
  if (detail.unreadableCalls.length) groups.set("unreadable", { key: "unreadable", kind: "other", title: "Other calls", rail: "other", calls: [] });
  return [...groups.values()];
};

const groupFor = (call: CallView, round: number): Omit<BlockGroup, "calls"> => {
  if (call.kind === "probe" || call.kind === "context-scan" || call.kind === "un-mutate") return { key: "setup", rail: "setup", kind: "setup", title: "Setup" };
  if (call.kind === "intent") return { key: "intent", rail: "intent", kind: "intent", title: "Intent" };
  if (call.kind === "seed" || call.kind === "ranking" || TIE_ID.test(call.id)) return { key: "approach", rail: "seeds", kind: "approach", title: "Blind seeds and first judge" };
  if (call.kind === "critic" || call.id.startsWith("angle-")) return { key: "angles", rail: "angles", kind: "angles", title: "Angle checks" };
  if (ROUND_CALL_ID.test(call.id) || (round > 0 && call.kind === "sort")) return { key: `round-${round}`, rail: "rounds", kind: "round", title: `Round ${round}`, round };
  if (call.id.startsWith("drift-") || (call.kind !== "vote" && FINISH_LABELS[call.kind])) {
    const pass = Number(PASS_SUFFIX.exec(call.id)?.[1] ?? 1);
    return { key: `finish-${pass}`, rail: "finish", kind: "finish", title: pass === 1 ? "Finish" : `Finish p${pass}`, pass };
  }
  return { key: call.id.startsWith("loopback-") ? "loopback" : "other", rail: "other", kind: "other", title: call.id.startsWith("loopback-") ? "Loopback" : "Other calls" };
};
