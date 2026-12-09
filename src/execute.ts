import { backendDefaultModel, createBackend } from "./backends/index.ts";
import { ringTerminalBell } from "./bell.ts";
import { brainstormProgress } from "./contracts.ts";
import { formatMemoryCheck, type MemoryCheckArtifact } from "./memory.ts";
import type { Ui } from "./pipeline.ts";
import { drive, scrubPause, scrubReport, scrubText, type DriveOptions, type Outcome } from "./run.ts";
import { UNMUTATE_MODEL, type Settings } from "./settings.ts";
import type { RunFolder } from "./store.ts";

export interface CliUi extends Ui { emit(event: Record<string, unknown>): void }

export function makeUi(json: boolean): CliUi {
  return {
    log: line => (json ? process.stderr : process.stdout).write(`${line}\n`),
    stage: title => json ? undefined : process.stdout.write(`${title}\n`),
    emit: event => { if (json) process.stdout.write(`${JSON.stringify(event)}\n`); },
  };
}

const retryDelayMs = process.env.BRUTEFORCE_SPEC_RETRY_DELAY_MS ? Number(process.env.BRUTEFORCE_SPEC_RETRY_DELAY_MS) : undefined;

/** Wraps drive() so --json also gets a status event at every stage change. */
export async function execute(folder: RunFolder, ui: CliUi, prepare?: DriveOptions["prepare"]): Promise<Outcome> {
  const runUi: Ui = {
    log: line => {
      if (line.includes(UNMUTATE_MODEL) || /\bun-mutate\b/i.test(line)) return;
      ui.log(scrubText(line));
    },
    stage: (title, state) => {
      if (state.stage === "un-mutate") return;
      ui.stage(title, state);
      ui.emit({ event: "status", run: folder.dir, stage: state.stage, title, round: state.round, calls: state.calls.started.length, championVersion: state.championVersion });
    },
  };
  // Runs made before backends existed carry no backend; they always ran on omp.
  const backend = createBackend((await folder.loadState()).settings.backend ?? "omp");
  return drive(folder, { backend, ui: runUi, signals: true, ...(retryDelayMs === undefined ? {} : { retryDelayMs }), ...(prepare ? { prepare } : {}) });
}

/**
 * Saves the backend's current default model in the run when none was named, so changing
 * that default later (in omp, Claude Code or Codex) can't switch models in the middle of a run.
 */
export async function pinModel(settings: Settings, ui: Pick<Ui, "log">): Promise<void> {
  if (settings.model) return;
  const backend = settings.backend ?? "omp";
  const model = await backendDefaultModel(backend);
  if (!model) return;
  settings.model = model;
  ui.log(`Model: ${model} (${backend}'s default now; this run keeps it to the end).`);
}

export async function finish(folder: RunFolder, outcome: Outcome, ui: CliUi, json: boolean): Promise<number> {
  const { status, state } = outcome;
  const run = folder.dir;
  const bellEnabled = !state.settings.noBell;
  if (status === "awaiting-answers") {
    ringTerminalBell({ enabled: bellEnabled, json });
    if (state.stage === "memory" && await folder.exists("memory-check.json")) {
      const artifact = JSON.parse(await folder.read("memory-check.json")) as MemoryCheckArtifact;
      ui.emit({ event: "paused", run, memoryCheck: folder.file("memory-check.json") });
      if (!json) {
        process.stdout.write(`\nMemory check (${folder.file("memory-check.json")}):\n\n${formatMemoryCheck(artifact)}\n`);
        process.stdout.write(`\nConfirm which memory IDs to suppress (e.g. M-001,M-002), pass "none" to keep all, or omit --answers to suppress all listed conflicts:\n  bruteforce-loop run ${JSON.stringify(run)} --answers "M-001"\n`);
      }
      return 0;
    }
    if (await folder.exists("proposals.md")) {
      const proposals = await folder.read("proposals.md");
      ui.emit({ event: "paused", run, spec: folder.file("spec.md"), proposals: folder.file("proposals.md") });
      if (!json) {
        process.stdout.write(`\nSpec plan: ${folder.file("spec.md")}\nReview items (${folder.file("proposals.md")}):\n\n${proposals}\n`);
        process.stdout.write(`Approve, reject, or defer each item with a one-line reason. Unselected items are deferred.\n  bruteforce-spec run ${JSON.stringify(run)} --answers "P-01: approve - needed for offline use"\n`);
      }
      return 0;
    }
    const intent = await folder.read("intent.md");
    const brainstorm = state.settings.brainstorm && !state.settings.noAsk && !state.settings.propose;
    ui.emit({ event: "paused", run, intent: folder.file("intent.md"), ...(brainstorm ? { brainstormRound: brainstormProgress(intent).asked } : {}) });
    if (!json) {
      process.stdout.write(`\nWhat I understood (${folder.file("intent.md")}):\n\n${intent}\n`);
      process.stdout.write(brainstorm
        ? `Answer the latest questions (any you skip keep the model's assumption), then either start planning:\n  bruteforce-spec run ${JSON.stringify(run)} --answers "your answers"\nor keep talking it through, and the model asks its next batch:\n  bruteforce-spec run ${JSON.stringify(run)} --answers "your answers" --chat-more\n`
        : `Answer the questions, or correct anything above, then continue:\n  bruteforce-spec run ${JSON.stringify(run)} --answers "your answers"\nRun it without --answers to go on with none.\n`);
    }
    return 0;
  }
  if (status === "completed") {
    ringTerminalBell({ enabled: bellEnabled, json });
    const report = state.report ? scrubReport(state.report) : state.report;
    ui.emit({ event: "completed", run, report });
    if (!json && report) process.stdout.write(`\n${report}`);
    return 0;
  }
  if (status === "stopped") {
    ui.emit({ event: "stopped", run });
    if (!json) process.stdout.write(`Stopped. Continue with: bruteforce-spec run ${JSON.stringify(run)}\n`);
    return 0;
  }
  if (status === "paused") {
    ringTerminalBell({ enabled: bellEnabled, json });
    const pause = state.pause ? scrubPause(state.pause) : undefined;
    ui.emit({ event: "paused", run, ...(pause ? { pause } : {}) });
    if (!json) {
      const detail = [pause?.provider, pause?.model, pause?.resetsAt ? `resets ${pause.resetsAt}` : undefined].filter(Boolean).join(" · ");
      process.stdout.write(`Paused: provider quota exhausted${detail ? ` (${detail})` : ""}.\n${pause?.message ? `${pause.message}\n` : ""}Continue after restoring quota or selecting another model for remaining stages:\n  bruteforce-spec run ${JSON.stringify(run)}\n`);
    }
    return 0;
  }
  ringTerminalBell({ enabled: bellEnabled, json });
  const error = state.error ? scrubText(state.error) : state.error;
  ui.emit({ event: "failed", run, error });
  process.stderr.write(`The run failed: ${error}\nFix the cause, then continue with: bruteforce-spec run ${JSON.stringify(run)}\n`);
  return 1;
}
