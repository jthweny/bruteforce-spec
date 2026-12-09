import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { MIMIC_GUIDE_MAX_BYTES, mimicGuidePathProblem } from "./mimic-guide-input.ts";
import { resolveRepoPath } from "./scan-tools.ts";

const GUIDE_FILE_ERROR = "The signed-in walkthrough must be a readable .md or .txt file inside the project.";
const GUIDE_SIZE_ERROR = "The signed-in walkthrough must be 32 KiB or smaller.";
const GUIDE_TEXT_ERROR = "Use a UTF-8 text walkthrough, not a binary file or browser export.";
const CREDENTIAL_HEADER = /\b(?:authorization|proxy-authorization|set-cookie|cookie|x-api-key)["']?\s*[:=]\s*\S|\bbearer\s+[\w./+=-]{12,}/i;
const PEM_PRIVATE_KEY_BLOCK = /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/g;
const ISSUED_SECRET = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:sk[-_](?:live_|test_|proj-)?[\w-]{16,}|(?:gh[pousr]_|github_pat_)[\w]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]{5,})\b/;
const ISSUED_SECRET_GLOBAL = new RegExp(ISSUED_SECRET.source, "g");
const SENSITIVE_ASSIGNMENT = /\b(?:pass(?:word|wd|phrase)?|pwd|username|api[ _-]?key|(?:client|totp)[ _-]?secret|secret(?:[ _-]?key)?|access[ _-]?token|refresh[ _-]?token|id[ _-]?token|token|session(?:[ _-]?(?:id|token))?|x-amz-signature|x-goog-signature)["']?\s*[:=]\s*["']?([^\s"',;&}]+)/gi;
const BROWSER_EXPORT = /"(?:cookies|localStorage|sessionStorage)"\s*:\s*\[|"storageState"\s*:\s*(?:\{|\[)|"log"\s*:\s*\{[\s\S]*?"entries"\s*:\s*\[|^# Netscape HTTP Cookie File/m;
const SECRET_MATERIAL = [CREDENTIAL_HEADER, ISSUED_SECRET, BROWSER_EXPORT, /https?:\/\/[^\s/@]+:[^\s/@]+@/i];
const SAFE_FIELD_VALUE = /^(?:\[redacted\]|<(?:redacted|string)>|redacted|string|null|\*{3,})$/i;

function credentialOffset(text: string): number | undefined {
  for (const pattern of SECRET_MATERIAL) {
    const match = pattern.exec(text);
    if (match) return match.index;
  }
  for (const match of text.matchAll(SENSITIVE_ASSIGNMENT)) {
    if (!SAFE_FIELD_VALUE.test(match[1] ?? "")) return match.index;
  }
  return undefined;
}

/** True when captured third-party text carries a credential, so it stays out of saved evidence. */
export const hasCredentialMaterial = (text: string): boolean => credentialOffset(text) !== undefined;

/** Recovered source keeps its code but not tokens that were issued to someone. */
export const redactIssuedSecrets = (text: string): string =>
  text.replace(PEM_PRIVATE_KEY_BLOCK, "[REDACTED]").replace(ISSUED_SECRET_GLOBAL, "[REDACTED]");

function checkGuideText(text: string): void {
  if (!text.trim()) throw new Error("The signed-in walkthrough is empty. Describe a role, action and expected result.");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw new Error(GUIDE_TEXT_ERROR);
  const offset = credentialOffset(text);
  if (offset === undefined) return;
  const line = text.slice(0, offset).split("\n").length;
  throw new Error(`The signed-in walkthrough looks like it contains credentials or a browser traffic export at line ${line}. Remove headers and secret values. Use field names or [REDACTED] instead. No walkthrough was saved.`);
}

async function readBoundedGuide(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw new Error(GUIDE_FILE_ERROR); });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(GUIDE_FILE_ERROR);
    if (info.size > MIMIC_GUIDE_MAX_BYTES) throw new Error(GUIDE_SIZE_ERROR);
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== info.size) throw new Error("The signed-in walkthrough changed while being read. Start again with the reviewed file.");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)); }
    catch (cause) { throw new Error(GUIDE_TEXT_ERROR, { cause }); }
  } finally { await file.close(); }
}

/** The heading the walkthrough is saved under. A crawl carries everything from this heading on into its new reference. */
export const GUIDE_HEADING = "## Signed-in walkthrough (provided by the user)";

export async function readMimicGuide(projectDir: string, guide: string): Promise<string> {
  const problem = mimicGuidePathProblem(guide);
  if (problem) throw new Error(problem);
  const target = await resolveRepoPath(projectDir, guide.trim()).catch(() => { throw new Error(GUIDE_FILE_ERROR); });
  if (mimicGuidePathProblem(target.rel)) throw new Error(GUIDE_FILE_ERROR);
  const text = (await readBoundedGuide(target.abs)).replace(/\r\n?/g, "\n");
  checkGuideText(text);
  // Indented Markdown keeps submitted links and images inert in the run viewer.
  return `${GUIDE_HEADING}\n\n${text.trim().replace(/^(.+)$/gm, "    $1")}\n`;
}
