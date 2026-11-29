#!/usr/bin/env node
import { resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { resolveBackend } from "./backends/index.ts";
import { startDetached } from "./detach.ts";
import { execute, finish, makeUi, pinModel } from "./execute.ts";
import { serveMcp } from "./mcp.ts";
import { DEFAULT_PORT, ensureDashboard, openBrowser } from "./dashboard/launch.ts";
import { serveDashboard } from "./dashboard/server.ts";
import { listRuns } from "./runs.ts";
import { createRun, recordAnswers, recordFollowUp, scrubListEntry, scrubStatusView, statusOf } from "./run.ts";
import { loadSettings, resumeSettings } from "./settings.ts";
import { RunFolder, RunningError } from "./store.ts";
import { AGENTS, defaultContext, detectAgents, install, type Agent } from "./install.ts";
import { flagHelp, SETTING_FLAGS } from "./flags.ts";
import { runWizard } from "./wizard.ts";

const VALUE_FLAGS: Record<string, true> = { answers: true, port: true, "follow-up": true, "more-rounds": true, ...Object.fromEntries(SETTING_FLAGS.filter(flag => flag.value).map(flag => [flag.name, true])) };
/** Flags about the command itself; every other flag is a run setting. */
const COMMAND_FLAGS = ["json", "help", "detach", "version", "all", "no-open"] as const;
type CommandFlag = (typeof COMMAND_FLAGS)[number];
const BOOL_FLAGS: Record<string, true> = Object.fromEntries([...SETTING_FLAGS.filter(flag => !flag.value).map(flag => flag.name), ...COMMAND_FLAGS].map(flag => [flag, true]));

const HELP = `bruteforce-spec turns a rough idea into a spec you can build from.

Usage
  bruteforce-spec                                        At a terminal: a step-by-step flow (dashboard or terminal, idea, files, minutes, model)
  bruteforce-spec new <idea file or "text"> [settings]   Start a run and do the intent step (no idea at a terminal: the step-by-step flow)
  bruteforce-spec run <run-folder> [--answers "..."]     Run every remaining stage, or resume
  bruteforce-spec run <run-folder> --follow-up "..." [--more-rounds <n>]
                                                         Keep going with an adjustment: it is logged as a must note and
                                                         merged in; a finished run reopens its rounds (3 more unless set)
  bruteforce-spec run <run-folder> --more-rounds <n>     Keep going for n more rounds, also after the spec is written
  bruteforce-spec status <run-folder>                    Show the stage, round, calls and last decision
  bruteforce-spec stop <run-folder>                      Let running calls finish, then stop
  bruteforce-spec list                                   List the run folders under --out with their status
  bruteforce-spec dashboard [--port <n>] [--no-open]     Serve the web dashboard to start, answer, stop and watch runs [port ${DEFAULT_PORT}]
  bruteforce-spec mcp                                    Serve the MCP tools (spec_start, spec_status, spec_answer, spec_result, spec_dashboard, ...) on stdio
  bruteforce-spec install <agent> | --all                Add /spec, the skill and the MCP server to ${AGENTS.join(", ")}

  --detach                   With new or run: start in the background and return once the run folder exists;
                             with dashboard: reuse or start one in the background, print its URL and return
  --json                     Print JSON lines instead of text

Settings (defaults in brackets; bruteforce-spec.json in this folder or your home folder also works)
${SETTING_FLAGS.map(flag => `  ${flagHelp(flag)}`).join("\n")}

On resume, only --max-rounds, --max-calls, --time-limit, --call-timeout, --parallel, --max-prompt-chars and --finish-model may change.
Thinking is always max; there is no flag to lower it.
`;

class UsageError extends Error {}

type ParsedArgs = { positional: string[]; options: Record<string, unknown>; answers?: string; port?: string; followUp?: string; moreRounds?: string } & Record<CommandFlag, boolean>;

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const options: Record<string, unknown> = {};
  const flags: Record<CommandFlag, boolean> = { json: false, help: false, detach: false, version: false, all: false, "no-open": false };
  const command: Pick<ParsedArgs, "answers" | "port" | "followUp" | "moreRounds"> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith("--") || arg === "-") { if (arg === "-h") flags.help = true; else positional.push(arg); continue; }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (Object.hasOwn(BOOL_FLAGS, name)) {
      if (eq !== -1) throw new UsageError(`--${name} takes no value.`);
      if ((COMMAND_FLAGS as readonly string[]).includes(name)) flags[name as CommandFlag] = true;
      else options[name] = true;
      continue;
    }
    if (!Object.hasOwn(VALUE_FLAGS, name)) throw new UsageError(`Unknown option: --${name}. Run bruteforce-spec --help.`);
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      if (i + 1 >= argv.length) throw new UsageError(`--${name} needs a value.`);
      value = argv[++i]!;
    }
    if (name === "answers") command.answers = value;
    else if (name === "port") command.port = value;
    else if (name === "follow-up") command.followUp = value;
    else if (name === "more-rounds") command.moreRounds = value;
    else if (name === "context") options.context = [...(options.context as string[] | undefined ?? []), ...value.split(",").map(item => item.trim()).filter(Boolean)];
    else options[name] = value;
  }
  return { positional, options, ...flags, ...command };
}

/** Starts `new` or `run` in the background and returns as soon as it has a run folder. */
async function detached(command: "new" | "run", rest: string[], positional: string[], json: boolean): Promise<number> {
  const started = await startDetached(command, rest, process.cwd(), command === "run" ? positional[0] : undefined);
  if (!started.ok) {
    if (json) process.stdout.write(`${JSON.stringify({ event: "failed", error: started.error, log: started.log })}\n`);
    process.stderr.write(`${started.error}\n`);
    return 1;
  }
  if (json) process.stdout.write(`${JSON.stringify({ event: "detached", run: started.run, log: started.log })}\n`);
  else process.stdout.write(`Run folder: ${started.run}\nRunning in the background (output in ${started.log}).\nFollow it with: bruteforce-spec status ${JSON.stringify(started.run)}\n`);
  return 0;
}

/** The run folders' parent, resolved like a run's --out (flag, then bruteforce-spec.json, then the default). */
async function outFolder(options: Record<string, unknown>): Promise<string> {
  return (await loadSettings(options.out === undefined ? {} : { out: options.out })).out;
}

/** Serves the dashboard until Ctrl-C, or with --detach reuses or starts one in the background. */
async function dashboard(args: ParsedArgs): Promise<number> {
  const out = await outFolder(args.options);
  const port = args.port === undefined ? undefined : Number(args.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) throw new UsageError("--port needs a port number.");
  const open = !args["no-open"];
  const report = (url: string) => process.stdout.write(args.json ? `${JSON.stringify({ event: "dashboard", url })}\n` : `Dashboard: ${url}\n`);
  if (args.detach) {
    report((await ensureDashboard({ out, cwd: process.cwd(), open, ...(port === undefined ? {} : { port }) })).url);
    return 0;
  }
  const served = await serveDashboard({ out, cwd: process.cwd(), port: port ?? DEFAULT_PORT, version: packageJson.version });
  report(served.url);
  if (!args.json) process.stdout.write("Press Ctrl-C to stop it.\n");
  if (open) openBrowser(served.url);
  const { promise, resolve: quit } = Promise.withResolvers<void>();
  process.once("SIGINT", () => quit());
  process.once("SIGTERM", () => quit());
  await promise;
  await served.close();
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  if (command === "--version" || command === "-v" || args.version) { process.stdout.write(`${packageJson.version}\n`); return 0; }
  // No command (or `new` without an idea) at a terminal: the step-by-step flow, which starts by offering the dashboard.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !args.json && !args.detach && !args.help;
  if (interactive && (!command || (command === "new" && !args.positional.length && !Object.keys(args.options).length))) return runWizard();
  if (!command || command === "--help" || command === "-h" || command === "help" || args.help) { process.stdout.write(HELP); return command ? 0 : 2; }
  if (args.detach && (command === "new" || command === "run")) return detached(command, rest, args.positional, args.json);
  if (args.detach && command !== "dashboard") throw new UsageError("--detach works with bruteforce-spec new, run and dashboard.");
  const ui = makeUi(args.json);
  switch (command) {
    case "mcp":
      // Serves until the client closes stdin.
      await serveMcp(packageJson.version);
      return 0;
    case "dashboard": return dashboard(args);
    case "list": {
      const runs = (await listRuns(await outFolder(args.options))).map(scrubListEntry);
      if (args.json) { process.stdout.write(`${JSON.stringify(runs)}\n`); return 0; }
      if (!runs.length) { process.stdout.write("No runs yet.\n"); return 0; }
      const rows = [["RUN", "STATUS", "STAGE", "CALLS"], ...runs.map(run => [run.id, run.status, run.stage, `${run.calls}/${run.maxCalls}`])];
      const widths = rows[0]!.map((_, i) => Math.max(...rows.map(row => row[i]!.length)));
      process.stdout.write(rows.map(row => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n") + "\n");
      return 0;
    }
    case "install": {
      const context = defaultContext();
      const agents: Agent[] = args.all ? detectAgents(context) : args.positional.map(name => {
        if (!(AGENTS as readonly string[]).includes(name)) throw new UsageError(`Unknown agent: ${name}. Use one of ${AGENTS.join(", ")}, or --all.`);
        return name as Agent;
      });
      if (!agents.length) throw new UsageError(args.all ? `No supported agent found (${AGENTS.join(", ")}).` : `bruteforce-spec install needs an agent (${AGENTS.join(", ")}) or --all.`);
      for (const agent of agents) {
        const done = await install(agent, context);
        if (args.json) process.stdout.write(`${JSON.stringify({ event: "installed", agent, done })}\n`);
        else process.stdout.write(`${agent}:\n${done.map(line => `  - ${line}`).join("\n")}\n`);
      }
      if (!args.json && context.server[0] !== "bruteforce-spec") process.stdout.write(`bruteforce-spec is not on your PATH, so the MCP server is registered by absolute path and /spec needs \`npm i -g bruteforce-spec\` (or \`bun link\` in a checkout).\n`);
      return 0;
    }
    case "new": {
      if (!args.positional.length) throw new UsageError("bruteforce-spec new needs an idea file or the idea as text.");
      if (args.answers !== undefined || args.followUp !== undefined || args.moreRounds !== undefined) throw new UsageError("--answers, --follow-up and --more-rounds belong to bruteforce-spec run.");
      const settings = await loadSettings(args.options);
      settings.backend = resolveBackend(settings);
      await pinModel(settings, ui);
      const { folder } = await createRun(args.positional, settings);
      ui.emit({ event: "created", run: folder.dir });
      if (!args.json) process.stdout.write(`Run folder: ${folder.dir}\n`);
      return finish(folder, await execute(folder, ui), ui, args.json);
    }
    case "run": {
      if (args.positional.length !== 1) throw new UsageError("bruteforce-spec run needs exactly one run folder.");
      const folder = new RunFolder(resolve(args.positional[0]!));
      const keepGoing = args.followUp !== undefined || args.moreRounds !== undefined;
      if (keepGoing && args.answers !== undefined) throw new UsageError("Send --answers first; add a follow-up once the run has gone on.");
      if (args.moreRounds !== undefined && !/^[1-9]\d*$/.test(args.moreRounds)) throw new UsageError("--more-rounds needs a whole number above 0.");
      const outcome = await execute(folder, ui, async state => {
        try { state.settings = resumeSettings(state.settings, args.options); }
        catch (error) { throw new UsageError((error as Error).message); }
        if (args.options.parallel !== undefined) state.parallel = state.settings.parallel;
        // Only runs made before models were saved (they have no backend either) are pinned on resume.
        // A newer run without a model ran on the backend's built-in default all along; pinning now could switch it.
        if (state.settings.backend === undefined) await pinModel(state.settings, ui);
        if (state.status === "completed" && !keepGoing) {
          throw new UsageError(`This run is complete. The spec is in ${folder.file("spec.md")}.\nTo keep going: bruteforce-spec run ${JSON.stringify(folder.dir)} --follow-up "what to change" (or --more-rounds <n>).`);
        }
        await recordAnswers(folder, state, args.answers);
        if (!keepGoing) return;
        try {
          const followUp = await recordFollowUp(folder, state, {
            ...(args.followUp === undefined ? {} : { text: args.followUp }),
            ...(args.moreRounds === undefined ? {} : { moreRounds: Number(args.moreRounds) }),
            explicit: { maxCalls: args.options["max-calls"] !== undefined, timeLimit: args.options["time-limit"] !== undefined },
          });
          ui.log(`Follow-up ${followUp.n} saved${followUp.rounds ? `; up to ${followUp.rounds} more rounds` : ""}${followUp.pass > 1 ? `; the spec will be rewritten as pass ${followUp.pass} (pass ${followUp.pass - 1} is in passes/)` : ""}.`);
        } catch (error) { throw new UsageError((error as Error).message); }
      });
      return finish(folder, outcome, ui, args.json);
    }
    case "status": {
      if (args.positional.length !== 1) throw new UsageError("bruteforce-spec status needs exactly one run folder.");
      const view = scrubStatusView(await statusOf(new RunFolder(resolve(args.positional[0]!))));
      if (args.json) { process.stdout.write(`${JSON.stringify(view)}\n`); return 0; }
      const lines = [
        `Run: ${view.run}`,
        `Status: ${view.status}${view.pid ? ` (process ${view.pid})` : ""}`,
        `Stage: ${view.stage}${view.round ? `, round ${view.round} (${view.quietRounds} quiet in a row)` : ""}`,
        `Champion: ${view.championVersion ? `v${view.championVersion}` : "none yet"}`,
        `Model: ${view.model ?? "the backend's default at each call (this run was made before models were saved)"} on ${view.backend}`,
        `Calls: ${view.calls} of ${view.maxCalls}`,
        `Last decision: ${view.lastDecision ?? "none yet"}`,
        ...(view.error ? [`Error: ${view.error}`] : []),
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    }
    case "stop": {
      if (args.positional.length !== 1) throw new UsageError("bruteforce-spec stop needs exactly one run folder.");
      const folder = new RunFolder(resolve(args.positional[0]!));
      await folder.loadState();
      await folder.requestStop();
      const running = await folder.lockHolder();
      if (args.json) process.stdout.write(`${JSON.stringify({ run: folder.dir, stopRequested: true, running: Boolean(running) })}\n`);
      else process.stdout.write(running ? "Stop requested. The run finishes its current calls, saves and exits.\n" : "Stop flag written. The run is not running now; bruteforce-spec run clears the flag and continues.\n");
      return 0;
    }
    default:
      throw new UsageError(`Unknown command: ${command}. Run bruteforce-spec --help.`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const json = process.argv.includes("--json");
  const message = (error as Error).message;
  if (json) process.stdout.write(`${JSON.stringify({ event: "failed", error: message })}\n`);
  process.stderr.write(`${message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : error instanceof RunningError ? 3 : 1;
}
