import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";

export const READ_METHODS = ["GET", "HEAD"] as const;
export const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
export const HTTP_METHODS = [...READ_METHODS, ...WRITE_METHODS] as const;
export const TOKEN_TYPES = ["personal_access_token", "api_key", "oauth_access_token"] as const;
export const ISSUANCE_PATHS = ["official", "derived"] as const;
export const BROKER_ROOT_KEY_ENV = "BRUTEFORCE_SPEC_BROKER_KEY";
export const MAX_POLICY_LIFETIME_MS = 86_400_000;
export const MAX_PROPOSAL_BYTES = 65_536;

const MAX_POLICY_BYTES = 65_536;
const MAX_SCOPES = 32;
const MAX_ROUTES_PER_SCOPE = 64;
const MAX_SHAPE_DEPTH = 8;
const MAX_SHAPE_FIELDS = 128;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const QUERY_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const TOKEN_SCOPE = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TOKEN_REFERENCE = /^tok_[A-Za-z0-9_-]{22}$/;
const CANONICAL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SENSITIVE_NAME_PARTS = [
  "authorization",
  "apikey",
  "cookie",
  "password",
  "secret",
  "session",
  "token",
] as const;

export type ReadMethod = (typeof READ_METHODS)[number];
export type WriteMethod = (typeof WRITE_METHODS)[number];
export type HttpMethod = (typeof HTTP_METHODS)[number];
export type TokenType = (typeof TOKEN_TYPES)[number];
export type IssuancePath = (typeof ISSUANCE_PATHS)[number];
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type RequestValueShape =
  | { readonly kind: "string"; readonly maxLength: number }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "null" }
  | {
      readonly kind: "array";
      readonly maxItems: number;
      readonly items: RequestValueShape;
    }
  | {
      readonly kind: "object";
      readonly fields: readonly {
        readonly name: string;
        readonly required: boolean;
        readonly shape: RequestValueShape;
      }[];
    };

export type RequestBody =
  | { readonly kind: "none" }
  | {
      readonly kind: "json";
      readonly required: boolean;
      readonly maxBytes: number;
      readonly shape: RequestValueShape;
    };

export type ResponseShape =
  | { readonly kind: "none" }
  | {
      readonly kind: "object";
      readonly fields: readonly {
        readonly name: string;
        readonly shape: ResponseShape;
      }[];
    }
  | {
      readonly kind: "array";
      readonly maxItems: number;
      readonly items: ResponseShape;
    }
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "null" }
  | { readonly kind: "redacted" };

const DeepReadonly = <T>(value: T): T => deepFreeze(value);

type Primitive = string | number | boolean | bigint | symbol | null | undefined;
type DeepReadonlyValue<T> = T extends Primitive
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends readonly (infer Item)[]
      ? readonly DeepReadonlyValue<Item>[]
      : T extends object
        ? { readonly [Key in keyof T]: DeepReadonlyValue<T[Key]> }
        : T;

const isCanonicalTimestamp = (value: string): boolean => {
  if (!CANONICAL_TIMESTAMP.test(value)) return false;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value;
};

const isCanonicalHttpsOrigin = (value: string): boolean => {
  if (value.includes("*")) return false;

  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.username !== "" || url.password !== "") return false;
    if (url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") return false;
    if (url.origin !== value) return false;

    const hostname = url.hostname;
    if (hostname !== hostname.toLowerCase()) return false;
    if (!hostname.includes(".")) return false;
    if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) return false;
    if (isIP(hostname) !== 0) return false;
    return /^[a-z0-9.-]+$/.test(hostname) && !hostname.startsWith(".") && !hostname.endsWith(".") && !hostname.includes("..");
  } catch {
    return false;
  }
};

const isCanonicalHttpsUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.username === ""
      && url.password === ""
      && url.hash === ""
      && url.toString() === value;
  } catch {
    return false;
  }
};

export const isSensitiveName = (value: string): boolean => {
  const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_NAME_PARTS.some((part) => normalized.includes(part));
};

const pathParameterNames = (template: string): readonly string[] => {
  const names: string[] = [];
  for (const segment of template.split("/")) {
    if (segment.startsWith("{") && segment.endsWith("}")) names.push(segment.slice(1, -1));
  }
  return names;
};

const isRouteTemplate = (value: string): boolean => {
  if (value === "/") return true;
  if (!value.startsWith("/") || value.endsWith("/")) return false;
  if (value.includes("//") || /[%\\*?#]/.test(value)) return false;

  const parameters = new Set<string>();
  for (const segment of value.slice(1).split("/")) {
    if (segment === "." || segment === ".." || segment === "") return false;
    const parameterMatch = /^\{([A-Za-z][A-Za-z0-9_]{0,63})\}$/.exec(segment);
    if (parameterMatch !== null) {
      const name = parameterMatch[1];
      if (name === undefined || parameters.has(name) || isSensitiveName(name)) return false;
      parameters.add(name);
      continue;
    }
    if (!/^[A-Za-z0-9._~-]+$/.test(segment)) return false;
  }
  return true;
};

export const HttpsOriginSchema = z.string().min(12).max(255).refine(isCanonicalHttpsOrigin, "Expected a canonical public HTTPS origin").brand<"HttpsOrigin">();
export const RouteTemplateSchema = z.string().min(1).max(1_024).refine(isRouteTemplate, "Expected a safe route template").brand<"RouteTemplate">();
export const TokenReferenceSchema = z.string().regex(TOKEN_REFERENCE, "Expected an opaque token reference").brand<"TokenReference">();
export const ProposalDigestSchema = z.string().regex(DIGEST, "Expected a SHA-256 digest").brand<"ProposalDigest">();
export const PolicyDigestSchema = z.string().regex(DIGEST, "Expected a SHA-256 digest").brand<"PolicyDigest">();
export const CanonicalTimestampSchema = z.string().refine(isCanonicalTimestamp, "Expected a canonical UTC millisecond timestamp");
export const TokenTypeSchema = z.enum(TOKEN_TYPES);
export const IssuancePathSchema = z.enum(ISSUANCE_PATHS);
export const DocumentNonceSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/, "Expected a 128-bit base64url nonce");
export const DocumentSignatureSchema = z.string().regex(/^hmac-sha256:[0-9a-f]{64}$/, "Expected an HMAC-SHA-256 signature");


const identifierSchema = z.string().regex(IDENTIFIER).max(64);
const queryNameSchema = z.string().regex(QUERY_NAME).max(64).refine((name) => !isSensitiveName(name), "Credential-shaped query names are forbidden");
const fieldNameSchema = z.string().regex(QUERY_NAME).max(64);

export const RequestValueShapeSchema: z.ZodType<RequestValueShape> = z.lazy(() => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("string"), maxLength: z.number().int().min(1).max(16_384) }).strict(),
  z.object({ kind: z.literal("number") }).strict(),
  z.object({ kind: z.literal("boolean") }).strict(),
  z.object({ kind: z.literal("null") }).strict(),
  z.object({
    kind: z.literal("array"),
    maxItems: z.number().int().min(1).max(1_000),
    items: RequestValueShapeSchema,
  }).strict(),
  z.object({
    kind: z.literal("object"),
    fields: z.array(z.object({
      name: fieldNameSchema.refine((name) => !isSensitiveName(name), "Credential-shaped body fields are forbidden"),
      required: z.boolean(),
      shape: RequestValueShapeSchema,
    }).strict()).max(64),
  }).strict(),
]));

export const ResponseShapeSchema: z.ZodType<ResponseShape> = z.lazy(() => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({
    kind: z.literal("object"),
    fields: z.array(z.object({ name: fieldNameSchema, shape: ResponseShapeSchema }).strict()).max(64),
  }).strict(),
  z.object({
    kind: z.literal("array"),
    maxItems: z.number().int().min(1).max(1_000),
    items: ResponseShapeSchema,
  }).strict(),
  z.object({ kind: z.literal("string") }).strict(),
  z.object({ kind: z.literal("number") }).strict(),
  z.object({ kind: z.literal("boolean") }).strict(),
  z.object({ kind: z.literal("null") }).strict(),
  z.object({ kind: z.literal("redacted") }).strict(),
]));

const shapeProblem = (
  shape: RequestValueShape | ResponseShape,
  options: { readonly response: boolean },
  depth = 1,
  fieldCount = 0,
): string | undefined => {
  if (depth > MAX_SHAPE_DEPTH) return "Shape exceeds the maximum depth";
  if (shape.kind === "array") return shapeProblem(shape.items, options, depth + 1, fieldCount);
  if (shape.kind !== "object") return undefined;

  const nextFieldCount = fieldCount + shape.fields.length;
  if (nextFieldCount > MAX_SHAPE_FIELDS) return "Shape contains too many fields";
  const names = new Set<string>();
  for (const field of shape.fields) {
    if (names.has(field.name)) return "Shape field names must be unique";
    names.add(field.name);
    if (options.response && isSensitiveName(field.name) && field.shape.kind !== "redacted") {
      return "Sensitive response fields must be redacted";
    }
    const problem = shapeProblem(field.shape, options, depth + 1, nextFieldCount);
    if (problem !== undefined) return problem;
  }
  return undefined;
};

export const RequestBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({
    kind: z.literal("json"),
    required: z.boolean(),
    maxBytes: z.number().int().min(2).max(65_536),
    shape: RequestValueShapeSchema,
  }).strict(),
]).superRefine((body, context) => {
  if (body.kind !== "json") return;
  const problem = shapeProblem(body.shape, { response: false });
  if (problem !== undefined) context.addIssue({ code: "custom", message: problem, path: ["shape"] });
});

const checkedResponseShapeSchema = ResponseShapeSchema.superRefine((shape, context) => {
  const problem = shapeProblem(shape, { response: true });
  if (problem !== undefined) context.addIssue({ code: "custom", message: problem });
});

const basisSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("official"),
    documentationUrl: z.string().min(12).max(2_048).refine(isCanonicalHttpsUrl, "Expected a canonical HTTPS documentation URL"),
  }).strict(),
  z.object({
    kind: z.literal("derived"),
    rationale: z.string().trim().min(8).max(1_024),
  }).strict(),
]);

const routeSchema = z.object({
  id: identifierSchema,
  origin: HttpsOriginSchema,
  pathTemplate: RouteTemplateSchema,
  methods: z.array(z.enum(HTTP_METHODS)).min(1).max(HTTP_METHODS.length),
  queryParameters: z.array(queryNameSchema).max(32),
  requestBody: RequestBodySchema,
  response: checkedResponseShapeSchema,
}).strict().superRefine((route, context) => {
  if (new Set(route.methods).size !== route.methods.length) {
    context.addIssue({ code: "custom", message: "Route methods must be unique", path: ["methods"] });
  }
  if (new Set(route.queryParameters).size !== route.queryParameters.length) {
    context.addIssue({ code: "custom", message: "Query parameter names must be unique", path: ["queryParameters"] });
  }
});

const scopeSchema = z.object({
  id: identifierSchema,
  tokenScope: z.string().regex(TOKEN_SCOPE).max(128),
  authorityOrigin: HttpsOriginSchema,
  basis: basisSchema,
  access: z.enum(["read", "write"]),
  enabled: z.literal(false),
  routes: z.array(routeSchema).min(1).max(MAX_ROUTES_PER_SCOPE),
}).strict().superRefine((scope, context) => {
  const methods = scope.routes.flatMap((route) => route.methods);
  if (scope.access === "read" && methods.some((method) => WRITE_METHODS.includes(method as WriteMethod))) {
    context.addIssue({ code: "custom", message: "Read scopes may only contain GET and HEAD routes", path: ["routes"] });
  }
  if (scope.access === "write" && !methods.some((method) => WRITE_METHODS.includes(method as WriteMethod))) {
    context.addIssue({ code: "custom", message: "Write scopes must contain a write method", path: ["routes"] });
  }
  for (let index = 0; index < scope.routes.length; index += 1) {
    const route = scope.routes[index];
    if (route !== undefined && route.origin !== scope.authorityOrigin) {
      context.addIssue({ code: "custom", message: "Route origin must match its token authority origin", path: ["routes", index, "origin"] });
    }
  }
});

export const TokenProposalSchema = z.object({
  schemaVersion: z.literal(1),
  proposalId: identifierSchema,
  siteOrigin: HttpsOriginSchema,
  tokenType: TokenTypeSchema,
  issuancePath: IssuancePathSchema,
  evidence: z.string().trim().min(8).max(2_048),
  maxExpiryHours: z.number().int().min(1).max(24),
  revokeOnFinish: z.literal(true),
  scopes: z.array(scopeSchema).min(1).max(MAX_SCOPES),
}).strict().superRefine((proposal, context) => {
  const scopeIds = new Set<string>();
  const tokenScopes = new Set<string>();
  const routeIds = new Set<string>();
  let routeCount = 0;

  for (let scopeIndex = 0; scopeIndex < proposal.scopes.length; scopeIndex += 1) {
    const scope = proposal.scopes[scopeIndex];
    if (scope === undefined) continue;
    if (scopeIds.has(scope.id)) context.addIssue({ code: "custom", message: "Scope IDs must be unique", path: ["scopes", scopeIndex, "id"] });
    if (tokenScopes.has(scope.tokenScope)) context.addIssue({ code: "custom", message: "Token scopes must be unique", path: ["scopes", scopeIndex, "tokenScope"] });
    scopeIds.add(scope.id);
    tokenScopes.add(scope.tokenScope);
    if (scope.basis.kind !== proposal.issuancePath) {
      context.addIssue({ code: "custom", message: "Scope basis must match the proposal issuance path", path: ["scopes", scopeIndex, "basis", "kind"] });
    }

    for (let routeIndex = 0; routeIndex < scope.routes.length; routeIndex += 1) {
      const route = scope.routes[routeIndex];
      if (route === undefined) continue;
      routeCount += 1;
      if (routeIds.has(route.id)) context.addIssue({ code: "custom", message: "Route IDs must be globally unique", path: ["scopes", scopeIndex, "routes", routeIndex, "id"] });
      routeIds.add(route.id);
    }
  }

  if (routeCount > 128) context.addIssue({ code: "custom", message: "Proposal contains too many routes", path: ["scopes"] });
});

const originOwnershipSchema = z.object({
  origin: HttpsOriginSchema,
  ownership: z.enum(["first-party", "third-party"]),
}).strict();

const routeGrantSchema = z.object({
  routeId: identifierSchema,
  methods: z.array(z.enum(HTTP_METHODS)).min(1).max(HTTP_METHODS.length),
}).strict().superRefine((grant, context) => {
  if (new Set(grant.methods).size !== grant.methods.length) {
    context.addIssue({ code: "custom", message: "Granted methods must be unique", path: ["methods"] });
  }
});

const scopeGrantSchema = z.object({
  scopeId: identifierSchema,
  tokenRef: TokenReferenceSchema,
  routes: z.array(routeGrantSchema).min(1).max(MAX_ROUTES_PER_SCOPE),
}).strict().superRefine((grant, context) => {
  const routeIds = new Set<string>();
  for (let index = 0; index < grant.routes.length; index += 1) {
    const route = grant.routes[index];
    if (route === undefined) continue;
    if (routeIds.has(route.routeId)) context.addIssue({ code: "custom", message: "A route may only be granted once per scope", path: ["routes", index, "routeId"] });
    routeIds.add(route.routeId);
  }
});

type AccessPolicyCollections = {
  readonly origins: readonly { readonly origin: string }[];
  readonly grants: readonly { readonly scopeId: string }[];
};

const refineAccessPolicyCollections = (policy: AccessPolicyCollections, context: z.RefinementCtx): void => {
  const origins = new Set<string>();
  for (let index = 0; index < policy.origins.length; index += 1) {
    const entry = policy.origins[index];
    if (entry === undefined) continue;
    if (origins.has(entry.origin)) context.addIssue({ code: "custom", message: "Origin classifications must be unique", path: ["origins", index, "origin"] });
    origins.add(entry.origin);
  }

  const scopeIds = new Set<string>();
  for (let index = 0; index < policy.grants.length; index += 1) {
    const grant = policy.grants[index];
    if (grant === undefined) continue;
    if (scopeIds.has(grant.scopeId)) context.addIssue({ code: "custom", message: "A scope may only be granted once", path: ["grants", index, "scopeId"] });
    scopeIds.add(grant.scopeId);
  }
};

const accessPolicyFields = {
  schemaVersion: z.literal(1),
  policyId: identifierSchema,
  proposalDigest: ProposalDigestSchema,
  approvedAt: CanonicalTimestampSchema,
  expiresAt: CanonicalTimestampSchema,
  revokeOnFinish: z.literal(true),
  nonce: DocumentNonceSchema,
  origins: z.array(originOwnershipSchema).min(1).max(64),
  grants: z.array(scopeGrantSchema).min(1).max(MAX_SCOPES),
};

const UnsignedAccessPolicySchema = z.object(accessPolicyFields).strict().superRefine(refineAccessPolicyCollections);

export const AccessPolicySchema = z.object({
  ...accessPolicyFields,
  signature: DocumentSignatureSchema,
}).strict().superRefine(refineAccessPolicyCollections);

const writeConfirmationFields = {
  schemaVersion: z.literal(1),
  kind: z.literal("write-scope-confirmation"),
  decision: z.literal("approve-write-scopes"),
  policyId: identifierSchema,
  proposalDigest: ProposalDigestSchema,
  policyDigest: PolicyDigestSchema,
  confirmedAt: CanonicalTimestampSchema,
  nonce: DocumentNonceSchema,
};

const UnsignedWriteScopeConfirmationSchema = z.object(writeConfirmationFields).strict();

export const WriteScopeConfirmationSchema = z.object({
  ...writeConfirmationFields,
  signature: DocumentSignatureSchema,
}).strict();

export type HttpsOrigin = z.infer<typeof HttpsOriginSchema>;
export type RouteTemplate = z.infer<typeof RouteTemplateSchema>;
export type TokenReference = z.infer<typeof TokenReferenceSchema>;
export type ProposalDigest = z.infer<typeof ProposalDigestSchema>;
export type PolicyDigest = z.infer<typeof PolicyDigestSchema>;
export type TokenProposal = DeepReadonlyValue<z.infer<typeof TokenProposalSchema>>;
export type AccessPolicy = DeepReadonlyValue<z.infer<typeof AccessPolicySchema>>;
export type WriteScopeConfirmation = DeepReadonlyValue<z.infer<typeof WriteScopeConfirmationSchema>>;
export type DocumentSignature = z.infer<typeof DocumentSignatureSchema>;

export type ApprovedRoute = {
  readonly scopeId: string;
  readonly tokenRef: TokenReference;
  readonly tokenScope: string;
  readonly access: "read" | "write";
  readonly routeId: string;
  readonly method: HttpMethod;
  readonly origin: HttpsOrigin;
  readonly pathTemplate: RouteTemplate;
  readonly pathParameterNames: readonly string[];
  readonly queryParameters: readonly string[];
  readonly requestBody: RequestBody;
  readonly response: ResponseShape;
};

export type TokenRequirement = {
  readonly tokenRef: TokenReference;
  readonly tokenType: TokenType;
  readonly origin: HttpsOrigin;
  readonly scopes: readonly string[];
};

export type PolicyBindingErrorCode =
  | "INVALID_DOCUMENT"
  | "DIGEST_MISMATCH"
  | "POLICY_NOT_CURRENT"
  | "POLICY_TOO_LONG"
  | "POLICY_WIDENING"
  | "ORIGIN_CLASSIFICATION_MISMATCH"
  | "DERIVED_THIRD_PARTY_FORBIDDEN"
  | "WRITE_CONFIRMATION_REQUIRED"
  | "WRITE_CONFIRMATION_FORBIDDEN"
  | "WRITE_CONFIRMATION_MISMATCH"
  | "AUTHENTICATION_FAILED";

const POLICY_BINDING_MESSAGES: Readonly<Record<PolicyBindingErrorCode, string>> = Object.freeze({
  INVALID_DOCUMENT: "The access documents are invalid",
  DIGEST_MISMATCH: "The access documents do not match",
  POLICY_NOT_CURRENT: "The access policy is not current",
  POLICY_TOO_LONG: "The access policy lifetime is too long",
  POLICY_WIDENING: "The access policy widens the proposal",
  ORIGIN_CLASSIFICATION_MISMATCH: "The origin classifications do not match the grant",
  DERIVED_THIRD_PARTY_FORBIDDEN: "Derived access is forbidden for third-party origins",
  WRITE_CONFIRMATION_REQUIRED: "A separate write-scope confirmation is required",
  WRITE_CONFIRMATION_FORBIDDEN: "A write-scope confirmation is not allowed for a read-only policy",
  WRITE_CONFIRMATION_MISMATCH: "The write-scope confirmation does not match the policy",
  AUTHENTICATION_FAILED: "The access document authentication failed",
});

export class PolicyBindingError extends Error {
  readonly code: PolicyBindingErrorCode;

  constructor(code: PolicyBindingErrorCode) {
    super(POLICY_BINDING_MESSAGES[code]);
    this.name = "PolicyBindingError";
    this.code = code;
  }
}

const snapshotJsonInput = (input: unknown, maximumBytes: number): unknown => {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input);
  } catch {
    throw new PolicyBindingError("INVALID_DOCUMENT");
  }
  if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > maximumBytes) {
    throw new PolicyBindingError("INVALID_DOCUMENT");
  }
  try {
    return JSON.parse(serialized);
  } catch {
    throw new PolicyBindingError("INVALID_DOCUMENT");
  }
};

export const parseTokenProposal = (input: unknown): TokenProposal => DeepReadonly(
  TokenProposalSchema.parse(snapshotJsonInput(input, MAX_PROPOSAL_BYTES)),
);

export const parseTokenProposalJson = (json: string): TokenProposal => {
  if (Buffer.byteLength(json, "utf8") > MAX_PROPOSAL_BYTES) throw new PolicyBindingError("INVALID_DOCUMENT");
  try {
    return parseTokenProposal(JSON.parse(json));
  } catch (error) {
    if (error instanceof PolicyBindingError) throw error;
    if (error instanceof z.ZodError) throw error;
    throw new PolicyBindingError("INVALID_DOCUMENT");
  }
};

export const parseAccessPolicy = (input: unknown): AccessPolicy => DeepReadonly(
  AccessPolicySchema.parse(snapshotJsonInput(input, MAX_POLICY_BYTES)),
);

export const parseAccessPolicyJson = (json: string): AccessPolicy => {
  if (Buffer.byteLength(json, "utf8") > MAX_POLICY_BYTES) throw new PolicyBindingError("INVALID_DOCUMENT");
  try {
    return parseAccessPolicy(JSON.parse(json));
  } catch (error) {
    if (error instanceof PolicyBindingError) throw error;
    if (error instanceof z.ZodError) throw error;
    throw new PolicyBindingError("INVALID_DOCUMENT");
  }
};

export const parseWriteScopeConfirmation = (input: unknown): WriteScopeConfirmation => DeepReadonly(
  WriteScopeConfirmationSchema.parse(snapshotJsonInput(input, MAX_POLICY_BYTES)),
);

const canonicalJson = (value: unknown): string => {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new PolicyBindingError("INVALID_DOCUMENT");
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new PolicyBindingError("INVALID_DOCUMENT");
    return serialized;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value !== "object") throw new PolicyBindingError("INVALID_DOCUMENT");

  const entries: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor) || descriptor.value === undefined) {
      throw new PolicyBindingError("INVALID_DOCUMENT");
    }
    entries.push(`${JSON.stringify(key)}:${canonicalJson(descriptor.value)}`);
  }
  return `{${entries.join(",")}}`;
};

export const canonicalSha256Digest = (value: unknown): string => `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;

export const tokenProposalDigest = (proposal: TokenProposal): ProposalDigest => ProposalDigestSchema.parse(canonicalSha256Digest(parseTokenProposal(proposal)));
export const accessPolicyDigest = (policy: AccessPolicy): PolicyDigest => PolicyDigestSchema.parse(canonicalSha256Digest(parseAccessPolicy(policy)));
const accessPolicyPayload = (policy: AccessPolicy): z.infer<typeof UnsignedAccessPolicySchema> => ({
  schemaVersion: policy.schemaVersion,
  policyId: policy.policyId,
  proposalDigest: policy.proposalDigest,
  approvedAt: policy.approvedAt,
  expiresAt: policy.expiresAt,
  revokeOnFinish: policy.revokeOnFinish,
  nonce: policy.nonce,
  origins: policy.origins.map((entry) => ({ ...entry })),
  grants: policy.grants.map((grant) => ({
    scopeId: grant.scopeId,
    tokenRef: grant.tokenRef,
    routes: grant.routes.map((route) => ({ routeId: route.routeId, methods: [...route.methods] })),
  })),
});

const writeConfirmationPayload = (confirmation: WriteScopeConfirmation): z.infer<typeof UnsignedWriteScopeConfirmationSchema> => ({
  schemaVersion: confirmation.schemaVersion,
  kind: confirmation.kind,
  decision: confirmation.decision,
  policyId: confirmation.policyId,
  proposalDigest: confirmation.proposalDigest,
  policyDigest: confirmation.policyDigest,
  confirmedAt: confirmation.confirmedAt,
  nonce: confirmation.nonce,
});

const brokerRootKey = (environment: Readonly<Record<string, string | undefined>>): Buffer => {
  const encoded = environment[BROKER_ROOT_KEY_ENV];
  if (encoded === undefined || !/^(?:[A-Za-z0-9+/]{4}){10}[A-Za-z0-9+/]{3}=$/.test(encoded)) {
    throw new PolicyBindingError("AUTHENTICATION_FAILED");
  }
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) {
    key.fill(0);
    throw new PolicyBindingError("AUTHENTICATION_FAILED");
  }
  return key;
};

const documentSignature = (
  domain: "access-policy" | "write-confirmation",
  payload: unknown,
  environment: Readonly<Record<string, string | undefined>>,
): DocumentSignature => {
  const rootKey = brokerRootKey(environment);
  const signatureKey = Buffer.from(hkdfSync(
    "sha256",
    rootKey,
    Buffer.alloc(0),
    Buffer.from(`bruteforce-loop/site-mapping/${domain}/signature-key/v1`, "utf8"),
    32,
  ));
  rootKey.fill(0);
  try {
    const signature = createHmac("sha256", signatureKey)
      .update(`bruteforce-loop/site-mapping/${domain}/document/v1\u0000`, "utf8")
      .update(canonicalJson(payload), "utf8")
      .digest("hex");
    return DocumentSignatureSchema.parse(`hmac-sha256:${signature}`);
  } finally {
    signatureKey.fill(0);
  }
};

export const signAccessPolicy = (
  input: unknown,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): DocumentSignature => {
  const policy = UnsignedAccessPolicySchema.parse(snapshotJsonInput(input, MAX_POLICY_BYTES));
  return documentSignature("access-policy", policy, environment);
};

export const signWriteScopeConfirmation = (
  input: unknown,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): DocumentSignature => {
  const confirmation = UnsignedWriteScopeConfirmationSchema.parse(snapshotJsonInput(input, MAX_POLICY_BYTES));
  return documentSignature("write-confirmation", confirmation, environment);
};

const signaturesEqual = (left: DocumentSignature, right: DocumentSignature): boolean => {
  const leftBytes = Buffer.from(left.slice("hmac-sha256:".length), "hex");
  const rightBytes = Buffer.from(right.slice("hmac-sha256:".length), "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

const verifyPolicySignature = (
  policy: AccessPolicy,
  environment: Readonly<Record<string, string | undefined>>,
): void => {
  const expected = documentSignature("access-policy", accessPolicyPayload(policy), environment);
  if (!signaturesEqual(policy.signature, expected)) throw new PolicyBindingError("AUTHENTICATION_FAILED");
};

const verifyConfirmationSignature = (
  confirmation: WriteScopeConfirmation,
  environment: Readonly<Record<string, string | undefined>>,
): void => {
  const expected = documentSignature("write-confirmation", writeConfirmationPayload(confirmation), environment);
  if (!signaturesEqual(confirmation.signature, expected)) throw new PolicyBindingError("AUTHENTICATION_FAILED");
};

const digestsEqual = (left: string, right: string): boolean => {
  if (!DIGEST.test(left) || !DIGEST.test(right)) return false;
  const leftBytes = Buffer.from(left.slice(7), "hex");
  const rightBytes = Buffer.from(right.slice(7), "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor !== undefined && "value" in descriptor) deepFreeze(descriptor.value);
    }
  }
  return Object.freeze(value);
};

type BoundPolicyState = {
  readonly proposalDigest: ProposalDigest;
  readonly policyDigest: PolicyDigest;
  readonly policyId: string;
  readonly expiresAt: string;
  readonly routes: ReadonlyMap<string, ApprovedRoute>;
  readonly requirements: readonly TokenRequirement[];
  readonly hasWriteScopes: boolean;
};
const BOUND_POLICY_SENTINEL = Symbol("BoundAccessPolicy");
const boundAccessPolicies = new WeakSet<object>();


let constructBoundAccessPolicy: ((state: BoundPolicyState) => BoundAccessPolicy) | undefined;

export class BoundAccessPolicy {
  readonly proposalDigest: ProposalDigest;
  readonly policyDigest: PolicyDigest;
  readonly policyId: string;
  readonly expiresAt: string;
  readonly revokeOnFinish = true as const;
  readonly hasWriteScopes: boolean;
  readonly #routes: ReadonlyMap<string, ApprovedRoute>;
  readonly #requirements: readonly TokenRequirement[];

  static {
    constructBoundAccessPolicy = (state) => new BoundAccessPolicy(state, BOUND_POLICY_SENTINEL);
  }

  private constructor(state: BoundPolicyState, sentinel: symbol) {
    if (sentinel !== BOUND_POLICY_SENTINEL) throw new PolicyBindingError("INVALID_DOCUMENT");
    this.proposalDigest = state.proposalDigest;
    this.policyDigest = state.policyDigest;
    this.policyId = state.policyId;
    this.expiresAt = state.expiresAt;
    this.hasWriteScopes = state.hasWriteScopes;
    this.#routes = new Map([...state.routes].map(([key, route]) => [key, deepFreeze({
      ...route,
      pathParameterNames: [...route.pathParameterNames],
      queryParameters: [...route.queryParameters],
      requestBody: RequestBodySchema.parse(route.requestBody),
      response: ResponseShapeSchema.parse(route.response),
    })]));
    this.#requirements = deepFreeze(state.requirements.map((requirement) => ({
      tokenRef: requirement.tokenRef,
      tokenType: requirement.tokenType,
      origin: requirement.origin,
      scopes: [...requirement.scopes],
    })));
    boundAccessPolicies.add(this);
    Object.freeze(this);
  }

  resolve(routeId: string, method: HttpMethod): ApprovedRoute | undefined {
    return this.#routes.get(routeMethodKey(routeId, method));
  }

  tokenRequirements(): readonly TokenRequirement[] {
    return this.#requirements;
  }

  isExpired(now: Date): boolean {
    return !Number.isFinite(now.getTime()) || now.getTime() >= Date.parse(this.expiresAt);
  }
}
export const isBoundAccessPolicy = (value: unknown): value is BoundAccessPolicy => typeof value === "object"
  && value !== null
  && boundAccessPolicies.has(value);


const routeMethodKey = (routeId: string, method: HttpMethod): string => `${routeId}\u0000${method}`;

const requiredOriginOwnership = (
  proposal: TokenProposal,
  policy: AccessPolicy,
): { readonly required: ReadonlySet<string>; readonly ownership: ReadonlyMap<string, "first-party" | "third-party"> } => {
  const required = new Set<string>([proposal.siteOrigin]);
  const ownership = new Map(policy.origins.map((entry) => [entry.origin, entry.ownership]));
  const scopes = new Map(proposal.scopes.map((scope) => [scope.id, scope]));

  for (const grant of policy.grants) {
    const scope = scopes.get(grant.scopeId);
    if (scope === undefined) throw new PolicyBindingError("POLICY_WIDENING");
    required.add(scope.authorityOrigin);
    const routes = new Map(scope.routes.map((route) => [route.id, route]));
    for (const routeGrant of grant.routes) {
      const route = routes.get(routeGrant.routeId);
      if (route === undefined) throw new PolicyBindingError("POLICY_WIDENING");
      required.add(route.origin);
    }
  }
  return { required, ownership };
};

const verifyOriginOwnership = (proposal: TokenProposal, policy: AccessPolicy): ReadonlyMap<string, "first-party" | "third-party"> => {
  const { required, ownership } = requiredOriginOwnership(proposal, policy);
  if (required.size !== ownership.size) throw new PolicyBindingError("ORIGIN_CLASSIFICATION_MISMATCH");
  for (const origin of required) {
    if (!ownership.has(origin)) throw new PolicyBindingError("ORIGIN_CLASSIFICATION_MISMATCH");
  }
  return ownership;
};

const verifyPolicyTimes = (proposal: TokenProposal, policy: AccessPolicy, now: Date): void => {
  const nowMs = now.getTime();
  const approvedAtMs = Date.parse(policy.approvedAt);
  const expiresAtMs = Date.parse(policy.expiresAt);
  if (!Number.isFinite(nowMs) || approvedAtMs > nowMs || nowMs >= expiresAtMs || approvedAtMs >= expiresAtMs) {
    throw new PolicyBindingError("POLICY_NOT_CURRENT");
  }
  const proposalLifetimeMs = proposal.maxExpiryHours * 60 * 60 * 1_000;
  if (expiresAtMs - approvedAtMs > proposalLifetimeMs || expiresAtMs - approvedAtMs > MAX_POLICY_LIFETIME_MS) {
    throw new PolicyBindingError("POLICY_TOO_LONG");
  }
};

const buildApprovedState = (
  proposal: TokenProposal,
  policy: AccessPolicy,
  ownership: ReadonlyMap<string, "first-party" | "third-party">,
): { readonly routes: ReadonlyMap<string, ApprovedRoute>; readonly requirements: readonly TokenRequirement[]; readonly hasWriteScopes: boolean } => {
  const proposalScopes = new Map(proposal.scopes.map((scope) => [scope.id, scope]));
  const approvedRoutes = new Map<string, ApprovedRoute>();
  const requirements = new Map<TokenReference, { readonly tokenType: TokenType; readonly origin: HttpsOrigin; readonly scopes: Set<string> }>();
  let hasWriteScopes = false;

  for (const grant of policy.grants) {
    const scope = proposalScopes.get(grant.scopeId);
    if (scope === undefined) throw new PolicyBindingError("POLICY_WIDENING");
    if (scope.access === "write") hasWriteScopes = true;

    if (scope.basis.kind === "derived") {
      if (ownership.get(proposal.siteOrigin) !== "first-party" || ownership.get(scope.authorityOrigin) !== "first-party") {
        throw new PolicyBindingError("DERIVED_THIRD_PARTY_FORBIDDEN");
      }
    }

    const priorRequirement = requirements.get(grant.tokenRef);
    if (priorRequirement !== undefined
      && (priorRequirement.origin !== scope.authorityOrigin || priorRequirement.tokenType !== proposal.tokenType)) {
      throw new PolicyBindingError("POLICY_WIDENING");
    }
    const requirement = priorRequirement ?? { tokenType: proposal.tokenType, origin: scope.authorityOrigin, scopes: new Set<string>() };
    requirement.scopes.add(scope.tokenScope);
    requirements.set(grant.tokenRef, requirement);

    const scopeRoutes = new Map(scope.routes.map((route) => [route.id, route]));
    for (const routeGrant of grant.routes) {
      const route = scopeRoutes.get(routeGrant.routeId);
      if (route === undefined) throw new PolicyBindingError("POLICY_WIDENING");
      if (scope.basis.kind === "derived" && ownership.get(route.origin) !== "first-party") {
        throw new PolicyBindingError("DERIVED_THIRD_PARTY_FORBIDDEN");
      }

      for (const method of routeGrant.methods) {
        if (!route.methods.includes(method)) throw new PolicyBindingError("POLICY_WIDENING");
        const key = routeMethodKey(route.id, method);
        if (approvedRoutes.has(key)) throw new PolicyBindingError("POLICY_WIDENING");
        approvedRoutes.set(key, deepFreeze({
          scopeId: scope.id,
          tokenRef: grant.tokenRef,
          tokenScope: scope.tokenScope,
          access: scope.access,
          routeId: route.id,
          method,
          origin: route.origin,
          pathTemplate: route.pathTemplate,
          pathParameterNames: [...pathParameterNames(route.pathTemplate)],
          queryParameters: [...route.queryParameters],
          requestBody: route.requestBody,
          response: route.response,
        }));
      }
    }
  }

  const frozenRequirements = [...requirements.entries()].map(([tokenRef, requirement]) => deepFreeze({
    tokenRef,
    tokenType: requirement.tokenType,
    origin: requirement.origin,
    scopes: [...requirement.scopes].sort(),
  }));
  return { routes: approvedRoutes, requirements: deepFreeze(frozenRequirements), hasWriteScopes };
};

const verifyWriteConfirmation = (input: {
  readonly confirmation: unknown;
  readonly hasWriteScopes: boolean;
  readonly proposalDigest: ProposalDigest;
  readonly policyDigest: PolicyDigest;
  readonly policy: AccessPolicy;
  readonly now: Date;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): void => {
  if (!input.hasWriteScopes) {
    if (input.confirmation !== undefined) throw new PolicyBindingError("WRITE_CONFIRMATION_FORBIDDEN");
    return;
  }
  if (input.confirmation === undefined) throw new PolicyBindingError("WRITE_CONFIRMATION_REQUIRED");

  let confirmation: WriteScopeConfirmation;
  try {
    confirmation = parseWriteScopeConfirmation(input.confirmation);
  } catch {
    throw new PolicyBindingError("WRITE_CONFIRMATION_MISMATCH");
  }
  verifyConfirmationSignature(confirmation, input.environment);
  if (confirmation.nonce === input.policy.nonce) throw new PolicyBindingError("AUTHENTICATION_FAILED");

  const confirmedAt = Date.parse(confirmation.confirmedAt);
  if (confirmation.policyId !== input.policy.policyId
    || !digestsEqual(confirmation.proposalDigest, input.proposalDigest)
    || !digestsEqual(confirmation.policyDigest, input.policyDigest)
    || confirmedAt <= Date.parse(input.policy.approvedAt)
    || confirmedAt > input.now.getTime()) {
    throw new PolicyBindingError("WRITE_CONFIRMATION_MISMATCH");
  }
};

export const bindAccessPolicy = (input: {
  readonly proposal: unknown;
  readonly policy: unknown;
  readonly writeConfirmation?: unknown;
  readonly now: Date;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): BoundAccessPolicy => {
  let proposal: TokenProposal;
  let policy: AccessPolicy;
  try {
    proposal = parseTokenProposal(input.proposal);
    policy = parseAccessPolicy(input.policy);
  } catch {
    throw new PolicyBindingError("INVALID_DOCUMENT");
  }
  const environment = input.environment ?? process.env;
  verifyPolicySignature(policy, environment);

  const proposalDigest = tokenProposalDigest(proposal);
  if (!digestsEqual(policy.proposalDigest, proposalDigest)) throw new PolicyBindingError("DIGEST_MISMATCH");
  verifyPolicyTimes(proposal, policy, input.now);
  const ownership = verifyOriginOwnership(proposal, policy);
  const approved = buildApprovedState(proposal, policy, ownership);
  const policyDigest = accessPolicyDigest(policy);
  verifyWriteConfirmation({
    confirmation: input.writeConfirmation,
    hasWriteScopes: approved.hasWriteScopes,
    proposalDigest,
    policyDigest,
    policy,
    now: input.now,
    environment,
  });

  if (constructBoundAccessPolicy === undefined) throw new PolicyBindingError("INVALID_DOCUMENT");
  return constructBoundAccessPolicy({
    proposalDigest,
    policyDigest,
    policyId: policy.policyId,
    expiresAt: policy.expiresAt,
    routes: approved.routes,
    requirements: approved.requirements,
    hasWriteScopes: approved.hasWriteScopes,
  });
};

export const TOKEN_PROPOSAL_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze(z.toJSONSchema(TokenProposalSchema));
export const ACCESS_POLICY_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze(z.toJSONSchema(AccessPolicySchema));
export const WRITE_SCOPE_CONFIRMATION_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze(z.toJSONSchema(WriteScopeConfirmationSchema));
