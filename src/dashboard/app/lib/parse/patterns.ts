/**
 * The text shapes the CLI writes into a run folder, in one place. The CLI's pure reader (`parseResponse` in
 * src/parse.ts, no node imports) is re-exported for the answer formats; the ledger lines, decision bodies and
 * prompt markers are written inline in pipeline.ts and prompts.ts, which import node modules, so their templates
 * are mirrored here as named regexes, seeded with the lines seen in a real run.
 */
import type { FocusLabel, Severity } from "./types.ts";

export { FormatError, parseResponse } from "../../../../parse.ts";

/** Any ledger id: N- notes, D- disputes, V- deviations, X- rejections, J- decisions. Global: reset `lastIndex` or use matchAll. */
export const ID_RE = /\b[NDVXJ]-\d{3,}\b/g;
/** A note id anywhere in text (merge citations, spec text, live answers). */
export const NOTE_ID_RE = /\bN-\d{3,}\b/g;
/** A whole string that is a note id, as parse.ts checks it. */
export const NOTE_ID = /^N-\d{3,}$/;

/**
 * A call id inside ledger text: seeds, judges, votes, round requests and merges, critics, loopbacks, sorts and drift
 * votes, and a research-only run's briefs, layered research agents and judges. Ids without a number (intent,
 * compress) are left out: as plain words they would match ordinary prose.
 */
export const CALL_ID_RE = /\b(?:seed-\d{2,}|judge-\d+|tie-\d+-j\d+|r\d{2,}-(?:s\d+(?:-vote-j\d+)?|merge)|angle-v\d+-critic-\d+(?:-vote-j\d+)?|loopback-seed-\d{2,}(?:-vote-j\d+)?|research-\d{2,}|research-l\d+-\d{2,}|rseed-\d{2,}|rjudge-\d+|sort-v\d+|drift(?:-p\d+)?-v\d+-j\d+)\b/g;

// ── ledger lines ────────────────────────────────────────────────────────────

/** `- N-001 [must] (round 1, seed 1, missing requirements) text` — the source runs to the first `)`, as the CLI restores it. */
export const NOTE_LINE = /^- (N-\d+) \[(must|should|nice)\] \((.*?)\) ?(.*)$/;
/** Note sources: `round 1, seed 1, edge cases` (seed = the 1-based request), `first judge 1, from seed-05`, `follow-up 2 from the user`. */
export const NOTE_SOURCE_ROUND = /^round (\d+), seed (\d+)(?:, (.+))?$/;
export const NOTE_SOURCE_JUDGE = /^first judge (\d+), from (\S+)$/;
export const NOTE_SOURCE_FOLLOW_UP = /^follow-up (\d+) from the user$/;
/** `- D-038 disputes N-093 (round 5, seed 1) reason`. */
export const DISPUTE_LINE = /^- (D-\d+) disputes (N-\d+) \(([^)]*)\) ?(.*)$/;
export const DISPUTE_WHERE = /^round (\d+), seed (\d+)$/;
/** `- V-001 [small] (seed-01) Change: …` and the judge-flagged `- V-029 [small] (seed-06, flagged by a judge in J-002 (vote 1)) Change: …`. */
export const DEVIATION_LINE = /^- (V-\d+) \[(small|big)\] \((.*?)(?:, flagged by (.*?))?\) Change: (.*)$/;
/** The fields after Change, in the order addDeviations writes them. */
export const DEVIATION_FIELDS = [" Why: ", " Gain: ", " Cost: ", " Literal version: "] as const;
/** `- X-001 [approach] …`, `- X-020 [note N-012] …`, or an untagged line. */
export const REJECTED_LINE = /^- (X-\d+) (?:\[([a-z]+)(?: (N-\d+))?\] )?(.*)$/;
/** `seed-01 lost the first judge with rank total 14 against 12 for seed-07.` */
export const APPROACH_LOST = /^(\S+) lost the first judge with rank total (\d+) against (\d+) for (\S+?)\./;
/** `Champion v1 (seed-07) was replaced by r03-s4 (v2).` */
export const APPROACH_REPLACED = /^Champion v(\d+) \(([^)]*)\) was replaced by (\S+) \(v(\d+)\)\./;
/** `Angle check of champion v1 (seed-07), critic 1 (hindsight): the angle holds, so this other angle lost. <other>` */
export const ANGLE_HOLDS = /^Angle check of champion v(\d+) \(([^)]*)\), critic (\d+) \(([^)]+)\): the angle holds, so this other angle lost\.\s*(.*)$/;
/** `angle-v1-critic-2 lost the vote with 1 of 3.` / `… was not voted on because …`; also `[challenger]` and `[loopback]`. */
export const CONTENDER_LOST = /^(\S+) (?:lost the vote with (\d+) of (\d+)|was not voted on because)/;
/** The Summary part of a rejected line, up to the next labelled part. */
export const REJECTED_SUMMARY = /Summary(?: of v\d+)?: (.*?)(?= Judges' reasons:| Saved in champions\/| Its claim:|$)/;

// ── decisions.md ────────────────────────────────────────────────────────────

/** `### J-003 First judge`, or the id-less `### Un-mutate`. */
export const DECISION_HEADING = /^### (?:(J-\d+) )?(.+)$/;
/** `- Judge 1 saw A = seed-02, B = seed-14, … Ranking: seed-02 > seed-08 > … .` */
export const JUDGE_SAW = /^- Judge (\d+) saw (.+?)\. Ranking: (.+?)\.?\s*$/;
export const JUDGE_FAILED = /^- Judge (\d+) failed/;
/** `A = seed-02` pairs inside a saw line or a vote line. */
export const LABEL_PAIR = /\b([A-Z]+) = (\S+?)(?=[,.)]|$)/g;
/** `- Judge 1 (A = seed-06, B = seed-07) picked B (seed-07).` / `picked no clear winner.` */
export const VOTE_LINE = /^- Judge (\d+) \(A = (\S+), B = (\S+)\) picked (?:([AB]) \(|no clear winner)/;
/** `- Judge 2 failed and counts for seed-07: …` */
export const VOTE_FAILED = /^- Judge (\d+) failed and counts for /;
/** `Result: seed-07 got 3 of 3 votes and wins.` */
export const VOTE_RESULT = /^Result: (\S+) got (\d+) of (\d+) votes and (wins|loses)\./m;
export const RANK_TOTALS = /^Rank totals \(lower is better\): (.+)\.$/m;
export const CHAMPION_V1 = /^Champion v1: (\S+?)\.$/m;
export const TIE_TITLE = /^Tie vote: (\S+) against (\S+)$/;
export const ROUND_TITLE = /^Round (\d+)$/;
export const ROUND_VOTE_TITLE = /^Round (\d+) challenger (\S+) against champion v(\d+)$/;
export const ANGLE_TITLE = /^Angle check of champion v(\d+)$/;
export const ANGLE_VOTE_TITLE = /^Angle challenger (\S+) against champion v(\d+)$/;
export const LOOPBACK_VOTE_TITLE = /^Contrarian (\S+) against champion v(\d+)$/;
export const FOLLOW_UP_TITLE = /^Follow-up (\d+)$/;
/** `- Critic 1 (hindsight): the angle holds.`, `- Critic 2 (walk the build, contrarian) brought challenger angle-v1-critic-2: …`, `… failed: …`. */
export const CRITIC_LINE = /^- Critic (\d+) \(([^,)]+)(?:, [^)]*)?\)(?:: the angle (holds)| brought (challenger) (\S+): (.*)| (failed): (.*))/;
/** `Result: champion v1 was replaced by v2 (angle-v1-critic-2).` (angle checks and the loopback) */
export const RESULT_REPLACED = /^Result: champion v(\d+)(?: \([^)]*\))? was replaced by v(\d+) \(([^)]+)\)\./m;
/** `- Seed 2 (edge cases, pragmatist): added N-024 [must], …; 0 disputes; no challenger.` or `… failed: …`. */
export const ROUND_SEED_LINE = /^- Seed (\d+) \(([^,)]+)(?:, [^)]*)?\)(?::| failed:) ?(.*)$/;
export const CHAMPION_CHANGED = /^The champion changed to v(\d+)\.$/m;
export const MERGED_LINE = /^Merged into the champion: (.+)\.$/m;
/** Any merge outcome line that is not a success: skipped, failed, or nothing to merge. */
export const MERGE_PROBLEM = /^(Merge skipped: .*|The merge call failed .*)$/m;
export const MERGE_NOTHING = /^No new notes to merge\.$/m;
/** `18 must and 157 should additions. Quiet round 1 of 3 in a row.` / `… Not a quiet round.` */
export const ROUND_QUIET = /^(\d+) must and (\d+) should additions\. (?:Quiet round (\d+) of (\d+) in a row\.|Not a quiet round\.)$/m;
/** `12 items checked: 9 in the spec, 1 left out on purpose, 2 lost.` */
export const COVERAGE_LINE = /^(\d+) items checked: (\d+) in the spec, (\d+) left out on purpose, (\d+) lost\.$/m;

/** The rounds sentence of the run report: `Stage 4 ran 3 rounds and …` / `Stage 4 ended …`. */
export const REPORT_ROUNDS = /^Stage 4 (?:ran|ended)\b.*$/m;

// ── prompts and answers ─────────────────────────────────────────────────────

/** The round prompt's focus line (prompts.ts), in the long form. */
export const FOCUS_LINE = /^Your focus this round: (.+)$/m;
/** The seed prompt's lens marker; a plain seed has none. */
export const LENS_LINE = /^Your lens: (.+)$/m;
/** `<approach id="A">` blocks of a ranking or vote prompt. */
export const APPROACH_BLOCK = /<approach id="([A-Z]+)">\n([\s\S]*?)\n<\/approach>/g;

/** The hours figure the CLI requires in `## Build effort` (parse.ts). */
export const EFFORT_HOURS = /\b(\d[\d,]*(?:\.\d+)?)(?:\s*[-–]\s*\d[\d,]*(?:\.\d+)?)?\**\s*(?:(?:person|engineer|developer|dev|working|work)[- ])?(?:hours?|hrs?|h)\b/i;

/** `FOCUSES` (prompts.ts, long form in the prompt) and `FOCUS_TAGS` (pipeline.ts, in notes and decisions), by index. */
export const FOCUSES = [
  "Missing requirements and hidden assumptions",
  "Edge cases and failure modes",
  "Existing tools that already do part of this (web search on)",
  "What can be removed",
  "What someone who has built this before would criticise",
  "Open: what is still missing or wrong?",
] as const;
export const FOCUS_TAGS = ["missing requirements", "edge cases", "existing tools", "what can be removed", "builder's critique", "open"] as const;
/** The short labels a RequestCell shows, by the same index. */
export const FOCUS_LABELS: readonly FocusLabel[] = ["missing", "edges", "tools", "remove", "builder", "open"];
export const CRITIC_TAGS = ["hindsight", "walk the build", "outside view"] as const;
export const SEVERITIES: readonly Severity[] = ["must", "should", "nice"];

/** The focus index a round request gets when nothing else names it (pipeline.ts `focusIndex`). */
export const focusIndexOf = (round: number, perRound: number, request: number): number => {
  return ((round - 1) * perRound + (request - 1)) % FOCUSES.length;
};

/** A focus tag (`edge cases`), long label (`Edge cases and failure modes`) or short label, as a short label. */
export const focusLabelOf = (text: string | undefined): FocusLabel | undefined => {
  if (text === undefined) {
    return undefined;
  }
  const clean = text.trim().toLowerCase();
  const tag = FOCUS_TAGS.findIndex(item => item === clean);
  if (tag >= 0) {
    return FOCUS_LABELS[tag];
  }
  const long = FOCUSES.findIndex(item => clean.startsWith(item.toLowerCase()) || item.toLowerCase().startsWith(clean));
  if (long >= 0 && clean.length > 3) {
    return FOCUS_LABELS[long];
  }
  return FOCUS_LABELS.find(label => label === clean);
};

// ── call ids ────────────────────────────────────────────────────────────────

/** `r03-s2` */
export const REQUEST_ID = /^r(\d+)-s(\d+)$/;
/** `r03-merge` */
export const MERGE_ID = /^r(\d+)-merge$/;
/** Any call of a challenge round: requests, their votes and the merge. */
export const ROUND_CALL_ID = /^r(\d+)-/;
/** A vote call: `<key>-j<n>`. */
export const VOTE_ID = /^(.+)-j(\d+)$/;
export const TIE_ID = /^tie-(\d+)-j(\d+)$/;
export const SEED_ID = /^seed-(\d+)$/;
export const JUDGE_ID = /^judge-(\d+)$/;
export const CRITIC_ID = /^angle-v(\d+)-critic-(\d+)$/;
export const ANGLE_CALL_ID = /^angle-v(\d+)-critic-(\d+)(?:-vote-j(\d+))?$/;
export const SORT_ID = /^sort-v(\d+)$/;
export const PROBE_ID = /^probe-(.+)-([a-z]+)$/;
/** `research-l2-01`: agent 1 of web-research layer 2 in a research-only run. */
export const RESEARCH_LAYER_ID = /^research-l(\d+)-(\d+)$/;
/** The `-p2` pass suffix of a finishing call (`compress-p2`, `drift-p2-v1-j1`, `research-report-p2`). */
export const PASS_SUFFIX = /^(?:drift|compress|coverage|patch|review|research-report)-p(\d+)(?:-|$)/;

export const pad2 = (n: number): string => String(n).padStart(2, "0");
export const requestId = (round: number, request: number): string => `r${pad2(round)}-s${request}`;
/** "r3·2", as the ledgers and the Flow name a request. */
export const requestLabel = (round: number, request: number): string => `r${round}·${request}`;
export const seedId = (index: number): string => `seed-${pad2(index)}`;

/** Every distinct note id in text, in first-seen order. */
export const noteIdsIn = (text: string): string[] => {
  return [...new Set(text.match(NOTE_ID_RE) ?? [])];
};
