import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execute, finish, pinModel, type CliUi } from "./execute.ts";
import { createRun } from "./run.ts";
import { loadSettings } from "./settings.ts";
import { prepareWebsiteReference } from "./website-reference.ts";
import { DEFAULT_PROPOSE_IDEA, TASTE_LEDGER_REL_PATH, type ProposalsArtifact } from "./taste.ts";

export type CloneSandbox = {
  sourceDir: string;
  cloneDir: string;
  branch: string;
};

type ExecResult = { code: number; stdout: string; stderr: string };

const runGit = (args: readonly string[], cwd: string): Promise<ExecResult> => {
  const { promise, resolve: done } = Promise.withResolvers<ExecResult>();
  execFile(
    "git",
    [...args],
    {
      cwd,
      timeout: 120_000,
      env: {
        GIT_AUTHOR_NAME: "bruteforce-spec",
        GIT_AUTHOR_EMAIL: "bruteforce-spec@localhost",
        GIT_COMMITTER_NAME: "bruteforce-spec",
        GIT_COMMITTER_EMAIL: "bruteforce-spec@localhost",
        GIT_TERMINAL_PROMPT: "0",
        ...process.env,
      },
    },
    (error, stdout, stderr) => {
      const code = error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0;
      done({ code, stdout, stderr });
    },
  );
  return promise;
};

/**
 * Clones `repoDir` locally via `git clone --local` into a sandbox directory, creates a fresh
 * overnight branch, and copies `.bruteforce-spec/taste.jsonl` so unattended runs inherit the
 * owner's taste history without risking uncommitted or main-branch files.
 */
export const prepareCloneSandbox = async (
  repoDir: string,
  explicitTarget?: string,
  outRoot = resolve(repoDir, "./specs"),
): Promise<CloneSandbox> => {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const cloneDir = explicitTarget ? resolve(repoDir, explicitTarget) : join(outRoot, "clones", `loop-${stamp}`);
  await mkdir(dirname(cloneDir), { recursive: true });

  const cloneRes = await runGit(["clone", "--local", repoDir, cloneDir], repoDir);
  if (cloneRes.code !== 0) {
    throw new Error(`git clone --local failed: ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`);
  }
  const branch = `bf-loop/${stamp}`;
  const checkoutRes = await runGit(["checkout", "-b", branch], cloneDir);
  if (checkoutRes.code !== 0) {
    throw new Error(`Creating sandbox branch ${branch} failed: ${checkoutRes.stderr.trim() || checkoutRes.stdout.trim()}`);
  }

  // Carry over the project's taste ledger so the sandboxed loop knows every past approve/reject.
  const sourceLedger = join(repoDir, TASTE_LEDGER_REL_PATH);
  const destLedger = join(cloneDir, TASTE_LEDGER_REL_PATH);
  try {
    await mkdir(dirname(destLedger), { recursive: true });
    await copyFile(sourceLedger, destLedger);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }

  return { sourceDir: resolve(repoDir), cloneDir, branch };
};

export type LoopOptions = {
  ideaArgs: string[];
  rawSettings: Record<string, unknown>;
  loops: number;
  clone?: boolean | string;
  cwd: string;
  ui: CliUi;
  json: boolean;
  /** Optional custom driver override for in-process testing. */
  driveIteration?: (runDir: string, targetRepoDir: string, iteration: number) => Promise<{ code: number; paused: boolean }>;
};

export type LoopIterationDigest = {
  iteration: number;
  runDir: string;
  approved: string[];
  deferredLarge: { id: string; title: string; summary: string }[];
  commit?: string;
  verified?: boolean;
  rolledBack?: boolean;
};

export const runEvolutionLoop = async (options: LoopOptions): Promise<number> => {
  if (!Number.isSafeInteger(options.loops) || options.loops < 1) {
    throw new Error("--loops must be a positive whole number.");
  }

  const explicit = (flag: string): boolean | undefined => {
    const camel = flag.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    const value = options.rawSettings[flag] ?? options.rawSettings[camel];
    return typeof value === "boolean" ? value : undefined;
  };
  const baseSettings = await loadSettings(
    {
      ...options.rawSettings,
      deepScan: explicit("deep-scan") ?? true,
      syncAgents: explicit("sync-agents") ?? true,
      propose: true,
      build: explicit("build") ?? true,
    },
    options.cwd,
  );

  // An untracked walkthrough belongs to the source project, not the clean sandbox clone.
  const reference = await prepareWebsiteReference(baseSettings, options.cwd);
  const useSavedReference = async () => reference;
  let targetRepoDir = resolve(options.cwd);
  let sandbox: CloneSandbox | undefined;
  if (options.clone) {
    sandbox = await prepareCloneSandbox(
      targetRepoDir,
      typeof options.clone === "string" ? options.clone : undefined,
      baseSettings.out,
    );
    targetRepoDir = sandbox.cloneDir;
    options.ui.log(`Sandbox clone ready at ${sandbox.cloneDir} (branch ${sandbox.branch}).`);
    options.ui.emit({ event: "sandbox", cloneDir: sandbox.cloneDir, branch: sandbox.branch });
  }

  await pinModel(baseSettings, options.ui);
  const ideaInput = options.ideaArgs.length || reference !== undefined ? options.ideaArgs : [DEFAULT_PROPOSE_IDEA];
  const digests: LoopIterationDigest[] = [];

  for (let iteration = 1; iteration <= options.loops; iteration++) {
    options.ui.log(`Loop ${iteration}/${options.loops}: starting in ${targetRepoDir}`);
    const { folder } = await createRun(ideaInput, structuredClone(baseSettings), new Date(), targetRepoDir, useSavedReference);
    options.ui.log(`Run folder: ${folder.dir}`);
    options.ui.emit({ event: "created", run: folder.dir });

    if (options.driveIteration) {
      const step = await options.driveIteration(folder.dir, targetRepoDir, iteration);
      if (step.paused || step.code !== 0) return step.code;
    } else {
      const outcome = await execute(folder, options.ui);
      const code = await finish(folder, outcome, options.ui, options.json);
      if (outcome.status === "awaiting-answers" || code !== 0 || outcome.status !== "completed") {
        return code;
      }
    }

    const state = await folder.loadState();
    let deferredLarge: { id: string; title: string; summary: string }[] = [];
    try {
      const rawProps = await readFile(folder.file("proposals.json"), "utf8");
      const artifact = JSON.parse(rawProps) as ProposalsArtifact;
      const deferredSet = new Set((artifact.decisions ?? []).filter(d => d.verdict === "defer").map(d => d.id));
      deferredLarge = artifact.proposals
        .filter(item => item.size === "large" && deferredSet.has(item.id))
        .map(item => ({ id: item.id, title: item.title, summary: item.summary }));
    } catch {
      // Optional digest detail.
    }

    const approved = state.proposalSummary?.approved ?? [];
    digests.push({
      iteration,
      runDir: folder.dir,
      approved,
      deferredLarge,
      ...(state.buildSummary?.commit ? { commit: state.buildSummary.commit } : {}),
      ...(state.buildSummary ? { verified: state.buildSummary.verified } : {}),
      ...(state.buildSummary?.rolledBack ? { rolledBack: true } : {}),
    });

    if (approved.length === 0) {
      options.ui.log(`Loop ${iteration}/${options.loops}: no qualifying proposals approved; stopping loop cleanly.`);
      break;
    }
  }

  if (digests.length > 0) {
    const reportLines = [
      "# Evolution Loop Digest",
      "",
      ...(sandbox
        ? [
          `- Sandbox clone: \`${sandbox.cloneDir}\` (branch \`${sandbox.branch}\`)`,
          `- Review diff against source: \`git -C ${JSON.stringify(sandbox.cloneDir)} log --oneline origin/HEAD..HEAD\``,
        ]
        : [`- Repository: \`${targetRepoDir}\``]),
      `- Completed iterations: ${digests.length} of ${options.loops}`,
      "",
      "## Iterations",
      ...digests.map(item => `- **Loop ${item.iteration}** (\`${item.runDir}\`): approved ${item.approved.length ? item.approved.join(", ") : "none"}${item.commit ? ` → commit \`${item.commit}\`` : ""}${item.verified !== undefined ? ` (verified: ${item.verified ? "yes" : "no"})` : ""}${item.rolledBack ? " [rolled back]" : ""}`),
    ];

    const heldLarge = digests.flatMap(item => item.deferredLarge);
    if (heldLarge.length > 0) {
      reportLines.push(
        "",
        "## Large proposals held for your review",
        ...heldLarge.map(item => `- **${item.id} · ${item.title}**: ${item.summary}`),
      );
    }
    reportLines.push("");
    const digestPath = join(baseSettings.out, "overnight-report.md");
    await mkdir(dirname(digestPath), { recursive: true });
    await writeFile(digestPath, reportLines.join("\n"), "utf8");
    options.ui.log(`Loop digest written to ${digestPath}`);
    options.ui.emit({ event: "loop-completed", digest: digestPath, iterations: digests.length, ...(sandbox ? { cloneDir: sandbox.cloneDir, branch: sandbox.branch } : {}) });
  }

  return 0;
};
