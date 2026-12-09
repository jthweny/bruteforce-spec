import { parse } from "parse5";
import { parse as parseYaml } from "yaml";
import { field } from "./backends/process.ts";
import { attr, compact, deepText, elementsOf, textOf, webLink, type Element } from "./html-text.ts";
import { FIELD_NAME as NAME, jsonShape, routeTemplate } from "./json-shape.ts";
import { hasCredentialMaterial } from "./mimic-guide.ts";
import type { RenderedRequest } from "./site-mapping/browserbase.ts";
import { addRecovered, inlineSourceMap, MAX_SOURCE_MAP_BYTES, recoverSources, sourceMapReference, type RecoveredFile } from "./source-maps.ts";
import { ACTION_PATH, readRobots, robotsAllows, type Robots } from "./robots.ts";
import type { PublicDocument } from "./web-tools.ts";

export type ReadPublic = (url: string, signal?: AbortSignal, requiredOrigin?: string, maxBytes?: number) => Promise<PublicDocument>;
export type BackendEvidence = { lines: string[]; sources: RecoveredFile[]; maps: number };
/** One captured page's elements and the address its relative links resolve against. */
export type PageDom = { base: URL; roots: readonly Element[] };
type ScriptFindings = { routes: Map<string, Set<string>>; operations: Set<string>; apiFiles: Set<string> };

const MAX_FORMS = 8;
const MAX_FIELDS = 16;
const MAX_SCRIPTS = 8;
const MAX_SCRIPT_CHARS = 1_500_000;
const MAX_MAPS = 8;
const MAX_ROUTES = 100;
const MAX_API_FILES = 4;
const MAX_OPERATIONS = 60;
const MAX_API_CHARS = 8_000;
const MAX_DOC_PAGES = 3;
const MAX_DOC_LINES = 40;
const MAX_PROBES = 4;
const WELL_KNOWN_API_FILES = ["/openapi.json", "/swagger.json", "/api/openapi.json"];
const VALUE_RULES = ["minlength", "maxlength", "min", "max", "step", "pattern", "accept"];
const HEADER_HINTS = ["server", "x-powered-by", "x-generator", "via", "www-authenticate", "access-control-allow-origin", "x-ratelimit-limit", "ratelimit-policy"];
const API_METHODS = ["get", "post", "put", "patch", "delete"];
const API_FILE = /(?:openapi|swagger|api-docs)[\w.-]*\.(?:json|ya?ml)$|\/api-docs$/i;
const API_FILE_LINK = /["'(=]\s*([^"'()\s<>]{1,300}(?:openapi|swagger|api-docs)[\w.-]*\.(?:json|ya?ml))/gi;
const SOURCE_CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|graphql|gql)$/i;
const DOCS_PATH = /(?:^|[\/._-])(?:api|docs?|documentation|developers?|reference|swagger|redoc|graphql)(?:[\/._-]|$)/i;
const DOCS_HOST = /^(?:docs?|developers?|api)\./i;
const API_PATH = /(?:^|\/)(?:apis?|graphql|gql|rest|rpc|trpc|ajax|auth|oauth2?|wp-json|_api|webhooks?|v\d{1,2})(?:\/|$)|\.(?:php|aspx?|jsp|do)$/i;
const API_HOST = /^(?:apis?|graphql|gateway|backend|rest|ws)[.-]/i;
const ASSET = /\.(?:m?js|css|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|eot|mp[34]|webm|pdf|html?|txt|xml|wasm)$/i;
const ENDPOINT = /\b(?:GET|POST|PUT|PATCH|DELETE)\s*(?:https?:\/\/[\w.-]+)?\/[\w\-./{}:<>]*/g;
const HOLE = /\$\{[^}"'`]{1,40}\}/.source;
const SEGMENT = `(?:[A-Za-z0-9_.~%:@-]+|${HOLE}|\\{[A-Za-z_]\\w{0,30}\\})`;
const ORIGIN = /(?:https?|wss?):\/\/[A-Za-z0-9.-]+(?::\d+)?/.source;
/** A quoted route in script text: an optional `${base}`, an optional origin, then one to ten path segments. */
const ROUTE = new RegExp(`(["'\`])((?:${HOLE})?(?:${ORIGIN})?(?:/${SEGMENT}){1,10}/?)(?:\\?[^"'\`\\s]{0,120})?\\1`, "g");
const LEADING_HOLE = new RegExp(`^${HOLE}`);
const ANY_HOLE = new RegExp(HOLE, "g");

/** One line of third-party text, or nothing when it looks like a credential. */
const clean = (text: string, limit: number): string => {
  const line = compact(text, limit);
  return hasCredentialMaterial(line) ? "" : line;
};
const scalar = (value: unknown): string => typeof value === "string" || typeof value === "number" ? String(value) : "";
const entries = (value: unknown): [string, unknown][] => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const safeName = (name: string): string => NAME.test(name) ? name : "<name>";
const section = (title: string, lines: readonly string[]): string[] => lines.length ? ["", `### ${title}`, ...lines.map(line => `    ${line}`)] : [];

/** Field names and constraints only; submitted and prefilled values never leave the page. */
function describeForm(form: Element, base: URL, source: URL): string {
  const target = webLink(attr(form, "action"), base) ?? source;
  const fields = new Map<string, string>();
  for (const control of elementsOf(form)) {
    const name = attr(control, "name");
    const type = control.tagName === "input" ? attr(control, "type").toLowerCase() : control.tagName;
    const kind = /^[a-z-]{1,20}$/.test(type) ? type : "text";
    if (!["input", "select", "textarea"].includes(control.tagName) || !NAME.test(name) || fields.has(name) || /^(?:submit|button|reset|image)$/.test(kind)) continue;
    if (fields.size === MAX_FIELDS) {
      fields.set("", "more fields not shown");
      break;
    }
    const rules = [kind, ...["required", "multiple"].filter(flag => control.attrs.some(item => item.name === flag))];
    for (const rule of VALUE_RULES) {
      const value = clean(attr(control, rule), 60);
      if (value) rules.push(`${rule}=${value}`);
    }
    fields.set(name, `${name} (${rules.join(", ")})`);
  }
  const method = /^post$/i.test(attr(form, "method")) ? "POST" : "GET";
  const upload = /multipart/i.test(attr(form, "enctype")) ? " multipart" : "";
  const where = target.origin === source.origin ? target.pathname : target.origin + target.pathname;
  return `observed ${method}${upload} ${compact(where, 200)}: ${[...fields.values()].join("; ") || "no named fields"}`;
}

/** Stack and session hints from the page response. Cookies contribute their names and flags, never their values. */
function headerHints(headers: PublicDocument["headers"]): string[] {
  if (!headers) return [];
  const one = (name: string): string => {
    const value = headers[name];
    return typeof value === "string" ? value : value?.join(", ") ?? "";
  };
  const lines: string[] = [];
  for (const name of HEADER_HINTS) {
    const value = clean(one(name), 120);
    if (value) lines.push(`observed header ${name}: ${value}`);
  }
  const cookies = headers["set-cookie"];
  for (const cookie of (typeof cookies === "string" ? [cookies] : cookies ?? []).slice(0, 8)) {
    const name = cookie.split("=", 1)[0]?.trim() ?? "";
    const flags = cookie.split(";").slice(1).map(part => part.trim()).filter(part => /^(?:httponly|secure|samesite=\w+)$/i.test(part));
    if (/^[\w.-]{1,64}$/.test(name)) lines.push(`observed cookie ${name}${flags.length ? ` (${flags.join("; ")})` : ""}`);
  }
  const connect = /(?:^|;)\s*connect-src\s+([^;]+)/i.exec(one("content-security-policy"))?.[1] ?? "";
  const hosts = connect.split(/\s+/).filter(token => /^(?:(?:https?|wss?):\/\/)?(?:\*\.)?[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?$/i.test(token)).slice(0, 10);
  if (hosts.length) lines.push(`giveaway CSP connect-src hosts: ${hosts.join(", ")}`);
  return lines;
}

/** Route literals, their nearby HTTP method and GraphQL operation names. No other script text is kept. */
function scanScript(text: string, source: URL, found: ScriptFindings): void {
  const sample = text.slice(0, MAX_SCRIPT_CHARS);
  for (const match of sample.matchAll(ROUTE)) {
    if (found.routes.size >= MAX_ROUTES) break;
    const raw = (match[2] ?? "").replace(LEADING_HOLE, "");
    const origin = /^[a-z]+:\/\/[^/]+/i.exec(raw)?.[0] ?? "";
    const local = !origin || origin.toLowerCase() === source.origin;
    const path = raw.slice(origin.length).replace(ANY_HOLE, "{param}")
      .split("/").map(part => /^(?=.*\d)[A-Za-z0-9_-]{20,}$/.test(part) ? "{id}" : part).join("/");
    if (path.length > 160) continue;
    if (local && API_FILE.test(path)) {
      found.apiFiles.add(source.origin + path);
      continue;
    }
    if (ASSET.test(path) || !(API_PATH.test(path) || API_HOST.test(origin.replace(/^[a-z]+:\/\//i, "")))) continue;
    const start = match.index ?? 0;
    const call = /\.(get|post|put|patch|delete)\s*\(\s*$/i.exec(sample.slice(Math.max(0, start - 24), start))?.[1];
    const option = /\bmethod\s*:\s*["'`](get|post|put|patch|delete)["'`]/i.exec(sample.slice(start, start + match[0].length + 120).split(";", 1)[0] ?? "")?.[1];
    const route = local ? path : origin + path;
    const methods = found.routes.get(route) ?? new Set<string>();
    const method = call ?? option;
    if (method) methods.add(method.toUpperCase());
    found.routes.set(route, methods);
  }
  for (const match of sample.matchAll(/\b(query|mutation|subscription)\s+([A-Z]\w{2,60})\s*[({]/g)) {
    if (found.operations.size >= 30) break;
    found.operations.add(`${match[1]} ${match[2]}`);
  }
}

function resolveRef(api: unknown, value: unknown): unknown {
  const ref = field(value, "$ref");
  if (typeof ref !== "string" || !ref.startsWith("#/")) return value;
  let target = api;
  for (const part of ref.slice(2).split("/")) target = field(target, part.replace(/~1/g, "/").replace(/~0/g, "~"));
  return target;
}

/** Field names and declared types of a schema, two levels deep. */
function schemaShape(api: unknown, raw: unknown, depth = 0): string {
  const schema = resolveRef(api, raw);
  const type = field(schema, "type");
  const items = field(schema, "items");
  if (type === "array" || items !== undefined) return depth < 2 ? `[${schemaShape(api, items, depth + 1)}]` : "array";
  const properties = [schema, ...list(field(schema, "allOf"))].flatMap(part => entries(field(resolveRef(api, part), "properties")));
  if (properties.length) {
    if (depth >= 2) return "object";
    const shown = properties.slice(0, 16).map(([name, item]) => `${safeName(name)}: ${schemaShape(api, item, depth + 1)}`);
    return `{ ${shown.join(", ")}${properties.length > shown.length ? ", …" : ""} }`;
  }
  const format = field(schema, "format");
  return typeof format === "string" && /^[\w-]{1,24}$/.test(format) ? format : typeof type === "string" && /^[a-z]{1,12}$/.test(type) ? type : "unknown";
}

function parseApiDescription(file: PublicDocument): unknown {
  if (file.text.length > 1_000_000) return undefined;
  let api: unknown;
  try {
    api = /ya?ml/i.test(file.contentType) || /\.ya?ml$/i.test(new URL(file.url).pathname) ? parseYaml(file.text, { logLevel: "silent" }) : JSON.parse(file.text);
  } catch { return undefined; }
  const version = field(api, "openapi") ?? field(api, "swagger");
  return (typeof version === "string" || typeof version === "number") && entries(field(api, "paths")).length ? api : undefined;
}

/** One line per documented operation: parameters, body fields and response fields, without example values. */
function describeApi(api: unknown): string[] {
  const lines: string[] = [];
  const title = clean(`${scalar(field(field(api, "info"), "title"))} ${scalar(field(field(api, "info"), "version"))}`, 120);
  if (title) lines.push(`documented API: ${title}`);
  const base = clean(scalar(field(list(field(api, "servers"))[0], "url")) || scalar(field(api, "basePath")), 160);
  if (base) lines.push(`documented base URL: ${base}`);
  for (const [name, scheme] of entries(field(field(api, "components"), "securitySchemes") ?? field(api, "securityDefinitions")).slice(0, 6)) {
    const detail = clean(["type", "scheme", "in", "name"].map(key => scalar(field(scheme, key))).filter(Boolean).join(" "), 100);
    if (detail) lines.push(`documented auth ${safeName(name)}: ${detail}`);
  }
  let total = 0;
  let shown = 0;
  let size = 0;
  for (const [path, item] of entries(field(api, "paths"))) {
    for (const method of API_METHODS) {
      const operation = field(item, method);
      if (!operation || typeof operation !== "object") continue;
      total++;
      if (shown >= MAX_OPERATIONS || size > MAX_API_CHARS) continue;
      const parts = [`documented ${method.toUpperCase()} ${compact(path, 160)}`];
      const summary = clean(scalar(field(operation, "summary")) || scalar(field(operation, "description")), 100);
      if (summary) parts.push(`— ${summary}`);
      const parameters = [...list(field(item, "parameters")), ...list(field(operation, "parameters"))].map(entry => resolveRef(api, entry));
      const inputs = parameters.filter(entry => field(entry, "in") !== "body").slice(0, 12)
        .map(entry => `${safeName(scalar(field(entry, "in")))} ${safeName(scalar(field(entry, "name")))}${field(entry, "required") === true ? "*" : ""}`);
      if (inputs.length) parts.push(`params: ${inputs.join(", ")}`);
      const body = field(entries(field(resolveRef(api, field(operation, "requestBody")), "content"))[0]?.[1], "schema")
        ?? field(parameters.find(entry => field(entry, "in") === "body"), "schema");
      if (body !== undefined) parts.push(`body: ${compact(schemaShape(api, body), 300)}`);
      const responses = entries(field(operation, "responses")).slice(0, 8).map(([code, raw]) => {
        const response = resolveRef(api, raw);
        const schema = field(entries(field(response, "content"))[0]?.[1], "schema") ?? field(response, "schema");
        return `${/^\w{1,7}$/.test(code) ? code : "?"}${schema === undefined ? "" : ` ${compact(schemaShape(api, schema), 300)}`}`;
      });
      if (responses.length) parts.push(`responses: ${responses.join("; ")}`);
      const line = parts.join(" ");
      lines.push(line);
      size += line.length;
      shown++;
    }
  }
  if (total > shown) lines.push(`(${total - shown} more documented operations not shown)`);
  return lines;
}

/** Headings, endpoint lines and the shapes of JSON examples from a documentation page. */
function docsOutline(html: string): string[] {
  const lines = new Set<string>();
  const add = (line: string): void => { if (line) lines.add(line.replace(/^(GET|POST|PUT|PATCH|DELETE)\s*(?=[/h])/, "$1 ")); };
  for (const top of parse(html).childNodes) {
    if (!("tagName" in top)) continue;
    for (const node of elementsOf(top, 5_000)) {
      if (lines.size >= MAX_DOC_LINES) return [...lines];
      const tag = node.tagName;
      if (/^h[1-4]$/.test(tag)) add(clean(deepText(node, 400), 120));
      else if (tag === "pre") {
        const body = deepText(node).trim();
        const example = /^[[{]/.test(body) ? jsonShape(body) : "";
        if (example) add(`example shape ${compact(example, 300)}`);
        else for (const match of body.matchAll(ENDPOINT)) add(clean(match[0], 160));
      } else if (/^(?:code|tr|li|p|dt|summary)$/.test(tag)) {
        for (const match of deepText(node, 2_000).matchAll(ENDPOINT)) add(clean(match[0], 160));
      }
    }
  }
  return [...lines];
}

/** Hosts of one site, such as www.example.com and static.example.com. A heuristic, not the public suffix list. */
const siteOf = (host: string): string => {
  const labels = host.toLowerCase().split(".");
  const countryCode = labels.length > 2 && labels.at(-1)?.length === 2 && (labels.at(-2)?.length ?? 9) <= 3;
  return labels.slice(countryCode ? -3 : -2).join(".");
};

/**
 * What a site gives away about the server behind it: its forms, response headers, routes named in its scripts,
 * the original source its source maps carry, robots.txt, a published API description, linked documentation, the
 * field shapes of a few public GET endpoints and the requests rendered pages made. `page` is the first captured
 * page; `documents` holds every captured page. Every request here is a GET without credentials. Requests the
 * pages themselves did not ask for follow that host's robots.txt and skip paths that name an action. Values are
 * dropped; names, types and paths remain.
 */
export async function backendEvidence(
  page: PublicDocument, documents: readonly PageDom[], read: ReadPublic, rendered: readonly RenderedRequest[] = [],
): Promise<BackendEvidence> {
  const source = new URL(page.url);
  const crawled = documents.length > 1;
  const maxScripts = crawled ? 3 * MAX_SCRIPTS : MAX_SCRIPTS;
  const maxForms = crawled ? 3 * MAX_FORMS : MAX_FORMS;
  const signal = AbortSignal.timeout(crawled ? 45_000 : 25_000);
  // A redirect must stay on the origin that was asked for.
  const get = (address: string, maxBytes?: number) => read(address, signal, new URL(address).origin, maxBytes);
  const settle = (urls: readonly string[]) => Promise.allSettled(urls.map(url => get(url)));
  const robots = new Map<string, Promise<Robots | undefined>>();
  const robotsFor = (origin: string): Promise<Robots | undefined> => {
    let rules = robots.get(origin);
    if (!rules) {
      rules = readRobots(get(`${origin}/robots.txt`));
      robots.set(origin, rules);
    }
    return rules;
  };
  /** The first `limit` addresses the page did not request itself that their host's robots.txt lets a crawler read. */
  const crawlable = async (addresses: Iterable<string>, limit: number): Promise<string[]> => {
    const kept: string[] = [];
    for (const address of addresses) {
      if (kept.length >= limit) break;
      const url = new URL(address);
      const rules = ACTION_PATH.test(url.pathname) ? undefined : await robotsFor(url.origin);
      if (rules && robotsAllows(rules, url.pathname)) kept.push(address);
    }
    return kept;
  };

  const forms = new Set<string>();
  const hints = headerHints(page.headers);
  const hosts = new Set<string>();
  const scripts = new Set<string>();
  const docs = new Set<string>();
  const otherDocs = new Set<string>();
  const found: ScriptFindings = { routes: new Map(), operations: new Set(), apiFiles: new Set() };
  for (const { base, roots } of documents) for (const node of roots.flatMap(root => elementsOf(root))) {
    const tag = node.tagName;
    if (tag === "form") {
      if (forms.size < maxForms) forms.add(describeForm(node, base, source));
    } else if (tag === "meta") {
      const name = attr(node, "name").toLowerCase();
      const generator = name === "generator" ? clean(attr(node, "content"), 80) : "";
      if (generator) hints.push(`giveaway generator: ${generator}`);
      else if (name.includes("csrf") && NAME.test(name)) hints.push(`giveaway CSRF token meta tag: ${name}`);
    } else if (tag === "script") {
      const url = webLink(attr(node, "src"), base);
      if (!url) {
        if (!/json/i.test(attr(node, "type"))) scanScript(textOf(node), source, found);
      } else if (siteOf(url.hostname) !== siteOf(source.hostname)) hosts.add(url.host);
      else if (scripts.size < maxScripts) scripts.add(url.href);
    } else if (tag === "link") {
      const url = /\b(?:preconnect|dns-prefetch)\b/i.test(attr(node, "rel")) ? webLink(attr(node, "href"), base) : undefined;
      if (url && url.origin !== source.origin) hosts.add(url.host);
    } else if (tag === "a") {
      const url = webLink(attr(node, "href"), base);
      if (!url) continue;
      const address = url.origin + url.pathname;
      if (url.origin !== source.origin) {
        if (DOCS_HOST.test(url.hostname) || DOCS_PATH.test(url.pathname)) otherDocs.add(address);
      } else if (API_FILE.test(url.pathname)) found.apiFiles.add(address);
      else if (DOCS_PATH.test(url.pathname) && url.pathname !== source.pathname) docs.add(address);
    }
  }

  void robotsFor(source.origin);
  const sources = new Map<string, string>();
  const referenced: string[] = [];
  const guessed: string[] = [];
  let maps = 0;
  const recover = (mapText: string): void => {
    const files = recoverSources(mapText);
    if (!files.length) return;
    maps++;
    addRecovered(sources, files);
  };
  for (const result of await settle([...scripts])) {
    if (result.status !== "fulfilled" || !/(?:java|ecma)script/i.test(result.value.contentType)) continue;
    const script = result.value;
    scanScript(script.text, source, found);
    const location = new URL(script.url);
    const reference = sourceMapReference(script);
    const inline = reference ? inlineSourceMap(reference) : undefined;
    if (inline) recover(inline);
    else if (!reference) guessed.push(`${location.origin}${location.pathname}.map`);
    else {
      const url = webLink(reference, location);
      if (url) referenced.push(url.href);
    }
  }
  // A map the script names is part of the page, like its stylesheets. A guessed `.map` path is a crawler request.
  const mapUrls = [...new Set([...referenced, ...await crawlable(guessed, MAX_MAPS)])].slice(0, MAX_MAPS);
  for (const result of await Promise.allSettled(mapUrls.map(url => get(url, MAX_SOURCE_MAP_BYTES)))) {
    if (result.status === "fulfilled") recover(result.value.text);
  }
  let scanned = 0;
  for (const [path, text] of sources) {
    if (scanned > 2 * MAX_SCRIPT_CHARS || !SOURCE_CODE.test(path)) continue;
    scanned += text.length;
    scanScript(text, source, found);
  }

  const firstApi = (urls: readonly string[], results: readonly PromiseSettledResult<PublicDocument>[]): string[] => {
    for (const [index, result] of results.entries()) {
      const described = result.status === "fulfilled" ? parseApiDescription(result.value) : undefined;
      if (described !== undefined) return [`documented source: ${urls[index]}`, ...describeApi(described)];
    }
    return [];
  };
  const apiUrls = await crawlable(new Set([...found.apiFiles, ...WELL_KNOWN_API_FILES.map(path => source.origin + path)]), MAX_API_FILES);
  const docUrls = await crawlable(new Set([...docs, ...otherDocs]), MAX_DOC_PAGES);
  const probes = await crawlable([...found.routes].filter(([route, methods]) => route.startsWith("/") && !/[{:$*@%]/.test(route) && (!methods.size || methods.has("GET")))
    .map(([route]) => source.origin + route), MAX_PROBES);
  const [apiFiles, docPages, answers] = await Promise.all([
    settle(apiUrls),
    // Documentation often redirects to the host that serves it, so these may leave the linked origin.
    Promise.allSettled(docUrls.map(url => read(url, signal))),
    settle(probes),
  ]);

  let api = firstApi(apiUrls, apiFiles);
  if (!api.length) {
    const linked = new Set<string>();
    for (const result of docPages) {
      if (result.status !== "fulfilled") continue;
      for (const match of result.value.text.slice(0, 500_000).matchAll(API_FILE_LINK)) {
        const url = webLink(match[1] ?? "", new URL(result.value.url));
        if (url) linked.add(url.origin + url.pathname);
      }
    }
    const linkedUrls = await crawlable(linked, 2);
    api = firstApi(linkedUrls, await settle(linkedUrls));
  }
  const documentation = docPages.flatMap((result, index) => result.status === "fulfilled" && /html/i.test(result.value.contentType)
    ? [`documented page ${docUrls[index]}`, ...docsOutline(result.value.text).map(line => `  ${line}`)] : []);
  for (const address of [...docs, ...otherDocs].filter(item => !docUrls.includes(item)).slice(0, 4)) {
    documentation.push(`giveaway documentation link, not read: ${compact(address, 200)}`);
  }
  const observed = answers.flatMap((result, index) => {
    const route = new URL(probes[index] ?? source.href).pathname;
    if (result.status === "rejected") {
      const status = /HTTP (\d{3})/.exec(String(result.reason))?.[1];
      return status ? [`observed GET ${route} → HTTP ${status}`] : [];
    }
    const kind = compact(result.value.contentType.split(";", 1)[0] ?? "", 60);
    const shape = /json/i.test(kind) ? jsonShape(result.value.text) : "";
    return [`observed GET ${route} → OK ${kind}${shape ? `: ${compact(shape, 600)}` : ""}`];
  });
  const requests = new Map<string, string>();
  for (const item of rendered) {
    const url = URL.canParse(item.url) ? new URL(item.url) : undefined;
    if (!url || !/^https?:$/.test(url.protocol) || requests.size >= 40) continue;
    const route = compact((url.origin === source.origin ? "" : url.origin) + routeTemplate(url.pathname), 200);
    const key = `${item.method} ${route}${item.operation ? ` ${item.operation}` : ""}`;
    if (requests.has(key)) continue;
    requests.set(key, `observed ${item.method} ${route}${item.operation ? ` (GraphQL ${item.operation})` : ""}${item.requestShape ? ` body ${compact(item.requestShape, 300)}` : ""}`
      + ` → ${item.status} ${compact(item.contentType, 60)}${item.responseShape ? `: ${compact(item.responseShape, 600)}` : ""}`);
  }
  if (hosts.size) hints.push(`giveaway other hosts the page loads scripts from or connects to: ${[...hosts].slice(0, 12).join(", ")}`);
  const routes = [...found.routes].sort(([a], [b]) => a.localeCompare(b))
    .map(([route, methods]) => `giveaway ${route}${methods.size ? ` (${[...methods].sort().join(", ")})` : ""}`);
  for (const operation of found.operations) routes.push(`giveaway GraphQL ${operation}`);
  const siteRules = await robotsFor(source.origin);
  const rules = siteRules === undefined ? [] : [...siteRules.disallow.map(path => `Disallow ${path}`), ...siteRules.allow.map(path => `Allow ${path}`)]
    .map(rule => clean(rule.split("?", 1)[0] ?? "", 140)).filter(rule => / \/./.test(rule)).slice(0, 20).map(rule => `giveaway ${rule}`);

  const body = [
    ...section("Forms", [...forms]),
    ...section("Server, session and stack hints", [...new Set(hints)]),
    ...section("Routes named in page scripts and recovered source", routes),
    ...section("robots.txt paths", rules),
    ...section("Published API description", api),
    ...section("Documentation", documentation),
    ...section("Public GET responses", observed),
    ...section("Requests the rendered page made", [...requests.values()]),
  ];
  return {
    lines: [
      "## Backend evidence", "",
      body.length
        ? "Read-only evidence with values removed. documented = a published API description or documentation page; observed = the page, its response headers, a public GET or a request the rendered page made; giveaway = a hint in scripts, recovered source, markup or robots.txt."
        : "No backend evidence was found on the page.",
      ...body,
    ],
    sources: [...sources].map(([path, text]) => ({ path, text })),
    maps,
  };
}
