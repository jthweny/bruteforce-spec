import { existsSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = await Bun.stdin.text();
const configFile = args[args.indexOf("--config") + 1];
const systemFile = args[args.indexOf("--system-prompt") + 1];
const snapshotDirectory = process.env.FAKE_OMP_SNAPSHOT;
if (snapshotDirectory) {
  const agentDir = `${process.env.HOME}/.omp/agent`;
  const modelsDb = `${agentDir}/models.db`;
  const brokerToken = `${process.env.HOME}/.omp/auth-broker.token`;
  const snapshot = JSON.stringify({
    args, stdin, cwd: process.cwd(), files: readdirSync("."),
    overlay: Bun.YAML.parse(await Bun.file(configFile!).text()),
    config: Bun.YAML.parse(await Bun.file(`${agentDir}/config.yml`).text()),
    home: {
      modelsDb: existsSync(modelsDb) ? readFileSync(modelsDb, "utf8") : null,
      brokerToken: existsSync(brokerToken) ? readFileSync(brokerToken, "utf8") : null,
    },
    env: { HOME: process.env.HOME, PI_CONFIG_FILES: process.env.PI_CONFIG_FILES, BRUTEFORCE_SPEC_WEB_TOOLS: process.env.BRUTEFORCE_SPEC_WEB_TOOLS },
  });
  writeFileSync(snapshotDirectory, snapshot);
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = watch(process.cwd(), (_event, name) => {
    if (name === "asserted") { watcher.close(); resolve(); }
  });
  if (existsSync("asserted")) { watcher.close(); resolve(); }
  await promise;
}
if (process.env.FAKE_OMP_RESULT) await Bun.write(process.env.FAKE_OMP_RESULT, JSON.stringify({ args, stdin, cwd: process.cwd() }));
if (process.env.FAKE_OMP_SLEEP) await Bun.sleep(Number(process.env.FAKE_OMP_SLEEP));
console.error({ systemVisible: systemFile ? await Bun.file(systemFile!).text() : "", stderr: "fixture stderr" });
// omp --mode json: the answer is the text of the last assistant message_end.
const answer = JSON.stringify({ stdin, cwd: process.cwd() });
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "fake thinking" } }));
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: answer } }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "fake thinking" }, { type: "text", text: answer }], stopReason: "stop" } }));
