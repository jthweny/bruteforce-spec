# Site-mapping harness plan

The harness helps reproduce a site the user owns or is authorized to inspect. It does not bypass subscriptions, account permissions, robots rules or site policy. Models never receive passwords, cookies, session tokens, provider keys or issued API tokens.

## Provider boundary

### Public pages: Cloudflare Browser Run `/crawl`

Use Cloudflare Browser Run [`/crawl`](https://developers.cloudflare.com/browser-rendering/rest-api/crawl-endpoint/) for the unauthenticated map. Declare `crawlPurposes: ["search", "ai-input"]`, set `contentUse: "full"`, keep external links off and record every robots/content-signal outcome. Start with sitemap plus links and a bounded page limit. “Complete” means all allowed URLs discovered from the sitemap and traversed links; no crawler can prove it found an unlinked page.

The [Browser Run pricing](https://developers.cloudflare.com/browser-rendering/pricing/) gives Workers Free 10 browser minutes per day. Workers Paid includes 10 browser hours per month, then charges $0.09 per browser hour. Keep a per-run page and browser-time cap.

### Authenticated pages: Browserbase

Create a Browserbase [Context](https://docs.browserbase.com/platform/browser/core-features/contexts) and a session with CAPTCHA automation disabled. Show [Session Live View](https://docs.browserbase.com/platform/browser/observability/session-live-view) so the user signs in and completes CAPTCHA or 2FA personally. Persist the Context only when the user confirms login is complete. Mapping sessions reuse that Context with `persist: false`, so crawling cannot modify the saved account state.

[Web Bot Auth](https://docs.browserbase.com/platform/identity/web-bot-auth) is beta and works only on participating sites; it identifies traffic but grants no account access. Browserbase Verified requires the Scale plan. The harness must report both facts instead of silently enabling weaker bypass behavior.

Browserbase [pricing](https://docs.browserbase.com/account/billing/plans) gives Free one browser hour and 15-minute sessions. Developer costs $20/month, includes 100 browser hours, then costs $0.12/hour.

## Phase 1 — Detect and map

1. Run the public crawler and save allowed URL results, titles, DOM-derived structure and crawl denials.
2. Save an `access-gaps.json` artifact for every detected login, subscription, role, API-key, CAPTCHA or unknown-behavior boundary.
3. Raise a persistent dashboard alert. Each gap offers:
   - continue with public evidence and label the result `inferred`;
   - open a Browserbase Live View for user-controlled authentication;
   - mark the component out of scope.
4. After login, use an exact origin/subdomain allowlist. Navigate with GET only. Do not submit forms or click controls that create, buy, update, delete, publish, invite, rotate, revoke or otherwise mutate state.
5. Capture each visited state as:
   - sanitized DOM and accessibility structure;
   - desktop and mobile screenshots;
   - URL route template and navigation outcome;
   - request method, origin, route template, status and JSON field shape, with values removed;
   - script chunk and published source-map files loaded by the page.
6. Strip cookies, authorization headers, storage, signed URLs, query values, form values and personal data before artifacts enter a run. Quarantine an artifact if the secret scanner is uncertain. API response artifacts contain field names and type markers, never raw values.
7. Index large script files by symbols, routes and chunks. Agents read bounded sections; bundles are not pasted wholesale into one prompt.

## Phase 2 — Propose access

A non-tool planning call reads only sanitized artifacts and emits `TokenProposal` JSON. Every scope starts disabled. A proposal may name only token types, scopes and routes evidenced by an official token page or official documentation.

Derived client-code findings remain informational for third-party sites. They cannot become grants. The checked-in JSON Schema guides model output; Zod parsing and cross-document binding remain authoritative.


## Phase 3 — Approve

Render the proposal as a dashboard checklist:

- exact site and API origins;
- token type and official issuance evidence;
- each scope, access level and route;
- maximum expiry, capped at 24 hours;
- local revocation-on-finish status.

Every scope starts off. A write scope needs a separate confirmation. Every individual write request needs another approval bound to its method, route and redacted body digest. The policy and confirmation are authenticated with a host-only HMAC key and bound to the exact proposal, so document edits invalidate approval.

## Phase 4 — Issue and broker

The model may navigate to the official token screen and describe the form. It cannot submit it. Trusted host code performs the final creation only after approval and moves the returned value directly into the encrypted vault.

Models call APIs through `ApiBroker`. Requests contain only an approved route id, method, path parameters, query names and body. The broker resolves the exact origin and route from the authenticated policy, retrieves the token internally, pins public DNS, applies the token and returns only approved field names and type markers. It rejects route, method, origin, query or body widening.

Current broker revocation deletes and permanently rejects the local token. Provider-side issuance and revocation need site-specific trusted adapters before the UI may claim upstream revocation.

## What Mimic captures today

A Mimic run with a public URL already gathers evidence without a provider account (`src/backend-evidence.ts`, `src/source-maps.ts`). After the page itself it reads, with GET only and no credentials:

- up to eight of the site's scripts, keeping route literals, their nearby HTTP method and GraphQL operation names;
- the source maps those scripts publish (comment, `SourceMap` header or a `.map` beside the script), rebuilding the original client files from `sourcesContent` into `site-reference/source/` in the run folder and scanning them for routes;
- `robots.txt` of each host, whose rules gate the requests below and are listed as route hints;
- a published OpenAPI or Swagger description at a linked or well-known path, or one a documentation page links;
- up to three linked documentation pages, on the site or another host, keeping headings, endpoint lines and the shapes of JSON examples;
- up to four public GET endpoints named in the scripts or recovered source, keeping the status or the JSON field shape.

Forms contribute their method, target path, field names and constraints. The page response contributes stack headers, cookie names and flags, and CSP `connect-src` hosts. Requests the page did not make itself are skipped when that host's `robots.txt` disallows them, when it cannot be read, or when the path names an action (delete, logout, checkout, admin and similar). Values, query strings and credential-shaped text are dropped. Lines are labelled `documented`, `observed` or `giveaway`.

With the Browserbase keys saved (`src/site-mapping/browserbase.ts`, `src/site-mapping/cdp.ts`):

- A page that builds its screens with JavaScript is opened once in a Browserbase session with CAPTCHA solving off and navigation limited to the page's domain. The rendered DOM replaces the empty HTML, and each XHR or fetch the page made is recorded as method, route template, status and JSON field shapes. Bodies never leave the host process.
- **Sign in for capture** creates a Context, opens a session with `persist: true` and shows its Live View link. The user signs in personally; saving ends the session so Browserbase stores the cookies, and the context id is kept per site origin in `~/.bruteforce-spec/site-mapping/sign-ins.json` (mode `0600`, outside every repository). `--mimic-signed-in` then opens the page with that context and `persist: false`, so a capture cannot change the saved account state. Emails and long numbers in the page text are masked, and a redirect to a sign-in page fails the run instead of capturing the login screen.

The crawl of Phase 1 runs in `drive()` after the run folder exists (`captureWebsiteReference` with `--mimic-pages`, default 100): sitemap and same-site links, `robots.txt`, no action paths, at most a quarter of the limit from one top-level section, six static pages at a time or one at a time in a single Browserbase session. Every page's forms and scripts feed the evidence above. Full per-page outlines go to `site-reference/pages/`, and build agents read `site-reference/` through their file tools (`referenceDir` on the model request), read-only.

Still not wired in: `access-gaps.json`, and the token proposal, approval and `ApiBroker` flow of Phases 2 to 4.


## Replica contract

Planning and implementation prompts must preserve evidenced layout, spacing, hierarchy, responsive behavior, controls, interaction sequence and visible copy. They must not redesign or “improve” the reference. They must rebuild the backend as working server code (routes, data model, validation, permissions, state changes and error states), each traced to `documented`, `observed` or `giveaway` evidence, seeded with invented data only. Logos, names, trademarks, brand-specific images and brand colors become geometry-preserving configurable placeholders unless the user confirms reproduction rights. Behavior the evidence does not cover is labelled `inferred`.

## Secret configuration

Use the write-only **Site-mapping credentials** panel under Mimic, or copy `.env.example` to `~/.bruteforce-spec/site-mapping/credentials.env` and set mode `0600`. The file belongs to the user, not to a project: the dashboard and CLI read it whichever project they start in, and an exported environment variable wins over it. The dashboard can replace, generate or remove values, but server responses contain readiness booleans only. Saved values never render in the browser or enter model prompts.

```sh
mkdir -p ~/.bruteforce-spec/site-mapping
cp .env.example ~/.bruteforce-spec/site-mapping/credentials.env
chmod 600 ~/.bruteforce-spec/site-mapping/credentials.env
```

The provider and broker keys stay in the local server process. They are never model settings, prompt context, MCP output or browser-local storage.
