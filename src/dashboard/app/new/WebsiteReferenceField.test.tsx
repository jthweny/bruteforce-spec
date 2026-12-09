import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WebsiteReferenceField } from "./WebsiteReferenceField.tsx";
import type { SiteMappingSecretsStatus } from "../../api.ts";

const cwd = "/work/current-project";
const field = (
  flags: Record<string, string>,
  errors: Record<string, string> = {},
  cloneParent?: string,
  siteMapping?: SiteMappingSecretsStatus,
): string => {
  return renderToStaticMarkup(<WebsiteReferenceField flags={flags} errors={errors} cwd={cwd} cloneParent={cloneParent} siteMapping={siteMapping} setFlag={mock()} />);
};

test("the public URL links the missing-source error and shows the actual project destination", () => {
  const html = field({}, { "mimic-url": "Enter a public page URL or a walkthrough." });
  expect(html).toMatch(/<label\b[^>]*for="setup-mimic-url"[^>]*>Website to mimic<\/label>/);
  expect(html).toMatch(/<input\b[^>]*id="setup-mimic-url"[^>]*>/);
  expect(html).toContain('type="url"');
  expect(html).toContain('required=""');
  expect(html).toContain('aria-invalid="true"');
  expect(html).toContain('aria-describedby="setup-mimic-url-hint setup-mimic-url-error"');
  expect(html).toMatch(/id="setup-mimic-url-error"[^>]*>Enter a public page URL or a walkthrough\./);
  expect(html).toContain("the current project at");
  expect(html).toContain(cwd);
});

test("a chosen clone names its source and output folder without navigating to or embedding the reference", () => {
  const html = field({ "mimic-url": "https://example.com/gallery" }, {}, "/run-output");
  expect(html).toContain("a local clone of");
  expect(html).toContain(cwd);
  expect(html).toContain("/run-output");
  expect(html).not.toContain("the current project at");
  expect(html).toContain('aria-invalid="false"');
  expect(html).not.toMatch(/<(?:a|iframe|img|link|script)\b/i);
});

test("the signed-in walkthrough is a labelled path with offline, redaction and model disclosure instructions", () => {
  const html = field({ "mimic-guide": "notes/observations.txt" });
  expect(html).toMatch(/<label\b[^>]*for="setup-mimic-guide"[^>]*>Signed-in walkthrough<\/label>/);
  const guideInput = html.match(/<input\b[^>]*\bid="setup-mimic-guide"[^>]*>/)?.[0];
  expect(guideInput).toContain('type="text"');
  expect(html).toContain('placeholder="notes/signed-in.md"');
  expect(html).toContain('aria-describedby="setup-mimic-guide-hint"');
  expect(html).not.toContain('required=""');
  expect(html).toContain("The public URL is optional if you attach a walkthrough");
  expect(html).not.toMatch(/<datalist\b|\blist=|type="file"|<(?:a|iframe|img|link|script)\b/i);
  expect(html).toContain(".md or .txt file relative to this project, not its contents");
  expect(html).toContain("Sign in yourself");
  expect(html).toContain("Editor → Drafts → Publish → status changes to Published");
  expect(html).toContain("request and response fields with fake data");
  expect(html).toContain("passwords, live keys, cookies, headers, raw traffic and personal information");
  expect(html).toContain("saved with the run and sent to your chosen model");
  expect(html).toContain("planning agents do not search the web or fetch pages");
  expect(html).toContain("the run makes no requests to the site");
  expect(html).toContain("You approve changes before the build");
});

test("shows the inline write-only credential panel without rendering stored values", () => {
  const html = field({}, {}, undefined, {
    browserbase: { apiKeyConfigured: true, projectIdConfigured: true, ready: true },
    brokerVault: { keyConfigured: true },
  });
  expect(html).toContain("Site-mapping credentials");
  expect(html).toContain("Browserbase API key");
  expect(html).toContain("Browserbase project ID");
  expect(html).toContain("Broker vault key");
  expect(html.match(/>Configured<\/span>/g)).toHaveLength(3);
  expect(html.match(/placeholder="Configured — enter a replacement"/g)).toHaveLength(3);
  expect(html).not.toContain("Authenticated capture");
  expect(html).not.toContain("BROWSERBASE_API_KEY");
  expect(html).not.toContain("BRUTEFORCE_SPEC_BROKER_KEY");
});

test("both sources stay visible and a rejected walkthrough has its own linked inline error", () => {
  const html = field({ "mimic-url": "https://example.com/gallery", "mimic-guide": "wrong.json" }, { "mimic-guide": "Choose a .md or .txt file." });
  expect(html).toMatch(/id="setup-mimic-url"[^>]*aria-invalid="false"/);
  expect(html).toMatch(/id="setup-mimic-guide"[^>]*aria-invalid="true"/);
  expect(html).toContain('aria-describedby="setup-mimic-guide-hint setup-mimic-guide-error"');
  expect(html).toMatch(/id="setup-mimic-guide-error"[^>]*>Choose a \.md or \.txt file\./);
});

test("sign-in for capture sits below the address and keys it depends on, and the hint says what a public read gathers", () => {
  const html = field({ "mimic-url": "https://example.com/gallery" });
  const hint = html.match(/<div\b[^>]*id="setup-mimic-url-hint"[^>]*>[\s\S]*?<\/div>/)?.[0];
  expect(hint).toContain("gathers evidence with GET requests only");
  expect(hint).toContain("any public source maps (to rebuild the original client source)");
  expect(hint).toContain("rendered in Browserbase when its keys are saved below");

  const urlInput = html.indexOf('id="setup-mimic-url"');
  const credentials = html.indexOf("Site-mapping credentials");
  const signIn = html.search(/<h3\b[^>]*>Sign in for capture<\/h3>/);
  expect(urlInput).toBeGreaterThan(-1);
  expect(credentials).toBeGreaterThan(urlInput);
  expect(signIn).toBeGreaterThan(credentials);
  expect(html.indexOf("Build destination")).toBeGreaterThan(signIn);
  expect(html).toContain("Add the Browserbase API key and project ID above to sign in for capture.");

  const readyKeys: SiteMappingSecretsStatus = {
    browserbase: { apiKeyConfigured: true, projectIdConfigured: true, ready: true },
    brokerVault: { keyConfigured: false },
  };
  const withKeys = field({ "mimic-url": "https://example.com/gallery" }, {}, undefined, readyKeys);
  expect(withKeys).not.toContain("Add the Browserbase API key and project ID above");
  expect(withKeys).toMatch(/<button\b(?![^>]*disabled="")[^>]*>Open sign-in browser<\/button>/);
  expect(field({}, {}, undefined, readyKeys)).toContain("Enter the page address above first: the sign-in is saved for that site.");
});

test("renders the pages-to-crawl input with its default placeholder and crawl explanation", () => {
  const html = field({ "mimic-url": "https://example.com/gallery", "mimic-pages": "40" }, { "mimic-pages": "At most 500." });
  expect(html).toMatch(/<label\b[^>]*for="setup-mimic-pages"[^>]*>Pages to crawl<\/label>/);
  const pagesInput = html.match(/<input\b[^>]*\bid="setup-mimic-pages"[^>]*>/)?.[0];
  expect(pagesInput).toMatch(/inputmode="numeric"/i);
  expect(pagesInput).toContain('value="40"');
  expect(pagesInput).toContain('placeholder="100"');
  expect(html).toContain('aria-describedby="setup-mimic-pages-hint setup-mimic-pages-error"');
  expect(html).toContain("from 1 to 500");
  expect(html).toContain("obeys robots.txt");
});
