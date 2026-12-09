export const WEBSITE_REFERENCE_FILE = "context/website-reference.md";
/** Folder in a run where the captured site is kept for its owner and build agents: `source/` and `pages/`. */
export const SITE_REFERENCE_DIR = "site-reference";
export const DEFAULT_MIMIC_IDEA = "Recreate the screens, interactions and backend behavior described in the saved website reference in this repository. Use its public page capture, backend evidence and any user-provided walkthrough as evidence, without connecting to the original service.";
/** Pages a run captures from the site unless --mimic-pages says otherwise, and the most it accepts. */
export const DEFAULT_MIMIC_PAGES = 100;
export const MAX_MIMIC_PAGES = 500;

/** Used with canonical URL literals in the form and validated DNS answers in the fetcher. */
export function isPublicIpRange(address: string, version: 4 | 6): boolean {
  if (version === 6) {
    const [prefix = "", subnet = ""] = address.split(":", 2);
    const first = Number.parseInt(prefix, 16), second = Number.parseInt(subnet || "0", 16);
    return first >= 0x2000 && first < 0x4000 && first !== 0x2002 && first !== 0x3fff
      && (first !== 0x2001 || (second > 0x1ff && second !== 0xdb8));
  }
  const [a = 0, b = 0, c = 0] = address.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224
    && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

export function isPublicUrlHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  if (host.startsWith("[")) return isPublicIpRange(host.slice(1, -1), 6);
  if (/^[\d.]+$/.test(host)) return isPublicIpRange(host, 4);
  return host.includes(".") && !/(?:^|\.)(?:localhost|local|internal|home\.arpa)$/i.test(host);
}

const CREDENTIAL_PARAM = /^(?:api[_-]?key|key|token|(?:access|refresh|id)[_-]?token|password|passwd|client[_-]?secret|session(?:[_-]?id)?|signature|sig|x-amz-(?:credential|signature|security-token)|x-goog-(?:credential|signature))$/i;

function hasCredentialParam(params: URLSearchParams): boolean {
  for (const [name, value] of params) {
    if (value && (CREDENTIAL_PARAM.test(name) || (name === "code" && params.has("state")))) return true;
  }
  return false;
}

export function hasUrlCredentials(url: URL): boolean {
  if (url.username || url.password || hasCredentialParam(url.searchParams)) return true;
  const fragment = url.hash.slice(1);
  if (!fragment.includes("=")) return false;
  if (hasCredentialParam(new URLSearchParams(fragment))) return true;
  const query = fragment.indexOf("?");
  return query !== -1 && hasCredentialParam(new URLSearchParams(fragment.slice(query + 1)));
}

export function mimicUrlProblem(value: string): string | undefined {
  const text = value.trim();
  if (!text) return "Enter the public website URL to mimic.";
  if (!/^https?:\/\//i.test(text) || !URL.canParse(text)) return "Enter a full website URL starting with https:// or http://.";
  const url = new URL(text);
  if (hasUrlCredentials(url)) return "Use a public website URL without credentials, API keys, session tokens or signed links.";
  if (url.port && url.port !== "80" && url.port !== "443") return "Use a public website on HTTP port 80 or HTTPS port 443.";
  if (!isPublicUrlHost(url.hostname)) return "Use a public website, not a localhost or private network address.";
  return undefined;
}
