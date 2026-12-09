import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { ModelBackend, Thinking } from "./contracts.ts";
import { AGENTS, type Agent } from "./install.ts";
import {
  applyMemoryDiffOps,
  formatMemoriesForCatalog,
  loadMemoryStore,
  projectCategoryForRepo,
  resolveMemoryDir,
  saveMemoryStore,
  stagePendingMemoryProposal,
  type MemoryDiffOp,
  type MemoryReviewMode,
  type PendingMemoryProposal,
} from "./memory.ts";
import { parseResponse } from "./parse.ts";
import { buildPrompt, SYSTEM_PROMPT } from "./prompts.ts";

export type HarnessScanMode = "new" | "all";

export type HarnessSourceStatus = {
  harness: Agent;
  available: boolean;
  totalFiles: number;
  newFiles: number;
};

export type ScanChunkStatus = {
  id: string;
  index: number;
  harnesses: Agent[];
  charCount: number;
  status: "queued" | "running" | "done" | "failed";
  candidatesFound?: number;
};

export type HarnessScanProgress = {
  scanId: string;
  phase: "idle" | "discovering" | "scanning" | "merging" | "done" | "failed";
  mode: HarnessScanMode;
  harnesses: Agent[];
  filesScanned: number;
  chunksDone: number;
  chunksTotal: number;
  candidatesFound: number;
  chunks: ScanChunkStatus[];
  summary?: string;
  error?: string;
  proposal?: PendingMemoryProposal;
  appliedCount?: number;
  startedAt: string;
  finishedAt?: string;
};

type WatermarkEntry = {
  size: number;
  mtimeMs: number;
  scannedAt: string;
};

type WatermarkMap = Record<string, WatermarkEntry>;

type DiscoveredFile = {
  harness: Agent;
  path: string;
  size: number;
  mtimeMs: number;
  startOffset: number;
};

export type CandidateLesson = {
  category: string;
  scope: "global" | "project";
  rule: string;
  evidence: string;
  /** Optional note naming an earlier unclear mid-chat direction that the user later corrected or reversed. */
  supersededAttempt?: string;
};

export type TranscriptExchange = {
  turnNumber: number;
  priorAssistant?: string;
  userPrompt: string;
};

export type EpisodeSegment = {
  harness: Agent;
  sessionId: string;
  segmentIndex: number;
  segmentTotal: number;
  text: string;
};

const MAX_FILES_PER_HARNESS = 40;
const MAX_READ_BYTES_PER_FILE = 96_000;
const MAX_JSON_READ_BYTES_PER_FILE = 2 * 1024 * 1024;
const MAX_PRIMARY_EXCHANGES = 4;
const MAX_PRIMARY_CHARS = 5_200;
const CHUNK_PACK_TARGET_CHARS = 8_500;
const MAX_CHUNKS_PER_SCAN = 20;
let wmSeq = 0;

function watermarksPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveMemoryDir(env), "scan-watermarks.json");
}

async function loadWatermarks(env: NodeJS.ProcessEnv = process.env): Promise<WatermarkMap> {
  try {
    const raw = await readFile(watermarksPath(env), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as WatermarkMap) : {};
  } catch {
    return {};
  }
}

async function saveWatermarks(map: WatermarkMap, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const target = watermarksPath(env);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${++wmSeq}.tmp`;
  await writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  await rename(tmp, target);
}

function harnessRoots(harness: Agent, home: string, env: NodeJS.ProcessEnv): string[] {
  const override = env.BRUTEFORCE_SPEC_HARNESS_SESSIONS_DIR?.trim();
  if (override) {
    return [join(resolve(override), harness)];
  }
  switch (harness) {
    case "omp":
      return [join(home, ".omp", "agent", "sessions")];
    case "claude":
      return [join(home, ".claude", "projects"), join(home, ".claude", "sessions")];
    case "codex":
      return [join(home, ".codex", "sessions"), join(home, ".codex", "archived_sessions")];
    case "opencode":
      return [join(home, ".local", "share", "opencode", "storage"), join(home, ".config", "opencode")];
    case "cursor":
      return [join(home, ".cursor", "projects")];
    case "gemini":
      return [join(home, ".gemini", "tmp")];
    case "openclaw":
      return [join(home, ".openclaw", "agents")];
  }
}

function shouldIncludeSessionFile(harness: Agent, fullPath: string, name: string): boolean {
  const ext = extname(name).toLowerCase();
  if (ext !== ".jsonl" && ext !== ".json" && ext !== ".txt") return false;
  // Skip isolated probe/temp folders created by bruteforce-spec itself so we only scan real user sessions.
  if (fullPath.includes("--private-tmp") || fullPath.includes("bruteforce-spec-")) return false;
  if (harness === "cursor") {
    return fullPath.includes("agent-transcripts") || fullPath.includes("chat");
  }
  if (harness === "openclaw") {
    return fullPath.includes("session") || fullPath.includes("transcript") || ext === ".jsonl";
  }
  if (harness === "opencode") {
    return fullPath.includes("message") || fullPath.includes("session") || ext === ".jsonl";
  }
  if (harness === "gemini") {
    return fullPath.includes("chats") || name.startsWith("session-");
  }
  if (ext === ".json" && (name === "package.json" || name === "tsconfig.json" || name === "settings.json" || name === "auth.json")) {
    return false;
  }
  return true;
}

async function walkSessionFiles(
  dir: string,
  harness: Agent,
  depth = 0,
  collected: { path: string; size: number; mtimeMs: number }[] = [],
): Promise<{ path: string; size: number; mtimeMs: number }[]> {
  if (depth > 4 || collected.length >= MAX_FILES_PER_HARNESS * 3 || !existsSync(dir)) {
    return collected;
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return collected;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && depth > 0) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith("--private-tmp") || entry.name === "node_modules" || entry.name === "cache" || entry.name === "canvases" || entry.name === "terminals") {
        continue;
      }
      await walkSessionFiles(full, harness, depth + 1, collected);
    } else if (entry.isFile() && shouldIncludeSessionFile(harness, full, entry.name)) {
      try {
        const info = await stat(full);
        if (info.size > 32) {
          collected.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
        }
      } catch {
        // Ignore vanishing files.
      }
    }
  }
  return collected;
}

export async function inspectHarnessSources(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HarnessSourceStatus[]> {
  const home = homedir();
  const watermarks = await loadWatermarks(env);
  const statuses: HarnessSourceStatus[] = [];

  for (const harness of AGENTS) {
    const roots = harnessRoots(harness, home, env);
    const files: { path: string; size: number; mtimeMs: number }[] = [];
    for (const root of roots) {
      await walkSessionFiles(root, harness, 0, files);
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bounded = files.slice(0, MAX_FILES_PER_HARNESS);
    let newFiles = 0;
    for (const file of bounded) {
      const prev = watermarks[file.path];
      if (!prev || file.size > prev.size || Math.floor(file.mtimeMs) > Math.floor(prev.mtimeMs)) {
        newFiles++;
      }
    }
    statuses.push({
      harness,
      available: roots.some(root => existsSync(root)) || bounded.length > 0,
      totalFiles: bounded.length,
      newFiles,
    });
  }
  return statuses;
}

async function readSliceUtf8(filePath: string, startOffset: number, totalSize: number): Promise<string> {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") {
    if (totalSize <= 0 || totalSize > MAX_JSON_READ_BYTES_PER_FILE) return "";
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(totalSize);
      const { bytesRead } = await handle.read(buffer, 0, totalSize, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  }
  const unread = Math.max(0, totalSize - startOffset);
  if (unread === 0) return "";
  const readStart = unread > MAX_READ_BYTES_PER_FILE ? totalSize - MAX_READ_BYTES_PER_FILE : startOffset;
  const length = totalSize - readStart;
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, readStart);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function extractTextFromMessageValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map(part => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if (obj.type === "text" && typeof obj.text === "string") return obj.text;
          if (obj.type === "input_text" && typeof obj.text === "string") return obj.text;
          if (typeof obj.content === "string") return obj.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return extractTextFromMessageValue(obj.content);
  }
  return "";
}

function cleanUserText(raw: string): string {
  // Strip system-reminder / tool-inventory injections so we only scan genuine human prompts & corrections.
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<system-notice[^>]*>[\s\S]*?<\/system-notice>/gi, "")
    .replace(/<project-context>[\s\S]*?<\/project-context>/gi, "")
    .trim();
}

export function parseTranscriptExchanges(filePath: string, raw: string): TranscriptExchange[] {
  const ext = extname(filePath).toLowerCase();
  const turns: { role: "user" | "assistant"; text: string }[] = [];

  if (ext === ".jsonl") {
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const msg = (obj.message && typeof obj.message === "object" ? obj.message : obj.payload && typeof obj.payload === "object" ? obj.payload : obj) as Record<string, unknown>;
        const roleRaw = String(msg.role ?? obj.role ?? obj.type ?? "").toLowerCase();
        const role = roleRaw.includes("user") || roleRaw === "human"
          ? "user"
          : roleRaw.includes("assistant") || roleRaw === "model"
            ? "assistant"
            : undefined;
        if (!role) continue;
        const extracted = extractTextFromMessageValue(msg.content ?? msg.text ?? obj.content ?? obj.text);
        const cleaned = role === "user" ? cleanUserText(extracted) : extracted.trim().slice(0, 320);
        if (cleaned.length >= 10) {
          turns.push({ role, text: cleaned.slice(0, 1_400) });
        }
      } catch {
        // Ignore partial line at slice boundary.
      }
    }
  } else if (ext === ".json") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).messages)
          ? ((parsed as Record<string, unknown>).messages as unknown[])
          : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const roleRaw = String(rec.role ?? rec.author ?? rec.type ?? "").toLowerCase();
        const role = roleRaw.includes("user") || roleRaw === "human" ? "user" : roleRaw.includes("assistant") || roleRaw === "model" ? "assistant" : undefined;
        if (!role) continue;
        const extracted = extractTextFromMessageValue(rec.content ?? rec.parts ?? rec.text);
        const cleaned = role === "user" ? cleanUserText(extracted) : extracted.trim().slice(0, 320);
        if (cleaned.length >= 10) {
          turns.push({ role, text: cleaned.slice(0, 1_400) });
        }
      }
    } catch {
      // Ignore malformed JSON.
    }
  } else {
    const cleaned = cleanUserText(raw);
    if (cleaned.length >= 20) {
      turns.push({ role: "user", text: cleaned.slice(0, 3_000) });
    }
  }

  const exchanges: TranscriptExchange[] = [];
  let lastAssistant: string | undefined;
  for (const turn of turns) {
    if (turn.role === "assistant") {
      lastAssistant = turn.text.replace(/\s+/g, " ");
    } else {
      exchanges.push({
        turnNumber: exchanges.length + 1,
        ...(lastAssistant ? { priorAssistant: lastAssistant } : {}),
        userPrompt: turn.text,
      });
      lastAssistant = undefined;
    }
  }
  return exchanges;
}

/**
 * Splits a chat session into focused micro-episodes (~4 user turns / ~5.2k chars of primary focus)
 * while attaching BOTH a 1-turn backward overlap AND a forward resolution lookahead tail of the
 * subsequent user turns + final settled turns of that chat. That way an unclear mid-chat prompt is
 * never evaluated in isolation without the follow-up turns showing what actually met a good conclusion.
 */
export function buildEpisodeSegmentsFromTranscript(
  harness: Agent,
  sessionId: string,
  filePath: string,
  raw: string,
): EpisodeSegment[] {
  const exchanges = parseTranscriptExchanges(filePath, raw);
  if (!exchanges.length) return [];

  const windows: { startIdx: number; endIdx: number }[] = [];
  let start = 0;
  while (start < exchanges.length) {
    let end = start;
    let chars = 0;
    while (end < exchanges.length && end - start < MAX_PRIMARY_EXCHANGES) {
      const ex = exchanges[end]!;
      const added = ex.userPrompt.length + (ex.priorAssistant?.length ?? 0);
      if (end > start && chars + added > MAX_PRIMARY_CHARS) break;
      chars += added;
      end++;
    }
    windows.push({ startIdx: start, endIdx: end });
    start = end;
  }

  const totalTurns = exchanges.length;
  return windows.map((win, segmentIdx): EpisodeSegment => {
    const firstTurn = exchanges[win.startIdx]!.turnNumber;
    const lastTurn = exchanges[win.endIdx - 1]!.turnNumber;
    const lines: string[] = [
      `=== Session ${sessionId} (${harness}) · Episode ${segmentIdx + 1}/${windows.length} · Primary user turns #${firstTurn}–#${lastTurn} of ${totalTurns} ===`,
    ];

    if (win.startIdx > 0) {
      const prev = exchanges[win.startIdx - 1]!;
      lines.push(
        `[PRECEDING TURN #${prev.turnNumber} FOR CONTEXT ONLY]`,
        ...(prev.priorAssistant ? [`  Assistant before #${prev.turnNumber}: ${prev.priorAssistant}`] : []),
        `  User #${prev.turnNumber}: ${prev.userPrompt.slice(0, 500)}`,
      );
    }

    lines.push("[PRIMARY FOCUS TURNS — evaluate candidate preferences here, but verify against LATER RESOLUTION below]");
    for (let i = win.startIdx; i < win.endIdx; i++) {
      const ex = exchanges[i]!;
      if (ex.priorAssistant) {
        lines.push(`  [Assistant before #${ex.turnNumber}]: ${ex.priorAssistant}`);
      }
      const roleTag = ex.turnNumber === 1 && !ex.priorAssistant ? "[OPENING PROMPT]" : "[USER TURN / REACTION]";
      lines.push(`  ${roleTag} #${ex.turnNumber}: ${ex.userPrompt}`);
    }

    if (win.endIdx < exchanges.length) {
      const immediateFollowUps = exchanges.slice(win.endIdx, win.endIdx + 3);
      const tailStart = Math.max(win.endIdx + 3, exchanges.length - 2);
      const finalSettled = tailStart < exchanges.length ? exchanges.slice(tailStart) : [];
      lines.push(
        "[LATER USER TURNS & FINAL RESOLUTION IN THIS CHAT — if any turn below clarifies, revises, or reverses an unclear prompt above, extract ONLY the clarified final conclusion, NEVER the superseded mid-chat attempt]",
      );
      for (const next of immediateFollowUps) {
        lines.push(`  -> Later User #${next.turnNumber}: ${next.userPrompt.slice(0, 550)}`);
      }
      if (finalSettled.length > 0) {
        lines.push("  -> Final settled turns of this chat:");
        for (const fin of finalSettled) {
          lines.push(`     Final User #${fin.turnNumber}: ${fin.userPrompt.slice(0, 550)}`);
        }
      }
    } else {
      lines.push("[END OF SESSION — the last user turn above reflects where this conversation settled]");
    }

    return {
      harness,
      sessionId,
      segmentIndex: segmentIdx + 1,
      segmentTotal: windows.length,
      text: lines.join("\n"),
    };
  });
}

type TaggedEpisodeSegment = EpisodeSegment & { filePath: string };

type PackedEpisodeChunk = {
  harnesses: Agent[];
  filePaths: string[];
  text: string;
};

function packEpisodeSegments(
  segments: readonly TaggedEpisodeSegment[],
): { chunks: PackedEpisodeChunk[]; droppedFilePaths: Set<string> } {
  const chunks: { harnesses: Set<Agent>; filePaths: Set<string>; parts: string[]; len: number }[] = [];
  const droppedFilePaths = new Set<string>();
  for (const seg of segments) {
    if (!seg.text.trim()) continue;
    const current = chunks.at(-1);
    if (current && current.len + seg.text.length <= CHUNK_PACK_TARGET_CHARS) {
      current.harnesses.add(seg.harness);
      current.filePaths.add(seg.filePath);
      current.parts.push(seg.text);
      current.len += seg.text.length;
    } else if (chunks.length < MAX_CHUNKS_PER_SCAN) {
      chunks.push({
        harnesses: new Set([seg.harness]),
        filePaths: new Set([seg.filePath]),
        parts: [seg.text],
        len: seg.text.length,
      });
    } else {
      droppedFilePaths.add(seg.filePath);
    }
  }
  return {
    chunks: chunks.map(chunk => ({
      harnesses: [...chunk.harnesses],
      filePaths: [...chunk.filePaths],
      text: chunk.parts.join("\n\n---\n\n"),
    })),
    droppedFilePaths,
  };
}
export type RunHarnessScanOptions = {
  harnesses?: readonly Agent[];
  mode: HarnessScanMode;
  reviewMode: MemoryReviewMode;
  parallel: number;
  backend: ModelBackend;
  model?: string;
  thinking: Thinking;
  timeoutMs: number;
  repoDir: string;
  env?: NodeJS.ProcessEnv;
  onProgress?: (progress: HarnessScanProgress) => void;
};

export async function runHarnessMemoryScan(options: RunHarnessScanOptions): Promise<HarnessScanProgress> {
  const env = options.env ?? process.env;
  const home = homedir();
  const chosenHarnesses: Agent[] = options.harnesses?.length ? [...options.harnesses] : [...AGENTS];
  const scanId = `scan-${Date.now().toString(36)}`;
  const startedAt = new Date().toISOString();

  const progress: HarnessScanProgress = {
    scanId,
    phase: "discovering",
    mode: options.mode,
    harnesses: chosenHarnesses,
    filesScanned: 0,
    chunksDone: 0,
    chunksTotal: 0,
    candidatesFound: 0,
    chunks: [],
    startedAt,
  };
  const emit = () => options.onProgress?.(structuredClone(progress));
  emit();

  try {
    const watermarks = await loadWatermarks(env);
    const discovered: DiscoveredFile[] = [];

    for (const harness of chosenHarnesses) {
      const files: { path: string; size: number; mtimeMs: number }[] = [];
      for (const root of harnessRoots(harness, home, env)) {
        await walkSessionFiles(root, harness, 0, files);
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const file of files.slice(0, MAX_FILES_PER_HARNESS)) {
        const prev = watermarks[file.path];
        if (options.mode === "new" && prev && file.size <= prev.size && Math.floor(file.mtimeMs) <= Math.floor(prev.mtimeMs)) {
          continue;
        }
        const isJson = extname(file.path).toLowerCase() === ".json";
        const startOffset = !isJson && options.mode === "new" && prev && file.size > prev.size ? prev.size : 0;
        discovered.push({
          harness,
          path: file.path,
          size: file.size,
          mtimeMs: file.mtimeMs,
          startOffset,
        });
      }
    }

    discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selectedFiles = discovered.slice(0, 60);
    const allSegments: TaggedEpisodeSegment[] = [];
    for (const [fileIdx, file] of selectedFiles.entries()) {
      const slice = await readSliceUtf8(file.path, file.startOffset, file.size).catch(() => "");
      if (!slice.trim()) continue;
      const segs = buildEpisodeSegmentsFromTranscript(file.harness, `S${fileIdx + 1}`, file.path, slice);
      for (const seg of segs) {
        allSegments.push({ ...seg, filePath: file.path });
      }
    }

    progress.filesScanned = selectedFiles.length;
    const { chunks: packed, droppedFilePaths } = packEpisodeSegments(allSegments);
    if (!packed.length) {
      const nowScan = new Date().toISOString();
      for (const file of selectedFiles) {
        watermarks[file.path] = { size: file.size, mtimeMs: file.mtimeMs, scannedAt: nowScan };
      }
      if (selectedFiles.length) await saveWatermarks(watermarks, env);
      progress.phase = "done";
      progress.summary = options.mode === "new"
        ? "No new unread prompts or follow-up corrections found since the last harness scan."
        : "No readable user prompts found across the selected harnesses.";
      progress.finishedAt = new Date().toISOString();
      emit();
      return progress;
    }

    progress.phase = "scanning";
    progress.chunksTotal = packed.length;
    progress.chunks = packed.map((chunk, index) => ({
      id: `memory-scan-${String(index + 1).padStart(2, "0")}`,
      index: index + 1,
      harnesses: chunk.harnesses,
      charCount: chunk.text.length,
      status: "queued",
    }));
    emit();

    const concurrency = Math.max(1, Math.min(options.parallel, packed.length));
    const allCandidates: CandidateLesson[] = [];
    let nextIdx = 0;
    let firstChunkError: string | undefined;

    const worker = async (): Promise<void> => {
      while (true) {
        const i = nextIdx++;
        if (i >= packed.length) return;
        const chunk = packed[i]!;
        const slot = progress.chunks[i]!;
        slot.status = "running";
        emit();
        try {
          const prompt = buildPrompt({
            kind: "memory-scan",
            transcriptChunk: chunk.text,
            harnesses: chunk.harnesses,
          });
          const out = await options.backend.callModel({
            id: slot.id,
            kind: "memory-scan",
            attempt: 1,
            ...(options.model ? { model: options.model } : {}),
            system: SYSTEM_PROMPT,
            prompt,
            tools: "none",
            thinking: options.thinking,
            timeoutMs: options.timeoutMs,
          });
          if (out.timedOut || out.exitCode !== 0) {
            slot.status = "failed";
            if (!firstChunkError) {
              firstChunkError = out.timedOut
                ? "Model call timed out."
                : out.stderr.trim() || `Model call exited with code ${out.exitCode}.`;
            }
          } else {
            const parsed = parseResponse("memory-scan", out.text);
            slot.status = "done";
            slot.candidatesFound = parsed.candidates.length;
            allCandidates.push(...parsed.candidates);
            progress.candidatesFound = allCandidates.length;
          }
        } catch (err) {
          slot.status = "failed";
          if (!firstChunkError) {
            firstChunkError = err instanceof Error ? err.message : String(err);
          }
        } finally {
          progress.chunksDone++;
          emit();
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const succeededChunks = progress.chunks.filter(chunk => chunk.status === "done").length;
    if (succeededChunks === 0) {
      throw new Error(
        `All ${packed.length} harness scan ${packed.length === 1 ? "chunk" : "chunks"} failed${firstChunkError ? `: ${firstChunkError}` : "."}`,
      );
    }

    const commitWatermarks = async (): Promise<void> => {
      const packedFilePaths = new Set<string>();
      const blockedFilePaths = new Set<string>(droppedFilePaths);
      for (const [idx, chunk] of packed.entries()) {
        const status = progress.chunks[idx]?.status;
        for (const filePath of chunk.filePaths) {
          packedFilePaths.add(filePath);
          if (status !== "done") {
            blockedFilePaths.add(filePath);
          }
        }
      }
      const nowScan = new Date().toISOString();
      let updated = false;
      for (const file of selectedFiles) {
        if (packedFilePaths.has(file.path) && !blockedFilePaths.has(file.path)) {
          watermarks[file.path] = { size: file.size, mtimeMs: file.mtimeMs, scannedAt: nowScan };
          updated = true;
        }
      }
      if (updated) {
        await saveWatermarks(watermarks, env);
      }
    };

    if (!allCandidates.length) {
      await commitWatermarks();
      progress.phase = "done";
      progress.summary = `Scanned ${selectedFiles.length} session ${selectedFiles.length === 1 ? "file" : "files"} across ${packed.length} ${packed.length === 1 ? "chunk" : "chunks"}; no durable new preferences needed to be added.`;
      progress.finishedAt = new Date().toISOString();
      emit();
      return progress;
    }
    progress.phase = "merging";
    emit();

    const store = await loadMemoryStore(options.repoDir, env);
    const projCat = projectCategoryForRepo(options.repoDir);
    const curatePrompt = buildPrompt({
      kind: "memory-curate",
      curateSource: "harness-scan",
      memoryCatalog: formatMemoriesForCatalog(store),
      projectCategoryId: projCat.id,
      scanCandidates: allCandidates,
    });
    const curateOut = await options.backend.callModel({
      id: "memory-curate-scan",
      kind: "memory-curate",
      attempt: 1,
      ...(options.model ? { model: options.model } : {}),
      system: SYSTEM_PROMPT,
      prompt: curatePrompt,
      tools: "none",
      thinking: options.thinking,
      timeoutMs: options.timeoutMs,
    });
    if (curateOut.timedOut || curateOut.exitCode !== 0) {
      throw new Error(curateOut.stderr.trim() || "Curating scanned harness preferences failed.");
    }
    const curated = parseResponse("memory-curate", curateOut.text);
    const validOps = normalizeCuratedOps(curated.operations, store.entries, projCat.id);

    if (!validOps.length) {
      await commitWatermarks();
      progress.phase = "done";
      progress.summary = curated.summary || `Reviewed ${allCandidates.length} candidate notes; existing memory already covers them.`;
      progress.finishedAt = new Date().toISOString();
      emit();
      return progress;
    }

    if (options.reviewMode === "auto") {
      const applied = applyMemoryDiffOps(store, validOps, "harness-scan", options.repoDir);
      if (applied.appliedCount > 0) {
        await saveMemoryStore(applied.store, "harness-scan-auto", env);
      }
      progress.appliedCount = applied.appliedCount;
      progress.summary = `Auto-applied ${applied.appliedCount} memory ${applied.appliedCount === 1 ? "change" : "changes"} from ${selectedFiles.length} harness sessions. ${curated.summary}`;
    } else {
      const proposal = await stagePendingMemoryProposal({
        source: "harness-scan",
        summary: curated.summary,
        operations: validOps,
      }, env);
      progress.proposal = proposal;
      progress.summary = `Prepared ${validOps.length} memory diff ${validOps.length === 1 ? "change" : "changes"} from ${selectedFiles.length} harness sessions — review and approve below.`;
    }

    await commitWatermarks();
    progress.phase = "done";
    progress.finishedAt = new Date().toISOString();
    emit();
    return progress;
  } catch (error) {
    progress.phase = "failed";
    progress.error = error instanceof Error ? error.message : String(error);
    progress.finishedAt = new Date().toISOString();
    emit();
    return progress;
  }
}

export function normalizeCuratedOps(
  rawOps: readonly MemoryDiffOp[],
  existingEntries: readonly { id: string; category: string; text: string }[],
  projectCategoryId: string,
): MemoryDiffOp[] {
  const byId = new Map(existingEntries.map(entry => [entry.id, entry]));
  const result: MemoryDiffOp[] = [];

  for (const op of rawOps) {
    const resolvedCat = op.category === "project" ? projectCategoryId : op.category;
    if (op.op === "add") {
      if (!op.afterText.trim()) continue;
      result.push({
        op: "add",
        category: resolvedCat || "general",
        ...(op.categoryLabel ? { categoryLabel: op.categoryLabel } : {}),
        afterText: op.afterText.trim(),
        reason: op.reason.trim() || "Extracted durable preference.",
      });
    } else if (op.op === "update") {
      const existing = byId.get(op.entryId);
      if (!existing || !op.afterText.trim() || existing.text.trim() === op.afterText.trim()) continue;
      result.push({
        op: "update",
        entryId: existing.id,
        category: resolvedCat || existing.category,
        beforeText: existing.text,
        afterText: op.afterText.trim(),
        reason: op.reason.trim() || "Refined existing preference.",
      });
    } else if (op.op === "remove") {
      const existing = byId.get(op.entryId);
      if (!existing) continue;
      result.push({
        op: "remove",
        entryId: existing.id,
        category: existing.category,
        beforeText: existing.text,
        reason: op.reason.trim() || "Superseded preference.",
      });
    }
  }
  return result;
}
