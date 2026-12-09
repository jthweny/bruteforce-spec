#!/usr/bin/env node
import { resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { resolveBackend } from "./backends/index.ts";
import { startDetached } from "./detach.ts";
import { execute, finish, makeUi, pinModel } from "./execute.ts";
import { loadSavedCredentials } from "./env.ts";
import { serveMcp } from "./mcp.ts";
import { mimicGuidePathProblem } from "./mimic-guide-input.ts";
import { readdir } from "node:fs/promises";
import { DEFAULT_PORT, ensureDashboard, openBrowser } from "./dashboard/launch.ts";
import { serveDashboard } from "./dashboard/server.ts";
import { listRuns } from "./runs.ts";
import { listChains, loadChain, requestChainStop, runChain } from "./chain.ts";
import { createRun, recordAnswers, recordFollowUp, scrubListEntry, scrubStatusView, statusOf } from "./run.ts";
import { loadSettings, resumeSettings } from "./settings.ts";
import { RunFolder, RunningError } from "./store.ts";
import { AGENTS, defaultContext, detectAgents, install, type Agent } from "./install.ts";
import { flagHelp, SETTING_FLAGS } from "./flags.ts";
import { runEvolutionLoop } from "./loop.ts";
import { hasUnfinishedBuild, prepareResume } from "./resume-plan.ts";
import type { CallRecord } from "./caller.ts";
import { runWizard } from "./wizard.ts";

const VALUE_FLAGS: Record<string, true> = { answers: true, port: true, "follow-up": true, "more-rounds": true, loops: true, "clone-dir": true, ...Object.fromEntries(SETTING_FLAGS.filter(flag => flag.value).map(flag => [flag.name, true])) };
/** Flags about the command itself; every other flag is a run setting. */
const COMMAND_FLAGS = ["json", "help", "detach", "version", "all", "no-open", "clone", "chat-more"] as const;
type CommandFlag = (typeof COMMAND_FLAGS)[number];
const BOOL_FLAGS: Record<string, true> = Object.fromEntries([...SETTING_FLAGS.filter(flag => !flag.value).map(flag => flag.name), ...COMMAND_FLAGS].map(flag => [flag, true]));

const HELP = `bruteforce-loop turns a rough idea into a spec you can build from (and optionally implements and verifies it in parallel worktrees).

Usage
  bruteforce-loop                                        At a terminal: a step-by-step flow (dashboard or terminal, idea, files, minutes, model)
  bruteforce-loop new <idea file or "text"> [settings]   Start a run and do the intent step (no idea at a terminal: the step-by-step flow)
  bruteforce-loop new --mimic-url <url> [--build]        Recreate a public website page and the backend behind it in the current project; an extra brief is optional
  bruteforce-loop new --mimic-guide <project-file>       Recreate documented behavior from a local redacted guide, with or without a public --mimic-url
  bruteforce-loop run <run-folder> [--answers "..."]     Run every remaining stage, or resume
  bruteforce-loop run <run-folder> --answers "..." --chat-more
                                                         Brainstorm runs: save the answers and keep talking; the model
                                                         asks its next batch instead of starting to plan
  bruteforce-loop loop [idea] [--loops <n>] [--clone]    Scout the repository and write a spec plan. Review its items
                                                         or use --auto-approve small,medium; build only selected work
  bruteforce-loop run <run-folder> --follow-up "..." [--more-rounds <n>]
                                                         Keep going with an adjustment: it is logged as a must note and
                                                         merged in; a finished run reopens its rounds (3 more unless set)
  bruteforce-loop run <run-folder> --more-rounds <n>     Keep going for n more rounds, also after the spec is written
  bruteforce-loop status <run-folder>                    Show the stage, round, calls and last decision
  bruteforce-loop stop <run-folder>                      Let running calls finish, then stop
  bruteforce-loop sequence run <sequence-folder>         Run the steps of a sequence in order (the dashboard starts these): each step
                                                         is its own run and is handed the research report and spec of the steps before
  bruteforce-loop sequence stop <sequence-folder>        Stop the step that is running and the sequence with it
  bruteforce-loop sequence list [--out <folder>]         Every sequence with its status and steps
  bruteforce-loop list                                   List the run folders under --out with their status
  bruteforce-loop dashboard [--port <n>] [--no-open]     Serve the web dashboard to start, answer, stop and watch runs [port ${DEFAULT_PORT}]
  bruteforce-loop mcp                                    Serve the MCP tools (spec_start, spec_status, spec_answer, spec_result, spec_dashboard, ...) on stdio
  bruteforce-loop install <agent> | --all                Add /spec, the skill and the MCP server to ${AGENTS.join(", ")}

  --detach                   With new or run: start in the background and return once the run folder exists;
                             with dashboard: reuse or start one in the background, print its URL and return
  --json                     Print JSON lines instead of text

Settings (defaults in brackets; bruteforce-loop.json in this folder or your home folder also works)
${SETTING_FLAGS.map(flag => `  ${flagHelp(flag)}`).join("\n")}

On resume, limits and models, thinking or verification options for stages still ahead may change. Answered and in-flight stages stay locked.
Thinking is max for planning stages; post-seeding web research defaults to low (--web-research-thinking).
`;

class UsageError extends Error {}

type ParsedArgs = { positional: string[]; options: Record<string, unknown>; answers?: string; port?: string; followUp?: string; moreRounds?: string; loops?: string; cloneDir?: string } & Record<CommandFlag, boolean>;

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const options: Record<string, unknown> = {};
  const flags: Record<CommandFlag, boolean> = { json: false, help: false, detach: false, version: false, all: false, "no-open": false, clone: false, "chat-more": false };
  const command: Pick<ParsedArgs, "answers" | "port" | "followUp" | "moreRounds" | "loops" | "cloneDir"> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith("--") || arg === "-") { if (arg === "-h") flags.help = true; else positional.push(arg); continue; }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (Object.hasOwn(BOOL_FLAGS, name)) {
      if ((COMMAND_FLAGS as readonly string[]).includes(name)) {
        if (eq !== -1) throw new UsageError(`--${name} takes no value.`);
        flags[name as CommandFlag] = true;
      } else {
        const text = eq === -1 ? "true" : arg.slice(eq + 1);
        if (text !== "true" && text !== "false") throw new UsageError(`--${name} expects true or false.`);
        options[name] = text === "true";
      }
      continue;
    }
    if (!Object.hasOwn(VALUE_FLAGS, name)) throw new UsageError(`Unknown option: --${name}. Run bruteforce-spec --help.`);
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      if (i + 1 >= argv.length) throw new UsageError(`--${name} needs a value.`);
      value = argv[++i]!;
    }
    if (name === "mimic-guide") {
      const problem = mimicGuidePathProblem(value);
      if (problem) throw new UsageError(problem);
    }
    if (name === "answers") command.answers = value;
    else if (name === "port") command.port = value;
    else if (name === "follow-up") command.followUp = value;
    else if (name === "more-rounds") command.moreRounds = value;
    else if (name === "loops") command.loops = value;
    else if (name === "clone-dir") command.cloneDir = value;
    else if (name === "context") options.context = [...(options.context as string[] | undefined ?? []), ...value.split(",").map(item => item.trim()).filter(Boolean)];
    else if (name === "auto-approve" && !value) options[name] = [];
    else options[name] = value;
  }
  return { positional, options, ...flags, ...command };
}

/** Starts `new` or `run` in the background and returns as soon as it has a run folder. */
async function detached(command: "new" | "run" | "loop", rest: string[], positional: string[], json: boolean): Promise<number> {
  // Keep a setting's literal value intact when startDetached strips transport flags and splits at "--".
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("--") || !Object.hasOwn(VALUE_FLAGS, arg.slice(2))) continue;
    const value = rest[i + 1]!;
    if (value.startsWith("--")) rest.splice(i, 2, `${arg}=${value}`);
    else i++;
  }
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
  await loadSavedCredentials();
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  if (command === "--version" || command === "-v" || args.version) { process.stdout.write(`${packageJson.version}\n`); return 0; }
  // No command (or `new` without an idea) at a terminal: the step-by-step flow, which starts by offering the dashboard.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !args.json && !args.detach && !args.help;
  if (interactive && (!command || (command === "new" && !args.positional.length && !Object.keys(args.options).length))) return runWizard();
  if (!command || command === "--help" || command === "-h" || command === "help" || args.help) { process.stdout.write(HELP); return command ? 0 : 2; }
  if (args.options["mimic-guide"] !== undefined && command !== "new" && command !== "loop") throw new UsageError("--mimic-guide is a start-only setting. The guide is locked on resume.");
  if (args.detach && (command === "new" || command === "run" || command === "loop")) return detached(command, rest, args.positional, args.json);
  if (args.detach && command !== "dashboard") throw new UsageError("--detach works with bruteforce-spec new, run, loop and dashboard.");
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
      if (args.answers !== undefined || args.followUp !== undefined || args.moreRounds !== undefined || args["chat-more"]) throw new UsageError("--answers, --chat-more, --follow-up and --more-rounds belong to bruteforce-spec run.");
      const settings = await loadSettings(args.options);
      if (!args.positional.length && !settings.mimicUrl && !settings.mimicGuide) throw new UsageError("bruteforce-spec new needs an idea file, idea text, --mimic-url or --mimic-guide.");
      settings.backend = resolveBackend(settings);
      await pinModel(settings, ui);
      const { folder } = await createRun(args.positional, settings);
      ui.emit({ event: "created", run: folder.dir });
      if (!args.json) process.stdout.write(`Run folder: ${folder.dir}\n`);
      return finish(folder, await execute(folder, ui), ui, args.json);
    }
    case "loop": {
      if (args.answers !== undefined || args.followUp !== undefined || args.moreRounds !== undefined || args["chat-more"]) {
        throw new UsageError("--answers, --chat-more, --follow-up and --more-rounds belong to bruteforce-spec run.");
      }
      const probeSettings = await loadSettings(args.options);
      const loopsCount = args.loops === undefined ? (probeSettings.autoApprove.length ? 3 : 1) : Number(args.loops);
      if (!Number.isSafeInteger(loopsCount) || loopsCount < 1) throw new UsageError("--loops needs a whole number above 0.");
      const backend = resolveBackend(probeSettings);
      return runEvolutionLoop({
        ideaArgs: args.positional,
        rawSettings: { ...args.options, backend },
        loops: loopsCount,
        clone: args.cloneDir ? args.cloneDir : args.clone,
        cwd: process.cwd(),
        ui,
        json: args.json,
      });
    }
    case "run": {
      if (args.positional.length !== 1) throw new UsageError("bruteforce-spec run needs exactly one run folder.");
      const folder = new RunFolder(resolve(args.positional[0]!));
      const keepGoing = args.followUp !== undefined || args.moreRounds !== undefined;
      if (keepGoing && (args.answers !== undefined || args["chat-more"])) throw new UsageError("Send --answers first; add a follow-up once the run has gone on.");
      if (args.moreRounds !== undefined && !/^[1-9]\d*$/.test(args.moreRounds)) throw new UsageError("--more-rounds needs a whole number above 0.");
      const outcome = await execute(folder, ui, async state => {
        try {
          const calls = (await Promise.all((await readdir(folder.file("calls")).catch(() => [])).filter(name => name.endsWith(".json")).map(async name => {
            try { return JSON.parse(await folder.read(`calls/${name}`)) as CallRecord; } catch { return undefined; }
          }))).filter(call => call !== undefined);
          state.settings = prepareResume(state, calls, args.options, { keepGoing }).settings;
        } catch (error) { throw new UsageError((error as Error).message); }
        if (args.options.parallel !== undefined) state.parallel = state.settings.parallel;
        // Only runs made before models were saved (they have no backend either) are pinned on resume.
        // A newer run without a model ran on the backend's built-in default all along; pinning now could switch it.
        if (state.settings.backend === undefined) await pinModel(state.settings, ui);
        if (state.status === "completed" && !keepGoing && !hasUnfinishedBuild(state)) {
          throw new UsageError(`This run is complete. The spec is in ${folder.file("spec.md")}.\nTo keep going: bruteforce-spec run ${JSON.stringify(folder.dir)} --follow-up "what to change" (or --more-rounds <n>).`);
        }
        await recordAnswers(folder, state, args.answers, { chatMore: args["chat-more"] });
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
    case "sequence": {
      const [action, target] = args.positional;
      if (action === "list") {
        const chains = await listChains(await outFolder(args.options));
        if (args.json) process.stdout.write(`${JSON.stringify(chains)}\n`);
        else process.stdout.write(chains.length ? `${chains.map(chain => `${chain.id}  ${chain.status}  ${chain.steps.map(step => `${step.label}: ${step.status}`).join(" → ")}`).join("\n")}\n` : "No sequences yet.\n");
        return 0;
      }
      if ((action !== "run" && action !== "stop") || !target || args.positional.length !== 2) throw new UsageError("Use bruteforce-spec sequence run <sequence-folder>, sequence stop <sequence-folder> or sequence list.");
      const dir = resolve(target);
      await loadChain(dir).catch(() => { throw new UsageError(`Not a sequence folder: ${target}`); });
      if (action === "stop") {
        await requestChainStop(dir);
        process.stdout.write(args.json ? `${JSON.stringify({ sequence: dir, stopRequested: true })}\n` : "Stop requested. The running step finishes its current calls and stops; the sequence stops with it.\n");
        return 0;
      }
      if (args.json) process.stdout.write(`${JSON.stringify({ event: "sequence", sequence: dir })}\n`);
      const chain = await runChain(dir, { log: line => { process.stdout.write(args.json ? `${JSON.stringify({ event: "step", message: line })}\n` : `${line}\n`); } });
      process.stdout.write(args.json ? `${JSON.stringify({ event: chain.status, sequence: dir })}\n` : `Sequence ${chain.status}.\n`);
      return chain.status === "failed" ? 1 : 0;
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
