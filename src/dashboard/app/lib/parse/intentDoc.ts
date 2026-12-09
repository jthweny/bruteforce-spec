/**
 * intent.md as the AnswerCard and the Intent block read it: its sections, the questions (numbered or bulleted,
 * indented sub-bullets and "Why I'm asking:" / "Options:" / "My pick:" lines joined to the question above, as the
 * CLI's question rule joins them), the brainstorm rounds, the "From the user" answers and the follow-ups.
 */
import { BRAINSTORM_REPLY_HEADING, BRAINSTORM_ROUND_HEADING, QUESTION_DETAIL } from "../../../../contracts.ts";
import { isNone } from "./sections.ts";

export type IntentSection = { heading: string; level: number; body: string };
export type IntentQuestion = {
  text: string;
  /** "Why I'm asking" and any other lines under the question. */
  explanation: string;
  /** Concrete choices from an "Options:" line, when the model could name them. */
  options: readonly string[];
  /** The model's recommendation and reason, from a "My pick:" line. */
  pick: string | undefined;
};
/** One batch: round 1 is the intent step's own Questions, round 2 and up follow each "Chat more" reply. */
export type BrainstormRound = {
  n: number;
  /** The round's Playback, Calls I made and Approaches as markdown; empty for round 1. */
  discussion: string;
  questions: IntentQuestion[];
  questionsNone: boolean;
  /** The user's reply: "From the user, brainstorm n", or the final "From the user" for the latest round. */
  reply: string | undefined;
};
export type IntentDoc = {
  sections: IntentSection[];
  /** The latest round's questions: the ones waiting for an answer. */
  questions: IntentQuestion[];
  /** The latest round's Questions say "None". */
  questionsNone: boolean;
  /** At least one question to answer in the latest round. */
  hasQuestions: boolean;
  rounds: BrainstormRound[];
  /** The body of "From the user", when the answers were recorded ("No answers given." when skipped). */
  answers: string | undefined;
  followUps: { n: number; text: string }[];
};

const HEADING = /^(#{1,2}) (.+?)\s*$/;
const SUBHEADING = /^### (.+?)\s*$/;
const FOLLOW_UP = /^From the user, follow-up (\d+)$/;
const QUESTION_MARKER = /^(?:[-*+]|\d+[.)])\s+/;
const DETAIL = /^(?:[-*+]\s+)?(Why I'm asking|Options|My pick):\s*(.*)$/i;
const ROUND = new RegExp(`^${BRAINSTORM_ROUND_HEADING} (\\d+)$`);
const REPLY = new RegExp(`^${BRAINSTORM_REPLY_HEADING} (\\d+)$`);

export const NO_ANSWERS = "No answers given.";

/** A reply that answered nothing: "No answers given." at the end, or "No answers given; keep going." in a brainstorm. */
export const isNoAnswer = (reply: string): boolean => {
  return reply.trim().startsWith("No answers given");
};

export const splitIntent = (text: string): IntentSection[] => {
  const sections: { heading: string; level: number; lines: string[] }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const heading = HEADING.exec(line);
    if (heading?.[1] && heading[2]) {
      sections.push({ heading: heading[2], level: heading[1].length, lines: [] });
    } else if (sections.length) {
      sections.at(-1)?.lines.push(line);
    } else if (line.trim()) {
      sections.push({ heading: "", level: 0, lines: [line] });
    }
  }
  return sections.map(section => ({ heading: section.heading, level: section.level, body: section.lines.join("\n").trim() }));
};

const questionOf = (head: string, rest: readonly string[]): IntentQuestion => {
  const explanation: string[] = [];
  let options: string[] = [];
  let pick: string | undefined;
  for (const line of rest) {
    const detail = DETAIL.exec(line);
    const name = detail?.[1];
    const label = name?.toLowerCase();
    const value = detail?.[2]?.trim() ?? "";
    if (label === "options") {
      options = value.split("|").map(option => option.trim()).filter(Boolean);
    } else if (label === "my pick") {
      pick = value || undefined;
    } else if (name !== undefined) {
      explanation.push(`${name}: ${value}`);
    } else {
      explanation.push(line);
    }
  }
  return { text: head.replace(QUESTION_MARKER, ""), explanation: explanation.join("\n"), options, pick };
};

const questionsOf = (body: string): IntentQuestion[] => {
  const items: { head: string; rest: string[] }[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const last = items.at(-1);
    if (last && (/^\s/.test(line) || QUESTION_DETAIL.test(line))) {
      last.rest.push(line.trim());
    } else {
      items.push({ head: line.trim(), rest: [] });
    }
  }
  return items.map(item => questionOf(item.head, item.rest));
};

const roundOf = (n: number, discussion: string, questionsBody: string | undefined): BrainstormRound => {
  const questionsNone = questionsBody !== undefined && isNone(questionsBody);
  return {
    n,
    discussion,
    questions: questionsBody !== undefined && !questionsNone ? questionsOf(questionsBody) : [],
    questionsNone,
    reply: undefined,
  };
};

/** A "Brainstorm round N" body: its ### Questions part, and the rest (Playback, Calls I made, Approaches) as markdown. */
const splitRound = (n: number, body: string): BrainstormRound => {
  const discussion: string[] = [];
  const questions: string[] = [];
  let inQuestions = false;
  for (const line of body.split("\n")) {
    const subheading = SUBHEADING.exec(line);
    if (subheading) {
      inQuestions = subheading[1]?.toLowerCase() === "questions";
      if (inQuestions) {
        continue;
      }
    }
    (inQuestions ? questions : discussion).push(line);
  }
  return roundOf(n, discussion.join("\n").trim(), inQuestions || questions.length ? questions.join("\n").trim() : undefined);
};

export const parseIntent = (text: string): IntentDoc => {
  const sections = splitIntent(text);
  const rounds: BrainstormRound[] = [];
  let answers: string | undefined;
  for (const section of sections) {
    const round = ROUND.exec(section.heading);
    const reply = REPLY.exec(section.heading);
    if (section.heading.toLowerCase() === "questions" && !rounds.length) {
      rounds.push(roundOf(1, "", section.body));
    } else if (round) {
      rounds.push(splitRound(Number(round[1]), section.body));
    } else if (reply) {
      const target = rounds.find(item => item.n === Number(reply[1]));
      if (target) {
        target.reply = section.body;
      }
    } else if (section.heading === "From the user") {
      answers = section.body;
      const latest = rounds.at(-1);
      if (latest) {
        latest.reply = section.body;
      }
    }
  }
  const latest = rounds.at(-1);
  const questions = latest?.questions ?? [];
  const followUps = sections.flatMap(section => {
    const match = FOLLOW_UP.exec(section.heading);
    return match ? [{ n: Number(match[1]), text: section.body }] : [];
  });
  return { sections, questions, questionsNone: latest?.questionsNone ?? false, hasQuestions: questions.length > 0, rounds, answers, followUps };
};
