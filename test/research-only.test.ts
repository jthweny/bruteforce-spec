import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { parseResponse } from "../src/parse.ts";
import { createRun, drive } from "../src/run.ts";
import { runSummary } from "../src/runs.ts";
import { validateSettings } from "../src/settings.ts";
import { RESEARCH_REPORT, ScriptedModel, silentUi, testSettings, webResearch } from "./helpers.ts";

test("a research-only run goes briefs, research layers, judges, report and stops there, and the report is offered to later runs", async () => {
  const settings = await testSettings({ researchOnly: true, blindSeeds: 4, webResearchCalls: 2, webResearchMin: 3, researchLayers: 2, judgeVotes: 2 });
  const { folder } = await createRun(["Can one website be served through a localhost connection?"], settings);
  const model = new ScriptedModel({
    "research-l1-01": () => webResearch("LAYER-ONE-FACT: cookies survive the proxy."),
    "research-l2-01": () => webResearch("LAYER-TWO-FACT: confirmed against the primary docs."),
    "rjudge-2": () => ({ exitCode: 1, stderr: "judge crashed" }),
  });
  try {
    const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
    expect(outcome.status).toBe("completed");
    const order = [...new Set(model.requests.filter(request => request.kind !== "probe" && request.kind !== "intent").map(request => request.kind))];
    expect(order).toEqual(["research-seed", "web-research", "research-judge", "research-report"]);
    expect(model.ids().filter(id => id.startsWith("research-l")).sort()).toEqual(["research-l1-01", "research-l1-02", "research-l2-01", "research-l2-02"]);
    // Nothing of the spec pipeline ran.
    for (const kind of ["seed", "ranking", "critic", "round", "compress", "quick-spec", "review", "build-plan"]) expect(model.requests.some(request => request.kind === kind)).toBe(false);
    expect(await folder.exists("spec.md")).toBe(false);

    const researchers = model.requests.filter(request => request.kind === "web-research");
    const first = researchers.find(request => request.id === "research-l1-01")!;
    const second = researchers.find(request => request.id === "research-l2-01")!;
    expect(first.tools).toBe("web");
    expect(first.minWebRequests).toBe(3);
    expect(first.prompt).toContain("Does Node's http proxy keep cookies and headers intact?");
    expect(first.prompt).not.toContain("research layer 2");
    // The second layer reads what the first found and is told to verify it, not repeat it.
    expect(second.prompt).toContain("This is research layer 2 of 2");
    expect(second.prompt).toContain("LAYER-ONE-FACT");
    expect(first.prompt).not.toContain("LAYER-ONE-FACT");

    // Judges and the writer see both layers; one failed judge does not stop the report.
    const writer = model.requests.find(request => request.kind === "research-report")!;
    for (const fact of ["LAYER-ONE-FACT", "LAYER-TWO-FACT", "# Judge 1"]) expect(writer.prompt).toContain(fact);
    expect(writer.prompt).not.toContain("# Judge 2");
    expect(await folder.read("research-report.md")).toBe(`${RESEARCH_REPORT}\n`);
    expect(await folder.read("decisions.md")).toContain("Judge 2 failed");

    expect(outcome.state.report).toContain(`Research report: ${folder.file("research-report.md")}`);
    expect(outcome.state.report).toContain("4 briefs, 2 of 2 research layers, 4 research agents");
    expect((await runSummary(folder)).researchReport).toBe(folder.file("research-report.md"));
  } finally { await rm(settings.out, { recursive: true, force: true }); }
});

test("research-only refuses the settings that would make it write a spec, build, or skip the web", async () => {
  const settings = await testSettings({ researchOnly: true });
  await rm(settings.out, { recursive: true, force: true });
  for (const [change, message] of [
    [{ build: true }, "cannot run with --build"], [{ propose: true }, "cannot run with --propose"], [{ quickSpec: true }, "cannot run with --quick-spec"],
    [{ noSearch: true }, "needs web research"], [{ webResearchMin: 0 }, "needs web research"], [{ webResearchCalls: 0 }, "needs web research"],
    [{ backend: "openai" as const }, "needs a backend with web search"], [{ researchLayers: 5 }, "--research-layers must be a whole number from 1 to 4"],
  ] as const) expect(() => validateSettings({ ...settings, ...change })).toThrow(message);
});

test("a research report must carry every section a reader and a later spec rely on", () => {
  expect(parseResponse("research-report", RESEARCH_REPORT).report).toBe(`${RESEARCH_REPORT}\n`);
  expect(() => parseResponse("research-report", RESEARCH_REPORT.replace(/## Sources[\s\S]*$/, "## Sources\nNone"))).toThrow("Sources must contain substantive text");
  expect(() => parseResponse("research-report", RESEARCH_REPORT.replace("## What this means for a spec\n", ""))).toThrow("Expected headings in order");
});
