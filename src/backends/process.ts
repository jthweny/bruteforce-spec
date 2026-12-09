import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { startAwakeTimeout } from "../clock.ts";
import { withoutSiteMappingSecrets } from "../env.ts";
import type { ModelOutput, ModelRequest } from "../contracts.ts";

export async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
}

export function validateTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error("timeout must be positive integer ms");
}

/** Finds an executable on PATH, or returns undefined. Runs under Node and Bun. */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const path = join(dir, name);
    try { if (statSync(path).isFile()) { accessSync(path, constants.X_OK); return path; } }
    catch { /* not here */ }
  }
  return undefined;
}

/** A private temporary root with an empty `work` folder, removed after `use`. */
export async function withScratch<T>(use: (root: string, cwd: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "bruteforce-spec-model-"));
  try {
    const cwd = join(root, "work");
    await mkdir(cwd);
    return await use(root, cwd);
  } finally { await rm(root, { recursive: true, force: true }); }
}

/**
 * Feeds `onLine` each complete line of text that arrives in pieces; a partial line
 * waits for its rest, and `end` flushes a last line without a newline.
 */
export function lineSplitter(onLine: (line: string) => void): { push(text: string): void; end(): void } {
  let partial = "";
  return {
    push(text) {
      const lines = (partial + text).split("\n");
      partial = lines.pop()!;
      for (const line of lines) onLine(line);
    },
    end() { if (partial) onLine(partial); partial = ""; },
  };
}

/** The JSON objects in NDJSON output; blank, non-JSON and non-object lines are skipped. */
export function jsonLines(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const object = jsonObject(line);
    if (object) objects.push(object);
  }
  return objects;
}

/** One line of NDJSON as an object, or undefined when it is not one. */
export function jsonObject(line: string): Record<string, unknown> | undefined {
  if (!line.trim().startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** `value[key]` when `value` is an object, else undefined; for walking parsed JSON without casts at every step. */
export function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/**
 * Runs one agent CLI in its own process group with the prompt on stdin.
 * The whole group is killed on timeout and after exit, so no tool child survives.
 * `onStdout` sees stdout as it arrives, decoded so a character split across reads stays whole.
 */
export async function execute(command: string[], cwd: string, env: NodeJS.ProcessEnv, request: Pick<ModelRequest, "prompt" | "timeoutMs">, onStdout?: (text: string) => void): Promise<ModelOutput> {
  if (process.platform === "win32") throw new Error("bruteforce-spec's CLI backends need POSIX process groups");
  const { promise, resolve } = Promise.withResolvers<ModelOutput>();
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let timedOut = false;
  let failure: Error | undefined;
  const child = spawn(command[0]!, command.slice(1), { cwd, env: withoutSiteMappingSecrets(env), shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const timer = startAwakeTimeout(request.timeoutMs, () => {
    timedOut = true;
    if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { } }
  });
  const decoder = new TextDecoder();
  child.stdout.on("data", (chunk: Buffer) => {
    stdout.push(chunk);
    if (!onStdout) return;
    const text = decoder.decode(chunk, { stream: true });
    // A broken stream consumer must not lose the call: the buffered stdout still holds the answer.
    try { if (text) onStdout(text); } catch { }
  });
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.on("error", (error: Error) => { failure = error; });
  child.stdin.on("error", () => {});
  child.on("close", code => {
    const sleepInterrupted = timer.didSleep();
    timer.cancel();
    if (onStdout) { const rest = decoder.decode(); try { if (rest) onStdout(rest); } catch { } }
    if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {}
    if (failure) stderr.push(Buffer.from(`${failure.message}\n`));
    const text = Buffer.concat(stdout).toString("utf8");
    const exitCode = timedOut ? 124 : failure ? 127 : code ?? 1;
    resolve({
      text, stderr: Buffer.concat(stderr).toString("utf8"), command, exitCode, timedOut,
      ...(sleepInterrupted && (timedOut || exitCode !== 0 || !text.trim()) ? { sleepInterrupted: true } : {}),
    });
  });
  child.stdin.end(request.prompt);
  return await promise;
}
