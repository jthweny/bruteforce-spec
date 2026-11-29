import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { editAllowedFile, readAllowedFile } from "./edit-tools.ts";
import { listRepoFiles, readRepoFile, searchRepoFiles } from "./scan-tools.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224
      && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
      && !(a === 192 && (b === 0 || b === 168)) && !(a === 198 && (b === 18 || b === 19));
  }
  // Only global unicast IPv6. This also excludes IPv4-mapped and local scopes.
  return isIP(address) === 6 && /^[23]/i.test(address)
    && !/^2001:(?:0*:|db8:)/i.test(address) && !/^2002:/i.test(address);
}

export function networkUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("web_fetch accepts only HTTP(S) URLs without credentials");
  }
  if (url.port && !["80", "443"].includes(url.port)) throw new Error("web_fetch accepts only HTTP(S) ports 80 and 443");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")
    || (isIP(host) && !isPublicAddress(host))) throw new Error("web_fetch refuses local and private addresses");
  return url;
}

export async function fetchPage(value: string, callerSignal?: AbortSignal): Promise<string> {
  let url = networkUrl(value);
  const signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    signal.throwIfAborted();
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some(entry => !isPublicAddress(entry.address))) {
      throw new Error("web_fetch refuses local and private addresses");
    }
    const target = addresses[0]!;
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; location?: string; text: string }>();
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      signal,
      headers: { "user-agent": "BruteforceSpec/1.0", "accept": "text/html,text/plain,application/json,application/xml", "accept-encoding": "identity" },
      // Pin the validated DNS result. Re-resolving inside fetch would allow a
      // public hostname to rebind to a local service between check and request.
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [target]);
        else callback(null, target.address, target.family);
      },
    }, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.resume();
        resolve({ status, location: response.headers.location, text: "" });
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`web_fetch HTTP ${status}`));
        return;
      }
      const contentType = response.headers["content-type"] ?? "";
      if (!/^(?:text\/|application\/(?:json|xml|xhtml\+xml))/i.test(contentType)) {
        response.destroy();
        reject(new Error("web_fetch supports text, HTML, JSON and XML responses only"));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) {
          response.destroy();
          reject(new Error("web_fetch response exceeds 2 MiB"));
        } else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve({ status, text: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end();
    const result = await promise;
    if (result.status >= 300 && result.status < 400) {
      if (!result.location || redirects === MAX_REDIRECTS) throw new Error("web_fetch redirect limit exceeded or missing Location");
      url = networkUrl(new URL(result.location, url).href);
    } else return `Source: ${url.href}\n\n${result.text}`;
  }
  throw new Error("web_fetch redirect limit exceeded");
}

export default function plannerTools(pi: ExtensionAPI): void {
  const web = process.env.BRUTEFORCE_SPEC_WEB_TOOLS === "1";
  const editDir = process.env.BRUTEFORCE_SPEC_EDIT_DIR || "";
  const scanDir = process.env.BRUTEFORCE_SPEC_SCAN_DIR || "";
  let editFiles: string[] = [];
  if (editDir && process.env.BRUTEFORCE_SPEC_EDIT_FILES) {
    try {
      const parsed: unknown = JSON.parse(process.env.BRUTEFORCE_SPEC_EDIT_FILES);
      if (Array.isArray(parsed)) editFiles = parsed.filter((item): item is string => typeof item === "string");
    } catch { editFiles = []; }
  }
  const edit = Boolean(editDir && editFiles.length);
  const scan = !web && !edit && Boolean(scanDir);
  const names = web ? ["web_search", "web_fetch"] : edit ? ["read", "edit"] : scan ? ["list_files", "search_files", "read_file"] : [];
  if (web) {
    pi.registerTool({
      name: "web_fetch",
      label: "Fetch web page",
      description: "Fetch a public HTTP(S) page as text. No filesystem access, private networks, credentials or non-web protocols. At most five redirects and 2 MiB.",
      parameters: pi.zod.object({ url: pi.zod.string().describe("Public HTTP(S) page URL") }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { url: string }, signal) {
        return { content: [{ type: "text", text: await fetchPage(params.url, signal) }], details: {} };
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
  if (scan) {
    pi.registerTool({
      name: "list_files",
      label: "List repository files",
      description: "List files in the repository (or inside a subfolder). Respects .gitignore and skips build/vendor directories.",
      parameters: pi.zod.object({
        path: pi.zod.string().optional().describe("Optional relative subfolder path to list"),
        limit: pi.zod.number().optional().describe("Maximum files to return (default 300, max 1000)"),
      }),
      approval: "read",
      loadMode: "essential",
      async execute(_id, params: { path?: string; limit?: number }) {
        const result = await listRepoFiles(scanDir, params.path, params.limit);
        const body = result.files.length ? `${result.files.join("\n")}${result.truncated ? "\n(truncated)" : ""}` : "(no files)";
        return { content: [{ type: "text", text: body }], details: {} };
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
        return { content: [{ type: "text", text: await searchRepoFiles(scanDir, params.query, params.path, params.limit) }], details: {} };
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
        return { content: [{ type: "text", text: await readRepoFile(scanDir, params.path, params.offset, params.limit) }], details: {} };
      },
    });
  }
  pi.on("session_start", async () => { await pi.setActiveTools(names); });
  pi.on("tool_call", async event => {
    if (!names.includes(event.toolName as string)) return { block: true, reason: "Bruteforce Spec permits only the call's explicit tool allowlist" };
  });
}
