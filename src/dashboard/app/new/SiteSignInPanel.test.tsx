import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SiteSignInState } from "../../api.ts";
import { formatDate } from "../lib/format.ts";
import { SiteSignInPanel } from "./SiteSignInPanel.tsx";

const PAGE_URL = "https://example.com/account/orders";
const PAGE_ORIGIN = "https://example.com";
const SAVED_AT = "2026-06-15T12:00:00.000Z";
const LIVE_VIEW_URL = "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.browserbase.com/debug/session-1";
const KEYS_NOTE = "Add the Browserbase API key and project ID above to sign in for capture.";
const ADDRESS_NOTE = "Enter the page address above first: the sign-in is saved for that site.";

const openBrowser: SiteSignInState = { ready: true, signIns: [], pending: { origin: PAGE_ORIGIN, liveViewUrl: LIVE_VIEW_URL } };
const savedForPage: SiteSignInState = { ready: true, signIns: [{ origin: PAGE_ORIGIN, savedAt: SAVED_AT }] };

type PanelOptions = {
  url?: string;
  ready?: boolean;
  signedIn?: boolean;
  initialState?: SiteSignInState;
};

const renderPanel = ({ url = PAGE_URL, ready = true, signedIn = false, initialState }: PanelOptions = {}): string => {
  return renderToStaticMarkup(
    <SiteSignInPanel url={url} ready={ready} signedIn={signedIn} onSignedInChange={mock()} initialState={initialState} />,
  );
};

const escapeRegExp = (text: string): string => {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

/** The opening-to-closing markup of the one `name` element whose whole content is `text`. */
const elementTag = (html: string, name: string, text: string): string => {
  const tag = html.match(new RegExp(`<${name}\\b[^>]*>${escapeRegExp(text)}</${name}>`))?.[0];
  expect(tag).toBeDefined();
  return tag ?? "";
};

const captureCheckbox = (html: string): string => {
  const tag = html.match(/<input\b[^>]*id="setup-mimic-signed-in"[^>]*>/)?.[0];
  expect(tag).toBeDefined();
  return tag ?? "";
};

test("without Browserbase keys the sign-in button stays visible but disabled, with a yellow note naming the keys to add", () => {
  const html = renderPanel({ ready: false });
  const button = elementTag(html, "button", "Open sign-in browser");
  const note = elementTag(html, "p", KEYS_NOTE);
  const noteId = note.match(/\bid="([^"]+)"/)?.[1];

  expect(html).toMatch(/<h3\b[^>]*>Sign in for capture<\/h3>/);
  expect(html).toContain("Your password never passes through this dashboard or a model.");
  expect(button).toContain('disabled=""');
  expect(button).toContain(`aria-describedby="${noteId}"`);
  expect(button).not.toContain("title=");
  expect(note).toContain("text-wait");
  expect(html).not.toContain(ADDRESS_NOTE);

  const withSavedSignIn = renderPanel({ ready: false, signedIn: true, initialState: savedForPage });
  expect(withSavedSignIn).toContain(KEYS_NOTE);
  expect(withSavedSignIn).not.toContain('type="checkbox"');
});

test("with keys saved but no usable page address, the note asks for the address first", () => {
  for (const url of ["", "   ", "example.com/account", "http://localhost:3000/account"]) {
    const html = renderPanel({ url });

    expect(elementTag(html, "button", "Open sign-in browser")).toContain('disabled=""');
    expect(elementTag(html, "p", ADDRESS_NOTE)).toContain("text-wait");
    expect(html).not.toContain(KEYS_NOTE);
  }
});

test("with keys saved and a valid address, a secondary button opens the sign-in browser and no note is shown", () => {
  const html = renderPanel();
  const button = elementTag(html, "button", "Open sign-in browser");

  expect(button).not.toContain('disabled=""');
  expect(button).toContain("border-line-strong");
  expect(button).not.toContain("bg-accent");
  expect(html).not.toContain(KEYS_NOTE);
  expect(html).not.toContain(ADDRESS_NOTE);
  expect(html).not.toContain('type="checkbox"');
});

test("an open sign-in browser is offered as a link that opens in a new tab, never embedded in this page", () => {
  const html = renderPanel({ initialState: openBrowser });
  const link = elementTag(html, "a", "Open the live browser");

  expect(html).toContain(`A browser is open for ${PAGE_ORIGIN}.`);
  expect(link).toContain(`href="${LIVE_VIEW_URL}"`);
  expect(link).toContain('target="_blank"');
  expect(link).toContain('rel="noopener noreferrer"');
  expect(html).not.toMatch(/<(?:iframe|img)\b/i);
  expect(html.split(LIVE_VIEW_URL)).toHaveLength(2);
  expect(elementTag(html, "button", "I’m signed in — save")).not.toContain('disabled=""');
  expect(elementTag(html, "button", "Cancel")).not.toContain('disabled=""');
  expect(html).toContain("Save only after the page you want is showing. Cancel discards the browser and nothing is kept.");
  expect(html).not.toContain("Open sign-in browser");
  expect(html).not.toContain('type="checkbox"');
});

test("an open browser can still be saved or cancelled after the address is cleared or the keys are removed", () => {
  const html = renderPanel({ url: "", ready: false, initialState: openBrowser });

  expect(elementTag(html, "a", "Open the live browser")).toContain(`href="${LIVE_VIEW_URL}"`);
  expect(elementTag(html, "button", "I’m signed in — save")).not.toContain('disabled=""');
  expect(elementTag(html, "button", "Cancel")).not.toContain('disabled=""');
  expect(html).not.toContain(KEYS_NOTE);
  expect(html).not.toContain(ADDRESS_NOTE);
});

test("a sign-in saved for the site of this page offers the capture checkbox, ticked when chosen, with the masking disclosure", () => {
  const html = renderPanel({ signedIn: true, initialState: savedForPage });
  const checkbox = captureCheckbox(html);

  expect(html).toContain(`Signed in to ${PAGE_ORIGIN} · saved ${formatDate(SAVED_AT)}`);
  expect(html).toMatch(/<label\b[^>]*for="setup-mimic-signed-in"[^>]*>[\s\S]*?Capture this page signed in<\/label>/);
  expect(checkbox).toContain('type="checkbox"');
  expect(checkbox).toContain('checked=""');
  expect(checkbox).toContain('aria-describedby="setup-mimic-signed-in-hint"');
  expect(html).toMatch(/<p\b[^>]*id="setup-mimic-signed-in-hint"[^>]*>The page’s visible text is saved with the run and sent to your chosen model\. Emails and long numbers are masked\. Nothing is clicked, typed or submitted\.<\/p>/);
  expect(elementTag(html, "button", "Sign in again")).not.toContain('disabled=""');
  expect(elementTag(html, "button", "Forget this sign-in")).not.toContain('disabled=""');
  expect(html).not.toContain("Open sign-in browser");

  expect(captureCheckbox(renderPanel({ signedIn: false, initialState: savedForPage }))).not.toContain('checked=""');
});

test("a sign-in saved for a different site does not offer the checkbox for this page", () => {
  const html = renderPanel({
    signedIn: true,
    initialState: { ready: true, signIns: [{ origin: "https://other.example", savedAt: SAVED_AT }] },
  });

  expect(html).not.toContain('type="checkbox"');
  expect(html).not.toContain("Capture this page signed in");
  expect(html).not.toContain("Signed in to");
  expect(elementTag(html, "button", "Open sign-in browser")).not.toContain('disabled=""');
});
