import {
  constants,
  type Stats,
} from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
  BROKER_ROOT_KEY_ENV,
  CanonicalTimestampSchema,
  HttpsOriginSchema,
  PolicyDigestSchema,
  TokenReferenceSchema,
  TokenTypeSchema,
  type HttpsOrigin,
  type PolicyDigest,
  type TokenReference,
  type TokenRequirement,
  type TokenType,
} from "./schema.ts";

export const SITE_MAPPING_VAULT_KEY_ENV = BROKER_ROOT_KEY_ENV;
export const MAX_VAULT_FILE_BYTES = 4 * 1_024 * 1_024;

const VAULT_AAD = Buffer.from("bruteforce-loop/site-mapping-vault/v1", "utf8");
const FINGERPRINT_INFO = Buffer.from("bruteforce-loop/site-mapping-token-fingerprint/v1", "utf8");
const EMPTY_HKDF_SALT = Buffer.alloc(0);
const TOKEN_PATTERN = /^[\x21-\x7e]{1,8192}$/;
const TOKEN_SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
const FINGERPRINT_PATTERN = /^hmac-sha256:[0-9a-f]{64}$/;

export type BearerTokenInput = {
  readonly token: string;
  readonly tokenType: TokenType;
  readonly origin: HttpsOrigin;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
};

export type TokenMetadata = {
  readonly tokenRef: TokenReference;
  readonly tokenType: TokenType;
  readonly origin: HttpsOrigin;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly boundPolicyDigest?: PolicyDigest;
};

export type SecretFingerprint = `hmac-sha256:${string}`;
export type PolicyFinishReason = "completed" | "cancelled" | "expired" | "failed";

export type VaultErrorCode =
  | "KEY_MISSING"
  | "KEY_INVALID"
  | "FILE_UNSAFE"
  | "VAULT_DECRYPT_FAILED"
  | "VAULT_CORRUPT"
  | "TOKEN_NOT_FOUND"
  | "TOKEN_EXPIRED"
  | "TOKEN_ALREADY_STORED"
  | "TOKEN_ALREADY_BOUND"
  | "TOKEN_BINDING_MISMATCH"
  | "POLICY_REVOKED"
  | "VAULT_IN_USE"
  | "VAULT_CLOSED"
  | "IO_FAILED";

const VAULT_ERROR_MESSAGES: Readonly<Record<VaultErrorCode, string>> = Object.freeze({
  KEY_MISSING: "The broker vault key is not configured",
  KEY_INVALID: "The broker vault key is invalid",
  FILE_UNSAFE: "The broker vault file is unsafe",
  VAULT_DECRYPT_FAILED: "The broker vault could not be decrypted",
  VAULT_CORRUPT: "The broker vault is corrupt",
  TOKEN_NOT_FOUND: "The bearer token was not found",
  TOKEN_EXPIRED: "The bearer token has expired",
  TOKEN_ALREADY_STORED: "The bearer token is already stored",
  TOKEN_ALREADY_BOUND: "The bearer token is already bound",
  TOKEN_BINDING_MISMATCH: "The bearer token does not satisfy the policy",
  POLICY_REVOKED: "The access policy is revoked",
  VAULT_IN_USE: "The broker vault is already open",
  VAULT_CLOSED: "The broker vault is closed",
  IO_FAILED: "The broker vault could not be persisted",
});

export class VaultError extends Error {
  readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode) {
    super(VAULT_ERROR_MESSAGES[code]);
    this.name = "VaultError";
    this.code = code;
  }
}
class UncertainVaultWriteError extends VaultError {
  constructor() {
    super("IO_FAILED");
  }
}

type VaultLock = {
  readonly path: string;
  readonly device: number;
  readonly inode: number;
};


const canonicalBase64Schema = (decodedBytes?: number) => z.string().min(1).max(MAX_VAULT_FILE_BYTES * 2).refine((value) => {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value && (decodedBytes === undefined || decoded.length === decodedBytes);
}, "Expected canonical base64");

const envelopeSchema = z.object({
  version: z.literal(1),
  algorithm: z.literal("AES-256-GCM"),
  iv: canonicalBase64Schema(12),
  ciphertext: canonicalBase64Schema(),
  tag: canonicalBase64Schema(16),
}).strict();

const tokenRecordSchema = z.object({
  tokenRef: TokenReferenceSchema,
  token: z.string().regex(TOKEN_PATTERN),
  fingerprint: z.string().regex(FINGERPRINT_PATTERN),
  origin: HttpsOriginSchema,
  tokenType: TokenTypeSchema,
  scopes: z.array(z.string().regex(TOKEN_SCOPE_PATTERN)).min(1).max(64),
  createdAt: CanonicalTimestampSchema,
  expiresAt: CanonicalTimestampSchema,
  boundPolicyDigest: PolicyDigestSchema.optional(),
}).strict().superRefine((record, context) => {
  if (new Set(record.scopes).size !== record.scopes.length) {
    context.addIssue({ code: "custom", message: "Token scopes must be unique", path: ["scopes"] });
  }
  if (Date.parse(record.createdAt) >= Date.parse(record.expiresAt)) {
    context.addIssue({ code: "custom", message: "Token expiry must follow creation", path: ["expiresAt"] });
  }
});

const revocationRecordSchema = z.object({
  policyDigest: PolicyDigestSchema,
  revokedAt: CanonicalTimestampSchema,
  reason: z.enum(["completed", "cancelled", "expired", "failed"]),
}).strict();

const vaultStateSchema = z.object({
  version: z.literal(1),
  tokens: z.array(tokenRecordSchema).max(4_096),
  revokedPolicies: z.array(revocationRecordSchema).max(16_384),
}).strict().superRefine((state, context) => {
  const tokenReferences = new Set<string>();
  const fingerprints = new Set<string>();
  for (let index = 0; index < state.tokens.length; index += 1) {
    const token = state.tokens[index];
    if (token === undefined) continue;
    if (tokenReferences.has(token.tokenRef)) context.addIssue({ code: "custom", message: "Duplicate token reference", path: ["tokens", index, "tokenRef"] });
    if (fingerprints.has(token.fingerprint)) context.addIssue({ code: "custom", message: "Duplicate token fingerprint", path: ["tokens", index, "fingerprint"] });
    tokenReferences.add(token.tokenRef);
    fingerprints.add(token.fingerprint);
  }

  const revokedPolicies = new Set<string>();
  for (let index = 0; index < state.revokedPolicies.length; index += 1) {
    const revocation = state.revokedPolicies[index];
    if (revocation === undefined) continue;
    if (revokedPolicies.has(revocation.policyDigest)) context.addIssue({ code: "custom", message: "Duplicate policy revocation", path: ["revokedPolicies", index, "policyDigest"] });
    revokedPolicies.add(revocation.policyDigest);
  }
});

type VaultState = z.infer<typeof vaultStateSchema>;
type TokenRecord = z.infer<typeof tokenRecordSchema>;

type MutationResult<Result> = {
  readonly state: VaultState;
  readonly result: Result;
};

const isErrorCode = (error: unknown, code: string): boolean => {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === code;
};

const parseVaultKey = (environment: Readonly<Record<string, string | undefined>>): Buffer => {
  const encoded = environment[SITE_MAPPING_VAULT_KEY_ENV];
  if (encoded === undefined || encoded === "") throw new VaultError("KEY_MISSING");
  if (!/^(?:[A-Za-z0-9+/]{4}){10}[A-Za-z0-9+/]{3}=$/.test(encoded)) throw new VaultError("KEY_INVALID");

  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) {
    key.fill(0);
    throw new VaultError("KEY_INVALID");
  }
  return key;
};

const deriveFingerprintKey = (vaultKey: Buffer): Buffer => Buffer.from(hkdfSync(
  "sha256",
  vaultKey,
  EMPTY_HKDF_SALT,
  FINGERPRINT_INFO,
  32,
));

const fingerprintToken = (token: string, fingerprintKey: Buffer): SecretFingerprint => `hmac-sha256:${createHmac("sha256", fingerprintKey).update(token, "utf8").digest("hex")}`;

const fingerprintsEqual = (left: string, right: string): boolean => {
  if (!FINGERPRINT_PATTERN.test(left) || !FINGERPRINT_PATTERN.test(right)) return false;
  const leftBytes = Buffer.from(left.slice("hmac-sha256:".length), "hex");
  const rightBytes = Buffer.from(right.slice("hmac-sha256:".length), "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

const assertSafeFileStats = (stats: Stats): void => {
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_VAULT_FILE_BYTES || (stats.mode & 0o077) !== 0) {
    throw new VaultError("FILE_UNSAFE");
  }
};
const assertSafeDirectoryStats = (stats: Stats): void => {
  if (!stats.isDirectory() || stats.isSymbolicLink() || (stats.mode & 0o777) !== 0o700) {
    throw new VaultError("FILE_UNSAFE");
  }
};

const assertSafeLockStats = (stats: Stats): void => {
  if (!stats.isFile() || stats.size <= 0 || stats.size > 128 || (stats.mode & 0o777) !== 0o600) {
    throw new VaultError("FILE_UNSAFE");
  }
};

const ensureSafeParentDirectory = async (path: string): Promise<void> => {
  const directory = dirname(path);
  let created = false;
  try {
    await mkdir(directory, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (!isErrorCode(error, "EEXIST")) throw new VaultError("IO_FAILED");
  }
  if (created) {
    try {
      await chmod(directory, 0o700);
    } catch {
      throw new VaultError("IO_FAILED");
    }
  }

  let handle: FileHandle | undefined;
  try {
    const pathStats = await lstat(directory);
    assertSafeDirectoryStats(pathStats);
    handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    assertSafeDirectoryStats(await handle.stat());
    await handle.close();
    handle = undefined;
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("FILE_UNSAFE");
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The directory has already been rejected.
      }
    }
  }
};

const syncSafeDirectory = async (directory: string): Promise<void> => {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    assertSafeDirectoryStats(await handle.stat());
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("IO_FAILED");
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The caller treats directory durability as failed.
      }
    }
  }
};

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrorCode(error, "ESRCH");
  }
};

const readExistingLock = async (path: string): Promise<{ readonly pid: number; readonly stats: Stats }> => {
  let handle: FileHandle | undefined;
  try {
    const pathStats = await lstat(path);
    assertSafeLockStats(pathStats);
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await handle.stat();
    assertSafeLockStats(stats);
    const bytes = await handle.readFile();
    await handle.close();
    handle = undefined;
    try {
      const record = z.object({ version: z.literal(1), pid: z.number().int().positive() }).strict().parse(JSON.parse(bytes.toString("utf8")));
      bytes.fill(0);
      return { pid: record.pid, stats };
    } catch {
      bytes.fill(0);
      throw new VaultError("FILE_UNSAFE");
    }
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("FILE_UNSAFE");
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The lock has already been rejected.
      }
    }
  }
};

const acquireVaultLock = async (path: string): Promise<VaultLock> => {
  const lockPath = `${path}.lock`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let handle: FileHandle | undefined;
    let created = false;
    try {
      handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify({ version: 1, pid: process.pid }), "utf8");
      await handle.sync();
      const stats = await handle.stat();
      assertSafeLockStats(stats);
      await handle.close();
      handle = undefined;
      await syncSafeDirectory(dirname(path));
      return { path: lockPath, device: stats.dev, inode: stats.ino };
    } catch (error) {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch {
          // Lock acquisition is already failing.
        }
      }
      if (created) {
        try {
          await unlink(lockPath);
        } catch (cleanupError) {
          if (!isErrorCode(cleanupError, "ENOENT")) throw new VaultError("IO_FAILED");
        }
      }
      if (!isErrorCode(error, "EEXIST")) {
        if (error instanceof VaultError) throw error;
        throw new VaultError("IO_FAILED");
      }
    }

    const existing = await readExistingLock(lockPath);
    if (processIsAlive(existing.pid)) throw new VaultError("VAULT_IN_USE");
    const current = await lstat(lockPath);
    if (current.dev === existing.stats.dev && current.ino === existing.stats.ino) {
      await unlink(lockPath);
      await syncSafeDirectory(dirname(path));
    }
  }
  throw new VaultError("VAULT_IN_USE");
};

const releaseVaultLock = async (lock: VaultLock): Promise<void> => {
  let stats: Stats;
  try {
    stats = await lstat(lock.path);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return;
    throw new VaultError("IO_FAILED");
  }
  if (!stats.isFile() || stats.dev !== lock.device || stats.ino !== lock.inode) throw new VaultError("FILE_UNSAFE");
  try {
    await unlink(lock.path);
    await syncSafeDirectory(dirname(lock.path));
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("IO_FAILED");
  }
};

const readVaultBytes = async (path: string): Promise<Buffer | undefined> => {
  try {
    const pathStats = await lstat(path);
    assertSafeFileStats(pathStats);
  } catch (error) {
    if (error instanceof VaultError) throw error;
    if (isErrorCode(error, "ENOENT")) return undefined;
    throw new VaultError("IO_FAILED");
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await handle.stat();
    assertSafeFileStats(stats);
    const bytes = await handle.readFile();
    if (bytes.length !== stats.size || bytes.length > MAX_VAULT_FILE_BYTES) {
      bytes.fill(0);
      throw new VaultError("FILE_UNSAFE");
    }
    return bytes;
  } catch (error) {
    if (error instanceof VaultError) throw error;
    if (isErrorCode(error, "ELOOP")) throw new VaultError("FILE_UNSAFE");
    throw new VaultError("IO_FAILED");
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // A failed close cannot make successfully authenticated bytes less safe.
      }
    }
  }
};

const decryptState = (bytes: Buffer, key: Buffer, fingerprintKey: Buffer): VaultState => {
  let envelope: z.infer<typeof envelopeSchema>;
  try {
    envelope = envelopeSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new VaultError("VAULT_CORRUPT");
  } finally {
    bytes.fill(0);
  }

  const iv = Buffer.from(envelope.iv, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(VAULT_AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    iv.fill(0);
    ciphertext.fill(0);
    tag.fill(0);
    throw new VaultError("VAULT_DECRYPT_FAILED");
  }
  iv.fill(0);
  ciphertext.fill(0);
  tag.fill(0);

  try {
    const state = vaultStateSchema.parse(JSON.parse(plaintext.toString("utf8")));
    for (const token of state.tokens) {
      if (!fingerprintsEqual(token.fingerprint, fingerprintToken(token.token, fingerprintKey))) {
        throw new VaultError("VAULT_CORRUPT");
      }
    }
    return state;
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("VAULT_CORRUPT");
  } finally {
    plaintext.fill(0);
  }
};

const encryptState = (state: VaultState, key: Buffer): Buffer => {
  const plaintext = Buffer.from(JSON.stringify(state), "utf8");
  const iv = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(VAULT_AAD);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = Buffer.from(JSON.stringify({
      version: 1,
      algorithm: "AES-256-GCM",
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      tag: tag.toString("base64"),
    }), "utf8");
    ciphertext.fill(0);
    tag.fill(0);
    if (envelope.length > MAX_VAULT_FILE_BYTES) {
      envelope.fill(0);
      throw new VaultError("IO_FAILED");
    }
    return envelope;
  } finally {
    plaintext.fill(0);
    iv.fill(0);
  }
};

const removeTemporaryFile = async (path: string): Promise<void> => {
  try {
    await unlink(path);
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) {
      // The original persistence failure remains authoritative and sanitized.
    }
  }
};

const persistState = async (path: string, state: VaultState, key: Buffer): Promise<VaultState> => {
  let checkedState: VaultState;
  try {
    checkedState = vaultStateSchema.parse(state);
  } catch {
    throw new VaultError("VAULT_CORRUPT");
  }

  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomBytes(16).toString("hex")}.tmp`);
  const encrypted = encryptState(checkedState, key);
  let fileHandle: FileHandle | undefined;
  let renamed = false;

  try {
    fileHandle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await fileHandle.chmod(0o600);
    await fileHandle.writeFile(encrypted);
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = undefined;
    await rename(temporary, path);
    renamed = true;
    await syncSafeDirectory(directory);
    return checkedState;
  } catch (error) {
    if (renamed) throw new UncertainVaultWriteError();
    if (error instanceof VaultError) throw error;
    throw new VaultError("IO_FAILED");
  } finally {
    encrypted.fill(0);
    if (fileHandle !== undefined) {
      try {
        await fileHandle.close();
      } catch {
        // The persistence operation is already failing and remains fail-closed.
      }
    }
    if (!renamed) await removeTemporaryFile(temporary);
  }
};

const initialState = (): VaultState => ({ version: 1, tokens: [], revokedPolicies: [] });

const tokenMetadata = (record: TokenRecord): TokenMetadata => {
  const metadata: TokenMetadata = {
    tokenRef: record.tokenRef,
    tokenType: record.tokenType,
    origin: record.origin,
    scopes: Object.freeze([...record.scopes]),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(record.boundPolicyDigest === undefined ? {} : { boundPolicyDigest: record.boundPolicyDigest }),
  };
  return Object.freeze(metadata);
};

const sameStringSet = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  const rightValues = new Set(right);
  return left.every((value) => rightValues.has(value));
};

const validateTokenInput = (input: BearerTokenInput): BearerTokenInput => {
  const schema = z.object({
    token: z.string().regex(TOKEN_PATTERN),
    tokenType: TokenTypeSchema,
    origin: HttpsOriginSchema,
    scopes: z.array(z.string().regex(TOKEN_SCOPE_PATTERN)).min(1).max(64),
    expiresAt: CanonicalTimestampSchema,
  }).strict().superRefine((value, context) => {
    if (new Set(value.scopes).size !== value.scopes.length) {
      context.addIssue({ code: "custom", message: "Token scopes must be unique", path: ["scopes"] });
    }
  });

  try {
    const serialized = JSON.stringify(input);
    if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > 32_768) throw new VaultError("TOKEN_BINDING_MISMATCH");
    return schema.parse(JSON.parse(serialized));
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("TOKEN_BINDING_MISMATCH");
  }
};

const validateRequirement = (requirement: TokenRequirement): TokenRequirement => {
  try {
    const tokenRef = TokenReferenceSchema.parse(requirement.tokenRef);
    const tokenType = TokenTypeSchema.parse(requirement.tokenType);
    const origin = HttpsOriginSchema.parse(requirement.origin);
    const scopes = z.array(z.string().regex(TOKEN_SCOPE_PATTERN)).min(1).max(64).parse(requirement.scopes);
    if (new Set(scopes).size !== scopes.length) throw new VaultError("TOKEN_BINDING_MISMATCH");
    return Object.freeze({ tokenRef, tokenType, origin, scopes: Object.freeze([...scopes]) });
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("TOKEN_BINDING_MISMATCH");
  }
};

export class EncryptedFileVault {
  readonly #path: string;
  readonly #key: Buffer;
  readonly #fingerprintKey: Buffer;
  readonly #now: () => Date;
  readonly #lock: VaultLock;
  #state: VaultState;
  #operationTail: Promise<void> = Promise.resolve();
  #closePromise: Promise<void> | undefined;
  #closed = false;
  #poisoned = false;

  private constructor(options: {
    readonly path: string;
    readonly key: Buffer;
    readonly fingerprintKey: Buffer;
    readonly state: VaultState;
    readonly now: () => Date;
    readonly lock: VaultLock;
  }) {
    this.#path = options.path;
    this.#key = options.key;
    this.#fingerprintKey = options.fingerprintKey;
    this.#state = options.state;
    this.#now = options.now;
    this.#lock = options.lock;
  }

  static async open(options: {
    readonly path: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly now?: () => Date;
  }): Promise<EncryptedFileVault> {
    const key = parseVaultKey(options.environment ?? process.env);
    const fingerprintKey = deriveFingerprintKey(key);
    const now = options.now ?? (() => new Date());
    let lock: VaultLock | undefined;

    try {
      await ensureSafeParentDirectory(options.path);
      lock = await acquireVaultLock(options.path);
      const encrypted = await readVaultBytes(options.path);
      let state = encrypted === undefined ? initialState() : decryptState(encrypted, key, fingerprintKey);
      const nowMs = now().getTime();
      if (!Number.isFinite(nowMs)) throw new VaultError("VAULT_CORRUPT");
      const revoked = new Set(state.revokedPolicies.map((entry) => entry.policyDigest));
      const retainedTokens = state.tokens.filter((token) => Date.parse(token.expiresAt) > nowMs
        && (token.boundPolicyDigest === undefined || !revoked.has(token.boundPolicyDigest)));
      const needsPersist = encrypted === undefined || retainedTokens.length !== state.tokens.length;
      if (needsPersist) state = await persistState(options.path, { ...state, tokens: retainedTokens }, key);
      return new EncryptedFileVault({ path: options.path, key, fingerprintKey, state, now, lock });
    } catch (error) {
      let lockReleaseFailed = false;
      if (lock !== undefined) {
        try {
          await releaseVaultLock(lock);
        } catch {
          lockReleaseFailed = true;
        }
      }
      key.fill(0);
      fingerprintKey.fill(0);
      if (lockReleaseFailed) throw new VaultError("IO_FAILED");
      if (error instanceof VaultError) throw error;
      throw new VaultError("IO_FAILED");
    }
  }

  storeBearerToken(input: BearerTokenInput): Promise<TokenMetadata> {
    this.#assertUsable();
    const checked = validateTokenInput(input);
    return this.#mutate(async (state) => {
      const now = this.#now();
      const nowMs = now.getTime();
      if (!Number.isFinite(nowMs) || Date.parse(checked.expiresAt) <= nowMs) throw new VaultError("TOKEN_EXPIRED");
      const fingerprint = fingerprintToken(checked.token, this.#fingerprintKey);
      if (state.tokens.some((token) => fingerprintsEqual(token.fingerprint, fingerprint))) {
        throw new VaultError("TOKEN_ALREADY_STORED");
      }

      let tokenRef: TokenReference;
      do {
        tokenRef = TokenReferenceSchema.parse(`tok_${randomBytes(16).toString("base64url")}`);
      } while (state.tokens.some((token) => token.tokenRef === tokenRef));

      const record = tokenRecordSchema.parse({
        tokenRef,
        token: checked.token,
        tokenType: checked.tokenType,
        fingerprint,
        origin: checked.origin,
        scopes: [...checked.scopes].sort(),
        createdAt: now.toISOString(),
        expiresAt: checked.expiresAt,
      });
      return {
        state: { ...state, tokens: [...state.tokens, record] },
        result: tokenMetadata(record),
      };
    });
  }

  tokenMetadata(tokenRef: TokenReference): Promise<TokenMetadata> {
    this.#assertUsable();
    const checkedReference = TokenReferenceSchema.parse(tokenRef);
    return this.#exclusive(async () => {
      const record = this.#state.tokens.find((token) => token.tokenRef === checkedReference);
      if (record === undefined) throw new VaultError("TOKEN_NOT_FOUND");
      if (Date.parse(record.expiresAt) <= this.#now().getTime()) throw new VaultError("TOKEN_EXPIRED");
      return tokenMetadata(record);
    });
  }

  bindPolicy(input: {
    readonly policyDigest: PolicyDigest;
    readonly policyExpiresAt: string;
    readonly requirements: readonly TokenRequirement[];
  }): Promise<void> {
    this.#assertUsable();
    let policyDigest: PolicyDigest;
    let policyExpiresAt: string;
    let requirements: readonly TokenRequirement[];
    try {
      policyDigest = PolicyDigestSchema.parse(input.policyDigest);
      policyExpiresAt = CanonicalTimestampSchema.parse(input.policyExpiresAt);
      requirements = Object.freeze(input.requirements.map(validateRequirement));
      if (requirements.length === 0) throw new VaultError("TOKEN_BINDING_MISMATCH");
      if (new Set(requirements.map((requirement) => requirement.tokenRef)).size !== requirements.length) {
        throw new VaultError("TOKEN_BINDING_MISMATCH");
      }
    } catch (error) {
      if (error instanceof VaultError) throw error;
      throw new VaultError("TOKEN_BINDING_MISMATCH");
    }

    return this.#mutate(async (state) => {
      if (state.revokedPolicies.some((entry) => entry.policyDigest === policyDigest)) throw new VaultError("POLICY_REVOKED");
      const expiryMs = Date.parse(policyExpiresAt);
      if (expiryMs <= this.#now().getTime()) throw new VaultError("TOKEN_BINDING_MISMATCH");

      const requiredReferences = new Set<TokenReference>();
      for (const requirement of requirements) {
        const token = state.tokens.find((record) => record.tokenRef === requirement.tokenRef);
        if (token === undefined) throw new VaultError("TOKEN_NOT_FOUND");
        if (token.boundPolicyDigest !== undefined && token.boundPolicyDigest !== policyDigest) throw new VaultError("TOKEN_ALREADY_BOUND");
        if (token.tokenType !== requirement.tokenType
          || token.origin !== requirement.origin
          || !sameStringSet(token.scopes, requirement.scopes)
          || Date.parse(token.expiresAt) < expiryMs) {
          throw new VaultError("TOKEN_BINDING_MISMATCH");
        }
        requiredReferences.add(token.tokenRef);
      }

      let changed = false;
      const tokens = state.tokens.map((token) => {
        if (!requiredReferences.has(token.tokenRef) || token.boundPolicyDigest === policyDigest) return token;
        changed = true;
        return { ...token, boundPolicyDigest: policyDigest };
      });
      return {
        state: changed ? { ...state, tokens } : state,
        result: undefined,
      };
    });
  }

  isPolicyRevoked(policyDigest: PolicyDigest): Promise<boolean> {
    this.#assertUsable();
    const checkedDigest = PolicyDigestSchema.parse(policyDigest);
    return this.#exclusive(async () => this.#state.revokedPolicies.some((entry) => entry.policyDigest === checkedDigest));
  }

  withBearerToken<Result>(input: {
    readonly policyDigest: PolicyDigest;
    readonly tokenRef: TokenReference;
    readonly now: Date;
    readonly use: (token: string, fingerprint: SecretFingerprint) => Promise<Result>;
  }): Promise<Result> {
    this.#assertUsable();
    const policyDigest = PolicyDigestSchema.parse(input.policyDigest);
    const tokenRef = TokenReferenceSchema.parse(input.tokenRef);
    // Release the exclusive mutation queue before awaiting `use` so concurrent reads and policy
    // revocations never stall or deadlock behind network I/O or human approvals.
    return this.#exclusive(async () => {
      if (this.#state.revokedPolicies.some((entry) => entry.policyDigest === policyDigest)) throw new VaultError("POLICY_REVOKED");
      const token = this.#state.tokens.find((record) => record.tokenRef === tokenRef);
      if (token === undefined) throw new VaultError("TOKEN_NOT_FOUND");
      if (token.boundPolicyDigest !== policyDigest) throw new VaultError("TOKEN_BINDING_MISMATCH");
      if (!Number.isFinite(input.now.getTime()) || Date.parse(token.expiresAt) <= input.now.getTime()) throw new VaultError("TOKEN_EXPIRED");
      return {
        token: token.token,
        fingerprint: fingerprintToken(token.token, this.#fingerprintKey),
      };
    }).then(({ token, fingerprint }) => {
      this.#assertUsable();
      return input.use(token, fingerprint);
    });
  }

  finishPolicy(input: {
    readonly policyDigest: PolicyDigest;
    readonly reason: PolicyFinishReason;
    readonly at: Date;
  }): Promise<void> {
    this.#assertUsable();
    const policyDigest = PolicyDigestSchema.parse(input.policyDigest);
    const reason = z.enum(["completed", "cancelled", "expired", "failed"]).parse(input.reason);
    if (!Number.isFinite(input.at.getTime())) throw new VaultError("TOKEN_BINDING_MISMATCH");

    return this.#mutate(async (state) => {
      const alreadyRevoked = state.revokedPolicies.some((entry) => entry.policyDigest === policyDigest);
      const revokedPolicies = alreadyRevoked
        ? state.revokedPolicies
        : [...state.revokedPolicies, revocationRecordSchema.parse({ policyDigest, revokedAt: input.at.toISOString(), reason })];
      const tokens = state.tokens.filter((token) => token.boundPolicyDigest !== policyDigest);
      return {
        state: { ...state, tokens, revokedPolicies },
        result: undefined,
      };
    });
  }

  deleteUnboundToken(tokenRef: TokenReference): Promise<void> {
    this.#assertUsable();
    const checkedReference = TokenReferenceSchema.parse(tokenRef);
    return this.#mutate(async (state) => {
      const token = state.tokens.find((record) => record.tokenRef === checkedReference);
      if (token === undefined) throw new VaultError("TOKEN_NOT_FOUND");
      if (token.boundPolicyDigest !== undefined) throw new VaultError("TOKEN_ALREADY_BOUND");
      return {
        state: { ...state, tokens: state.tokens.filter((record) => record.tokenRef !== checkedReference) },
        result: undefined,
      };
    });
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      await this.#operationTail;
      this.#key.fill(0);
      this.#fingerprintKey.fill(0);
      await releaseVaultLock(this.#lock);
    })();
    return this.#closePromise;
  }

  #assertUsable(): void {
    if (this.#closed) throw new VaultError("VAULT_CLOSED");
    if (this.#poisoned) throw new VaultError("IO_FAILED");
  }

  #exclusive<Result>(operation: () => Promise<Result>): Promise<Result> {
    this.#assertUsable();
    const result = this.#operationTail.then(async () => {
      this.#assertUsable();
      return operation();
    });
    this.#operationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  #mutate<Result>(operation: (state: VaultState) => Promise<MutationResult<Result>>): Promise<Result> {
    return this.#exclusive(async () => {
      const mutation = await operation(this.#state);
      if (mutation.state !== this.#state) {
        try {
          this.#state = await persistState(this.#path, mutation.state, this.#key);
        } catch (error) {
          if (error instanceof UncertainVaultWriteError) this.#poisoned = true;
          throw error;
        }
      }
      return mutation.result;
    });
  }
}
