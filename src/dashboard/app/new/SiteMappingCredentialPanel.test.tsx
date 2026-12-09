import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SiteMappingSecretsStatus } from "../../api.ts";
import { SiteMappingCredentialPanel } from "./SiteMappingCredentialPanel.tsx";

const configuredStatus: SiteMappingSecretsStatus = {
  browserbase: { apiKeyConfigured: true, projectIdConfigured: true, ready: true },
  brokerVault: { keyConfigured: true },
};

const unconfiguredStatus: SiteMappingSecretsStatus = {
  browserbase: { apiKeyConfigured: false, projectIdConfigured: false, ready: false },
  brokerVault: { keyConfigured: false },
};

const renderPanel = (status: SiteMappingSecretsStatus): string => {
  return renderToStaticMarkup(<SiteMappingCredentialPanel initialStatus={status} />);
};

const inputTag = (html: string, id: string): string => {
  const tag = html.match(new RegExp(`<input\\b[^>]*id="${id}"[^>]*>`))?.[0];
  expect(tag).toBeDefined();
  return tag ?? "";
};

test("labels every credential and keeps both keys in password inputs", () => {
  const html = renderPanel(unconfiguredStatus);

  expect(html).toMatch(/<label\b[^>]*for="site-mapping-browserbase-api-key"[^>]*>Browserbase API key<\/label>/);
  expect(html).toMatch(/<label\b[^>]*for="site-mapping-browserbase-project-id"[^>]*>Browserbase project ID<\/label>/);
  expect(html).toMatch(/<label\b[^>]*for="site-mapping-broker-vault-key"[^>]*>Broker vault key<\/label>/);
  expect(inputTag(html, "site-mapping-browserbase-api-key")).toContain('type="password"');
  expect(inputTag(html, "site-mapping-browserbase-project-id")).toContain('type="text"');
  expect(inputTag(html, "site-mapping-broker-vault-key")).toContain('type="password"');
  expect(inputTag(html, "site-mapping-browserbase-api-key")).toContain('aria-describedby="site-mapping-browserbase-api-key-hint"');
  expect(inputTag(html, "site-mapping-browserbase-project-id")).toContain('aria-describedby="site-mapping-browserbase-project-id-hint"');
  expect(inputTag(html, "site-mapping-broker-vault-key")).toContain('aria-describedby="site-mapping-broker-vault-key-hint"');
});

test("configured credentials expose status and replacement placeholders but no stored values", () => {
  const html = renderPanel(configuredStatus);

  expect(html.match(/>Configured<\/span>/g)).toHaveLength(3);
  expect(html).not.toContain("Not configured");
  expect(html.match(/placeholder="Configured — enter a replacement"/g)).toHaveLength(3);
  expect(inputTag(html, "site-mapping-browserbase-api-key")).toContain('value=""');
  expect(inputTag(html, "site-mapping-browserbase-project-id")).toContain('value=""');
  expect(inputTag(html, "site-mapping-broker-vault-key")).toContain('value=""');
  expect(html).not.toContain("BROWSERBASE_API_KEY");
  expect(html).not.toContain("BROWSERBASE_PROJECT_ID");
  expect(html).not.toContain("BRUTEFORCE_SPEC_BROKER_KEY");
});

test("offers server-side vault-key generation without returning the generated key", () => {
  const html = renderPanel(unconfiguredStatus);

  expect(html.match(/>Not configured<\/span>/g)).toHaveLength(3);
  expect(html).toMatch(/<label\b[^>]*for="site-mapping-generate-broker-vault-key"[^>]*>[\s\S]*Generate a new key on the server[\s\S]*<\/label>/);
  expect(html).toContain("The generated key never reaches this browser.");
});

test("uses a disabled secondary save affordance until a credential changes", () => {
  const html = renderPanel(unconfiguredStatus);
  const saveButton = html.match(/<button\b[^>]*>Save credentials<\/button>/)?.[0];

  expect(saveButton).toBeDefined();
  expect(saveButton).toContain('disabled=""');
  expect(saveButton).toContain("border-line-strong");
  expect(saveButton).toContain("bg-surface");
  expect(saveButton).not.toContain("bg-accent");
});
