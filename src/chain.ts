import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startDetached, type DetachedRun } from "./detach.ts";
import { runSummary } from "./runs.ts";
import { RunFolder, type RunStatus } from "./store.ts";

/**
 * A sequence: mode cards in the order they run. Each step is an ordinary run of its own, started when the step
 * before it has completed, and handed that step's results. The sequence lives beside the runs it starts.
 */
export const CHAINS_DIR = ".sequences";
const FILE = "sequence.json";

/** One slot as the dashboard sends it: the CLI arguments of `bruteforce-spec new`, already validated. */
export type ChainStepInput = {
  /** The mode card's name, shown in the sequence. */
  label: string;
  /** The mode card's id, so the dashboard can reopen the slot's settings. */
  mode: string;
  /** Flags of `bruteforce-spec new` for this step, without the idea. */
  args: string[];
  idea: string;
  /** Build the spec written by an earlier step (--spec-from) instead of planning a new one from it. */
  buildsPreviousSpec?: boolean;
};
export type ChainStepStatus = "pending" | "running" | "waiting" | "completed" | "failed" | "stopped";
export type ChainStep = ChainStepInput & {
  status: ChainStepStatus;
  /** Folder name of the run this step started, under the sequence's `out`. */
  run?: string;
  error?: string;
};
export type ChainStatus = "running" | "waiting" | "completed" | "failed" | "stopped";
export type Chain = {
  id: string;
  name: string;
  createdAt: string;
  cwd: string;
  out: string;
  status: ChainStatus;
  steps: ChainStep[];
  /** The process walking the steps, while one is. */
  pid?: number;
};

export const chainDir = (out: string, id: string): string => join(out, CHAINS_DIR, id);

async function save(dir: string, chain: Chain): Promise<void> {
  const temporary = join(dir, `${FILE}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(chain, null, 2)}\n`, "utf8");
  await rename(temporary, join(dir, FILE));
}

export async function loadChain(dir: string): Promise<Chain> {
  const chain: Chain = JSON.parse(await readFile(join(dir, FILE), "utf8"));
  return chain;
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A sequence whose walker died mid-step reads as stopped, the way a run without its lock does. */
function settled(chain: Chain): Chain {
  if ((chain.status === "running" || chain.status === "waiting") && !alive(chain.pid)) {
    const { pid: _pid, ...rest } = chain;
    return { ...rest, status: "stopped" };
  }
  return chain;
}

export async function listChains(out: string): Promise<Chain[]> {
  const names = await readdir(join(out, CHAINS_DIR)).catch(() => [] as string[]);
  const chains = await Promise.all(names.map(name => loadChain(chainDir(out, name)).then(settled).catch(() => undefined)));
  return chains.filter((chain): chain is Chain => chain !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function readChain(out: string, id: string): Promise<Chain | undefined> {
  if (!id || id.startsWith(".") || id.includes("/") || id.includes("\\")) return undefined;
  return loadChain(chainDir(out, id)).then(settled).catch(() => undefined);
}

export async function createChain(out: string, cwd: string, name: string, steps: ChainStepInput[], now = new Date()): Promise<Chain> {
  if (steps.length < 2) throw new Error("A sequence needs at least two steps; start a single step as an ordinary run.");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "sequence";
  const chain: Chain = {
    id: `${stamp}-${slug}`, name: name.trim() || steps.map(step => step.label).join(" → "), createdAt: now.toISOString(), cwd, out, status: "stopped",
    steps: steps.map(step => ({ ...step, status: "pending" })),
  };
  const dir = chainDir(out, chain.id);
  await mkdir(dir, { recursive: true });
  await save(dir, chain);
  return chain;
}

/** What a finished step hands on: its research report and its spec, whichever it wrote. */
async function outputs(out: string, step: ChainStep): Promise<{ research?: string; spec?: string }> {
  if (!step.run || step.status !== "completed") return {};
  const folder = new RunFolder(join(out, step.run));
  const [research, spec] = await Promise.all([folder.exists("research-report.md"), folder.exists("spec.md")]);
  return { ...(research ? { research: folder.file("research-report.md") } : {}), ...(spec ? { spec: folder.file("spec.md") } : {}) };
}

/**
 * The arguments a step starts with: its own, plus what the steps before it produced. A step that builds the
 * previous spec takes the latest one as --spec-from; every other result is passed as a context file.
 */
export async function stepArgs(chain: Chain, index: number): Promise<string[]> {
  const step = chain.steps[index]!;
  const earlier = await Promise.all(chain.steps.slice(0, index).map(item => outputs(chain.out, item)));
  const specFrom = step.buildsPreviousSpec ? earlier.findLast(item => item.spec)?.spec : undefined;
  const handed = earlier.flatMap(item => [item.research, item.spec]).filter((path): path is string => path !== undefined && path !== specFrom);
  const own = step.args.find(arg => arg.startsWith("--context="))?.slice("--context=".length).split(",").filter(Boolean) ?? [];
  const context = [...new Set([...own, ...handed])];
  return [
    ...step.args.filter(arg => !arg.startsWith("--context=") && !arg.startsWith("--spec-from=") && !arg.startsWith("--out")),
    ...(context.length ? [`--context=${context.join(",")}`] : []),
    ...(specFrom ? [`--spec-from=${specFrom}`] : []),
    "--out", chain.out, "--", step.idea,
  ];
}

export type ChainDeps = {
  start?: (command: "new" | "run", args: string[], cwd: string, runFolder?: string) => Promise<DetachedRun>;
  status?: (runDir: string) => Promise<RunStatus>;
  /** Milliseconds between looks at the running step. */
  pollMs?: number;
  log?: (line: string) => void;
};

const STEP_STATUS: Readonly<Record<RunStatus, ChainStepStatus>> = {
  created: "running", running: "running", "awaiting-answers": "waiting", paused: "waiting", completed: "completed", failed: "failed", stopped: "stopped",
};

/**
 * Walks the sequence from its first unfinished step: starts (or resumes) that step's run, waits for it, then moves
 * on. A step waiting for the user's answers keeps the sequence waiting; a failed or stopped step ends the walk, and
 * running the sequence again resumes that step. A `stop` file in the sequence folder stops the current run and the walk.
 */
export async function runChain(dir: string, deps: ChainDeps = {}): Promise<Chain> {
  const start = deps.start ?? startDetached;
  const statusOf = deps.status ?? (async (runDir: string) => (await runSummary(new RunFolder(runDir))).status);
  const pollMs = deps.pollMs ?? 3000;
  const log = deps.log ?? (() => {});
  let chain = await loadChain(dir);
  if (alive(chain.pid) && chain.pid !== process.pid) throw new Error(`This sequence is already running (process ${chain.pid}).`);
  await rm(join(dir, "stop"), { force: true });
  const update = async (change: (current: Chain) => void): Promise<void> => { change(chain); await save(dir, chain); };
  const stopAsked = (): Promise<boolean> => readFile(join(dir, "stop")).then(() => true, () => false);
  await update(current => { current.status = "running"; current.pid = process.pid; });
  const end = async (status: ChainStatus): Promise<Chain> => {
    await update(current => { current.status = status; delete current.pid; });
    return chain;
  };
  for (const [index, step] of chain.steps.entries()) {
    if (step.status === "completed") continue;
    const label = `Step ${index + 1} of ${chain.steps.length} (${step.label})`;
    let runDir = step.run ? join(chain.out, step.run) : undefined;
    const before = runDir ? await statusOf(runDir).catch(() => undefined) : undefined;
    if (!runDir || before === undefined) {
      const started = await start("new", await stepArgs(chain, index), chain.cwd);
      if (!started.ok) {
        await update(current => { current.steps[index]!.status = "failed"; current.steps[index]!.error = started.error; });
        log(`${label} did not start: ${started.error}`);
        return end("failed");
      }
      runDir = started.run;
      await update(current => { const item = current.steps[index]!; item.run = basename(started.run); item.status = "running"; delete item.error; });
      log(`${label} started: ${started.run}`);
    } else if (before === "failed" || before === "stopped") {
      const resumed = await start("run", [runDir], chain.cwd, runDir);
      if (!resumed.ok) {
        await update(current => { current.steps[index]!.status = "failed"; current.steps[index]!.error = resumed.error; });
        return end("failed");
      }
      await update(current => { const item = current.steps[index]!; item.status = "running"; delete item.error; });
      log(`${label} resumed.`);
    }
    for (;;) {
      if (await stopAsked()) {
        await new RunFolder(runDir).requestStop().catch(() => {});
        await update(current => { current.steps[index]!.status = "stopped"; });
        log(`${label} stopped on request.`);
        return end("stopped");
      }
      const now = STEP_STATUS[await statusOf(runDir)];
      if (now !== chain.steps[index]!.status || (now === "waiting") !== (chain.status === "waiting")) {
        await update(current => { current.steps[index]!.status = now; current.status = now === "waiting" ? "waiting" : "running"; });
        if (now === "waiting") log(`${label} is waiting for you in its run.`);
      }
      if (now === "completed") { log(`${label} completed.`); break; }
      if (now === "failed" || now === "stopped") {
        log(`${label} ${now}; the sequence stops here. Run it again to resume this step.`);
        return end(now);
      }
      await sleep(pollMs);
    }
  }
  return end("completed");
}

export async function requestChainStop(dir: string): Promise<void> {
  await writeFile(join(dir, "stop"), `${new Date().toISOString()}\n`);
}
