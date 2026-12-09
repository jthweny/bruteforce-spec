import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RunsState } from "../hooks/useRuns.ts";
import { initialDraft, selectGoal, type Draft } from "../lib/setup.ts";
import { inertSetup, META } from "../lib/setupFixture.ts";
import { TemplatesSection } from "./TemplatesSection.tsx";

const NO_RUNS: RunsState = { runs: [], error: undefined };

const section = (draft: Draft): string => {
  return renderToStaticMarkup(<TemplatesSection setup={inertSetup(draft)} runs={NO_RUNS} />);
};

/** Each goal card in page order: its name, whether it is picked, and everything written on it. */
const goalCards = (html: string): { label: string; picked: boolean; text: string }[] => {
  return [...html.matchAll(/<button\b[^>]*aria-pressed="(true|false)"[^>]*>(?:(?!<\/button>)[\s\S])*?<span class="text-sm font-semibold text-ink">([^<]+)<\/span>((?:(?!<\/button>)[\s\S])*)<\/button>/g)]
    .map(match => ({ label: match[2] ?? "", picked: match[1] === "true", text: (match[3] ?? "").replace(/<[^>]+>/g, " ") }));
};

test("Research only is the third goal card and says what it does, how it ends and what the report is for", () => {
  const cards = goalCards(section(initialDraft(META)));
  expect(cards.map(card => card.label)).toEqual(["Just the spec", "Do everything automatically", "Research only"]);
  expect(cards.every(card => !card.picked)).toBe(true);

  const research = cards[2]?.text ?? "";
  expect(research).toContain("Researches your question on the web and stops at research-report.md");
  expect(research).toContain("No spec is written and nothing is built");
  expect(research).toContain("on a later run");
  expect(research).toContain("No presets");
  expect(cards[0]?.text).toContain("4 presets");
});

test("picking Research only opens no preset ladder and turns the Prompt into the research question", () => {
  const research = section(selectGoal(initialDraft(META), "research"));
  expect(goalCards(research).map(card => card.picked)).toEqual([false, false, true]);
  expect(research).not.toContain('id="setup-goal-templates"');
  expect(research).not.toContain("aria-expanded=\"true\"");
  expect(research).toContain("Research only: write the question or topic to research below");
  expect(research).toContain("What do you want researched?");
  expect(research).toContain("Press the picked card again to unpick it");

  const spec = section(selectGoal(initialDraft(META), "spec"));
  expect(spec).toContain('id="setup-goal-templates"');
  expect(spec).toContain("What should be designed or improved?");
});

test("Use research sits between the Prompt and the intent pause", () => {
  const html = section(initialDraft(META));
  const prompt = html.indexOf('id="setup-idea"');
  const useResearch = html.indexOf(">Use research<");
  const intent = html.indexOf("Intent pause");
  expect(prompt).toBeGreaterThan(-1);
  expect(useResearch).toBeGreaterThan(prompt);
  expect(intent).toBeGreaterThan(useResearch);
  expect(html).toContain("None picked: every stage below is yours to switch.");
  expect(html).toContain("Just the spec and Do everything automatically also open a 0–4 preset selector");
});
