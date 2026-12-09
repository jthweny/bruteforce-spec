import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryProvider } from "../hooks/useMemory.ts";
import { initialDraft, selectGoal, type Draft } from "../lib/setup.ts";
import { inertSetup, META } from "../lib/setupFixture.ts";
import { StageList } from "./NewSpecPage.tsx";

const stageList = (draft: Draft): string => {
  return renderToStaticMarkup(<MemoryProvider><StageList setup={inertSetup(draft)} /></MemoryProvider>);
};

const groupTitles = (html: string): string[] => {
  return [...html.matchAll(/<h2\b[^>]*>([^<]+)<\/h2>/g)].map(match => match[1] ?? "");
};

/** Every row in page order: its run-order number ("" for a row that never runs) and its name, as the left column starts. */
const rows = (html: string): [order: string, title: string][] => {
  return [...html.matchAll(/<span class="w-4 shrink-0 text-right[^"]*">(\d*)<\/span>(?:<label\b[^>]*><input\b[^>]*>)?<span class="truncate[^"]*">([^<]+)<\/span>/g)]
    .map(match => [match[1] ?? "", match[2] ?? ""]);
};

test("without Research only the stage list keeps its three phases, every stage in run order, with nothing locked", () => {
  for (const draft of [initialDraft(META), selectGoal(initialDraft(META), "build")]) {
    const html = stageList(draft);
    expect(groupTitles(html)).toEqual(["Gather context", "Plan the spec", "After the spec"]);
    expect(rows(html)).toEqual([
      ["1", "Context files"], ["2", "Deep scout"],
      ["3", "Blind seeds &amp; judges"], ["4", "Loopback"], ["5", "Web research"], ["6", "Angle checks"], ["7", "Challenge rounds"], ["8", "Write spec.md"],
      ["9", "Item review"], ["10", "Implement"], ["11", "Verify"], ["12", "Repeat"],
    ]);
    expect(html).not.toContain("Locked off by");
    expect(html).not.toContain('id="setup-research-layers"');
    expect(html).not.toContain("[zoom:1.1]");
    expect(html).toContain('id="setup-lenses"');
    expect(html).toContain(">Quick spec</button>");
  }
});

test("under Research only the steps that still run come first in run order, roomier, and the locked rows follow dimmed", () => {
  const html = stageList(selectGoal(initialDraft(META), "research"));
  expect(groupTitles(html)).toEqual(["Gather context", "Research only stages, in run order", "Not part of Research only"]);
  expect(rows(html)).toEqual([
    ["1", "Context files"], ["2", "Deep scout"],
    ["3", "Seeds"], ["4", "Web research"], ["5", "Judges"], ["6", "Write report"],
    ["", "Quick spec"], ["", "Loopback"], ["", "Angle checks"], ["", "Challenge rounds"], ["", "Fresh-eyes review"], ["", "Item review"], ["", "Implement"], ["", "Verify"], ["", "Repeat"],
  ]);
  expect(html).toContain("Runs top to bottom, then Research only stops at research-report.md");

  const steps = html.slice(html.indexOf("Research only stages, in run order"), html.indexOf("Not part of Research only"));
  const locked = html.slice(html.indexOf("Not part of Research only"));
  expect(steps.match(/\[zoom:1\.1\]/g)).toHaveLength(4);
  expect(steps).not.toContain("Locked off by");
  expect(steps).not.toContain("opacity-45");
  expect(locked.match(/Locked off by Research only/g)).toHaveLength(9);
  expect(locked.match(/opacity-45/g)).toHaveLength(9);
  expect(locked).not.toContain("[zoom:1.1]");
});

test("each Research only step keeps its count, At once, thinking and model, with research layers explained on Web research", () => {
  const html = stageList(selectGoal(initialDraft(META), "research"));
  const steps = html.slice(html.indexOf("Research only stages, in run order"), html.indexOf("Not part of Research only"));
  const order = [
    'id="setup-blind-seeds"', 'id="setup-parallel-seeds"', ">Seed thinking:<", ">Seed model<",
    ">Agents per layer<", 'id="setup-web-research-calls"', ">Min searches each<", 'id="setup-web-research-min"', ">Research layers<", 'id="setup-research-layers"', 'id="setup-parallel-research"',
    ">Judges<", 'id="setup-judge-votes"', 'id="setup-parallel-judges"', ">Judge thinking:<", ">Judge model<",
    ">Report thinking:<", ">Report model<",
  ];
  const positions = order.map(part => steps.indexOf(part));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));

  expect(steps).not.toContain('id="setup-lenses"');
  expect(steps).not.toContain("Fresh-eyes review");
  expect(steps).toContain("each later layer re-reads the findings so far, verifies weak claims, fills gaps and looks for contradicting sources");
  expect(steps).toContain("writes research-report.md");
  expect(steps).toContain("research brief");
  expect(steps).toContain("Judges rate the findings");
  expect(steps).toMatch(/<input\b(?=[^>]*role="switch")(?=[^>]*checked="")(?=[^>]*disabled="")[^>]*>/);
  expect(steps).toContain("Research only answers its questions on the web, so Web research and web search stay on");
});
