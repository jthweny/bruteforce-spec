import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIMIC_GUIDE_MAX_BYTES } from "../src/mimic-guide-input.ts";
import { hasCredentialMaterial, readMimicGuide, redactIssuedSecrets } from "../src/mimic-guide.ts";
import { mimicUrlProblem } from "../src/mimic-url.ts";
import { createRun } from "../src/run.ts";
import { networkUrl } from "../src/web-tools.ts";
import { prepareWebsiteReference } from "../src/website-reference.ts";
import { testSettings } from "./helpers.ts";

const withProject = async (check: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "mimic-walkthrough-"));
  try { await check(root); } finally { await rm(root, { recursive: true, force: true }); }
};

const guide = [
  "Role: workspace owner. Screen: Settings → API keys.",
  "Action: revoke the demo key. Result: the row changes from Active to Revoked. Members cannot revoke keys.",
  'Documented response example: {"name":"Demo","status":"revoked","api_key":"[REDACTED]"}.',
].join("\n");

test("a signed-in walkthrough alone describes the gated flow without fetching anything; a public URL adds distinct evidence", async () => {
  await withProject(async root => {
    await writeFile(join(root, "tour.md"), guide + "\n![Example](https://gallery.example/image)");
    const visits: string[] = [];
    const capture = async (url: string) => { visits.push(url); return { reference: "# Website reference\n\n    Public lobby\n", files: [], summary: "" }; };
    const offline = (await prepareWebsiteReference({ mimicGuide: "tour.md" }, root, capture, {}))?.reference;
    expect(visits).toEqual([]);
    expect(offline).toContain("Members cannot revoke keys");
    expect(offline).toContain('"status":"revoked"');
    expect(offline).toContain("\n    ![Example]");
    const publicPage = "https://gallery.example/lobby";
    const both = (await prepareWebsiteReference({ mimicUrl: publicPage, mimicGuide: "tour.md" }, root, capture, {}))?.reference;
    expect(visits).toEqual([publicPage]);
    expect(both).toContain("Public lobby");
    expect(both).toContain("## Signed-in walkthrough");
    expect(both).toContain("Members cannot revoke keys");
  });
});

test("credential-shaped walkthroughs and browser exports fail before public capture or run-folder creation, without echoing values", async () => {
  await withProject(async root => {
    const settings = await testSettings({ mimicUrl: "https://gallery.example", mimicGuide: "tour.txt" });
    const marker = "fixture-value-do-not-save";
    const visits: string[] = [];
    try {
      for (const text of [`Password: ${marker}`, `{"access_token":"${marker}"}`, `X-API-Key: ${marker}`, `Set-Cookie: example=${marker}`, `https://account:${marker}@gallery.example/`, `{"log":{"entries":[],"example":"${marker}"}}`]) {
        await writeFile(join(root, "tour.txt"), text);
        const result = createRun([], settings, new Date(), root, (config, project) => prepareWebsiteReference(config, project, async url => { visits.push(url); return { reference: "public", files: [], summary: "" }; }, {}));
        await expect(result).rejects.toThrow("credentials or a browser traffic export");
        await expect(result).rejects.not.toThrow(marker);
      }
      expect(visits).toEqual([]);
      expect(await readdir(settings.out)).toEqual([]);
    } finally { await rm(settings.out, { recursive: true, force: true }); }
  });
});

test("only a bounded UTF-8 regular file inside the project can be attached", async () => {
  await withProject(async root => {
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(root, "outside.md"), guide);
    await symlink(join(root, "outside.md"), join(project, "linked.md"));
    await writeFile(join(project, ".env"), "not a walkthrough");
    await symlink(join(project, ".env"), join(project, "settings.md"));
    await mkdir(join(project, "directory.md"));
    for (const path of ["../outside.md", join(root, "outside.md"), "linked.md", "settings.md", "directory.md", "missing.md", "https://gallery.example/walkthrough.md"]) {
      await expect(readMimicGuide(project, path)).rejects.toThrow(/project/);
    }
    const file = join(project, "tour.txt");
    for (const content of [Buffer.from([0xff, 0xfe]), Buffer.from("left\u0000right")]) {
      await writeFile(file, content);
      await expect(readMimicGuide(project, "tour.txt")).rejects.toThrow("UTF-8");
    }
    await writeFile(file, " \r\n");
    await expect(readMimicGuide(project, "tour.txt")).rejects.toThrow("empty");
    await writeFile(file, "A".repeat(MIMIC_GUIDE_MAX_BYTES - 3) + "END");
    expect(await readMimicGuide(project, "tour.txt")).toContain("END\n");
    await writeFile(file, "é".repeat(MIMIC_GUIDE_MAX_BYTES / 2 + 1));
    await expect(readMimicGuide(project, "tour.txt")).rejects.toThrow("32 KiB");
  });
});

test("sign-in material in public reference URLs is rejected in the form and transport, including redirect destinations", () => {
  for (const suffix of ["?api_key=fixture-value", "?X-Amz-Signature=fixture-value", "#access_token=fixture-value", "#/welcome?session_id=fixture-value", "?code=fixture-code&state=login"]) {
    const url = `https://gallery.example/${suffix}`;
    expect(mimicUrlProblem(url)).toContain("without credentials");
    expect(() => networkUrl(url)).toThrow("without credentials");
  }
  expect(mimicUrlProblem("https://gallery.example/catalog?tag=ceramics#spring")).toBeUndefined();
});

test("redactIssuedSecrets redacts full PEM private key blocks and truncated PEM headers while keeping detection intact", () => {
  const rsaKey = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg1234567890abcd",
    "SECOND_LINE_OF_SECRET_KEY_MATERIAL_SHOULD_NOT_SURVIVE",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const pkcs8Key = "-----BEGIN PRIVATE KEY-----\r\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\r\n-----END PRIVATE KEY-----";
  const source = `const a = \`${rsaKey}\`;\nconst keep = "ok";\nconst b = \`${pkcs8Key}\`;\n`;
  const redacted = redactIssuedSecrets(source);
  expect(redacted).toBe('const a = `[REDACTED]`;\nconst keep = "ok";\nconst b = `[REDACTED]`;\n');
  expect(redacted).not.toContain("MIIEpAIBAAKCAQEA");
  expect(redacted).not.toContain("SECOND_LINE_OF_SECRET_KEY_MATERIAL");
  expect(redacted).not.toContain("END RSA PRIVATE KEY");
  expect(redacted).not.toContain("MIIEvQIBADANBg");

  const truncated = "const partial = `-----BEGIN EC PRIVATE KEY-----\n";
  expect(redactIssuedSecrets(truncated)).toBe("const partial = `[REDACTED]\n");

  expect(hasCredentialMaterial(rsaKey)).toBe(true);
  expect(hasCredentialMaterial(pkcs8Key)).toBe(true);
  expect(hasCredentialMaterial(truncated)).toBe(true);
  expect(hasCredentialMaterial("-----BEGIN CERTIFICATE-----\nMIIBIjAN\n-----END CERTIFICATE-----")).toBe(false);
});
