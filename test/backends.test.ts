import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeResult, claudeStream } from "../src/backends/claude.ts";
import { codexErrors, codexStream, codexWebRequests } from "../src/backends/codex.ts";
import { createBackend } from "../src/backends/index.ts";
import { OmpModel, ompResult, ompStream } from "../src/backends/omp.ts";
import { OpenAIModel, openaiStream } from "../src/backends/openai.ts";
import { execute } from "../src/backends/process.ts";
import type { CallRecord } from "../src/caller.ts";
import type { ModelBackend, ModelChunk } from "../src/contracts.ts";
import { UNMUTATE_MODEL } from "../src/pipeline.ts";
import { createRun, drive } from "../src/run.ts";
import type { BackendName } from "../src/settings.ts";
import { answerPrompt, callRecords, silentUi, testSettings } from "./helpers.ts";

interface Invocation { args: string[]; stdin: string; cwd: string; web: boolean; edit: boolean; thinking: string }

let bin = "";
let server: Bun.Server<undefined> | undefined;
let http: Invocation[] = [];
const agent = new URL("fake-agent.ts", import.meta.url).pathname;
/** The thinking fake-agent.ts and the test server stream before each answer. */
const THINKING = "Weighing the plan, step by step.";

beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "bruteforce-spec-fake-bin-"));
  for (const name of ["omp", "claude", "codex"]) {
    await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" run "${agent}" ${name} "$@"\n`, { mode: 0o755 });
  }
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json() as { model: string; reasoning_effort: string; stream?: boolean; tools?: unknown[]; messages: { role: string; content: string }[] };
      const user = body.messages.find(item => item.role === "user")!.content;
      http.push({ args: [request.headers.get("authorization") ?? "", body.model], stdin: user, cwd: "", web: false, edit: Boolean(body.tools?.length), thinking: body.reasoning_effort });
      const answer = answerPrompt(user);
      if (!body.stream) return Response.json({ choices: [{ message: { role: "assistant", content: answer } }] });
      const half = Math.ceil(answer.length / 2);
      const deltas = [{ role: "assistant", reasoning_content: THINKING.slice(0, 8) }, { reasoning: THINKING.slice(8) }, { content: answer.slice(0, half) }, { content: answer.slice(half) }];
      const events = [...deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];
      return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
});
afterAll(async () => { await server?.stop(true); await rm(bin, { recursive: true, force: true }); });
afterEach(() => { delete process.env.FAKE_AGENT_LOG; http = []; });

/** Reads what each fake CLI saw: argv, stdin and working folder. */
async function cliInvocations(log: string, name: BackendName): Promise<Invocation[]> {
  const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { args: string[]; stdin: string; cwd: string });
  return lines.map(({ args, stdin, cwd }) => {
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    const config = (key: string) => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1).replace(/^"|"$/g, "");
    if (name === "omp") return { args, stdin, cwd, web: at("--tools") === "web_search,web_fetch", edit: at("--tools") === "read,edit", thinking: at("--thinking")! };
    if (name === "claude") return { args, stdin, cwd, web: at("--tools") === "WebSearch,WebFetch", edit: at("--tools") === "Read,Edit", thinking: at("--effort")! };
    return { args, stdin, cwd, web: config("web_search") === "live", edit: at("--sandbox") === "workspace-write", thinking: config("model_reasoning_effort")! };
  });
}

const backends: Record<BackendName, (env: NodeJS.ProcessEnv) => Promise<ModelBackend>> = {
  // omp reads its login from an agent folder; an empty one keeps the test away from the user's.
  omp: async () => new OmpModel(join(bin, "omp"), await mkdtemp(join(tmpdir(), "bruteforce-spec-agent-"))),
  claude: async env => createBackend("claude", { ...env, BRUTEFORCE_SPEC_CLAUDE: join(bin, "claude") }),
  codex: async env => createBackend("codex", { ...env, BRUTEFORCE_SPEC_CODEX: join(bin, "codex") }),
  openai: async env => createBackend("openai", { ...env, BRUTEFORCE_SPEC_OPENAI_BASE_URL: `http://127.0.0.1:${server!.port}/v1`, BRUTEFORCE_SPEC_OPENAI_API_KEY: "test-key", BRUTEFORCE_SPEC_OPENAI_MODEL: "test-model" }),
};
const env = { ...process.env, BRUTEFORCE_SPEC_FAKE_MODEL: "" };

describe.each(Object.keys(backends) as BackendName[])("the full fake run through the %s backend", name => {
  test("ends with a spec, sends each prompt on stdin, and runs every call isolated at the saved thinking level", async () => {
    const log = join(await mkdtemp(join(tmpdir(), "bruteforce-spec-agent-log-")), "calls.jsonl");
    process.env.FAKE_AGENT_LOG = log;
    const { folder } = await createRun(["Convert one website into a localhost connection."], await testSettings({ backend: name, noHedge: true }));
    const outcome = await drive(folder, { backend: await backends[name](env), ui: silentUi, retryDelayMs: 0 });
    expect(outcome.status).toBe("completed");
    expect(await readFile(folder.file("spec.md"), "utf8")).toStartWith("## Where this differs from what you asked");

    const seen = name === "openai" ? http : await cliInvocations(log, name);
    const records = await callRecords(folder);
    const prompts = await Promise.all(records.flatMap(record => record.attempts.map(attempt => readFile(folder.file(`calls/${record.id}.${attempt.n}.prompt.md`), "utf8"))));
    expect(seen).toHaveLength(prompts.length);
    expect(seen.map(item => item.stdin).sort()).toEqual(prompts.sort());

    const level = outcome.state.thinking[`(${name} default)`];
    expect(level).toBe("max");
    // The OpenAI API has no "max" reasoning effort; xhigh is its highest. Post-seeding web-research runs at "low".
    for (const item of seen) {
      const isWebResearch = /^Research concrete technical questions/.test(item.stdin);
      expect(item.thinking).toBe(isWebResearch ? "low" : name === "openai" ? "xhigh" : level!);
    }
    const webCalls = records.filter(record => record.tools === "web").length;
    const editCalls = records.filter(record => record.tools === "edit").length;
    expect(seen.filter(item => item.web)).toHaveLength(name === "openai" ? 0 : webCalls);
    expect(seen.filter(item => item.edit)).toHaveLength(editCalls);
    expect(webCalls).toBeGreaterThan(0);
    expect(editCalls).toBe(1);
    if (name !== "openai") {
      const researchRecords = records.filter(record => record.kind === "web-research");
      expect(researchRecords).toHaveLength(2);
      for (const record of researchRecords) {
        expect(record.thinking).toBe("low");
        expect(record.attempts.at(-1)?.webRequests).toBe(15);
      }
    } else {
      expect(records.filter(record => record.kind === "web-research")).toHaveLength(0);
    }
    // Each attempt streamed its thinking into a live file that stays, and out.md ends as the final answer.
    for (const { id } of records) {
      const record = JSON.parse(await readFile(folder.file(`calls/${id}.json`), "utf8")) as CallRecord;
      for (const attempt of record.attempts) {
        const prompt = await readFile(folder.file(attempt.promptFile), "utf8");
        // omp's answer is each text block plus a newline, as its text mode printed it.
        expect(await readFile(folder.file(attempt.outputFile!), "utf8")).toBe(`${answerPrompt(prompt)}${name === "omp" ? "\n" : ""}`);
        expect(attempt.thinkingFile).toBe(`calls/${id}.${attempt.n}.thinking.md`);
        expect(await readFile(folder.file(attempt.thinkingFile!), "utf8")).toStartWith(THINKING);
      }
    }

    for (const item of seen) {
      const { args } = item;
      if (name === "omp") {
        expect(args).toEqual(expect.arrayContaining(["-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files"]));
        expect(args.includes("--no-tools")).toBe(!item.web && !item.edit);
        expect(args.includes("--trusted-extension")).toBe(item.web || item.edit);
      } else if (name === "claude") {
        expect(args).toEqual(expect.arrayContaining(["-p", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "stream-json", "--include-partial-messages"]));
        if (!item.web && !item.edit) expect(args[args.indexOf("--tools") + 1]).toBe("");
      } else if (name === "codex") {
        expect(args).toEqual(expect.arrayContaining(["exec", "-", "--json", "--ephemeral", "--ignore-user-config", "--sandbox", item.edit ? "workspace-write" : "read-only", 'approval_policy="never"', "project_doc_max_bytes=0", "features.shell_tool=false"]));
      } else {
        // Un-mutate has its own fixed model; every other stage uses the run's model.
        const unmutate = /^Take idea\.md/.test(item.stdin);
        // Each model is probed once before the run, so a probe may carry either.
        if (/^Reply with the single word/.test(item.stdin)) expect([UNMUTATE_MODEL, "test-model"]).toContain(args[1]!);
        else expect(args[1]).toBe(unmutate ? UNMUTATE_MODEL : "test-model");
        expect(args[0]).toBe("Bearer test-key");
      }
      // Every CLI call runs from an isolated scratch folder, never the project.
      if (name !== "openai") expect(item.cwd).toMatch(item.edit ? /bruteforce-spec-un-mutate-work-[^/]+$/ : /bruteforce-spec-model-[^/]+\/work$/);
    }
  }, 60_000);
});

/** Feeds `stdout` to a stream parser in `size`-character pieces, so lines split anywhere; returns what it streamed per kind. */
function feed(make: (onStream: (chunk: ModelChunk) => void) => { push(text: string): void; end(): void }, stdout: string, size: number): Record<ModelChunk["kind"], string> {
  const seen = { thinking: "", text: "" };
  const stream = make(chunk => { seen[chunk.kind] += chunk.text; });
  for (let at = 0; at < stdout.length; at += size) stream.push(stdout.slice(at, at + size));
  stream.end();
  return seen;
}
const ndjson = (...events: unknown[]) => events.map(event => JSON.stringify(event)).join("\n");

describe("stream parsers handle lines split anywhere", () => {
  test.each([1, 7, 1000])("omp --mode json in %i-character pieces", size => {
    const stdout = ndjson(
      { type: "session" },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Think é" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Ans" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "wer" } },
      { type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1 } },
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "not this" }] } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hidden" }, { type: "thinking", thinking: "Narrated", narration: true }, { type: "text", text: "Answer\x07" }] } },
    );
    expect(feed(ompStream, stdout, size)).toEqual({ thinking: "Think é\n\n", text: "Answer\n" });
    expect(ompResult(stdout)).toEqual({ text: "Narrated\nAnswer\n" });
  });
  test("omp: a failed last message has no answer and puts its error on stderr", () => {
    const stdout = ndjson({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests", content: [{ type: "text", text: "partial" }] } });
    expect(ompResult(stdout)).toEqual({ text: "", error: "429 Too Many Requests" });
    expect(ompResult(ndjson({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } }))).toEqual({ text: "", error: "Request aborted" });
    expect(ompResult(ndjson({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "long" }] } }))).toEqual({ text: "", error: "The model reached its output token limit before it finished its answer (stopReason length).", outputLimit: true });
    expect(ompResult("")).toEqual({ text: "", error: "omp printed no final assistant message." });
  });
  test.each([1, 5, 1000])("claude stream-json in %i-character pieces", size => {
    const stdout = `${ndjson(
      { type: "system", subtype: "init" },
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm, " } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "ok" } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Fin" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "al ✓" } } },
      { type: "result", subtype: "success", is_error: false, result: "Final ✓" },
    )}\n`;
    expect(feed(claudeStream, stdout, size)).toEqual({ thinking: "Hmm, ok\n\n", text: "Final ✓" });
    expect(claudeResult(stdout)).toEqual({ text: "Final ✓" });
  });
  test("claude: the old json formats and failures still parse", () => {
    expect(claudeResult(JSON.stringify([{ type: "system" }, { type: "result", subtype: "success", is_error: false, result: "A" }]))).toEqual({ text: "A" });
    expect(claudeResult(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "B" }))).toEqual({ text: "B" });
    expect(claudeResult(ndjson({ type: "result", subtype: "error_during_execution", is_error: true, result: "429 rate limit" })).error).toContain("429 rate limit");
    expect(claudeResult("not json").error).toContain("no JSON result");
    expect(claudeResult(ndjson({ type: "system" })).error).toContain("no result message");
  });
  test.each([1, 9, 1000])("codex --json in %i-character pieces", size => {
    const stdout = ndjson(
      { type: "thread.started" }, { type: "turn.started" },
      { type: "item.started", item: { id: "r1", type: "reasoning", text: "Step" } },
      { type: "item.completed", item: { id: "r1", type: "reasoning", text: "Step one" } },
      { type: "item.completed", item: { id: "r2", type: "reasoning", text: "Step two" } },
      { type: "item.started", item: { id: "m1", type: "agent_message", text: "" } },
      { type: "item.updated", item: { id: "m1", type: "agent_message", text: "Hel" } },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "Hello" } },
      { type: "item.completed", item: { id: "c1", type: "command_execution", text: "ignored" } },
      { type: "turn.completed" },
    );
    expect(feed(codexStream, stdout, size)).toEqual({ thinking: "Step one\n\nStep two", text: "Hello" });
    expect(codexErrors(stdout)).toEqual([]);
    expect(codexErrors(ndjson({ type: "error", message: "stream disconnected" }, { type: "turn.failed", error: { message: "429 Too Many Requests" } }))).toEqual(["stream disconnected", "429 Too Many Requests"]);
  });
  test("backend result parsers count web_search and web_fetch requests across omp, claude and codex", () => {
    const ompOut = ndjson(
      { type: "tool_execution_start", toolName: "web_search" },
      { type: "tool_execution_start", toolName: "web_fetch" },
      { type: "tool_execution_start", toolName: "read" },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } },
    );
    expect(ompResult(ompOut)).toEqual({ text: "Done\n", webRequests: 2 });

    const claudeOut = ndjson(
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "WebSearch" }, { type: "tool_use", name: "WebFetch" }, { type: "tool_use", name: "Read" }] } },
      { type: "result", subtype: "success", is_error: false, result: "Done" },
    );
    expect(claudeResult(claudeOut)).toEqual({ text: "Done", webRequests: 2 });

    const codexOut = ndjson(
      { type: "item.started", item: { id: "ws_1", type: "web_search" } },
      { type: "item.completed", item: { id: "ws_1", type: "web_search" } },
      { type: "item.completed", item: { id: "ws_2", type: "web_fetch" } },
      { type: "item.completed", item: { id: "m_1", type: "agent_message", text: "Done" } },
    );
    expect(codexWebRequests(codexOut)).toBe(2);
  });
  test.each([1, 11, 1000])("openai SSE in %i-character pieces", size => {
    const event = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const stdout = `: keep-alive\n\n${event({ reasoning_content: "Let me " })}${event({ reasoning: "see" })}${event({ content: "An" })}${event({ content: "swer ü" })}${event({}, "stop")}data: [DONE]\n\n`;
    let result: { text: string; error?: string } | undefined;
    expect(feed(onStream => { const sse = openaiStream(onStream); return { push: sse.push, end() { sse.end(); result = sse.result(); } }; }, stdout, size)).toEqual({ thinking: "Let me see", text: "Answer ü" });
    expect(result).toEqual({ text: "Answer ü" });
  });
  test("openai: an error event fails the call and a cut stream is no answer", () => {
    const failed = openaiStream();
    failed.push(`data: ${JSON.stringify({ error: { message: "Rate limit reached" } })}\n\n`);
    expect(failed.result()).toEqual({ text: "", error: "Rate limit reached" });
    const cut = openaiStream();
    cut.push(`data: ${JSON.stringify({ choices: [{ delta: { content: "half" }, finish_reason: null }] })}\n\n`);
    expect(cut.result().error).toContain("ended before");
  });
  test("execute decodes a character split across stdout reads", async () => {
    const pieces: string[] = [];
    // "é" is two bytes; the first goes out alone before a pause.
    const output = await execute(["/bin/sh", "-c", "printf 'a\\303'; sleep 0.2; printf '\\251b'"], tmpdir(), process.env, { prompt: "", timeoutMs: 5000 }, text => pieces.push(text));
    expect(output.text).toBe("aéb");
    expect(pieces.join("")).toBe("aéb");
    expect(pieces.every(piece => !piece.includes("\ufffd"))).toBe(true);
  });
});

describe("OpenAIModel edit tool loop", () => {
  test("executes read and edit tool calls against workDir until the model finishes", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "bruteforce-spec-openai-edit-"));
    await writeFile(join(workDir, "idea.md"), "Build a safe local proxy.\n");
    let turns = 0;
    const toolServer = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = await request.json() as { tools?: unknown[]; messages: { role: string; content?: string }[] };
        expect(body.tools).toBeDefined();
        turns++;
        if (turns === 1) {
          return Response.json({
            choices: [{
              message: {
                role: "assistant", content: null,
                tool_calls: [{ id: "tc1", type: "function", function: { name: "edit", arguments: JSON.stringify({ path: "idea.md", old_text: " safe", new_text: "" }) } }],
              },
            }],
          });
        }
        expect(body.messages.at(-1)).toMatchObject({ role: "tool", content: "Edited idea.md." });
        return Response.json({ choices: [{ message: { role: "assistant", content: "## Done\nEdited idea.md." } }] });
      },
    });
    try {
      const backend = new OpenAIModel({ baseUrl: `http://127.0.0.1:${toolServer.port}/v1`, apiKey: "k", model: "m" });
      const output = await backend.callModel({
        id: "un-mutate", kind: "un-mutate", attempt: 1, model: "m", system: "edit system", prompt: "polish",
        tools: "edit", workDir, editFiles: ["idea.md"], thinking: "max", timeoutMs: 10_000,
      });
      expect(output.exitCode).toBe(0);
      expect(output.text).toBe("## Done\nEdited idea.md.");
      expect(await readFile(join(workDir, "idea.md"), "utf8")).toBe("Build a local proxy.\n");
      expect(turns).toBe(2);
    } finally {
      await toolServer.stop(true);
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
