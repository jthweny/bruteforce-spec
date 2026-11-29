import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { jsonEvents } from "./detach.ts";
import { scrubListEntry, scrubStatusView, type StatusView } from "./run.ts";
import { MAX_ROUND_WIDTH, MIN_ROUND_WIDTH } from "./round-width.ts";
import { BACKENDS } from "./settings.ts";

/** How the MCP server reaches the CLI. Tests swap in a recorder. */
export interface CliHost {
  /** Runs `bruteforce-spec <args>` to completion. Every call here returns within seconds. */
  run(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }>;
  read(path: string): Promise<string | undefined>;
}

export function processHost(): CliHost {
  // The same CLI this process is running: `node dist/cli.js` or `bun src/cli.ts`.
  const [executable, script] = [process.execPath, process.argv[1]!];
  return {
    run(args, cwd) {
      const { promise, resolve: done } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
      execFile(executable, [script, ...args], { cwd, timeout: 90_000 }, (error, stdout, stderr) => {
        done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
      });
      return promise;
    },
    async read(path) { try { return await readFile(path, "utf8"); } catch { return undefined; } },
  };
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const failure = (value: string) => ({ content: [{ type: "text" as const, text: value }], isError: true });

/**
 * The universal adapter: tools that each call the CLI and return within
 * seconds. No tool waits for a run, because MCP clients time out (Codex after 60 s
 * by default) and a run takes hours; starting and resuming use `--detach`.
 */
export function createMcpServer(host: CliHost = processHost(), cwd = process.cwd(), version = "0.0.0"): McpServer {
  const server = new McpServer({ name: "bruteforce-spec", version });

  /** `bruteforce-spec status --json` prints exactly a StatusView. */
  async function status(run: string): Promise<{ folder: string; view: StatusView } | { error: string }> {
    const folder = resolve(cwd, run);
    const result = await host.run(["status", folder, "--json"], cwd);
    if (result.code !== 0) return { error: result.stderr.trim() || result.stdout.trim() || "bruteforce-spec status failed." };
    const view = scrubStatusView(JSON.parse(result.stdout) as StatusView);
    return { folder, view };
  }

  async function detached(args: string[]): Promise<{ run: string } | { error: string }> {
    const result = await host.run([...args, "--detach", "--json"], cwd);
    const events = jsonEvents(result.stdout);
    const started = events.find(event => event.event === "detached");
    if (result.code === 0 && typeof started?.run === "string") return { run: started.run };
    const failed = events.find(event => event.event === "failed");
    return { error: `bruteforce-spec did not start: ${typeof failed?.error === "string" ? failed.error : result.stderr.trim() || result.stdout.trim() || "no output"}` };
  }

  server.registerTool("spec_start", {
    title: "Start a spec run",
    description: "Start turning an idea into a build spec. Returns the run folder at once; the run continues in the background for a long time (often hours). Then call spec_status. When it reports awaiting-answers, show the user the intent and questions word for word, then call spec_answer with their reply. To let the user watch every call live, call spec_dashboard and give them the URL. "
      + "Before calling spec_start, ask the user whether they want to use the auto_scan feature (so bruteforce-spec runs a read-only agent to scan the repository for relevant context files automatically) or tell you specifically which files or topics to look for as context. If the user has already instructed you to look through the repository for context files to add, do NOT set auto_scan — pass the files you found in context instead. "
      + "Set no_hedge to true for almost every run; leave it off only when the idea is mainly about taste rather than function, such as frontend or visual design, branding or copywriting.",
    inputSchema: {
      idea: z.string().min(1).describe("The idea as text, or the path of an idea file"),
      model: z.string().optional().describe("Model id for every call; the backend's default if left out"),
      backend: z.enum(BACKENDS).optional().describe("Who runs the model calls; auto-detected if left out"),
      no_ask: z.boolean().optional().describe("Skip the pause for the user's answers after the intent step"),
      no_hedge: z.boolean().optional().describe("Strip caution and hedging from idea.md before any step reads it, so the run doesn't drift toward overly safe, watered-down answers. "
        + "Use it by default: pass true for nearly every idea (backends, tools, infrastructure, security, data, automation, products). "
        + "Leave it off only for work that is mostly about look and feel, like frontend or visual design, styling, branding or copy, where cautious wording is part of the brief"),
      time_limit_minutes: z.number().int().positive().optional().describe("Soft cap on the run's active time, in minutes; the spec is always written"),
      context: z.array(z.string().min(1)).optional().describe("Extra files every prompt sees (paths)"),
      auto_scan: z.boolean().optional().describe("Have bruteforce-spec run a read-only agent to scan the repository and attach relevant context files automatically before the run starts. Before calling spec_start, ask the user whether they want auto_scan or want to specify which files or information to look for. Leave auto_scan off (false or omitted) if the user already instructed you to find or gather the context files yourself — pass those paths in context instead"),
      scan_prompt: z.string().min(1).optional().describe("Specific instructions telling the auto-scanner what information, code, or files to look for in the repository (implies auto_scan: true). Leave unset when you already gathered the context files yourself"),
      requests_per_round: z.number().int().min(1).max(MAX_ROUND_WIDTH).optional()
        .describe(`Parallel requests in each challenge round; a merge call then works their notes into the champion. Default: ${MIN_ROUND_WIDTH}, one more per hour of time limit past the first, up to ${MAX_ROUND_WIDTH}`),
      parallel: z.number().int().positive().optional().describe("Calls running at the same time; defaults to requests_per_round so a round goes out at once"),
    },
  }, async ({ idea, model, backend, no_ask, no_hedge, time_limit_minutes, context, auto_scan, scan_prompt, requests_per_round, parallel }) => {
    const scanPrompt = scan_prompt?.trim() ? scan_prompt.trim() : undefined;
    const started = await detached(["new", idea, ...(model ? ["--model", model] : []), ...(backend ? ["--backend", backend] : []), ...(no_ask ? ["--no-ask"] : []), ...(no_hedge ? ["--no-hedge"] : []),
      ...(time_limit_minutes ? ["--time-limit", `${time_limit_minutes}m`] : []), ...(context?.length ? ["--context", context.join(",")] : []),
      ...(auto_scan ? ["--auto-scan"] : []), ...(scanPrompt ? ["--scan-prompt", scanPrompt] : []),
      ...(requests_per_round ? ["--seeds-per-round", String(requests_per_round)] : []), ...(parallel ? ["--parallel", String(parallel)] : [])]);
    if ("error" in started) return failure(started.error);
    return text(JSON.stringify({ run: started.run, next: "Call spec_status with this run folder now and then until it is awaiting-answers or completed." }));
  });

  server.registerTool("spec_status", {
    title: "Spec run status",
    description: "The status, stage, round, call count and last decision of a spec run. When status is awaiting-answers it also returns intent.md: show it to the user word for word, then pass their answers to spec_answer. For a live view of every call, spec_dashboard gives the user a URL.",
    inputSchema: { run: z.string().min(1).describe("The run folder from spec_start") },
  }, async ({ run }) => {
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const intent = found.view.status === "awaiting-answers" ? await host.read(join(found.folder, "intent.md")) : undefined;
    return text(JSON.stringify({ ...found.view, ...(intent ? { intent } : {}) }, null, 2));
  });

  server.registerTool("spec_answer", {
    title: "Answer the intent questions",
    description: "Continue a run that is awaiting-answers. The answers are saved word for word in intent.md and outrank the model's guesses. Pass an empty string to go on with no answers.",
    inputSchema: { run: z.string().min(1).describe("The run folder"), answers: z.string().describe("The user's answers, word for word") },
  }, async ({ run, answers }) => {
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const { folder, view } = found;
    if (view.status !== "awaiting-answers" || view.pid) return failure(`The run is ${view.status}${view.pid ? " and its process is still running" : ""}, not waiting for answers.`);
    const resumed = await detached(["run", folder, "--answers", answers]);
    if ("error" in resumed) return failure(resumed.error);
    return text(JSON.stringify({ run: folder, next: "The run continues in the background. Call spec_status later, and spec_result once it is completed." }));
  });

  server.registerTool("spec_result", {
    title: "Spec run result",
    description: "The finished spec.md and the run report. Only works once spec_status says completed.",
    inputSchema: { run: z.string().min(1).describe("The run folder") },
  }, async ({ run }) => {
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const { folder, view } = found;
    if (view.status !== "completed") return failure(`The run is ${view.status} at stage ${view.stage}; there is no final spec yet.`);
    const spec = await host.read(join(folder, "spec.md"));
    return text(`# Report\n\n${view.report ?? ""}\n# spec.md (${join(folder, "spec.md")})\n\n${spec ?? "(spec.md is missing)"}`);
  });

  server.registerTool("spec_dashboard", {
    title: "Open the bruteforce-spec dashboard",
    description: "Starts the local web dashboard (or reuses the one already running) and returns its URL. In it the user can start runs, answer the intent questions, stop and resume runs, and watch every call's thinking and output live.",
    inputSchema: { open: z.boolean().optional().describe("Open it in the user's browser (default true)") },
  }, async ({ open }) => {
    const result = await host.run(["dashboard", "--detach", "--json", ...(open === false ? ["--no-open"] : [])], cwd);
    const url = jsonEvents(result.stdout).find(event => event.event === "dashboard")?.url;
    if (result.code !== 0 || typeof url !== "string") return failure(`The dashboard did not start: ${result.stderr.trim() || result.stdout.trim() || "no output"}`);
    return text(JSON.stringify({ url }));
  });

  server.registerTool("spec_list", {
    title: "List spec runs",
    description: "Every run folder with its status, stage and call count, newest first.",
    inputSchema: {},
  }, async () => {
    const result = await host.run(["list", "--json"], cwd);
    if (result.code !== 0) return failure(result.stderr.trim() || result.stdout.trim() || "bruteforce-spec list failed.");
    const runs = (JSON.parse(result.stdout) as { stage?: string; lastDecision?: string }[]).map(scrubListEntry);
    return text(JSON.stringify(runs));
  });

  server.registerTool("spec_stop", {
    title: "Stop a spec run",
    description: "Asks a run to stop: its running calls finish and are saved, then it exits. spec_resume continues it later without repeating finished calls.",
    inputSchema: { run: z.string().min(1).describe("The run folder") },
  }, async ({ run }) => {
    const result = await host.run(["stop", resolve(cwd, run), "--json"], cwd);
    if (result.code !== 0) return failure(result.stderr.trim() || result.stdout.trim() || "bruteforce-spec stop failed.");
    return text(result.stdout.trim());
  });

  server.registerTool("spec_resume", {
    title: "Resume, keep going or follow up on a spec run",
    description: "Continues a run in the background. A stopped or failed run picks up where it left off; only the limits may change. "
      + "To adjust the plan or keep going, pass follow_up (the user's words, saved verbatim and worked into the champion by the next rounds) and/or more_rounds. "
      + "That also works on a completed run: it reopens the challenge rounds (3 more unless more_rounds says otherwise) and writes spec.md again; the earlier spec stays in passes/. "
      + "A running run must be stopped with spec_stop first.",
    inputSchema: {
      run: z.string().min(1).describe("The run folder"),
      follow_up: z.string().optional().describe("How the spec should change or what to add, in the user's words"),
      more_rounds: z.number().int().positive().optional().describe("Extra challenge rounds past the current cap"),
      max_calls: z.number().int().positive().optional().describe("New hard stop for the whole run; grows by itself to fit a follow-up when left out"),
      max_rounds: z.number().int().positive().optional().describe("New hard stop for the challenge rounds"),
      time_limit_minutes: z.number().int().positive().optional().describe("New soft cap on active time, in minutes; grows by itself to fit a follow-up when left out"),
      call_timeout_minutes: z.number().int().positive().optional().describe("New time limit for one call, in minutes"),
      parallel: z.number().int().positive().optional().describe("Calls running at the same time"),
    },
  }, async ({ run, follow_up, more_rounds, max_calls, max_rounds, time_limit_minutes, call_timeout_minutes, parallel }) => {
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const { folder, view } = found;
    const followUp = follow_up?.trim() ? follow_up : undefined;
    const keepGoing = followUp !== undefined || more_rounds !== undefined;
    if (view.status === "completed" && !keepGoing) return failure("The run is complete. Pass follow_up or more_rounds to keep it going.");
    if (view.status !== "stopped" && view.status !== "failed" && view.status !== "completed") {
      return failure(`The run is ${view.status}. ${view.status === "running" ? "Stop it with spec_stop first; " : "Answer its questions with spec_answer first; "}then continue it.`);
    }
    const resumed = await detached(["run", folder,
      ...(followUp === undefined ? [] : ["--follow-up", followUp]), ...(more_rounds ? ["--more-rounds", String(more_rounds)] : []),
      ...(max_calls ? ["--max-calls", String(max_calls)] : []), ...(max_rounds ? ["--max-rounds", String(max_rounds)] : []),
      ...(time_limit_minutes ? ["--time-limit", `${time_limit_minutes}m`] : []), ...(call_timeout_minutes ? ["--call-timeout", `${call_timeout_minutes}m`] : []),
      ...(parallel ? ["--parallel", String(parallel)] : [])]);
    if ("error" in resumed) return failure(resumed.error);
    return text(JSON.stringify({ run: folder, next: keepGoing ? "The follow-up is saved and the run keeps going in the background. Call spec_status later, and spec_result once it is completed again." : "The run continues in the background. Call spec_status later." }));
  });

  return server;
}

export async function serveMcp(version: string): Promise<void> {
  await createMcpServer(processHost(), process.cwd(), version).connect(new StdioServerTransport());
}
