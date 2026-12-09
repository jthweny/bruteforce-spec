import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** A Browserbase context that holds the user's own sign-in for one site origin. The id is not a credential by itself. */
export type SavedSignIn = { origin: string; contextId: string; savedAt: string };

const FILE = "sign-ins.json";

/** Outside every repository, so a saved sign-in is never committed. `BRUTEFORCE_SPEC_SITE_MAPPING_DIR` isolates tests. */
export const siteMappingDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.BRUTEFORCE_SPEC_SITE_MAPPING_DIR || join(homedir(), ".bruteforce-spec", "site-mapping");

export async function loadSignIns(env: NodeJS.ProcessEnv = process.env): Promise<SavedSignIn[]> {
  let raw: string;
  try { raw = await readFile(join(siteMappingDir(env), FILE), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error("The saved sign-in list is not readable.");
  return data.filter((item): item is SavedSignIn => Boolean(item) && typeof item.origin === "string" && typeof item.contextId === "string" && typeof item.savedAt === "string");
}

async function storeSignIns(entries: readonly SavedSignIn[], env: NodeJS.ProcessEnv): Promise<void> {
  const dir = siteMappingDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

export async function signInFor(origin: string, env: NodeJS.ProcessEnv = process.env): Promise<SavedSignIn | undefined> {
  return (await loadSignIns(env)).find(item => item.origin === origin);
}

/** Saves the sign-in for its origin and returns the one it replaced, whose context the caller deletes. */
export async function saveSignIn(entry: SavedSignIn, env: NodeJS.ProcessEnv = process.env): Promise<SavedSignIn | undefined> {
  const entries = await loadSignIns(env);
  await storeSignIns([...entries.filter(item => item.origin !== entry.origin), entry], env);
  return entries.find(item => item.origin === entry.origin);
}

export async function forgetSignIn(origin: string, env: NodeJS.ProcessEnv = process.env): Promise<SavedSignIn | undefined> {
  const entries = await loadSignIns(env);
  const found = entries.find(item => item.origin === origin);
  if (found) await storeSignIns(entries.filter(item => item !== found), env);
  return found;
}
