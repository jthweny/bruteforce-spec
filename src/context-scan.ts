import type { ModelBackend, ModelStream, ScannedContextFile, Thinking } from "./contracts.ts";
import { parseResponse } from "./parse.ts";
import { buildPrompt, CONTEXT_SCAN_SYSTEM_PROMPT } from "./prompts.ts";
import { isReadableTextFile, listRepoFiles, resolveRepoPath } from "./scan-tools.ts";

export interface ContextScanResult {
  summary: string;
  files: ScannedContextFile[];
}

export interface ScanContextOptions {
  idea: string;
  /** Optional specific instructions describing what information or code to find. */
  prompt?: string;
  repoDir: string;
  backend: ModelBackend;
  model?: string;
  thinking?: Thinking;
  timeoutMs?: number;
  /** Paths already included as context, so the scanner knows what is covered. */
  existing?: readonly string[];
  onStream?: ModelStream;
}

const DEFAULT_SCAN_TIMEOUT_MS = 5 * 60_000;
const REPO_HINT_LIMIT = 150;
const FORMAT_RETRY = "Your answer did not match the format. Reply with only ## Summary and ## Files (one JSON line) as instructed, with nothing before or after.";

/**
 * Verifies every path returned by the scanner: resolves strictly inside `repoDir`,
 * drops missing/binary/out-of-repo entries, and deduplicates by normalized relative path.
 */
export async function verifyScannedFiles(
  repoDir: string,
  candidates: readonly ScannedContextFile[],
): Promise<ScannedContextFile[]> {
  const seen = new Set<string>();
  const verified: ScannedContextFile[] = [];
  for (const item of candidates) {
    let resolved: { abs: string; rel: string; isDir: boolean };
    try {
      resolved = await resolveRepoPath(repoDir, item.path);
    } catch {
      continue;
    }
    if (seen.has(resolved.rel)) continue;
    if (!await isReadableTextFile(resolved.abs)) continue;
    seen.add(resolved.rel);
    verified.push({ path: resolved.rel, reason: item.reason });
  }
  return verified;
}

/**
 * Runs one read-only repository scan call using the chosen backend and returns the verified
 * list of relevant files (with short plain-English reasons) so the user or pipeline can select from them.
 */
export async function scanRepositoryContext(options: ScanContextOptions): Promise<ContextScanResult> {
  const { files: repoFiles } = await listRepoFiles(options.repoDir, undefined, REPO_HINT_LIMIT);
  const basePrompt = buildPrompt({
    kind: "context-scan",
    idea: options.idea,
    ...(options.prompt?.trim() ? { scanPrompt: options.prompt.trim() } : {}),
    ...(options.existing?.length ? { existingContext: [...options.existing] } : {}),
    repoFiles,
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  const thinking = options.thinking ?? "high";
  let lastError = "";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = attempt === 1 ? basePrompt : `${basePrompt}\n\n${FORMAT_RETRY}`;
    const output = await options.backend.callModel(
      {
        id: "context-scan",
        kind: "context-scan",
        attempt,
        ...(options.model ? { model: options.model } : {}),
        system: CONTEXT_SCAN_SYSTEM_PROMPT,
        prompt,
        tools: "scan",
        workDir: options.repoDir,
        thinking,
        timeoutMs,
      },
      undefined,
      options.onStream,
    );
    if (output.timedOut) {
      throw new Error("The repository context scan timed out.");
    }
    if (output.exitCode !== 0 || !output.text.trim()) {
      throw new Error(output.stderr.trim() || "The repository context scan failed with no output.");
    }
    try {
      const parsed = parseResponse("context-scan", output.text);
      const files = await verifyScannedFiles(options.repoDir, parsed.files);
      return { summary: parsed.summary, files };
    } catch (error) {
      lastError = (error as Error).message;
    }
  }
  throw new Error(`The context scanner returned an unreadable answer: ${lastError}`);
}
