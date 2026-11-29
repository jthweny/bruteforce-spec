import { readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Resolves `filePath` strictly inside `dir` and verifies it is in the explicit `allowed` list.
 * Blocks absolute paths, `..` traversal, symlinks escaping `dir`, and unlisted files.
 */
export async function resolveAllowedFile(dir: string, allowed: readonly string[], filePath: string): Promise<string> {
  const rel = filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const normalizedAllowed = new Set(allowed.map((item) => item.replace(/\\/g, "/").replace(/^\.\//, "")));
  if (!rel || isAbsolute(filePath) || !normalizedAllowed.has(rel)) {
    throw new Error(`File "${filePath}" is not editable. Allowed files: ${allowed.join(", ")}`);
  }
  const root = await realpath(dir);
  const target = await realpath(resolve(root, rel));
  const back = relative(root, target);
  if (!back || back.startsWith(`..${sep}`) || back === ".." || isAbsolute(back)) {
    throw new Error(`File "${filePath}" escapes the working folder.`);
  }
  return target;
}

/** Reads one allowlisted file from the sandboxed working folder. */
export async function readAllowedFile(dir: string, allowed: readonly string[], filePath: string): Promise<string> {
  const target = await resolveAllowedFile(dir, allowed, filePath);
  return readFile(target, "utf8");
}

export interface EditParams {
  path: string;
  old_text: string;
  new_text: string;
}

/**
 * Applies one exact single-match search-and-replace edit to an allowlisted file.
 * Refuses ambiguous matches, missing matches, or edits that would blank the whole file.
 */
export async function editAllowedFile(dir: string, allowed: readonly string[], params: EditParams): Promise<string> {
  if (typeof params.old_text !== "string" || !params.old_text) throw new Error("old_text must be a non-empty string.");
  if (typeof params.new_text !== "string") throw new Error("new_text must be a string.");
  const target = await resolveAllowedFile(dir, allowed, params.path);
  const before = await readFile(target, "utf8");
  const first = before.indexOf(params.old_text);
  if (first === -1) throw new Error(`old_text was not found in ${params.path}. Read the file and pass exact matching text.`);
  if (before.indexOf(params.old_text, first + 1) !== -1) {
    throw new Error(`old_text matched more than once in ${params.path}. Include more surrounding context so the match is unique.`);
  }
  const after = before.slice(0, first) + params.new_text + before.slice(first + params.old_text.length);
  if (!after.trim()) throw new Error(`Refusing to empty ${params.path}.`);
  await writeFile(target, after, "utf8");
  return `Edited ${params.path}.`;
}

/** OpenAI chat-completions tool definitions for the sandboxed read and edit tools. */
export const OPENAI_EDIT_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read the current text of one of the supplied files in the working folder.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path of the supplied file (for example, idea.md)." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "Make a targeted edit to one of the supplied files by replacing one exact substring. Pass new_text as \"\" to remove the matched text.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path of the supplied file (for example, idea.md)." },
          old_text: { type: "string", description: "Exact existing text in the file to replace (must match uniquely)." },
          new_text: { type: "string", description: "Replacement text, or empty string to delete old_text." },
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false,
      },
    },
  },
] as const;
