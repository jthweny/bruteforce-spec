import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HttpsOriginSchema,
  PolicyDigestSchema,
  type TokenRequirement,
} from "../src/site-mapping/schema.ts";
import {
  EncryptedFileVault,
  SITE_MAPPING_VAULT_KEY_ENV,
  VaultError,
} from "../src/site-mapping/vault.ts";

const NOW = new Date("2026-01-01T10:30:00.000Z");
const TOKEN_EXPIRY = "2026-01-01T20:00:00.000Z";
const POLICY_EXPIRY = "2026-01-01T18:00:00.000Z";
const ORIGIN = HttpsOriginSchema.parse("https://api.example.com");
const POLICY_DIGEST = PolicyDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const temporaryDirectories: string[] = [];
const openVaults = new Set<EncryptedFileVault>();

const temporaryPath = async (name = "vault.json") => {
  const directory = await mkdtemp(join(tmpdir(), "site-mapping-vault-"));
  temporaryDirectories.push(directory);
  return { directory, path: join(directory, name) };
};

const keyEnvironment = () => ({
  [SITE_MAPPING_VAULT_KEY_ENV]: randomBytes(32).toString("base64"),
});

const openVault = async (path: string, environment: Readonly<Record<string, string | undefined>>) => {
  const vault = await EncryptedFileVault.open({ path, environment, now: () => NOW });
  openVaults.add(vault);
  return vault;
};

const tokenInput = (token = randomBytes(32).toString("base64url")) => ({
  token,
  tokenType: "oauth_access_token" as const,
  origin: ORIGIN,
  scopes: ["projects:read"],
  expiresAt: TOKEN_EXPIRY,
});

const requirementFor = (tokenRef: TokenRequirement["tokenRef"]): TokenRequirement => ({
  tokenRef,
  tokenType: "oauth_access_token",
  origin: ORIGIN,
  scopes: ["projects:read"],
});

afterEach(async () => {
  await Promise.allSettled([...openVaults].map((vault) => vault.close()));
  openVaults.clear();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("encrypted site-mapping vault", () => {
  test("creates a mode-0700 parent and persists only mode-0600 authenticated ciphertext", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-mapping-vault-root-"));
    temporaryDirectories.push(root);
    const parent = join(root, "private");
    const path = join(parent, "vault.json");
    const token = randomBytes(32).toString("base64url");
    const vault = await openVault(path, keyEnvironment());
    const metadata = await vault.storeBearerToken(tokenInput(token));

    expect((await lstat(parent)).mode & 0o777).toBe(0o700);
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    const bytes = await readFile(path);
    expect(bytes.toString("utf8")).not.toContain(token);
    expect(metadata.tokenType).toBe("oauth_access_token");
    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ version: 1, algorithm: "AES-256-GCM" });
  });

  test("enforces one live owner and releases the PID lock on close", async () => {
    const { path } = await temporaryPath();
    const environment = keyEnvironment();
    const first = await openVault(path, environment);
    const metadata = await first.storeBearerToken(tokenInput());
    await expect(EncryptedFileVault.open({ path, environment, now: () => NOW })).rejects.toMatchObject({ code: "VAULT_IN_USE" });

    await first.close();
    const second = await openVault(path, environment);
    expect(await second.tokenMetadata(metadata.tokenRef)).toEqual(metadata);
    await second.close();
    expect(() => second.tokenMetadata(metadata.tokenRef)).toThrow(VaultError);
  });

  test("rejects unsafe, symlink, and non-directory parents", async () => {
    const { directory } = await temporaryPath();
    const environment = keyEnvironment();
    const unsafe = join(directory, "unsafe");
    await mkdir(unsafe, { mode: 0o755 });
    await chmod(unsafe, 0o755);
    await expect(EncryptedFileVault.open({ path: join(unsafe, "vault.json"), environment, now: () => NOW })).rejects.toMatchObject({ code: "FILE_UNSAFE" });

    const target = join(directory, "target");
    await mkdir(target, { mode: 0o700 });
    const link = join(directory, "link");
    await symlink(target, link);
    await expect(EncryptedFileVault.open({ path: join(link, "vault.json"), environment, now: () => NOW })).rejects.toMatchObject({ code: "FILE_UNSAFE" });

    const fileParent = join(directory, "file-parent");
    await writeFile(fileParent, "x", { mode: 0o600 });
    await expect(EncryptedFileVault.open({ path: join(fileParent, "vault.json"), environment, now: () => NOW })).rejects.toMatchObject({ code: "FILE_UNSAFE" });
  });

  test("rejects wrong keys and tampered ciphertext without plaintext fallback", async () => {
    const { path } = await temporaryPath();
    const environment = keyEnvironment();
    const vault = await openVault(path, environment);
    await vault.storeBearerToken(tokenInput());
    await vault.close();

    await expect(EncryptedFileVault.open({ path, environment: keyEnvironment(), now: () => NOW })).rejects.toMatchObject({ code: "VAULT_DECRYPT_FAILED" });
    const envelope = JSON.parse(await readFile(path, "utf8")) as { ciphertext: string } & Record<string, unknown>;
    envelope.ciphertext = `${envelope.ciphertext[0] === "A" ? "B" : "A"}${envelope.ciphertext.slice(1)}`;
    await writeFile(path, JSON.stringify(envelope), { mode: 0o600 });
    await expect(EncryptedFileVault.open({ path, environment, now: () => NOW })).rejects.toMatchObject({ code: "VAULT_DECRYPT_FAILED" });
  });

  test("serializes concurrent mutations with a fresh IV", async () => {
    const { path } = await temporaryPath();
    const vault = await openVault(path, keyEnvironment());
    const before = JSON.parse(await readFile(path, "utf8")) as { iv: string };
    const metadata = await Promise.all(Array.from({ length: 8 }, () => vault.storeBearerToken(tokenInput())));
    const after = JSON.parse(await readFile(path, "utf8")) as { iv: string };
    expect(after.iv).not.toBe(before.iv);
    expect(new Set(metadata.map((entry) => entry.tokenRef)).size).toBe(8);
  });

  test("binds exact credential kind, origin, scopes, and expiry", async () => {
    const { path } = await temporaryPath();
    const vault = await openVault(path, keyEnvironment());
    const metadata = await vault.storeBearerToken(tokenInput());
    await expect(vault.bindPolicy({
      policyDigest: POLICY_DIGEST,
      policyExpiresAt: POLICY_EXPIRY,
      requirements: [{ ...requirementFor(metadata.tokenRef), tokenType: "api_key" }],
    })).rejects.toMatchObject({ code: "TOKEN_BINDING_MISMATCH" });

    await vault.bindPolicy({
      policyDigest: POLICY_DIGEST,
      policyExpiresAt: POLICY_EXPIRY,
      requirements: [requirementFor(metadata.tokenRef)],
    });
    expect((await vault.tokenMetadata(metadata.tokenRef)).boundPolicyDigest).toBe(POLICY_DIGEST);
  });

  test("persists revocation and purges policy-bound tokens", async () => {
    const { path } = await temporaryPath();
    const environment = keyEnvironment();
    const vault = await openVault(path, environment);
    const metadata = await vault.storeBearerToken(tokenInput());
    await vault.bindPolicy({
      policyDigest: POLICY_DIGEST,
      policyExpiresAt: POLICY_EXPIRY,
      requirements: [requirementFor(metadata.tokenRef)],
    });
    await vault.finishPolicy({ policyDigest: POLICY_DIGEST, reason: "completed", at: NOW });
    await vault.close();

    const reopened = await openVault(path, environment);
    expect(await reopened.isPolicyRevoked(POLICY_DIGEST)).toBe(true);
    await expect(reopened.tokenMetadata(metadata.tokenRef)).rejects.toMatchObject({ code: "TOKEN_NOT_FOUND" });
  });

  test("withBearerToken releases the exclusive queue before running use, allowing parallel reads and mutations", async () => {
    const { path } = await temporaryPath();
    const vault = await openVault(path, keyEnvironment());
    const firstToken = randomBytes(32).toString("base64url");
    const metadata = await vault.storeBearerToken(tokenInput(firstToken));
    await vault.bindPolicy({
      policyDigest: POLICY_DIGEST,
      policyExpiresAt: POLICY_EXPIRY,
      requirements: [requirementFor(metadata.tokenRef)],
    });

    const firstEntered = Promise.withResolvers<void>();
    const secondEntered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const firstCall = vault.withBearerToken({
      policyDigest: POLICY_DIGEST,
      tokenRef: metadata.tokenRef,
      now: NOW,
      use: async (token) => {
        firstEntered.resolve();
        await release.promise;
        return token;
      },
    });
    await firstEntered.promise;

    // Second withBearerToken enters use concurrently without waiting for the first call.
    const secondCall = vault.withBearerToken({
      policyDigest: POLICY_DIGEST,
      tokenRef: metadata.tokenRef,
      now: NOW,
      use: async (token) => {
        secondEntered.resolve();
        await release.promise;
        return token;
      },
    });
    await secondEntered.promise;

    // Read and mutation operations complete immediately while use callbacks are suspended.
    expect((await vault.tokenMetadata(metadata.tokenRef)).tokenRef).toBe(metadata.tokenRef);
    expect(await vault.isPolicyRevoked(POLICY_DIGEST)).toBe(false);
    await vault.finishPolicy({ policyDigest: POLICY_DIGEST, reason: "cancelled", at: NOW });
    expect(await vault.isPolicyRevoked(POLICY_DIGEST)).toBe(true);

    // Subsequent withBearerToken calls observe the revocation immediately.
    await expect(vault.withBearerToken({
      policyDigest: POLICY_DIGEST,
      tokenRef: metadata.tokenRef,
      now: NOW,
      use: async () => "unexpected",
    })).rejects.toMatchObject({ code: "POLICY_REVOKED" });

    release.resolve();
    expect(await Promise.all([firstCall, secondCall])).toEqual([firstToken, firstToken]);
  });
});
