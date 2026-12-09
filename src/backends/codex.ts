import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelBackend, ModelOutput, ModelRequest, ModelStart, ModelStream } from "../contracts.ts";
import { execute, exists, field, jsonLines, jsonObject, lineSplitter, validateTimeout, withScratch } from "./process.ts";

/**
 * Every Codex tool that is not plain text in, text out. Unknown `features.*` keys
 * are ignored with a warning, so names from other Codex versions are harmless.
 */
const SHELL_FEATURES = ["shell_tool", "unified_exec"];
const DISABLED_FEATURES = ["code_mode_host", "multi_agent", "multi_agent_v2", "goals", "sleep_tool",
  "apps", "plugins", "view_image", "image_generation", "memories", "browser_use", "computer_use", "in_app_browser", "tool_suggest", "skill_search", "hooks"];

const toml = (value: string): string => JSON.stringify(value);

/**
 * Pure: the `codex exec` argv for one call (codex 0.16x). The prompt goes on stdin (`-`).
 * --ignore-user-config drops user MCP servers, plugins and settings; project_doc_max_bytes=0
 * skips AGENTS.md; model_instructions_file replaces Codex's coding-agent prompt.
 * --json prints progress as JSONL items, which stream reasoning and the answer.
 */
export function codexCommand(executable: string, request: ModelRequest, root: string, cwd: string): string[] {
  return [executable, "exec", "-", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
    "--sandbox", (request.tools === "edit" || request.tools === "build") ? "workspace-write" : "read-only", "--color", "never", "-C", cwd, "-o", join(root, "answer.md"),
    "-c", `approval_policy=${toml("never")}`, "-c", `model_reasoning_effort=${toml(request.thinking)}`,
    "-c", "project_doc_max_bytes=0", "-c", "skills.include_instructions=false",
    "-c", `web_search=${toml(request.tools === "web" ? "live" : "disabled")}`,
    "-c", `model_instructions_file=${toml(join(root, "system.md"))}`,
    ...((request.tools === "scan" || request.tools === "build") ? DISABLED_FEATURES : [...SHELL_FEATURES, ...DISABLED_FEATURES]).flatMap(feature => ["-c", `features.${feature}=false`]),
    ...(request.model ? ["--model", request.model] : [])];
}

/**
 * Feeds `onStream` the reasoning and agent_message items of `codex exec --json`. Each item
 * event repeats the item's whole text, so only the part not yet sent goes out; items are separated by a blank line.
 */
export function codexStream(onStream: ModelStream): { push(text: string): void; end(): void } {
  const sent = new Map<string, number>();
  const started = { thinking: false, text: false };
  return lineSplitter(line => {
    const event = jsonObject(line);
    if (typeof event?.type !== "string" || !event.type.startsWith("item.")) return;
    const item = field(event, "item"), id = field(item, "id"), text = field(item, "text"), type = field(item, "type");
    const kind = type === "reasoning" ? "thinking" : type === "agent_message" ? "text" : undefined;
    if (!kind || typeof id !== "string" || typeof text !== "string") return;
    const from = sent.get(id);
    if (text.length <= (from ?? 0)) return;
    const separator = from === undefined && started[kind] ? "\n\n" : "";
    sent.set(id, text.length);
    started[kind] = true;
    onStream({ kind, text: separator + text.slice(from ?? 0) });
  });
}

/** Pure: the failure messages in `codex exec --json` output (`error` and `turn.failed` events), for stderr. */
export function codexErrors(stdout: string): string[] {
  const errors: string[] = [];
  for (const event of jsonLines(stdout)) {
    const message = event.type === "error" ? event.message : event.type === "turn.failed" ? field(event.error, "message") : undefined;
    if (typeof message === "string" && message) errors.push(message);
  }
  return errors;
}
const CODEX_WEB_ITEMS: Record<string, true> = { web_search: true, web_search_call: true, web_fetch: true };

/** Pure: number of distinct web search / fetch items in `codex exec --json` output. */
export function codexWebRequests(stdout: string): number {
  const seen = new Set<string>();
  let unnamed = 0;
  for (const event of jsonLines(stdout)) {
    if (typeof event.type !== "string" || !event.type.startsWith("item.")) continue;
    const item = field(event, "item");
    const type = field(item, "type");
    if (typeof type !== "string" || !Object.hasOwn(CODEX_WEB_ITEMS, type)) continue;
    const id = field(item, "id");
    if (typeof id === "string" && id) seen.add(id);
    else if (event.type === "item.completed") unnamed++;
  }
  return seen.size + unnamed;
}


export class CodexModel implements ModelBackend {
  constructor(private executable = "codex", private env: NodeJS.ProcessEnv = process.env) {}
  /**
   * The top-level `model` in Codex's config.toml. Calls run with --ignore-user-config,
   * so without this a run would use Codex's built-in default, not the user's choice.
   */
  async defaultModel(): Promise<string | undefined> {
    let text: string;
    try { text = await readFile(join(this.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8"); } catch { return undefined; }
    // Top-level keys come before the first [table] header.
    const top = text.split(/^\s*\[/m)[0]!;
    return /^\s*model\s*=\s*["']([^"']+)["']/m.exec(top)?.[1]?.trim() || undefined;
  }
  async callModel(request: ModelRequest, onStart?: ModelStart, onStream?: ModelStream): Promise<ModelOutput> {
    validateTimeout(request.timeoutMs);
    return withScratch(async (root, scratchCwd) => {
      const cwd = (request.tools === "edit" || request.tools === "scan" || request.tools === "build") && request.workDir ? request.workDir : scratchCwd;
      await writeFile(join(root, "system.md"), request.system, { mode: 0o600 });
      const command = codexCommand(this.executable, request, root, cwd);
      await onStart?.(command, cwd);
      const stream = onStream && codexStream(onStream);
      const output = await execute(command, cwd, { ...process.env, NO_COLOR: "1" }, request, stream?.push);
      stream?.end();
      // Failures arrive as JSONL events; stderr carries them for the caller's error and rate-limit checks.
      const stderr = [output.stderr.trim(), ...codexErrors(output.text)].filter(Boolean).join("\n");
      // The -o file holds only the final message, without the JSONL progress.
      const answer = join(root, "answer.md");
      return {
        ...output, stderr,
        text: output.exitCode === 0 && await exists(answer) ? await readFile(answer, "utf8") : "",
        ...(request.tools === "web" ? { webRequests: codexWebRequests(output.text) } : {}),
      };
    });
  }
}
