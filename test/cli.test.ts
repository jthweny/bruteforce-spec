import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNMUTATE_MODEL } from "../src/pipeline.ts";
import { RunFolder } from "../src/store.ts";
import { callRecords, round, writeFixtures } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
let fixtures = "";
let hanging = "";
/** An empty omp agent folder, so these tests never read the real omp default model. */
let agentDir = "";

beforeAll(async () => {
  fixtures = await writeFixtures();
  // In the hanging set, the first attempt of r02-s1 waits, so a test can kill or stop the process mid-call.
  hanging = await writeFixtures({ "r02-s1.1.md": round(), "r02-s1.1.json": JSON.stringify({ delayMs: 60_000 }) });
  agentDir = await mkdtemp(join(tmpdir(), "bruteforce-spec-agent-"));
});

function cli(args: string[], cwd: string, model = fixtures) {
  return Bun.spawn([process.execPath, CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, BRUTEFORCE_SPEC_FAKE_MODEL: model, BRUTEFORCE_SPEC_RETRY_DELAY_MS: "0", PI_CODING_AGENT_DIR: agentDir } });
}

async function finished(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = cli(args, cwd);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

/** Reads JSON lines from a running `new --json` until the created event names the run folder. */
async function createdRun(child: ReturnType<typeof cli>): Promise<RunFolder> {
  const reader = child.stdout.getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The run exited before it reported a folder.");
    buffer += new TextDecoder().decode(value);
    const line = buffer.split("\n").find(item => item.includes('"event":"created"'));
    if (line) { reader.releaseLock(); return new RunFolder((JSON.parse(line) as { run: string }).run); }
  }
}

// The run is a separate process; the only signal it gives is files in its run folder, so poll them.
async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await check()) return; await Bun.sleep(25); }
  throw new Error("Timed out waiting for the run.");
}

describe("bruteforce-spec CLI", () => {
  test("a killed run continues without repeating a finished call", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    const child = cli(["new", "Convert one website into a localhost connection", "--no-ask", "--json"], cwd, hanging);
    const folder = await createdRun(child);
    await waitFor(async () => (await folder.readOptional("calls/r02-s1.1.prompt.md")) !== undefined);
    child.kill("SIGKILL");
    await child.exited;

    const status = await finished(["status", folder.dir, "--json"], cwd);
    expect(JSON.parse(status.stdout)).toMatchObject({ status: "stopped", stage: "challenge-rounds", round: 2 });
    const before = new Map((await callRecords(folder)).filter(record => record.status === "done").map(record => [record.id, record.attempts.length]));
    expect(before.has("r01-s2")).toBe(true);

    const resumed = await finished(["run", folder.dir, "--json"], cwd);
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain('"event":"completed"');
    const after = await callRecords(folder);
    for (const record of after) if (before.has(record.id)) expect(record.attempts.length).toBe(before.get(record.id)!);
    expect(after.find(record => record.id === "r02-s1")?.attempts.length).toBe(2);
    expect(await readFile(folder.file("spec.md"), "utf8")).toStartWith("## Where this differs");
  }, 30_000);

  test("pauses after the intent step and saves the answers word for word", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    const idea = join(cwd, "idea.md");
    await writeFile(idea, "convert one website into a localhost connection\n");
    const started = await finished(["new", idea], cwd);
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("Should it work offline?");
    const run = /^Run folder: (.+)$/m.exec(started.stdout)![1]!;
    expect(await readFile(join(run, "idea.md"), "utf8")).toBe("convert one website into a localhost connection\n");

    const locked = await finished(["run", run, "--model", "other"], cwd);
    expect(locked.code).toBe(2);
    expect(locked.stderr).toContain("Settings are locked");

    const answers = "Only the one site for now.\nIt must work offline.";
    const done = await finished(["run", run, "--answers", answers], cwd);
    expect(done.code).toBe(0);
    expect(done.stdout).toContain("Spec: ");
    expect(await readFile(join(run, "intent.md"), "utf8")).toEndWith(`## From the user\n\n${answers}\n`);
  }, 30_000);

  test("stop lets the running call finish, then a later run completes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    const child = cli(["new", "One site on localhost", "--no-ask", "--json", "--call-timeout", "3s"], cwd, hanging);
    const folder = await createdRun(child);
    const run = folder.dir;
    await waitFor(async () => (await folder.readOptional("calls/r02-s1.1.prompt.md")) !== undefined);
    const stop = await finished(["stop", run], cwd);
    expect(stop.stdout).toContain("Stop requested");
    expect(await child.exited).toBe(0);
    expect((await folder.loadState()).status).toBe("stopped");
    const resumed = await finished(["run", run], cwd);
    expect(resumed.code).toBe(0);
    expect((await folder.loadState()).status).toBe("completed");
  }, 30_000);

  test("the run keeps the model it started with when omp's default changes mid-run", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    await writeFile(join(agentDir, "config.yml"), "modelRoles:\n  default: anthropic/claude-opus-5-5\n");
    const started = await finished(["new", "One site on localhost", "--backend", "omp", "--no-hedge", "--json"], cwd);
    const run = JSON.parse(started.stdout.split("\n").find(line => line.includes('"event":"created"'))!).run as string;
    expect(started.stderr).toContain("Model: anthropic/claude-opus-5-5");
    // The user switches omp's default while the run is paused.
    await writeFile(join(agentDir, "config.yml"), "modelRoles:\n  default: silkcompute/deepseek-v4.1-flash\n");
    const done = await finished(["run", run, "--answers", ""], cwd);
    expect(done.code).toBe(0);
    const statusOut = await finished(["status", run, "--json"], cwd);
    const listOut = await finished(["list", "--json"], cwd);
    const helpOut = await finished(["--help"], cwd);
    // Un-mutate is hidden from every CLI surface (help, live output, status, list, report); only the dashboard shows it.
    for (const text of [started.stdout, started.stderr, done.stdout, done.stderr, statusOut.stdout, listOut.stdout, helpOut.stdout]) {
      expect(text).not.toMatch(/un-mutate/i);
      expect(text).not.toContain("silkcompute/");
    }
    const status = JSON.parse(statusOut.stdout);
    expect(status).toMatchObject({ status: "completed", backend: "omp", model: "anthropic/claude-opus-5-5" });
    const records = (await callRecords(new RunFolder(run))).filter(record => record.kind !== "probe");
    expect(new Set(records.filter(record => record.kind === "un-mutate").map(record => record.model))).toEqual(new Set([UNMUTATE_MODEL]));
    // Changing the default mid-run does not switch the stages the saved model runs.
    expect(new Set(records.filter(record => record.kind !== "un-mutate").map(record => record.model))).toEqual(new Set(["anthropic/claude-opus-5-5"]));
    await rm(join(agentDir, "config.yml"));
  }, 30_000);
});
