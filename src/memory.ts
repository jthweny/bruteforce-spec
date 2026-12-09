import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type MemoryReviewMode = "manual" | "auto";
export type MemorySelectionMode = "categories" | "search" | "all";
export type MemoryCheckMode = "confirm" | "confirm-always" | "auto" | "off";
export type ContradictPausePref = "only-on-conflict" | "always";

export type MemoryEntrySource =
  | "seed"
  | "prompt-morph"
  | "never-again"
  | "harness-scan"
  | "proposal-feedback"
  | "manual";

export type MemoryEntry = {
  id: string;
  category: string;
  text: string;
  source: MemoryEntrySource;
  createdAt: string;
  updatedAt: string;
};

export type MemoryCategory = {
  id: string;
  label: string;
  description: string;
  kind: "global" | "project";
  projectPath?: string;
};

export type MemoryStoreData = {
  version: 1;
  nextId: number;
  categories: MemoryCategory[];
  entries: MemoryEntry[];
  updatedAt: string;
};

export type MemoryPrefs = {
  /**
   * Starts as "manual" by default. Whenever the user ticks "auto" (or switches back to "manual")
   * during setup, that choice persists here as their sticky default for future setups.
   */
  reviewMode: MemoryReviewMode;
  contradictPause: ContradictPausePref;
  askNeverAgain: boolean;
  learnFromProposals: boolean;
};

export type MemoryDiffOp =
  | {
      op: "add";
      category: string;
      categoryLabel?: string;
      afterText: string;
      reason: string;
    }
  | {
      op: "update";
      entryId: string;
      category: string;
      beforeText: string;
      afterText: string;
      reason: string;
    }
  | {
      op: "remove";
      entryId: string;
      category: string;
      beforeText: string;
      reason: string;
    };

export type PendingMemorySource = "prompt-morph" | "never-again" | "harness-scan" | "proposal-feedback";

export type PendingMemoryProposal = {
  id: string;
  source: PendingMemorySource;
  runId?: string;
  runName?: string;
  createdAt: string;
  summary: string;
  userFeedback?: string;
  operations: MemoryDiffOp[];
  status: "pending" | "approved" | "dismissed";
  resolvedAt?: string;
};

export type MemoryContradictionItem = {
  entryId: string;
  category: string;
  memoryText: string;
  promptConflict: string;
  reason: string;
};

export type MemoryCheckArtifact = {
  mode: MemoryCheckMode;
  selectionMode: MemorySelectionMode;
  selectedEntryIds: string[];
  summary: string;
  contradictions: MemoryContradictionItem[];
  suppressedEntryIds?: string[];
  confirmedBy?: "user" | "auto" | "none";
};

/** Formats a paused memory-check artifact for CLI, wizard, and extension prompts. */
export function formatMemoryCheck(artifact: MemoryCheckArtifact): string {
  const lines: string[] = [artifact.summary];
  if (artifact.contradictions.length === 0) {
    lines.push("", "No contradictions were detected; confirm to continue with all selected memories.");
    return lines.join("\n");
  }
  lines.push("", "Contradicting preference memories:");
  for (const item of artifact.contradictions) {
    lines.push(`- ${item.entryId} [${item.category}]: ${item.memoryText}`);
    lines.push(`  Prompt conflict: ${item.promptConflict}`);
    lines.push(`  Reason: ${item.reason}`);
  }
  return lines.join("\n");
}

export const DEFAULT_MEMORY_PREFS: MemoryPrefs = {
  reviewMode: "manual",
  contradictPause: "only-on-conflict",
  askNeverAgain: true,
  learnFromProposals: true,
};

const SEED_CATEGORIES: readonly MemoryCategory[] = [
  {
    id: "general",
    label: "General principles",
    description: "Cross-project engineering and product habits that apply to almost every task.",
    kind: "global",
  },
  {
    id: "ui",
    label: "UI & smart compression",
    description: "Layout compression, visible state, inline explanations, theme contrast, and purposeful motion.",
    kind: "global",
  },
  {
    id: "architecture",
    label: "Architecture & clean code",
    description: "Data-driven extensibility, clean cutovers without shims, strict types, and offline tests.",
    kind: "global",
  },
  {
    id: "red-teaming",
    label: "Security & red-teaming",
    description: "Evidence-backed boundary checks, origin/path isolation, and adversarial verification.",
    kind: "global",
  },
];

const SEED_RULES: readonly { category: string; text: string }[] = [
  {
    category: "general",
    text: "Explain what every stage, toggle, and file touches right on the screen so a first-time user or future self months later understands it without relying on memory.",
  },
  {
    category: "general",
    text: "When a new direction supersedes an earlier design, flag, or route, rewrite or delete the superseded parts cleanly instead of keeping duplicate buttons, dead routes, or compatibility shims.",
  },
  {
    category: "general",
    text: "Place upstream choices that shape downstream options first in the workflow.",
  },
  {
    category: "ui",
    text: "Use smart compression rather than feature removal: collate one workflow onto a single scannable view where unified controls carry rich meaning instead of splitting into duplicate pages or hiding settings.",
  },
  {
    category: "ui",
    text: "Keep temporarily incompatible controls visible in a dimmed state, state plainly why they are off, and offer one-click conflict resolution (or a single non-overlapping yellow expanding bar when locked by an active template).",
  },
  {
    category: "ui",
    text: "Animate only GPU-composited transform and opacity, respect prefers-reduced-motion, keep keyboard navigation instant, and preserve contrast across light and dark themes.",
  },
  {
    category: "architecture",
    text: "Express workflow presets and extensible variants as data-driven tables rather than hardcoded branches.",
  },
  {
    category: "architecture",
    text: "Maintain strict TypeScript types with named concrete exports and deterministic offline tests using fake models.",
  },
  {
    category: "red-teaming",
    text: "Ground security findings in deterministic reproduction evidence and enforce strict localhost Host/Origin and path-traversal boundaries.",
  },
];

let writeSeq = 0;

export function resolveMemoryDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.BRUTEFORCE_SPEC_MEMORY_DIR?.trim();
  return custom ? resolve(custom) : join(homedir(), ".bruteforce-spec", "memory");
}

export function projectCategorySlug(repoDir: string): string {
  const clean = resolve(repoDir);
  const base = basename(clean).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    hash = Math.imul(hash ^ clean.charCodeAt(i), 16777619);
  }
  const suffix = ((hash >>> 0) % 0xffff).toString(16).padStart(4, "0");
  return `project:${base}-${suffix}`;
}

export function projectCategoryForRepo(repoDir: string): MemoryCategory {
  const clean = resolve(repoDir);
  const name = basename(clean) || "repository";
  return {
    id: projectCategorySlug(clean),
    label: `Project · ${name}`,
    description: `Preferences scoped specifically to ${clean} so they do not bleed into unrelated repositories.`,
    kind: "project",
    projectPath: clean,
  };
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${++writeSeq}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
}

async function readJsonOptional<T>(filePath: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    if (error instanceof SyntaxError) {
      const snapshotsDir = join(dirname(filePath), "snapshots");
      await mkdir(snapshotsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = join(snapshotsDir, `corrupt-${stamp}-${basename(filePath)}`);
      await writeFile(backupPath, raw, "utf8");
      return undefined;
    }
    throw error;
  }
}

export function createInitialMemoryStore(nowIso = new Date().toISOString()): MemoryStoreData {
  const entries: MemoryEntry[] = SEED_RULES.map((rule, index) => ({
    id: `M-${String(index + 1).padStart(3, "0")}`,
    category: rule.category,
    text: rule.text,
    source: "seed",
    createdAt: nowIso,
    updatedAt: nowIso,
  }));
  return {
    version: 1,
    nextId: entries.length + 1,
    categories: SEED_CATEGORIES.map(cat => ({ ...cat })),
    entries,
    updatedAt: nowIso,
  };
}

export async function loadMemoryStore(
  repoDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryStoreData> {
  const dir = resolveMemoryDir(env);
  const storePath = join(dir, "store.json");
  let store = await readJsonOptional<MemoryStoreData>(storePath);
  if (!store || store.version !== 1 || !Array.isArray(store.categories) || !Array.isArray(store.entries)) {
    store = createInitialMemoryStore();
    await atomicWriteJson(storePath, store);
  }
  if (repoDir) {
    const proj = projectCategoryForRepo(repoDir);
    if (!store.categories.some(cat => cat.id === proj.id)) {
      store = {
        ...store,
        categories: [...store.categories, proj],
      };
      await atomicWriteJson(storePath, store);
    }
  }
  return store;
}

export async function saveMemorySnapshot(
  store: MemoryStoreData,
  reason: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const dir = join(resolveMemoryDir(env), "snapshots");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `${stamp}-${reason.replace(/[^a-z0-9-]+/gi, "-").slice(0, 32)}.json`);
  await atomicWriteJson(file, store);
  // Keep latest 25 snapshots so the folder stays bounded.
  const all = (await readdir(dir).catch(() => [])).filter(name => name.endsWith(".json")).sort();
  if (all.length > 25) {
    const { rm } = await import("node:fs/promises");
    for (const stale of all.slice(0, all.length - 25)) {
      await rm(join(dir, stale), { force: true }).catch(() => {});
    }
  }
}

export async function saveMemoryStore(
  store: MemoryStoreData,
  snapshotReason?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryStoreData> {
  const dir = resolveMemoryDir(env);
  const storePath = join(dir, "store.json");
  if (snapshotReason) {
    const previous = await readJsonOptional<MemoryStoreData>(storePath);
    if (previous) {
      await saveMemorySnapshot(previous, snapshotReason, env);
    }
  }
  const updated: MemoryStoreData = { ...store, updatedAt: new Date().toISOString() };
  await atomicWriteJson(storePath, updated);
  return updated;
}

export function applyMemoryDiffOps(
  store: MemoryStoreData,
  operations: readonly MemoryDiffOp[],
  source: MemoryEntrySource,
  repoDir?: string,
  nowIso = new Date().toISOString(),
): { store: MemoryStoreData; appliedCount: number } {
  const categories = [...store.categories];
  const entries = store.entries.map(entry => ({ ...entry }));
  let nextId = store.nextId;
  let appliedCount = 0;

  const ensureCategory = (categoryId: string, labelHint?: string): string => {
    const cleanId = categoryId.trim() || "general";
    if (categories.some(cat => cat.id === cleanId)) return cleanId;
    if (cleanId.startsWith("project:") && repoDir) {
      const proj = projectCategoryForRepo(repoDir);
      if (!categories.some(cat => cat.id === proj.id)) categories.push(proj);
      return proj.id;
    }
    const label = labelHint?.trim()
      || cleanId.replace(/^project:/, "Project · ").replace(/[-_]+/g, " ").replace(/^\w/, ch => ch.toUpperCase());
    categories.push({
      id: cleanId,
      label,
      description: `Custom memory category (${label}).`,
      kind: cleanId.startsWith("project:") ? "project" : "global",
    });
    return cleanId;
  };

  for (const op of operations) {
    if (op.op === "add") {
      const text = op.afterText.trim();
      if (!text) continue;
      const catId = ensureCategory(op.category, op.categoryLabel);
      const duplicate = entries.some(
        item => item.category === catId && item.text.toLowerCase() === text.toLowerCase(),
      );
      if (duplicate) continue;
      entries.push({
        id: `M-${String(nextId++).padStart(3, "0")}`,
        category: catId,
        text,
        source,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      appliedCount++;
    } else if (op.op === "update") {
      const idx = entries.findIndex(item => item.id === op.entryId);
      const text = op.afterText.trim();
      if (idx < 0 || !text) continue;
      const catId = ensureCategory(op.category || entries[idx]!.category);
      entries[idx] = {
        ...entries[idx]!,
        category: catId,
        text,
        source,
        updatedAt: nowIso,
      };
      appliedCount++;
    } else if (op.op === "remove") {
      const idx = entries.findIndex(item => item.id === op.entryId);
      if (idx < 0) continue;
      entries.splice(idx, 1);
      appliedCount++;
    }
  }

  return {
    store: {
      ...store,
      nextId,
      categories,
      entries,
      updatedAt: nowIso,
    },
    appliedCount,
  };
}

export async function loadMemoryPrefs(env: NodeJS.ProcessEnv = process.env): Promise<MemoryPrefs> {
  const filePath = join(resolveMemoryDir(env), "prefs.json");
  const raw = await readJsonOptional<Partial<MemoryPrefs>>(filePath);
  return {
    reviewMode: raw?.reviewMode === "auto" ? "auto" : "manual",
    contradictPause: raw?.contradictPause === "always" ? "always" : "only-on-conflict",
    askNeverAgain: typeof raw?.askNeverAgain === "boolean" ? raw.askNeverAgain : true,
    learnFromProposals: typeof raw?.learnFromProposals === "boolean" ? raw.learnFromProposals : true,
  };
}

export async function saveMemoryPrefs(
  patch: Partial<MemoryPrefs>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MemoryPrefs> {
  const current = await loadMemoryPrefs(env);
  const next: MemoryPrefs = {
    reviewMode: patch.reviewMode === "auto" || patch.reviewMode === "manual" ? patch.reviewMode : current.reviewMode,
    contradictPause: patch.contradictPause === "always" || patch.contradictPause === "only-on-conflict"
      ? patch.contradictPause
      : current.contradictPause,
    askNeverAgain: typeof patch.askNeverAgain === "boolean" ? patch.askNeverAgain : current.askNeverAgain,
    learnFromProposals: typeof patch.learnFromProposals === "boolean" ? patch.learnFromProposals : current.learnFromProposals,
  };
  await atomicWriteJson(join(resolveMemoryDir(env), "prefs.json"), next);
  return next;
}

export async function loadPendingMemoryProposals(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PendingMemoryProposal[]> {
  const filePath = join(resolveMemoryDir(env), "pending.json");
  const list = await readJsonOptional<PendingMemoryProposal[]>(filePath);
  return Array.isArray(list) ? list : [];
}

export async function stagePendingMemoryProposal(
  proposal: Omit<PendingMemoryProposal, "id" | "createdAt" | "status">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PendingMemoryProposal> {
  const existing = await loadPendingMemoryProposals(env);
  const nowIso = new Date().toISOString();
  const id = `MP-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const created: PendingMemoryProposal = {
    ...proposal,
    id,
    createdAt: nowIso,
    status: "pending",
  };
  const kept = existing.filter(item => !(proposal.runId && item.runId === proposal.runId && item.source === proposal.source && item.status === "pending"));
  await atomicWriteJson(join(resolveMemoryDir(env), "pending.json"), [created, ...kept].slice(0, 100));
  return created;
}

export async function resolvePendingMemoryProposal(
  proposalId: string,
  action: "approve" | "dismiss",
  selectedOpIndices?: readonly number[],
  repoDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ proposal: PendingMemoryProposal; store: MemoryStoreData; appliedCount: number }> {
  const list = await loadPendingMemoryProposals(env);
  const index = list.findIndex(item => item.id === proposalId);
  if (index < 0) {
    throw new Error(`No pending memory proposal with id ${proposalId}.`);
  }
  const target = list[index]!;
  let store = await loadMemoryStore(repoDir, env);
  let appliedCount = 0;

  if (action === "approve" && target.status === "pending") {
    const chosenOps = selectedOpIndices
      ? target.operations.filter((_, idx) => selectedOpIndices.includes(idx))
      : target.operations;
    const outcome = applyMemoryDiffOps(store, chosenOps, target.source, repoDir);
    appliedCount = outcome.appliedCount;
    if (appliedCount > 0) {
      store = await saveMemoryStore(outcome.store, `approve-${target.source}`, env);
    }
  }

  const updatedProposal: PendingMemoryProposal = {
    ...target,
    status: action === "approve" ? "approved" : "dismissed",
    resolvedAt: new Date().toISOString(),
  };
  const nextList = [...list];
  nextList[index] = updatedProposal;
  await atomicWriteJson(join(resolveMemoryDir(env), "pending.json"), nextList);
  return { proposal: updatedProposal, store, appliedCount };
}

export function selectEntriesByCategories(
  store: MemoryStoreData,
  categoryIds: readonly string[],
  repoDir?: string,
): MemoryEntry[] {
  const wanted: Record<string, true> = {};
  for (const raw of categoryIds) {
    const clean = raw.trim();
    if (!clean) continue;
    if (clean === "project" && repoDir) {
      wanted[projectCategorySlug(repoDir)] = true;
    } else {
      wanted[clean] = true;
    }
  }
  return store.entries.filter(entry => wanted[entry.category] === true);
}

export function formatMemoriesForCatalog(store: MemoryStoreData): string {
  const byCat = new Map<string, MemoryEntry[]>();
  for (const entry of store.entries) {
    const list = byCat.get(entry.category) ?? [];
    list.push(entry);
    byCat.set(entry.category, list);
  }
  const sections: string[] = [];
  for (const cat of store.categories) {
    const items = byCat.get(cat.id);
    if (!items?.length) continue;
    sections.push(
      `### ${cat.label} (${cat.id})\n${items.map(item => `- [${item.id}] ${item.text}`).join("\n")}`,
    );
  }
  return sections.join("\n\n") || "None";
}

export function formatInjectedMemoryContext(
  store: MemoryStoreData,
  entries: readonly MemoryEntry[],
  mode: MemorySelectionMode,
): string {
  if (!entries.length) return "";
  const catLabels = new Map(store.categories.map(cat => [cat.id, cat.label]));
  const header = mode === "all"
    ? [
        "# Owner Preferences & Memory (Strict Critical Filter)",
        "",
        "IMPORTANT PRECEDENCE & CRITICAL FILTERING:",
        "1. The user's explicit prompt, intent answers, and follow-ups ALWAYS supersede every preference below.",
        "2. All memory categories are included below. Be strictly critical as the spec evolves from idea to finish: apply ONLY preferences that genuinely fit this specific domain and task, and ignore rules from unrelated domains (for example, ignore UI rules on a pure CLI/backend task, or ignore red-team rules on standard feature work).",
      ].join("\n")
    : [
        "# Owner Preferences & Memory",
        "",
        "PRECEDENCE RULE: The user's explicit prompt, intent answers, and follow-ups ALWAYS supersede any preference below whenever they differ.",
      ].join("\n");

  const grouped = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.category) ?? [];
    list.push(entry);
    grouped.set(entry.category, list);
  }

  const blocks: string[] = [header];
  for (const [catId, list] of grouped) {
    const label = catLabels.get(catId) ?? catId;
    blocks.push(`## ${label}\n\n${list.map(item => `- [${item.id}] ${item.text}`).join("\n")}`);
  }
  return `${blocks.join("\n\n")}\n`;
}
