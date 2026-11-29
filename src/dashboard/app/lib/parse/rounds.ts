import type { CallView, RunDetailView } from "../schema.ts";
import { lastDecision, mergeAdded, versionAfterRound, versionBeforeRound, type ChampionVersion } from "./ledger.ts";
import { parseVoteResult } from "./judging.ts";
import { FOCUS_LABELS, FOCUS_LINE, MERGE_NOTHING, MERGE_PROBLEM, REPORT_ROUNDS, ROUND_QUIET, ROUND_SEED_LINE, focusIndexOf, focusLabelOf, noteIdsIn, pad2, requestId, requestLabel } from "./patterns.ts";
import { firstLine, sectionBody, splitSections } from "./sections.ts";
import type { Ledger, MergeModel, RequestModel, RoundModel } from "./types.ts";

export const buildRound = ({ round, calls, detail, ledger, history, text }: {
  round: number; calls: readonly CallView[]; detail: RunDetailView; ledger: Ledger;
  history: readonly ChampionVersion[]; text: (path: string) => string | undefined;
}): RoundModel => {
  const key = `r${pad2(round)}`;
  const width = detail.summary.seedsPerRound;
  const decision = lastDecision(ledger.decisions, title => title === `Round ${round}`);
  const fromVersion = versionBeforeRound(history, round);
  const targetVersion = versionAfterRound(history, round);
  const notes = ledger.notes.filter(note => note.source.kind === "round" && note.source.round === round);
  const disputes = ledger.disputes.filter(dispute => dispute.round === round);
  const byId = new Map(calls.map(call => [call.id, call]));
  const focusByRequest = new Map<number, string>();
  for (const line of decision?.body.split("\n") ?? []) {
    const row = ROUND_SEED_LINE.exec(line);
    if (row?.[2]) focusByRequest.set(Number(row[1]), row[2]);
  }
  const requests = Array.from({ length: width }, (_, index): RequestModel => {
    const slot = index + 1;
    const callId = requestId(round, slot);
    const call = byId.get(callId);
    const attempt = call?.attempts.find(item => item.n === call.final) ?? call?.attempts.at(-1);
    const prompt = attempt && text(attempt.promptFile);
    const answer = attempt?.outputFile && text(attempt.outputFile);
    const sections = splitSections(answer || "");
    const ownNotes = notes.filter(note => note.source.kind === "round" && note.source.request === slot);
    const source = ownNotes[0]?.source;
    const focus = focusLabelOf(focusByRequest.get(slot) ?? (source?.kind === "round" ? source.focus : undefined) ?? (prompt ? FOCUS_LINE.exec(prompt)?.[1] : undefined))
      ?? FOCUS_LABELS[focusIndexOf(round, width, slot)];
    const voteCalls = calls.filter(item => item.id.startsWith(`${callId}-vote-`));
    const voteDecision = lastDecision(ledger.decisions, title => title.startsWith(`Round ${round} challenger ${callId} against `));
    const votes = voteCalls.length || voteDecision ? parseVoteResult({ key: `${callId}-vote`, holder: `champion v${fromVersion}`, challenger: callId, decision: voteDecision, calls: voteCalls, expectedVotes: detail.state.settings.judgeVotes }) : undefined;
    const challengerText = sectionBody(sections, "Challenger");
    const challenger = challengerText && !/^None\b/i.test(challengerText) ? firstLine(sectionBody(sections, "Why the challenger is better") ?? challengerText) : votes ? "Challenger" : undefined;
    const disputeIds = new Set(disputes.filter(item => item.request === slot).map(item => item.note));
    for (const match of (sectionBody(sections, "Disputes") ?? "").matchAll(/^- (N-\d+):/gm)) if (match[1]) disputeIds.add(match[1]);
    return {
      index: slot, callId, label: requestLabel(round, slot), call, focus, challenger, vote: votes,
      notes: ownNotes.map(note => ({ id: note.id, severity: note.severity, state: ledger.noteState(note.id, detail.summary.championVersion) })),
      disputes: [...disputeIds].map(note => {
        const rejectedBy = ledger.rejectedNotes.get(note);
        return { note, rejectedBy, state: rejectedBy ? "rejected" : decision ? "held" : "pending" };
      }),
    };
  });

  const beforePath = `merges/round-${pad2(round)}-before.md`;
  const afterPath = `merges/round-${pad2(round)}.md`;
  const before = text(beforePath);
  const after = text(afterPath);
  const beforeIds = new Set(noteIdsIn(before ?? ""));
  const afterIds = new Set(noteIdsIn(after ?? ""));
  const added = before !== undefined && after !== undefined ? mergeAdded(before, after) : undefined;
  const taken = new Set(added);
  const tookByRequest = added && new Map(requests.map(request => [request.index, request.notes.map(note => note.id).filter(id => taken.has(id))]));
  const carried = ledger.notes.filter(note => taken.has(note.id) && (note.source.kind === "judge" || (note.source.kind === "round" && note.source.round < round)));
  const priorRounds = carried.flatMap(note => note.source.kind === "round" ? [note.source.round] : []);
  const firstRound = Math.min(...priorRounds);
  const lastRound = Math.max(...priorRounds);
  const followUps = new Map<number, string[]>();
  for (const id of taken) {
    const note = ledger.entries.get(id);
    if (note?.kind !== "note" || note.source.kind !== "follow-up") continue;
    const n = note.source.n;
    followUps.set(n, [...(followUps.get(n) ?? []), id]);
  }
  const callId = `${key}-merge`;
  const call = byId.get(callId);
  const outcome = decision?.body ?? "";
  const problem = MERGE_PROBLEM.exec(outcome)?.[1] ?? (call?.status === "failed" ? call.error ?? "The merge call failed." : undefined);
  const merge: MergeModel = {
    callId, call, targetVersion, crowned: targetVersion > fromVersion, tookByRequest,
    took: tookByRequest && [...tookByRequest.values()].reduce((sum, ids) => sum + ids.length, 0),
    carried: carried.map(note => note.id), carriedFrom: priorRounds.length ? firstRound === lastRound ? `r${firstRound}` : `r${firstRound}–r${lastRound}` : undefined,
    followUps: [...followUps].map(([n, ids]) => ({ n, ids })),
    lost: after === undefined ? [] : [...beforeIds].filter(id => !afterIds.has(id)), beforeIds,
    beforePath: detail.files.some(file => file.path === beforePath) ? beforePath : undefined,
    afterPath: detail.files.some(file => file.path === afterPath) ? afterPath : undefined,
    error: problem ?? (decision && !call && !MERGE_NOTHING.test(outcome) && after === undefined ? "No merge file was saved." : undefined),
  };
  const extraCalls = calls.filter(item => item.kind !== "round" && item.kind !== "merge" && (item.kind !== "vote" || !requests.some(request => item.id.startsWith(`${request.callId}-vote-`))));
  const raised: RoundModel["raised"][number][] = [];
  for (const entry of [...notes, ...disputes]) {
    const request = entry.kind === "note" && entry.source.kind === "round" ? entry.source.request : entry.kind === "dispute" ? entry.request : undefined;
    if (request === undefined) continue;
    const id = entry.kind === "note" ? entry.id : entry.note;
    const state = ledger.noteState(id, detail.summary.championVersion);
    const fate: RoundModel["raised"][number]["fate"] = state.state === "merged" ? { kind: "merged", version: state.version }
      : state.state === "rejected" ? { kind: "rejected", by: state.by } : { kind: "pending" };
    raised.push({ id: entry.id, kind: entry.kind, request, focus: requests[request - 1]?.focus, severity: entry.kind === "note" ? entry.severity : undefined, firstLine: firstLine(entry.text), fate });
  }
  const mustCount = notes.filter(note => note.severity === "must").length;
  const won = requests.find(request => request.vote?.outcome === "won");
  const summary = [`r${round}`, `from v${fromVersion}`, `${width} req`, `${notes.length} notes (${mustCount} must)`, merge.took === undefined ? undefined : `took ${merge.took}`, won?.vote && `${won.label} won ${won.vote.tally} → v${targetVersion}`].filter(Boolean).join(" · ");
  return { round, key, fromVersion, width, requests, merge, raised, extraCalls, quiet: Boolean(ROUND_QUIET.exec(outcome)?.[3]), noteCount: notes.length, mustCount, summary, decisionId: decision?.id };
};

export const liveMergeCounts = (text: string, round: RoundModel, ledger: Ledger): ReadonlyMap<number, number> => {
  const counts = new Map<number, number>();
  for (const id of noteIdsIn(text)) {
    if (round.merge?.beforeIds.has(id)) continue;
    const entry = ledger.entries.get(id);
    if (entry?.kind !== "note" || entry.source.kind !== "round" || entry.source.round !== round.round) continue;
    const n = entry.source.request;
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  return counts;
};

export const hunkRequests = (lines: readonly string[], round: RoundModel, ledger: Ledger): string[] => {
  const requests = new Set<string>();
  for (const id of noteIdsIn(lines.filter(line => line.startsWith("+") || line.startsWith("-")).join("\n"))) {
    const entry = ledger.entries.get(id);
    if (entry?.kind === "note" && entry.source.kind === "round" && !round.merge?.beforeIds.has(id)) {
      requests.add(requestLabel(entry.source.round, entry.source.request));
    }
  }
  return [...requests];
};

export const roundsEndedReason = (detail: RunDetailView): string | undefined => {
  const { summary, state } = detail;
  const recorded = REPORT_ROUNDS.exec(state.report ?? "")?.[0];
  if (recorded) return recorded;
  if (state.settings.quietRounds && state.quietRounds >= state.settings.quietRounds) return `Quiet for ${state.quietRounds} rounds.`;
  if (summary.round >= state.settings.maxRounds) return "Reached max rounds.";
  if (summary.calls >= summary.maxCalls) return "Reached max calls.";
  return undefined;
};
