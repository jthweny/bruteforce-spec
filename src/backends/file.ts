import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import type { ModelBackend, ModelChunk, ModelOutput, ModelRequest, ModelStart, ModelStream } from "../contracts.ts";
import { exists, validateTimeout } from "./process.ts";

interface FixtureOptions { stderr?: string; exitCode?: number; delayMs?: number; webRequests?: number }

/** Splits text into about eight pieces, on code points so no piece ends in half a character. */
function pieces(text: string, kind: ModelChunk["kind"]): ModelChunk[] {
  const characters = Array.from(text);
  const size = Math.max(1, Math.ceil(characters.length / 8));
  const chunks: ModelChunk[] = [];
  for (let at = 0; at < characters.length; at += size) chunks.push({ kind, text: characters.slice(at, at + size).join("") });
  return chunks;
}

/**
 * The fake model: answers every call from files (`<id>.<attempt>.md`, `<id>.md` or `<kind>.md`).
 * It streams like a real backend: a sibling `<same name>.thinking.md` as thinking, then the answer,
 * spread across the sidecar's delayMs.
 */
export class FileModel implements ModelBackend {
  constructor(private directory: string) { this.directory = resolve(directory); }
  async callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput> {
    validateTimeout(request.timeoutMs);
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(request.id) || request.id.includes("..")) throw new Error("Invalid fixture id");
    let path = "";
    for (const name of [`${request.id}.${request.attempt}.md`, `${request.id}.md`, `${request.kind}.md`]) {
      if (await exists(join(this.directory, name))) { path = join(this.directory, name); break; }
    }
    if (!path && request.kind === "probe") { onStream?.({ kind: "text", text: "ready" }); return { text: "ready", stderr: "", command: ["file-model", "probe"], exitCode: 0, timedOut: false }; }
    if (!path) throw new Error(`No model fixture for ${request.id} (${request.kind})`);
    const optionsPath = `${path.slice(0, -3)}.json`;
    const options: FixtureOptions = await exists(optionsPath) ? JSON.parse(await readFile(optionsPath, "utf8")) : {};
    if (!options || typeof options !== "object" || (options.stderr !== undefined && typeof options.stderr !== "string")
      || (options.exitCode !== undefined && !Number.isInteger(options.exitCode))
      || (options.delayMs !== undefined && (!Number.isSafeInteger(options.delayMs) || options.delayMs < 0))
      || (options.webRequests !== undefined && (!Number.isSafeInteger(options.webRequests) || options.webRequests < 0))) throw new Error("Invalid model fixture sidecar");
    await onStart?.(["file-model", path], this.directory);
    const delayMs = options.delayMs ?? 0;
    const timedOut = delayMs >= request.timeoutMs;
    const end = Math.min(delayMs, request.timeoutMs), started = Date.now();
    if (onStream) {
      const thinkingPath = `${path.slice(0, -3)}.thinking.md`;
      const chunks = [...pieces(await exists(thinkingPath) ? await readFile(thinkingPath, "utf8") : "", "thinking"), ...pieces(await readFile(path, "utf8"), "text")];
      for (const [index, chunk] of chunks.entries()) {
        const at = delayMs * index / chunks.length;
        // A call that times out streams only what would have arrived before the timeout.
        if (delayMs && at >= end) break;
        if (at > Date.now() - started) await sleep(at - (Date.now() - started));
        onStream(chunk);
      }
    }
    if (end > Date.now() - started) await sleep(end - (Date.now() - started));
    const webRequests = options.webRequests ?? (request.minWebRequests ? request.minWebRequests : undefined);
    return { text: timedOut ? "" : await readFile(path, "utf8"), stderr: options.stderr ?? "", command: ["file-model", path],
      exitCode: timedOut ? 124 : options.exitCode ?? 0, timedOut, ...(webRequests !== undefined ? { webRequests } : {}) };
  }
}
