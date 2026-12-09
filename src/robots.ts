/** The rules of one robots.txt that apply to this crawler, and the sitemaps it names. */
export type Robots = { disallow: string[]; allow: string[]; sitemaps: string[] };

export const NO_RULES: Robots = { disallow: [], allow: [], sitemaps: [] };

export function parseRobots(text: string): Robots {
  const wildcard = { disallow: [] as string[], allow: [] as string[] };
  const specific = { disallow: [] as string[], allow: [] as string[] };
  const sitemaps: string[] = [];
  let inWildcard = false;
  let inSpecific = false;
  let hasSpecific = false;
  let inRules = true;
  for (const raw of text.split(/\r?\n/).slice(0, 2_000)) {
    const line = raw.replace(/#.*/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "sitemap") {
      if (sitemaps.length < 10) sitemaps.push(value);
    } else if (key === "user-agent") {
      // Consecutive User-agent lines share the rules that follow them.
      if (inRules) {
        inWildcard = false;
        inSpecific = false;
      }
      inRules = false;
      const agent = value.toLowerCase();
      if (agent === "*") inWildcard = true;
      else if (agent === "bruteforcespec" || agent.startsWith("bruteforcespec/")) {
        inSpecific = true;
        hasSpecific = true;
      }
    } else {
      inRules = true;
      if ((key === "disallow" || key === "allow") && value.startsWith("/")) {
        const rule = value.slice(0, 200);
        if (inSpecific && specific[key].length < 200) specific[key].push(rule);
        if (inWildcard && wildcard[key].length < 200) wildcard[key].push(rule);
      }
    }
  }
  // RFC 9309 §2.2.1: when a specific group matches our product token, ignore wildcard (*) rules.
  const active = hasSpecific ? specific : wildcard;
  return { disallow: active.disallow, allow: active.allow, sitemaps };
}

function ruleMatches(rule: string, path: string): boolean {
  const anchored = rule.endsWith("$");
  const pattern = anchored ? rule.slice(0, -1) : rule;
  let p = 0;
  let t = 0;
  let star = -1;
  let match = 0;
  while (t < path.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      match = t;
    } else if (p < pattern.length && pattern[p] === path[t]) {
      p++;
      t++;
    } else if (!anchored && p === pattern.length) {
      return true;
    } else if (star !== -1) {
      p = star + 1;
      t = ++match;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/** The longest matching rule decides, and Allow wins a tie, as in RFC 9309. */
export function robotsAllows(robots: Robots, path: string): boolean {
  const longest = (rules: readonly string[]): number => rules.reduce((length, rule) => rule.length > length && ruleMatches(rule, path) ? rule.length : length, -1);
  const blocked = longest(robots.disallow);
  return blocked < 0 || longest(robots.allow) >= blocked;
}

/**
 * A host's rules from its robots.txt reply. A missing file allows crawling. One that cannot be read leaves the
 * rules unknown, so the caller crawls nothing there.
 */
export function readRobots(reply: Promise<{ contentType: string; text: string }>): Promise<Robots | undefined> {
  return reply.then(
    file => /^text\/plain\b/i.test(file.contentType) ? parseRobots(file.text) : NO_RULES,
    (cause: unknown) => /HTTP 4\d\d/.test(String(cause)) ? NO_RULES : undefined,
  );
}

/** A GET is only a read when its path names no action. Crawlers here never request these paths. */
export const ACTION_PATH = /(?:^|[\/_.-])(?:log-?out|sign-?out|delete|remove|destroy|create|update|revoke|rotate|reset|(?:un)?subscribe|publish|invite|pay|purchase|buy|checkout|confirm|verify|send|track|admin|internal|debug|export|download|callback|webhooks?|token|oauth2?|authorize)(?:[\/_.-]|$)/i;
