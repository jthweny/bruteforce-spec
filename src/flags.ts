import { MAX_ROUND_WIDTH, MIN_ROUND_WIDTH } from "./round-width.ts";
import { BACKENDS, DEFAULTS } from "./settings.ts";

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
}

/** Every run setting a user can pass to `bruteforce-spec new` (and, on resume, the limits). One source for help, parsing and /spec completion. */
export const SETTING_FLAGS: readonly SettingFlag[] = [
  { name: "backend", value: "choice", arg: "<name>", choices: BACKENDS, help: `Who runs the model calls: ${BACKENDS.join(", ")}`, default: "first installed of omp, claude, codex; then openai if BRUTEFORCE_SPEC_OPENAI_BASE_URL or OPENAI_API_KEY is set" },
  { name: "model", value: "model", arg: "<model>", help: "Model for every stage", default: "the backend's default" },
  { name: "judge-model", value: "model", arg: "<model>", help: "Model for the judges", default: "--model" },
  { name: "review-model", value: "model", arg: "<model>", help: "Model for the fresh review", default: "--model" },
  { name: "finish-model", value: "model", arg: "<model>", help: "Model for compress, coverage check, patch and the fresh review; may change on resume", default: "--model" },
  { name: "seed-models", value: "models", arg: "a,b,c", help: "Rotate models across the seeds" },
  { name: "blind-seeds", value: "number", arg: "<n>", help: "Blind seeds in stage 2", default: String(DEFAULTS.blindSeeds) },
  { name: "lenses", value: "choices", arg: "<list>", choices: ["plain", "simplest", "bend"], help: "Lens per blind seed", default: DEFAULTS.lenses.join(",") },
  { name: "angle-critics", value: "number", arg: "<n>", help: "Critics per angle check", default: String(DEFAULTS.angleCritics) },
  { name: "max-angle-checks", value: "number", arg: "<n>", help: "Most angle checks in one run", default: String(DEFAULTS.maxAngleChecks) },
  { name: "loopback-top", value: "number", arg: "<percent>", help: "Percent of the best blind seeds asked back, with the same model and personality, for a contrarian approach that then faces the champion in a blind vote; 0 turns it off", default: String(DEFAULTS.loopbackTop) },
  { name: "seeds-per-round", value: "number", arg: "<n>", help: `Parallel requests in each challenge round, merged into the champion after the round (at most ${MAX_ROUND_WIDTH})`, default: `auto: ${MIN_ROUND_WIDTH}, one more per hour of --time-limit past the first, up to ${MAX_ROUND_WIDTH}` },
  { name: "judge-votes", value: "number", arg: "<n>", help: "Judges per vote", default: String(DEFAULTS.judgeVotes) },
  { name: "quiet-rounds", value: "number", arg: "<n>", help: "Quiet rounds in a row that end stage 4", default: String(DEFAULTS.quietRounds) },
  { name: "max-rounds", value: "number", arg: "<n>", help: "Hard stop for stage 4", default: String(DEFAULTS.maxRounds) },
  { name: "max-calls", value: "number", arg: "<n>", help: "Hard stop for the whole run", default: "auto: 30 + max-rounds x (seeds per round + 1)" },
  { name: "call-timeout", value: "duration", arg: "<time>", help: "Time limit for one call, like 45m", default: DEFAULTS.callTimeout },
  { name: "parallel", value: "number", arg: "<n>", help: "Calls running at the same time; rate limits halve it", default: "seeds per round" },
  { name: "time-limit", value: "duration", arg: "<time>", help: "Soft cap on the run's active time, like 3h: no new round or angle check starts once it would be passed; the spec is always written" },
  { name: "max-prompt-chars", value: "number", arg: "<n>", help: "Longest prompt the script sends", default: String(DEFAULTS.maxPromptChars) },
  { name: "context", value: "paths", arg: "<files>", help: "Extra files for every prompt, comma-separated or repeated" },
  { name: "auto-scan", help: "Scan the current repository with a read-only agent to find and add relevant context files automatically" },
  { name: "scan-prompt", value: "text", arg: "<text>", help: "Tell the context scanner specifically what information or files to look for in the repository (implies --auto-scan)" },
  { name: "out", value: "path", arg: "<folder>", help: "Where run folders go", default: DEFAULTS.out },
  { name: "no-ask", help: "Skip the pause after the intent step" },
  { name: "no-review", help: "Skip the fresh review" },
  { name: "no-search", help: "No web search in any call" },
  { name: "no-hedge", help: "Strip caution and hedging from idea.md before any step reads it, so the run doesn't drift toward overly safe answers; the original is kept as idea.original.md" },
];

/** The help line for one flag: `--name <arg>`, padded, then the help text and default. */
export function flagHelp(flag: SettingFlag): string {
  const usage = `--${flag.name}${flag.arg ? ` ${flag.arg}` : ""}`;
  return `${usage.padEnd(26)} ${flag.help}${flag.default ? ` [${flag.default}]` : ""}`;
}
