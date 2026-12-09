import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { editAllowedFile, readAllowedFile } from "./edit-tools.ts";
import { deleteWorktreeFile, editWorktreeFile, listToolFiles, readToolFile, refuseReferenceWrite, searchToolFiles, writeWorktreeFile } from "./build-tools.ts";
import { hasUrlCredentials, isPublicIpRange, isPublicUrlHost } from "./mimic-url.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  return (version === 4 || version === 6) && isPublicIpRange(address, version);
}

export function networkUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || hasUrlCredentials(url)) {
    throw new Error("web_fetch accepts only HTTP(S) URLs without credentials");
  }
  if (url.port && !["80", "443"].includes(url.port)) throw new Error("web_fetch accepts only HTTP(S) ports 80 and 443");
  if (!isPublicUrlHost(url.hostname)) throw new Error("web_fetch refuses local and private addresses");
  return url;
}

async function lookupBeforeTimeout(host: string, signal: AbortSignal) {
  const abort = Promise.withResolvers<never>();
  const cancelled = () => abort.reject(signal.reason);
  signal.addEventListener("abort", cancelled, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([lookup(host, { all: true }), abort.promise]);
  } finally {
    signal.removeEventListener("abort", cancelled);
  }
}

export type PublicDocument = {
  url: string;
  contentType: string;
  text: string;
  /** Response headers of the final response, lower-cased names; absent in test doubles. */
  headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
};

export async function fetchPublicDocument(value: string, callerSignal?: AbortSignal, requiredOrigin?: string, maxBytes = MAX_BYTES): Promise<PublicDocument> {
  let url = networkUrl(value);
  const signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (requiredOrigin !== undefined && url.origin !== requiredOrigin) throw new Error("The request was redirected outside the reference website.");
    signal.throwIfAborted();
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await lookupBeforeTimeout(host, signal);
    if (!addresses.length || addresses.some(entry => !isPublicAddress(entry.address))) {
      throw new Error("web_fetch refuses local and private addresses");
    }
    const target = addresses[0]!;
    const { promise, resolve, reject } = Promise.withResolvers<{ location: string | undefined } | Omit<PublicDocument, "url">>();
    const options = {
      signal,
      // Connect to the checked address, keeping the website's hostname for HTTP and TLS.
      hostname: target.address, port: url.port || undefined, path: url.pathname + url.search,
      servername: isIP(host) ? undefined : host, agent: false as const,
      headers: { host: url.host, "user-agent": "BruteforceSpec/1.0", "accept": "text/html,text/css,text/plain,text/javascript,application/json,application/xml,application/xhtml+xml,application/yaml", "accept-encoding": "identity" },
    };
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(options, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        resolve({ location: response.headers.location });
        return;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        reject(new Error(`web_fetch HTTP ${status}`));
        return;
      }
      const contentType = response.headers["content-type"] ?? "";
      // Source maps are JSON that many hosts label as a generic download.
      const sourceMap = /\.map$/i.test(url.pathname) && /^application\/octet-stream\b/i.test(contentType);
      if (!sourceMap && !/^(?:text\/|application\/(?:(?:[\w.-]+\+)?(?:json|xml)|(?:x-)?(?:javascript|yaml)|ecmascript))/i.test(contentType)) {
        response.destroy();
        reject(new Error("web_fetch supports text, HTML, JSON, XML, YAML and JavaScript responses only"));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          response.destroy();
          reject(new Error(`web_fetch response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB`));
        } else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve({ contentType, text: Buffer.concat(chunks).toString("utf8"), headers: response.headers }));
    });
    request.on("error", reject);
    request.end();
    const result = await promise;
    if ("location" in result) {
      if (!result.location || redirects === MAX_REDIRECTS) throw new Error("web_fetch redirect limit exceeded or missing Location");
      url = networkUrl(new URL(result.location, url).href);
    } else return { url: url.href, ...result };
  }
  throw new Error("web_fetch redirect limit exceeded");
}

export async function fetchPage(value: string, callerSignal?: AbortSignal): Promise<string> {
  const page = await fetchPublicDocument(value, callerSignal);
  return `Source: ${page.url}\n\n${page.text}`;
}

export default function plannerTools(pi: ExtensionAPI): void {
  const web = process.env.BRUTEFORCE_SPEC_WEB_TOOLS === "1";
  const minWebRequests = Number(process.env.BRUTEFORCE_SPEC_MIN_WEB_REQUESTS || 0) || 0;
  let webRequestCount = 0;
  const editDir = process.env.BRUTEFORCE_SPEC_EDIT_DIR || "";
  const scanDir = process.env.BRUTEFORCE_SPEC_SCAN_DIR || "";
  const buildDir = process.env.BRUTEFORCE_SPEC_BUILD_DIR || "";
  // Read-only: only list_files, search_files and read_file ever look here.
  const referenceDir = buildDir ? process.env.BRUTEFORCE_SPEC_REFERENCE_DIR || undefined : undefined;
  let editFiles: string[] = [];
  if (editDir && process.env.BRUTEFORCE_SPEC_EDIT_FILES) {
    try {
      const parsed: unknown = JSON.parse(process.env.BRUTEFORCE_SPEC_EDIT_FILES);
      if (Array.isArray(parsed)) editFiles = parsed.filter((item): item is string => typeof item === "string");
    } catch { editFiles = []; }
  }
  const edit = Boolean(editDir && editFiles.length);
  const build = !web && !edit && Boolean(buildDir);
  const scan = !web && !edit && !build && Boolean(scanDir);
  const activeRepoDir = build ? buildDir : scanDir;
  const names = web
    ? ["web_search", "web_fetch"]
    : edit
      ? ["read", "edit"]
      : build
        ? ["list_files", "search_files", "read_file", "write_file", "edit_file", "delete_file"]
        : scan
          ? ["list_files", "search_files", "read_file"]
          : [];
  if (web) {
    pi.registerTool({
      name: "web_fetch",
      label: "Fetch web page",
      description: "Fetch a public HTTP(S) page as text. No filesystem access, private networks, credentials or non-web protocols. At most five redirects and 2 MiB.",
      parameters: pi.zod.object({ url: pi.zod.string().describe("Public HTTP(S) page URL") }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { url: string }, signal) {
        const page = await fetchPage(params.url, signal);
        const progress = minWebRequests > 0 ? `\n\n[web requests completed so far: ${webRequestCount} / minimum ${minWebRequests}]` : "";
        return { content: [{ type: "text", text: `${page}${progress}` }], details: {} };
      },
    });
  }
  if (edit) {
    pi.registerTool({
      name: "read",
      label: "Read file",
      description: `Read one of the supplied files (${editFiles.join(", ")}).`,
      parameters: pi.zod.object({ path: pi.zod.string().describe("Relative path of the supplied file") }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { path: string }) {
        return { content: [{ type: "text", text: await readAllowedFile(editDir, editFiles, params.path) }], details: {} };
      },
    });
    pi.registerTool({
      name: "edit",
      label: "Edit file",
      description: `Make a small targeted edit to one of the supplied files (${editFiles.join(", ")}) by replacing one exact substring. Use empty new_text to remove text.`,
      parameters: pi.zod.object({
        path: pi.zod.string().describe("Relative path of the supplied file"),
        old_text: pi.zod.string().describe("Exact existing text to replace (must match uniquely)"),
        new_text: pi.zod.string().describe("Replacement text, or empty string to delete old_text"),
      }),
      approval: "write",
      loadMode: "essential",
      async execute(_id, params: { path: string; old_text: string; new_text: string }) {
        return { content: [{ type: "text", text: await editAllowedFile(editDir, editFiles, params) }], details: {} };
      },
    });
  }
  if (scan || build) {
    pi.registerTool({
      name: "list_files",
      label: "List repository files",
      description: `List files in the repository (or inside a subfolder). Respects .gitignore and skips build/vendor directories.${referenceDir ? " The path site-reference lists the captured site kept beside the repository: read-only original client source and page outlines." : ""}`,
      parameters: pi.zod.object({
        path: pi.zod.string().optional().describe("Optional relative subfolder path to list"),
        limit: pi.zod.number().optional().describe("Maximum files to return (default 300, max 1000)"),
      }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { path?: string; limit?: number }) {
        return { content: [{ type: "text", text: await listToolFiles(activeRepoDir, referenceDir, params.path, params.limit) }], details: {} };
      },
    });
    pi.registerTool({
      name: "search_files",
      label: "Search repository files",
      description: "Search text files in the repository for a keyword or regular expression (case-insensitive).",
      parameters: pi.zod.object({
        query: pi.zod.string().describe("Text or regular expression to search for"),
        path: pi.zod.string().optional().describe("Optional relative subfolder path to scope the search"),
        limit: pi.zod.number().optional().describe("Maximum matching lines to return (default 80, max 200)"),
      }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { query: string; path?: string; limit?: number }) {
        return { content: [{ type: "text", text: await searchToolFiles(activeRepoDir, referenceDir, params.query, params.path, params.limit) }], details: {} };
      },
    });
    pi.registerTool({
      name: "read_file",
      label: "Read repository file",
      description: "Read lines from a text file in the repository.",
      parameters: pi.zod.object({
        path: pi.zod.string().describe("Relative path of the file inside the repository"),
        offset: pi.zod.number().optional().describe("1-based starting line number (default 1)"),
        limit: pi.zod.number().optional().describe("Maximum lines to read (default 200, max 400)"),
      }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { path: string; offset?: number; limit?: number }) {
        return { content: [{ type: "text", text: await readToolFile(activeRepoDir, referenceDir, params.path, params.offset, params.limit) }], details: {} };
      },
    });
  }
  if (build) {
    pi.registerTool({
      name: "write_file",
      label: "Write worktree file",
      description: "Create or overwrite a source file inside the assigned git worktree.",
      parameters: pi.zod.object({
        path: pi.zod.string().describe("Relative path of the file inside the repository"),
        content: pi.zod.string().describe("Full UTF-8 file content to write"),
      }),
      approval: "write",
      loadMode: "essential",
      async execute(_id, params: { path: string; content: string }) {
        refuseReferenceWrite(referenceDir, params.path);
        return { content: [{ type: "text", text: await writeWorktreeFile(buildDir, params.path, params.content) }], details: {} };
      },
    });
    pi.registerTool({
      name: "edit_file",
      label: "Edit worktree file",
      description: "Replace one exact unique substring inside an existing file in the assigned git worktree.",
      parameters: pi.zod.object({
        path: pi.zod.string().describe("Relative path of the file inside the repository"),
        old_text: pi.zod.string().describe("Exact existing substring to replace (must occur once)"),
        new_text: pi.zod.string().describe("Replacement text"),
      }),
      approval: "write",
      loadMode: "essential",
      async execute(_id, params: { path: string; old_text: string; new_text: string }) {
        refuseReferenceWrite(referenceDir, params.path);
        return { content: [{ type: "text", text: await editWorktreeFile(buildDir, params) }], details: {} };
      },
    });
    pi.registerTool({
      name: "delete_file",
      label: "Delete worktree file",
      description: "Delete an obsolete file inside the assigned git worktree.",
      parameters: pi.zod.object({
        path: pi.zod.string().describe("Relative path of the file inside the repository"),
      }),
      approval: "write",
      loadMode: "essential",
      async execute(_id, params: { path: string }) {
        refuseReferenceWrite(referenceDir, params.path);
        return { content: [{ type: "text", text: await deleteWorktreeFile(buildDir, params.path) }], details: {} };
      },
    });
  }
  pi.on("session_start", async () => { await pi.setActiveTools(names); });
  pi.on("tool_call", async event => {
    if (!names.includes(event.toolName as string)) return { block: true, reason: "Bruteforce Spec permits only the call's explicit tool allowlist" };
    if (web && (event.toolName === "web_search" || event.toolName === "web_fetch")) webRequestCount++;
  });
}
