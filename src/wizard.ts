import { cancel, confirm, intro, isCancel, log, multiline, multiselect, note, outro, path as pathPrompt, select, spinner, text } from "@clack/prompts";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { backendDefaultModel, backendExecutable, createBackend, detectBackend, resolveBackend } from "./backends/index.ts";
import { which } from "./backends/process.ts";
import { scanRepositoryContext } from "./context-scan.ts";
import { ensureDashboard } from "./dashboard/launch.ts";
import { startDetached } from "./detach.ts";
import { execute, pinModel, type CliUi } from "./execute.ts";
import { SETTING_FLAGS, type SettingFlag } from "./flags.ts";
import { formatMemoryCheck, type MemoryCheckArtifact } from "./memory.ts";
import { createRun, DEFAULT_MORE_ROUNDS, recordAnswers, recordFollowUp, scrubReport, scrubText, type DriveOptions, type Outcome } from "./run.ts";
import { listRuns } from "./runs.ts";
import { MAX_ROUND_WIDTH, roundWidth } from "./round-width.ts";
import { BACKENDS, loadSettings, normalizeOptions, resumeSettings, validateSettings, type BackendName, type Settings } from "./settings.ts";
import { RunFolder, RunningError } from "./store.ts";

/** Everything the step-by-step flow collects for a new run. */
export interface WizardAnswers {
  idea: { kind: "text"; text: string } | { kind: "file"; path: string };
  context: string[];
  /** Run an automatic repository context scan at the start of the pipeline (--auto-scan). */
  autoScan?: boolean;
  /** Optional instructions telling the context scanner specifically what to look for (--scan-prompt). */
  scanPrompt?: string;
  /** Whole minutes; absent for no limit. */
  minutes?: number;
  /** Parallel requests per challenge round; absent lets the time limit decide. */
  width?: number;
  backend?: BackendName;
  /** Absent keeps the backend's default. */
  model?: string;
  /** Pause after the intent step for answers. */
  ask: boolean;
  /** With `ask`: the pause is a brainstorm in batches (--brainstorm) instead of one set of questions. */
  brainstorm?: boolean;
  /** Further settings by flag name: strings for value flags, true for on/off flags. */
  settings: Record<string, string | true>;
}

/** The settings as `bruteforce-spec new` flags would give them, keyed by flag name (what loadSettings takes). */
export function wizardOptions(answers: WizardAnswers): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (answers.backend) options.backend = answers.backend;
  if (answers.model) options.model = answers.model;
  if (answers.minutes !== undefined) options["time-limit"] = `${answers.minutes}m`;
  if (answers.width !== undefined) options["seeds-per-round"] = String(answers.width);
  if (answers.context.length) options.context = [...answers.context];
  if (answers.autoScan) options["auto-scan"] = true;
  if (answers.scanPrompt?.trim()) options["scan-prompt"] = answers.scanPrompt.trim();
  if (!answers.ask) options["no-ask"] = true;
  else if (answers.brainstorm) options.brainstorm = true;
  for (const [name, value] of Object.entries(answers.settings)) options[name] = value;
  return options;
}

/** The `bruteforce-spec new` arguments for these answers: flags first, then the idea (after `--` when it looks like a flag). */
export function wizardArgs(answers: WizardAnswers): string[] {
  const args: string[] = [];
  for (const [name, value] of Object.entries(wizardOptions(answers))) {
    if (value === true) args.push(`--${name}`);
    else args.push(`--${name}`, Array.isArray(value) ? value.join(",") : String(value));
  }
  const idea = answers.idea.kind === "text" ? answers.idea.text : answers.idea.path;
  if (idea.startsWith("-")) args.push("--");
  args.push(idea);
  return args;
}

/** Quotes one argument for a POSIX shell; plain words stay as they are. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

class Cancelled extends Error {}

/** Unwraps a prompt's answer; Ctrl-C or Escape ends the flow. */
async function ask<T>(prompt: Promise<T>): Promise<Exclude<T, symbol>> {
  const value = await prompt;
  if (isCancel(value)) throw new Cancelled();
  return value as Exclude<T, symbol>;
}

const clackUi: CliUi = { log: line => log.message(line), stage: title => log.step(title), emit() {} };

function isFile(path: string): boolean {
  try { return statSync(resolve(path)).isFile(); }
  catch { return false; }
}

const fileCheck = (value: string | undefined) => value && isFile(value) ? undefined : "Pick an existing file.";

/** Shows a path relative to the current folder when that is shorter. */
function display(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith("..") && rel.length < path.length ? rel : path;
}

/** Step by step `bruteforce-spec` for a TTY. Returns the exit code. */
export async function runWizard(): Promise<number> {
  intro(`bruteforce-spec ${packageJson.version}`);
  try {
    const base = await loadSettings({});
    if (await ask(confirm({ message: "Open the dashboard to set up the run there?", initialValue: false }))) {
      await showDashboard(base.out);
      outro("Set up the run in the dashboard.");
      return 0;
    }
    const resumed = await maybeContinue(base.out);
    if (resumed !== undefined) return resumed;
    const answers = await askNewRun(base);
    const options = wizardOptions(answers);
    const settings = await loadSettings(options);
    const args = wizardArgs(answers);
    note(`${summary(answers, settings)}\n\nSame run from the shell:\nbruteforce-spec new ${args.map(shellQuote).join(" ")}`, "Review");
    const where = await ask(select({ message: "Where should it run?", options: [{ value: "here", label: "Run here in this terminal" }, { value: "background", label: "Run in the background" }] }));
    if (where === "background") return background("new", args);
    settings.backend = resolveBackend(settings);
    await pinModel(settings, clackUi);
    const { folder } = await createRun(answers.idea.kind === "text" ? [answers.idea.text] : [answers.idea.path], settings);
    log.info(`Run folder: ${folder.dir}`);
    return await runHere(folder);
  } catch (error) {
    if (error instanceof Cancelled) { cancel("No run started."); return 130; }
    log.error((error as Error).message);
    outro("Stopped.");
    return error instanceof RunningError ? 3 : 1;
  }
}

async function showDashboard(out: string): Promise<void> {
  const { url, started } = await ensureDashboard({ out, cwd: process.cwd(), open: true });
  log.success(`Dashboard ${started ? "started" : "already running"} at ${url}`);
}

/** Offers to continue a run that waits for answers, stopped, failed or finished. Undefined means start a new one. */
async function maybeContinue(out: string): Promise<number | undefined> {
  const open = (await listRuns(out)).filter(run => run.status !== "running").slice(0, 6);
  if (!open.length) return undefined;
  const choice = await ask(select<string>({
    message: "Start a new spec or continue one?",
    options: [{ value: "", label: "Start a new spec" }, ...open.map(run => ({
      value: run.dir,
      label: run.status === "completed" ? `Keep going with ${run.shortName} (completed: add a follow-up or more rounds)` : `Continue ${run.shortName} (${run.status}, ${run.stage === "un-mutate" ? "intent" : run.stage})`,
    }))],
  }));
  if (!choice) return undefined;
  const run = open.find(item => item.dir === choice)!;
  const folder = new RunFolder(run.dir);
  const resumeArgs: string[] = [run.dir];
  let prepare: DriveOptions["prepare"];
  if (run.status === "awaiting-answers") {
    const answers = await askAnswers(folder);
    const chatMore = await askChatMore(folder);
    if (answers !== undefined) resumeArgs.push("--answers", answers);
    if (chatMore) resumeArgs.push("--chat-more");
    prepare = async state => { await recordAnswers(folder, state, answers, { chatMore }); };
  } else {
    const completed = run.status === "completed";
    const followUp = await askFollowUp(completed);
    for (const [name, value] of Object.entries(followUp)) resumeArgs.push(`--${name}`, value);
    const limits = await askLimits((await folder.loadState()).settings);
    for (const [name, value] of Object.entries(limits)) resumeArgs.push(`--${name}`, value);
    prepare = async state => {
      state.settings = resumeSettings(state.settings, limits);
      await recordAnswers(folder, state, undefined);
      if (!followUp["follow-up"] && !followUp["more-rounds"]) return;
      await recordFollowUp(folder, state, {
        ...(followUp["follow-up"] ? { text: followUp["follow-up"] } : {}),
        ...(followUp["more-rounds"] ? { moreRounds: Number(followUp["more-rounds"]) } : {}),
        explicit: { maxCalls: limits["max-calls"] !== undefined, timeLimit: limits["time-limit"] !== undefined },
      });
    };
  }
  note(`bruteforce-spec run ${resumeArgs.map(shellQuote).join(" ")}`, "Same from the shell");
  const where = await ask(select({ message: "Where should it run?", options: [{ value: "here", label: "Run here in this terminal" }, { value: "background", label: "Run in the background" }] }));
  if (where === "background") return background("run", resumeArgs);
  return runHere(folder, prepare);
}

/**
 * A follow-up for a stopped, failed or finished run: how the spec should change, and how many more rounds.
 * A finished run always gets rounds (3 unless set); for the others both are optional.
 */
async function askFollowUp(completed: boolean): Promise<{ "follow-up"?: string; "more-rounds"?: string }> {
  const feedback = await ask(multiline({
    message: completed ? "Follow-up: how should the spec change? (empty: just run more rounds)" : "Follow-up: anything to change before it goes on? (empty: none)",
  }));
  const rounds = await ask(text({
    message: completed ? `More rounds (empty: ${DEFAULT_MORE_ROUNDS})` : "More rounds past its round cap (empty: none)",
    validate: input => !input?.trim() || /^[1-9]\d*$/.test(input.trim()) ? undefined : "A whole number above 0, or empty.",
  }));
  const result: { "follow-up"?: string; "more-rounds"?: string } = {};
  if (feedback?.trim()) result["follow-up"] = feedback;
  if (rounds?.trim()) result["more-rounds"] = rounds.trim();
  else if (completed) result["more-rounds"] = String(DEFAULT_MORE_ROUNDS);
  return result;
}

/** Lets a stopped or failed run raise its call and time limits before it resumes. */
async function askLimits(settings: Settings): Promise<Record<string, string>> {
  if (!await ask(confirm({ message: "Raise its limits before resuming?", initialValue: false }))) return {};
  const limits: Record<string, string> = {};
  const maxCalls = await ask(text({
    message: "Max calls for the whole run",
    initialValue: String(settings.maxCalls),
    validate: value => {
      try { resumeSettings(settings, { "max-calls": value ?? "" }); return undefined; }
      catch (error) { return (error as Error).message; }
    },
  }));
  if (maxCalls !== String(settings.maxCalls)) limits["max-calls"] = maxCalls;
  const minutes = await askMinutes(settings.timeLimit ? `now ${settings.timeLimit}; empty keeps it` : "empty for no limit");
  if (minutes !== undefined) limits["time-limit"] = `${minutes}m`;
  return limits;
}

async function askMinutes(placeholder: string): Promise<number | undefined> {
  const value = await ask(text({
    message: "Time limit in minutes",
    placeholder,
    validate: input => !input?.trim() || /^[1-9]\d*$/.test(input.trim()) ? undefined : "Whole minutes, like 90, or empty.",
  }));
  return value?.trim() ? Number(value.trim()) : undefined;
}

/** Shows intent.md and asks for answers. Undefined means go on with none. */
async function askAnswers(folder: RunFolder): Promise<string | undefined> {
  const state = await folder.loadState();
  if (state.stage === "memory") {
    const rawCheck = await folder.readOptional("memory-check.json");
    if (rawCheck !== undefined) {
      const artifact = JSON.parse(rawCheck) as MemoryCheckArtifact;
      note(formatMemoryCheck(artifact), `Memory check (${display(folder.file("memory-check.json"))})`);
      const answers = await ask(multiline({ message: 'Memory IDs to suppress (e.g. M-001,M-002; "none" keeps all; empty suppresses listed conflicts)' }));
      return answers?.trim() ? answers : "";
    }
  }
  const items = await folder.readOptional("proposals.md");
  if (items !== undefined) {
    note(items, `Review the spec plan at ${display(folder.file("spec.md"))}`);
    return await ask(multiline({ message: "One decision per line, e.g. P-01: approve - reason. Empty defers every item." })) ?? "";
  }
  note(await folder.read("intent.md"), `What I understood (${display(folder.file("intent.md"))})`);
  const answers = await ask(multiline({ message: "Answer the questions or correct anything above (empty: continue without answers)" }));
  return answers?.trim() ? answers : undefined;
}

/** A brainstorm run paused at its questions: start planning, or chat more and get the next batch. */
async function askChatMore(folder: RunFolder): Promise<boolean> {
  const state = await folder.loadState();
  if (!state.settings.brainstorm || state.settings.noAsk || state.settings.propose || state.stage !== "intent") return false;
  return await ask(select<boolean>({
    message: "What next?",
    options: [
      { value: false, label: "Start planning", hint: "questions you skipped keep the model's assumption" },
      { value: true, label: "Chat more about this", hint: "the model reads your answers and asks its next batch" },
    ],
  }));
}

async function askNewRun(base: Settings): Promise<WizardAnswers> {
  const ideaKind = await ask(select({ message: "The idea", options: [{ value: "text", label: "Type the idea" }, { value: "file", label: "Use a file" }] }));
  const idea: WizardAnswers["idea"] = ideaKind === "text"
    ? { kind: "text", text: await ask(text({ message: "Type the idea", validate: value => value?.trim() ? undefined : "The idea is empty." })) }
    : { kind: "file", path: await ask(pathPrompt({ message: "Idea file", validate: fileCheck })) };
  const contextChoice = await askContext(idea, base);
  const minutes = await askMinutes(base.timeLimit ? `empty keeps ${base.timeLimit} from bruteforce-spec.json` : "empty for no limit");
  const width = await askWidth(minutes);
  const backend = await askBackend(base);
  const model = await askModel(backend, base);
  const pause = await ask(select<"brainstorm" | "questions" | "none">({
    message: "After the intent step",
    initialValue: base.noAsk ? "none" : base.brainstorm ? "brainstorm" : "questions",
    options: [
      { value: "brainstorm", label: "Brainstorm first", hint: "talk it through in batches; start planning whenever you're ready" },
      { value: "questions", label: "Ask up to five questions once" },
      { value: "none", label: "Don't pause", hint: "go straight to planning" },
    ],
  }));
  const answers: WizardAnswers = {
    idea,
    context: contextChoice.context,
    backend,
    ask: pause !== "none",
    ...(pause === "brainstorm" ? { brainstorm: true } : {}),
    settings: {},
    ...(contextChoice.autoScan ? { autoScan: true } : {}),
    ...(contextChoice.scanPrompt ? { scanPrompt: contextChoice.scanPrompt } : {}),
    ...(minutes === undefined ? {} : { minutes }),
    ...(width === undefined ? {} : { width }),
    ...(model ? { model } : {}),
  };
  if (await ask(confirm({ message: "Change more settings?", initialValue: false }))) answers.settings = await askSettings(base, wizardOptions(answers));
  return answers;
}

async function pickManualContext(context: string[]): Promise<void> {
  let more = true;
  while (more) {
    const file = await ask(pathPrompt({ message: "Context file", validate: fileCheck }));
    if (!context.includes(file)) context.push(file);
    more = await ask(confirm({ message: "Add another file?", initialValue: false }));
  }
}

async function askContext(
  idea: WizardAnswers["idea"],
  base: Settings,
): Promise<{ context: string[]; autoScan?: boolean; scanPrompt?: string }> {
  const mode = await ask(select<"auto" | "prompt" | "manual" | "defer" | "none">({
    message: "Context files from this repository",
    options: [
      { value: "auto", label: "Auto-scan repository now", hint: "an agent scans for relevant files so you can select or unselect them" },
      { value: "prompt", label: "Tell an agent what context to look for", hint: "describe what you want and pick from the files it finds" },
      { value: "manual", label: "Pick files manually" },
      { value: "defer", label: "Auto-scan automatically when the run starts", hint: "runs --auto-scan in the background" },
      { value: "none", label: "No context files" },
    ],
  }));
  const context: string[] = [];
  if (mode === "none") return { context };
  if (mode === "manual") {
    await pickManualContext(context);
    return { context };
  }
  if (mode === "defer") {
    const specific = await ask(text({
      message: "What should the auto-scanner look for? (empty: scan everything relevant automatically)",
      placeholder: "e.g. authentication logic, database schema, API routes",
    }));
    const scanPrompt = specific?.trim() || undefined;
    return { context, autoScan: true, ...(scanPrompt ? { scanPrompt } : {}) };
  }

  let scanPrompt: string | undefined;
  if (mode === "prompt") {
    scanPrompt = (await ask(text({
      message: "What information or code should the scanner look for?",
      placeholder: "e.g. authentication logic, database schema, API routes",
      validate: value => value?.trim() ? undefined : "Describe what you want to add as context.",
    }))).trim();
  }

  const ideaText = idea.kind === "text" ? idea.text : await readFile(resolve(idea.path), "utf8");
  const scanBackend = resolveBackend(base);
  const scanModel = base.model ?? await backendDefaultModel(scanBackend).catch(() => undefined);
  const spin = spinner();
  spin.start(scanPrompt ? "Scanning repository for the context you asked for..." : "Scanning repository for relevant context files...");
  try {
    const result = await scanRepositoryContext({
      idea: ideaText,
      ...(scanPrompt ? { prompt: scanPrompt } : {}),
      repoDir: process.cwd(),
      backend: createBackend(scanBackend),
      ...(scanModel ? { model: scanModel } : {}),
    });
    spin.stop(`Found ${result.files.length} relevant ${result.files.length === 1 ? "file" : "files"}.`);
    log.info(result.summary);
    if (result.files.length) {
      const chosen = await ask(multiselect<string>({
        message: "Select which files to keep as context (space to toggle, enter to confirm)",
        options: result.files.map(file => ({ value: file.path, label: file.path, hint: file.reason })),
        initialValues: result.files.map(file => file.path),
        required: false,
      }));
      context.push(...chosen);
    }
  } catch (error) {
    spin.stop("Repository scan failed.");
    log.warn((error as Error).message);
  }
  if (await ask(confirm({ message: "Add any extra files manually?", initialValue: false }))) {
    await pickManualContext(context);
  }
  return { context };
}

/** Requests sent at once in each challenge round before the merge; empty keeps the automatic width. */
async function askWidth(minutes: number | undefined): Promise<number | undefined> {
  const auto = roundWidth(minutes);
  const value = await ask(text({
    message: "Parallel requests per round (each round's notes are then merged into the champion)",
    placeholder: `empty: automatic, ${auto} for this time limit`,
    validate: input => {
      const trimmed = input?.trim() ?? "";
      return !trimmed || (/^[1-9]\d*$/.test(trimmed) && Number(trimmed) <= MAX_ROUND_WIDTH) ? undefined : `A whole number from 1 to ${MAX_ROUND_WIDTH}, or empty.`;
    },
  }));
  return value?.trim() ? Number(value.trim()) : undefined;
}

/** Why a backend can't run here, or undefined when it can. */
function unavailable(name: BackendName): string | undefined {
  if (name === "openai") {
    const env = process.env;
    return env.BRUTEFORCE_SPEC_OPENAI_BASE_URL || env.OPENAI_BASE_URL || env.BRUTEFORCE_SPEC_OPENAI_API_KEY || env.OPENAI_API_KEY ? undefined : "set BRUTEFORCE_SPEC_OPENAI_BASE_URL or OPENAI_API_KEY";
  }
  const executable = backendExecutable(name);
  return executable.includes("/") || which(executable) ? undefined : `${executable} not found on PATH`;
}

async function askBackend(base: Settings): Promise<BackendName> {
  const options = BACKENDS.map(name => {
    const reason = unavailable(name);
    return { value: name, label: name, ...(reason ? { hint: reason, disabled: true } : {}) };
  });
  const usable = options.filter(option => !option.disabled).map(option => option.value);
  // The fake model answers every call, so tests may pick any backend.
  if (!usable.length && !process.env.BRUTEFORCE_SPEC_FAKE_MODEL) throw new Error("No model backend found. Install one of omp, claude or codex, or set BRUTEFORCE_SPEC_OPENAI_BASE_URL for an OpenAI-compatible endpoint.");
  const preferred = base.backend ?? detectBackend();
  const initialValue = preferred && usable.includes(preferred) ? preferred : usable[0];
  return ask(select<BackendName>({ message: "Backend (who runs the model calls)", options: process.env.BRUTEFORCE_SPEC_FAKE_MODEL ? BACKENDS.map(name => ({ value: name, label: name })) : options, ...(initialValue ? { initialValue } : {}) }));
}

async function askModel(backend: BackendName, base: Settings): Promise<string | undefined> {
  const current = base.model ?? await backendDefaultModel(backend).catch(() => undefined);
  const needsModel = backend === "openai" && !current && !process.env.BRUTEFORCE_SPEC_OPENAI_MODEL;
  const model = await ask(text({
    message: "Model",
    placeholder: current ? `${current} (empty keeps it)` : needsModel ? "required for openai" : "empty keeps the backend's default",
    validate: value => needsModel && !value?.trim() ? "The openai backend needs a model." : undefined,
  }));
  return model?.trim() || undefined;
}

/** Settings the main steps already asked; the rest are walked under "Change more settings?". */
const ASKED: Record<string, true> = { backend: true, model: true, "time-limit": true, "seeds-per-round": true, context: true, "auto-scan": true, "scan-prompt": true, "no-ask": true, brainstorm: true };

const camel = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

function currentValue(flag: SettingFlag, settings: Settings): string {
  const value = (settings as unknown as Record<string, unknown>)[camel(flag.name)];
  if (Array.isArray(value)) return value.join(",");
  if (value && typeof value === "object") {
    return Object.entries(value).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("|") : String(v)}`).join(",");
  }
  return value === undefined ? "" : String(value);
}

/** Walks the remaining setting flags, prefilled from bruteforce-spec.json and defaults, and keeps only changed values. */
async function askSettings(base: Settings, asked: Record<string, unknown>): Promise<Record<string, string | true>> {
  const changes: Record<string, string | true> = {};
  const merged = () => ({ ...base, ...normalizeOptions({ ...asked, ...changes }) });
  for (const flag of SETTING_FLAGS) {
    if (Object.hasOwn(ASKED, flag.name)) continue;
    const message = `${flag.help} (--${flag.name})`;
    if (!flag.value) {
      // On/off flags can only switch on; one already on in bruteforce-spec.json stays on.
      if ((base as unknown as Record<string, unknown>)[camel(flag.name)] === true) { log.info(`--${flag.name} is on in bruteforce-spec.json.`); continue; }
      if (await ask(confirm({ message, initialValue: false }))) changes[flag.name] = true;
      continue;
    }
    const current = currentValue(flag, merged());
    const hint = flag.value === "models" || flag.value === "choices" || flag.value === "paths" ? "comma-separated" : flag.value === "duration" ? "like 45m or 2h" : flag.choices ? flag.choices.join(", ") : undefined;
    const value = await ask(text({
      message,
      initialValue: current,
      ...(hint || flag.default ? { placeholder: hint ?? flag.default } : {}),
      validate: input => {
        const trimmed = input?.trim() ?? "";
        if (!trimmed) return undefined;
        try { validateSettings({ ...merged(), ...normalizeOptions({ [flag.name]: trimmed }) }); return undefined; }
        catch (error) { return (error as Error).message; }
      },
    }));
    const trimmed = value?.trim() ?? "";
    if (trimmed && trimmed !== current) changes[flag.name] = trimmed;
  }
  return changes;
}

function summary(answers: WizardAnswers, settings: Settings): string {
  const idea = answers.idea.kind === "file" ? `file ${answers.idea.path}` : answers.idea.text.length > 60 ? `${answers.idea.text.slice(0, 57)}...` : answers.idea.text;
  return [
    `Idea: ${idea}`,
    `Context: ${answers.context.length ? answers.context.join(", ") : answers.autoScan ? (answers.scanPrompt ? `auto-scan (${answers.scanPrompt})` : "auto-scan on start") : "none"}${answers.context.length && answers.autoScan ? " + auto-scan on start" : ""}`,
    `Time limit: ${settings.timeLimit ?? "none"}`,
    `Backend: ${settings.backend ?? "auto"}, model: ${settings.model ?? "the backend's default"}`,
    `Pause for answers: ${settings.noAsk ? "no" : settings.brainstorm ? "yes, brainstorm in batches" : "yes"}`,
    `Requests per round: ${settings.seedsPerRound}, then a merge; calls at once: ${settings.parallel}; max calls: ${settings.maxCalls}`,
    `Run folders go in: ${display(settings.out)}`,
  ].join("\n");
}

async function background(command: "new" | "run", args: string[]): Promise<number> {
  const started = await startDetached(command, args, process.cwd(), command === "run" ? args[0] : undefined);
  if (!started.ok) {
    log.error(`${started.error}\nOutput: ${started.log}`);
    outro("No run started.");
    return 1;
  }
  const run = JSON.stringify(started.run);
  note(`Run folder: ${started.run}\nOutput: ${started.log}\n\nFollow it:  bruteforce-spec status ${run}\nStop it:    bruteforce-spec stop ${run}\nContinue:   bruteforce-spec run ${run}`, "Running in the background");
  if (await ask(confirm({ message: "Open the dashboard to watch it?", initialValue: true }))) await showDashboard(resolve(started.run, ".."));
  outro("The run goes on without this terminal.");
  return 0;
}

/** Drives the run in this terminal, asking for answers whenever the intent step pauses. */
async function runHere(folder: RunFolder, prepare?: DriveOptions["prepare"]): Promise<number> {
  const run = JSON.stringify(folder.dir);
  let outcome: Outcome = await execute(folder, clackUi, prepare);
  while (outcome.status === "awaiting-answers") {
    let answers: string | undefined;
    let chatMore = false;
    try {
      answers = await askAnswers(folder);
      chatMore = await askChatMore(folder);
    } catch (error) {
      if (!(error instanceof Cancelled)) throw error;
      cancel(`Paused. Continue with: bruteforce-spec run ${run} --answers "your answers"`);
      return 130;
    }
    outcome = await execute(folder, clackUi, async state => { await recordAnswers(folder, state, answers, { chatMore }); });
  }
  if (outcome.status === "completed") {
    note(outcome.state.report ? scrubReport(outcome.state.report) : "", "Report");
    outro(`The spec is in ${folder.file("spec.md")}`);
    return 0;
  }
  if (outcome.status === "stopped") {
    outro(`Stopped. Continue with: bruteforce-spec run ${run}`);
    return 0;
  }
  if (outcome.status === "paused") {
    outro(`Paused: provider quota exhausted. Continue after restoring quota or picking another model: bruteforce-spec run ${run}`);
    return 0;
  }
  log.error(`The run failed: ${outcome.state.error ? scrubText(outcome.state.error) : outcome.state.error}`);
  outro(`Fix the cause, then continue with: bruteforce-spec run ${run}`);
  return 1;
}
