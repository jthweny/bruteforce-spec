import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelBackend, ModelOutput, ModelRequest, ModelStart, ModelStream } from "../contracts.ts";
import { execute, field, jsonLines, jsonObject, lineSplitter, validateTimeout, withScratch } from "./process.ts";

/**
 * Pure: the Claude Code argv for one call (claude 2.1+ headless mode).
 * --safe-mode skips CLAUDE.md, skills, plugins, hooks, MCP and memory but keeps the
 * normal login; --tools "" removes every built-in tool. The prompt goes on stdin.
 * stream-json with partial messages prints thinking and text deltas as NDJSON while the model writes.
 */
export function claudeCommand(executable: string, request: ModelRequest): string[] {
  const tools = request.tools === "web"
    ? ["--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch"]
    : request.tools === "edit"
      ? ["--tools", "Read,Edit", "--allowedTools", "Read,Edit"]
      : request.tools === "scan"
        ? ["--tools", "Read,Glob,Grep", "--allowedTools", "Read,Glob,Grep"]
        : request.tools === "build"
          ? ["--tools", "Read,Write,Edit,Glob,Grep", "--allowedTools", "Read,Write,Edit,Glob,Grep"]
          : ["--tools", ""];
  return [executable, "-p", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--effort", request.thinking, "--system-prompt", request.system,
    ...tools,
    // The captured site sits outside the worktree; without this the agent's Read, Glob and Grep cannot reach it.
    ...(request.tools === "build" && request.referenceDir ? ["--add-dir", request.referenceDir] : []),
    ...(request.model ? ["--model", request.model] : [])];
}

/** Feeds `onStream` the thinking and text deltas of `--output-format stream-json`, with a break after each thinking block. */
export function claudeStream(onStream: ModelStream): { push(text: string): void; end(): void } {
  let inThinking = false;
  return lineSplitter(line => {
    const message = jsonObject(line);
    if (message?.type !== "stream_event") return;
    const event = field(message, "event"), type = field(event, "type");
    if (type === "content_block_stop" && inThinking) { inThinking = false; onStream({ kind: "thinking", text: "\n\n" }); }
    if (type !== "content_block_delta") return;
    const delta = field(event, "delta"), deltaType = field(delta, "type");
    const thinking = field(delta, "thinking"), text = field(delta, "text");
    if (deltaType === "thinking_delta" && typeof thinking === "string") { inThinking = true; onStream({ kind: "thinking", text: thinking }); }
    else if (deltaType === "text_delta" && typeof text === "string") onStream({ kind: "text", text });
  });
}

/**
 * Pure: the answer in claude's output: the last result message, from stream-json NDJSON
 * or from `--output-format json` (one result object, or an array of messages ending in one).
 */
const CLAUDE_WEB_TOOLS: Record<string, true> = { WebSearch: true, WebFetch: true };

export function claudeResult(stdout: string): { text: string; error?: string; webRequests?: number } {
  let items: unknown[];
  try {
    const data: unknown = JSON.parse(stdout);
    items = Array.isArray(data) ? data : [data];
  } catch { items = jsonLines(stdout); }
  let webRequests = 0;
  for (const item of items) {
    if (field(item, "type") !== "assistant") continue;
    const content = field(field(item, "message"), "content");
    for (const block of Array.isArray(content) ? content : []) {
      const name = field(block, "name");
      if (field(block, "type") === "tool_use" && typeof name === "string" && Object.hasOwn(CLAUDE_WEB_TOOLS, name)) webRequests++;
    }
  }
  if (webRequests === 0) {
    for (const item of items) {
      if (field(item, "type") !== "stream_event") continue;
      const event = field(item, "event");
      if (field(event, "type") !== "content_block_start") continue;
      const block = field(event, "content_block");
      const name = field(block, "name");
      if (field(block, "type") === "tool_use" && typeof name === "string" && Object.hasOwn(CLAUDE_WEB_TOOLS, name)) webRequests++;
    }
  }
  const web = webRequests ? { webRequests } : {};
  if (!items.length) return { text: "", error: `claude printed no JSON result: ${stdout.trim().slice(-500)}`, ...web };
  const result = items.findLast((item): item is Record<string, unknown> => field(item, "type") === "result");
  if (!result) return { text: "", error: "claude printed no result message.", ...web };
  const text = typeof result.result === "string" ? result.result : "";
  if (result.is_error === true || result.subtype !== "success") return { text: "", error: `claude ${String(result.subtype)}: ${text || JSON.stringify(result.errors ?? "")}`, ...web };
  return { text, ...web };
}

export class ClaudeModel implements ModelBackend {
  constructor(private executable = "claude", private env: NodeJS.ProcessEnv = process.env) {}
  /** Claude Code's chosen model: ANTHROPIC_MODEL, else `model` in its user settings.json (`/model` writes it). */
  async defaultModel(): Promise<string | undefined> {
    if (this.env.ANTHROPIC_MODEL?.trim()) return this.env.ANTHROPIC_MODEL.trim();
    const file = join(this.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
    let settings: unknown;
    try { settings = JSON.parse(await readFile(file, "utf8")); } catch { return undefined; }
    const model = settings && typeof settings === "object" && "model" in settings ? settings.model : undefined;
    return typeof model === "string" && model.trim() ? model.trim() : undefined;
  }
  async callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput> {
    validateTimeout(request.timeoutMs);
    return withScratch(async (_root, scratchCwd) => {
      const cwd = (request.tools === "edit" || request.tools === "scan" || request.tools === "build") && request.workDir ? request.workDir : scratchCwd;
      const command = claudeCommand(this.executable, request);
      await onStart?.(command, cwd);
      const stream = onStream && claudeStream(onStream);
      const output = await execute(command, cwd, { ...process.env, NO_COLOR: "1" }, request, stream?.push);
      stream?.end();
      // Partial NDJSON is no answer.
      if (output.timedOut) return { ...output, text: "" };
      const result = claudeResult(output.text);
      if (result.error) return { ...output, text: "", exitCode: output.exitCode || 1, stderr: `${output.stderr}\n${result.error}`.trim(), ...(request.tools === "web" ? { webRequests: result.webRequests ?? 0 } : {}) };
      return { ...output, text: result.text, ...(request.tools === "web" ? { webRequests: result.webRequests ?? 0 } : {}) };
    });
  }
}
