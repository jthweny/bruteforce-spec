/**
 * Blind seeds, first judge and angle checks: blind-label maps (from decisions.md `Judge j saw …`, falling back to
 * `<approach id="A">` blocks in the judge prompt), per-judge ranks and reasons cut from the ranking answers,
 * standings by the CLI's rank-total + tie rule, head-to-head votes and angle-check rows.
 */
import { lastDecision } from "./ledger.ts";
import {
  ANGLE_CALL_ID, ANGLE_HOLDS, ANGLE_TITLE, ANGLE_VOTE_TITLE, APPROACH_BLOCK, APPROACH_LOST, CHAMPION_V1,
  CONTENDER_LOST, CRITIC_ID, CRITIC_LINE, CRITIC_TAGS, JUDGE_ID, JUDGE_SAW, LABEL_PAIR, LOOPBACK_VOTE_TITLE, RANK_TOTALS,
  RESULT_REPLACED, ROUND_VOTE_TITLE, SEED_ID, TIE_ID, TIE_TITLE, VOTE_FAILED, VOTE_LINE, VOTE_RESULT, pad2, parseResponse,
} from "./patterns.ts";
import { firstSentence, sectionBody, splitSections } from "./sections.ts";
import type {
  AngleCell, AngleRow, ApproachModel, DecisionEntry, JudgeRanks, Ledger, SeedModel, Standings, VoteEntry, VoteResult,
} from "./types.ts";
import type { CallView } from "../schema.ts";

/** Label → seed id for one judge, plus the ranking it logged if known. */
export type JudgeLabelMap = {
  judge: number;
  labels: ReadonlyMap<string, string>;
  ranking: readonly string[] | undefined;
  source: "decisions" | "prompt";
};

const MATCH_PREFIX = 120;

const parsePairs = (text: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const match of text.matchAll(LABEL_PAIR)) {
    if (match[1] && match[2]) {
      map.set(match[1], match[2]);
    }
  }
  return map;
};

/**
 * Authoritative label map per judge from the `First judge` decision (`Judge j saw A = seed-02, …`), falling back to
 * matching each `<approach id="A">` block in that judge's prompt against the first 120 chars of each seed's answer.
 */
export const parseJudgeLabelMaps = (
  firstJudge: DecisionEntry | undefined,
  judgeCalls: readonly CallView[],
  prompts: ReadonlyMap<string, string>,
  seedTexts: ReadonlyMap<string, string>,
): { maps: ReadonlyMap<number, JudgeLabelMap>; usedPrompts: boolean } => {
  const maps = new Map<number, JudgeLabelMap>();
  if (firstJudge) {
    for (const raw of firstJudge.body.split("\n")) {
      const saw = JUDGE_SAW.exec(raw.trim());
      if (!saw) {
        continue;
      }
      const judge = Number(saw[1]);
      const labels = parsePairs(saw[2] ?? "");
      const ranking = (saw[3] ?? "").split(">").map(item => item.trim()).filter(Boolean);
      if (labels.size > 0) {
        maps.set(judge, { judge, labels, ranking, source: "decisions" });
      }
    }
  }

  let usedPrompts = false;
  const seedHeads = [...seedTexts].map(([seed, text]) => ({
    seed,
    head: text.trim().replace(/\s+/g, " ").slice(0, MATCH_PREFIX),
  }));
  for (const call of judgeCalls) {
    const judge = Number(JUDGE_ID.exec(call.id)?.[1] ?? 0);
    if (!judge || maps.has(judge)) {
      continue;
    }
    const prompt = prompts.get(call.id);
    if (!prompt || seedHeads.length === 0) {
      continue;
    }
    usedPrompts = true;
    const labels = new Map<string, string>();
    for (const block of prompt.matchAll(APPROACH_BLOCK)) {
      const label = block[1];
      const head = (block[2] ?? "").trim().replace(/\s+/g, " ").slice(0, MATCH_PREFIX);
      if (!label || !head) {
        continue;
      }
      const hits = seedHeads.filter(item => item.head === head || (head.length >= 40 && item.head.startsWith(head.slice(0, 60))));
      if (hits.length === 1 && hits[0]) {
        labels.set(label, hits[0].seed);
      }
    }
    if (labels.size > 0) {
      maps.set(judge, { judge, labels, ranking: undefined, source: "prompt" });
    }
  }
  return { maps, usedPrompts };
};

// ── reasons from ranking answers ────────────────────────────────────────────

/** Line starting a judge's reason for blind letter `A`: `**A (1st).**`, `A (1st):`, `A:`, `Approach A:`. */
const REASON_START = /^\W*(?:Approach\s+)?([A-Z])\s*(?:\([^)]+\))?\s*(?:[:.)]|\s+[-:])/;

const readRanking = (text: string): { reasons: string; ranking: string[] | undefined } => {
  try {
    const parsed = parseResponse("ranking", text);
    return { reasons: parsed.reasons, ranking: parsed.ranking };
  } catch {
    const sections = splitSections(text);
    const reasons = sectionBody(sections, "Reasons") ?? "";
    const verdict = sectionBody(sections, "Verdict");
    let ranking: string[] | undefined;
    if (verdict) {
      try {
        const json = JSON.parse(verdict) as { ranking?: unknown };
        if (Array.isArray(json.ranking) && json.ranking.every(item => typeof item === "string")) {
          ranking = json.ranking;
        }
      } catch {
        // Leave ranking undefined when the verdict line is incomplete or broken.
      }
    }
    return { reasons, ranking };
  }
};

/**
 * Replaces blind letters that appear as approach labels in `text` with their seed ids. Leaves ordinary English
 * ("A coherent…", "I ranked…", "⌘K") and ledger ids (`N-001`) alone.
 */
export const replaceBlindLabels = (text: string, labels: ReadonlyMap<string, string>): string => {
  if (labels.size === 0) {
    return text;
  }
  return text.replace(/(?<![A-Za-z0-9⌘])(?:Approach\s+)?([A-Z])(?![A-Za-z0-9]|-\d)/g, (full, letter: string, offset: number, whole: string) => {
    const seed = labels.get(letter);
    if (!seed) {
      return full;
    }
    if (full.startsWith("Approach")) {
      return seed;
    }
    if (letter === "A" || letter === "I") {
      const before = whole.slice(0, offset);
      const after = whole.slice(offset + 1);
      const sentenceStart = offset === 0 || /(?:^|[.!?:\n]\s*|\*\*[A-Z]\b[^.]*\.\*\* )$/.test(before);
      if (letter === "I" && /^\s+[a-z]/.test(after)) {
        return full;
      }
      if (letter === "A" && sentenceStart && /^\s+[a-z]/.test(after)) {
        return full;
      }
    }
    return seed;
  });
};

/** Cuts `## Reasons` into one paragraph per blind label, then converts any remaining blind letters to seed ids. */
export const extractReasons = (reasonsText: string, labels: ReadonlyMap<string, string>): Map<string, string> => {
  const bySeed = new Map<string, string>();
  let currentLabel: string | undefined;
  let currentLines: string[] = [];
  const flush = (): void => {
    if (!currentLabel) {
      return;
    }
    const seed = labels.get(currentLabel);
    if (seed) {
      bySeed.set(seed, replaceBlindLabels(currentLines.join("\n").trim(), labels));
    }
  };
  for (const raw of reasonsText.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const marker = REASON_START.exec(line);
    if (marker?.[1] && labels.has(marker[1])) {
      flush();
      currentLabel = marker[1];
      currentLines = [line];
    } else if (currentLabel) {
      currentLines.push(line);
    }
  }
  flush();
  return bySeed;
};

// ── head-to-head votes (tie, round, angle, loopback) ────────────────────────

export type VoteInput = {
  key: string;
  holder: string;
  challenger: string;
  decision: DecisionEntry | undefined;
  calls: readonly CallView[];
  /** Number of judges expected when no call or decision gives a count yet (state.settings.judgeVotes). */
  expectedVotes?: number;
};

/** Builds a VoteResult from vote calls (`<key>-jN`) and their decision entry (`Tie vote`, `Round N challenger`, …). */
export const parseVoteResult = ({ key, holder, challenger, decision, calls, expectedVotes = 3 }: VoteInput): VoteResult => {
  const byJudge = new Map<number, { winner: string | undefined; pickedChallenger: boolean | undefined; failed: boolean }>();
  if (decision) {
    for (const raw of decision.body.split("\n")) {
      const line = raw.trim();
      const vote = VOTE_LINE.exec(line);
      if (vote) {
        const judge = Number(vote[1]);
        const nameA = vote[2];
        const nameB = vote[3];
        const pickedLabel = vote[4];
        const pickedName = pickedLabel === "A" ? nameA : pickedLabel === "B" ? nameB : undefined;
        byJudge.set(judge, {
          winner: pickedName,
          pickedChallenger: pickedName === undefined ? false : pickedName === challenger,
          failed: false,
        });
        continue;
      }
      const failed = VOTE_FAILED.exec(line);
      if (failed) {
        byJudge.set(Number(failed[1]), { winner: undefined, pickedChallenger: undefined, failed: true });
      }
    }
  }

  const callsByJudge = new Map<number, CallView>();
  for (const call of calls) {
    const match = /j(\d+)$/.exec(call.id);
    if (match) {
      callsByJudge.set(Number(match[1]), call);
    }
  }
  const maxJudge = Math.max(0, ...byJudge.keys(), ...callsByJudge.keys());
  const resultMatch = decision ? VOTE_RESULT.exec(decision.body) : null;
  const total = resultMatch ? Number(resultMatch[3]) : Math.max(expectedVotes, maxJudge);

  const votes: VoteEntry[] = [];
  for (let judge = 1; judge <= total; judge++) {
    const call = callsByJudge.get(judge);
    const callId = call?.id ?? `${key}-j${judge}`;
    const parsed = byJudge.get(judge);
    let choice: VoteEntry["choice"];
    if (parsed) {
      choice = parsed.failed ? "unreadable" : parsed.pickedChallenger ? "for" : "against";
    } else if (call?.status === "failed") {
      choice = "unreadable";
    }
    votes.push({ callId, call, choice });
  }

  const fors = votes.filter(vote => vote.choice === "for").length;
  const against = votes.filter(vote => vote.choice === "against" || vote.choice === "unreadable").length;
  const remaining = votes.filter(vote => vote.choice === undefined).length;
  let outcome: VoteResult["outcome"] = "pending";
  if (resultMatch) {
    outcome = resultMatch[4] === "wins" ? "won" : "lost";
  } else if (remaining === 0 && total > 0 && decision) {
    outcome = fors > total / 2 ? "won" : "lost";
  }

  const tally = outcome === "pending"
    ? `${fors}–${against}${remaining > 0 ? `, ${remaining} to come` : ""}`
    : resultMatch
      ? `${Number(resultMatch[2])}–${Number(resultMatch[3]) - Number(resultMatch[2])}`
      : `${fors}–${against}`;

  return { key, challenger, holder, votes, total, outcome, tally, decisionId: decision?.id };
};

// ── approach board ──────────────────────────────────────────────────────────

const seedNumber = (id: string): number => {
  const match = SEED_ID.exec(id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
};

const parseTotalsLine = (body: string): Map<string, number> => {
  const totals = new Map<string, number>();
  const match = RANK_TOTALS.exec(body);
  if (!match?.[1]) {
    return totals;
  }
  for (const part of match[1].split(",")) {
    const item = /^(seed-\d+)\s+(\d+)$/.exec(part.trim());
    if (item?.[1] && item[2]) {
      totals.set(item[1], Number(item[2]));
    }
  }
  return totals;
};

export type BuildApproachInput = {
  seeds: readonly SeedModel[];
  judgeCalls: readonly CallView[];
  tieCalls: readonly CallView[];
  decisions: readonly DecisionEntry[];
  ledger: Ledger;
  rankingTexts: ReadonlyMap<string, string>;
  prompts: ReadonlyMap<string, string>;
  seedTexts: ReadonlyMap<string, string>;
  expectedVotes?: number;
};

export const buildApproachModel = ({
  seeds, judgeCalls, tieCalls, decisions, ledger, rankingTexts, prompts, seedTexts, expectedVotes = 3,
}: BuildApproachInput): ApproachModel => {
  const firstJudge = lastDecision(decisions, title => title === "First judge");
  const { maps } = parseJudgeLabelMaps(firstJudge, judgeCalls, prompts, seedTexts);

  // Per-judge rank matrix: present only when every judge call has a resolved label map and a ranking.
  const matrixCandidate: JudgeRanks[] = [];
  for (const call of judgeCalls) {
    const judge = Number(JUDGE_ID.exec(call.id)?.[1] ?? 0);
    const labelMap = maps.get(judge);
    const answerText = rankingTexts.get(call.id);
    if (!labelMap || (!labelMap.ranking && !answerText)) {
      continue;
    }
    const parsed = answerText ? readRanking(answerText) : { reasons: "", ranking: undefined };
    const seedOrder = labelMap.ranking ?? parsed.ranking?.map(label => labelMap.labels.get(label)).filter((item): item is string => Boolean(item));
    if (!seedOrder || seedOrder.length === 0) {
      continue;
    }
    const ranks = new Map<string, number>();
    seedOrder.forEach((seed, index) => ranks.set(seed, index + 1));
    const reasons = parsed.reasons ? extractReasons(parsed.reasons, labelMap.labels) : new Map<string, string>();
    matrixCandidate.push({ judge, callId: call.id, call, ranks, reasons });
  }
  const matrix = judgeCalls.length > 0 && matrixCandidate.length === judgeCalls.length ? matrixCandidate : undefined;

  // Totals: rejected.md `[approach]` lost-first-judge lines once they exist, else Rank totals / summed parsed ranks.
  const rejectedTotals = new Map<string, number>();
  let rejectedWinner: string | undefined;
  let rejectedWinnerTotal: number | undefined;
  for (const entry of ledger.rejected) {
    if (entry.tag !== "approach") {
      continue;
    }
    const lost = APPROACH_LOST.exec(entry.text);
    if (lost?.[1] && lost[4]) {
      rejectedTotals.set(lost[1], Number(lost[2]));
      rejectedWinner = lost[4];
      rejectedWinnerTotal = Number(lost[3]);
    }
  }
  if (rejectedWinner && rejectedWinnerTotal !== undefined && !rejectedTotals.has(rejectedWinner)) {
    rejectedTotals.set(rejectedWinner, rejectedWinnerTotal);
  }

  let totals = rejectedTotals;
  let source: Standings["source"] = "rejected";
  if (totals.size === 0) {
    source = "ranks";
    const fromDecision = firstJudge ? parseTotalsLine(firstJudge.body) : new Map<string, number>();
    if (fromDecision.size > 0) {
      totals = fromDecision;
    } else if (matrix) {
      totals = new Map<string, number>();
      for (const row of matrix) {
        for (const [seed, rank] of row.ranks) {
          totals.set(seed, (totals.get(seed) ?? 0) + rank);
        }
      }
    }
  }

  // First-place counts per seed: directly from decisions.md Ranking lines, or from the matrix.
  const firstPlaces = new Map<string, number>();
  if (firstJudge) {
    for (const raw of firstJudge.body.split("\n")) {
      const saw = JUDGE_SAW.exec(raw.trim());
      const first = saw?.[3]?.split(">")[0]?.trim();
      if (first) {
        firstPlaces.set(first, (firstPlaces.get(first) ?? 0) + 1);
      }
    }
  } else if (matrix) {
    for (const row of matrix) {
      for (const [seed, rank] of row.ranks) {
        if (rank === 1) {
          firstPlaces.set(seed, (firstPlaces.get(seed) ?? 0) + 1);
        }
      }
    }
  }

  const championSeed = (firstJudge ? CHAMPION_V1.exec(firstJudge.body)?.[1] : undefined) ?? rejectedWinner;
  const bestTotal = totals.size > 0 ? Math.min(...totals.values()) : undefined;
  const tied = bestTotal === undefined ? [] : [...totals].filter(([, total]) => total === bestTotal).map(([seed]) => seed).sort((a, b) => seedNumber(a) - seedNumber(b));
  const winner = championSeed ?? (tied.length === 1 ? tied[0] : undefined);

  const seedIds = [...new Set([...seeds.map(seed => seed.id), ...totals.keys()])];
  const order = [...seedIds].sort((a, b) => {
    if (a === winner) {
      return -1;
    }
    if (b === winner) {
      return 1;
    }
    const ta = totals.get(a) ?? Number.MAX_SAFE_INTEGER;
    const tb = totals.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) {
      return ta - tb;
    }
    const fa = firstPlaces.get(a) ?? 0;
    const fb = firstPlaces.get(b) ?? 0;
    if (fa !== fb) {
      return fb - fa;
    }
    return seedNumber(a) - seedNumber(b);
  });

  const standings: Standings | undefined = totals.size > 0
    ? { order, totals, firstPlaces, winner, tied: tied.length > 1 ? tied : [], source }
    : undefined;

  // Tie vote: `Tie vote: <holder> against <challenger>` in decisions.md, or inferred from tie-1-jN calls.
  const tieDecision = lastDecision(decisions, title => TIE_TITLE.test(title));
  let tieVote: VoteResult | undefined;
  if (tieDecision || tieCalls.length > 0) {
    const titleMatch = tieDecision ? TIE_TITLE.exec(tieDecision.title) : null;
    const holder = titleMatch?.[1] ?? "";
    const challenger = titleMatch?.[2] ?? "";
    const firstTieKey = tieCalls.map(call => TIE_ID.exec(call.id)?.[1]).find(Boolean) ?? "1";
    const key = `tie-${firstTieKey}`;
    tieVote = parseVoteResult({
      key,
      holder,
      challenger,
      decision: tieDecision,
      calls: tieCalls.filter(call => call.id.startsWith(`${key}-j`)),
      expectedVotes,
    });
  }

  let caption: string | undefined;
  if (standings?.winner) {
    const winTotal = standings.totals.get(standings.winner);
    const parts = [`Champion ${standings.winner}`];
    if (winTotal !== undefined) {
      parts.push(`total ${winTotal}`);
    }
    const others = standings.tied.filter(seed => seed !== standings.winner);
    if (others.length > 0) {
      parts.push(`tied with ${others.join(", ")}`);
      const winFirsts = standings.firstPlaces.get(standings.winner) ?? 0;
      const otherFirsts = Math.max(...others.map(seed => standings.firstPlaces.get(seed) ?? 0));
      if (winFirsts !== otherFirsts) {
        parts.push("more 1st places");
      }
      if (tieVote && tieVote.outcome !== "pending") {
        const loser = tieVote.outcome === "won" ? tieVote.holder : tieVote.challenger;
        if (loser) {
          parts.push(`${loser} lost tie vote${tieVote.decisionId ? ` ${tieVote.decisionId}` : ""}`);
        }
      }
    }
    caption = parts.join(" · ");
  }

  return {
    seeds: seeds.map(seed => ({ ...seed, isChampion: seed.id === winner })),
    judgeCalls,
    standings,
    matrix,
    tieVote,
    caption,
    decisionId: firstJudge?.id,
  };
};

// ── angle checks ────────────────────────────────────────────────────────────

const alternativeFromHolds = (otherText: string): string => {
  const bold = /^\*\*([^*]+?)\*\*/.exec(otherText.trim());
  if (bold?.[1]) {
    return bold[1].replace(/\.+$/, "").trim();
  }
  return firstSentence(otherText).replace(/\.+$/, "");
};

/** The closing verdict paragraph of a critic answer's `## Strongest other angle` section, never its opening lines. */
export const criticClosingReason = (criticText: string): string | undefined => {
  const sections = splitSections(criticText);
  const section = sectionBody(sections, "Strongest other angle");
  if (!section) {
    return undefined;
  }
  const paragraphs = section.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  if (paragraphs.length === 0) {
    return undefined;
  }
  const last = paragraphs.at(-1) ?? "";
  if (paragraphs.length === 1 && /^\*\*[^*]+\*\*/.test(last) && last.split("\n").length <= 2) {
    return undefined;
  }
  return last;
};

export type BuildAnglesInput = {
  calls: readonly CallView[];
  decisions: readonly DecisionEntry[];
  ledger: Ledger;
  criticTexts: ReadonlyMap<string, string>;
  expectedVotes?: number;
};

export const buildAngleRows = ({ calls, decisions, ledger, criticTexts, expectedVotes = 3 }: BuildAnglesInput): AngleRow[] => {
  const byVersion = new Map<number, CallView[]>();
  for (const call of calls) {
    const match = ANGLE_CALL_ID.exec(call.id);
    if (match) {
      const version = Number(match[1]);
      byVersion.set(version, [...(byVersion.get(version) ?? []), call]);
    }
  }
  for (const decision of decisions) {
    const match = ANGLE_TITLE.exec(decision.title);
    if (match) {
      const version = Number(match[1]);
      if (!byVersion.has(version)) {
        byVersion.set(version, []);
      }
    }
  }
  for (const entry of ledger.rejected) {
    if (entry.tag !== "angle") {
      continue;
    }
    const holds = ANGLE_HOLDS.exec(entry.text);
    if (holds) {
      const version = Number(holds[1]);
      if (!byVersion.has(version)) {
        byVersion.set(version, []);
      }
    }
  }

  // Index `[angle]` rejected entries for holds verdicts (`vN-critic-K`) and lost challenger votes (`angle-vN-critic-K`).
  const holdsRejected = new Map<string, { xId: string; seed: string; lens: string; other: string }>();
  const challengerRejected = new Map<string, string>();
  for (const entry of ledger.rejected) {
    if (entry.tag !== "angle") {
      continue;
    }
    const holds = ANGLE_HOLDS.exec(entry.text);
    if (holds?.[2] && holds[4]) {
      holdsRejected.set(`${holds[1]}-${holds[3]}`, {
        xId: entry.id,
        seed: holds[2],
        lens: holds[4],
        other: holds[5] ?? "",
      });
      continue;
    }
    const lost = CONTENDER_LOST.exec(entry.text);
    if (lost?.[1]) {
      challengerRejected.set(lost[1], entry.id);
    }
  }

  const versions = [...byVersion.keys()].sort((a, b) => a - b);
  return versions.map((version, idx): AngleRow => {
    const check = idx + 1;
    const versionCalls = byVersion.get(version) ?? [];
    const decision = lastDecision(decisions, title => {
      const match = ANGLE_TITLE.exec(title);
      return Boolean(match && Number(match[1]) === version);
    });
    const criticCalls = versionCalls.filter(call => CRITIC_ID.test(call.id));
    const criticByIndex = new Map<number, CallView>();
    for (const call of criticCalls) {
      const match = CRITIC_ID.exec(call.id);
      if (match) {
        criticByIndex.set(Number(match[2]), call);
      }
    }

    const decisionCritics = new Map<number, { lens: string; verdict: "holds" | "challenger" | undefined; alternative: string | undefined }>();
    if (decision) {
      for (const raw of decision.body.split("\n")) {
        const line = raw.trim();
        const critic = CRITIC_LINE.exec(line);
        if (!critic?.[1] || !critic[2]) {
          continue;
        }
        const verdict = critic[3] ? "holds" : critic[4] ? "challenger" : undefined;
        decisionCritics.set(Number(critic[1]), {
          lens: critic[2],
          verdict,
          alternative: critic[6] ? firstSentence(critic[6]) : undefined,
        });
      }
    }

    const criticCount = Math.max(3, ...criticByIndex.keys(), ...decisionCritics.keys());
    const cells: AngleCell[] = [];
    let seed: string | undefined;

    for (let critic = 1; critic <= criticCount; critic++) {
      const callId = `angle-v${version}-critic-${critic}`;
      const call = criticByIndex.get(critic);
      const decInfo = decisionCritics.get(critic);
      const rejHolds = holdsRejected.get(`${version}-${critic}`);
      if (rejHolds?.seed && !seed) {
        seed = rejHolds.seed;
      }
      const lens = decInfo?.lens ?? rejHolds?.lens ?? CRITIC_TAGS[(critic - 1) % CRITIC_TAGS.length] ?? "hindsight";
      const fileText = criticTexts.get(`angle-checks/v${version}-critic-${critic}.md`) ?? criticTexts.get(callId);
      let verdict: AngleCell["verdict"] = decInfo?.verdict ?? (rejHolds ? "holds" : undefined);
      if (!verdict && fileText) {
        const verdictBody = sectionBody(splitSections(fileText), "Verdict");
        if (verdictBody) {
          try {
            const parsed = JSON.parse(verdictBody) as { angle?: unknown };
            if (parsed.angle === "holds" || parsed.angle === "challenger") {
              verdict = parsed.angle;
            }
          } catch {
            // Incomplete or unparseable verdict JSON.
          }
        }
      }
      const otherSection = fileText ? sectionBody(splitSections(fileText), "Strongest other angle") : undefined;
      const alternative = rejHolds?.other
        ? alternativeFromHolds(rejHolds.other)
        : decInfo?.alternative ?? (otherSection ? alternativeFromHolds(otherSection) : undefined);
      const xId = rejHolds?.xId ?? challengerRejected.get(callId);
      const reason = fileText ? criticClosingReason(fileText) : undefined;
      cells.push({ critic, lens, callId, call, verdict, alternative, xId, reason });
    }

    if (!seed && decision) {
      const resSeed = /^Result: champion v\d+ \(([^)]+)\)/m.exec(decision.body)?.[1]
        ?? /^Result: champion v\d+ was replaced by v\d+ \(([^)]+)\)/m.exec(decision.body)?.[1];
      if (resSeed) {
        seed = resSeed;
      }
    }
    if (!seed) {
      const v1 = decisions.find(entry => entry.title === "First judge");
      if (version === 1 && v1) {
        seed = CHAMPION_V1.exec(v1.body)?.[1];
      }
    }

    // Outcome: challenger vote if any critic brought a challenger, else `holds k/n` once all decided, else pending.
    const challengerCell = cells.find(cell => cell.verdict === "challenger");
    const voteCalls = versionCalls.filter(call => call.kind === "vote");
    const angleVoteDecision = lastDecision(decisions, title => {
      const match = ANGLE_VOTE_TITLE.exec(title);
      return Boolean(match?.[1]?.startsWith(`angle-v${version}-`));
    });
    let outcome: AngleRow["outcome"] = { kind: "pending" };
    if (challengerCell || voteCalls.length > 0 || angleVoteDecision) {
      const challenger = challengerCell?.callId ?? ANGLE_VOTE_TITLE.exec(angleVoteDecision?.title ?? "")?.[1] ?? `angle-v${version}-critic-1`;
      const key = `${challenger}-vote`;
      const vote = parseVoteResult({
        key,
        holder: seed ?? `v${version}`,
        challenger,
        decision: angleVoteDecision,
        calls: voteCalls.filter(call => call.id.startsWith(`${key}-j`)),
        expectedVotes,
      });
      const resultLine = decision?.body.split("\n").find(line => line.startsWith("Result:"));
      outcome = { kind: "vote", vote, decision: resultLine?.replace(/^Result:\s*/, "") };
    } else if (cells.length > 0 && cells.every(cell => cell.verdict === "holds")) {
      outcome = { kind: "holds", holds: cells.length, total: cells.length };
    }

    return { check, version, seed, cells, outcome, decisionId: decision?.id };
  });
};

export { LOOPBACK_VOTE_TITLE, ROUND_VOTE_TITLE, pad2 };
