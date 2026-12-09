import { field } from "./backends/process.ts";
import { redactIssuedSecrets } from "./mimic-guide.ts";
import type { PublicDocument } from "./web-tools.ts";

export type RecoveredFile = { path: string; text: string };

export const MAX_SOURCE_MAP_BYTES = 24 * 1024 * 1024;
export const RECOVERED_SOURCE_DIR = "site-reference/source";
const MAX_FILES = 400;
const MAX_FILE_CHARS = 200_000;
const MAX_TOTAL_CHARS = 8_000_000;
const MAX_LISTED = 200;
const DIGEST_CHARS = 120_000;
const DIGEST_FILE_CHARS = 12_000;
const COMMENT = "//# sourceMappingURL=";
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|s[ac]ss|less|html?|json|graphql|gql|mdx?)$/i;

/** Where a script says its source map is: its last sourceMappingURL comment, else the SourceMap response header. */
export function sourceMapReference(script: PublicDocument): string | undefined {
  const at = script.text.lastIndexOf(COMMENT);
  const comment = at === -1 ? "" : script.text.slice(at + COMMENT.length).split(/\s/, 1)[0] ?? "";
  if (comment) return comment;
  const header = script.headers?.["sourcemap"] ?? script.headers?.["x-sourcemap"];
  return typeof header === "string" && header ? header : undefined;
}

/** The JSON of a source map embedded in the script as a data: URL. */
export function inlineSourceMap(reference: string): string | undefined {
  const encoded = /^data:application\/json(?:;charset=[\w-]+)?;base64,([A-Za-z0-9+/=]+)$/i.exec(reference)?.[1];
  return encoded ? Buffer.from(encoded, "base64").toString("utf8") : undefined;
}

/** A relative path safe to create inside a run folder, or nothing for dependencies, bundler runtime and non-code files. */
function sourcePath(raw: string): string | undefined {
  const parts = (raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").split(/[?#]/, 1)[0] ?? "").split(/[\\/]/)
    .filter(part => part && part !== "." && part !== "..").map(part => part.replace(/[^\w.@()+$[\] -]/g, "_").slice(0, 80));
  if (!parts.length || parts.includes("node_modules") || /^\(?webpack\)?$/.test(parts[0] ?? "")) return undefined;
  const path = parts.slice(-8).join("/");
  return CODE.test(path) ? path : undefined;
}

/**
 * The original files a version 3 source map carries in `sourcesContent`. This is the client code as its authors
 * wrote it: no server code is in a browser bundle, and a map without embedded contents yields nothing.
 */
export function recoverSources(mapText: string): RecoveredFile[] {
  let map: unknown;
  try { map = JSON.parse(mapText.replace(/^\)\]\}'[^\n]*\n/, "")); }
  catch { return []; }
  const sections = field(map, "sections");
  const files: RecoveredFile[] = [];
  for (const part of Array.isArray(sections) ? sections.map(section => field(section, "map")) : [map]) {
    const sources = field(part, "sources");
    const contents = field(part, "sourcesContent");
    if (!Array.isArray(sources) || !Array.isArray(contents)) continue;
    for (const [index, raw] of sources.entries()) {
      const text: unknown = contents[index];
      if (typeof raw !== "string" || typeof text !== "string" || !text.trim()) continue;
      const path = sourcePath(raw);
      if (path) files.push({ path, text: redactIssuedSecrets(text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n[file truncated]\n` : text) });
    }
  }
  return files;
}

/** Adds files not seen yet, within the count and size the run folder accepts. */
export function addRecovered(kept: Map<string, string>, files: readonly RecoveredFile[]): void {
  let total = 0;
  for (const text of kept.values()) total += text.length;
  for (const file of files) {
    if (kept.size >= MAX_FILES || total + file.text.length > MAX_TOTAL_CHARS) return;
    if (kept.has(file.path)) continue;
    kept.set(file.path, file.text);
    total += file.text.length;
  }
}

/** Files that show how the client talks to the server and what it renders come first; tests and styles last. */
function relevance(file: RecoveredFile): number {
  if (/\.(?:test|spec|stories)\.|\.d\.ts$|(?:^|\/)__(?:tests|mocks)__\//i.test(file.path)) return -10;
  let points = 0;
  if (/(?:^|\/)(?:api|services?|clients?|graphql|queries|mutations|stores?|routes?|router|pages|views|screens|app|models?|schemas?|types)(?:\/|\.|$)/i.test(file.path)) points += 5;
  if (/\bfetch\s*\(|\baxios\b|\buseQuery\b|\bgql`|\/api\/|XMLHttpRequest/.test(file.text)) points += 4;
  if (/(?:^|\/)components?\//i.test(file.path)) points += 2;
  if (/\.(?:css|s[ac]ss|less|json|mdx?)$/i.test(file.path)) points -= 3;
  return points;
}

/** The reference section for recovered source: what it is, every file's path, and the most relevant files in full. */
export function sourceDigest(files: readonly RecoveredFile[], maps: number): string[] {
  if (!files.length) return [];
  const listed = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const lines = [
    "## Recovered client source", "",
    `The site publishes source maps, so ${files.length} of its original client files ${files.length === 1 ? "was" : "were"} rebuilt from ${maps} ${maps === 1 ? "map" : "maps"} and saved under ${RECOVERED_SOURCE_DIR}/ in the run folder. This is the front end as its authors wrote it: screens, components, client routes and every call the client makes to the server. It contains no server code, so the backend is still worked out from the evidence above. Dependencies are left out and issued tokens are redacted.`,
    "", "### Files",
    ...listed.slice(0, MAX_LISTED).map(file => `    ${file.path} (${Math.max(1, Math.round(file.text.length / 1024))} kB)`),
    ...(listed.length > MAX_LISTED ? [`    (${listed.length - MAX_LISTED} more files in ${RECOVERED_SOURCE_DIR}/)`] : []),
    "", "### Most relevant files",
  ];
  const ranked = files.map(file => ({ file, points: relevance(file) })).filter(item => item.points >= 0)
    .sort((a, b) => b.points - a.points || a.file.path.length - b.file.path.length);
  let budget = DIGEST_CHARS;
  for (const { file } of ranked) {
    const text = file.text.slice(0, DIGEST_FILE_CHARS);
    if (text.length > budget) continue;
    budget -= text.length;
    lines.push(`    --- ${file.path}${text.length < file.text.length ? ` (first ${DIGEST_FILE_CHARS} characters)` : ""}`, ...text.split("\n").map(line => `    ${line}`));
  }
  return lines;
}
