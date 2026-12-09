import { beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MIMIC_IDEA } from "../src/mimic-url.ts";
import { mimicGuidePathProblem } from "../src/mimic-guide-input.ts";
import { UNMUTATE_MODEL } from "../src/settings.ts";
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

async function finished(args: string[], cwd: string, model = fixtures): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = cli(args, cwd, model);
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
  test("a URL-only start reports a private website rather than asking for an idea", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-mimic-cli-"));
    try {
      const { code, stdout } = await finished(["new", "--mimic-url", "http://127.0.0.1/", "--json"], cwd);
      expect(code).not.toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ event: "failed", error: expect.stringContaining("public website") });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  test("a guide-only start saves the default mimic brief with search disabled and locks the guide", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-mimic-cli-"));
    try {
      await writeFile(join(cwd, "screens.txt"), "The saved-items screen shows a count and an empty state.");
      const started = await finished(["new", "--mimic-guide", "  screens.txt  ", "--verify-cmd", "--json", "--no-search=false", "--detach", "--json"], cwd);
      expect(started.code, started.stderr).toBe(0);
      const event = JSON.parse(started.stdout) as { event: string; run: string };
      expect(event.event).toBe("detached");
      const folder = new RunFolder(event.run);
      await waitFor(async () => (await folder.loadState()).status === "awaiting-answers");
      expect(await folder.read("idea.md")).toBe(DEFAULT_MIMIC_IDEA);
      const { settings } = await folder.loadState();
      expect(settings).toMatchObject({ mimicGuide: "screens.txt", noSearch: true, verifyCmd: "--json" });
      expect(settings.mimicUrl).toBeUndefined();
      const locked = await finished(["run", folder.dir, "--mimic-guide", "other.md"], cwd);
      expect(locked.code).toBe(2);
      expect(locked.stderr).toContain("locked");
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  test("a detached start rejects an inline guide without echoing or forwarding it", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-mimic-cli-"));
    try {
      const value = "Walkthrough\nDO_NOT_ECHO.md";
      const { code, stdout, stderr } = await finished(["new", "--mimic-guide", value, "--detach", "--json"], cwd);
      expect(code).toBe(2);
      expect(JSON.parse(stdout)).toEqual({ event: "failed", error: mimicGuidePathProblem(value) });
      expect(stderr).not.toContain("DO_NOT_ECHO");
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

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

    const locked = await finished(["run", run, "--no-ask=false"], cwd);
    expect(locked.code).toBe(2);
    expect(locked.stderr).toContain("locked");

    const answers = "Only the one site for now.\nIt must work offline.";
    const done = await finished(["run", run, "--answers", answers], cwd);
    expect(done.code).toBe(0);
    expect(done.stdout).toContain("Spec: ");
    expect(await readFile(join(run, "intent.md"), "utf8")).toEndWith(`## From the user\n\n${answers}\n`);
  }, 30_000);

  test("quota pause resumes a new model through CLI without replaying saved siblings", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-quota-cli-"));
    const model = await writeFixtures({ "r01-s1.md": "unused", "r01-s1.json": JSON.stringify({ exitCode: 1, stderr: "insufficient_quota: usage_limit_reached" }) });
    await cp(join(model, "round.md"), join(model, "r01-s1.2.md"));
    const child = cli(["new", "Convert one website into a localhost connection", "--no-ask", "--json"], cwd, model);
    const folder = await createdRun(child);
    await child.exited;
    expect((await folder.loadState()).status).toBe("paused");
    const paused = await finished(["status", folder.dir, "--json"], cwd);
    expect(JSON.parse(paused.stdout)).toMatchObject({ status: "paused", pause: { reason: "quota" } });
    const resumed = await finished(["run", folder.dir, "--json", "--model=restored-provider/new-subscription", "--stage-models=write=openai/new-writer", "--stage-thinking=write=low"], cwd, model);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain('"event":"completed"');
    const records = await callRecords(folder);
    expect(records.filter(record => record.id === "r01-s2" && record.status === "done")).toHaveLength(1);
    expect(records.filter(record => record.id === "r01-s2").every(record => record.attempts.length === 1)).toBe(true);
    expect(records.find(record => record.id === "r01-s1")?.attempts[1]?.model).toBe("restored-provider/new-subscription");
    expect(records.find(record => record.id === "compress")?.model).toBe("openai/new-writer");
    expect(records.find(record => record.id === "compress")?.thinking).toBe("low");
  }, 30_000);

  test("a brainstorm pause keeps talking with --chat-more and plans once the user starts planning", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    const started = await finished(["new", "One site on localhost", "--brainstorm"], cwd);
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("--chat-more");
    const run = /^Run folder: (.+)$/m.exec(started.stdout)![1]!;
    expect(JSON.parse((await finished(["status", run, "--json"], cwd)).stdout)).toMatchObject({ status: "awaiting-answers", brainstorm: true });

    const more = await finished(["run", run, "--answers", "Only my laptop.", "--chat-more"], cwd);
    expect(more.code).toBe(0);
    const talked = await readFile(join(run, "intent.md"), "utf8");
    expect(talked).toContain("## From the user, brainstorm 1\n\nOnly my laptop.\n");
    expect(talked).toContain("## Brainstorm round 2\n\n### Playback\n");
    expect(talked).toContain("   - Options: Must work offline | Online is fine");
    expect(JSON.parse((await finished(["status", run, "--json"], cwd)).stdout)).toMatchObject({ status: "awaiting-answers" });

    const done = await finished(["run", run, "--answers", "Online is fine."], cwd);
    expect(done.code).toBe(0);
    expect(done.stdout).toContain("Spec: ");
    expect(await readFile(join(run, "intent.md"), "utf8")).toEndWith("## Brainstorm round 2\n\n" + talked.split("## Brainstorm round 2\n\n")[1] + "\n## From the user\n\nOnline is fine.\n");
  }, 30_000);

  test("--chat-more is refused for a run that was not started with --brainstorm", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    const started = await finished(["new", "One site on localhost"], cwd);
    const run = /^Run folder: (.+)$/m.exec(started.stdout)![1]!;
    const refused = await finished(["run", run, "--answers", "Only my laptop.", "--chat-more"], cwd);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("--brainstorm");
    expect(await readFile(join(run, "intent.md"), "utf8")).not.toContain("From the user");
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
      expect(text).not.toContain("uberllm/");
    }
    const status = JSON.parse(statusOut.stdout);
    expect(status).toMatchObject({ status: "completed", backend: "omp", model: "anthropic/claude-opus-5-5" });
    const records = (await callRecords(new RunFolder(run))).filter(record => record.kind !== "probe");
    expect(new Set(records.filter(record => record.kind === "un-mutate").map(record => record.model))).toEqual(new Set([UNMUTATE_MODEL]));
    // Changing the default mid-run does not switch the stages the saved model runs.
    expect(new Set(records.filter(record => record.kind !== "un-mutate").map(record => record.model))).toEqual(new Set(["anthropic/claude-opus-5-5"]));
    await rm(join(agentDir, "config.yml"));
  }, 30_000);

  test("a quota-paused run rejects locked stage edits and resumes on a new upcoming-stage model", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "bruteforce-spec-cli-"));
    const quotaFixtures = await writeFixtures({
      "r01-s1.1.md": "",
      "r01-s1.1.json": JSON.stringify({ exitCode: 1, stderr: "insufficient_quota: usage_limit_reached" }),
    });
    const paused = await finished(["new", "One site on localhost", "--no-ask", "--max-rounds", "1", "--thinking", "low", "--json"], cwd, quotaFixtures);
    expect(paused.stdout).toContain('"event":"paused"');
    const created: unknown = JSON.parse(paused.stdout.split("\n").find(line => line.includes('"event":"created"'))!);
    const run = created && typeof created === "object" && "run" in created && typeof created.run === "string" ? created.run : "";
    expect(run).not.toBe("");
    const status = JSON.parse((await finished(["status", run, "--json"], cwd, quotaFixtures)).stdout);
    expect(status).toMatchObject({ status: "paused", pause: { reason: "quota", callId: "r01-s1" } });
    const folder = new RunFolder(run);
    expect((await folder.loadState()).calls.finished).toContain("r01-s2");

    const rejected = await finished(["run", run, "--stage-models=judges=openai/locked-model"], cwd, quotaFixtures);
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toMatch(/locked/);

    const recovered = await finished(["run", run, "--stage-models=write=openai/gpt-recovered", "--json"], cwd, quotaFixtures);
    expect(recovered.code).toBe(0);
    expect(recovered.stdout).toContain('"event":"completed"');
    const records = await callRecords(folder);
    expect(records.find(record => record.id === "r01-s2")?.attempts).toHaveLength(1);
    expect(records.find(record => record.id === "r01-s1")?.attempts).toHaveLength(2);
    expect(records.find(record => record.id === "compress")?.model).toBe("openai/gpt-recovered");
    expect(records.find(record => record.id === "coverage")?.model).toBe("openai/gpt-recovered");
  }, 30_000);
});
