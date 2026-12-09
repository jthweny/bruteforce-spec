import { appendFile, link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Thinking } from "./contracts.ts";
import type { Settings } from "./settings.ts";

export type RunStatus = "created" | "awaiting-answers" | "running" | "stopped" | "paused" | "failed" | "completed";
export type Stage = "context-scan" | "deep-scan" | "un-mutate" | "memory" | "intent" | "blind-seeds" | "first-judge" | "loopback" | "web-research" | "angle-check" | "challenge-rounds" | "drift-check" | "compress" | "coverage-check" | "fresh-review" | "propose" | "build" | "verify" | "done";
/** One "keep going" request on a run: optional feedback from the user, and the round it was given after. */
export type RunPause = {
  reason: "quota";
  provider: string;
  model?: string;
  callId: string;
  message: string;
  resetsAt?: string;
  at: string;
};
export interface FollowUp {
  n: number;
  /** The user's words, saved verbatim; absent when the user only asked for more rounds. */
  text?: string;
  /** Extra challenge rounds this follow-up allowed past the round cap (0 when none were added). */
  rounds: number;
  /** The last challenge round run before this follow-up; rounds after it start a fresh quiet streak. */
  afterRound: number;
  /** The finishing pass that comes after this follow-up's rounds (1 for the first spec). */
  pass: number;
  at: string;
}


export interface RunState {
  version: 1;
  id: string;
  createdAt: string;
  shortName: string;
  idea: { kind: "file" | "text"; source?: string };
  context: { name: string; file: string }[];
  /** Repository folder where the run was started, used by --auto-scan if enabled. */
  sourceDir?: string;
  settings: Settings;
  status: RunStatus;
  pause?: RunPause;
  stage: Stage;
  round: number;
  quietRounds: number;
  championVersion: number;
  championSource?: string;
  championChanges: number;
  thinking: Record<string, Thinking>;
  calls: { started: string[]; finished: string[]; failed: string[] };
  parallel: number;
  /** Rate-limit deadline per provider, so a resume does not retry inside that provider's window. */
  cooldowns?: Record<string, number>;
  /**
   * Models that still thought too little after being told the shortfall, with the most tokens they reached.
   * --min-thinking-tokens is no longer held against them in this run, so their calls are not repeated for it.
   */
  minThinkingDropped?: Record<string, number>;
  /** Provider cooldown, and failed effect sets that have been superseded by a safe replay. */
  retryOnResume: string[];
  written: { champion: number; spec: number; answers: boolean; memoryAnswers?: boolean; effects: string[] };
  lastDecision?: string;
  activeMs: number;
  report?: string;
  error?: string;
  /** Follow-ups in order; absent on runs that never had one. */
  followUps?: FollowUp[];
  /** Which finishing pass (compress, coverage, review) this run is on; a follow-up after the spec starts the next. Absent means 1. */
  pass?: number;
  /** Saved spec plan report before proposal review or build, keyed by pass. */
  specPlan?: { pass: number; report: string };
  /** Summary of proposal approval & calibration when --propose ran. */
  proposalSummary?: {
    total: number;
    approved: string[];
    rejected: string[];
    deferred: string[];
    autoApproved?: boolean;
    shadowMatch?: { matched: number; total: number };
  };
  /** Summary of worktree implementation & verification when --build ran. */
  buildSummary?: {
    slicesTotal: number;
    mergedCount: number;
    verified: boolean;
    appliedToRepo: boolean;
    commit?: string;
    branch?: string;
    rolledBack?: boolean;
  };
  /** Summary of owner preference memory injection, contradiction handling, and curation for this run. */
  memorySummary?: {
    selectionMode: "categories" | "search" | "all";
    injectedCount: number;
    contradictionsFound: number;
    suppressedCount: number;
    reviewMode: "manual" | "auto";
    curatedOpsCount?: number;
    proposalId?: string;
  };
  /** Post-run "Never again" feedback & memory diff review tracking. */
  neverAgain?: {
    asked: boolean;
    status: "pending" | "proposed" | "approved" | "dismissed";
    proposalId?: string;
    feedback?: string;
  };
}

export const APPEND_ONLY = ["notes.md", "deviations.md", "decisions.md", "rejected.md"] as const;
const HEADERS: Record<(typeof APPEND_ONLY)[number], string> = {
  "notes.md": "# Notes\n\nOne line per addition or dispute. A note is active until an entry in rejected.md names it.\n\n",
  "deviations.md": "# Deviations\n\nEvery proposed change to the idea, with the approach that proposed it. A deviation is accepted while its approach is the champion.\n\n",
  "decisions.md": "# Decisions\n\nEvery judge decision and angle check, in order.\n\n",
  "rejected.md": "# Rejected\n\nOne line per rejected approach, angle or note, with the reason.\n\n",
};

/** Files that only dedicated code paths may write. */
const GUARDED = new Set(["champion.md", "spec.md", "state.json", ...APPEND_ONLY]);

export class RunningError extends Error {}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

let lockNonce = 0;

export class RunFolder {
  private appendCache = new Map<string, string>();
  private writes = 0;
  private stateWrite: Promise<void> = Promise.resolve();
  constructor(readonly dir: string) {}

  file(name: string): string { return join(this.dir, name); }

  async exists(name: string): Promise<boolean> {
    try { await stat(this.file(name)); return true; }
    catch (error) { if (isMissing(error)) return false; throw error; }
  }

  read(name: string): Promise<string> { return readFile(this.file(name), "utf8"); }

  async readOptional(name: string): Promise<string | undefined> {
    try { return await this.read(name); }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
  }

  private async replace(name: string, text: string): Promise<void> {
    const target = this.file(name);
    const temporary = `${target}.${process.pid}.${++this.writes}.tmp`;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temporary, text);
    await rename(temporary, target);
  }

  /** Atomic overwrite for files outside the protected set (call records, report). */
  async write(name: string, text: string): Promise<void> {
    if (GUARDED.has(name)) throw new Error(`${name} has a dedicated writer.`);
    await this.replace(name, text);
  }

  /** Plain append for files outside the protected set, like a call's streamed live files. Creates the file. */
  async appendText(name: string, text: string): Promise<void> {
    if (GUARDED.has(name)) throw new Error(`${name} has a dedicated writer.`);
    await appendFile(this.file(name), text);
  }

  /** Atomic create-once write. Returns false if the file already exists. */
  async writeOnce(name: string, text: string): Promise<boolean> {
    if (GUARDED.has(name)) throw new Error(`${name} has a dedicated writer.`);
    const target = this.file(name);
    if (await this.exists(name)) return false;
    const temporary = `${target}.${process.pid}.${++this.writes}.tmp`;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temporary, text);
    try { await link(temporary, target); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    finally { await rm(temporary, { force: true }); }
  }

  /** The single writer for champion.md: Pipeline.installChampion after a won vote, and Pipeline.mergeRound after a round. */
  writeChampionFile(text: string): Promise<void> { return this.replace("champion.md", text); }
  /** The single writer for spec.md. */
  writeSpecFile(text: string): Promise<void> { return this.replace("spec.md", text); }

  async createLogs(): Promise<void> {
    for (const name of APPEND_ONLY) await writeFile(this.file(name), HEADERS[name], { flag: "wx" });
  }

  /** Appends one entry unless the exact entry is already present (resume replays entries). */
  async append(name: (typeof APPEND_ONLY)[number], entry: string): Promise<void> {
    let text = this.appendCache.get(name);
    if (text === undefined) {
      text = await this.read(name);
      this.appendCache.set(name, text);
    }
    const block = entry.endsWith("\n") ? entry : `${entry}\n`;
    if (text.startsWith(block) || text.includes(`\n${block}`)) return;
    const addition = text.endsWith("\n") || text === "" ? block : `\n${block}`;
    await appendFile(this.file(name), addition);
    this.appendCache.set(name, text + addition);
  }

  async loadState(): Promise<RunState> {
    const text = await this.readOptional("state.json");
    if (!text) throw new Error(`${this.dir} is not a run folder: state.json is missing.`);
    return JSON.parse(text) as RunState;
  }

  /** Saves are chained, so concurrent calls land in the order they were made. */
  saveState(state: RunState): Promise<void> {
    this.stateWrite = this.stateWrite.catch(() => {}).then(() => this.replace("state.json", `${JSON.stringify(state, null, 2)}\n`));
    return this.stateWrite;
  }

  async lock(): Promise<void> {
    const lockPath = this.file("run.lock");
    for (let attempt = 0; attempt < 4; attempt++) {
      const temp = `${lockPath}.${process.pid}.${++lockNonce}.tmp`;
      await writeFile(temp, String(process.pid), { flag: "wx" });
      let linked = false;
      try {
        await link(temp, lockPath);
        linked = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        await rm(temp, { force: true });
      }
      if (linked) return;

      // Inspect the existing lock's inode and PID from the same open file descriptor so they match.
      let before: { dev: number; ino: number };
      let text: string;
      try {
        const handle = await open(lockPath, "r");
        try {
          const info = await handle.stat();
          before = { dev: info.dev, ino: info.ino };
          text = await handle.readFile("utf8");
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }

      const pid = Number(text);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
        throw new RunningError(`This run is already running (process ${pid}).`);
      }

      // Re-verify the lock inode hasn't changed before moving the stale lock aside to unlink it.
      let current: { dev: number; ino: number };
      try {
        const info = await stat(lockPath);
        current = { dev: info.dev, ino: info.ino };
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      if (current.dev !== before.dev || current.ino !== before.ino) continue;

      const stale = `${lockPath}.stale.${process.pid}.${++lockNonce}`;
      try {
        await rename(lockPath, stale);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      try {
        const moved = await stat(stale);
        if (moved.dev !== before.dev || moved.ino !== before.ino) {
          // Another process replaced run.lock between stat and rename; put its live lock back.
          await link(stale, lockPath).catch(() => {});
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      } finally {
        await rm(stale, { force: true });
      }
    }
    throw new RunningError("Could not take the run lock.");
  }

  async unlock(): Promise<void> {
    const pid = Number(await this.readOptional("run.lock"));
    if (pid === process.pid) await rm(this.file("run.lock"), { force: true });
  }

  async lockHolder(): Promise<number | undefined> {
    const pid = Number(await this.readOptional("run.lock"));
    return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : undefined;
  }

  stopRequested(): Promise<boolean> { return this.exists("stop"); }
  requestStop(): Promise<void> { return writeFile(this.file("stop"), `${new Date().toISOString()}\n`); }
  clearStop(): Promise<void> { return rm(this.file("stop"), { force: true }); }
}
