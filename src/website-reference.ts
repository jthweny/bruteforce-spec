import { parse } from "parse5";
import { backendEvidence, type ReadPublic } from "./backend-evidence.ts";
import { attr, compact, elementsOf, textOf, webLink, type Child, type Element } from "./html-text.ts";
import { routeTemplate } from "./json-shape.ts";
import { GUIDE_HEADING, readMimicGuide } from "./mimic-guide.ts";
import { DEFAULT_MIMIC_PAGES, mimicUrlProblem, SITE_REFERENCE_DIR } from "./mimic-url.ts";
import { ACTION_PATH, readRobots, robotsAllows, type Robots } from "./robots.ts";
import type { Settings } from "./settings.ts";
import { browserbaseAccess, openRenderer, type PageRenderer, type RenderedPage, type RenderedRequest } from "./site-mapping/browserbase.ts";
import { signInFor } from "./site-mapping/sign-ins.ts";
import { sourceDigest } from "./source-maps.ts";
import { fetchPublicDocument, type PublicDocument } from "./web-tools.ts";

/** A file saved under `site-reference/` in the run folder. */
export type ReferenceFile = { path: string; text: string };
/** The saved reference text, the files kept beside it, and one line saying how much of the site was captured. */
export type WebsiteCapture = { reference: string; files: ReferenceFile[]; summary: string };
/** A remote browser for pages that need one. `always` opens every page with the user's saved sign-in instead of a plain fetch. */
export type PageBrowser = { always: boolean; open: (pages: number) => Promise<PageRenderer> };
type ParsedPage = { source: URL; base: URL; head: Element | undefined; body: Element; title: string };
type Outline = { lines: string[]; hasContent: boolean };
type Captured = { page: PublicDocument; parsed: ParsedPage; outline: Outline; styles: Set<string>; requests: RenderedRequest[]; rendered: boolean };

const MAX_FOUND = 5_000;
const CRAWL_WIDTH = 6;
const CRAWL_MS = 180_000;
const RENDER_CRAWL_MS = 600_000;
const PAGES_CHARS = 240_000;
const NOT_A_PAGE = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|css|m?js|map|json|xml|txt|pdf|zip|gz|mp[34]|webm|woff2?|ttf|eot|wasm|csv|rss|atom)$/i;

const MAX_OUTLINE = 12_000;
const MAX_STYLE_RULES = 32;
const MAX_STYLESHEETS = 2;
const SKIP = new Set("script style template noscript iframe object embed head svg math datalist".split(" "));
const LANDMARKS = new Set("header nav main aside footer article section h1 h2 h3 h4 h5 h6 p a button input textarea select option label img picture figure figcaption video table th td ul ol li details summary dialog form blockquote".split(" "));
const DESIGN_PROPERTY = /^(?:color|background(?:-color)?|font(?:-family|-size|-weight)?|line-height|text-align|display|grid-template-columns|flex-direction|align-items|justify-content|gap|(?:max-|min-)?width|padding(?:-[a-z]+)?|margin(?:-[a-z]+)?|border-radius|box-shadow|--[\w-]*(?:color|accent|font|space|radius)[\w-]*)$/i;
const NO_CONTENT = "This page returned no usable public content: it builds its screens in the browser and publishes no source maps. Add the Browserbase API key and project ID under Site-mapping credentials to capture the rendered page, or choose a page that includes its content in HTML.";
const SIGN_IN_PATH = /(?:^|[\/_.-])(?:log-?in|sign-?in|sso|auth|oauth2?)(?:[\/_.-]|$)/i;
const PERSONAL = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+|\d[\d\s().-]{4,}\d/g;

/** A signed-in page shows its owner's data. Emails and long numbers are replaced before any text is saved. */
const masked = (text: string, on: boolean): string => on ? text.replace(PERSONAL, match => match.includes("@") ? "[email]" : "[number]") : text;

function designDeclarations(block: string): string {
  const parts: string[] = [];
  for (const pair of block.split(";")) {
    const colon = pair.indexOf(":");
    if (colon < 1) continue;
    const name = pair.slice(0, colon).trim();
    const value = pair.slice(colon + 1).trim();
    if (!DESIGN_PROPERTY.test(name) || !value || value.length > 100 || /(?:url|expression)\s*\(|[@{}<>\\]/i.test(value)) continue;
    parts.push(`${name}: ${compact(value, 100)}`);
    if (parts.length === 5) break;
  }
  return parts.join("; ");
}

function sampleStyles(css: string, styles: Set<string>): void {
  // Samples of declared styles, not a reconstruction of the browser's cascade.
  const sample = css.slice(0, 96_000).replace(/\/\*[\s\S]*?\*\//g, "");
  let mediaCount = 0;
  for (const match of sample.matchAll(/@media\s+([\w\s():.<>=-]{1,120})\s*\{/gi)) {
    if (styles.size >= MAX_STYLE_RULES || mediaCount === 4) break;
    styles.add(`Media condition: ${compact(match[1] ?? "", 120)}`);
    mediaCount++;
  }
  for (const block of sample.split("}")) {
    if (styles.size >= MAX_STYLE_RULES) return;
    const brace = block.lastIndexOf("{");
    if (brace < 1) continue;
    const selector = block.slice(block.lastIndexOf("{", brace - 1) + 1, brace).trim();
    if (!selector || selector.length > 160 || /[@<>\\]|url\s*\(/i.test(selector)) continue;
    const declarations = designDeclarations(block.slice(brace + 1));
    if (declarations) styles.add(compact(`${selector} { ${declarations} }`, 250));
  }
}

function describeElement(node: Element, base: URL, mask: boolean): string {
  const tag = node.tagName;
  const classes = attr(node, "class").split(/\s+/).filter(name => /^[\w:/.[\]#%-]{1,48}$/.test(name)).slice(0, 5);
  const role = attr(node, "role");
  if (!LANDMARKS.has(tag) && !role && !(tag === "div" && classes.length)) return "";
  const fields = [tag + classes.map(name => `.${name}`).join("")];
  for (const name of ["role", "aria-label", "alt", "placeholder", ...(tag === "input" ? ["type"] : [])]) {
    const value = masked(attr(node, name), mask);
    if (value) fields.push(`${name}=${JSON.stringify(compact(value, 100))}`);
  }
  const link = tag === "a" ? webLink(attr(node, "href"), base) : tag === "img" ? webLink(attr(node, "src"), base) : undefined;
  if (link) fields.push(`→ ${compact(link.origin + (mask ? routeTemplate(link.pathname) : link.pathname), 200)}`);
  return compact(fields.join(" "), 300);
}

function pageOutline(body: Element, base: URL, styles: Set<string>, mask: boolean): Outline {
  const lines: string[] = [];
  const stack: { node: Child; depth: number }[] = [{ node: body, depth: 0 }];
  let length = 0;
  let hasContent = false;
  while (stack.length && length < MAX_OUTLINE) {
    const item = stack.pop();
    if (!item) break;
    const { node, depth } = item;
    let line = "";
    if ("value" in node) {
      line = compact(masked(node.value, mask), 240);
      if (line) hasContent = true;
    } else if ("tagName" in node) {
      const tag = node.tagName;
      if (node.attrs.some(a => a.name === "hidden") || attr(node, "aria-hidden").toLowerCase() === "true" || (tag === "input" && attr(node, "type").toLowerCase() === "hidden")) continue;
      const inline = attr(node, "style");
      if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(inline)) continue;
      if (tag === "style" && styles.size < MAX_STYLE_RULES) sampleStyles(textOf(node), styles);
      if (SKIP.has(tag)) continue;
      line = describeElement(node, base, mask);
      if ((tag === "img" && (attr(node, "src") || attr(node, "alt"))) || (line && (attr(node, "aria-label") || attr(node, "placeholder")))) hasContent = true;
      if (inline && line && styles.size < MAX_STYLE_RULES) {
        const declarations = designDeclarations(inline);
        if (declarations) styles.add(compact(`${tag} (inline) { ${declarations} }`, 250));
      }
      // Textarea contents and input values are form data, not design evidence.
      if (tag !== "textarea") {
        const childDepth = line ? Math.min(depth + 1, 6) : depth;
        for (let i = node.childNodes.length - 1; i >= 0; i--) {
          const child = node.childNodes[i];
          if (child) stack.push({ node: child, depth: childDepth });
        }
      }
    }
    if (!line) continue;
    const entry = `    ${"  ".repeat(depth)}${line}`;
    lines.push(entry);
    length += entry.length + 1;
  }
  if (stack.length) lines.push("    [Page outline truncated]");
  return { lines, hasContent };
}

function parsePage(page: PublicDocument): ParsedPage {
  const source = new URL(page.url);
  const html = parse(page.text).childNodes.find(node => "tagName" in node && node.tagName === "html");
  const sections = html && "childNodes" in html ? html.childNodes.filter(node => "tagName" in node) : [];
  const head = sections.find(node => node.tagName === "head");
  const body = sections.find(node => node.tagName === "body");
  if (!body) throw new Error("The reference page has no HTML body.");
  const metadata = head?.childNodes.filter(node => "tagName" in node) ?? [];
  const baseTag = metadata.find(node => node.tagName === "base" && attr(node, "href"));
  const title = metadata.find(node => node.tagName === "title");
  return { source, base: (baseTag && webLink(attr(baseTag, "href"), source)) ?? source, head, body, title: title ? textOf(title) : "" };
}

/** The page as a remote browser shows it once its scripts have run. The query and fragment are dropped from its address. */
async function renderedDocument(show: (address: string) => Promise<RenderedPage>, address: string, signedIn: boolean): Promise<{ page: PublicDocument; shown: RenderedPage }> {
  const shown = await show(address).catch((cause: unknown) => {
    throw new Error(`Could not render the page in Browserbase: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  });
  const landed = new URL(shown.url);
  const asked = new URL(address);
  if (signedIn && (landed.origin !== asked.origin || (SIGN_IN_PATH.test(landed.pathname) && !SIGN_IN_PATH.test(asked.pathname)))) {
    throw new Error(`The saved sign-in did not open this page: the browser ended on ${landed.origin}${landed.pathname}. Sign in again under Mimic a website, then start the run.`);
  }
  const problem = mimicUrlProblem(landed.origin + landed.pathname);
  if (problem) throw new Error(`The page redirected the browser somewhere that cannot be captured. ${problem}`);
  return { page: { url: landed.origin + landed.pathname, contentType: "text/html", text: shown.html }, shown };
}

/** One address per page: no query, no fragment, no trailing slash. */
const pageKey = (url: URL): string => url.origin + (url.pathname.replace(/\/+$/, "") || "/");

/** Pages listed in the site's sitemaps: those robots.txt names and /sitemap.xml, following a sitemap index one level. */
async function sitemapPages(site: string, robots: Robots, read: ReadPublic): Promise<string[]> {
  const signal = AbortSignal.timeout(20_000);
  const ours = (address: string): boolean => URL.canParse(address) && new URL(address).origin === site && robotsAllows(robots, new URL(address).pathname);
  const pending = [...new Set([...robots.sitemaps, `${site}/sitemap.xml`])].filter(ours).slice(0, 3);
  const pages: string[] = [];
  for (let fetched = 0; fetched < 6 && pages.length < MAX_FOUND; fetched++) {
    const address = pending.shift();
    if (!address) break;
    const file = await read(address, signal, site, 8 * 1024 * 1024).catch(() => undefined);
    for (const match of file?.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi) ?? []) {
      const entry = (match[1] ?? "").replace(/&amp;/g, "&");
      if (!ours(entry)) continue;
      if (/\.xml$/i.test(new URL(entry).pathname)) pending.push(entry);
      else pages.push(entry);
    }
  }
  return pages;
}

/** A file name for one page's outline: its path with unsafe characters replaced, `index` for the home page. */
function pageFile(url: URL, taken: Set<string>): string {
  const base = url.pathname.split("/").filter(Boolean).map(part => part.replace(/[^\w.-]/g, "_").slice(0, 60)).filter(part => !/^\.+$/.test(part)).slice(0, 8).join("/") || "index";
  let name = base;
  for (let copy = 2; taken.has(name); copy++) name = `${base}-${copy}`;
  taken.add(name);
  return `pages/${name}.md`;
}

/**
 * Captures a site as a reference: the structure and copy of its pages, sampled styles, backend evidence and any
 * original client source its source maps publish. With `maxPages` above 1 it crawls: it follows the sitemap and
 * same-site links, obeys robots.txt, and never requests a path that names an action. A page that builds its
 * screens with JavaScript is rendered in `browser` when one is configured; without one the first page is still
 * accepted when source maps recover its source.
 */
export async function captureWebsiteReference(address: string, read: ReadPublic = fetchPublicDocument, browser?: PageBrowser, maxPages = 1): Promise<WebsiteCapture> {
  const problem = mimicUrlProblem(address);
  if (problem) throw new Error(problem);
  const signedIn = browser?.always === true;
  let renderer: Promise<PageRenderer> | undefined;
  const show = (target: string): Promise<RenderedPage> => {
    if (!browser) return Promise.reject(new Error(NO_CONTENT));
    renderer ??= browser.open(maxPages);
    return renderer.then(open => open.render(target));
  };
  const load = async (target: string, first: boolean): Promise<Captured> => {
    let shown: RenderedPage | undefined;
    let page: PublicDocument;
    if (signedIn) {
      ({ page, shown } = await renderedDocument(show, target, true));
    } else {
      page = await read(target, AbortSignal.timeout(15_000), first ? undefined : new URL(target).origin).catch((cause: unknown) => {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`Could not capture the website: ${reason}. Choose a public page that opens without signing in.`, { cause });
      });
      if (!/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(page.contentType)) throw new Error("The reference URL must return an HTML page, not a file or API response.");
    }
    let parsed = parsePage(page);
    let styles = new Set<string>();
    let outline = pageOutline(parsed.body, parsed.base, styles, signedIn);
    if (!outline.hasContent && browser && !shown) {
      const headers = page.headers;
      ({ page, shown } = await renderedDocument(show, page.url, false));
      if (headers) page = { ...page, headers };
      parsed = parsePage(page);
      styles = new Set();
      outline = pageOutline(parsed.body, parsed.base, styles, false);
    }
    return { page, parsed, outline, styles, requests: shown?.requests ?? [], rendered: shown !== undefined };
  };

  try {
    const first = await load(address, true);
    const site = first.parsed.source.origin;
    const captured = [first];
    const taken = new Set([pageKey(first.parsed.source)]);
    const known = new Set([...taken, pageKey(new URL(address))]);
    const queue: string[] = [];
    const left: string[] = [];
    const perSection = Math.max(5, Math.ceil(maxPages / 4));
    let stopped = "";
    if (maxPages > 1) {
      const robots = await readRobots(read(`${site}/robots.txt`, AbortSignal.timeout(15_000), site));
      if (!robots) stopped = " robots.txt could not be read, so no other page was requested.";
      else {
        const enqueue = (url: URL | undefined): void => {
          if (!url || url.origin !== site || known.size >= MAX_FOUND) return;
          const key = pageKey(url);
          if (known.has(key)) return;
          known.add(key);
          if (!NOT_A_PAGE.test(url.pathname) && !ACTION_PATH.test(url.pathname) && robotsAllows(robots, url.pathname)) queue.push(key);
        };
        const follow = (item: Captured): void => {
          for (const node of elementsOf(item.parsed.body)) if (node.tagName === "a") enqueue(webLink(attr(node, "href"), item.parsed.base));
        };
        follow(first);
        for (const listed of await sitemapPages(site, robots, read)) enqueue(new URL(listed));
        const sections = new Map<string, number>();
        const deadline = performance.now() + (browser ? RENDER_CRAWL_MS : CRAWL_MS);
        while (queue.length && captured.length < maxPages && performance.now() < deadline) {
          const batch: string[] = [];
          while (queue.length && batch.length < Math.min(signedIn ? 1 : CRAWL_WIDTH, maxPages - captured.length)) {
            const next = queue.shift() ?? "";
            // A section such as /blog holds many pages built from one template; a few of them show the template.
            const parts = new URL(next).pathname.split("/").filter(Boolean);
            const section = parts.length > 1 ? parts[0] ?? "" : "";
            const count = sections.get(section) ?? 0;
            if (section && count >= perSection) left.push(next);
            else {
              sections.set(section, count + 1);
              batch.push(next);
            }
          }
          for (const result of await Promise.allSettled(batch.map(target => load(target, false)))) {
            if (result.status !== "fulfilled" || !result.value.outline.hasContent || result.value.parsed.source.origin !== site) continue;
            const key = pageKey(result.value.parsed.source);
            if (taken.has(key)) continue;
            taken.add(key);
            captured.push(result.value);
            follow(result.value);
          }
        }
        if (queue.length) stopped = captured.length >= maxPages ? "" : " The crawl ran out of time.";
        left.push(...queue);
      }
    }

    const { source, base, head } = first.parsed;
    const styles = first.styles;
    const sheets = new Set<string>();
    for (const node of head?.childNodes ?? []) {
      if (!("tagName" in node)) continue;
      if (node.tagName === "style" && styles.size < MAX_STYLE_RULES) sampleStyles(textOf(node), styles);
      if (node.tagName !== "link" || sheets.size >= MAX_STYLESHEETS || !attr(node, "rel").toLowerCase().split(/\s+/).includes("stylesheet")) continue;
      const url = webLink(attr(node, "href"), base);
      if (url?.origin === source.origin) sheets.add(url.href);
    }
    const sheetSignal = AbortSignal.timeout(15_000);
    const [linked, evidence] = await Promise.all([
      styles.size < MAX_STYLE_RULES ? Promise.allSettled([...sheets].map(url => read(url, sheetSignal, source.origin))) : [],
      backendEvidence(first.page, captured.map(item => ({ base: item.parsed.base, roots: item.parsed.head ? [item.parsed.head, item.parsed.body] : [item.parsed.body] })), read, captured.flatMap(item => item.requests)),
    ]);
    if (!first.outline.hasContent && !evidence.sources.length) {
      throw new Error(first.rendered ? "The rendered page showed no usable content. Check that this address opens a screen in a browser." : NO_CONTENT);
    }
    let missingStyles = 0;
    for (const result of linked) {
      if (result.status === "fulfilled" && /^text\/css(?:\s*;|$)/i.test(result.value.contentType)) sampleStyles(result.value.text, styles);
      else missingStyles++;
    }

    const titleOf = (item: Captured): string => compact(masked(item.parsed.title, signedIn), 180);
    const pathOf = (item: Captured): string => signedIn ? routeTemplate(item.parsed.source.pathname) : item.parsed.source.pathname;
    const crawled = maxPages > 1;
    const summary = !crawled ? "Captured the one page given."
      : `Captured ${captured.length} ${captured.length === 1 ? "page" : "pages"} by following the sitemap and same-site links (limit ${maxPages} pages, at most ${perSection} from one section).`
        + (left.length ? ` ${left.length} more ${left.length === 1 ? "was" : "were"} found but not captured.` : "") + stopped;
    const files: ReferenceFile[] = evidence.sources.map(file => ({ path: `source/${file.path}`, text: file.text }));
    const structure: string[] = [];
    if (!crawled) {
      structure.push(...(first.outline.hasContent ? first.outline.lines : ["The page builds its screens in the browser, so no rendered layout was captured. Take layout, copy and behavior from the recovered source below."]));
    } else {
      const budget = Math.min(MAX_OUTLINE, Math.max(1_500, Math.floor(PAGES_CHARS / captured.length)));
      const names = new Set<string>();
      for (const item of captured) {
        const file = pageFile(item.parsed.source, names);
        const title = titleOf(item);
        files.push({ path: file, text: [`# ${title || pathOf(item)}`, "", `    Source: ${compact(item.page.url, 1000)}`, "", ...item.outline.lines, ""].join("\n") });
        structure.push("", `### ${pathOf(item)}${title ? ` — ${title}` : ""}`);
        let used = 0;
        const kept = item.outline.lines.filter(line => (used += line.length + 1) <= budget);
        structure.push(...kept, ...(kept.length < item.outline.lines.length ? [`    [Cut here to fit ${captured.length} pages. The full outline is in ${SITE_REFERENCE_DIR}/${file}.]`] : []));
        if (!item.outline.hasContent) structure.push("The page builds its screens in the browser, so no rendered layout was captured. Take layout, copy and behavior from the recovered source below.");
      }
    }
    const capture = !first.rendered ? "static HTML"
      : signedIn ? "rendered in a Browserbase browser with your saved sign-in; emails and long numbers are masked"
      : "rendered in a Browserbase browser, because the page builds its screens with JavaScript";
    const title = titleOf(first);
    const reference = [
      "# Website reference", "", `    Source: ${compact(first.page.url, 1000)}`, ...(title ? [`    Title: ${title}`] : []), `    Capture: ${capture}`,
      ...(crawled ? [
        `    Pages: ${summary}`, "", "## Site map",
        ...captured.map(item => `    ${pathOf(item)}${titleOf(item) ? `  ${titleOf(item)}` : ""}`),
        ...left.slice(0, 150).map(address => `    ${new URL(address).pathname}  (found, not captured)`),
        ...(left.length > 150 ? [`    (${left.length - 150} more found, not captured)`] : []),
      ] : []),
      "", "## Page structure, text and controls", ...structure,
      "", "## Sampled style declarations", ...[...styles].map(style => `    ${style}`),
      ...(!styles.size ? ["No style declarations captured."] : []), ...(missingStyles ? ["Some linked stylesheets were unavailable."] : []), "",
      ...evidence.lines, "",
      ...sourceDigest(evidence.sources, evidence.maps), ...(evidence.sources.length ? [""] : []),
    ].join("\n");
    return { reference, files, summary };
  } finally {
    await renderer?.then(open => open.close(), () => undefined);
  }
}

/** A Browserbase renderer when its keys are set. A signed-in run also needs the sign-in the user saved for that site. */
async function pageBrowser(address: string, signedIn: boolean, env: NodeJS.ProcessEnv): Promise<PageBrowser | undefined> {
  const access = browserbaseAccess(env);
  const { origin, hostname } = new URL(address);
  const signIn = signedIn ? await signInFor(origin, env) : undefined;
  if (signedIn && (!access || !signIn)) {
    throw new Error(`Signed-in capture needs the Browserbase API key and project ID and a saved sign-in for ${origin}. In the dashboard, open Mimic a website and use “Sign in for capture”.`);
  }
  if (!access) return undefined;
  return { always: signIn !== undefined, open: pages => openRenderer(access, { domain: hostname, pages, ...(signIn ? { contextId: signIn.contextId } : {}) }) };
}

type Capture = (address: string, browser: PageBrowser | undefined, pages: number) => Promise<WebsiteCapture>;
const capturePublic: Capture = (address, browser, pages) => captureWebsiteReference(address, fetchPublicDocument, browser, pages);

/** The reference a run starts with: the first page only, so the run folder exists within seconds. */
export async function prepareWebsiteReference(
  settings: Pick<Settings, "mimicUrl" | "mimicGuide" | "mimicSignedIn">, projectDir: string, capture: Capture = capturePublic, env: NodeJS.ProcessEnv = process.env,
): Promise<WebsiteCapture | undefined> {
  // Validate local evidence before fetching anything or creating a run folder.
  const guide = settings.mimicGuide === undefined ? undefined : await readMimicGuide(projectDir, settings.mimicGuide);
  if (!settings.mimicUrl) return guide === undefined ? undefined : { reference: `# Website reference\n\n${guide}`, files: [], summary: "Used the walkthrough only." };
  const page = await capture(settings.mimicUrl, await pageBrowser(settings.mimicUrl, settings.mimicSignedIn === true, env), 1);
  return guide === undefined ? page : { ...page, reference: `${page.reference.trimEnd()}\n\n${guide}` };
}

/**
 * The whole-site reference that replaces the first-page one once the run folder exists. The walkthrough saved with
 * the run is carried over word for word, so editing or removing the project file later changes nothing.
 */
export async function crawlWebsiteReference(
  settings: Pick<Settings, "mimicUrl" | "mimicSignedIn" | "mimicPages">, saved: string, capture: Capture = capturePublic, env: NodeJS.ProcessEnv = process.env,
): Promise<WebsiteCapture> {
  if (!settings.mimicUrl) throw new Error("This run has no website to crawl.");
  const site = await capture(settings.mimicUrl, await pageBrowser(settings.mimicUrl, settings.mimicSignedIn === true, env), settings.mimicPages ?? DEFAULT_MIMIC_PAGES);
  const guide = saved.indexOf(`\n${GUIDE_HEADING}`);
  return guide === -1 ? site : { ...site, reference: `${site.reference.trimEnd()}\n${saved.slice(guide)}` };
}
