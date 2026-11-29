import { backendDefaultModel, createBackend } from "./backends/index.ts";
import type { Ui } from "./pipeline.ts";
import { drive, scrubReport, type DriveOptions, type Outcome } from "./run.ts";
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
    log: line => { if (!line.includes(UNMUTATE_MODEL)) ui.log(line); },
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
  if (status === "awaiting-answers") {
    const intent = await folder.read("intent.md");
    ui.emit({ event: "paused", run, intent: folder.file("intent.md") });
    if (!json) {
      process.stdout.write(`\nWhat I understood (${folder.file("intent.md")}):\n\n${intent}\n`);
      process.stdout.write(`Answer the questions, or correct anything above, then continue:\n  bruteforce-spec run ${JSON.stringify(run)} --answers "your answers"\nRun it without --answers to go on with none.\n`);
    }
    return 0;
  }
  if (status === "completed") {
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
  ui.emit({ event: "failed", run, error: state.error });
  process.stderr.write(`The run failed: ${state.error}\nFix the cause, then continue with: bruteforce-spec run ${JSON.stringify(run)}\n`);
  return 1;
}
