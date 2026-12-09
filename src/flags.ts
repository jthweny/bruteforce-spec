import { STAGE_CONTROL_KEYS, THINKING_LEVELS_ORDER } from "./contracts.ts";
import { MAX_ROUND_WIDTH, MIN_ROUND_WIDTH } from "./round-width.ts";
import { BACKENDS, DEFAULT_RESEARCH_LAYERS, DEFAULTS, MAX_RESEARCH_LAYERS } from "./settings.ts";
import { DEFAULT_MIMIC_PAGES, MAX_MIMIC_PAGES } from "./mimic-url.ts";

/** What a setting flag's value is, so help text and /spec completion describe it the same way. */
export type FlagValue = "model" | "models" | "number" | "duration" | "path" | "paths" | "choice" | "choices" | "text";

export interface SettingFlag {
  name: string;
  /** Absent for on/off flags. */
  value?: FlagValue;
  /** Placeholder shown after the flag in help and completion. */
  arg?: string;
  /** Allowed values for choice and choices flags. */
  choices?: readonly string[];
  help: string;
  /** Shown in brackets after the help text. */
  default?: string;
  /** Smallest number accepted; 0 lets the flag turn its stage off. Absent means 1. */
  min?: number;
}

/** Every run setting a user can pass to `bruteforce-spec new` (and, on resume, the limits). One source for help, parsing and /spec completion. */
export const SETTING_FLAGS: readonly SettingFlag[] = [
  { name: "backend", value: "choice", arg: "<name>", choices: BACKENDS, help: `Who runs the model calls: ${BACKENDS.join(", ")}`, default: "first installed of omp, claude, codex; then openai if BRUTEFORCE_SPEC_OPENAI_BASE_URL or OPENAI_API_KEY is set" },
  { name: "model", value: "model", arg: "<model>", help: "Model for every stage", default: "the backend's default" },
  { name: "judge-model", value: "model", arg: "<model>", help: "Model for the judges", default: "--model" },
  { name: "review-model", value: "model", arg: "<model>", help: "Model for the fresh review", default: "--model" },
  { name: "finish-model", value: "model", arg: "<model>", help: "Model for writing the spec (compress, coverage check, patch, quick spec), the spec items, the fresh review and the build agents; may change on resume", default: "--model" },
  { name: "seed-models", value: "models", arg: "a,b,c", help: "Rotate models across the seeds" },
  { name: "thinking", value: "choice", arg: "<level>", choices: THINKING_LEVELS_ORDER, help: "Default thinking level across stages when a stage does not set its own", default: "auto: highest each model supports" },
  { name: "stage-thinking", value: "text", arg: "stage=level,...", help: `Thinking level override per stage (${STAGE_CONTROL_KEYS.join(", ")})` },
  { name: "stage-parallel", value: "text", arg: "stage=n,...", help: "Concurrent calls at once inside a parallel stage (scout, seeds, judges, loopback, research, angles, rounds, build)" },
  { name: "stage-models", value: "text", arg: "stage=m1|m2,...", help: `Model or |-separated per-agent models for a stage (${STAGE_CONTROL_KEYS.join(", ")})` },
  { name: "blind-seeds", value: "number", arg: "<n>", help: "Blind seeds in stage 2", default: String(DEFAULTS.blindSeeds) },
  { name: "lenses", value: "choices", arg: "<list>", choices: ["plain", "simplest", "bend"], help: "Lens per blind seed", default: DEFAULTS.lenses.join(",") },
  { name: "angle-critics", value: "number", arg: "<n>", help: "Critics per angle check", default: String(DEFAULTS.angleCritics) },
  { name: "max-angle-checks", value: "number", arg: "<n>", min: 0, help: "Most angle checks in one run; 0 turns them off", default: String(DEFAULTS.maxAngleChecks) },
  { name: "loopback-top", value: "number", arg: "<percent>", min: 0, help: "Percent of the best blind seeds asked back, with the same model and personality, for a contrarian approach that then faces the champion in a blind vote; 0 turns it off", default: String(DEFAULTS.loopbackTop) },
  { name: "web-research-min", value: "number", arg: "<n>", min: 0, help: "Minimum combined web search and fetch requests each post-seeding research agent must run; 0 turns the stage off", default: String(DEFAULTS.webResearchMin) },
  { name: "web-research-calls", value: "number", arg: "<n>", min: 0, help: "Parallel web-research agents after seeding; 0 turns the stage off", default: "auto: half the blind seeds made" },
  { name: "web-research-thinking", value: "choice", arg: "<level>", choices: ["low", "medium", "high", "xhigh", "max"], help: "Thinking level for post-seeding web-research calls", default: DEFAULTS.webResearchThinking },
  { name: "seeds-per-round", value: "number", arg: "<n>", help: `Parallel requests in each challenge round, merged into the champion after the round (at most ${MAX_ROUND_WIDTH})`, default: `auto: ${MIN_ROUND_WIDTH}, one more per hour of --time-limit past the first, up to ${MAX_ROUND_WIDTH}` },
  { name: "judge-votes", value: "number", arg: "<n>", help: "Judges per vote", default: String(DEFAULTS.judgeVotes) },
  { name: "quiet-rounds", value: "number", arg: "<n>", help: "Quiet rounds in a row that end stage 4", default: String(DEFAULTS.quietRounds) },
  { name: "max-rounds", value: "number", arg: "<n>", min: 0, help: "Hard stop for stage 4; 0 skips the challenge rounds", default: String(DEFAULTS.maxRounds) },
  { name: "max-calls", value: "number", arg: "<n>", help: "Hard stop for the whole run", default: "auto: fits enabled stages, thinking probes and rounds" },
  { name: "call-timeout", value: "duration", arg: "<time>", help: "Time limit for one call, like 45m", default: DEFAULTS.callTimeout },
  { name: "parallel", value: "number", arg: "<n>", help: "Calls running at the same time; rate limits halve it", default: "seeds per round" },
  { name: "time-limit", value: "duration", arg: "<time>", help: "Soft cap on the run's active time, like 3h: no new round or angle check starts once it would be passed; the spec is always written" },
  { name: "max-prompt-chars", value: "number", arg: "<n>", help: "Longest prompt the script sends", default: String(DEFAULTS.maxPromptChars) },
  { name: "min-thinking-tokens", value: "number", arg: "<n>", min: 0, help: "Fewest thinking tokens a model must spend before it starts its answer. An answer that follows less thinking is discarded and asked for again once, with the shortfall named. A model that still falls short cannot reach the minimum: it is dropped from it for the rest of the run, with a note in the log and decisions.md, and its calls are no longer repeated. Also left out: providers and models that send no thinking to count (the log names them), calls that edit files, and thinking probes. 0 means no minimum", default: "0" },
  { name: "context", value: "paths", arg: "<files>", help: "Extra files for every prompt, comma-separated or repeated" },
  { name: "mimic-url", value: "text", arg: "<url>", help: "Capture a public website page as the layout, interaction and backend reference for this run. Also reads its scripts and public source maps (rebuilding the original client source), robots.txt, published API docs, linked documentation and up to four public GET endpoints; a JavaScript-only page is rendered in Browserbase when its keys are set. --build implements screens and backend in the current repository" },
  { name: "mimic-guide", value: "path", arg: "<project-file>", help: "Attach a redacted .md or .txt walkthrough of screens or documented API behavior to this start. Pass a project-relative file path, not its contents or a URL. Planning web tools stay off." },
  { name: "mimic-signed-in", help: "Capture --mimic-url in a Browserbase browser with the sign-in you saved for that site in the dashboard, read-only. The page's text is saved with the run and sent to your model with emails and long numbers masked" },
  { name: "mimic-pages", value: "number", arg: "<n>", help: `Most pages to capture from the --mimic-url site by following its sitemap and same-site links, under robots.txt; 1 captures only the page given (at most ${MAX_MIMIC_PAGES})`, default: String(DEFAULT_MIMIC_PAGES) },
  { name: "auto-scan", help: "Scan the current repository with a read-only agent to find and add relevant context files automatically" },
  { name: "scan-prompt", value: "text", arg: "<text>", help: "Tell the context scanner specifically what information or files to look for in the repository (implies --auto-scan)" },
  { name: "deep-scan", help: "Run parallel personality scouts to refresh a bounded Codebase Map in AGENTS.md before planning" },
  { name: "scout-seeds", value: "number", arg: "<n>", help: "Parallel repository scouts when --deep-scan runs", default: String(DEFAULTS.scoutSeeds ?? 4) },
  { name: "sync-agents", help: "Write the merged Codebase Map section back into the repository's AGENTS.md" },
  { name: "propose", help: "Save the completed spec.md first, then pause once to select its work items by hand (--auto-approve picks them unattended); only selected work goes to implementation" },
  { name: "learn-proposals", help: "Record item approval reasons and overall proposal feedback to improve future runs" },
  { name: "quick-spec", help: "Write the spec directly from the brief and context with one quick-spec call, skipping the deliberative blind seeds, judges and challenge rounds" },
  { name: "research-only", help: "Research the question instead of writing a spec: blind agents write research briefs, web-research agents answer them in layers, judges rate the findings, and one call writes research-report.md. Nothing is built; attach the report to a later run with --context" },
  { name: "research-layers", value: "number", arg: "<n>", help: `Web-research layers in a --research-only run (1 to ${MAX_RESEARCH_LAYERS}). The first answers the briefs' questions; each later one re-reads the findings so far, verifies weak claims, fills gaps and looks for contradicting sources`, default: String(DEFAULT_RESEARCH_LAYERS) },
  { name: "spec-from", value: "path", arg: "<spec.md>", help: "Take this finished spec as the run's spec.md instead of planning one: no seeds, judges, rounds or review run, and the run goes straight to item review (--propose) and the build (--build). A sequence uses it to implement the spec written by the step before" },
  { name: "auto-approve", value: "choices", arg: "<sizes>", choices: ["small", "medium", "large"], help: "Auto-approve work items in these size tiers using the project taste ledger without pausing; pass an empty list to choose every item by hand" },
  { name: "max-approve", value: "number", arg: "<n>", help: "Most work items auto-approved in one run so overnight loops stay reviewable", default: String(DEFAULTS.maxApprove ?? 3) },
  { name: "build", help: "Implement the finished spec using isolated git worktree sub-agents, merge, and verify" },
  { name: "build-agents", value: "number", arg: "<n>", help: "Coding agents building slices at once during --build, each in its own git worktree; never more than --parallel", default: "--parallel" },
  { name: "verify-cmd", value: "text", arg: "<cmd>", help: "Verification command run inside the integration worktree before landing built changes" },
  { name: "e2e-cmd", value: "text", arg: "<cmd>", help: "Optional end-to-end test command run after --verify-cmd during --build" },
  { name: "memory", help: "Inject owner preference memory (prompt always supersedes memory) and curate reusable preferences from the run" },
  { name: "memory-mode", value: "choice", arg: "<mode>", choices: ["categories", "search", "all"], help: "How memories are selected when --memory is on: categories, search, or all (strict critical filter)", default: DEFAULTS.memoryMode },
  { name: "memory-categories", value: "text", arg: "<list>", help: "Comma-separated memory categories to inject when --memory-mode is categories", default: DEFAULTS.memoryCategories.join(",") },
  { name: "memory-check", value: "choice", arg: "<mode>", choices: ["confirm", "confirm-always", "auto", "off"], help: "How memory contradictions against your prompt are handled: confirm (pause on conflict), confirm-always, auto, or off", default: DEFAULTS.memoryCheck },
  { name: "memory-review", value: "choice", arg: "<mode>", choices: ["manual", "auto"], help: "Whether morphed memory updates stage a diff for manual approval or apply automatically", default: DEFAULTS.memoryReview },
  { name: "never-again", help: "Prompt for post-run 'Never again' likes/dislikes feedback and memory diff approval after the run finishes" },
  { name: "no-bell", help: "Disable the terminal bell when a run pauses for answers or finishes" },
  { name: "out", value: "path", arg: "<folder>", help: "Where run folders go", default: DEFAULTS.out },
  { name: "no-ask", help: "Skip the pause after the intent step" },
  { name: "brainstorm", help: "Turn the pause after the intent step into a brainstorm: the model plays back what it understood, lays out approaches and asks sharper questions in batches; answer each batch, then start planning or keep talking with run --chat-more" },
  { name: "no-review", help: "Skip the fresh review" },
  { name: "no-search", help: "No web search in any call" },
  { name: "no-hedge", help: "Strip caution and hedging from idea.md before any step reads it, so the run doesn't drift toward overly safe answers; the original is kept as idea.original.md" },
];

/** The help line for one flag: `--name <arg>`, padded, then the help text and default. */
export function flagHelp(flag: SettingFlag): string {
  const usage = `--${flag.name}${flag.arg ? ` ${flag.arg}` : ""}`;
  return `${usage.padEnd(26)} ${flag.help}${flag.default ? ` [${flag.default}]` : ""}`;
}
