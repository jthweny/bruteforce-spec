import type {
  Approach, CoverageItem, DeviationInput, DroppedNote, Finding, JudgedChange,
  NoteDecision, Priority, ResponseKind, ResponseMap, ValidationContext,
} from "./contracts.ts";
import { QUESTION_DETAIL } from "./contracts.ts";
import type { MemoryDiffOp } from "./memory.ts";
import type { CandidateLesson } from "./memory-scan.ts";
import { isProposalKind, isProposalSize, isProposalVerdict, PROPOSAL_SIZES, type ProposalItem, type ShadowPrediction } from "./taste.ts";
import type { BuildSlice } from "./worktree-builder.ts";
export class FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormatError";
  }
}

type Section = { name: string; body: string; start: number };
const APPROACH_HEADINGS = ["Summary", "Approach", "Parts", "Build order", "Build effort", "Risks and unknowns", "Alternatives I rejected", "Deviations"];
const SPEC_HEADINGS = ["Where this differs from what you asked", "Goal", "The approach", "Parts", "How it works", "Build order", "Edge cases and failures", "Out of scope", "Risks and open questions", "Approaches we rejected", "Done means"];
const NOTE_ID = /^N-\d{3,}$/;

function fail(message: string): never {
  throw new FormatError(message);
}

function substantive(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || /^(?:none|n\/?a|tbd|todo|[-.\s…]+)$/i.test(value.trim())) {
    fail(`${label} must contain substantive text`);
  }
  return value.trim();
}

/**
 * Splits an answer at its `## ` headings. Deeper headings (`###` and below) are content of the
 * section they sit in: a spec's "How it works" may have numbered sub-steps, and a round's
 * Challenger holds a whole nested approach. Only `#` and `##` lines outside the format fail.
 */
function sections(text: string): Section[] {
  if (!text.trim()) fail("Empty response");
  const result: Section[] = [];
  let offset = 0;
  let current: Section | undefined;
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const clean = line.replace(/\r$/, "");
    if (current) {
      const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(clean);
      if (marker) {
        const run = marker[1]!;
        if (!fence) fence = run;
        else if (run[0] === fence[0] && run.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      }
    }
    if (!fence && /^\s*#+(?:\s|$)/.test(clean)) {
      const heading = /^## ([^#\r\n]+)$/.exec(clean);
      if (heading) {
        current = { name: heading[1]!, body: "", start: offset };
        result.push(current);
      } else if (current && /^#{3,6} \S/.test(clean)) {
        current.body += `${line}\n`;
      } else {
        fail(`Unexpected heading: ${clean}`);
      }
    } else if (!current) {
      if (clean.trim()) fail("Text before first heading");
    } else {
      current.body += `${line}\n`;
    }
    offset += line.length + 1;
  }
  for (const section of result) {
    section.body = section.body.trim();
    if (!section.body) fail(`Empty section: ${section.name}`);
  }
  return result;
}

function layout(found: Section[], expected: string[]): Record<string, string> {
  if (found.length !== expected.length || found.some((section, index) => section.name !== expected[index])) {
    fail(`Expected headings in order: ${expected.join(", ")}`);
  }
  return Object.fromEntries(found.map((section) => [section.name, section.body]));
}

function record(value: unknown, allowed: string[], required: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  const object = value as Record<string, unknown>;
  if (Object.keys(object).some((key) => !allowed.includes(key))) fail(`Unknown field in ${label}`);
  if (required.some((key) => !Object.hasOwn(object, key))) fail(`Missing field in ${label}`);
  return object;
}

function jsonLine(body: string, allowed: string[], required: string[]): Record<string, unknown> {
  if (body.includes("\n") || body.includes("\r")) fail("Structured fields require exactly one JSON line");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    fail("Malformed JSON line");
  }
  const objects: Set<string>[] = [];
  for (let index = 0; index < body.length; index++) {
    if (body[index] === "{") objects.push(new Set());
    else if (body[index] === "}") objects.pop();
    else if (body[index] === '"') {
      const start = index++;
      while (index < body.length && body[index] !== '"') {
        if (body[index] === "\\") index++;
        index++;
      }
      let next = index + 1;
      while (/\s/.test(body[next] ?? "") && next < body.length) next++;
      if (body[next] === ":") {
        const key = JSON.parse(body.slice(start, index + 1)) as string;
        const keys = objects[objects.length - 1]!;
        if (keys.has(key)) fail(`Duplicate JSON field: ${key}`);
        keys.add(key);
      }
    }
  }
  return record(value, allowed, required, "verdict");
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  return value;
}

function exactUnique(actual: string[], expected: string[] | undefined, label: string): void {
  if (new Set(actual).size !== actual.length) fail(`Duplicate ${label}`);
  if (expected && (actual.length !== expected.length || actual.some((value) => !expected.includes(value)))) {
    fail(`${label} must cover every requested value exactly once`);
  }
}

function noteId(value: unknown, ids?: string[]): string {
  if (typeof value !== "string" || !NOTE_ID.test(value)) fail("Invalid note id");
  if (ids && !ids.includes(value)) fail(`Unknown note id: ${value}`);
  return value;
}

/**
 * "None", "None.", "**None.**", "- None", or a single-line "None. <reason>" / "None — <reason>":
 * the model saying a list is empty. Multi-line text after bare "None" (trailing prose) still fails,
 * and sentences like "None of the…" do not match because "None" is not followed by a break.
 */
export function isNone(body: string): boolean {
  const trimmed = body.trim();
  if (/^(?:[-*+]\s+)?[*_`]*none[.!]?[*_`]*[.!]?$/i.test(trimmed)) return true;
  if (trimmed.includes("\n")) return false;
  return /^(?:[-*+]\s+)?[*_`]*none(?:[*_`]*[.!?:;—–-]|[.!?:;—–-][*_`]*)(?:\s|$)|^(?:[-*+]\s+)?[*_`]*none[*_`]*\s*(?:\(|\s+[—–-](?:\s|$))/i.test(trimmed);
}

function lines(body: string): string[] {
  return body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** One entry per unindented line; indented lines continue the entry above (nested bullets, wrapped text). */
function items(body: string): string[] {
  const result: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s/.test(line) && result.length) result[result.length - 1] += ` ${line.trim()}`;
    else result.push(line.trim());
  }
  return result;
}

/** Like `items`, and a detail line ("Why I'm asking:", "Options:", "My pick:") also continues the question above, indented or not. */
function questionItems(body: string): string[] {
  const result: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if ((/^\s/.test(line) || QUESTION_DETAIL.test(line)) && result.length) result[result.length - 1] += ` ${line.trim()}`;
    else result.push(line.trim());
  }
  return result;
}

function questionList(body: string): string[] {
  const questions = isNone(body) ? [] : questionItems(body).map((line) => substantive(line.replace(/^(?:[-*]|\d+[.)])\s+/, ""), "Question"));
  if (questions.length > 5) fail("At most five questions are allowed");
  return questions;
}

const DEVIATION_FIELD = /^(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*(Change|Why|Gain|Cost|Size|Literal)(?::\*\*|\*\*:)|__(Change|Why|Gain|Cost|Size|Literal)(?::__|__:)|(Change|Why|Gain|Cost|Size|Literal):)\s*(.*)$/i;

function deviations(body: string): DeviationInput[] {
  if (isNone(body)) return [];
  type FieldName = "Change" | "Why" | "Gain" | "Cost" | "Size" | "Literal";
  const entries: Array<{ name: FieldName; raw: string }> = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = DEVIATION_FIELD.exec(trimmed);
    if (match) {
      const rawName = (match[1] ?? match[2] ?? match[3])!;
      const name = (rawName[0]!.toUpperCase() + rawName.slice(1).toLowerCase()) as FieldName;
      entries.push({ name, raw: match[4]!.trim() });
    } else if (/^\s/.test(line) && entries.length) {
      const prev = entries[entries.length - 1]!;
      prev.raw = prev.raw ? `${prev.raw} ${trimmed}` : trimmed;
    } else {
      fail(`Malformed deviation field: "${trimmed.slice(0, 80)}" (expected "- Change:", "- Why:", "- Gain:", "- Cost:", "- Size:", optional "- Literal:")`);
    }
  }
  const result: DeviationInput[] = [];
  let fields: Partial<DeviationInput> | undefined;
  let next = 0;
  const names = ["Change", "Why", "Gain", "Cost", "Size"] as const;
  function finish(): void {
    if (!fields || next < names.length) fail("Deviation needs Change, Why, Gain, Cost and Size");
    result.push(fields as DeviationInput);
  }
  for (const { name, raw } of entries) {
    if (name === "Change") {
      if (fields) finish();
      fields = {};
      next = 0;
    }
    if (!fields) fail("Deviation must start with Change");
    if (name === "Literal") {
      if (next !== names.length || fields.literal !== undefined) fail("Literal must follow Size once");
      fields.literal = substantive(raw, "Literal");
      continue;
    }
    if (name !== names[next]) fail("Deviation fields must be complete and in order");
    const value = substantive(raw, name);
    if (name === "Size") {
      // "small.", "**big**", "small. It changes an intent assumption": the first word is what counts;
      // a re-ask for punctuation or a trailing reason costs a whole call.
      const size = /^[*_`]*(small|big)\b/i.exec(value)?.[1]?.toLowerCase();
      if (size !== "small" && size !== "big") fail("Deviation size must be small or big");
      fields.size = size;
    } else {
      fields[name.toLowerCase() as "change" | "why" | "gain" | "cost"] = value;
    }
    next++;
  }
  finish();
  return result;
}

function approach(text: string): Approach {
  const fields = layout(sections(text), APPROACH_HEADINGS);
  for (const name of ["Summary", "Approach", "Parts", "Build order", "Build effort", "Risks and unknowns"]) {
    substantive(fields[name], name);
  }
  // "6 hours", "6-8 h", "**400 person-hours**", "1,200 engineer hours" all name a total in hours.
  if (!/\b\d[\d,]*(?:\.\d+)?(?:\s*[-–]\s*\d[\d,]*(?:\.\d+)?)?\**\s*(?:(?:person|engineer|developer|dev|working|work)[- ])?(?:hours?|hrs?|h)\b/i.test(fields["Build effort"]!)) {
    fail("Build effort needs a rough total in hours");
  }
  const parts = items(fields.Parts!).map((line) => line.replace(/^[-*]\s+/, ""));
  const steps = items(fields["Build order"]!).map((line) => {
    const match = /^\d+[.)]\s+(.+)$/.exec(line);
    if (!match) fail("Build order requires numbered steps, one per line");
    return substantive(match[1], "Build step");
  });
  for (const part of parts) substantive(part, "Part");
  return { text, deviations: deviations(fields.Deviations!), parts, steps };
}

function judgedChanges(value: unknown, labels: string[]): JudgedChange[] {
  if (value === undefined) return [];
  return array(value, "changes").map((item) => {
    const change = record(item, ["approach", "change", "size"], ["change", "size"], "change");
    const text = substantive(change.change, "Change");
    if (change.size !== "small" && change.size !== "big") fail("Change size must be small or big");
    if (change.approach !== undefined && (typeof change.approach !== "string" || !labels.includes(change.approach))) {
      fail("Change approach must be a provided label");
    }
    return { change: text, size: change.size, ...(change.approach === undefined ? {} : { approach: change.approach as string }) };
  });
}

function finalSpec(text: string, context: ValidationContext, dropped: boolean): { spec: string; fields: Record<string, string> } {
  const found = sections(text);
  const hasYourCall = found[0]?.name === "Your call";
  if (context.yourCall !== undefined && context.yourCall !== hasYourCall) fail("Your call does not match pending decisions");
  const expected = [...(hasYourCall ? ["Your call"] : []), ...SPEC_HEADINGS, ...(dropped ? ["Dropped notes"] : [])];
  const fields = layout(found, expected);
  for (const name of expected) {
    if (!["Dropped notes", "Risks and open questions", "Approaches we rejected", "Out of scope"].includes(name)) {
      substantive(fields[name], name);
    }
  }
  const spec = dropped ? text.slice(0, found[found.length - 1]!.start).trimEnd() : text;
  return { spec, fields };
}

function parse(kind: ResponseKind, text: string, context: ValidationContext): ResponseMap[ResponseKind] {
  switch (kind) {
    case "context-scan": {
      const fields = layout(sections(text), ["Summary", "Files"]);
      const summary = substantive(fields.Summary, "Summary");
      const data = jsonLine(fields.Files!, ["files"], ["files"]);
      const files = array(data.files, "files").map((entry) => {
        const item = record(entry, ["path", "reason"], ["path", "reason"], "context file");
        return {
          path: substantive(item.path, "Context file path"),
          reason: substantive(item.reason, "Context file reason"),
        };
      });
      return { summary, files };
    }
    case "un-mutate": {
      const fields = layout(sections(text), ["Done"]);
      return { summary: substantive(fields.Done, "Done") };
    }
    case "intent": {
      const fields = layout(sections(text), ["What you asked for", "What I think you are really after", "Must keep", "Assumptions", "Done means", "Questions"]);
      for (const name of ["What you asked for", "What I think you are really after", "Must keep", "Done means"]) substantive(fields[name], name);
      return { text, questions: questionList(fields.Questions!) };
    }
    case "brainstorm": {
      const fields = layout(sections(text), ["Playback", "Calls I made", "Approaches", "Questions"]);
      substantive(fields.Playback, "Playback");
      return { text, questions: questionList(fields.Questions!) };
    }
    case "seed":
    case "merge":
      return approach(text);
    case "ranking": {
      const fields = layout(sections(text), ["Reasons", "Parts worth keeping", "Verdict"]);
      substantive(fields.Reasons, "Reasons");
      const verdict = jsonLine(fields.Verdict!, ["ranking", "changes"], ["ranking"]);
      const ranking = array(verdict.ranking, "ranking").map((label) => {
        if (typeof label !== "string" || !/^[A-Z]+$/.test(label)) fail("Invalid approach label");
        return label;
      });
      if (ranking.length < 2) fail("Ranking needs at least two approaches");
      exactUnique(ranking, context.labels, "ranking labels");
      const keep = isNone(fields["Parts worth keeping"]!) ? [] : items(fields["Parts worth keeping"]!).map((line) => {
        const match = /^(?:[-*+]\s+)?(?:\*\*(?:Approach\s+)?([A-Z]+)(?::\*\*|\*\*:)|(?:Approach\s+)?([A-Z]+):)\s*(.+)$/.exec(line);
        const label = match?.[1] ?? match?.[2];
        if (!match || !label || !ranking.includes(label)) fail("Kept part must name a provided source approach label");
        if (label === ranking[0]) fail("Parts worth keeping must come from lower-ranked approaches");
        return { approach: label, text: substantive(match[3], "Kept part") };
      });
      return { ranking, reasons: fields.Reasons!, keep, changes: judgedChanges(verdict.changes, ranking) };
    }
    case "loopback": {
      const fields = layout(sections(text), ["Potential issues", "Contrarian approach"]);
      return {
        issues: substantive(fields["Potential issues"], "Potential issues"),
        approach: approach(fields["Contrarian approach"]!.replace(/^### /gm, "## ")),
      };
    }
    case "web-research": {
      const fields = layout(sections(text), ["Questions investigated", "Findings", "Sources"]);
      const questions = items(fields["Questions investigated"]!).map((line) => substantive(line.replace(/^(?:[-*+]|\d+[.)])\s+/, ""), "Question"));
      if (!questions.length) fail("Questions investigated must list at least one question");
      const findings = substantive(fields.Findings, "Findings");
      const sources = items(fields.Sources!).map((line) => substantive(line.replace(/^(?:[-*+]|\d+[.)])\s+/, ""), "Source"));
      if (!sources.length) fail("Sources must list at least one source");
      return { questions, findings, sources, text };
    }
    case "research-seed": {
      const fields = layout(sections(text), ["Angle", "Questions", "Hypotheses", "Where to look"]);
      substantive(fields.Angle, "Angle");
      const questions = items(fields.Questions!).map((line) => substantive(line.replace(/^(?:[-*+]|\d+[.)])\s+/, ""), "Question"));
      if (questions.length < 3) fail("Questions must list at least three questions");
      return { questions, text };
    }
    case "research-judge": {
      const fields = layout(sections(text), ["Well supported", "Contested or weak", "Gaps", "What matters most"]);
      for (const name of ["Well supported", "Contested or weak", "Gaps"]) if (!fields[name]!.trim()) fail(`${name} must say None when it has nothing`);
      return { supported: fields["Well supported"]!.trim(), weak: fields["Contested or weak"]!.trim(), gaps: fields.Gaps!.trim(), priorities: substantive(fields["What matters most"], "What matters most"), text };
    }
    case "research-report": {
      const fields = layout(sections(text), ["Question", "Short answer", "Findings", "Contested or uncertain", "Gaps", "What this means for a spec", "Sources"]);
      for (const name of ["Question", "Short answer", "Findings", "What this means for a spec", "Sources"]) substantive(fields[name], name);
      for (const name of ["Contested or uncertain", "Gaps"]) if (!fields[name]!.trim()) fail(`${name} must say None when it has nothing`);
      return { report: `${text.trim()}\n` };
    }
    case "critic": {
      const found = sections(text);
      const verdictSection = found.find((section) => section.name === "Verdict");
      if (!verdictSection) fail("Missing Verdict");
      const verdict = jsonLine(verdictSection.body, ["angle"], ["angle"]);
      if (verdict.angle !== "holds" && verdict.angle !== "challenger") fail("Angle must be holds or challenger");
      const fields = layout(found, ["The problem, restated", "Core choices of the champion", "Strongest other angle", "Verdict", ...(verdict.angle === "challenger" ? ["Challenger"] : [])]);
      for (const name of ["The problem, restated", "Core choices of the champion", "Strongest other angle"]) substantive(fields[name], name);
      return {
        angle: verdict.angle,
        other: fields["Strongest other angle"]!,
        reasoning: found.filter((section) => !["Verdict", "Challenger"].includes(section.name)).map((section) => `## ${section.name}\n${section.body}`).join("\n\n"),
        ...(verdict.angle === "challenger" ? { challenger: approach(fields.Challenger!.replace(/^### /gm, "## ")) } : {}),
      };
    }
    case "round": {
      const found = sections(text);
      const challenger = found.find((section) => section.name === "Challenger");
      if (!challenger) fail("Missing Challenger");
      // A full challenger always opens with its "### Summary" heading. Anything else that opens with
      // "None" means no challenger, whether the reason follows on the same line ("None. …", "None — …")
      // or the next. Models sometimes still add the two claim headings; with no challenger they are ignored.
      const full = /^###\s/.test(challenger.body);
      const noChallenger = !full && /^none\b/i.test(challenger.body);
      if (!full && !noChallenger) fail('Challenger must be "None" followed by why the champion holds, or a complete approach starting with "### Summary"');
      const claims = ["Why the challenger is better", "What the challenger costs"];
      const names = found.map((section) => section.name);
      const fields = layout(found, ["Additions", "Disputes", "Challenger", ...claims.filter((name) => !noChallenger || names.includes(name))]);
      const additions = isNone(fields.Additions!) ? [] : items(fields.Additions!).map((line) => {
        const match = /^[-*+]\s+[*_`]*\[(must|should|nice)\][*_`]*:?\s+(.+)$/i.exec(line);
        if (!match) fail("Addition requires must, should or nice bullet");
        return { priority: match[1]!.toLowerCase() as Priority, text: substantive(match[2], "Addition") };
      });
      // Only notes can be disputed. A line that argues with a deviation or rejection (V-, X-, D-, J- ids) has no
      // note to attach to, so it is left out instead of failing the whole answer.
      const disputeLines = isNone(fields.Disputes!) ? [] : items(fields.Disputes!).filter((line) => !/^[-*+]\s+[*_`]*\[?[A-MO-Z]-\d{3,}\b/.test(line));
      const disputes = disputeLines.map((line) => {
        const match = /^[-*+]\s+[*_`]*\[?(N-\d{3,})\]?[*_`]*\s*[:—–-]\s*(.+)$/.exec(line);
        if (!match) fail("Dispute requires note id and reason");
        return { id: noteId(match[1], context.noteIds), reason: substantive(match[2], "Dispute reason") };
      });
      exactUnique(disputes.map((item) => item.id), undefined, "dispute ids");
      if (noChallenger) {
        substantive(fields.Challenger!.replace(/^none\b[\s.:;,—–-]*/i, ""), "Why the champion holds");
        return { additions, disputes };
      }
      return {
        additions, disputes, challenger: approach(fields.Challenger!.replace(/^### /gm, "## ")),
        claim: substantive(fields["Why the challenger is better"], "Challenger claim"),
        cost: substantive(fields["What the challenger costs"], "Challenger cost"),
      };
    }
    case "vote": {
      const fields = layout(sections(text), ["Differences", "Verdict"]);
      const differences = items(fields.Differences!);
      if (differences.length < 2) fail("Vote needs at least two concrete difference bullets");
      const descriptions: string[] = [];
      let favouredCount = 0;
      for (const line of differences) {
        const bullet = /^[-*+]\s+(.+)$/.exec(line);
        if (!bullet) fail(`Every difference must be a bullet with a favoured A or B and a reason (bad line: "${line.slice(0, 80)}")`);
        const body = bullet[1]!;
        const match = /^(.+?)\bfavou?rs?\s+[*_`"]*(?:approach\s+)?(A|B)\b(?!-)[*_`"]*(.*)$/i.exec(body);
        if (match) {
          const difference = substantive(match[1]!.replace(/[*_`.,;:\-–—\s]+$/g, "").replace(/^[*_`]+/g, "").trim(), "Difference");
          const rawReason = match[3]!.replace(/^[*_`.,;:\-–—\s]+/g, "").replace(/[*_`]+$/g, "").trim();
          const reason = rawReason ? substantive(rawReason, "Difference reason") : undefined;
          const diffWords = difference.split(/\s+/).length;
          const reasonWords = reason ? reason.split(/\s+/).length : 0;
          if (!reason && diffWords < 8) {
            fail(`Difference reason must contain substantive text (line: "${line.slice(0, 80)}")`);
          }
          const combined = reason ? `${difference} ${reason}` : difference;
          if ((reason ? (reasonWords < 3 || diffWords + reasonWords < 5) : diffWords < 8)
            || /\b(?:no (?:concrete |meaningful |material |real |clear )?differences?|it depends|(?:both|they) (?:are )?(?:the same|identical|equivalent))\b/i.test(combined)) {
            fail(`Vote must name concrete differences, not generic or absent reasons (line: "${line.slice(0, 80)}")`);
          }
          if (/^(?:approach )?[AB] (?:is|seems|looks) (?:better|faster|simpler|clearer|safer|more detailed|more robust)(?: overall)?$/i.test(difference)
            || (reason && /^(?:because )?(?:it|this|that|[AB]) (?:is|seems|looks) (?:better|faster|simpler|clearer|safer|good)(?: overall)?[.!]?$/i.test(reason))) {
            fail(`Generic praise is not a concrete difference or reason (line: "${line.slice(0, 80)}")`);
          }
          const key = difference.toLowerCase().replace(/\W/g, "");
          descriptions.push(key === "concretedifference" && reason ? `${key}:${reason.toLowerCase().replace(/\W/g, "")}` : key);
          favouredCount++;
        } else {
          // Judges often add a concrete neutral or effort-tiebreaker bullet alongside their
          // favoured bullets. Accept it when it is concrete and at least two bullets still favour A or B.
          const clean = substantive(body.replace(/^[*_`]+|[*_`]+$/g, "").trim(), "Difference");
          if (clean.split(/\s+/).length < 8
            || /\b(?:no (?:concrete |meaningful |material |real |clear )?differences?|it depends|(?:both|they) (?:are )?(?:the same|identical|equivalent))\b/i.test(clean)
            || /^(?:approach )?[AB] (?:is|seems|looks) (?:better|faster|simpler|clearer|safer|more detailed|more robust)(?: overall)?[.!]?$/i.test(clean)) {
            fail(`Every difference must be a bullet with a favoured A or B and a reason (line: "${line.slice(0, 80)}")`);
          }
          descriptions.push(clean.toLowerCase().replace(/\W/g, ""));
        }
      }
      if (favouredCount < 2) {
        fail("Every difference must be a bullet with a favoured A or B and a reason (at least two bullets must name a favoured A or B)");
      }
      exactUnique(descriptions, undefined, "vote differences");
      const verdict = jsonLine(fields.Verdict!, ["winner", "changes"], ["winner"]);
      if (verdict.winner !== "A" && verdict.winner !== "B" && verdict.winner !== "none") fail("Winner must be A, B or none");
      return { winner: verdict.winner, differences: fields.Differences!, changes: judgedChanges(verdict.changes, ["A", "B"]) };
    }
    case "sort": {
      const fields = layout(sections(text), ["Verdict"]);
      const verdict = jsonLine(fields.Verdict!, ["notes"], ["notes"]);
      const notes: NoteDecision[] = array(verdict.notes, "notes").map((item) => {
        const note = record(item, ["id", "status", "reason"], ["id", "status"], "note decision");
        const id = noteId(note.id, context.noteIds);
        if (note.status !== "keep" && note.status !== "old") fail("Note status must be keep or old");
        const reason = note.reason === undefined && note.status === "keep" ? undefined : substantive(note.reason, "Note reason");
        return { id, status: note.status, ...(reason === undefined ? {} : { reason }) };
      });
      exactUnique(notes.map((note) => note.id), context.noteIds, "note ids");
      return { notes };
    }
    case "compress": {
      const { spec, fields } = finalSpec(text, context, true);
      const verdict = jsonLine(fields["Dropped notes"]!, ["dropped"], ["dropped"]);
      const inactive = new Set(context.inactiveNoteIds ?? []);
      const dropped: DroppedNote[] = [];
      const seenDropped: string[] = [];
      for (const item of array(verdict.dropped, "dropped")) {
        const note = record(item, ["id", "reason"], ["id", "reason"], "dropped note");
        const reason = substantive(note.reason, "Dropped note reason");
        // Decisions mention notes already moved to rejected.md at sort; if the model
        // re-lists one in Dropped notes to account for the gap, ignore it instead of retrying.
        if (typeof note.id === "string" && inactive.has(note.id)) {
          seenDropped.push(note.id);
          continue;
        }
        const id = noteId(note.id, context.noteIds);
        seenDropped.push(id);
        dropped.push({ id, reason });
      }
      exactUnique(seenDropped, undefined, "dropped note ids");
      const cited = new Set(spec.match(/\bN-\d{3,}\b/g) ?? []);
      if (context.noteIds) {
        for (const id of cited) noteId(id, context.noteIds);
        for (const id of context.noteIds) {
          if (!cited.has(id) && !dropped.some((note) => note.id === id)) fail(`Note ${id} is neither cited in the spec nor explicitly dropped`);
        }
      }
      return { spec, dropped };
    }
    case "coverage": {
      const fields = layout(sections(text), ["Verdict"]);
      const verdict = jsonLine(fields.Verdict!, ["items"], ["items"]);
      const items: CoverageItem[] = array(verdict.items, "items").map((item) => {
        const entry = record(item, ["ref", "status", "what", "reason"], ["ref", "status"], "coverage item");
        const ref = substantive(entry.ref, "Coverage ref");
        if (entry.status !== "in" && entry.status !== "dropped" && entry.status !== "lost") fail("Coverage status must be in, dropped or lost");
        const what = entry.what === undefined && entry.status !== "lost" ? undefined : substantive(entry.what, "Lost item description");
        const reason = entry.reason === undefined && entry.status !== "dropped" ? undefined : substantive(entry.reason, "Dropped item reason");
        return { ref, status: entry.status, ...(what === undefined ? {} : { what }), ...(reason === undefined ? {} : { reason }) };
      });
      exactUnique(items.map((item) => item.ref), context.coverageRefs, "coverage refs");
      return { items };
    }
    case "patch": {
      const { spec } = finalSpec(text, context, false);
      if (context.noteIds) {
        const cited = new Set(spec.match(/\bN-\d{3,}\b/g) ?? []);
        for (const id of context.noteIds) if (!cited.has(id)) fail(`Patched spec is missing note ${id}`);
      }
      return { spec };
    }
    case "quick-spec": {
      const { spec } = finalSpec(text, context, false);
      return { spec };
    }
    case "review": {
      const fields = layout(sections(text), ["Findings"]);
      const findings: Finding[] = isNone(fields.Findings!) ? [] : items(fields.Findings!).map((line) => {
        const match = /^[-*+]\s+[*_`]*\[(blocker|minor)\][*_`]*:?\s+(.+)$/i.exec(line);
        if (!match) fail("Finding requires blocker or minor bullet");
        return { severity: match[1]!.toLowerCase() as Finding["severity"], text: substantive(match[2], "Finding") };
      });
      return { findings, text };
    }
    case "scout": {
      const fields = layout(sections(text), ["Summary", "Findings"]);
      return {
        summary: substantive(fields.Summary, "Scout summary"),
        findings: substantive(fields.Findings, "Scout findings"),
      };
    }
    case "scout-merge": {
      const fields = layout(sections(text), ["Summary", "Codebase Map"]);
      return {
        summary: substantive(fields.Summary, "Scout merge summary"),
        codebaseMap: substantive(fields["Codebase Map"], "Codebase Map"),
      };
    }
    case "propose-seed": {
      const fields = layout(sections(text), ["Summary", "Proposals"]);
      const summary = substantive(fields.Summary, "Proposal seed summary");
      const payload = jsonLine(fields.Proposals!, ["proposals"], ["proposals"]);
      const rawList = array(payload.proposals, "proposals");
      if (!rawList.length) fail("proposals must include at least one candidate");
      const proposals: Omit<ProposalItem, "id">[] = rawList.map(item => {
        const entry = record(item, ["title", "size", "kind", "summary", "specExcerpt", "files", "impact", "effort", "risk"], ["title", "size", "kind", "summary", "files", "impact", "effort", "risk"], "proposal candidate");
        if (!isProposalSize(entry.size)) fail("Proposal size must be small, medium or large");
        if (!isProposalKind(entry.kind)) fail("Proposal kind must be addition or simplification");
        const files = array(entry.files, "proposal files").map(file => substantive(file, "Proposal file path"));
        const summaryText = substantive(entry.summary, "Proposal summary");
        const excerptText = typeof entry.specExcerpt === "string" && entry.specExcerpt.trim() ? entry.specExcerpt.trim() : summaryText;
        return {
          title: substantive(entry.title, "Proposal title"),
          size: entry.size,
          kind: entry.kind,
          summary: summaryText,
          specExcerpt: excerptText,
          files,
          impact: substantive(entry.impact, "Proposal impact"),
          effort: substantive(entry.effort, "Proposal effort"),
          risk: typeof entry.risk === "string" && entry.risk.trim() ? entry.risk.trim() : fail("Proposal risk must be non-empty"),
        };
      });
      return { summary, proposals };
    }
    case "propose-merge": {
      const fields = layout(sections(text), ["Summary", "Proposals"]);
      const summary = substantive(fields.Summary, "Proposals merge summary");
      const payload = jsonLine(fields.Proposals!, ["proposals"], ["proposals"]);
      const rawList = array(payload.proposals, "proposals");
      if (rawList.length < 3) fail("Merged proposals must contain at least 3 items");
      const parsed = rawList.map(item => {
        const entry = record(item, ["id", "title", "size", "kind", "summary", "specExcerpt", "files", "impact", "effort", "risk"], ["title", "size", "kind", "summary", "files", "impact", "effort", "risk"], "proposal");
        if (!isProposalSize(entry.size)) fail("Proposal size must be small, medium or large");
        if (!isProposalKind(entry.kind)) fail("Proposal kind must be addition or simplification");
        const files = array(entry.files, "proposal files").map(file => substantive(file, "Proposal file path"));
        const summaryText = substantive(entry.summary, "Proposal summary");
        const excerptText = typeof entry.specExcerpt === "string" && entry.specExcerpt.trim() ? entry.specExcerpt.trim() : summaryText;
        return {
          title: substantive(entry.title, "Proposal title"),
          size: entry.size,
          kind: entry.kind,
          summary: summaryText,
          specExcerpt: excerptText,
          files,
          impact: substantive(entry.impact, "Proposal impact"),
          effort: substantive(entry.effort, "Proposal effort"),
          risk: typeof entry.risk === "string" && entry.risk.trim() ? entry.risk.trim() : fail("Proposal risk must be non-empty"),
        };
      });
      const ordered = PROPOSAL_SIZES.flatMap(size => parsed.filter(item => item.size === size));
      const proposals: ProposalItem[] = ordered.map((item, idx) => ({
        id: `P-${String(idx + 1).padStart(2, "0")}`,
        ...item,
      }));
      return { summary, proposals };
    }
    case "spec-items": {
      const fields = layout(sections(text), ["Summary", "Proposals"]);
      const summary = substantive(fields.Summary, "Spec items summary");
      const payload = jsonLine(fields.Proposals!, ["proposals"], ["proposals"]);
      const rawList = array(payload.proposals, "proposals");
      if (!rawList.length) fail("Spec items must contain at least 1 item");
      const parsed = rawList.map(item => {
        const entry = record(item, ["id", "title", "size", "kind", "summary", "specExcerpt", "files", "impact", "effort", "risk"], ["title", "size", "kind", "summary", "specExcerpt", "files", "impact", "effort", "risk"], "spec item");
        if (!isProposalSize(entry.size)) fail("Spec item size must be small, medium or large");
        if (!isProposalKind(entry.kind)) fail("Spec item kind must be addition or simplification");
        const files = array(entry.files, "spec item files").map(file => substantive(file, "Spec item file path"));
        return {
          title: substantive(entry.title, "Spec item title"),
          size: entry.size,
          kind: entry.kind,
          summary: substantive(entry.summary, "Spec item summary"),
          specExcerpt: substantive(entry.specExcerpt, "Spec item excerpt"),
          files,
          impact: substantive(entry.impact, "Spec item impact"),
          effort: substantive(entry.effort, "Spec item effort"),
          risk: typeof entry.risk === "string" && entry.risk.trim() ? entry.risk.trim() : fail("Spec item risk must be non-empty"),
        };
      });
      const ordered = PROPOSAL_SIZES.flatMap(size => parsed.filter(item => item.size === size));
      const proposals: ProposalItem[] = ordered.map((item, idx) => ({
        id: `P-${String(idx + 1).padStart(2, "0")}`,
        ...item,
      }));
      return { summary, proposals };
    }
    case "taste-judge": {
      const fields = layout(sections(text), ["Reasoning", "Verdict"]);
      const reasoning = substantive(fields.Reasoning, "Taste judge reasoning");
      const payload = jsonLine(fields.Verdict!, ["decisions"], ["decisions"]);
      const decisions: ShadowPrediction[] = array(payload.decisions, "decisions").map(item => {
        const entry = record(item, ["id", "verdict", "reason"], ["id", "verdict", "reason"], "taste decision");
        const id = substantive(entry.id, "Proposal id");
        if (!isProposalVerdict(entry.verdict)) fail("Proposal verdict must be approve, reject or defer");
        return {
          id,
          verdict: entry.verdict,
          reason: substantive(entry.reason, "Taste reason"),
        };
      });
      exactUnique(decisions.map(item => item.id), context.proposalIds, "proposal ids");
      return { reasoning, decisions };
    }
    case "build-plan": {
      const fields = layout(sections(text), ["Summary", "Slices"]);
      const summary = substantive(fields.Summary, "Build plan summary");
      const payload = jsonLine(fields.Slices!, ["slices"], ["slices"]);
      const rawList = array(payload.slices, "slices");
      if (!rawList.length) fail("Build plan must define at least one slice");
      const slices: BuildSlice[] = rawList.map((item, idx) => {
        const entry = record(item, ["id", "title", "files", "dependsOn", "instructions"], ["title", "files", "dependsOn", "instructions"], "build slice");
        const rawId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `slice-${idx + 1}`;
        if (!/^[A-Za-z0-9_-]+$/.test(rawId)) fail(`Invalid slice id: ${rawId}`);
        const files = array(entry.files, "slice files").map(file => substantive(file, "Slice file path"));
        const dependsOn = array(entry.dependsOn, "slice dependsOn").map(dep => substantive(dep, "Slice dependency id"));
        return {
          id: rawId,
          title: substantive(entry.title, "Slice title"),
          files,
          dependsOn,
          instructions: substantive(entry.instructions, "Slice instructions"),
        };
      });
      const ids = slices.map(item => item.id);
      exactUnique(ids, undefined, "slice ids");
      const idSet = new Set(ids);
      for (const slice of slices) {
        for (const dep of slice.dependsOn) {
          if (dep === slice.id || !idSet.has(dep)) fail(`Slice ${slice.id} has invalid dependsOn reference: ${dep}`);
        }
      }
      const depsById = new Map(slices.map(slice => [slice.id, slice.dependsOn]));
      const visitState = new Map<string, "visiting" | "visited">();
      const stack: string[] = [];
      const visit = (id: string): void => {
        visitState.set(id, "visiting");
        stack.push(id);
        for (const dep of depsById.get(id) ?? []) {
          const state = visitState.get(dep);
          if (state === "visiting") {
            const cycle = [...stack.slice(stack.indexOf(dep)), dep];
            fail(`Build plan contains a dependency cycle: ${cycle.join(" -> ")}`);
          }
          if (!state) visit(dep);
        }
        stack.pop();
        visitState.set(id, "visited");
      };
      for (const slice of slices) {
        if (!visitState.has(slice.id)) visit(slice.id);
      }
      return { summary, slices };
    }
    case "build-slice": {
      const fields = layout(sections(text), ["Summary", "Verification"]);
      return {
        summary: substantive(fields.Summary, "Build slice summary"),
        verification: substantive(fields.Verification, "Build slice verification"),
      };
    }
    case "build-fix": {
      const fields = layout(sections(text), ["Summary", "Resolution"]);
      return {
        summary: substantive(fields.Summary, "Build fix summary"),
        resolution: substantive(fields.Resolution, "Build fix resolution"),
      };
    }
    case "memory-search": {
      const fields = layout(sections(text), ["Summary", "Selected"]);
      const summary = substantive(fields.Summary, "Memory search summary");
      const payload = jsonLine(fields.Selected!, ["entryIds"], ["entryIds"]);
      const allowed = context.memoryIds ? new Set(context.memoryIds) : undefined;
      const entryIds = array(payload.entryIds, "entryIds")
        .map(id => substantive(id, "Memory entry id"))
        .filter(id => !allowed || allowed.has(id));
      return { summary, entryIds: [...new Set(entryIds)] };
    }
    case "memory-check": {
      const fields = layout(sections(text), ["Summary", "Contradictions"]);
      const summary = substantive(fields.Summary, "Memory check summary");
      const payload = jsonLine(fields.Contradictions!, ["contradictions"], ["contradictions"]);
      const allowed = context.memoryIds ? new Set(context.memoryIds) : undefined;
      const contradictions = array(payload.contradictions, "contradictions").flatMap(raw => {
        const item = record(raw, ["entryId", "promptConflict", "reason"], ["entryId", "promptConflict", "reason"], "memory contradiction");
        const entryId = substantive(item.entryId, "Contradiction entryId");
        if (allowed && !allowed.has(entryId)) return [];
        return [{
          entryId,
          promptConflict: substantive(item.promptConflict, "Prompt conflict"),
          reason: substantive(item.reason, "Contradiction reason"),
        }];
      });
      return { summary, contradictions };
    }
    case "memory-scan": {
      const fields = layout(sections(text), ["Summary", "Candidates"]);
      const summary = substantive(fields.Summary, "Memory scan summary");
      const payload = jsonLine(fields.Candidates!, ["candidates"], ["candidates"]);
      const candidates: CandidateLesson[] = array(payload.candidates, "candidates").map(raw => {
        const item = record(
          raw,
          ["category", "scope", "rule", "evidence", "supersededAttempt"],
          ["category", "scope", "rule", "evidence"],
          "memory candidate",
        );
        const scope = item.scope === "project" ? "project" : "global";
        return {
          category: substantive(item.category, "Candidate category"),
          scope,
          rule: substantive(item.rule, "Candidate rule"),
          evidence: substantive(item.evidence, "Candidate evidence"),
          ...(typeof item.supersededAttempt === "string" && item.supersededAttempt.trim()
            ? { supersededAttempt: item.supersededAttempt.trim() }
            : {}),
        };
      });
      return { summary, candidates };
    }
    case "memory-curate": {
      const fields = layout(sections(text), ["Summary", "Operations"]);
      const summary = substantive(fields.Summary, "Memory curate summary");
      const payload = jsonLine(fields.Operations!, ["operations"], ["operations"]);
      const operations: MemoryDiffOp[] = array(payload.operations, "operations").map(raw => {
        const item = record(
          raw,
          ["op", "entryId", "category", "categoryLabel", "beforeText", "afterText", "reason"],
          ["op", "reason"],
          "memory diff op",
        );
        const reason = substantive(item.reason, "Memory op reason");
        if (item.op === "add") {
          return {
            op: "add",
            category: typeof item.category === "string" && item.category.trim() ? item.category.trim() : "general",
            ...(typeof item.categoryLabel === "string" && item.categoryLabel.trim() ? { categoryLabel: item.categoryLabel.trim() } : {}),
            afterText: substantive(item.afterText, "Memory add afterText"),
            reason,
          };
        }
        if (item.op === "update") {
          return {
            op: "update",
            entryId: substantive(item.entryId, "Memory update entryId"),
            category: typeof item.category === "string" && item.category.trim() ? item.category.trim() : "general",
            beforeText: typeof item.beforeText === "string" ? item.beforeText : "",
            afterText: substantive(item.afterText, "Memory update afterText"),
            reason,
          };
        }
        if (item.op === "remove") {
          return {
            op: "remove",
            entryId: substantive(item.entryId, "Memory remove entryId"),
            category: typeof item.category === "string" && item.category.trim() ? item.category.trim() : "general",
            beforeText: typeof item.beforeText === "string" ? item.beforeText : "",
            reason,
          };
        }
        fail(`Invalid memory diff op: ${String(item.op)}`);
      });
      return { summary, operations };
    }
  }
}

export function parseResponse<K extends ResponseKind>(kind: K, text: string, context: ValidationContext = {}): ResponseMap[K] {
  return parse(kind, text, context) as ResponseMap[K];
}
