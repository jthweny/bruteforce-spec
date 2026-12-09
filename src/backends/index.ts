import type { ModelBackend } from "../contracts.ts";
import { BACKENDS, type BackendName, type Settings } from "../settings.ts";
import { ClaudeModel } from "./claude.ts";
import { CodexModel } from "./codex.ts";
import { FileModel } from "./file.ts";
import { OmpModel } from "./omp.ts";
import { OpenAIModel, openaiConfig } from "./openai.ts";
import { which } from "./process.ts";

/** The executable each CLI backend runs; BRUTEFORCE_SPEC_<NAME> points at a different binary. */
export function backendExecutable(name: Exclude<BackendName, "openai">, env: NodeJS.ProcessEnv = process.env): string {
  return env[`BRUTEFORCE_SPEC_${name.toUpperCase()}`] || name;
}

/** Auto-detect order: the first agent CLI on PATH, then an OpenAI-compatible endpoint named in the environment. */
export function detectBackend(env: NodeJS.ProcessEnv = process.env): BackendName | undefined {
  for (const name of ["omp", "claude", "codex"] as const) {
    const executable = backendExecutable(name, env);
    if (executable.includes("/") || which(executable, env)) return name;
  }
  return env.BRUTEFORCE_SPEC_OPENAI_BASE_URL || env.OPENAI_BASE_URL || env.BRUTEFORCE_SPEC_OPENAI_API_KEY || env.OPENAI_API_KEY ? "openai" : undefined;
}

/** Settings' backend, else the auto-detected one. Errors if nothing usable is installed. */
export function resolveBackend(settings: Settings, env: NodeJS.ProcessEnv = process.env): BackendName {
  // The fake model answers every call itself, so tests need no agent CLI installed.
  const name = settings.backend ?? detectBackend(env) ?? (env.BRUTEFORCE_SPEC_FAKE_MODEL ? "omp" : undefined);
  if (!name) throw new Error(`No model backend found. Install one of omp, claude or codex, set BRUTEFORCE_SPEC_OPENAI_BASE_URL for an OpenAI-compatible endpoint, or pass --backend (${BACKENDS.join(", ")}).`);
  if (name === "openai" && !settings.model && !env.BRUTEFORCE_SPEC_OPENAI_MODEL) throw new Error("The openai backend needs a model: pass --model or set BRUTEFORCE_SPEC_OPENAI_MODEL.");
  return name;
}

/** The only place a backend is built. BRUTEFORCE_SPEC_FAKE_MODEL swaps in canned answers for tests. */
export function createBackend(name: BackendName, env: NodeJS.ProcessEnv = process.env): ModelBackend {
  if (env.BRUTEFORCE_SPEC_FAKE_MODEL) return new FileModel(env.BRUTEFORCE_SPEC_FAKE_MODEL);
  switch (name) {
    case "omp": return new OmpModel(backendExecutable("omp", env), undefined, env);
    case "claude": return new ClaudeModel(backendExecutable("claude", env), env);
    case "codex": return new CodexModel(backendExecutable("codex", env), env);
    case "openai": return new OpenAIModel(openaiConfig(env));
  }
}

/** The user's current default model for a backend, read from that agent's own settings. Not affected by BRUTEFORCE_SPEC_FAKE_MODEL. */
export function backendDefaultModel(name: BackendName, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  return createBackend(name, { ...env, BRUTEFORCE_SPEC_FAKE_MODEL: "" }).defaultModel?.() ?? Promise.resolve(undefined);
}
