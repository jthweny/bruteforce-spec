import { execFile } from "node:child_process";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Directories skipped during fallback filesystem walks. */
const SKIP_DIRS: Record<string, true> = {
  ".git": true, node_modules: true, dist: true, build: true, ".next": true, ".nuxt": true, ".svelte-kit": true, ".turbo": true,
  coverage: true, __pycache__: true, ".venv": true, venv: true, target: true, ".cache": true, ".idea": true, ".vscode": true, vendor: true,
};

const MAX_READ_BYTES = 24 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_CONTEXT_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8192;

/** Returns true when a buffer looks binary (contains a NUL byte in the leading sample). */
export function isBinaryBuffer(buffer: Uint8Array): boolean {
  const limit = Math.min(buffer.length, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/** Normalizes a path to forward slashes without leading `./`. */
export function normalizeRepoPath(filePath: string): string {
  return filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function hasGitSegment(relPath: string): boolean {
  return relPath === ".git" || relPath.startsWith(".git/") || relPath.includes("/.git/") || relPath.endsWith("/.git");
}

/**
 * Resolves `filePath` strictly inside `repoDir` (blocks traversal, absolute escapes, symlinks out of repo, and `.git`).
 * When `allowDir` is false (default), requires a regular file.
 */
export async function resolveRepoPath(
  repoDir: string,
  filePath: string,
  options: { allowDir?: boolean } = {},
): Promise<{ abs: string; rel: string; isDir: boolean }> {
  const rel = normalizeRepoPath(filePath);
  if (!rel && !options.allowDir) throw new Error("File path must not be empty.");
  if (isAbsolute(filePath)) throw new Error(`Path "${filePath}" must be relative to the repository.`);
  if (rel.split("/").some(part => part === "..")) throw new Error(`Path "${filePath}" cannot escape the repository.`);
  if (hasGitSegment(rel)) throw new Error(`Path "${filePath}" is inside .git and cannot be read.`);
  const root = await realpath(repoDir);
  const candidate = rel ? resolve(root, rel) : root;
  const target = await realpath(candidate);
  const back = relative(root, target);
  if (back.startsWith(`..${sep}`) || back === ".." || isAbsolute(back)) {
    throw new Error(`Path "${filePath}" escapes the repository folder.`);
  }
  const normalizedBack = back.replace(/\\/g, "/");
  if (hasGitSegment(normalizedBack)) throw new Error(`Path "${filePath}" is inside .git and cannot be read.`);
  const info = await stat(target);
  if (info.isDirectory()) {
    if (!options.allowDir) throw new Error(`"${filePath}" is a directory, not a file.`);
    return { abs: target, rel: normalizedBack, isDir: true };
  }
  if (!info.isFile()) throw new Error(`"${filePath}" is not a regular file.`);
  return { abs: target, rel: normalizedBack, isDir: false };
}

/** Checks whether a file is readable UTF-8 text within `maxBytes`. */
export async function isReadableTextFile(absPath: string, maxBytes = MAX_CONTEXT_FILE_BYTES): Promise<boolean> {
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > maxBytes) return false;
    const handle = await open(absPath, "r");
    try {
      const sample = new Uint8Array(Math.min(info.size, BINARY_SAMPLE_BYTES));
      const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
      return !isBinaryBuffer(sample.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function gitListFiles(repoDir: string): Promise<string[] | undefined> {
  try {
    await stat(join(repoDir, ".git"));
  } catch {
    return undefined;
  }
  const { promise, resolve: done } = Promise.withResolvers<string[] | undefined>();
  execFile(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: repoDir, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout) => {
      if (error) { done(undefined); return; }
      const items = stdout.split("\0").map(item => item.replace(/\\/g, "/")).filter(item => item && !hasGitSegment(item));
      done(items);
    },
  );
  return promise;
}

async function walkRepoFiles(dir: string, prefix: string, out: string[], limit: number): Promise<boolean> {
  if (out.length >= limit) return true;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return false; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (out.length >= limit) return true;
    if (Object.hasOwn(SKIP_DIRS, entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (await walkRepoFiles(join(dir, entry.name), rel, out, limit)) return true;
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return false;
}

/**
 * Lists files inside `repoDir` (optionally scoped under `subPath`), respecting `.gitignore` when inside a git repo.
 */
export async function listRepoFiles(
  repoDir: string,
  subPath?: string,
  maxEntries = 300,
): Promise<{ files: string[]; truncated: boolean }> {
  const cap = Math.max(1, Math.min(maxEntries, 1000));
  let prefix = "";
  if (subPath?.trim()) {
    const resolved = await resolveRepoPath(repoDir, subPath, { allowDir: true });
    if (!resolved.isDir) return { files: [resolved.rel], truncated: false };
    prefix = resolved.rel;
  }
  const fromGit = await gitListFiles(repoDir);
  if (fromGit) {
    const filtered = (prefix ? fromGit.filter(item => item.startsWith(`${prefix}/`)) : fromGit)
      .filter(item => !item.split("/").some(seg => Object.hasOwn(SKIP_DIRS, seg)))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { files: filtered.slice(0, cap), truncated: filtered.length > cap };
  }
  const files: string[] = [];
  const startDir = prefix ? join(repoDir, prefix) : repoDir;
  const truncated = await walkRepoFiles(startDir, prefix, files, cap);
  return { files, truncated };
}

/**
 * Searches text files inside `repoDir` for `query` (case-insensitive regex or literal fallback).
 */
export async function searchRepoFiles(
  repoDir: string,
  query: string,
  subPath?: string,
  maxMatches = 80,
): Promise<string> {
  const needle = query.trim();
  if (!needle) throw new Error("query must not be empty.");
  const cap = Math.max(1, Math.min(maxMatches, 200));
  let regex: RegExp;
  try { regex = new RegExp(needle, "i"); }
  catch { regex = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); }

  const { files } = await listRepoFiles(repoDir, subPath, 600);
  const hits: string[] = [];
  let truncated = false;
  for (const rel of files) {
    if (hits.length >= cap) { truncated = true; break; }
    let target: { abs: string; rel: string; isDir: boolean };
    try { target = await resolveRepoPath(repoDir, rel); }
    catch { continue; }
    if (!await isReadableTextFile(target.abs, MAX_SEARCH_FILE_BYTES)) continue;
    let content: string;
    try { content = await readFile(target.abs, "utf8"); }
    catch { continue; }
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!regex.test(line)) continue;
      const snippet = line.replace(/\r$/, "").slice(0, 200);
      hits.push(`${rel}:${i + 1}: ${snippet}`);
      if (hits.length >= cap) { truncated = true; break; }
    }
  }
  if (!hits.length) return `No matches for "${needle}".`;
  return `${hits.join("\n")}${truncated ? `\n(truncated at ${cap} matches)` : ""}`;
}

/**
 * Reads a slice of a text file inside `repoDir`, returning numbered lines capped by line count and byte limit.
 */
export async function readRepoFile(
  repoDir: string,
  filePath: string,
  offset = 1,
  limit = 200,
): Promise<string> {
  const target = await resolveRepoPath(repoDir, filePath);
  if (!await isReadableTextFile(target.abs, MAX_CONTEXT_FILE_BYTES)) {
    throw new Error(`"${filePath}" is binary or too large to read.`);
  }
  const content = await readFile(target.abs, "utf8");
  const lines = content.split("\n");
  const start = Math.max(1, Number.isFinite(offset) ? Math.floor(offset) : 1);
  const count = Math.max(1, Math.min(400, Number.isFinite(limit) ? Math.floor(limit) : 200));
  const slice = lines.slice(start - 1, start - 1 + count);
  const out: string[] = [];
  let bytes = 0;
  let cutByBytes = false;
  for (let i = 0; i < slice.length; i++) {
    const formatted = `${start + i}: ${slice[i]!.replace(/\r$/, "")}`;
    if (bytes + formatted.length + 1 > MAX_READ_BYTES && out.length > 0) {
      cutByBytes = true;
      break;
    }
    out.push(formatted);
    bytes += formatted.length + 1;
  }
  const end = start + out.length - 1;
  const header = `[${target.rel} lines ${start}-${Math.max(start, end)} of ${lines.length}${cutByBytes ? " (byte limit reached)" : ""}]`;
  return `${header}\n${out.join("\n")}`;
}

/** OpenAI chat-completions tool definitions for the read-only repository scanner. */
export const OPENAI_SCAN_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in the repository (or inside a subfolder). Respects .gitignore and skips build/vendor directories.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional relative subfolder path to list (omit for the repository root)." },
          limit: { type: "number", description: "Maximum number of files to return (default 300, max 1000)." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search text files in the repository for a keyword or regular expression (case-insensitive).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text or regular expression to search for." },
          path: { type: "string", description: "Optional relative subfolder path to scope the search." },
          limit: { type: "number", description: "Maximum number of matching lines to return (default 80, max 200)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read lines from a text file in the repository.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path of the file inside the repository." },
          offset: { type: "number", description: "1-based starting line number (default 1)." },
          limit: { type: "number", description: "Maximum lines to read (default 200, max 400)." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
] as const;
