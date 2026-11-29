/**
 * The four append-only logs (notes, deviations, decisions, rejected) as entries by id, the champion's version
 * history, merge id sets and `noteState(id, version)`, which follows the current champion as the CLI keeps it:
 * a note counts as merged only if a merge into that version added its id, so after a crowning every active note is
 * pending again. A last line with no trailing newline is held back as partial until the next fetch.
 */
import {
  APPROACH_REPLACED, CHAMPION_CHANGED, CHAMPION_V1, DECISION_HEADING, DEVIATION_FIELDS, DEVIATION_LINE, DISPUTE_LINE,
  DISPUTE_WHERE, LOOPBACK_VOTE_TITLE, NOTE_LINE, NOTE_SOURCE_FOLLOW_UP, NOTE_SOURCE_JUDGE, NOTE_SOURCE_ROUND,
  REJECTED_LINE, REJECTED_SUMMARY, RESULT_REPLACED, ROUND_TITLE, ROUND_VOTE_TITLE, ANGLE_TITLE, ANGLE_VOTE_TITLE, VOTE_RESULT,
  noteIdsIn,
} from "./patterns.ts";
import { firstSentence } from "./sections.ts";
import type {
  DecisionEntry, DeviationEntry, DeviationGroup, DisputeEntry, Ledger, LedgerEntry, LedgerFile, NoteEntry, NoteSource,
  NoteState, RejectedEntry, RejectedTag, Severity,
} from "./types.ts";

export type LedgerTexts = Partial<Record<LedgerFile, string>>;
export type MergeIds = { round: number; version: number; ids: readonly string[] };

/** The text up to its last newline: a last line still being written is held back until the next fetch. */
export const completeText = (text: string): string => {
  if (text.endsWith("\n")) {
    return text;
  }
  const end = text.lastIndexOf("\n");
  return end < 0 ? "" : text.slice(0, end + 1);
};

const entryLines = (text: string): string[] => {
  return completeText(text).split("\n").map(line => line.replace(/\r$/, "")).filter(line => line.startsWith("- "));
};

export const parseNoteSource = (text: string): NoteSource => {
  const round = NOTE_SOURCE_ROUND.exec(text);
  if (round) {
    return { kind: "round", round: Number(round[1]), request: Number(round[2]), focus: round[3] };
  }
  const judge = NOTE_SOURCE_JUDGE.exec(text);
  if (judge?.[2]) {
    return { kind: "judge", judge: Number(judge[1]), seed: judge[2] };
  }
  const followUp = NOTE_SOURCE_FOLLOW_UP.exec(text);
  if (followUp) {
    return { kind: "follow-up", n: Number(followUp[1]) };
  }
  return { kind: "other", text };
};

export const parseNotes = (text: string): { notes: NoteEntry[]; disputes: DisputeEntry[] } => {
  const notes: NoteEntry[] = [];
  const disputes: DisputeEntry[] = [];
  for (const line of entryLines(text)) {
    const note = NOTE_LINE.exec(line);
    if (note?.[1] && note[3] !== undefined) {
      notes.push({
        kind: "note", id: note[1], severity: note[2] as Severity, source: parseNoteSource(note[3]), sourceText: note[3], text: note[4] ?? "", line,
      });
      continue;
    }
    const dispute = DISPUTE_LINE.exec(line);
    if (dispute?.[1] && dispute[2] && dispute[3] !== undefined) {
      const where = DISPUTE_WHERE.exec(dispute[3]);
      disputes.push({
        kind: "dispute", id: dispute[1], note: dispute[2], where: dispute[3],
        round: where ? Number(where[1]) : undefined, request: where ? Number(where[2]) : undefined, text: dispute[4] ?? "", line,
      });
    }
  }
  return { notes, disputes };
};

/** Cuts `Change … Why: … Gain: … Cost: … Literal version: …` at the labels addDeviations writes, in order. */
const deviationFields = (rest: string): Pick<DeviationEntry, "change" | "why" | "gain" | "cost" | "literal"> => {
  const values: (string | undefined)[] = [];
  let remaining = rest;
  let current = 0;
  const cuts: { index: number; field: number }[] = [];
  DEVIATION_FIELDS.forEach((label, field) => {
    const index = remaining.indexOf(label, current);
    if (index >= 0) {
      cuts.push({ index, field });
      current = index + label.length;
    }
  });
  const change = remaining.slice(0, cuts[0]?.index ?? remaining.length);
  cuts.forEach((cut, i) => {
    const label = DEVIATION_FIELDS[cut.field] ?? "";
    values[cut.field] = remaining.slice(cut.index + label.length, cuts[i + 1]?.index ?? remaining.length).trim();
  });
  remaining = "";
  return { change: change.trim(), why: values[0], gain: values[1], cost: values[2], literal: values[3] };
};

export const parseDeviations = (text: string): DeviationEntry[] => {
  return entryLines(text).flatMap((line): DeviationEntry[] => {
    const match = DEVIATION_LINE.exec(line);
    if (!match?.[1] || match[3] === undefined) {
      return [];
    }
    return [{ kind: "deviation", id: match[1], size: match[2] as "small" | "big", seed: match[3], flaggedBy: match[4], ...deviationFields(match[5] ?? ""), line }];
  });
};

const REJECTED_TAGS: readonly RejectedTag[] = ["approach", "angle", "loopback", "challenger", "note"];

export const parseRejected = (text: string): RejectedEntry[] => {
  return entryLines(text).flatMap((line): RejectedEntry[] => {
    const match = REJECTED_LINE.exec(line);
    if (!match?.[1]) {
      return [];
    }
    const rawTag = match[2];
    const tag = REJECTED_TAGS.find(item => item === rawTag) ?? "other";
    const body = match[4] ?? "";
    return [{
      kind: "rejected", id: match[1], tag, note: match[3], text: body,
      firstSentence: firstSentence(body), summary: REJECTED_SUMMARY.exec(body)?.[1]?.trim(), line,
    }];
  });
};

export const parseDecisions = (text: string): DecisionEntry[] => {
  const blocks: { id: string; title: string; lines: string[] }[] = [];
  for (const raw of completeText(text).split("\n")) {
    const line = raw.replace(/\r$/, "");
    const heading = line.startsWith("### ") ? DECISION_HEADING.exec(line) : null;
    if (heading?.[2]) {
      blocks.push({ id: heading[1] ?? heading[2], title: heading[2], lines: [] });
    } else {
      blocks.at(-1)?.lines.push(line);
    }
  }
  return blocks.map(block => ({ kind: "decision", id: block.id, title: block.title, body: block.lines.join("\n").trim() }));
};

// ── deviation groups ────────────────────────────────────────────────────────

const words = (text: string): Set<string> => {
  return new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
};

/** How much of the shorter change the longer one repeats, by distinct words of 4+ letters. */
const overlap = (a: Set<string>, b: Set<string>): number => {
  const smaller = a.size <= b.size ? a : b;
  const larger = smaller === a ? b : a;
  if (smaller.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const word of smaller) {
    if (larger.has(word)) {
      shared += 1;
    }
  }
  return shared / smaller.size;
};

const REPEAT_THRESHOLD = 0.4;

/** Each seed's own entries with the judge flags that repeat each folded under it, the rest as unlogged. Champion first. */
export const groupDeviations = (deviations: readonly DeviationEntry[], champion: string | undefined): DeviationGroup[] => {
  const bySeed = new Map<string, DeviationEntry[]>();
  for (const entry of deviations) {
    bySeed.set(entry.seed, [...(bySeed.get(entry.seed) ?? []), entry]);
  }
  const groups = [...bySeed].map(([seed, entries]): DeviationGroup => {
    const own = entries.filter(entry => entry.flaggedBy === undefined).map(entry => ({ entry, flags: [] as DeviationEntry[], words: words(entry.change) }));
    const unlogged: DeviationEntry[] = [];
    for (const flag of entries.filter(entry => entry.flaggedBy !== undefined)) {
      const flagWords = words(flag.change);
      let best: (typeof own)[number] | undefined;
      let bestScore = REPEAT_THRESHOLD;
      for (const item of own) {
        const score = overlap(flagWords, item.words);
        if (score >= bestScore) {
          best = item;
          bestScore = score;
        }
      }
      if (best) {
        best.flags.push(flag);
      } else {
        unlogged.push(flag);
      }
    }
    return { seed, own: own.map(item => ({ entry: item.entry, flags: item.flags })), unlogged, flagCount: entries.length - own.length };
  });
  return groups.sort((a, b) => Number(b.seed === champion) - Number(a.seed === champion));
};

// ── champion history ────────────────────────────────────────────────────────

export type ChampionVersion = {
  version: number;
  /** The approach that became this version: seed-07, r03-s4, angle-v1-critic-2, loopback-seed-02. */
  source: string;
  via: "first-judge" | "loopback" | "angle" | "round" | "unknown";
  /** The challenge round whose vote (or the angle check after it) crowned it; undefined before the rounds. */
  round: number | undefined;
  decisionId: string | undefined;
  /** "2–1" for crownings by vote. */
  tally: string | undefined;
};

const viaOf = (source: string): ChampionVersion["via"] => {
  if (/^r\d+-s\d+$/.test(source)) {
    return "round";
  }
  if (source.startsWith("angle-")) {
    return "angle";
  }
  return source.startsWith("loopback-") ? "loopback" : "unknown";
};

/**
 * Every champion version in order, from the First judge decision, the vote decisions that crowned a challenger,
 * `[approach] Champion vN … was replaced by …` lines and `The champion changed to vN.` round lines.
 */
export const championHistory = (decisions: readonly DecisionEntry[], rejected: readonly RejectedEntry[]): ChampionVersion[] => {
  const byVersion = new Map<number, ChampionVersion>();
  const add = (entry: ChampionVersion): void => {
    if (!byVersion.has(entry.version)) {
      byVersion.set(entry.version, entry);
    }
  };
  let openRound: number | undefined;
  let latest = 0;
  for (const decision of decisions) {
    if (decision.title === "First judge") {
      const seed = CHAMPION_V1.exec(decision.body)?.[1];
      if (seed) {
        add({ version: 1, source: seed, via: "first-judge", round: undefined, decisionId: decision.id, tally: undefined });
        latest = Math.max(latest, 1);
      }
      continue;
    }
    const roundVote = ROUND_VOTE_TITLE.exec(decision.title);
    if (roundVote) {
      openRound = Number(roundVote[1]);
    }
    const vote = roundVote ?? ANGLE_VOTE_TITLE.exec(decision.title) ?? LOOPBACK_VOTE_TITLE.exec(decision.title);
    if (vote) {
      const result = VOTE_RESULT.exec(decision.body);
      if (result?.[4] === "wins" && result[1]) {
        const wins = Number(result[2]);
        latest += 1;
        add({
          version: latest, source: result[1], via: viaOf(result[1]), round: openRound, decisionId: decision.id,
          tally: `${wins}–${Number(result[3]) - wins}`,
        });
      }
      continue;
    }
    const round = ROUND_TITLE.exec(decision.title);
    if (round) {
      const changed = CHAMPION_CHANGED.exec(decision.body);
      if (changed && Number(changed[1]) > latest) {
        latest = Number(changed[1]);
        add({ version: latest, source: "", via: "unknown", round: Number(round[1]), decisionId: decision.id, tally: undefined });
      }
      openRound = undefined;
      continue;
    }
    if (ANGLE_TITLE.test(decision.title) || decision.title === "Loopback") {
      const replaced = RESULT_REPLACED.exec(decision.body);
      if (replaced?.[3] && Number(replaced[2]) > latest) {
        latest = Number(replaced[2]);
        add({ version: latest, source: replaced[3], via: viaOf(replaced[3]), round: openRound, decisionId: decision.id, tally: undefined });
      }
    }
  }
  for (const entry of rejected) {
    const replaced = entry.tag === "approach" ? APPROACH_REPLACED.exec(entry.text) : null;
    if (!replaced?.[3]) {
      continue;
    }
    const version = Number(replaced[4]);
    const known = byVersion.get(version);
    if (known && !known.source) {
      byVersion.set(version, { ...known, source: replaced[3], via: viaOf(replaced[3]) });
    }
    if (!byVersion.has(Number(replaced[1])) && replaced[2]) {
      add({ version: Number(replaced[1]), source: replaced[2], via: Number(replaced[1]) === 1 ? "first-judge" : viaOf(replaced[2]), round: undefined, decisionId: undefined, tally: undefined });
    }
    if (!known) {
      const round = /^r(\d+)-s\d+$/.exec(replaced[3]);
      add({ version, source: replaced[3], via: viaOf(replaced[3]), round: round ? Number(round[1]) : undefined, decisionId: undefined, tally: undefined });
    }
  }
  return [...byVersion.values()].sort((a, b) => a.version - b.version);
};

/** The champion version a round started from: the newest one crowned before it. */
export const versionBeforeRound = (history: readonly ChampionVersion[], round: number): number => {
  return history.filter(item => item.round === undefined || item.round < round).at(-1)?.version ?? 1;
};

/** The champion version a round's merge writes into: the newest one crowned by the end of its votes. */
export const versionAfterRound = (history: readonly ChampionVersion[], round: number): number => {
  return history.filter(item => item.round === undefined || item.round <= round).at(-1)?.version ?? 1;
};

/** Note ids a merge added: cited in round-NN.md, not in round-NN-before.md. */
export const mergeAdded = (before: string, after: string): string[] => {
  const already = new Set(noteIdsIn(before));
  return noteIdsIn(after).filter(id => !already.has(id));
};

// ── the ledger ──────────────────────────────────────────────────────────────

const hasUnknownLines = (text: string | undefined): boolean => {
  return text !== undefined && completeText(text).split("\n").some(line => line.startsWith("- ") || line.startsWith("### "));
};

export const parseLedger = (texts: LedgerTexts, merges: readonly MergeIds[], champion: string | undefined): Ledger => {
  const { notes, disputes } = parseNotes(texts.notes ?? "");
  const deviations = parseDeviations(texts.deviations ?? "");
  const decisions = parseDecisions(texts.decisions ?? "");
  const rejected = parseRejected(texts.rejected ?? "");
  const entries = new Map<string, LedgerEntry>();
  for (const entry of [...notes, ...disputes, ...deviations, ...decisions, ...rejected]) {
    entries.set(entry.id, entry);
  }
  const rejectedNotes = new Map<string, string>();
  for (const entry of rejected) {
    if (entry.note && !rejectedNotes.has(entry.note)) {
      rejectedNotes.set(entry.note, entry.id);
    }
  }
  /** note id → version → round of the merge that added it. */
  const mergedInto = new Map<string, Map<number, number>>();
  for (const merge of merges) {
    for (const id of merge.ids) {
      const versions = mergedInto.get(id) ?? new Map<number, number>();
      if (!versions.has(merge.version)) {
        versions.set(merge.version, merge.round);
      }
      mergedInto.set(id, versions);
    }
  }
  const noteState = (id: string, version: number): NoteState => {
    const by = rejectedNotes.get(id);
    if (by) {
      return { state: "rejected", by };
    }
    const round = mergedInto.get(id)?.get(version);
    return round === undefined ? { state: "pending" } : { state: "merged", version, round };
  };
  return {
    entries, notes, disputes, deviations, rejected, decisions,
    recognised: {
      notes: notes.length + disputes.length > 0 || !hasUnknownLines(texts.notes),
      deviations: deviations.length > 0 || !hasUnknownLines(texts.deviations),
      decisions: decisions.length > 0 || !hasUnknownLines(texts.decisions),
      rejected: rejected.length > 0 || !hasUnknownLines(texts.rejected),
    },
    rejectedNotes,
    deviationGroups: groupDeviations(deviations, champion),
    merges,
    noteState,
  };
};

/** The last decision with this title (a resumed run can log a round twice; the later one stands). */
export const lastDecision = (decisions: readonly DecisionEntry[], test: (title: string) => boolean): DecisionEntry | undefined => {
  return decisions.findLast(decision => test(decision.title));
};
