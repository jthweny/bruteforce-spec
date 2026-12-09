import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadSavedCredentials, savedCredentialsFile, siteMappingSecretsStatus, updateSavedCredentials, withoutSiteMappingSecrets } from "../src/env.ts";

/** A private store folder; `env` is one process's environment pointed at it. */
const store = async (extra: NodeJS.ProcessEnv = {}) => {
  const root = await mkdtemp(join(tmpdir(), "bruteforce-env-"));
  const env: NodeJS.ProcessEnv = { BRUTEFORCE_SPEC_SITE_MAPPING_DIR: root, ...extra };
  return { root, env, file: savedCredentialsFile(env) };
};

test("loads only known site-mapping keys without overriding the process environment or exposing values", async () => {
  const fileApiKey = randomBytes(24).toString("base64url");
  const existingApiKey = randomBytes(24).toString("base64url");
  const brokerKey = randomBytes(32).toString("base64");
  const { root, env, file } = await store({ BROWSERBASE_API_KEY: existingApiKey });
  try {
    await writeFile(file, [
      `BROWSERBASE_API_KEY=${fileApiKey}`,
      "BROWSERBASE_PROJECT_ID=project-fixture",
      `BRUTEFORCE_SPEC_BROKER_KEY=${brokerKey}`,
      "UNRELATED_VALUE=ignored",
    ].join("\n"), { mode: 0o600 });
    await loadSavedCredentials(env);
    expect(env).toEqual({
      BRUTEFORCE_SPEC_SITE_MAPPING_DIR: root,
      BROWSERBASE_API_KEY: existingApiKey,
      BROWSERBASE_PROJECT_ID: "project-fixture",
      BRUTEFORCE_SPEC_BROKER_KEY: brokerKey,
    });
    const status = siteMappingSecretsStatus(env);
    expect(status).toEqual({
      browserbase: { apiKeyConfigured: true, projectIdConfigured: true, ready: true },
      brokerVault: { keyConfigured: true },
    });
    const visible = JSON.stringify(status);
    expect(visible).not.toContain(existingApiKey);
    expect(visible).not.toContain(fileApiKey);
    expect(visible).not.toContain(brokerKey);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("credentials saved once are configured in every later process, whichever project it starts in", async () => {
  const { root, env } = await store();
  const apiKey = randomBytes(24).toString("base64url");
  try {
    await updateSavedCredentials({ browserbaseApiKey: apiKey, browserbaseProjectId: "project-one" }, env);
    // A dashboard restarted in another project: a fresh environment and no file in that project.
    const later: NodeJS.ProcessEnv = { BRUTEFORCE_SPEC_SITE_MAPPING_DIR: root };
    expect(siteMappingSecretsStatus(later).browserbase.ready).toBe(false);
    await loadSavedCredentials(later);
    expect(siteMappingSecretsStatus(later).browserbase).toEqual({ apiKeyConfigured: true, projectIdConfigured: true, ready: true });
    expect(later.BROWSERBASE_API_KEY).toBe(apiKey);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a missing file is optional while an oversized file fails before parsing", async () => {
  const { root, env, file } = await store();
  try {
    await loadSavedCredentials(env);
    expect(env).toEqual({ BRUTEFORCE_SPEC_SITE_MAPPING_DIR: root });
    await writeFile(file, "A".repeat(64 * 1024 + 1), { mode: 0o600 });
    await expect(loadSavedCredentials(env)).rejects.toThrow("64 KiB");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("rejects symlinks and broadly readable secret files", async () => {
  if (process.platform === "win32") return;
  const { root, env, file } = await store();
  const outside = join(root, "outside");
  try {
    await writeFile(outside, "BROWSERBASE_API_KEY=outside", { mode: 0o600 });
    await symlink(outside, file);
    await expect(loadSavedCredentials(env)).rejects.toThrow("must be a regular file with mode 0600");
    await rm(file);
    await writeFile(file, "BROWSERBASE_PROJECT_ID=project", { mode: 0o600 });
    await chmod(file, 0o644);
    await expect(loadSavedCredentials(env)).rejects.toThrow("chmod 600");
    expect(env.BROWSERBASE_PROJECT_ID).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("atomically replaces and removes managed credentials while preserving unrelated env lines", async () => {
  const { root, env, file } = await store();
  const firstApiKey = randomBytes(24).toString("base64url");
  const nextApiKey = randomBytes(24).toString("base64url");
  const brokerKey = randomBytes(32).toString("base64");
  try {
    await writeFile(file, "# Keep this\nUNRELATED_VALUE=kept\n", { mode: 0o600 });
    expect(await updateSavedCredentials({
      browserbaseApiKey: firstApiKey,
      browserbaseProjectId: "project-one",
      brokerVaultKey: brokerKey,
    }, env)).toMatchObject({ browserbase: { ready: true }, brokerVault: { keyConfigured: true } });
    await updateSavedCredentials({ browserbaseApiKey: nextApiKey, browserbaseProjectId: null }, env);
    const saved = await readFile(file, "utf8");
    expect(saved).toContain("# Keep this");
    expect(saved).toContain("UNRELATED_VALUE=kept");
    expect(saved).toContain(`BROWSERBASE_API_KEY=${nextApiKey}`);
    expect(saved).toContain(`BRUTEFORCE_SPEC_BROKER_KEY=${brokerKey}`);
    expect(saved).not.toContain(firstApiKey);
    expect(saved).not.toContain("BROWSERBASE_PROJECT_ID=");
    expect(env).toMatchObject({ BROWSERBASE_API_KEY: nextApiKey, BRUTEFORCE_SPEC_BROKER_KEY: brokerKey });
    expect(env.BROWSERBASE_PROJECT_ID).toBeUndefined();
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("removes site-mapping credentials from model child environments", () => {
  const env = {
    PATH: "/bin",
    BROWSERBASE_API_KEY: randomBytes(24).toString("base64url"),
    BROWSERBASE_PROJECT_ID: "project-fixture",
    BRUTEFORCE_SPEC_BROKER_KEY: randomBytes(32).toString("base64"),
  };
  expect(withoutSiteMappingSecrets(env)).toEqual({ PATH: "/bin" });
  expect(env).toHaveProperty("BROWSERBASE_API_KEY");
});
