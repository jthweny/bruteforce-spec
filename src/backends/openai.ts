import { startAwakeTimeout } from "../clock.ts";
import type { ModelBackend, ModelOutput, ModelRequest, ModelStart, ModelStream, Thinking } from "../contracts.ts";
import { field, jsonObject, lineSplitter, validateTimeout } from "./process.ts";
import { editAllowedFile, OPENAI_EDIT_TOOLS, readAllowedFile } from "../edit-tools.ts";
import { executeBuildToolCall, OPENAI_BUILD_TOOLS } from "../build-tools.ts";
import { listRepoFiles, OPENAI_SCAN_TOOLS, readRepoFile, searchRepoFiles } from "../scan-tools.ts";

export interface OpenAIConfig { baseUrl: string; apiKey?: string; model?: string }

/**
 * Endpoint settings from the environment. BRUTEFORCE_SPEC_OPENAI_* wins over the usual
 * OPENAI_* names; a local server (Ollama, vLLM) may need no key.
 */
export function openaiConfig(env: NodeJS.ProcessEnv = process.env): OpenAIConfig {
  const baseUrl = (env.BRUTEFORCE_SPEC_OPENAI_BASE_URL || env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const apiKey = env.BRUTEFORCE_SPEC_OPENAI_API_KEY || env.OPENAI_API_KEY;
  const model = env.BRUTEFORCE_SPEC_OPENAI_MODEL;
  return { baseUrl, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}) };
}

/** `reasoning_effort` has no "max" in the OpenAI API; xhigh is its highest level. */
const EFFORT: Record<Thinking, string> = { max: "xhigh", xhigh: "xhigh", high: "high", medium: "medium", low: "low" };

export interface OpenAIToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** Pure: the chat-completions request for one call. The key is never part of the returned command. */
export function openaiRequest(config: OpenAIConfig, request: ModelRequest): { url: string; headers: Record<string, string>; body: Record<string, unknown>; command: string[] } {
  const model = request.model ?? config.model;
  if (!model) throw new Error("The openai backend needs a model: pass --model or set BRUTEFORCE_SPEC_OPENAI_MODEL.");
  const url = `${config.baseUrl}/chat/completions`;
  const edit = request.tools === "edit" && Boolean(request.workDir && request.editFiles?.length);
  const scan = request.tools === "scan" && Boolean(request.workDir);
  const build = request.tools === "build" && Boolean(request.workDir);
  return {
    url,
    headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
    body: {
      model, reasoning_effort: EFFORT[request.thinking], stream: true,
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }],
      ...(edit ? { tools: OPENAI_EDIT_TOOLS } : build ? { tools: OPENAI_BUILD_TOOLS } : scan ? { tools: OPENAI_SCAN_TOOLS } : {}),
    },
    command: ["POST", url, `model=${model}`, `reasoning_effort=${EFFORT[request.thinking]}`],
  };
}

/**
 * Reads a chat-completions SSE stream fed in pieces. `delta.content` is the answer;
 * `delta.reasoning_content` (DeepSeek, vLLM) or `delta.reasoning` (OpenRouter, Ollama) is thinking.
 * Tool calls are assembled by index when present. The answer is complete once `[DONE]` or a finish_reason arrives.
 */
export function openaiStream(onStream?: ModelStream): { push(text: string): void; end(): void; result(): { text: string; toolCalls?: OpenAIToolCall[]; error?: string } } {
  let text = "", error: string | undefined, complete = false;
  const calls = new Map<number, OpenAIToolCall>();
  const lines = lineSplitter(line => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { complete = true; return; }
    const event = jsonObject(data);
    if (!event) return;
    if (event.error !== undefined) {
      const message = field(event.error, "message");
      error = typeof message === "string" ? message : JSON.stringify(event.error);
      return;
    }
    const choice: unknown = Array.isArray(event.choices) ? event.choices[0] : undefined;
    const delta = field(choice, "delta");
    const reasoning = field(delta, "reasoning_content") ?? field(delta, "reasoning"), content = field(delta, "content");
    if (typeof reasoning === "string" && reasoning) onStream?.({ kind: "thinking", text: reasoning });
    if (typeof content === "string" && content) { text += content; onStream?.({ kind: "text", text: content }); }
    const toolDeltas = field(delta, "tool_calls");
    if (Array.isArray(toolDeltas)) {
      for (const item of toolDeltas) {
        const index = typeof field(item, "index") === "number" ? field(item, "index") as number : calls.size;
        const entry = calls.get(index) ?? { id: "", name: "", arguments: "" };
        const id = field(item, "id");
        if (typeof id === "string" && id) entry.id = id;
        const fn = field(item, "function");
        const name = field(fn, "name"), args = field(fn, "arguments");
        if (typeof name === "string" && name) entry.name += name;
        if (typeof args === "string" && args) entry.arguments += args;
        calls.set(index, entry);
      }
    }
    if (typeof field(choice, "finish_reason") === "string") complete = true;
  });
  return {
    push: lines.push,
    end: lines.end,
    result: () => {
      if (error) return { text: "", error };
      if (!complete) return { text: "", error: "The endpoint's stream ended before the answer was complete." };
      const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc).filter(tc => tc.name);
      return toolCalls.length ? { text, toolCalls } : { text };
    },
  };
}

/** Decodes a response body piece by piece, so a character split across reads stays whole. */
async function readText(body: ReadableStream<Uint8Array>, onText: (text: string) => void): Promise<void> {
  const reader = body.getReader(), decoder = new TextDecoder();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) onText(decoder.decode(chunk.value, { stream: true }));
  onText(decoder.decode());
}

/** Executes one sandboxed read or edit tool call against `workDir`. Errors return as tool output so the model can retry. */
async function runEditTool(dir: string, allowed: readonly string[], call: OpenAIToolCall): Promise<string> {
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(call.arguments || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Tool arguments must be a JSON object.");
    parsed = raw as Record<string, unknown>;
  } catch (error) {
    return `Error: invalid JSON arguments: ${(error as Error).message}`;
  }
  try {
    if (call.name === "read") return await readAllowedFile(dir, allowed, String(parsed.path ?? ""));
    if (call.name === "edit") {
      return await editAllowedFile(dir, allowed, {
        path: String(parsed.path ?? ""),
        old_text: typeof parsed.old_text === "string" ? parsed.old_text : "",
        new_text: typeof parsed.new_text === "string" ? parsed.new_text : "",
      });
    }
    return `Error: unknown tool "${call.name}". Only read and edit are available.`;
  } catch (error) {
    return `Error: ${(error as Error).message}`;
  }
}

/** Executes one read-only repository scanner tool call against `workDir`. Errors return as tool output so the model can retry. */
async function runScanTool(dir: string, call: OpenAIToolCall): Promise<string> {
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(call.arguments || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Error: tool arguments must be a JSON object.";
    parsed = raw as Record<string, unknown>;
  } catch (error) {
    return `Error: invalid JSON arguments: ${(error as Error).message}`;
  }
  try {
    if (call.name === "list_files") {
      const path = typeof parsed.path === "string" ? parsed.path : undefined;
      const limit = typeof parsed.limit === "number" ? parsed.limit : undefined;
      const result = await listRepoFiles(dir, path, limit);
      return result.files.length ? `${result.files.join("\n")}${result.truncated ? "\n(truncated)" : ""}` : "(no files)";
    }
    if (call.name === "search_files") {
      if (typeof parsed.query !== "string") return "Error: query must be a string.";
      const path = typeof parsed.path === "string" ? parsed.path : undefined;
      const limit = typeof parsed.limit === "number" ? parsed.limit : undefined;
      return await searchRepoFiles(dir, parsed.query, path, limit);
    }
    if (call.name === "read_file") {
      if (typeof parsed.path !== "string") return "Error: path must be a string.";
      const offset = typeof parsed.offset === "number" ? parsed.offset : undefined;
      const limit = typeof parsed.limit === "number" ? parsed.limit : undefined;
      return await readRepoFile(dir, parsed.path, offset, limit);
    }
    return `Error: unknown tool "${call.name}".`;
  } catch (error) {
    return `Error: ${(error as Error).message}`;
  }
}

async function runBuildTool(dir: string, call: OpenAIToolCall, referenceDir: string | undefined): Promise<string> {
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(call.arguments || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Error: tool arguments must be a JSON object.";
    parsed = raw as Record<string, unknown>;
  } catch (error) {
    return `Error: invalid JSON arguments: ${(error as Error).message}`;
  }
  try {
    return await executeBuildToolCall(dir, call.name, parsed, referenceDir);
  } catch (error) {
    return `Error: ${(error as Error).message}`;
  }
}

/** Plain HTTP: web calls run without search; edit calls get a sandboxed read/edit tool loop against `workDir`. */
export class OpenAIModel implements ModelBackend {
  constructor(private config: OpenAIConfig = openaiConfig()) {}
  async defaultModel(): Promise<string | undefined> {
    return this.config.model?.trim() || undefined;
  }
  async callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput> {
    validateTimeout(request.timeoutMs);
    const call = openaiRequest(this.config, request);
    const edit = request.tools === "edit" && Boolean(request.workDir && request.editFiles?.length);
    const scan = request.tools === "scan" && Boolean(request.workDir);
    const build = request.tools === "build" && Boolean(request.workDir);
    const interactiveTools = edit || scan || build;
    await onStart?.(call.command, interactiveTools ? request.workDir! : "");
    let timedOut = false;
    const controller = new AbortController();
    const timer = startAwakeTimeout(request.timeoutMs, () => {
      timedOut = true;
      controller.abort();
    });
    const fail = (stderr: string, exitCode = 1, didTimeout = false): ModelOutput => ({
      text: "", stderr, command: call.command, exitCode, timedOut: didTimeout,
      ...(timer.didSleep() ? { sleepInterrupted: true } : {}),
    });
    const broken = (error: unknown): ModelOutput => {
      const didTimeout = timedOut || (error as Error).name === "TimeoutError";
      return fail(didTimeout ? "" : (error as Error).message, didTimeout ? 124 : 1, didTimeout);
    };
    const messages: Record<string, unknown>[] = [...(call.body.messages as Record<string, unknown>[])];
    try {
      for (let turn = 0; turn < (build ? 40 : interactiveTools ? 24 : 1); turn++) {
        if (timedOut) return fail("", 124, true);
        let response: Response;
        try {
          response = await fetch(call.url, {
            method: "POST", headers: call.headers,
            body: JSON.stringify({ ...call.body, messages }),
            signal: controller.signal,
          });
        } catch (error) { return broken(error); }
      let text = "";
      let toolCalls: OpenAIToolCall[] | undefined;
      if (response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
        const events = openaiStream(onStream);
        try { await readText(response.body, events.push); } catch (error) { return broken(error); }
        events.end();
        const result = events.result();
        if (result.error) return fail(result.error);
        text = result.text;
        toolCalls = result.toolCalls;
      } else {
        let body: string;
        try { body = await response.text(); } catch (error) { return broken(error); }
        if (!response.ok) {
          const retry = response.headers.get("retry-after-ms") ?? (response.headers.get("retry-after") ? String(Number(response.headers.get("retry-after")) * 1000) : undefined);
          return fail(`${response.status} ${body.slice(0, 2000)}${retry && retry !== "NaN" ? ` retry-after-ms=${retry}` : ""}`);
        }
        let parsed: unknown;
        try { parsed = JSON.parse(body); }
        catch { return fail(`The endpoint returned invalid JSON: ${body.slice(0, 500)}`); }
        const choice: unknown = parsed && typeof parsed === "object" && "choices" in parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
        const message: unknown = choice && typeof choice === "object" && "message" in choice ? choice.message : undefined;
        const content: unknown = message && typeof message === "object" && "content" in message ? message.content : undefined;
        const rawTools = field(message, "tool_calls");
        if (Array.isArray(rawTools) && rawTools.length) {
          toolCalls = rawTools.map((tc, i) => ({
            id: typeof field(tc, "id") === "string" ? field(tc, "id") as string : `call_${turn}_${i}`,
            name: typeof field(field(tc, "function"), "name") === "string" ? field(field(tc, "function"), "name") as string : "",
            arguments: typeof field(field(tc, "function"), "arguments") === "string" ? field(field(tc, "function"), "arguments") as string : "{}",
          })).filter(tc => tc.name);
        }
        if (!toolCalls?.length && typeof content !== "string") return fail(`The endpoint returned no message content: ${body.slice(0, 500)}`);
        text = typeof content === "string" ? content : "";
      }
      if (!interactiveTools || !toolCalls?.length) return { text, stderr: "", command: call.command, exitCode: 0, timedOut: false };
      messages.push({
        role: "assistant",
        content: text || null,
        tool_calls: toolCalls.map((tc, i) => ({
          id: tc.id || `call_${turn}_${i}`,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
      for (const [i, tc] of toolCalls.entries()) {
        const output = edit
          ? await runEditTool(request.workDir!, request.editFiles!, tc)
          : build
            ? await runBuildTool(request.workDir!, tc, request.referenceDir)
            : await runScanTool(request.workDir!, tc);
        messages.push({ role: "tool", tool_call_id: tc.id || `call_${turn}_${i}`, content: output });
      }
    }
      return fail(`The ${edit ? "edit" : build ? "build" : "scan"} call exceeded the maximum number of tool turns without finishing.`);
    } finally {
      timer.cancel();
    }
  }
}
