/**
 * Splits a model answer at its `## ` headings, as the CLI's `sections()` does, but leniently: nothing here throws.
 * Deeper headings (`###` and below) stay in the body of the section they sit in. Text before the first heading is
 * dropped, as no answer format has any.
 */
import { EFFORT_HOURS } from "./patterns.ts";

export type Section = { heading: string; body: string };

const SECTION_HEADING = /^## ([^#\r\n].*?)\s*$/;

export const splitSections = (text: string): Section[] => {
  const result: { heading: string; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const clean = line.replace(/\r$/, "");
    const heading = SECTION_HEADING.exec(clean);
    if (heading) {
      result.push({ heading: heading[1] ?? "", lines: [] });
    } else {
      result.at(-1)?.lines.push(clean);
    }
  }
  return result.map(section => ({ heading: section.heading, body: section.lines.join("\n").trim() }));
};

/** The body of the first section with this heading, compared without case. */
export const sectionBody = (sections: readonly Section[], heading: string): string | undefined => {
  const wanted = heading.toLowerCase();
  return sections.find(section => section.heading.toLowerCase() === wanted)?.body;
};

/** The first "<n> h" figure of a Build effort section: "About 75 hours (65–90)" gives 75. */
export const effortHours = (body: string | undefined): number | undefined => {
  if (body === undefined) {
    return undefined;
  }
  const match = EFFORT_HOURS.exec(body);
  if (!match?.[1]) {
    return undefined;
  }
  const hours = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(hours) ? hours : undefined;
};

/** An approach answer (seed, merge, challenger): its sections and the Build effort hours. */
export const parseApproach = (text: string): { sections: Section[]; effortHours: number | undefined } => {
  const sections = splitSections(text);
  return { sections, effortHours: effortHours(sectionBody(sections, "Build effort")) };
};

/** Shared empty-list detector from parse.ts ("None", "None.", "None. <reason>"). */
export { isNone } from "../../../../parse.ts";

/**
 * The CLI's list rule (parse.ts `items`): one entry per unindented line; indented lines continue the entry above.
 * Unlike the CLI, the continuation lines are kept apart, so a question's sub-bullets can show as its explanation.
 */
export const listItems = (body: string): { head: string; rest: string[] }[] => {
  const result: { head: string; rest: string[] }[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const last = result.at(-1);
    if (/^\s/.test(line) && last) {
      last.rest.push(line.trim());
    } else {
      result.push({ head: line.trim(), rest: [] });
    }
  }
  return result;
};

/** The CLI's joined form of the same rule: continuation lines appended with a space. */
export const items = (body: string): string[] => {
  return listItems(body).map(item => [item.head, ...item.rest].join(" "));
};

/** The first sentence of a text, for one-line labels. */
export const firstSentence = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = /[.!?](?=\s|$)/.exec(flat);
  return end ? flat.slice(0, end.index + 1) : flat;
};

/** The first non-empty line, without list markers. */
export const firstLine = (text: string): string => {
  const line = text.split("\n").find(item => item.trim()) ?? "";
  return line.trim().replace(/^(?:[-*]|\d+[.)])\s+/, "");
};
