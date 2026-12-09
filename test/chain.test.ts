import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chainDir, createChain, loadChain, requestChainStop, runChain, type ChainStepInput } from "../src/chain.ts";
import { createRun, drive } from "../src/run.ts";
import type { RunStatus } from "../src/store.ts";
import { ScriptedModel, silentUi, testSettings } from "./helpers.ts";

const STEPS: ChainStepInput[] = [
  { label: "Research only", mode: "research", args: ["--research-only"], idea: "Which proxy fits?" },
  { label: "Just the spec", mode: "spec", args: ["--context=notes.md"], idea: "Which proxy fits?" },
  { label: "Implement", mode: "build", args: ["--build"], idea: "Implement the spec.", buildsPreviousSpec: true },
  { label: "UI polish", mode: "ui-polish", args: ["--build", "--quick-spec"], idea: "Polish the UI." },
];

/** A world where starting a step creates its run folder with the files that kind of run leaves behind. */
async function world() {
  const out = await mkdtemp(join(tmpdir(), "bfs-sequence-"));
  const started: { command: string; args: string[] }[] = [];
  const statuses = new Map<string, RunStatus>();
  const start = async (command: "new" | "run", args: string[]) => {
    started.push({ command, args });
    if (command === "run") { statuses.set(args[0]!, "completed"); return { ok: true as const, run: args[0]!, log: "" }; }
    const run = join(out, `run-${started.filter(item => item.command === "new").length}`);
    await mkdir(run, { recursive: true });
    await writeFile(join(run, args.includes("--research-only") ? "research-report.md" : "spec.md"), "saved\n");
    statuses.set(run, "completed");
    return { ok: true as const, run, log: "" };
  };
  return { out, started, statuses, deps: { start, status: async (run: string) => statuses.get(run) ?? "running", pollMs: 1 } };
}

test("a sequence runs its steps in order and hands each one the research and spec of the steps before it", async () => {
  const { out, started, deps } = await world();
  try {
    const chain = await createChain(out, out, "", STEPS);
    expect(chain.name).toBe("Research only → Just the spec → Implement → UI polish");
    const done = await runChain(chainDir(out, chain.id), deps);
    expect(done.status).toBe("completed");
    expect(done.steps.map(step => [step.status, step.run])).toEqual([["completed", "run-1"], ["completed", "run-2"], ["completed", "run-3"], ["completed", "run-4"]]);
    const research = join(out, "run-1", "research-report.md");
    const spec = join(out, "run-2", "spec.md");
    const flags = started.map(item => item.args.slice(0, item.args.indexOf("--out")));
    expect(flags[0]).toEqual(["--research-only"]);
    // The spec step keeps its own context file and gains the research report.
    expect(flags[1]).toEqual([`--context=notes.md,${research}`]);
    // The implement step builds that spec rather than planning another one from it.
    expect(flags[2]).toEqual(["--build", `--context=${research}`, `--spec-from=${spec}`]);
    // A later step that plans for itself gets every earlier result as a source.
    expect(flags[3]).toEqual(["--build", "--quick-spec", `--context=${research},${spec},${join(out, "run-3", "spec.md")}`]);
    expect(started[3]!.args.slice(-4)).toEqual(["--out", out, "--", "Polish the UI."]);
  } finally { await rm(out, { recursive: true, force: true }); }
});

test("a step that fails stops the sequence there; running it again resumes that step and goes on", async () => {
  const { out, started, statuses, deps } = await world();
  try {
    const chain = await createChain(out, out, "Proxy", STEPS.slice(0, 2));
    const dir = chainDir(out, chain.id);
    const failing = { ...deps, start: async (command: "new" | "run", args: string[]) => {
      const result = await deps.start(command, args);
      if (command === "new" && args.includes("--research-only")) statuses.set(result.run, "failed");
      return result;
    } };
    const stopped = await runChain(dir, failing);
    expect(stopped.status).toBe("failed");
    expect(stopped.steps.map(step => step.status)).toEqual(["failed", "pending"]);
    expect(stopped.pid).toBeUndefined();

    const resumed = await runChain(dir, deps);
    expect(resumed.status).toBe("completed");
    expect(started.map(item => item.command)).toEqual(["new", "run", "new"]);
    expect(started[1]!.args).toEqual([join(out, "run-1")]);
  } finally { await rm(out, { recursive: true, force: true }); }
});

test("a step waiting for answers keeps the sequence waiting, and a stop request stops the step and the sequence", async () => {
  const { out, statuses, deps } = await world();
  try {
    const chain = await createChain(out, out, "Proxy", STEPS.slice(0, 2));
    const dir = chainDir(out, chain.id);
    let looks = 0;
    const waiting = { ...deps, status: async (run: string): Promise<RunStatus> => {
      looks++;
      if (looks === 3) expect((await loadChain(dir)).status).toBe("waiting");
      if (looks === 4) await requestChainStop(dir);
      return basename(run) === "run-1" ? "awaiting-answers" : statuses.get(run) ?? "running";
    } };
    const ended = await runChain(dir, waiting);
    expect(ended.status).toBe("stopped");
    expect(ended.steps.map(step => step.status)).toEqual(["stopped", "pending"]);
    await expect(createChain(out, out, "One", STEPS.slice(0, 1))).rejects.toThrow("at least two steps");
  } finally { await rm(out, { recursive: true, force: true }); }
});

test("--spec-from makes a run take a finished spec as its own without planning or asking", async () => {
  const settings = await testSettings({ noAsk: false, specFrom: "handed.md" });
  const project = await mkdtemp(join(tmpdir(), "bfs-spec-from-"));
  try {
    await writeFile(join(project, "handed.md"), "## Goal\nServe one site through localhost.\n");
    const { folder } = await createRun(["Implement the spec."], settings, new Date(), project);
    const model = new ScriptedModel();
    const outcome = await drive(folder, { backend: model, ui: silentUi, retryDelayMs: 0 });
    expect(outcome.status).toBe("completed");
    expect(await folder.read("spec.md")).toBe("## Goal\nServe one site through localhost.\n");
    for (const kind of ["seed", "ranking", "round", "compress", "quick-spec", "review"]) expect(model.requests.some(request => request.kind === kind)).toBe(false);
  } finally { await Promise.all([settings.out, project].map(path => rm(path, { recursive: true, force: true }))); }
});
