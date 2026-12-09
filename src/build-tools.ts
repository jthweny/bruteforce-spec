import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { SITE_REFERENCE_DIR } from "./mimic-url.ts";
import { listRepoFiles, normalizeRepoPath, OPENAI_SCAN_TOOLS, readRepoFile, searchRepoFiles } from "./scan-tools.ts";

/** The folder a read tool looks in: the run's saved site for paths under `site-reference/`, else the repository. */
function readTarget(repoDir: string, referenceDir: string | undefined, path: string | undefined): { root: string; path: string | undefined; prefix: string } {
  const cleaned = normalizeRepoPath(path ?? "");
  if (referenceDir && (cleaned === SITE_REFERENCE_DIR || cleaned.startsWith(`${SITE_REFERENCE_DIR}/`))) {
    return { root: referenceDir, path: cleaned.slice(SITE_REFERENCE_DIR.length + 1) || undefined, prefix: `${SITE_REFERENCE_DIR}/` };
  }
  return { root: repoDir, path: path?.trim() ? path.trim() : undefined, prefix: "" };
}

/** `list_files` for scan and build agents. A build agent with a saved site also lists `site-reference/`. */
export const listToolFiles = async (repoDir: string, referenceDir: string | undefined, path?: string, limit?: number): Promise<string> => {
  const target = readTarget(repoDir, referenceDir, path);
  const { files, truncated } = await listRepoFiles(target.root, target.path, limit);
  return files.length ? `${files.map(file => target.prefix + file).join("\n")}${truncated ? "\n(truncated)" : ""}` : "(no files)";
};

/** `search_files` for scan and build agents, with matches under `site-reference/` named by that path. */
export const searchToolFiles = async (repoDir: string, referenceDir: string | undefined, query: string, path?: string, limit?: number): Promise<string> => {
  const target = readTarget(repoDir, referenceDir, path);
  const found = await searchRepoFiles(target.root, query, target.path, limit);
  return target.prefix ? found.replace(/^(?!No matches|\(truncated)/gm, target.prefix) : found;
};

/** `read_file` for scan and build agents. Files under `site-reference/` can be read, never written. */
export const readToolFile = async (repoDir: string, referenceDir: string | undefined, path: string, offset?: number, limit?: number): Promise<string> => {
  const target = readTarget(repoDir, referenceDir, path);
  const text = await readRepoFile(target.root, target.path ?? "", offset, limit);
  return target.prefix ? text.replace(/^\[/, `[${target.prefix}`) : text;
};

/** Stops a write aimed at `site-reference/`: reads of that path go to the captured site, so a file written there could never be read back. */
export function refuseReferenceWrite(referenceDir: string | undefined, path: string): void {
  if (readTarget("", referenceDir, path).prefix) throw new Error(`${SITE_REFERENCE_DIR}/ is the captured site, kept read-only outside the repository. Write the file somewhere else.`);
}

/**
 * Resolves a writable path strictly inside `worktreeDir`, refusing absolute paths,
 * `..` traversal, `.git` modification, or symlinks escaping the worktree root.
 */
export const resolveWorktreeWritePath = async (worktreeDir: string, filePath: string): Promise<{ root: string; fullPath: string; relPath: string }> => {
  const cleaned = filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || isAbsolute(filePath)) {
    throw new Error(`Invalid relative path: "${filePath}"`);
  }
  const segments = cleaned.split("/");
  if (segments.some(part => !part || part === "." || part === ".." || part === ".git" || part === "node_modules")) {
    throw new Error(`Path "${filePath}" cannot traverse outside the worktree or modify .git / node_modules.`);
  }
  const root = await realpath(worktreeDir);
  const candidate = resolve(root, cleaned);
  const rel = relative(root, candidate);
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    throw new Error(`Path "${filePath}" escapes the worktree.`);
  }
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]!);
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        break;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      let actual: string;
      try {
        actual = await realpath(current);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          throw new Error(`Path "${filePath}" traverses a dangling symlink.`);
        }
        throw error;
      }
      const back = relative(root, actual);
      if (back.startsWith(`..${sep}`) || back === ".." || isAbsolute(back)) {
        throw new Error(`Path "${filePath}" resolves outside the worktree via symlink.`);
      }
      if (back.split(/[\\/]/).some(part => part === ".git" || part === "node_modules")) {
        throw new Error(`Path "${filePath}" resolves into .git or node_modules via symlink.`);
      }
      current = actual;
    }
  }
  return { root, fullPath: candidate, relPath: rel.replace(/\\/g, "/") };
};

export const writeWorktreeFile = async (worktreeDir: string, filePath: string, content: string): Promise<string> => {
  const { fullPath, relPath } = await resolveWorktreeWritePath(worktreeDir, filePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
  return `Wrote ${relPath} (${content.length} chars).`;
};

export const editWorktreeFile = async (
  worktreeDir: string,
  params: { path: string; old_text: string; new_text: string },
): Promise<string> => {
  if (!params.old_text) throw new Error("old_text must be a non-empty string.");
  const { fullPath, relPath } = await resolveWorktreeWritePath(worktreeDir, params.path);
  const before = await readFile(fullPath, "utf8");
  const first = before.indexOf(params.old_text);
  if (first === -1) throw new Error(`old_text was not found in ${relPath}. Read the file first and pass exact text.`);
  if (before.indexOf(params.old_text, first + 1) !== -1) {
    throw new Error(`old_text matched multiple places in ${relPath}. Include more surrounding lines so the match is unique.`);
  }
  const after = before.slice(0, first) + params.new_text + before.slice(first + params.old_text.length);
  await writeFile(fullPath, after, "utf8");
  return `Edited ${relPath}.`;
};

export const deleteWorktreeFile = async (worktreeDir: string, filePath: string): Promise<string> => {
  const { fullPath, relPath } = await resolveWorktreeWritePath(worktreeDir, filePath);
  const info = await stat(fullPath);
  if (info.isDirectory()) throw new Error(`"${relPath}" is a directory; delete individual files only.`);
  await rm(fullPath);
  return `Deleted ${relPath}.`;
};

export const OPENAI_BUILD_TOOLS = [
  ...OPENAI_SCAN_TOOLS,
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a source file inside the assigned git worktree.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the repository." },
          content: { type: "string", description: "Complete UTF-8 file content to write." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace one exact unique substring inside an existing file in the assigned git worktree.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the repository." },
          old_text: { type: "string", description: "Exact existing substring to replace (must occur once)." },
          new_text: { type: "string", description: "Replacement text." },
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete an obsolete file inside the assigned git worktree.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the repository." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
] as const;

export const executeBuildToolCall = async (
  worktreeDir: string,
  name: string,
  rawArgs: Record<string, unknown>,
  referenceDir?: string,
): Promise<string> => {
  const path = typeof rawArgs.path === "string" ? rawArgs.path : undefined;
  const limit = typeof rawArgs.limit === "number" ? rawArgs.limit : undefined;
  if (name === "list_files") return listToolFiles(worktreeDir, referenceDir, path, limit);
  if (name === "search_files") return searchToolFiles(worktreeDir, referenceDir, typeof rawArgs.query === "string" ? rawArgs.query : "", path, limit);
  if (name === "read_file") return readToolFile(worktreeDir, referenceDir, path ?? "", typeof rawArgs.offset === "number" ? rawArgs.offset : undefined, limit);
  if (name === "write_file" || name === "edit_file" || name === "delete_file") refuseReferenceWrite(referenceDir, String(rawArgs.path ?? ""));
  if (name === "write_file") {
    return writeWorktreeFile(worktreeDir, String(rawArgs.path ?? ""), typeof rawArgs.content === "string" ? rawArgs.content : "");
  }
  if (name === "edit_file") {
    return editWorktreeFile(worktreeDir, {
      path: String(rawArgs.path ?? ""),
      old_text: typeof rawArgs.old_text === "string" ? rawArgs.old_text : "",
      new_text: typeof rawArgs.new_text === "string" ? rawArgs.new_text : "",
    });
  }
  if (name === "delete_file") {
    return deleteWorktreeFile(worktreeDir, String(rawArgs.path ?? ""));
  }
  return `Error: unknown build tool "${name}".`;
};
