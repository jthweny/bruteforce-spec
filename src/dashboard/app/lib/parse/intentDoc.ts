/**
 * intent.md as the AnswerCard and the Intent block read it: its sections, the Questions items (numbered or bulleted,
 * indented sub-bullets joined to the question above as its explanation, as the CLI's list rule joins them), the
 * "From the user" answers and the follow-ups.
 */
import { isNone, listItems } from "./sections.ts";

export type IntentSection = { heading: string; level: number; body: string };
export type IntentQuestion = { text: string; explanation: string };
export type IntentDoc = {
  sections: IntentSection[];
  questions: IntentQuestion[];
  /** The Questions section says "None". */
  questionsNone: boolean;
  /** At least one question to answer. */
  hasQuestions: boolean;
  /** The body of "From the user", when the answers were recorded ("No answers given." when skipped). */
  answers: string | undefined;
  followUps: { n: number; text: string }[];
};

const HEADING = /^(#{1,2}) (.+?)\s*$/;
const FOLLOW_UP = /^From the user, follow-up (\d+)$/;
const QUESTION_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

export const NO_ANSWERS = "No answers given.";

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

const questionsOf = (body: string): IntentQuestion[] => {
  return listItems(body).map(item => ({
    text: item.head.replace(QUESTION_MARKER, ""),
    explanation: item.rest.join("\n"),
  }));
};

export const parseIntent = (text: string): IntentDoc => {
  const sections = splitIntent(text);
  const questionsSection = sections.find(section => section.heading.toLowerCase() === "questions");
  const questionsNone = questionsSection !== undefined && isNone(questionsSection.body);
  const questions = questionsSection && !questionsNone ? questionsOf(questionsSection.body) : [];
  const answers = sections.find(section => section.heading === "From the user")?.body;
  const followUps = sections.flatMap(section => {
    const match = FOLLOW_UP.exec(section.heading);
    return match ? [{ n: Number(match[1]), text: section.body }] : [];
  });
  return { sections, questions, questionsNone, hasQuestions: questions.length > 0, answers, followUps };
};
