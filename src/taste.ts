import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

export const PROPOSAL_SIZES = ["small", "medium", "large"] as const;
export type ProposalSize = (typeof PROPOSAL_SIZES)[number];

export const PROPOSAL_KINDS = ["addition", "simplification"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_VERDICTS = ["approve", "reject", "defer"] as const;
export type ProposalVerdict = (typeof PROPOSAL_VERDICTS)[number];

export type ProposalItem = {
  id: string;
  size: ProposalSize;
  kind: ProposalKind;
  title: string;
  summary: string;
  specExcerpt: string;
  files: string[];
  impact: string;
  effort: string;
  risk: string;
};

export const tasteDecisionSchema = z.object({
  runId: z.string(),
  at: z.string(),
  proposalId: z.string(),
  title: z.string(),
  summary: z.string(),
  size: z.enum(PROPOSAL_SIZES),
  kind: z.enum(PROPOSAL_KINDS),
  verdict: z.enum(PROPOSAL_VERDICTS),
  reason: z.string(),
  source: z.enum(["user", "auto-judge"]),
});

export type TasteDecision = z.infer<typeof tasteDecisionSchema>;

export type ShadowPrediction = {
  id: string;
  verdict: ProposalVerdict;
  reason: string;
};

export type ProposalDecisionItem = {
  id: string;
  verdict: ProposalVerdict;
  reason: string;
  source: "user" | "auto-judge";
};

export type CalibrationMatch = {
  matched: number;
  total: number;
  /** Agreement fraction in 0..1. */
  rate: number;
};

export type ProposalsArtifact = {
  proposals: ProposalItem[];
  tasteHistoryCount: number;
  shadowPredictions?: ShadowPrediction[];
  calibrationMatch?: CalibrationMatch;
  decisions?: ProposalDecisionItem[];
  extraNotes?: string;
};

export const TASTE_LEDGER_REL_PATH = ".bruteforce-spec/taste.jsonl";
export const MIN_SHADOW_CALIBRATION_ENTRIES = 5;

export const DEFAULT_PROPOSE_IDEA = `Write a spec plan for 15 independent improvements to this repository: five small, five medium and five large. Include cleanup and simplification alongside new capabilities.
Use the repository context and past decisions. For each item, name the problem, affected files, implementation approach, risk and a check that proves it works. Give each item its own self-contained passage so it can be reviewed and implemented independently.`;

export const isProposalSize = (value: unknown): value is ProposalSize =>
  typeof value === "string" && (PROPOSAL_SIZES as readonly string[]).includes(value);

export const isProposalKind = (value: unknown): value is ProposalKind =>
  typeof value === "string" && (PROPOSAL_KINDS as readonly string[]).includes(value);

export const isProposalVerdict = (value: unknown): value is ProposalVerdict =>
  typeof value === "string" && (PROPOSAL_VERDICTS as readonly string[]).includes(value);

export const loadTasteLedger = async (repoDir: string): Promise<TasteDecision[]> => {
  try {
    const raw = await readFile(join(repoDir, TASTE_LEDGER_REL_PATH), "utf8");
    const entries: TasteDecision[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = tasteDecisionSchema.safeParse(JSON.parse(line));
        if (parsed.success) entries.push(parsed.data);
      } catch {
        // Ignore malformed ledger line rather than failing the run.
      }
    }
    return entries;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
};

export const appendTasteDecisions = async (repoDir: string, entries: readonly TasteDecision[]): Promise<void> => {
  if (!entries.length) return;
  const target = join(repoDir, TASTE_LEDGER_REL_PATH);
  await mkdir(dirname(target), { recursive: true });
  const payload = `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
  await appendFile(target, payload, "utf8");
};

/**
 * Formats the project's taste history for seeding and auto-judging prompts, keeping recent
 * human decisions first within `maxChars`.
 */
export const formatTasteForPrompt = (entries: readonly TasteDecision[], maxChars = 8_000): string => {
  if (!entries.length) return "None yet. This is the first recorded loop for this project.";
  const humanFirst = [...entries].reverse().sort((a, b) => Number(b.source === "user") - Number(a.source === "user"));
  const rejected: string[] = [];
  const approved: string[] = [];
  const deferred: string[] = [];

  for (const item of humanFirst) {
    const reason = item.reason.trim() ? ` — Reason: ${item.reason.trim()}` : "";
    const line = `- [${item.size}/${item.kind}] ${item.title}: ${item.summary}${reason}`;
    if (item.verdict === "reject") rejected.push(line);
    else if (item.verdict === "approve") approved.push(line);
    else deferred.push(line);
  }

  const sections: string[] = [];
  if (rejected.length) {
    sections.push(`### Rejected directions (do not suggest again)\n${rejected.join("\n")}`);
  }
  if (approved.length) {
    sections.push(`### Approved precedents (what the owner values)\n${approved.join("\n")}`);
  }
  if (deferred.length) {
    sections.push(`### Deferred earlier (not permanently banned, revisit only when timely)\n${deferred.slice(0, 15).join("\n")}`);
  }

  const combined = sections.join("\n\n");
  if (combined.length <= maxChars) return combined;
  const slice = combined.slice(0, maxChars);
  const cut = slice.lastIndexOf("\n");
  return `${(cut > maxChars * 0.6 ? slice.slice(0, cut) : slice).trimEnd()}\n`;
};

const SIZE_HEADERS: Record<ProposalSize, string> = {
  small: "Small proposals (focused, low-risk changes)",
  medium: "Medium proposals (meaningful module or workflow upgrades)",
  large: "Large proposals (architectural or cross-cutting capabilities)",
};

export const formatProposalsMarkdown = (
  proposals: readonly ProposalItem[],
  shadow?: readonly ShadowPrediction[],
): string => {
  const shadowById = new Map((shadow ?? []).map(item => [item.id, item]));
  const blocks: string[] = ["# Review the spec plan", "", "Source: [spec.md](spec.md). Only approved items may be implemented.", ""];

  for (const size of PROPOSAL_SIZES) {
    const group = proposals.filter(item => item.size === size);
    if (!group.length) continue;
    blocks.push(`## ${SIZE_HEADERS[size]}\n`);
    for (const item of group) {
      const pred = shadowById.get(item.id);
      const kindBadge = item.kind === "simplification" ? " · simplification" : "";
      const shadowHint = pred ? ` · shadow judge: ${pred.verdict}` : "";
      blocks.push(
        `### ${item.id} · ${item.title} (${item.size}${kindBadge}${shadowHint})`,
        `${item.summary}`,
        `\n${item.specExcerpt.split("\n").map(line => `> ${line}`).join("\n")}\n`,
        `- Impact: ${item.impact}`,
        `- Effort: ${item.effort}`,
        `- Risk: ${item.risk}`,
        `- Files: ${item.files.length ? item.files.join(", ") : "(repo-wide)"}`,
        "",
      );
    }
  }

  blocks.push(
    "## How to answer",
    "Mark each proposal `approve`, `reject` (never suggest again), or `defer` (not right now), with a one-line reason so future loops learn your taste:",
    "- `P-01: approve - fast cleanup that removes dead state`",
    "- `P-03: reject - out of scope for a local CLI tool`",
    "- `P-11: defer - revisit after worktree builder lands`",
    "",
  );
  return blocks.join("\n");
};

const structuredAnswerSchema = z.object({
  kind: z.literal("proposal-decisions"),
  decisions: z.array(z.object({
    id: z.string(),
    verdict: z.enum(PROPOSAL_VERDICTS),
    reason: z.string().optional(),
  })),
  extra: z.string().optional(),
});

export type StructuredProposalAnswerPayload = z.infer<typeof structuredAnswerSchema>;

export const serializeProposalAnswers = (
  decisions: readonly { id: string; verdict: ProposalVerdict; reason: string }[],
  extra = "",
): string => {
  const payload: StructuredProposalAnswerPayload = {
    kind: "proposal-decisions",
    decisions: decisions.map(item => ({ id: item.id, verdict: item.verdict, reason: item.reason.trim() })),
    ...(extra.trim() ? { extra: extra.trim() } : {}),
  };
  return JSON.stringify(payload);
};

export type ParsedProposalAnswers = {
  decisions: { id: string; verdict: ProposalVerdict; reason: string }[];
  missingReasons: string[];
  extraNotes: string;
};

/**
 * Parses either a structured JSON payload from the dashboard ProposalDeck or plain-text lines
 * from CLI `--answers` / MCP `spec_answer`.
 */
export const parseProposalAnswers = (
  raw: string,
  proposals: readonly ProposalItem[],
): ParsedProposalAnswers => {
  const validIds = new Set(proposals.map(item => item.id.toUpperCase()));
  const canonicalId = new Map(proposals.map(item => [item.id.toUpperCase(), item.id]));
  const trimmed = raw.trim();

  if (!trimmed) {
    return {
      decisions: proposals.map(item => ({ id: item.id, verdict: "defer", reason: "Skipped with empty answer" })),
      missingReasons: [],
      extraNotes: "",
    };
  }

  if (trimmed.startsWith("{")) {
    try {
      const checked = structuredAnswerSchema.safeParse(JSON.parse(trimmed));
      if (checked.success) {
        const byId = new Map<string, { verdict: ProposalVerdict; reason: string }>();
        for (const entry of checked.data.decisions) {
          const key = canonicalId.get(entry.id.trim().toUpperCase());
          if (!key) continue;
          byId.set(key, { verdict: entry.verdict, reason: (entry.reason ?? "").trim() });
        }
        const decisions = proposals.map(item => {
          const picked = byId.get(item.id);
          return picked
            ? { id: item.id, verdict: picked.verdict, reason: picked.reason }
            : { id: item.id, verdict: "defer" as const, reason: "Not selected in this batch" };
        });
        const missingReasons = decisions
          .filter(item => (item.verdict === "approve" || item.verdict === "reject") && !item.reason)
          .map(item => item.id);
        return {
          decisions,
          missingReasons,
          extraNotes: (checked.data.extra ?? "").trim(),
        };
      }
    } catch {
      // Fall through to line parser.
    }
  }

  const byId = new Map<string, { verdict: ProposalVerdict; reason: string }>();
  const extraLines: string[] = [];

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.replace(/^[-*+]\s+/, "").trim();
    if (!line) continue;

    // Form 1: "P-01: approve - reason" or "P-01, P-02: reject — reason"
    const idFirst = /^((?:P-\d+(?:\s*,\s*|\s+)*)+):?\s*(approve|approved|yes|keep|reject|rejected|no|drop|defer|deferred|later|hold)\b(?:\s*[-:—:]\s*(.*))?$/i.exec(line);
    if (idFirst) {
      const ids = [...(idFirst[1] ?? "").matchAll(/P-\d+/gi)]
        .map(match => canonicalId.get(match[0].toUpperCase()))
        .filter((id): id is string => Boolean(id));
      const verb = (idFirst[2] ?? "").toLowerCase();
      const verdict: ProposalVerdict = verb.startsWith("approv") || verb === "yes" || verb === "keep"
        ? "approve"
        : verb.startsWith("rej") || verb === "no" || verb === "drop"
          ? "reject"
          : "defer";
      const reason = (idFirst[3] ?? "").trim();
      for (const id of ids) byId.set(id, { verdict, reason });
      continue;
    }

    // Form 2: "approve P-01, P-04: reason"
    const verbFirst = /^(approve|approved|reject|rejected|defer|deferred|hold)\s+((?:P-\d+\s*(?:,\s*|\s+)*)+)(?:\s*[-:—:]\s*(.*))?$/i.exec(line);
    if (verbFirst) {
      const verb = (verbFirst[1] ?? "").toLowerCase();
      const verdict: ProposalVerdict = verb.startsWith("approv")
        ? "approve"
        : verb.startsWith("rej")
          ? "reject"
          : "defer";
      const ids = [...(verbFirst[2] ?? "").matchAll(/P-\d+/gi)]
        .map(match => canonicalId.get(match[0].toUpperCase()))
        .filter((id): id is string => Boolean(id));
      const reason = (verbFirst[3] ?? "").trim();
      for (const id of ids) byId.set(id, { verdict, reason });
      continue;
    }

    // Form 3: "approve all small: reason"
    const sizeBatch = /^(approve|approved|reject|rejected|defer|deferred)\s+all\s+(small|medium|large)(?:\s*[-:—:]\s*(.*))?$/i.exec(line);
    if (sizeBatch) {
      const verb = (sizeBatch[1] ?? "").toLowerCase();
      const verdict: ProposalVerdict = verb.startsWith("approv") ? "approve" : verb.startsWith("rej") ? "reject" : "defer";
      const rawSize = (sizeBatch[2] ?? "").toLowerCase();
      if (isProposalSize(rawSize)) {
        const reason = (sizeBatch[3] ?? "").trim();
        for (const item of proposals) {
          if (item.size === rawSize && validIds.has(item.id.toUpperCase())) {
            byId.set(item.id, { verdict, reason });
          }
        }
      }
      continue;
    }

    extraLines.push(rawLine);
  }

  const decisions = proposals.map(item => {
    const picked = byId.get(item.id);
    return picked
      ? { id: item.id, verdict: picked.verdict, reason: picked.reason }
      : { id: item.id, verdict: "defer" as const, reason: "Not selected in this batch" };
  });

  const missingReasons = decisions
    .filter(item => (item.verdict === "approve" || item.verdict === "reject") && !item.reason)
    .map(item => item.id);

  return {
    decisions,
    missingReasons,
    extraNotes: extraLines.join("\n").trim(),
  };
};

/**
 * Compares shadow-judge predictions against the human's actual decisions.
 */
export const scoreShadowCalibration = (
  predictions: readonly ShadowPrediction[],
  actual: readonly { id: string; verdict: ProposalVerdict }[],
): CalibrationMatch => {
  const actualById = new Map(actual.map(item => [item.id, item.verdict]));
  let matched = 0;
  let total = 0;
  for (const pred of predictions) {
    const userVerdict = actualById.get(pred.id);
    if (!userVerdict) continue;
    total++;
    const predApprove = pred.verdict === "approve";
    const userApprove = userVerdict === "approve";
    if (pred.verdict === userVerdict || (!predApprove && !userApprove && (pred.verdict === "defer" || userVerdict === "defer"))) {
      matched++;
    }
  }
  return { matched, total, rate: total > 0 ? matched / total : 0 };
};

export const buildApprovedScope = (approved: readonly ProposalItem[]): string => [
  "# Approved scope from spec.md",
  "Implement only the selected passages below. Leave the rest of the spec out of this build.",
  ...approved.map(item => `## ${item.id}: ${item.title}\n\n${item.specExcerpt}`),
].join("\n\n");
