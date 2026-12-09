import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RunsState } from "../hooks/useRuns.ts";
import { formatDate } from "../lib/format.ts";
import type { RunListItem, RunSummaryView } from "../lib/schema.ts";
import { UseResearch } from "./UseResearch.tsx";

const run = (name: string, createdAt: string, extra: Partial<RunSummaryView> = {}): RunSummaryView => {
  const id = `${createdAt.slice(0, 10)}-${name}`;
  return {
    id,
    dir: `/runs/${id}`,
    shortName: name,
    createdAt,
    status: "completed",
    stage: "done",
    rawStage: "done",
    round: 0,
    calls: 12,
    maxCalls: 40,
    seedsPerRound: 4,
    parallel: 4,
    championVersion: 0,
    backend: "omp",
    activeMs: 60_000,
    researchReport: `/runs/${id}/research-report.md`,
    ...extra,
  };
};

const control = (items: readonly RunListItem[] | undefined, contextPaths: readonly string[] = []): string => {
  const runs: RunsState = { runs: items ? [...items] : undefined, error: undefined };
  return renderToStaticMarkup(<UseResearch runs={runs} contextPaths={contextPaths} onToggle={mock()} />);
};

/** Each report pill in page order: whether it is ticked, and the run name on it. */
const pills = (html: string): [ticked: string, name: string][] => {
  return [...html.matchAll(/<button\b[^>]*role="checkbox"[^>]*aria-checked="(true|false)"[^>]*>[\s\S]*?<span class="[^"]*font-medium">([^<]+)<\/span>/g)]
    .map(match => [match[1] ?? "", match[2] ?? ""]);
};

test("finished research runs are listed newest first by name and date, and a ticked one is its report in the context files", () => {
  const older = run("vector-databases", "2026-12-07T09:30:00.000Z");
  const newer = run("auth-options", "2026-12-08T16:12:00.000Z");
  const spec = run("sync-layer-spec", "2026-12-09T08:00:00.000Z", { researchReport: undefined, championVersion: 3 });
  const live = run("still-researching", "2026-12-09T09:00:00.000Z", { status: "running", stage: "web-research", rawStage: "web-research" });
  const html = control([older, spec, live, newer, { unreadable: true, id: "broken", message: "bad state" }], [older.researchReport ?? ""]);

  expect(pills(html)).toEqual([["false", "auth-options"], ["true", "vector-databases"]]);
  expect(html).toContain(formatDate(newer.createdAt));
  expect(html).toContain(formatDate(older.createdAt));
  expect(html).not.toContain("sync-layer-spec");
  expect(html).not.toContain("still-researching");
  expect(html).toMatch(/>Use research<\/span>/);
  expect(html).toContain("planning agents as a source");
  expect(html).toContain(`${older.researchReport} is attached as a context file`);
  expect(html).not.toContain("Show ");
});

test("with no research report yet the control stays and says so in one line", () => {
  const spec = run("sync-layer-spec", "2026-12-09T08:00:00.000Z", { researchReport: undefined });
  for (const html of [control([spec]), control([])]) {
    expect(html).toMatch(/>Use research<\/span>/);
    expect(html).toContain("No research reports yet: a finished Research only run adds its research-report.md here.");
    expect(pills(html)).toEqual([]);
  }
  expect(control(undefined)).toContain("Looking for research reports.");
});

test("older reports fold behind a count, but a ticked one always stays in view", () => {
  const reports = Array.from({ length: 8 }, (_, index) => run(`topic-${index + 1}`, `2026-12-0${index + 1}T10:00:00.000Z`));
  const oldest = reports[0];
  if (!oldest) throw new Error("No reports were made.");

  expect(pills(control(reports)).map(([, name]) => name)).toEqual(["topic-8", "topic-7", "topic-6", "topic-5", "topic-4"]);
  expect(control(reports)).toContain("Show 3 older");

  const withTicked = control(reports, [oldest.researchReport ?? ""]);
  expect(pills(withTicked)).toEqual([["false", "topic-8"], ["false", "topic-7"], ["false", "topic-6"], ["false", "topic-5"], ["false", "topic-4"], ["true", "topic-1"]]);
  expect(withTicked).toContain("Show 2 older");
});
