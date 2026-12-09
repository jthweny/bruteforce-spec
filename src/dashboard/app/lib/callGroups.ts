import { PASS_SUFFIX, RESEARCH_LAYER_ID, ROUND_CALL_ID, TIE_ID } from "./parse/patterns.ts";
import type { Block, FinishPill } from "./parse/types.ts";
import type { CallView, RunDetailView } from "./schema.ts";

export const FINISH_LABELS: Readonly<Partial<Record<CallView["kind"], FinishPill["label"]>>> = {
  vote: "Drift", compress: "Compress", "quick-spec": "Quick spec", coverage: "Coverage", patch: "Patch", review: "Review", "research-report": "Research report",
};

type BlockGroup = Pick<Block, "key" | "kind" | "rail" | "title"> & { calls: CallView[]; round?: number; pass?: number; layer?: number };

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
  if (call.kind === "probe" || call.kind === "context-scan" || call.kind === "un-mutate") {
    return { key: "setup", rail: "setup", kind: "setup", title: "Setup" };
  }
  if (call.kind === "scout" || call.kind === "scout-merge") {
    return { key: "scout", rail: "scout", kind: "scout", title: "Deep scout" };
  }
  if (call.kind === "memory-search" || call.kind === "memory-check") {
    return { key: "memory", rail: "memory", kind: "memory", title: "Preference memory" };
  }
  if (call.kind === "intent" || call.kind === "brainstorm") return { key: "intent", rail: "intent", kind: "intent", title: "Intent" };
  if (call.kind === "spec-items" || call.kind === "propose-seed" || call.kind === "propose-merge" || call.kind === "taste-judge") {
    return { key: "propose", rail: "propose", kind: "propose", title: "Spec review & approval" };
  }
  if (call.kind === "seed" || call.kind === "ranking" || TIE_ID.test(call.id)) return { key: "approach", rail: "seeds", kind: "approach", title: "Blind seeds and first judge" };
  if (call.kind === "research-seed") return { key: "research-briefs", rail: "seeds", kind: "briefs", title: "Research briefs" };
  if (call.kind === "research-judge") return { key: "research-judges", rail: "judges", kind: "ratings", title: "Judges rate the findings" };
  if (call.kind === "loopback" || call.id.startsWith("loopback-")) return { key: "loopback", rail: "loopback", kind: "loopback", title: "Loopback" };
  if (call.kind === "web-research") {
    // A research-only run researches in layers, each one a block of its own; the spec pipeline has one unnumbered block.
    const layer = RESEARCH_LAYER_ID.exec(call.id)?.[1];
    return layer === undefined
      ? { key: "web-research", rail: "research", kind: "research", title: "Web research" }
      : { key: `web-research-l${Number(layer)}`, rail: "research", kind: "research", title: `Web research, layer ${Number(layer)}`, layer: Number(layer) };
  }
  if (call.kind === "critic" || call.id.startsWith("angle-")) return { key: "angles", rail: "angles", kind: "angles", title: "Angle checks" };
  if (ROUND_CALL_ID.test(call.id) || (round > 0 && call.kind === "sort")) return { key: `round-${round}`, rail: "rounds", kind: "round", title: `Round ${round}`, round };
  if (call.id.startsWith("drift-") || (call.kind !== "vote" && FINISH_LABELS[call.kind])) {
    const pass = Number(PASS_SUFFIX.exec(call.id)?.[1] ?? 1);
    const title = call.kind === "research-report" ? "Write report" : "Finish";
    return { key: `finish-${pass}`, rail: "finish", kind: "finish", title: pass === 1 ? title : `${title} p${pass}`, pass };
  }
  if (call.kind === "build-plan" || call.kind === "build-slice" || call.kind === "build-fix") {
    return { key: "build", rail: "build", kind: "build", title: "Build and verify" };
  }
  if (call.kind === "memory-curate" || call.kind === "memory-scan") {
    return { key: "curate", rail: "curate", kind: "curate", title: "Memory curation" };
  }
  return { key: "other", rail: "other", kind: "other", title: "Other calls" };
};
