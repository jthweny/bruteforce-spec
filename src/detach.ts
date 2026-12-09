import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface Detached { stdout: string; log: string; exited: boolean }

/**
 * Starts this same CLI (`node dist/cli.js` or `bun src/cli.ts`) as a detached
 * process with `args`, and returns once its stdout satisfies `ready`, it exits,
 * or 30 s pass (MCP clients such as Codex give a tool call 60 s). The run outlives
 * the caller; its output goes to a log folder.
 */
export async function detach(args: string[], cwd: string, ready: (stdout: string) => boolean): Promise<Detached> {
  const log = await mkdtemp(join(tmpdir(), "bruteforce-spec-run-"));
  const out = openSync(join(log, "stdout"), "w", 0o600);
  const err = openSync(join(log, "stderr"), "w", 0o600);
  let exited = false;
  try {
    const child = spawn(process.execPath, [process.argv[1]!, ...args], { cwd, detached: true, stdio: ["ignore", out, err] });
    child.on("exit", () => { exited = true; });
    child.on("error", () => { exited = true; });
    child.unref();
  } finally { closeSync(out); closeSync(err); }
  const stdout = () => readFile(join(log, "stdout"), "utf8");
  for (let waited = 0; waited < 30_000; waited += 100) {
    const text = await stdout();
    if (ready(text)) return { stdout: text, log, exited };
    if (exited) return { stdout: `${text}${await readFile(join(log, "stderr"), "utf8")}`, log, exited };
    await sleep(100);
  }
  return { stdout: await stdout(), log, exited };
}

/** The JSON event lines a `--json` run printed so far. */
export function jsonEvents(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) events.push(Object.fromEntries(Object.entries(value)));
    } catch { /* a partial line; the next read has it whole */ }
  }
  return events;
}

export type DetachedRun = { ok: true; run: string; log: string } | { ok: false; error: string; log: string };

/**
 * Starts `bruteforce-spec new` or `bruteforce-spec run` in the background and returns as soon as it has a run folder.
 * `args` are the command's own arguments; --detach and --json are handled here. `runFolder` is the
 * folder a `run` resumes, reported as running when the child is still waiting out a rate limit.
 */
export async function startDetached(command: "new" | "run" | "loop", args: string[], cwd: string, runFolder?: string): Promise<DetachedRun> {
  // Transport flags must precede the idea's `--`: user text may literally be "--detach" or "--json".
  const marker = args.indexOf("--");
  const flags = marker === -1 ? args : args.slice(0, marker);
  const operands = marker === -1 ? [] : args.slice(marker);
  const child = await detach([command, "--json", ...flags.filter(arg => arg !== "--detach" && arg !== "--json"), ...operands], cwd,
    stdout => jsonEvents(stdout).some(event => typeof event.run === "string" || event.event === "failed"));
  const events = jsonEvents(child.stdout);
  // A resume names its folder up front; if it is still waiting out a rate limit, it is running all the same.
  const run = events.find(event => typeof event.run === "string")?.run ?? (runFolder && !child.exited ? resolve(cwd, runFolder) : undefined);
  const failed = events.find(event => event.event === "failed");
  if (typeof run === "string" && !(failed && child.exited)) return { ok: true, run, log: child.log };
  const error = typeof failed?.error === "string" ? failed.error : child.stdout.trim() || "The background run exited without a run folder.";
  return { ok: false, error, log: child.log };
}
