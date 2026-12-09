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
import { mimicGuidePathProblem } from "./mimic-guide-input.ts";
import { DEFAULT_MIMIC_IDEA, DEFAULT_MIMIC_PAGES, MAX_MIMIC_PAGES, mimicUrlProblem } from "./mimic-url.ts";
import { DEFAULT_PROPOSE_IDEA, PROPOSAL_SIZES } from "./taste.ts";
import { hasUnfinishedBuild } from "./resume-plan.ts";
import type { RunState } from "./store.ts";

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
import { resumeArgs } from "./resume-args.ts";
export function createMcpServer(host: CliHost = processHost(), cwd = process.cwd(), version = "0.0.0"): McpServer {
  const server = new McpServer({ name: "bruteforce-loop", version });

  /** `bruteforce-loop status --json` prints exactly a StatusView. */
  async function status(run: string): Promise<{ folder: string; view: StatusView } | { error: string }> {
    const folder = resolve(cwd, run);
    const result = await host.run(["status", folder, "--json"], cwd);
    if (result.code !== 0) return { error: result.stderr.trim() || result.stdout.trim() || "bruteforce-loop status failed." };
    const view = scrubStatusView(JSON.parse(result.stdout) as StatusView);
    return { folder, view };
  }

  async function detached(args: string[], guideIdea?: string): Promise<{ run: string } | { error: string }> {
    try {
      const result = await host.run([...args, "--detach", "--json", ...(guideIdea === undefined ? [] : ["--", guideIdea])], cwd);
      const events = jsonEvents(result.stdout);
      const started = events.find(event => event.event === "detached");
      if (result.code === 0 && typeof started?.run === "string") return { run: started.run };
      if (guideIdea === undefined) {
        const failed = events.find(event => event.event === "failed");
        return { error: `bruteforce-loop did not start: ${typeof failed?.error === "string" ? failed.error : result.stderr.trim() || result.stdout.trim() || "no output"}` };
      }
    } catch (error) {
      if (guideIdea === undefined) throw error;
    }
    return { error: "The run did not start. Check the local guide file and run settings." };
  }

  server.registerTool("spec_start", {
    title: "Start a spec run",
    description: "Turn an idea into a spec. Returns the run folder at once. Call spec_status to follow it. At awaiting-answers, show the user the saved spec and its review items in propose mode, or the intent questions in a plain run. Pass their reply to spec_answer. Call spec_dashboard for the live view. "
      + "Set brainstorm when the user wants to talk the idea through first: the pause after the intent step then comes back in batches until they choose to start planning. "
      + "Before calling spec_start, ask the user whether they want to use the auto_scan feature (so bruteforce-spec runs a read-only agent to scan the repository for relevant context files automatically) or tell you specifically which files or topics to look for as context. If the user has already instructed you to look through the repository for context files to add, do NOT set auto_scan — pass the files you found in context instead. "
      + "Set no_hedge to true for almost every run; leave it off only when the idea is mainly about taste rather than function, such as frontend or visual design, branding or copywriting.",
    inputSchema: {
      idea: z.string().min(1).optional().describe("The idea as text or a file path; optional with mimic_url, mimic_guide, propose or loops"),
      mimic_url: z.string().optional().describe("Public HTTP(S) page to capture as the visual, interaction and backend reference for this run. The run also reads its scripts and public source maps (rebuilding the original client source), robots.txt, published API docs, linked documentation and up to four public GET endpoints; a JavaScript-only page is rendered in Browserbase when its keys are set"),
      mimic_guide: z.string().optional().describe("Project-relative path to a redacted .md or .txt walkthrough of screens or documented API behavior. Pass the path only, never evidence text, credentials or a URL. Disables planning web tools."),
      mimic_signed_in: z.boolean().optional().describe("Capture mimic_url with the Browserbase sign-in the user saved for that site in the dashboard. Only set it when the user asks for the signed-in page; its text is saved with the run and sent to the model"),
      mimic_pages: z.number().int().min(1).max(MAX_MIMIC_PAGES).optional().describe(`Most pages to capture from the mimic_url site by following its sitemap and same-site links under robots.txt; 1 captures only the page given. Default ${DEFAULT_MIMIC_PAGES}`),
      model: z.string().optional().describe("Model id for every call; the backend's default if left out"),
      backend: z.enum(BACKENDS).optional().describe("Who runs the model calls; auto-detected if left out"),
      no_ask: z.boolean().optional().describe("Skip the pause for the user's answers after the intent step"),
      brainstorm: z.boolean().optional().describe("Make the pause after the intent step a brainstorm: the model plays back what it understood, lays out approaches and asks sharper questions in batches; after each batch the user starts planning or keeps talking (spec_answer chat_more)"),
      no_hedge: z.boolean().optional().describe("Strip caution and hedging from idea.md before any step reads it, so the run doesn't drift toward overly safe, watered-down answers. "
        + "Use it by default: pass true for nearly every idea (backends, tools, infrastructure, security, data, automation, products). "
        + "Leave it off only for work that is mostly about look and feel, like frontend or visual design, styling, branding or copy, where cautious wording is part of the brief"),
      time_limit_minutes: z.number().int().positive().optional().describe("Soft cap on the run's active time, in minutes; the spec is always written"),
      context: z.array(z.string().min(1)).optional().describe("Extra files every prompt sees (paths)"),
      auto_scan: z.boolean().optional().describe("Have bruteforce-spec run a read-only agent to scan the repository and attach relevant context files automatically before the run starts. Before calling spec_start, ask the user whether they want auto_scan or want to specify which files or information to look for. Leave auto_scan off (false or omitted) if the user already instructed you to find or gather the context files yourself — pass those paths in context instead"),
      scan_prompt: z.string().min(1).optional().describe("Specific instructions telling the auto-scanner what information, code, or files to look for in the repository (implies auto_scan: true). Leave unset when you already gathered the context files yourself"),
      deep_scan: z.boolean().optional().describe("Run parallel personality scouts to synthesize and refresh a bounded Codebase Map in AGENTS.md before planning"),
      sync_agents: z.boolean().optional().describe("Sync the merged Codebase Map section back into the repository's AGENTS.md"),
      propose: z.boolean().optional().describe("Write spec.md first, then select its work items manually or with auto_approve. Only selected work goes to implementation."),
      quick_spec: z.boolean().optional().describe("Write the spec directly from the brief and context without iterative planning rounds"),
      auto_approve: z.array(z.enum(PROPOSAL_SIZES)).optional().describe("Unattended mode: auto-approve proposals in these size tiers (e.g. ['small','medium']) using the project taste ledger"),
      max_approve: z.number().int().positive().optional().describe("Cap on proposals auto-approved in one run (default 3)"),
      build: z.boolean().optional().describe("Implement the finished spec using isolated git worktree sub-agents, merge, and verify"),
      verify_cmd: z.string().min(1).optional().describe("Shell command run inside the integration worktree to verify built changes"),
      e2e_cmd: z.string().min(1).optional().describe("Optional end-to-end command run after verify_cmd during build"),
      loops: z.number().int().positive().optional().describe("Run iterative evolution loops (`bruteforce-spec loop --loops N`)"),
      clone: z.boolean().optional().describe("With loops: clone the repository via git clone --local into a sandbox folder first"),
      requests_per_round: z.number().int().min(1).max(MAX_ROUND_WIDTH).optional()
        .describe(`Parallel requests in each challenge round; a merge call then works their notes into the champion. Default: ${MIN_ROUND_WIDTH}, one more per hour of time limit past the first, up to ${MAX_ROUND_WIDTH}`),
      parallel: z.number().int().positive().optional().describe("Calls running at the same time; defaults to requests_per_round so a round goes out at once"),
    },
  }, async ({ idea, mimic_url, mimic_guide, mimic_signed_in, mimic_pages, model, backend, no_ask, brainstorm, no_hedge, time_limit_minutes, context, auto_scan, scan_prompt, deep_scan, sync_agents, propose, quick_spec, auto_approve, max_approve, build, verify_cmd, e2e_cmd, loops, clone, requests_per_round, parallel }) => {
    if (mimic_url !== undefined) {
      const problem = mimicUrlProblem(mimic_url);
      if (problem) return failure(problem);
    }
    if (mimic_guide !== undefined) {
      const problem = mimicGuidePathProblem(mimic_guide);
      if (problem) return failure(problem);
    }
    const resolvedIdea = idea?.trim() ? idea : (mimic_url || mimic_guide) ? DEFAULT_MIMIC_IDEA : (propose || loops) ? DEFAULT_PROPOSE_IDEA : undefined;
    if (!resolvedIdea) return failure("Provide an idea, a mimic_url or mimic_guide, or enable propose or loops.");
    const scanPrompt = scan_prompt?.trim() ? scan_prompt.trim() : undefined;
    const verifyCmd = verify_cmd?.trim() ? verify_cmd.trim() : undefined;
    const e2eCmd = e2e_cmd?.trim() ? e2e_cmd.trim() : undefined;
    const subcommand = loops ? "loop" : "new";
    const started = await detached([
      subcommand,
      ...(mimic_guide === undefined ? [resolvedIdea] : []),
      ...(mimic_url ? ["--mimic-url", mimic_url.trim()] : []),
      ...(mimic_guide === undefined ? [] : ["--mimic-guide", mimic_guide.trim()]),
      ...(mimic_signed_in && mimic_url ? ["--mimic-signed-in"] : []),
      ...(mimic_pages && mimic_url ? ["--mimic-pages", String(mimic_pages)] : []),
      ...(model ? ["--model", model] : []),
      ...(backend ? ["--backend", backend] : []),
      ...(no_ask === undefined ? [] : [no_ask ? "--no-ask" : "--no-ask=false"]),
      ...(brainstorm ? ["--brainstorm"] : []),
      ...(no_hedge ? ["--no-hedge"] : []),
      ...(time_limit_minutes ? ["--time-limit", `${time_limit_minutes}m`] : []),
      ...(context?.length ? ["--context", context.join(",")] : []),
      ...(auto_scan ? ["--auto-scan"] : []),
      ...(scanPrompt ? ["--scan-prompt", scanPrompt] : []),
      ...(deep_scan === undefined ? [] : [deep_scan ? "--deep-scan" : "--deep-scan=false"]),
      ...(sync_agents === undefined ? [] : [sync_agents ? "--sync-agents" : "--sync-agents=false"]),
      ...(propose && !loops ? ["--propose"] : []),
      ...(quick_spec === undefined ? [] : [quick_spec ? "--quick-spec" : "--quick-spec=false"]),
      ...(auto_approve?.length ? ["--auto-approve", auto_approve.join(",")] : auto_approve ? ["--auto-approve="] : []),
      ...(max_approve ? ["--max-approve", String(max_approve)] : []),
      ...(build === undefined ? [] : [build ? "--build" : "--build=false"]),
      ...(verifyCmd ? ["--verify-cmd", verifyCmd] : []),
      ...(e2eCmd ? ["--e2e-cmd", e2eCmd] : []),
      ...(loops ? ["--loops", String(loops)] : []),
      ...(clone && loops ? ["--clone"] : []),
      ...(requests_per_round ? ["--seeds-per-round", String(requests_per_round)] : []),
      ...(parallel ? ["--parallel", String(parallel)] : []),
    ], mimic_guide === undefined ? undefined : resolvedIdea);
    if ("error" in started) return failure(started.error);
    return text(JSON.stringify({ run: started.run, next: "Call spec_status with this run folder now and then until it is awaiting-answers or completed." }));
  });

  server.registerTool("spec_status", {
    title: "Spec run status",
    description: "The stage, round, call count and last decision. A paused spec review includes spec.md and its review items; ask which to approve, reject or defer and why. A paused intent step includes intent.md instead; with brainstorm true, its latest questions are at the end and the user may keep talking. Send the user's decisions with spec_answer.",
    inputSchema: { run: z.string().min(1).describe("The run folder from spec_start") },
  }, async ({ run }) => {
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const rawMemoryCheck = found.view.status === "awaiting-answers" && found.view.stage === "memory"
      ? await host.read(join(found.folder, "memory-check.json"))
      : undefined;
    let memoryCheck: unknown;
    if (rawMemoryCheck) {
      try {
        memoryCheck = JSON.parse(rawMemoryCheck);
      } catch {
        memoryCheck = rawMemoryCheck;
      }
    }
    const intent = found.view.status === "awaiting-answers" && !memoryCheck ? await host.read(join(found.folder, "intent.md")) : undefined;
    const proposals = found.view.status === "awaiting-answers" && !memoryCheck ? await host.read(join(found.folder, "proposals.md")) : undefined;
    const spec = proposals ? await host.read(join(found.folder, "spec.md")) : undefined;
    return text(JSON.stringify({ ...found.view, ...(memoryCheck ? { memoryCheck } : proposals ? { spec, proposals } : intent ? { intent } : {}) }, null, 2));
  });

  server.registerTool("spec_answer", {
    title: "Answer questions or review the spec plan",
    description: "Continue a paused run with the user's intent answers or spec review decisions. For a spec review, send one decision per line, e.g. P-01: approve - needed offline. An empty review defers all items and builds nothing. "
      + "For a brainstorm run (spec_status shows brainstorm true), set chat_more when the user wants to keep talking: the model reads the answers and comes back with its next batch; leave it off to start planning.",
    inputSchema: {
      run: z.string().min(1).describe("The run folder"),
      answers: z.string().describe("The user's answers, word for word"),
      chat_more: z.boolean().optional().describe("Brainstorm runs only: keep talking instead of starting to plan"),
    },
  }, async ({ run, answers, chat_more }) => {
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const { folder, view } = found;
    if (view.status !== "awaiting-answers" || view.pid) return failure(`The run is ${view.status}${view.pid ? " and its process is still running" : ""}, not waiting for answers.`);
    const resumed = await detached(["run", folder, "--answers", answers, ...(chat_more ? ["--chat-more"] : [])]);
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
    const research = await host.read(join(folder, "research-report.md"));
    if (research) return text(`# Report\n\n${view.report ?? ""}\n# research-report.md (${join(folder, "research-report.md")})\n\n${research}`);
    const spec = await host.read(join(folder, "spec.md"));
    const buildDoc = await host.read(join(folder, "build.md"));
    return text(`# Report\n\n${view.report ?? ""}\n# spec.md (${join(folder, "spec.md")})\n\n${spec ?? "(spec.md is missing)"}${buildDoc ? `\n\n# build.md (${join(folder, "build.md")})\n\n${buildDoc}` : ""}`);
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
    description: "Continues a run in the background. Limits and saved-model changes for stages still ahead may change; completed stages stay locked. "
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
      model: z.string().optional().describe("Default model for remaining stages that use it"),
      seed_models: z.string().optional().describe("Comma-separated fallback models for remaining seed and challenge stages"),
      finish_model: z.string().optional().describe("Finishing-stage model"),
      judge_model: z.string().optional().describe("Judge model if judging remains"),
      review_model: z.string().optional().describe("Fresh-review model if review remains"),
      thinking: z.enum(["max", "xhigh", "high", "medium", "low"]).optional().describe("Default thinking for remaining stages"),
      stage_models: z.string().optional().describe("Saved models for upcoming stages, e.g. rounds=model-a|model-b,build=model-c"),
      stage_thinking: z.string().optional().describe("Thinking overrides for upcoming stages"),
      stage_parallel: z.string().optional().describe("At-once overrides for upcoming stages"),
      verify_cmd: z.string().optional().describe("Verification command if build has not started; empty clears it"),
      e2e_cmd: z.string().optional().describe("E2E command if build has not started; empty clears it"),
      build_agents: z.number().int().positive().optional().describe("Build agent cap if build has not started"),
    },
  }, async (args) => {
    const { run, follow_up, more_rounds, max_calls, max_rounds, time_limit_minutes, call_timeout_minutes, parallel } = args;
    const found = await status(run);
    if ("error" in found) return failure(found.error);
    const { folder, view } = found;
    const followUp = follow_up?.trim() ? follow_up : undefined;
    const keepGoing = followUp !== undefined || more_rounds !== undefined;
    const rawState = view.status === "completed" && !keepGoing ? await host.read(join(folder, "state.json")) : undefined;
    const unfinishedBuild = rawState ? (() => { try { return hasUnfinishedBuild(JSON.parse(rawState) as RunState); } catch { return false; } })() : false;
    if (view.status === "completed" && !keepGoing && !unfinishedBuild) return failure("The run is complete. Pass follow_up or more_rounds to keep it going.");
    if (!["stopped", "paused", "failed", "completed"].includes(view.status)) {
      return failure(`The run is ${view.status}. ${view.status === "running" ? "Stop it with spec_stop first; " : "Answer its questions with spec_answer first; "}then continue it.`);
    }
    const settings = {
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.seed_models !== undefined ? { "seed-models": args.seed_models } : {}),
      ...(args.finish_model !== undefined ? { "finish-model": args.finish_model } : {}),
      ...(args.judge_model !== undefined ? { "judge-model": args.judge_model } : {}),
      ...(args.review_model !== undefined ? { "review-model": args.review_model } : {}),
      ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
      ...(args.stage_models !== undefined ? { "stage-models": args.stage_models } : {}),
      ...(args.stage_thinking !== undefined ? { "stage-thinking": args.stage_thinking } : {}),
      ...(args.stage_parallel !== undefined ? { "stage-parallel": args.stage_parallel } : {}),
      ...(args.verify_cmd !== undefined ? { "verify-cmd": args.verify_cmd } : {}),
      ...(args.e2e_cmd !== undefined ? { "e2e-cmd": args.e2e_cmd } : {}),
      ...(args.build_agents !== undefined ? { "build-agents": args.build_agents } : {}),
      ...(max_calls !== undefined ? { "max-calls": String(max_calls) } : {}),
      ...(max_rounds !== undefined ? { "max-rounds": String(max_rounds) } : {}),
      ...(time_limit_minutes !== undefined ? { "time-limit": `${time_limit_minutes}m` } : {}),
      ...(call_timeout_minutes !== undefined ? { "call-timeout": `${call_timeout_minutes}m` } : {}),
      ...(parallel !== undefined ? { parallel: String(parallel) } : {}),
    };
    let encoded: string[];
    try { encoded = resumeArgs(settings); } catch (error) { return failure((error as Error).message); }
    const resumed = await detached(["run", folder, ...encoded,
      ...(followUp === undefined ? [] : ["--follow-up", followUp]), ...(more_rounds ? ["--more-rounds", String(more_rounds)] : [])]);
    if ("error" in resumed) return failure(resumed.error);
    return text(JSON.stringify({ run: folder, next: keepGoing ? "The follow-up is saved and the run keeps going in the background. Call spec_status later, and spec_result once it is completed again." : "The run continues in the background. Call spec_status later." }));
  });

  return server;
}

export async function serveMcp(version: string): Promise<void> {
  await createMcpServer(processHost(), process.cwd(), version).connect(new StdioServerTransport());
}
