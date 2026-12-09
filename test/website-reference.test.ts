import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeBuildToolCall } from "../src/build-tools.ts";
import { mimicUrlProblem } from "../src/mimic-url.ts";
import { parseRobots, robotsAllows } from "../src/robots.ts";
import { createRun } from "../src/run.ts";
import { validateSettings } from "../src/settings.ts";
import type { RenderedPage } from "../src/site-mapping/browserbase.ts";
import { Cdp } from "../src/site-mapping/cdp.ts";
import { fetchPublicDocument, type PublicDocument } from "../src/web-tools.ts";
import { captureWebsiteReference, crawlWebsiteReference, prepareWebsiteReference, type PageBrowser } from "../src/website-reference.ts";
import { testSettings } from "./helpers.ts";

const address = "https://gallery.example/exhibits";
type Reply = { contentType: string; text: string };

/** A site made of canned replies keyed by full URL or by path on the reference origin; anything else is a 404. */
const site = (page: string, files: Record<string, Reply>, visits: string[], pageExtras: Partial<PublicDocument> = {}) =>
  async (url: string, _signal?: AbortSignal, origin?: string): Promise<PublicDocument> => {
    if (url === address) return { url, contentType: "text/html", text: page, ...pageExtras };
    expect(origin === undefined || origin === new URL(url).origin).toBe(true);
    const at = new URL(url);
    visits.push(at.origin === "https://gallery.example" ? at.pathname : url);
    const file = files[url] ?? (at.origin === "https://gallery.example" ? files[at.pathname] : undefined);
    if (!file) throw new Error("web_fetch HTTP 404");
    return { url, ...file };
  };

/** A remote browser double: one session per capture, counted so a crawl can be shown to reuse and close it. */
const browserOf = (always: boolean, render: (url: string) => Promise<RenderedPage>, counts = { opened: 0, closed: 0 }): PageBrowser => ({
  always,
  open: async () => {
    counts.opened++;
    return { render, close: async () => { counts.closed++; } };
  },
});

test("captures landmarks, controls, text and same-origin design evidence without following the controls", async () => {
  const html = `<title>Gallery &amp; gardens</title><link rel="stylesheet" href="/gallery.css"><link rel="stylesheet" href="https://cdn.example/theme.css">
    <script src="/script.js"></script><main><h1>Spring collection</h1><img alt="Terracotta bowl" src="/images/bowl.jpg">
    <nav><a href="/visit?session=discard-this">Visit us</a></nav><button aria-label="Open menu">Menu</button>
    <span hidden>Staff preview</span><template>Unpublished</template><style>.card { border-radius: 12px }</style>
    <form action="/book"><input type="text" placeholder="Name" value="Private name"><input type="hidden" value="Private key"></form>
    <textarea>Private message</textarea><script>privateScriptSource()</script><p style="color: navy">Doors open at nine.</p></main>`;
  const visits: string[] = [];
  const { reference, files: saved } = await captureWebsiteReference(address, async (url, _signal, origin) => {
    visits.push(url);
    if (url === address) return { url, contentType: "text/html; charset=utf-8", text: html };
    expect(origin).toBe("https://gallery.example");
    return { url, contentType: "text/css", text: "@media (min-width: 720px) { main { display: grid; gap: 16px; background: url(omit.png); } }" };
  });
  expect(visits).toContain("https://gallery.example/gallery.css");
  expect(visits.every(url => new URL(url).origin === "https://gallery.example")).toBe(true);
  expect(visits.some(url => /\/(?:book|visit)\b/.test(url))).toBe(false);
  expect(saved).toEqual([]);
  for (const observed of ["(min-width: 720px)", "Capture: static HTML", "Gallery & gardens", "Spring collection", "Terracotta bowl", "https://gallery.example/visit", "Open menu", "Doors open at nine.", "display: grid", "gap: 16px", "border-radius: 12px", "color: navy"]) expect(reference).toContain(observed);
  for (const excluded of ["Staff preview", "Unpublished", "Private name", "Private key", "Private message", "privateScriptSource", "discard-this", "omit.png", "Recovered client source"]) expect(reference).not.toContain(excluded);
});

test("rejects local and invalid references before any read and refuses off-origin stylesheet redirects", async () => {
  let requested = false;
  for (const value of ["", "gallery.example", "file:///page.html", "http://localhost/", "http://127.1/", "http://10.2.3.4/", "https://[::1]/", "http://a.internal/", "https://user:password@gallery.example/", "https://gallery.example:8080/"]) {
    expect(mimicUrlProblem(value)).toBeTruthy();
    await expect(captureWebsiteReference(value, async () => { requested = true; throw new Error("unexpected read"); })).rejects.toThrow(mimicUrlProblem(value));
  }
  expect(requested).toBe(false);
  await expect(fetchPublicDocument("https://cdn.example/styles.css", undefined, "https://gallery.example")).rejects.toThrow("outside the reference website");
});

test("non-HTML and script-only pages without source maps or a browser cannot create a misleading or partial run", async () => {
  const settings = await testSettings({ mimicUrl: address });
  try {
    for (const [contentType, text, error] of [
      ["application/json", "{}", "HTML page"], ["text/html", "<title>Portal</title><div id='root'></div><script src='/app.js'></script>", "no usable public content"],
    ] as const) {
      await expect(createRun([], settings, new Date(), settings.out, (config, root) =>
        prepareWebsiteReference(config, root, url => captureWebsiteReference(url, async () => ({ url, contentType, text })), {}),
      )).rejects.toThrow(error);
    }
    expect(await readdir(settings.out)).toEqual([]);
  } finally { await rm(settings.out, { recursive: true, force: true }); }
});

test("a long page and an unavailable stylesheet still yield a bounded, labelled reference", async () => {
  const { reference } = await captureWebsiteReference(address, async url => {
    if (url !== address) throw new Error("unavailable");
    return { url, contentType: "text/html", text: `<link rel="stylesheet" href="/missing.css"><main>${"<h2>Public exhibit catalogue</h2>".repeat(2000)}</main>` };
  });
  expect(reference).toContain("Public exhibit catalogue");
  expect(reference).toContain("[Page outline truncated]");
  expect(reference).toContain("Some linked stylesheets were unavailable.");
  expect(reference.length).toBeLessThan(24_000);
});

test("backend evidence covers forms, headers, script routes, recovered source, robots.txt, a published API, docs and public GET shapes without any values", async () => {
  const html = `<title>Gallery</title><meta name="generator" content="GalleryKit 3"><script src="/app.js"></script><script src="https://js.payments.example/v3"></script>
    <main><h1>Book a visit</h1><a href="/docs/api">API docs</a>
    <form method="post" action="/book?ref=discard"><input name="visitor" required maxlength="80" value="Private name">
    <input type="hidden" name="csrf_token" value="Private key"><input type="password" name="pin"><button>Book</button></form></main>`;
  const booking = { type: "object", properties: { id: { type: "string", format: "uuid" }, visitor: { type: "string", example: "Private visitor" } } };
  const bookingRef = { content: { "application/json": { schema: { $ref: "#/components/schemas/Booking" } } } };
  const files: Record<string, Reply> = {
    "/app.js": { contentType: "text/javascript", text: 'fetch("/api/exhibits");fetch(`/api/bookings/${id}`,{method:"DELETE"});client.post("/api/bookings",b);fetch("/api/admin/purge");fetch("/api/private");gql`mutation CreateBooking($a: A!) { x }`\n//# sourceMappingURL=app.js.map' },
    "/app.js.map": { contentType: "application/octet-stream", text: JSON.stringify({
      version: 3,
      sources: ["webpack://gallery/./src/api/tickets.ts", "webpack://gallery/./node_modules/react/index.js", "webpack://gallery/webpack/bootstrap", "webpack://gallery/./src/logo.png"],
      sourcesContent: ['const key = "sk_live_abcdefghijklmnop1234";\nexport const loadTickets = () => fetch("/api/tickets");\n', "module.exports = react;", "runtime();", "binary"],
    }) },
    "/robots.txt": { contentType: "text/plain", text: "User-agent: *\nDisallow: /api/private\nDisallow: /staff/\n" },
    "/openapi.json": { contentType: "application/json", text: JSON.stringify({
      openapi: "3.0.0", info: { title: "Gallery API", version: "1" },
      components: { schemas: { Booking: booking }, securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } } },
      paths: { "/api/bookings": { post: { summary: "Create a booking", requestBody: bookingRef, responses: { 201: bookingRef, 422: {} } } } },
    }) },
    "/docs/api": { contentType: "text/html", text: '<h2>Bookings</h2><h3>Authorization: Bearer abcdefghijklmnop</h3><table><tr><td>GET</td><td>/api/bookings/{id}</td></tr></table><pre>{"id":"7","visitor":"Private visitor"}</pre>' },
    "/api/exhibits": { contentType: "application/json", text: JSON.stringify({ items: [{ id: 7, title: "Private title", opens_at: "2026-01-02T09:00:00Z", curator: "curator@gallery.example" }], total: 1 }) },
  };
  const visits: string[] = [];
  const { reference, files: saved } = await captureWebsiteReference(address, site(html, files, visits, {
    headers: { server: "galleryd", "set-cookie": ["sid=private-session-value; HttpOnly; SameSite=Lax"] },
  }));
  // Not requested: the form target, routes that write or name an action, the robots-disallowed route and other sites' scripts.
  expect(visits.sort()).toEqual(["/api/exhibits", "/api/openapi.json", "/api/tickets", "/app.js", "/app.js.map", "/docs/api", "/openapi.json", "/robots.txt", "/swagger.json"]);
  const sources = saved.filter(file => file.path.startsWith("source/"));
  expect(sources.map(file => file.path)).toEqual(["source/src/api/tickets.ts"]);
  expect(sources[0]?.text).toContain('const key = "[REDACTED]"');
  for (const observed of [
    "observed POST /book: visitor (text, required, maxlength=80); csrf_token (hidden); pin (password)",
    "observed header server: galleryd", "observed cookie sid (HttpOnly; SameSite=Lax)", "giveaway generator: GalleryKit 3", "js.payments.example",
    "giveaway /api/bookings (POST)", "giveaway /api/bookings/{param} (DELETE)", "giveaway /api/admin/purge", "giveaway /api/tickets", "giveaway GraphQL mutation CreateBooking",
    "giveaway Disallow /staff/", "documented API: Gallery API 1", "documented auth session: apiKey cookie sid",
    "documented POST /api/bookings — Create a booking body: { id: uuid, visitor: string } responses: 201 { id: uuid, visitor: string }; 422",
    "documented page https://gallery.example/docs/api", "Bookings", "GET /api/bookings/{id}", "example shape { id: string, visitor: string }",
    "observed GET /api/exhibits → OK application/json: { items: [{ id: number, title: string, opens_at: date-time, curator: email }], total: number }",
    "observed GET /api/tickets → HTTP 404",
    "## Recovered client source", "1 of its original client files was rebuilt from 1 map", "src/api/tickets.ts (1 kB)", '    export const loadTickets = () => fetch("/api/tickets");',
  ]) expect(reference).toContain(observed);
  for (const excluded of ["Private", "private-session-value", "curator@", "sk_live", "discard", "abcdefghijklmnop", "2026-01-02", "module.exports", "runtime()"]) expect(reference).not.toContain(excluded);
});

test("the captured site is saved read-only beside the run, outside the prompt context", async () => {
  const settings = await testSettings({ mimicUrl: address });
  try {
    const { folder, state } = await createRun([], settings, new Date(), settings.out, async () => ({
      reference: "# Website reference\n", files: [{ path: "source/src/pages/Home.tsx", text: "export const Home = () => null;\n" }], summary: "",
    }));
    const home = join(folder.dir, "site-reference", "source", "src", "pages", "Home.tsx");
    expect(await readFile(home, "utf8")).toContain("export const Home");
    if (process.platform !== "win32") expect((await stat(home)).mode & 0o222).toBe(0);
    expect(state.context.map(item => item.file)).toEqual(["context/website-reference.md"]);
  } finally { await rm(settings.out, { recursive: true, force: true }); }
});

test("an unreadable robots.txt stops every request the page did not make itself", async () => {
  const visits: string[] = [];
  const { reference } = await captureWebsiteReference(address, async url => {
    if (url === address) return { url, contentType: "text/html", text: '<script src="/app.js"></script><main><h1>Gallery</h1><a href="/docs/api">API</a></main>' };
    visits.push(new URL(url).pathname);
    if (url.endsWith("/app.js")) return { url, contentType: "text/javascript", text: 'fetch("/api/exhibits")' };
    throw new Error("web_fetch HTTP 503");
  });
  expect(visits.sort()).toEqual(["/app.js", "/robots.txt"]);
  expect(reference).toContain("giveaway /api/exhibits");
  expect(reference).not.toContain("observed GET");
});

test("documentation on another host is read under that host's robots.txt, and an API file it links is described", async () => {
  const html = '<main><h1>Gallery</h1><a href="https://docs.gallery.example/start">Docs</a><a href="https://developers.gallery.example/private/guide">Partner guide</a></main>';
  const visits: string[] = [];
  const { reference } = await captureWebsiteReference(address, site(html, {
    "https://docs.gallery.example/start": { contentType: "text/html", text: '<h1>Getting started</h1><p>Call GET /v1/exhibits first.</p><a href="/spec/openapi.yaml">OpenAPI</a>' },
    "https://docs.gallery.example/spec/openapi.yaml": { contentType: "application/yaml", text: "openapi: 3.0.0\ninfo:\n  title: Gallery API\n  version: 2\npaths:\n  /v1/exhibits:\n    get:\n      summary: List exhibits\n      parameters:\n        - name: page\n          in: query\n" },
    "https://developers.gallery.example/robots.txt": { contentType: "text/plain", text: "User-agent: *\nDisallow: /private/\n" },
  }, visits));
  expect(visits).toContain("https://docs.gallery.example/start");
  expect(visits).toContain("https://docs.gallery.example/spec/openapi.yaml");
  expect(visits).not.toContain("https://developers.gallery.example/private/guide");
  for (const observed of [
    "documented page https://docs.gallery.example/start", "Getting started", "GET /v1/exhibits",
    "documented source: https://docs.gallery.example/spec/openapi.yaml", "documented API: Gallery API 2", "documented GET /v1/exhibits — List exhibits params: query page",
    "giveaway documentation link, not read: https://developers.gallery.example/private/guide",
  ]) expect(reference).toContain(observed);
});

test("a JavaScript-only page is accepted without a browser when its source maps rebuild the client source", async () => {
  const visits: string[] = [];
  const { reference, files: saved } = await captureWebsiteReference(address, site('<title>Portal</title><div id="root"></div><script src="/assets/app.js"></script>', {
    "/assets/app.js": { contentType: "application/javascript", text: "render();" },
    "/assets/app.js.map": { contentType: "application/json", text: JSON.stringify({ version: 3, sources: ["../../src/pages/Home.tsx"], sourcesContent: ["export const Home = () => <main><h1>Welcome back</h1></main>;\n"] }) },
  }, visits));
  // The script names no map, so the conventional .map path was tried once robots.txt allowed it.
  expect(visits).toContain("/assets/app.js.map");
  expect(saved.filter(file => file.path.startsWith("source/")).map(file => file.path)).toEqual(["source/src/pages/Home.tsx"]);
  for (const observed of ["no rendered layout was captured", "src/pages/Home.tsx (1 kB)", "<h1>Welcome back</h1>"]) expect(reference).toContain(observed);
});

test("a JavaScript-only page is rendered in the remote browser and its own requests become backend evidence", async () => {
  const opened: string[] = [];
  const shown: RenderedPage = {
    url: `${address}?session=discard`,
    html: "<title>Portal</title><main><h1>Open orders</h1></main>",
    requests: [
      { method: "POST", url: "https://gallery.example/graphql", status: 200, contentType: "application/json", operation: "Orders", requestShape: "{ operationName: string, query: string }", responseShape: "{ data: { orders: [{ id: number }] } }" },
      { method: "GET", url: "https://gallery.example/api/orders/8123?expand=discard", status: 200, contentType: "application/json", responseShape: "{ id: number }" },
      { method: "GET", url: "https://gallery.example/api/orders/8124", status: 200, contentType: "application/json", responseShape: "{ id: number }" },
    ],
  };
  const { reference } = await captureWebsiteReference(address, site('<div id="root"></div>', {}, []), browserOf(false, async url => { opened.push(url); return shown; }));
  expect(opened).toEqual([address]);
  for (const observed of [
    "Capture: rendered in a Browserbase browser, because the page builds its screens with JavaScript", "Open orders",
    "observed POST /graphql (GraphQL Orders) body { operationName: string, query: string } → 200 application/json: { data: { orders: [{ id: number }] } }",
    "observed GET /api/orders/{id} → 200 application/json: { id: number }",
  ]) expect(reference).toContain(observed);
  expect(reference).not.toContain("discard");
  expect(reference.match(/observed GET \/api\/orders/g)).toHaveLength(1);
});

test("a signed-in capture opens only the remote browser, masks personal values and refuses a login redirect", async () => {
  const visits: string[] = [];
  const read = async (url: string): Promise<PublicDocument> => {
    visits.push(url);
    throw new Error("web_fetch HTTP 404");
  };
  const account = (url: string): RenderedPage => ({
    url, requests: [],
    html: '<title>Jo Reyes · jo@gallery.example</title><main><h1>Account</h1><p>Signed in as jo@gallery.example</p><p>Card 4111 1111 1111 1111</p><a href="/orders/8123">Latest order</a></main>',
  });
  const { reference } = await captureWebsiteReference(address, read, browserOf(true, async url => account(url)));
  expect(visits).not.toContain(address);
  for (const observed of ["with your saved sign-in", "Account", "Signed in as [email]", "Card [number]", "https://gallery.example/orders/{id}"]) expect(reference).toContain(observed);
  for (const excluded of ["jo@", "4111", "8123"]) expect(reference).not.toContain(excluded);
  await expect(captureWebsiteReference(address, read, browserOf(true, async () => account("https://gallery.example/login"))))
    .rejects.toThrow("The saved sign-in did not open this page");
});

const page = (title: string, body = ""): Reply => ({ contentType: "text/html", text: `<title>${title}</title><main><h1>${title}</h1>${body}</main>` });

test("a crawl follows the sitemap and same-site links under robots.txt, never an action link, and saves one outline per page", async () => {
  const posts = Array.from({ length: 8 }, (_, index) => `/blog/post-${index + 1}`);
  const home = `<title>Gallery</title><main><h1>Gallery</h1><a href="/visit">Visit</a><a href="/blog/">Blog</a><a href="/logout">Log out</a>
    <a href="/staff/rota">Staff</a><a href="https://other.example/">Partner</a><a href="/brochure.pdf">Brochure</a></main>`;
  const files: Record<string, Reply> = {
    "/robots.txt": { contentType: "text/plain", text: "User-agent: *\nDisallow: /staff/\nSitemap: https://gallery.example/sitemap.xml\n" },
    "/sitemap.xml": { contentType: "application/xml", text: "<urlset><url><loc>https://gallery.example/about</loc></url><url><loc>https://gallery.example/blog/post-7</loc></url></urlset>" },
    "/visit": page("Plan your visit", '<form method="post" action="/book"><input name="day"></form>'),
    "/about": page("About us"),
    "/blog": page("Blog", posts.map(post => `<a href="${post}">Post</a>`).join("")),
    ...Object.fromEntries(posts.map(post => [post, page(`Story ${post.slice(-1)}`)])),
  };
  const visits: string[] = [];
  const { reference, files: saved, summary } = await captureWebsiteReference(address, site(home, files, visits), undefined, 20);
  // Four pages beside the first, then the blog section stops at five of its eight posts.
  expect(summary).toBe("Captured 9 pages by following the sitemap and same-site links (limit 20 pages, at most 5 from one section). 3 more were found but not captured.");
  for (const skipped of ["/logout", "/staff/rota", "/book", "/brochure.pdf", "https://other.example/", "/blog/post-8"]) expect(visits).not.toContain(skipped);
  for (const observed of ["## Site map", "### /visit — Plan your visit", "### /blog/post-7 — Story 7", "/blog/post-8  (found, not captured)", "POST /book", "day"]) expect(reference).toContain(observed);
  expect(saved.map(file => file.path).sort()).toEqual(["pages/about.md", "pages/blog.md", "pages/blog/post-1.md", "pages/blog/post-2.md", "pages/blog/post-3.md", "pages/blog/post-4.md", "pages/blog/post-7.md", "pages/exhibits.md", "pages/visit.md"]);
  expect(saved.find(file => file.path === "pages/visit.md")?.text).toContain("Plan your visit");

  // The limit counts the page given, and one page means no robots.txt, sitemap or link is requested for the crawl.
  visits.length = 0;
  expect((await captureWebsiteReference(address, site(home, files, visits), undefined, 3)).files.filter(file => file.path.startsWith("pages/"))).toHaveLength(3);
  visits.length = 0;
  const single = await captureWebsiteReference(address, site(home, files, visits));
  expect(single.summary).toBe("Captured the one page given.");
  expect(visits).not.toContain("/sitemap.xml");
  expect(visits).not.toContain("/visit");
});

test("a crawl with a saved sign-in opens every page in one browser session, one at a time, and closes it", async () => {
  const opened: string[] = [];
  const counts = { opened: 0, closed: 0 };
  const shown = (url: string): RenderedPage => ({
    url, requests: [],
    html: `<title>Account</title><main><h1>Account</h1><a href="/orders">Orders</a><a href="/settings">Settings</a><a href="/logout">Log out</a><a href="/orders/delete">Delete</a></main>`,
  });
  const read = async (url: string): Promise<PublicDocument> => {
    if (url.endsWith("/robots.txt")) return { url, contentType: "text/plain", text: "" };
    throw new Error("web_fetch HTTP 404");
  };
  const { summary } = await captureWebsiteReference(address, read, browserOf(true, async url => { opened.push(url); return shown(url); }, counts), 5);
  expect(opened).toEqual([address, "https://gallery.example/orders", "https://gallery.example/settings"]);
  expect(counts).toEqual({ opened: 1, closed: 1 });
  expect(summary).toContain("Captured 3 pages");
});

test("a crawl keeps the walkthrough the first capture saved, and the page limit is checked before a run starts", async () => {
  const saved = "# Website reference\n\n    First page\n\n## Signed-in walkthrough (provided by the user)\n\n    Owners can revoke a key.\n";
  const limits: number[] = [];
  const crawled = await crawlWebsiteReference({ mimicUrl: address }, saved, async (_url, _browser, pages = 1) => {
    limits.push(pages);
    return { reference: "# Website reference\n\n    Whole site\n", files: [], summary: "Captured 4 pages." };
  }, {});
  expect(limits).toEqual([100]);
  expect(crawled.reference).toBe("# Website reference\n\n    Whole site\n\n## Signed-in walkthrough (provided by the user)\n\n    Owners can revoke a key.\n");
  const settings = await testSettings({ mimicUrl: address });
  await rm(settings.out, { recursive: true, force: true });
  for (const mimicPages of [0, 501]) expect(() => validateSettings({ ...settings, mimicPages })).toThrow("--mimic-pages must be from 1 to 500.");
  expect(() => validateSettings({ ...settings, mimicPages: 500 })).not.toThrow();
});

test("a build agent lists, searches and reads the captured site under site-reference/ but cannot write there", async () => {
  const root = await mkdtemp(join(tmpdir(), "bfs-reference-"));
  try {
    const worktree = join(root, "worktree");
    const reference = join(root, "run", "site-reference");
    await Promise.all([
      Bun.write(join(worktree, "src", "app.ts"), "export const app = 'replica';\n"),
      Bun.write(join(reference, "source", "src", "Hours.tsx"), "export const Hours = () => 'Open at nine';\n"),
      Bun.write(join(reference, "pages", "hours.md"), "# Opening hours\n"),
    ]);
    const tool = (name: string, args: Record<string, unknown>) => executeBuildToolCall(worktree, name, args, reference);
    expect((await tool("list_files", { path: "site-reference" })).split("\n").sort()).toEqual(["site-reference/pages/hours.md", "site-reference/source/src/Hours.tsx"]);
    expect(await tool("list_files", {})).toBe("src/app.ts");
    expect(await tool("search_files", { query: "Open at nine", path: "site-reference/source" })).toContain("site-reference/source/src/Hours.tsx:1:");
    expect(await tool("read_file", { path: "./site-reference/source/src/Hours.tsx" })).toContain("Open at nine");
    for (const [name, args] of [["write_file", { path: "site-reference/source/src/Hours.tsx", content: "changed" }], ["delete_file", { path: "site-reference/pages/hours.md" }]] as const) {
      await expect(tool(name, args)).rejects.toThrow("kept read-only outside the repository");
    }
    expect(await readFile(join(reference, "source", "src", "Hours.tsx"), "utf8")).toContain("Open at nine");
    // Without a captured site the name is an ordinary folder of the repository.
    expect(await executeBuildToolCall(worktree, "write_file", { path: "site-reference/notes.md", content: "mine\n" })).toContain("site-reference/notes.md");
    expect(await executeBuildToolCall(worktree, "read_file", { path: "site-reference/notes.md" })).toContain("mine");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("robots.txt uses specific BruteforceSpec rules exclusively over wildcard rules and evaluates multi-wildcard rules accurately", () => {
  const specificOverridesWildcard = parseRobots([
    "User-agent: *",
    "Disallow: /private/",
    "",
    "User-agent: BruteforceSpec",
    "Disallow: /secret/",
  ].join("\n"));
  expect(robotsAllows(specificOverridesWildcard, "/private/item")).toBe(true);
  expect(robotsAllows(specificOverridesWildcard, "/secret/item")).toBe(false);

  const emptySpecificOverridesDisallowAll = parseRobots([
    "User-agent: *",
    "Disallow: /",
    "",
    "User-agent: BruteforceSpec",
    "Disallow:",
  ].join("\n"));
  expect(robotsAllows(emptySpecificOverridesDisallowAll, "/anything")).toBe(true);

  // An Allow rule with >3 wildcards must never fail open on non-matching paths.
  const manyWildcards = parseRobots([
    "User-agent: *",
    "Disallow: /",
    "Allow: /*/*/*/*/*.html$",
  ].join("\n"));
  expect(robotsAllows(manyWildcards, "/secret/data")).toBe(false);
  expect(robotsAllows(manyWildcards, "/a/b/c/d/page.html")).toBe(true);
  expect(robotsAllows(manyWildcards, "/a/b/c/d/page.html?extra=1")).toBe(false);

  // Pathological multi-wildcard pattern must finish rapidly without ReDoS.
  const pathological = parseRobots(`User-agent: *\nDisallow: /a*a*a*a*a*a*a*a*a*a*b$\n`);
  const started = performance.now();
  expect(robotsAllows(pathological, `/${"a".repeat(200)}c`)).toBe(true);
  expect(robotsAllows(pathological, `/${"a".repeat(200)}b`)).toBe(false);
  expect(performance.now() - started).toBeLessThan(200);
});

test("Cdp.send rejects immediately when the WebSocket is already closed", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, srv) {
      return srv.upgrade(request) ? undefined : new Response("upgrade failed", { status: 400 });
    },
    websocket: { message() {} },
  });
  try {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${server.port}/`);
    cdp.close();
    const started = performance.now();
    await expect(cdp.send("Page.navigate", { url: "https://gallery.example" }, undefined, 20_000))
      .rejects.toThrow("The remote browser connection is closed.");
    expect(performance.now() - started).toBeLessThan(500);
  } finally {
    await server.stop(true);
  }
});
