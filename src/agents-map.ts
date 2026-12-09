import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const CODEBASE_MAP_START = "<!-- bruteforce-spec:codebase-map:start -->";
export const CODEBASE_MAP_END = "<!-- bruteforce-spec:codebase-map:end -->";
export const MAX_AGENTS_MAP_CHARS = 14_000;

export const SCOUT_ANGLES: readonly string[] = [
  "Architecture, entry points, runtime boundaries, and directory/module map.",
  "Core contracts, shared types, state machines, storage formats, and non-negotiable invariants.",
  "Build, test, typecheck, bundle, and verification commands, configuration files, and environment variables.",
  "Integration boundaries, UI/API rules, security/isolation constraints, failure modes, and sharp edges.",
];

export type ExistingAgentsDoc = {
  /** Which file was read (`AGENTS.md` or `.omp/AGENTS.md`). */
  sourcePath: string;
  /** True only when root `AGENTS.md` itself existed in `repoDir`. */
  hasRootAgentsMd: boolean;
  /** Full raw text of the existing file. */
  fullText: string;
  /** Human-owned rules outside the managed codebase-map markers; never modified by scouts. */
  pinnedText: string;
  /** Previous agent-maintained codebase map inside the markers, if any. */
  priorMap: string;
};

/**
 * Splits an `AGENTS.md` document into its human-owned pinned rules and its fenced
 * `bruteforce-spec:codebase-map` section, if present.
 */
export const splitAgentsDoc = (text: string): { pinnedText: string; priorMap: string } => {
  const start = text.indexOf(CODEBASE_MAP_START);
  const end = start === -1 ? -1 : text.indexOf(CODEBASE_MAP_END, start + CODEBASE_MAP_START.length);
  if (start === -1 || end === -1) {
    return { pinnedText: text.trim(), priorMap: "" };
  }
  const before = text.slice(0, start).trimEnd();
  const inside = text.slice(start + CODEBASE_MAP_START.length, end).trim();
  const after = text.slice(end + CODEBASE_MAP_END.length).trimStart();
  const pinnedText = [before, after].filter(Boolean).join("\n\n").trim();
  return { pinnedText, priorMap: inside };
};

/**
 * Reads `AGENTS.md` from `repoDir` (falling back to `.omp/AGENTS.md` as read-only seed context
 * when root `AGENTS.md` does not exist yet).
 */
export const readExistingAgentsDoc = async (repoDir: string): Promise<ExistingAgentsDoc | undefined> => {
  for (const [rel, isRoot] of [["AGENTS.md", true], [".omp/AGENTS.md", false]] as const) {
    try {
      const fullText = await readFile(join(repoDir, rel), "utf8");
      const { pinnedText, priorMap } = splitAgentsDoc(fullText);
      return { sourcePath: rel, hasRootAgentsMd: isRoot, fullText, pinnedText, priorMap };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
  }
  return undefined;
};

/**
 * Truncates a codebase map cleanly on a line boundary if a model exceeded `maxChars`,
 * preventing runaway prompt growth across repeated `/loop` runs.
 */
export const boundMapBody = (body: string, maxChars = MAX_AGENTS_MAP_CHARS): string => {
  const clean = body
    .replaceAll(CODEBASE_MAP_START, "")
    .replaceAll(CODEBASE_MAP_END, "")
    .trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf("\n");
  return `${(lastNewline > maxChars * 0.7 ? slice.slice(0, lastNewline) : slice).trimEnd()}\n`;
};

/**
 * Combines human-owned pinned content (preserved verbatim outside the markers) with the
 * refreshed, size-bounded `## Codebase Map` block.
 */
export const mergeAgentsDoc = (
  existingRootText: string | undefined,
  mapBody: string,
  maxMapChars = MAX_AGENTS_MAP_CHARS,
): string => {
  const bounded = boundMapBody(mapBody, maxMapChars);
  const mapContent = bounded.startsWith("## ") ? bounded : `## Codebase Map\n\n${bounded}`;
  const fencedBlock = `${CODEBASE_MAP_START}\n${mapContent}\n${CODEBASE_MAP_END}`;

  if (!existingRootText || !existingRootText.trim()) {
    return `# AGENTS.md\n\n${fencedBlock}\n`;
  }

  const start = existingRootText.indexOf(CODEBASE_MAP_START);
  const end = start === -1 ? -1 : existingRootText.indexOf(CODEBASE_MAP_END, start + CODEBASE_MAP_START.length);
  if (start !== -1 && end !== -1) {
    const before = existingRootText.slice(0, start).trimEnd();
    const after = existingRootText.slice(end + CODEBASE_MAP_END.length).trimStart();
    return `${[before, fencedBlock, after].filter(Boolean).join("\n\n")}\n`;
  }

  return `${existingRootText.trimEnd()}\n\n${fencedBlock}\n`;
};

/** Atomically writes `<repoDir>/AGENTS.md` so interrupted runs never leave a partial file. */
export const syncRepoAgentsFile = async (repoDir: string, content: string): Promise<string> => {
  const target = join(repoDir, "AGENTS.md");
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, content, "utf8");
  await rename(temporary, target);
  return target;
};
