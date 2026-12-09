import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { initialDraft, selectGoal, type Draft } from "../lib/setup.ts";
import { inertSetup, META } from "../lib/setupFixture.ts";
import { HarnessSection } from "./HarnessSection.tsx";

const harness = (draft: Draft): string => {
  return renderToStaticMarkup(<HarnessSection setup={inertSetup(draft)} />);
};

/** The web search switch: its opening tag, and the words written on its label. */
const webSearchSwitch = (html: string): { input: string; words: string } => {
  const label = /<label\b[^>]*>(<input\b[^>]*>)((?:(?!<\/label>)[\s\S])*Allow web search(?:(?!<\/label>)[\s\S])*)<\/label>/.exec(html);
  return { input: label?.[1] ?? "", words: (label?.[2] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() };
};

test("web search is the user's to switch until Research only keeps it on and says so", () => {
  const manual = webSearchSwitch(harness({ ...initialDraft(META), webSearch: false }));
  expect(manual.words).toBe("Allow web search");
  expect(manual.input).not.toContain('checked=""');
  expect(manual.input).not.toContain('disabled=""');

  const held = webSearchSwitch(harness(selectGoal({ ...initialDraft(META), webSearch: false }, "research")));
  expect(held.words).toBe("Allow web search kept on by Research only");
  expect(held.input).toContain('checked=""');
  expect(held.input).toContain('disabled=""');
});

test("Research only on the openai harness is an error on the harness pill", () => {
  const html = harness(selectGoal({ ...initialDraft(META), backend: "openai" }, "research"));
  const pill = /<button\b[^>]*id="setup-backend"[^>]*>/.exec(html)?.[0] ?? "";
  expect(pill).toContain("Research only needs a harness with web search (omp, claude or codex); openai has none.");
  expect(pill).toContain("border-bad");
  expect(/<button\b[^>]*id="setup-backend"[^>]*>/.exec(harness(selectGoal(initialDraft(META), "research")))?.[0]).not.toContain("border-bad");
});
