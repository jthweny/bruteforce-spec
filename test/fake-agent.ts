// A stand-in for the omp, claude and codex CLIs. It answers from the prompt on
// stdin in each CLI's streaming output format, with some thinking first, and
// logs its argv for the test to check.
import { appendFileSync, writeFileSync } from "node:fs";
import { answerPrompt } from "./helpers.ts";

const [format, ...args] = process.argv.slice(2);
const stdin = await Bun.stdin.text();
const log = process.env.FAKE_AGENT_LOG;
if (log) appendFileSync(log, `${JSON.stringify({ format, args, stdin, cwd: process.cwd() })}\n`);
const text = answerPrompt(stdin);
// backends.test.ts looks for this text in the calls' thinking files.
const thinking = ["Weighing the plan, ", "step by step."];
const half = Math.ceil(text.length / 2);
const parts = [text.slice(0, half), text.slice(half)];
const print = (event: unknown) => console.log(JSON.stringify(event));
const minWeb = /^Research concrete technical questions/.test(stdin) ? Number(/at least (\d+) combined web search/.exec(stdin)?.[1] ?? 15) : 0;

if (format === "claude") {
  // --output-format stream-json --verbose --include-partial-messages
  print({ type: "system", subtype: "init" });
  print({ type: "stream_event", event: { type: "message_start" } });
  print({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
  for (const delta of thinking) print({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: delta } } });
  print({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  print({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } });
  for (const delta of parts) print({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: delta } } });
  print({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });
  for (let i = 0; i < minWeb; i++) {
    const name = i % 2 === 0 ? "WebSearch" : "WebFetch";
    print({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `tu_${i}`, name, input: {} }] } });
  }
  print({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: thinking.join("") }, { type: "text", text }] } });
  print({ type: "result", subtype: "success", is_error: false, result: text });
} else if (format === "codex") {
  // codex exec --json: items repeat their whole text so far.
  print({ type: "thread.started", thread_id: "fake" });
  print({ type: "turn.started" });
  print({ type: "item.started", item: { id: "item_0", type: "reasoning", text: thinking[0] } });
  print({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: thinking.join("") } });
  for (let i = 0; i < minWeb; i++) {
    print({ type: "item.completed", item: { id: `ws_${i}`, type: "web_search", query: `q${i}` } });
  }
  print({ type: "item.started", item: { id: "item_1", type: "agent_message", text: parts[0] } });
  print({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } });
  writeFileSync(args[args.indexOf("-o") + 1]!, text);
  print({ type: "turn.completed", usage: {} });
} else {
  // omp --mode json: the final answer is the last assistant message_end.
  print({ type: "session", version: 3 });
  print({ type: "agent_start" });
  print({ type: "message_start", message: { role: "assistant", content: [] } });
  for (let i = 0; i < minWeb; i++) {
    print({ type: "tool_execution_start", toolCallId: `tc_${i}`, toolName: i % 2 === 0 ? "web_search" : "web_fetch", args: {} });
  }
  for (const delta of thinking) print({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta } });
  print({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: thinking.join("") } });
  for (const delta of parts) print({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta } });
  print({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: text } });
  print({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: thinking.join("") }, { type: "text", text }], stopReason: "stop" } });
  print({ type: "agent_end", messages: [] });
}
