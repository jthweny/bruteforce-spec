import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { siteMappingDir } from "./site-mapping/sign-ins.ts";

const MAX_ENV_BYTES = 64 * 1024;
const CREDENTIALS_FILE = "credentials.env";
export const SITE_MAPPING_KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "BRUTEFORCE_SPEC_BROKER_KEY"] as const;
export type SiteMappingKey = (typeof SITE_MAPPING_KEYS)[number];
export type SiteMappingEnvChanges = {
  browserbaseApiKey?: string | null;
  browserbaseProjectId?: string | null;
  brokerVaultKey?: string | null;
};
const ENV_FIELDS = [
  ["browserbaseApiKey", "BROWSERBASE_API_KEY"],
  ["browserbaseProjectId", "BROWSERBASE_PROJECT_ID"],
  ["brokerVaultKey", "BRUTEFORCE_SPEC_BROKER_KEY"],
] as const satisfies readonly (readonly [keyof SiteMappingEnvChanges, SiteMappingKey])[];

/**
 * The one file the site-mapping credentials are saved in: per user, outside every repository, so they are
 * configured in whichever project the dashboard or CLI starts. `BRUTEFORCE_SPEC_SITE_MAPPING_DIR` isolates tests.
 */
export const savedCredentialsFile = (env: NodeJS.ProcessEnv = process.env): string => join(siteMappingDir(env), CREDENTIALS_FILE);

export function withoutSiteMappingSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv = { ...env };
  for (const key of SITE_MAPPING_KEYS) delete childEnv[key];
  return childEnv;
}

export type SiteMappingSecretsStatus = {
  browserbase: { apiKeyConfigured: boolean; projectIdConfigured: boolean; ready: boolean };
  brokerVault: { keyConfigured: boolean };
};

async function readSavedCredentials(path: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`The saved credentials must be a regular file with mode 0600: ${path}`, { cause: error });
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_ENV_BYTES) throw new Error(`The saved credentials must be a regular file no larger than 64 KiB: ${path}`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) throw new Error(`The saved credentials can be read by other users. Run chmod 600 ${path}`);
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

function parsedCredentials(text: string): NodeJS.Dict<string> {
  try { return parseEnv(text); }
  catch (cause) { throw new Error("The saved credentials file is not valid dotenv syntax.", { cause }); }
}

/** Puts the saved credentials into `env` for this process. A variable already set there wins. */
export async function loadSavedCredentials(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const text = await readSavedCredentials(savedCredentialsFile(env));
  if (text === undefined) return;
  const parsed = parsedCredentials(text);
  for (const key of SITE_MAPPING_KEYS) {
    if (env[key] === undefined && parsed[key]?.trim()) env[key] = parsed[key];
  }
}

export function brokerVaultKeyProblem(value: string): string | undefined {
  if (!/^(?:[A-Za-z0-9+/]{4}){10}[A-Za-z0-9+/]{3}=$/.test(value)) return "The broker key must be canonical base64 for exactly 32 bytes.";
  const key = Buffer.from(value, "base64");
  const valid = key.length === 32 && key.toString("base64") === value;
  key.fill(0);
  return valid ? undefined : "The broker key must be canonical base64 for exactly 32 bytes.";
}

async function atomicWriteCredentials(env: NodeJS.ProcessEnv, text: string): Promise<void> {
  const folder = siteMappingDir(env);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const target = savedCredentialsFile(env);
  const temporary = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let handle;
  let renamed = false;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, target);
    renamed = true;
    const directory = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {});
    if (!renamed) await unlink(temporary).catch(() => {});
  }
}

/** Saves, replaces or removes credentials in the per-user file and in `env`, so this process uses them at once. */
export async function updateSavedCredentials(
  changes: SiteMappingEnvChanges,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SiteMappingSecretsStatus> {
  const existing = await readSavedCredentials(savedCredentialsFile(env)) ?? "";
  const updates = new Map<SiteMappingKey, string | null>();
  for (const [field, key] of ENV_FIELDS) {
    const value = changes[field];
    if (value !== undefined) updates.set(key, value);
  }
  if (!updates.size) throw new Error("Choose at least one credential to save or remove.");
  const kept = existing.split(/\r?\n/).filter(line => {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    return key === undefined || !SITE_MAPPING_KEYS.some(candidate => candidate === key && updates.has(candidate));
  });
  const appended = [...updates].flatMap(([key, value]) => value === null ? [] : [`${key}=${value}`]);
  const text = [...kept, ...appended].join("\n").trim() + "\n";
  await atomicWriteCredentials(env, text);
  for (const [key, value] of updates) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  return siteMappingSecretsStatus(env);
}

export function siteMappingSecretsStatus(env: NodeJS.ProcessEnv = process.env): SiteMappingSecretsStatus {
  const apiKeyConfigured = Boolean(env.BROWSERBASE_API_KEY?.trim());
  const projectIdConfigured = Boolean(env.BROWSERBASE_PROJECT_ID?.trim());
  return {
    browserbase: { apiKeyConfigured, projectIdConfigured, ready: apiKeyConfigured && projectIdConfigured },
    brokerVault: { keyConfigured: Boolean(env.BRUTEFORCE_SPEC_BROKER_KEY?.trim()) },
  };
}
