import { expect, test } from "bun:test";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveDashboard } from "../../../server.ts";
import { parseResponse } from "../../../../parse.ts";
import type { FileText } from "../../hooks/useRunTexts.ts";
import { researchSources } from "../runList.ts";
import { buildRunModel, isResearchRun } from "../runModel.ts";
import { isUnreadableRun, runDetailSchema, runListSchema } from "../schema.ts";
import { parseIntent } from "./intentDoc.ts";
import { composeAnswers } from "./answers.ts";
import { prepareCrowningFixture } from "./crowningFixture.ts";

const REPO = new URL("../../../../../", import.meta.url).pathname;
const FIXTURES = new URL("../../dev/fake-model/", import.meta.url).pathname;

type FakeRuns = {
  tmp: string;
  fixtures: string;
  out: string;
  cli: (...args: string[]) => Promise<void>;
};

/** A scratch copy of the fixture model with every delay removed, an empty run folder beside it, and the CLI wired to both. */
const prepareFakeRuns = async (): Promise<FakeRuns> => {
  const tmp = await mkdtemp(join(tmpdir(), "dashboard-contract-"));
  const fixtures = join(tmp, "fake-model");
  const out = join(tmp, "runs");
  const env = { ...process.env, BRUTEFORCE_SPEC_FAKE_MODEL: fixtures, BRUTEFORCE_SPEC_RETRY_DELAY_MS: "0", PI_CODING_AGENT_DIR: join(tmp, "agent") };
  const cli = async (...args: string[]): Promise<void> => {
    const run = Bun.spawn([process.execPath, "src/cli.ts", ...args], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
    expect(code, stdout + stderr).toBe(0);
  };
  try {
    await cp(FIXTURES, fixtures, { recursive: true });
    for (const file of await readdir(fixtures)) {
      if (!file.endsWith(".json")) continue;
      const path = join(fixtures, file);
      const sidecar: unknown = JSON.parse(await readFile(path, "utf8"));
      if (typeof sidecar === "object" && sidecar) await writeFile(path, JSON.stringify({ ...sidecar, delayMs: 0 }));
    }
  } catch (error) {
    await rm(tmp, { recursive: true, force: true });
    throw error;
  }
  return { tmp, fixtures, out, cli };
};

test("the CLI and dashboard agree on a paused run, seed standings, verdicts and merge attribution", async () => {
  const { tmp, fixtures, out, cli } = await prepareFakeRuns();
  try {
    await cli("new", "Read local documents", "--out", out, "--max-rounds", "2", "--max-calls", "100", "--no-open", "--brainstorm");
    const id = (await readdir(out, { withFileTypes: true })).find(item => item.isDirectory())?.name;
    if (!id) throw new Error("The CLI did not create a run folder.");
    const dir = join(out, id);
    const intent = parseIntent(await readFile(join(dir, "intent.md"), "utf8"));
    expect(intent.questions).toHaveLength(4);
    expect(intent.questions[0]?.explanation).toContain("no headings");
    const firstReply = composeAnswers(intent.questions, ["Yes.", "No."], "");
    await cli("run", dir, "--answers", firstReply, "--chat-more");
    const talked = parseIntent(await readFile(join(dir, "intent.md"), "utf8"));
    expect(talked.rounds.map(round => round.n)).toEqual([1, 2]);
    expect(talked.rounds[0]?.reply).toBe(firstReply);
    expect(talked.rounds[1]?.discussion).toContain("### Approaches");
    expect(talked.questions[0]?.options).toEqual(["File picker", "Recent files list", "Drag and drop"]);
    expect(talked.questions[0]?.pick).toStartWith("File picker");
    expect(talked.questions[1]?.explanation).toContain("keep your place");
    const answer = composeAnswers(talked.questions, ["File picker"], "");
    await prepareCrowningFixture(fixtures, id);
    await cli("run", dir, "--answers", answer);
    expect(parseIntent(await readFile(join(dir, "intent.md"), "utf8")).answers).toBe(answer);
    const dashboard = await serveDashboard({ cwd: REPO, out, port: 0, version: "contract-test" });
    try {
      const runs = runListSchema.parse(await (await fetch(`${dashboard.url}/api/runs`)).json());
      expect(runs).toHaveLength(1);
      const runUrl = `${dashboard.url}/api/runs/${encodeURIComponent(id)}`;
      const detail = runDetailSchema.parse(await (await fetch(runUrl)).json());
      const texts = new Map<string, FileText>();
      for (const file of detail.files) {
        if (!/\.md$/.test(file.path)) continue;
        texts.set(file.path, { status: "ready", text: await readFile(join(dir, file.path), "utf8") });
      }
      const model = buildRunModel({ detail, texts });
      expect(detail.summary.status).toBe("completed");
      expect(model.misses).toEqual([]);
      expect(model.blocks.flatMap(block => block.calls.map(call => call.id)).sort()).toEqual(detail.calls.map(call => call.id).sort());
      const intentBlock = model.blocks.find(block => block.kind === "intent");
      expect(intentBlock?.kind === "intent" ? intentBlock.brainstormCalls.map(call => call.id) : []).toEqual(["brainstorm-2"]);
      expect(intentBlock?.summary).toBe("2 brainstorm rounds · answered");
      const approach = model.blocks.find(block => block.kind === "approach")?.approach;
      expect(approach?.seeds.map(seed => seed.lens)).toEqual(["plain", "plain", "plain", "simplest", "bend"]);
      expect(approach?.matrix).toHaveLength(3);
      expect(approach?.standings?.winner).toMatch(/^seed-/);
      expect(approach?.standings?.tied).toEqual(["seed-01", "seed-02"]);
      expect(approach?.tieVote?.votes).toHaveLength(3);
      const critic = await readFile(join(dir, "angle-checks", "v1-critic-1.md"), "utf8");
      expect(model.blocks.find(block => block.kind === "angles")?.rows[0]?.cells[0]?.verdict).toBe(parseResponse("critic", critic).angle);
      const firstRound = model.blocks.find(block => block.kind === "round")?.round;
      expect(firstRound?.merge?.tookByRequest?.get(1)).toEqual(["N-001", "N-002"]);
      expect(firstRound?.merge?.tookByRequest?.get(2)).toEqual(["N-003"]);
      expect(model.ledger.noteState("N-002", 1)).toEqual({ state: "merged", version: 1, round: 1 });
      expect(model.timeline.find(item => item.kind === "merge")?.basePath).toBe("merges/round-01-before.md");
      expect(detail.summary.championVersion).toBe(2);
      const secondRound = model.blocks.filter(block => block.kind === "round")[1]?.round;
      expect(secondRound?.requests[0]?.vote?.outcome).toBe("won");
      expect(secondRound?.requests[0]?.disputes[0]?.state).toBe("rejected");
      expect(secondRound?.merge?.carried).toEqual(["N-001", "N-002"]);
      expect(model.ledger.noteState("N-003", 2).state).toBe("rejected");
      expect(model.timeline.find(item => item.kind === "crowning")?.basePath).toBe("champions/v1.md");
    } finally {
      dashboard.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 30_000);

test("the CLI and dashboard agree on a research-only run: its steps in run order, its layers and its report", async () => {
  const { tmp, out, cli } = await prepareFakeRuns();
  try {
    await cli("new", "Compare local document parsers", "--out", out, "--research-only", "--research-layers", "2", "--web-research-calls", "2", "--no-ask", "--max-calls", "100", "--no-open");
    const id = (await readdir(out, { withFileTypes: true })).find(item => item.isDirectory())?.name;
    if (!id) throw new Error("The CLI did not create a run folder.");
    const dir = join(out, id);
    const dashboard = await serveDashboard({ cwd: REPO, out, port: 0, version: "contract-test" });
    try {
      const runs = runListSchema.parse(await (await fetch(`${dashboard.url}/api/runs`)).json());
      const run = runs[0];
      if (!run || isUnreadableRun(run)) throw new Error("The research run is not listed.");
      expect(run.status).toBe("completed");
      expect(run.researchReport).toBe(join(dir, "research-report.md"));
      expect(researchSources(runs)).toEqual([{ runId: id, name: run.shortName, createdAt: run.createdAt, path: join(dir, "research-report.md") }]);

      const detail = runDetailSchema.parse(await (await fetch(`${dashboard.url}/api/runs/${encodeURIComponent(id)}`)).json());
      expect(detail.state.settings.researchOnly).toBe(true);
      expect(isResearchRun(detail)).toBe(true);
      expect(detail.files.some(file => file.path === "spec.md")).toBe(false);
      const texts = new Map<string, FileText>();
      for (const file of detail.files) {
        if (!/\.md$/.test(file.path)) continue;
        texts.set(file.path, { status: "ready", text: await readFile(join(dir, file.path), "utf8") });
      }
      const model = buildRunModel({ detail, texts });
      expect(model.misses).toEqual([]);
      expect(model.blocks.flatMap(block => block.calls.map(call => call.id)).sort()).toEqual(detail.calls.map(call => call.id).sort());
      expect(model.blocks.filter(block => block.kind !== "setup").map(block => block.title)).toEqual([
        "Intent", "Research briefs", "Web research, layer 1", "Web research, layer 2", "Judges rate the findings", "Write report",
      ]);
      expect(model.blocks.flatMap(block => (block.kind === "research" ? [block.researchCalls.map(call => call.id)] : []))).toEqual([
        ["research-l1-01", "research-l1-02"],
        ["research-l2-01", "research-l2-02"],
      ]);
      expect(model.rail.map(item => [item.label, item.state])).toEqual([
        ["Setup", "done"], ["Intent", "done"], ["Seeds", "done"], ["Research", "done"], ["Judges", "done"], ["Report", "done"],
      ]);
      const finish = model.blocks.find(block => block.kind === "finish");
      expect(finish?.reportPath).toBe("research-report.md");
      expect(finish?.summary).toBe("Research report → research-report.md");
    } finally {
      dashboard.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 30_000);
