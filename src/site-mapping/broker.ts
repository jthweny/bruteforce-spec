import { lookup } from "node:dns/promises";
import { checkServerIdentity } from "node:tls";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  BoundAccessPolicy,
  isBoundAccessPolicy,
  HTTP_METHODS,
  PolicyDigestSchema,
  READ_METHODS,
  WRITE_METHODS,
  canonicalSha256Digest,
  isSensitiveName,
  type ApprovedRoute,
  type HttpMethod,
  type HttpsOrigin,
  type JsonValue,
  type PolicyDigest,
  type ReadMethod,
  type RequestValueShape,
  type ResponseShape,
  type WriteMethod,
} from "./schema.ts";
import {
  EncryptedFileVault,
  VaultError,
  type SecretFingerprint,
} from "./vault.ts";

export const MAX_BROKER_RESPONSE_BYTES = 1_048_576;
export const BROKER_REQUEST_TIMEOUT_MS = 15_000;

const ROUTE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const PATH_VALUE_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/;
const ACTION_ID_PATTERN = /^act_[A-Za-z0-9_-]{22}$/;
const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9_-]{22}$/;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CREDENTIAL_MATERIAL = /(?:\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/-]+=*|\b(?:api[_-]?key|authorization|cookie|password|secret|session|token)\s*[:=]|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b)/i;

export type NamedValue = {
  readonly name: string;
  readonly value: string;
};

export type BrokerRequest =
  | {
      readonly routeId: string;
      readonly method: ReadMethod;
      readonly pathParameters: readonly NamedValue[];
      readonly query: readonly NamedValue[];
    }
  | {
      readonly routeId: string;
      readonly method: WriteMethod;
      readonly pathParameters: readonly NamedValue[];
      readonly query: readonly NamedValue[];
      readonly body?: JsonValue;
    };

export type RedactedJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly RedactedJsonValue[]
  | { readonly [key: string]: RedactedJsonValue };

export type BrokerResponse = {
  readonly routeId: string;
  readonly status: number;
  readonly data: RedactedJsonValue | null;
};

export type WriteActionChallenge = {
  readonly actionId: string;
  readonly actionDigest: string;
  readonly policyId: string;
  readonly scopeId: string;
  readonly routeId: string;
  readonly method: WriteMethod;
  readonly origin: HttpsOrigin;
  readonly path: string;
  readonly query: readonly NamedValue[];
  readonly bodyDigest: string;
  readonly bodyPreview: RedactedJsonValue | null;
};

export type ActionApprovalDecision =
  | {
      readonly decision: "approve";
      readonly actionId: string;
      readonly actionDigest: string;
    }
  | { readonly decision: "deny" };

export type ActionApprovalGate = {
  requestApproval(challenge: WriteActionChallenge, signal: AbortSignal): Promise<ActionApprovalDecision>;
};

export type AuditOutcome =
  | "pending"
  | "success"
  | "http-error"
  | "denied"
  | "transport-error"
  | "response-rejected";

export type AuditRecord = {
  readonly version: 1;
  readonly eventId: string;
  readonly phase: "started" | "finished";
  readonly policyId: string;
  readonly policyDigest: PolicyDigest;
  readonly routeId: string;
  readonly scopeId: string;
  readonly method: HttpMethod;
  readonly origin: HttpsOrigin;
  readonly path: string;
  readonly status: number | null;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly outcome: AuditOutcome;
  readonly tokenFingerprint?: SecretFingerprint;
  readonly errorCode?: BrokerErrorCode;
};

export type AuditSink = {
  append(record: AuditRecord): Promise<void>;
};

export type ResolvedAddress = {
  readonly address: string;
  readonly family: 4 | 6;
};

export type AddressResolver = (hostname: string, signal: AbortSignal) => Promise<readonly ResolvedAddress[]>;

export type PinnedHttpsRequest = {
  readonly address: string;
  readonly family: 4 | 6;
  readonly hostname: string;
  readonly servername: string;
  readonly port: 443;
  readonly method: HttpMethod;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly timeoutMs: number;
};

export type RawHttpsResponse = {
  readonly status: number;
  readonly contentType?: string;
  readonly body: Uint8Array;
};

export type HttpsTransport = (request: PinnedHttpsRequest, signal: AbortSignal) => Promise<RawHttpsResponse>;

export type BrokerErrorCode =
  | "INVALID_REQUEST"
  | "BROKER_CLOSED"
  | "REQUEST_ABORTED"
  | "POLICY_EXPIRED"
  | "POLICY_REVOKED"
  | "ROUTE_NOT_ALLOWED"
  | "PATH_PARAMETERS_INVALID"
  | "QUERY_NOT_ALLOWED"
  | "BODY_NOT_ALLOWED"
  | "CREDENTIAL_MATERIAL_FORBIDDEN"
  | "DNS_REJECTED"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_DENIED"
  | "APPROVAL_MISMATCH"
  | "TOKEN_UNAVAILABLE"
  | "AUDIT_FAILED"
  | "TRANSPORT_FAILED"
  | "WRITE_OUTCOME_UNKNOWN"
  | "REDIRECT_BLOCKED"
  | "HTTP_ERROR"
  | "RESPONSE_REJECTED";

const BROKER_ERROR_MESSAGES: Readonly<Record<BrokerErrorCode, string>> = Object.freeze({
  INVALID_REQUEST: "The broker request is invalid",
  BROKER_CLOSED: "The API broker is closed",
  REQUEST_ABORTED: "The broker request was aborted",
  POLICY_EXPIRED: "The access policy has expired",
  POLICY_REVOKED: "The access policy is revoked",
  ROUTE_NOT_ALLOWED: "The route or method is not approved",
  PATH_PARAMETERS_INVALID: "The path parameters are invalid",
  QUERY_NOT_ALLOWED: "The query parameters are not approved",
  BODY_NOT_ALLOWED: "The request body is not approved",
  CREDENTIAL_MATERIAL_FORBIDDEN: "Credential material is forbidden in broker input",
  DNS_REJECTED: "The destination did not resolve exclusively to public addresses",
  APPROVAL_REQUIRED: "A fresh write approval is required",
  APPROVAL_DENIED: "The write action was denied",
  APPROVAL_MISMATCH: "The write approval does not match this action",
  TOKEN_UNAVAILABLE: "The approved bearer token is unavailable",
  AUDIT_FAILED: "The broker audit record could not be persisted",
  TRANSPORT_FAILED: "The HTTPS request failed",
  WRITE_OUTCOME_UNKNOWN: "The write request outcome is unknown",
  REDIRECT_BLOCKED: "The API redirect was blocked",
  HTTP_ERROR: "The API returned an unsuccessful status",
  RESPONSE_REJECTED: "The API response was rejected",
});

export class BrokerError extends Error {
  readonly code: BrokerErrorCode;
  readonly dispatched: boolean;
  readonly status?: number;

  constructor(code: BrokerErrorCode, dispatched: boolean, status?: number) {
    super(BROKER_ERROR_MESSAGES[code]);
    this.name = "BrokerError";
    this.code = code;
    this.dispatched = dispatched;
    if (status !== undefined) this.status = status;
  }
}

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number(),
  z.string().max(65_536),
  z.array(JsonValueSchema).max(1_000),
  z.record(z.string().min(1).max(128), JsonValueSchema),
]));

const namedValueSchema = z.object({
  name: z.string().regex(NAME_PATTERN),
  value: z.string().max(2_048),
}).strict();

const requestCommonShape = {
  routeId: z.string().regex(ROUTE_ID_PATTERN),
  pathParameters: z.array(namedValueSchema).max(64),
  query: z.array(namedValueSchema).max(64),
};

const readRequestSchema = z.object({
  ...requestCommonShape,
  method: z.enum(READ_METHODS),
}).strict();

const writeRequestSchema = z.object({
  ...requestCommonShape,
  method: z.enum(WRITE_METHODS),
  body: JsonValueSchema.optional(),
}).strict();

export const BrokerRequestSchema = z.union([readRequestSchema, writeRequestSchema]);

const RedactedJsonValueSchema: z.ZodType<RedactedJsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number(),
  z.string(),
  z.array(RedactedJsonValueSchema),
  z.record(z.string(), RedactedJsonValueSchema),
]));

export const BrokerResponseSchema = z.object({
  routeId: z.string().regex(ROUTE_ID_PATTERN),
  status: z.number().int().min(200).max(299),
  data: RedactedJsonValueSchema.nullable(),
}).strict();

export const AuditRecordSchema = z.object({
  version: z.literal(1),
  eventId: z.string().regex(EVENT_ID_PATTERN),
  phase: z.enum(["started", "finished"]),
  policyId: z.string().regex(ROUTE_ID_PATTERN),
  policyDigest: PolicyDigestSchema,
  routeId: z.string().regex(ROUTE_ID_PATTERN),
  scopeId: z.string().regex(ROUTE_ID_PATTERN),
  method: z.enum(HTTP_METHODS),
  origin: z.string().url().startsWith("https://"),
  path: z.string().min(1).max(2_048).refine((path) => path.startsWith("/") && !path.includes("?")),
  status: z.number().int().min(100).max(599).nullable(),
  startedAt: z.string().datetime({ offset: false, precision: 3 }),
  durationMs: z.number().int().min(0),
  outcome: z.enum(["pending", "success", "http-error", "denied", "transport-error", "response-rejected"]),
  tokenFingerprint: z.string().regex(/^hmac-sha256:[0-9a-f]{64}$/).optional(),
  errorCode: z.enum([
    "INVALID_REQUEST",
    "BROKER_CLOSED",
    "REQUEST_ABORTED",
    "POLICY_EXPIRED",
    "POLICY_REVOKED",
    "ROUTE_NOT_ALLOWED",
    "PATH_PARAMETERS_INVALID",
    "QUERY_NOT_ALLOWED",
    "BODY_NOT_ALLOWED",
    "CREDENTIAL_MATERIAL_FORBIDDEN",
    "DNS_REJECTED",
    "APPROVAL_REQUIRED",
    "APPROVAL_DENIED",
    "APPROVAL_MISMATCH",
    "TOKEN_UNAVAILABLE",
    "AUDIT_FAILED",
    "TRANSPORT_FAILED",
    "WRITE_OUTCOME_UNKNOWN",
    "REDIRECT_BLOCKED",
    "HTTP_ERROR",
    "RESPONSE_REJECTED",
  ]).optional(),
}).strict();

const approvalDecisionSchema = z.union([
  z.object({
    decision: z.literal("approve"),
    actionId: z.string().regex(ACTION_ID_PATTERN),
    actionDigest: z.string().regex(SHA256_PATTERN),
  }).strict(),
  z.object({ decision: z.literal("deny") }).strict(),
]);

const hasCredentialMaterial = (value: string): boolean => CREDENTIAL_MATERIAL.test(value);
const isWriteMethod = (method: HttpMethod): method is WriteMethod => WRITE_METHODS.some((writeMethod) => writeMethod === method);


const uniqueNames = (values: readonly NamedValue[]): boolean => {
  const names = new Set(values.map((value) => value.name));
  return names.size === values.length;
};

const hasLoneSurrogate = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
};

const encodeRfc3986 = (value: string): string => {
  if (hasLoneSurrogate(value)) throw new BrokerError("INVALID_REQUEST", false);
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
};

const pathFromTemplate = (route: ApprovedRoute, parameters: readonly NamedValue[]): string => {
  if (!uniqueNames(parameters)) throw new BrokerError("PATH_PARAMETERS_INVALID", false);
  const supplied = new Map(parameters.map((parameter) => [parameter.name, parameter.value]));
  if (supplied.size !== route.pathParameterNames.length) throw new BrokerError("PATH_PARAMETERS_INVALID", false);

  for (const expected of route.pathParameterNames) {
    const value = supplied.get(expected);
    if (value === undefined || value === "." || value === ".." || !PATH_VALUE_PATTERN.test(value)) {
      throw new BrokerError("PATH_PARAMETERS_INVALID", false);
    }
    if (hasCredentialMaterial(value)) throw new BrokerError("CREDENTIAL_MATERIAL_FORBIDDEN", false);
  }
  for (const name of supplied.keys()) {
    if (!route.pathParameterNames.includes(name)) throw new BrokerError("PATH_PARAMETERS_INVALID", false);
  }

  if (route.pathTemplate === "/") return "/";
  return route.pathTemplate.split("/").map((segment) => {
    if (!segment.startsWith("{") || !segment.endsWith("}")) return segment;
    const value = supplied.get(segment.slice(1, -1));
    if (value === undefined) throw new BrokerError("PATH_PARAMETERS_INVALID", false);
    return encodeRfc3986(value);
  }).join("/");
};

const checkedQuery = (route: ApprovedRoute, query: readonly NamedValue[]): readonly NamedValue[] => {
  if (!uniqueNames(query)) throw new BrokerError("QUERY_NOT_ALLOWED", false);
  const approvedNames = new Set(route.queryParameters);
  const checked: NamedValue[] = [];
  for (const parameter of query) {
    if (!NAME_PATTERN.test(parameter.name) || isSensitiveName(parameter.name) || !approvedNames.has(parameter.name)) {
      throw new BrokerError("QUERY_NOT_ALLOWED", false);
    }
    if (hasLoneSurrogate(parameter.value)) throw new BrokerError("INVALID_REQUEST", false);
    if (/\p{Cc}/u.test(parameter.value) || hasCredentialMaterial(parameter.value)) {
      throw new BrokerError("CREDENTIAL_MATERIAL_FORBIDDEN", false);
    }
    checked.push(Object.freeze({ name: parameter.name, value: parameter.value }));
  }
  return Object.freeze(checked.sort((left, right) => left.name.localeCompare(right.name)));
};

const queryString = (query: readonly NamedValue[]): string => query
  .map((parameter) => `${encodeRfc3986(parameter.name)}=${encodeRfc3986(parameter.value)}`)
  .join("&");

const isJsonObject = (value: JsonValue): value is { readonly [key: string]: JsonValue } => value !== null
  && typeof value === "object"
  && !Array.isArray(value);

const ownJsonValue = (value: { readonly [key: string]: JsonValue }, key: string): JsonValue | undefined => {
  if (!Object.hasOwn(value, key)) return undefined;
  return value[key];
};

const validateRequestValue = (value: JsonValue, shape: RequestValueShape, depth = 1): JsonValue => {
  if (depth > 8) throw new BrokerError("BODY_NOT_ALLOWED", false);
  switch (shape.kind) {
    case "string":
      if (typeof value !== "string" || value.length > shape.maxLength) throw new BrokerError("BODY_NOT_ALLOWED", false);
      if (hasLoneSurrogate(value)) throw new BrokerError("INVALID_REQUEST", false);
      if (hasCredentialMaterial(value)) throw new BrokerError("CREDENTIAL_MATERIAL_FORBIDDEN", false);
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) throw new BrokerError("BODY_NOT_ALLOWED", false);
      return value;
    case "boolean":
      if (typeof value !== "boolean") throw new BrokerError("BODY_NOT_ALLOWED", false);
      return value;
    case "null":
      if (value !== null) throw new BrokerError("BODY_NOT_ALLOWED", false);
      return null;
    case "array":
      if (!Array.isArray(value) || value.length > shape.maxItems) throw new BrokerError("BODY_NOT_ALLOWED", false);
      return Object.freeze(value.map((item) => validateRequestValue(item, shape.items, depth + 1)));
    case "object": {
      if (!isJsonObject(value)) throw new BrokerError("BODY_NOT_ALLOWED", false);
      const allowedFields = new Set(shape.fields.map((field) => field.name));
      for (const key of Object.keys(value)) {
        if (!allowedFields.has(key)) throw new BrokerError("BODY_NOT_ALLOWED", false);
        if (isSensitiveName(key)) throw new BrokerError("CREDENTIAL_MATERIAL_FORBIDDEN", false);
      }
      const result: Record<string, JsonValue> = {};
      for (const field of shape.fields) {
        const fieldValue = ownJsonValue(value, field.name);
        if (fieldValue === undefined) {
          if (field.required) throw new BrokerError("BODY_NOT_ALLOWED", false);
          continue;
        }
        result[field.name] = validateRequestValue(fieldValue, field.shape, depth + 1);
      }
      return Object.freeze(result);
    }
    default:
      return assertNever(shape);
  }
};

type CheckedBody = {
  readonly value: JsonValue | undefined;
  readonly bytes: Uint8Array | undefined;
};

const checkedBody = (route: ApprovedRoute, request: BrokerRequest): CheckedBody => {
  const body = "body" in request ? request.body : undefined;
  if (route.requestBody.kind === "none") {
    if (body !== undefined) throw new BrokerError("BODY_NOT_ALLOWED", false);
    return { value: undefined, bytes: undefined };
  }
  if (body === undefined) {
    if (route.requestBody.required) throw new BrokerError("BODY_NOT_ALLOWED", false);
    return { value: undefined, bytes: undefined };
  }

  const checked = validateRequestValue(body, route.requestBody.shape);
  const encoded = new TextEncoder().encode(JSON.stringify(checked));
  if (encoded.byteLength > route.requestBody.maxBytes) throw new BrokerError("BODY_NOT_ALLOWED", false);
  return { value: checked, bytes: encoded };
};

const assertNever = (value: never): never => {
  throw new BrokerError("INVALID_REQUEST", false);
};

type PreparedRequest = {
  readonly route: ApprovedRoute;
  readonly request: BrokerRequest;
  readonly path: string;
  readonly transportPath: string;
  readonly query: readonly NamedValue[];
  readonly body: CheckedBody;
};

const prepareRequest = (policy: BoundAccessPolicy, input: unknown): PreparedRequest => {
  let request: BrokerRequest;
  try {
    const serialized = JSON.stringify(input);
    if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > 131_072) throw new BrokerError("INVALID_REQUEST", false);
    request = BrokerRequestSchema.parse(JSON.parse(serialized));
  } catch (error) {
    if (error instanceof BrokerError) throw error;
    throw new BrokerError("INVALID_REQUEST", false);
  }

  const route = policy.resolve(request.routeId, request.method);
  if (route === undefined) throw new BrokerError("ROUTE_NOT_ALLOWED", false);
  const path = pathFromTemplate(route, request.pathParameters);
  const query = checkedQuery(route, request.query);
  const encodedQuery = queryString(query);
  return Object.freeze({
    route,
    request,
    path,
    transportPath: encodedQuery === "" ? path : `${path}?${encodedQuery}`,
    query,
    body: checkedBody(route, request),
  });
};

const ipv4Octets = (address: string): readonly number[] | undefined => {
  if (isIP(address) !== 4) return undefined;
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined;
  return octets;
};

const publicIpv4 = (address: string): boolean => {
  const octets = ipv4Octets(address);
  if (octets === undefined) return false;
  const first = octets[0];
  const second = octets[1];
  const third = octets[2];
  if (first === undefined || second === undefined || third === undefined) return false;

  if (first === 0 || first === 10 || first === 127 || first >= 224) return false;
  if (first === 100 && second >= 64 && second <= 127) return false;
  if (first === 169 && second === 254) return false;
  if (first === 172 && second >= 16 && second <= 31) return false;
  if (first === 192 && second === 0 && third <= 2) return false;
  if (first === 192 && second === 88 && third === 99) return false;
  if (first === 192 && second === 168) return false;
  if (first === 198 && (second === 18 || second === 19)) return false;
  if (first === 198 && second === 51 && third === 100) return false;
  if (first === 203 && second === 0 && third === 113) return false;
  return true;
};

const parseIpv6 = (address: string): bigint | undefined => {
  if (isIP(address) !== 6 || address.includes("%")) return undefined;
  let source = address.toLowerCase();
  const dottedIndex = source.lastIndexOf(":");
  if (source.includes(".") && dottedIndex >= 0) {
    const ipv4 = ipv4Octets(source.slice(dottedIndex + 1));
    if (ipv4 === undefined) return undefined;
    const first = ipv4[0];
    const second = ipv4[1];
    const third = ipv4[2];
    const fourth = ipv4[3];
    if (first === undefined || second === undefined || third === undefined || fourth === undefined) return undefined;
    source = `${source.slice(0, dottedIndex)}:${((first << 8) | second).toString(16)}:${((third << 8) | fourth).toString(16)}`;
  }

  const halves = source.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] === "" ? [] : halves[0]?.split(":") ?? [];
  const right = halves.length === 1 || halves[1] === "" ? [] : halves[1]?.split(":") ?? [];
  const omitted = 8 - left.length - right.length;
  if ((halves.length === 1 && omitted !== 0) || (halves.length === 2 && omitted < 1)) return undefined;
  const groups = [...left, ...Array.from({ length: omitted }, () => "0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;

  let parsed = 0n;
  for (const group of groups) parsed = (parsed << 16n) | BigInt(`0x${group}`);
  return parsed;
};

const hasIpv6Prefix = (address: bigint, prefix: bigint, bits: number): boolean => address >> BigInt(128 - bits) === prefix;

const publicIpv6 = (address: string): boolean => {
  const parsed = parseIpv6(address);
  if (parsed === undefined) return false;
  if (parsed >> 32n === 0xffffn) return false;
  if (parsed >> 125n !== 1n) return false;
  if (hasIpv6Prefix(parsed, 0x20010000n, 32)) return false;
  if (hasIpv6Prefix(parsed, 0x200100020000n, 48)) return false;
  if (hasIpv6Prefix(parsed, 0x2001001n, 28)) return false;
  if (hasIpv6Prefix(parsed, 0x2001002n, 28)) return false;
  if (hasIpv6Prefix(parsed, 0x20010db8n, 32)) return false;
  if (hasIpv6Prefix(parsed, 0x2002n, 16)) return false;
  if (hasIpv6Prefix(parsed, 0x3fff0n, 20)) return false;
  return true;
};

export const isPublicAddress = (address: string): boolean => publicIpv4(address) || publicIpv6(address);

const abortable = async <Result>(operation: Promise<Result>, signal: AbortSignal): Promise<Result> => {
  if (signal.aborted) throw new BrokerError("REQUEST_ABORTED", false);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new BrokerError("REQUEST_ABORTED", false));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
};

export const defaultAddressResolver: AddressResolver = async (hostname, signal) => {
  const addresses = await abortable(lookup(hostname, { all: true, verbatim: true }), signal);
  return addresses.map((address) => {
    if (address.family !== 4 && address.family !== 6) throw new BrokerError("DNS_REJECTED", false);
    return { address: address.address, family: address.family };
  });
};

export const defaultHttpsTransport: HttpsTransport = (request, signal) => new Promise((resolve, reject) => {
  let settled = false;
  const fail = (error: unknown): void => {
    if (settled) return;
    settled = true;
    reject(error);
  };

  const nodeRequest = httpsRequest({
    hostname: request.address,
    family: request.family,
    port: request.port,
    method: request.method,
    path: request.path,
    headers: request.headers,
    servername: request.servername,
    agent: false,
    rejectUnauthorized: true,
    checkServerIdentity,
  }, (response) => {
    const chunks: Buffer[] = [];
    let byteLength = 0;
    response.on("data", (chunk: Buffer) => {
      byteLength += chunk.length;
      if (byteLength > MAX_BROKER_RESPONSE_BYTES) {
        response.destroy();
        fail(new Error("response-limit"));
        return;
      }
      chunks.push(chunk);
    });
    response.once("error", fail);
    response.once("end", () => {
      if (settled) return;
      settled = true;
      const contentTypeValue = response.headers["content-type"];
      const contentType = Array.isArray(contentTypeValue) ? contentTypeValue[0] : contentTypeValue;
      resolve({
        status: response.statusCode ?? 0,
        ...(contentType === undefined ? {} : { contentType }),
        body: Buffer.concat(chunks, byteLength),
      });
    });
  });

  nodeRequest.setTimeout(request.timeoutMs, () => nodeRequest.destroy(new Error("timeout")));
  nodeRequest.once("error", fail);
  const onAbort = (): void => { nodeRequest.destroy(new Error("aborted")); };
  signal.addEventListener("abort", onAbort, { once: true });
  nodeRequest.once("close", () => signal.removeEventListener("abort", onAbort));
  if (signal.aborted) {
    onAbort();
    return;
  }
  nodeRequest.end(request.body);
});

const checkedAddresses = async (resolver: AddressResolver, hostname: string, signal: AbortSignal): Promise<readonly ResolvedAddress[]> => {
  let addresses: readonly ResolvedAddress[];
  try {
    addresses = await resolver(hostname, signal);
  } catch (error) {
    if (error instanceof BrokerError && error.code === "REQUEST_ABORTED") throw error;
    throw new BrokerError("DNS_REJECTED", false);
  }
  if (addresses.length === 0 || addresses.length > 16) throw new BrokerError("DNS_REJECTED", false);
  for (const address of addresses) {
    if ((address.family !== 4 && address.family !== 6)
      || isIP(address.address) !== address.family
      || !isPublicAddress(address.address)) {
      throw new BrokerError("DNS_REJECTED", false);
    }
  }
  return Object.freeze(addresses.map((address) => Object.freeze({ ...address })));
};

const containsExactToken = (value: JsonValue | undefined, token: string): boolean => {
  if (value === undefined || value === null || typeof value === "boolean" || typeof value === "number") return false;
  if (typeof value === "string") return value.includes(token);
  if (Array.isArray(value)) return value.some((item) => containsExactToken(item, token));
  if (!isJsonObject(value)) return false;
  return Object.keys(value).some((key) => key.includes(token) || containsExactToken(value[key], token));
};

const requestContainsToken = (prepared: PreparedRequest, token: string): boolean => {
  if (prepared.path.includes(token)) return true;
  if (prepared.query.some((entry) => entry.name.includes(token) || entry.value.includes(token))) return true;
  return containsExactToken(prepared.body.value, token);
};


const projectResponse = (value: unknown, shape: ResponseShape, token: string, depth = 1): RedactedJsonValue | null => {
  if (depth > 8) throw new BrokerError("RESPONSE_REJECTED", true);
  switch (shape.kind) {
    case "none":
      return null;
    case "redacted":
      return "[REDACTED]";
    case "string":
      if (typeof value !== "string" || hasLoneSurrogate(value)) throw new BrokerError("RESPONSE_REJECTED", true);
      return value.includes(token) || hasCredentialMaterial(value) ? "[REDACTED]" : "string";
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) throw new BrokerError("RESPONSE_REJECTED", true);
      return "number";
    case "boolean":
      if (typeof value !== "boolean") throw new BrokerError("RESPONSE_REJECTED", true);
      return "boolean";
    case "null":
      if (value !== null) throw new BrokerError("RESPONSE_REJECTED", true);
      return "null";
    case "array":
      if (!Array.isArray(value) || value.length > shape.maxItems) throw new BrokerError("RESPONSE_REJECTED", true);
      return Object.freeze(value.map((item) => projectResponse(item, shape.items, token, depth + 1)));
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new BrokerError("RESPONSE_REJECTED", true);
      const result: Record<string, RedactedJsonValue> = {};
      for (const field of shape.fields) {
        const descriptor = Object.getOwnPropertyDescriptor(value, field.name);
        if (descriptor === undefined || !("value" in descriptor)) throw new BrokerError("RESPONSE_REJECTED", true);
        result[field.name] = isSensitiveName(field.name)
          ? "[REDACTED]"
          : projectResponse(descriptor.value, field.shape, token, depth + 1);
      }
      return Object.freeze(result);
    }
    default:
      return assertNever(shape);
  }
};

const isJsonContentType = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  return /^(?:application\/json|application\/[A-Za-z0-9!#$&^_.+-]+\+json)(?:\s*;|$)/i.test(value.trim());
};

const processResponse = (raw: RawHttpsResponse, route: ApprovedRoute, token: string): BrokerResponse => {
  if (!(raw.body instanceof Uint8Array)) throw new BrokerError("RESPONSE_REJECTED", true);
  try {
    if (!Number.isInteger(raw.status) || raw.status < 100 || raw.status > 599) throw new BrokerError("RESPONSE_REJECTED", true);
    if (raw.body.byteLength > MAX_BROKER_RESPONSE_BYTES) throw new BrokerError("RESPONSE_REJECTED", true, raw.status);
    if (raw.status >= 300 && raw.status <= 399) throw new BrokerError("REDIRECT_BLOCKED", true, raw.status);
    if (raw.status < 200 || raw.status > 299) throw new BrokerError("HTTP_ERROR", true, raw.status);
    if (route.response.kind === "none") {
      if (raw.body.byteLength > 0 && !isJsonContentType(raw.contentType)) throw new BrokerError("RESPONSE_REJECTED", true, raw.status);
      return Object.freeze({ routeId: route.routeId, status: raw.status, data: null });
    }
    if (!isJsonContentType(raw.contentType) || raw.body.byteLength === 0) throw new BrokerError("RESPONSE_REJECTED", true, raw.status);

    let parsed: unknown;
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw.body);
      parsed = JSON.parse(decoded);
    } catch {
      throw new BrokerError("RESPONSE_REJECTED", true, raw.status);
    }
    const data = projectResponse(parsed, route.response, token);
    return Object.freeze({ routeId: route.routeId, status: raw.status, data });
  } finally {
    raw.body.fill(0);
  }
};

const actionChallenge = (policy: BoundAccessPolicy, prepared: PreparedRequest): WriteActionChallenge => {
  const method = prepared.request.method;
  if (!isWriteMethod(method)) throw new BrokerError("INVALID_REQUEST", false);
  const actionId = `act_${randomBytes(16).toString("base64url")}`;
  const bodyDigest = canonicalSha256Digest(prepared.body.value ?? null);
  const actionDigest = canonicalSha256Digest({
    policyDigest: policy.policyDigest,
    routeId: prepared.route.routeId,
    method,
    path: prepared.path,
    query: prepared.query,
    bodyDigest,
  });
  return Object.freeze({
    actionId,
    actionDigest,
    policyId: policy.policyId,
    scopeId: prepared.route.scopeId,
    routeId: prepared.route.routeId,
    method,
    origin: prepared.route.origin,
    path: prepared.path,
    query: Object.freeze(prepared.query.map((entry) => Object.freeze({ ...entry }))),
    bodyDigest,
    bodyPreview: prepared.body.value ?? null,
  });
};

const requireWriteApproval = async (
  gate: ActionApprovalGate | undefined,
  policy: BoundAccessPolicy,
  prepared: PreparedRequest,
  signal: AbortSignal,
): Promise<void> => {
  if (!isWriteMethod(prepared.request.method)) return;
  if (gate === undefined) throw new BrokerError("APPROVAL_REQUIRED", false);
  const challenge = actionChallenge(policy, prepared);

  let decision: z.infer<typeof approvalDecisionSchema>;
  try {
    decision = approvalDecisionSchema.parse(await gate.requestApproval(challenge, signal));
  } catch {
    throw new BrokerError("APPROVAL_DENIED", false);
  }
  if (decision.decision === "deny") throw new BrokerError("APPROVAL_DENIED", false);
  if (decision.actionId !== challenge.actionId || decision.actionDigest !== challenge.actionDigest) {
    throw new BrokerError("APPROVAL_MISMATCH", false);
  }
};

const auditOutcome = (error: BrokerError): AuditOutcome => {
  if (error.code === "HTTP_ERROR" || error.code === "REDIRECT_BLOCKED") return "http-error";
  if (error.code === "TRANSPORT_FAILED" || error.code === "WRITE_OUTCOME_UNKNOWN" || error.code === "REQUEST_ABORTED") return "transport-error";
  if (error.code === "APPROVAL_DENIED" || error.code === "APPROVAL_MISMATCH") return "denied";
  return "response-rejected";
};

type BrokerState = "open" | "closing" | "closed";
type FinishReason = "completed" | "cancelled" | "failed";
type BaseAuditRecord = Omit<AuditRecord, "phase" | "status" | "durationMs" | "outcome" | "errorCode">;

export class ApiBroker {
  readonly #policy: BoundAccessPolicy;
  readonly #vault: EncryptedFileVault;
  readonly #auditSink: AuditSink;
  readonly #approvalGate: ActionApprovalGate | undefined;
  readonly #resolver: AddressResolver;
  readonly #transport: HttpsTransport;
  readonly #now: () => Date;
  readonly #inFlight = new Set<Promise<BrokerResponse>>();
  readonly #abortController = new AbortController();
  #state: BrokerState = "open";
  #finishPromise: Promise<void> | undefined;

  private constructor(options: {
    readonly policy: BoundAccessPolicy;
    readonly vault: EncryptedFileVault;
    readonly auditSink: AuditSink;
    readonly actionApprovalGate?: ActionApprovalGate;
    readonly resolver: AddressResolver;
    readonly transport: HttpsTransport;
    readonly now: () => Date;
  }) {
    this.#policy = options.policy;
    this.#vault = options.vault;
    this.#auditSink = options.auditSink;
    this.#approvalGate = options.actionApprovalGate;
    this.#resolver = options.resolver;
    this.#transport = options.transport;
    this.#now = options.now;
  }

  static async create(options: {
    readonly policy: BoundAccessPolicy;
    readonly vault: EncryptedFileVault;
    readonly auditSink: AuditSink;
    readonly actionApprovalGate?: ActionApprovalGate;
    readonly resolver?: AddressResolver;
    readonly transport?: HttpsTransport;
    readonly now?: () => Date;
  }): Promise<ApiBroker> {
    if (!isBoundAccessPolicy(options.policy)) throw new BrokerError("INVALID_REQUEST", false);
    const now = options.now ?? (() => new Date());
    if (options.policy.isExpired(now())) throw new BrokerError("POLICY_EXPIRED", false);

    try {
      if (await options.vault.isPolicyRevoked(options.policy.policyDigest)) throw new BrokerError("POLICY_REVOKED", false);
      await options.vault.bindPolicy({
        policyDigest: options.policy.policyDigest,
        policyExpiresAt: options.policy.expiresAt,
        requirements: options.policy.tokenRequirements(),
      });
    } catch (error) {
      if (error instanceof BrokerError) throw error;
      if (error instanceof VaultError && error.code === "POLICY_REVOKED") throw new BrokerError("POLICY_REVOKED", false);
      throw new BrokerError("TOKEN_UNAVAILABLE", false);
    }

    return new ApiBroker({
      policy: options.policy,
      vault: options.vault,
      auditSink: options.auditSink,
      actionApprovalGate: options.actionApprovalGate,
      resolver: options.resolver ?? defaultAddressResolver,
      transport: options.transport ?? defaultHttpsTransport,
      now,
    });
  }

  execute(input: unknown, options?: { readonly signal?: AbortSignal }): Promise<BrokerResponse> {
    if (this.#state !== "open") return Promise.reject(new BrokerError("BROKER_CLOSED", false));
    const execution = this.#execute(input, options?.signal);
    this.#inFlight.add(execution);
    execution.then(
      () => this.#inFlight.delete(execution),
      () => this.#inFlight.delete(execution),
    );
    return execution;
  }

  finish(reason: FinishReason = "completed"): Promise<void> {
    if (this.#finishPromise !== undefined) return this.#finishPromise;
    if (this.#state === "closed") return Promise.resolve();
    this.#state = "closing";
    if (reason === "cancelled" || reason === "failed") this.#abortController.abort();
    this.#finishPromise = this.#finish(reason);
    return this.#finishPromise;
  }

  async #execute(input: unknown, callerSignal: AbortSignal | undefined): Promise<BrokerResponse> {
    if (this.#policy.isExpired(this.#now())) throw new BrokerError("POLICY_EXPIRED", false);
    const prepared = prepareRequest(this.#policy, input);
    try {
      const remainingMs = Date.parse(this.#policy.expiresAt) - this.#now().getTime();
      if (remainingMs <= 0) throw new BrokerError("POLICY_EXPIRED", false);
      const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.min(BROKER_REQUEST_TIMEOUT_MS, remainingMs)));
      const signals = [this.#abortController.signal, timeoutSignal];
      if (callerSignal !== undefined) signals.push(callerSignal);
      const signal = AbortSignal.any(signals);
      this.#assertOpen(signal, false);

      if (await this.#vault.isPolicyRevoked(this.#policy.policyDigest)) throw new BrokerError("POLICY_REVOKED", false);
      this.#assertOpen(signal, false);
      const origin = new URL(prepared.route.origin);
      const addresses = await checkedAddresses(this.#resolver, origin.hostname, signal);
      this.#assertOpen(signal, false);
      const pinnedAddress = addresses[0];
      if (pinnedAddress === undefined) throw new BrokerError("DNS_REJECTED", false);
      if (this.#policy.isExpired(this.#now())) throw new BrokerError("POLICY_EXPIRED", false);
      if (await this.#vault.isPolicyRevoked(this.#policy.policyDigest)) throw new BrokerError("POLICY_REVOKED", false);
      this.#assertOpen(signal, false);

      const response = isWriteMethod(prepared.request.method)
        ? await this.#executeWrite({ prepared, pinnedAddress, hostname: origin.hostname, signal })
        : await this.#executeRead({ prepared, pinnedAddress, hostname: origin.hostname, signal, remainingMs });
      this.#assertOpen(signal, true);
      return response;
    } catch (error) {
      if (error instanceof BrokerError) throw error;
      if (error instanceof VaultError && error.code === "POLICY_REVOKED") throw new BrokerError("POLICY_REVOKED", false);
      throw new BrokerError("TOKEN_UNAVAILABLE", false);
    } finally {
      prepared.body.bytes?.fill(0);
    }
  }

  async #executeRead(input: {
    readonly prepared: PreparedRequest;
    readonly pinnedAddress: ResolvedAddress;
    readonly hostname: string;
    readonly signal: AbortSignal;
    readonly remainingMs: number;
  }): Promise<BrokerResponse> {
    return this.#vault.withBearerToken({
      policyDigest: this.#policy.policyDigest,
      tokenRef: input.prepared.route.tokenRef,
      now: this.#now(),
      use: async (token, fingerprint) => {
        this.#assertOpen(input.signal, false);
        const { started, baseAudit, containsToken } = await this.#beginAudit(input.prepared, token, fingerprint, input.signal);
        if (containsToken) {
          await this.#auditDenied(baseAudit, started, "CREDENTIAL_MATERIAL_FORBIDDEN");
          throw new BrokerError("CREDENTIAL_MATERIAL_FORBIDDEN", false);
        }
        return this.#sendAndAudit({
          prepared: input.prepared,
          pinnedAddress: input.pinnedAddress,
          hostname: input.hostname,
          token,
          baseAudit,
          started,
          signal: input.signal,
          timeoutMs: Math.max(1, Math.min(BROKER_REQUEST_TIMEOUT_MS, input.remainingMs)),
        });
      },
    });
  }

  async #executeWrite(input: {
    readonly prepared: PreparedRequest;
    readonly pinnedAddress: ResolvedAddress;
    readonly hostname: string;
    readonly signal: AbortSignal;
  }): Promise<BrokerResponse> {
    // Check exact token containment synchronously so a leaked bearer token never reaches the
    // approval UI or audit log, without holding the vault open across the human approval wait.
    const { containsToken, fingerprint } = await this.#vault.withBearerToken({
      policyDigest: this.#policy.policyDigest,
      tokenRef: input.prepared.route.tokenRef,
      now: this.#now(),
      use: async (token, tokenFingerprint) => ({
        containsToken: requestContainsToken(input.prepared, token),
        fingerprint: tokenFingerprint,
      }),
    });
    this.#assertOpen(input.signal, false);
    const started = this.#now();
    const baseAudit = this.#baseAuditRecord(input.prepared, containsToken, fingerprint, started);
    await this.#appendAudit({
      ...baseAudit,
      phase: "started",
      status: null,
      durationMs: 0,
      outcome: "pending",
    }, false);
    this.#assertOpen(input.signal, false);

    if (containsToken) {
      await this.#auditDenied(baseAudit, started, "CREDENTIAL_MATERIAL_FORBIDDEN");
      throw new BrokerError("CREDENTIAL_MATERIAL_FORBIDDEN", false);
    }

    try {
      await requireWriteApproval(this.#approvalGate, this.#policy, input.prepared, input.signal);
      this.#assertOpen(input.signal, false);
    } catch (error) {
      const brokerError = error instanceof BrokerError ? error : new BrokerError("APPROVAL_DENIED", false);
      await this.#auditDenied(baseAudit, started, brokerError.code);
      throw brokerError;
    }

    const dispatchNow = this.#now();
    const remainingMs = Date.parse(this.#policy.expiresAt) - dispatchNow.getTime();
    if (this.#policy.isExpired(dispatchNow) || remainingMs <= 0) {
      await this.#auditDenied(baseAudit, started, "POLICY_EXPIRED");
      throw new BrokerError("POLICY_EXPIRED", false);
    }

    try {
      return await this.#vault.withBearerToken({
        policyDigest: this.#policy.policyDigest,
        tokenRef: input.prepared.route.tokenRef,
        now: this.#now(),
        use: async (token) => {
          this.#assertOpen(input.signal, false);
          return this.#sendAndAudit({
            prepared: input.prepared,
            pinnedAddress: input.pinnedAddress,
            hostname: input.hostname,
            token,
            baseAudit,
            started,
            signal: input.signal,
            timeoutMs: Math.max(1, Math.min(BROKER_REQUEST_TIMEOUT_MS, remainingMs)),
          });
        },
      });
    } catch (error) {
      if (error instanceof BrokerError) throw error;
      const brokerError = error instanceof VaultError && error.code === "POLICY_REVOKED"
        ? new BrokerError("POLICY_REVOKED", false)
        : new BrokerError("TOKEN_UNAVAILABLE", false);
      await this.#auditDenied(baseAudit, started, brokerError.code);
      throw brokerError;
    }
  }

  #baseAuditRecord(
    prepared: PreparedRequest,
    containsToken: boolean,
    fingerprint: SecretFingerprint,
    started: Date,
  ): BaseAuditRecord {
    return {
      version: 1 as const,
      eventId: `evt_${randomBytes(16).toString("base64url")}`,
      policyId: this.#policy.policyId,
      policyDigest: this.#policy.policyDigest,
      routeId: prepared.route.routeId,
      scopeId: prepared.route.scopeId,
      method: prepared.request.method,
      origin: prepared.route.origin,
      path: containsToken ? "/[redacted]" : prepared.route.pathTemplate,
      startedAt: started.toISOString(),
      tokenFingerprint: fingerprint,
    };
  }

  async #beginAudit(
    prepared: PreparedRequest,
    token: string,
    fingerprint: SecretFingerprint,
    signal: AbortSignal,
  ) {
    const started = this.#now();
    const containsToken = requestContainsToken(prepared, token);
    const baseAudit = this.#baseAuditRecord(prepared, containsToken, fingerprint, started);
    await this.#appendAudit({
      ...baseAudit,
      phase: "started",
      status: null,
      durationMs: 0,
      outcome: "pending",
    }, false);
    this.#assertOpen(signal, false);
    return { started, baseAudit, containsToken };
  }

  async #auditDenied(
    baseAudit: BaseAuditRecord,
    started: Date,
    errorCode: BrokerErrorCode,
  ): Promise<void> {
    await this.#appendAudit({
      ...baseAudit,
      phase: "finished",
      status: null,
      durationMs: this.#durationSince(started),
      outcome: "denied",
      errorCode,
    }, false);
  }

  async #sendAndAudit(input: {
    readonly prepared: PreparedRequest;
    readonly pinnedAddress: ResolvedAddress;
    readonly hostname: string;
    readonly token: string;
    readonly baseAudit: BaseAuditRecord;
    readonly started: Date;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
  }): Promise<BrokerResponse> {
    const { baseAudit, started } = input;
    this.#assertOpen(input.signal, false);
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${input.token}`,
      host: input.hostname,
    };
    if (input.prepared.body.bytes !== undefined) headers["content-type"] = "application/json";

    let raw: RawHttpsResponse;
    try {
      raw = await this.#transport({
        address: input.pinnedAddress.address,
        family: input.pinnedAddress.family,
        hostname: input.hostname,
        servername: input.hostname,
        port: 443,
        method: input.prepared.request.method,
        path: input.prepared.transportPath,
        headers: Object.freeze(headers),
        ...(input.prepared.body.bytes === undefined ? {} : { body: input.prepared.body.bytes }),
        timeoutMs: input.timeoutMs,
      }, input.signal);
      if (this.#state !== "open" || input.signal.aborted) {
        if (raw.body instanceof Uint8Array) raw.body.fill(0);
        throw new BrokerError("REQUEST_ABORTED", true);
      }
    } catch {
      const write = isWriteMethod(input.prepared.request.method);
      const error = new BrokerError(write ? "WRITE_OUTCOME_UNKNOWN" : "TRANSPORT_FAILED", true);
      await this.#appendAudit({
        ...baseAudit,
        phase: "finished",
        status: null,
        durationMs: this.#durationSince(started),
        outcome: "transport-error",
        errorCode: error.code,
      }, true);
      throw error;
    }

    let response: BrokerResponse;
    try {
      response = processResponse(raw, input.prepared.route, input.token);
    } catch (error) {
      const brokerError = error instanceof BrokerError ? error : new BrokerError("RESPONSE_REJECTED", true);
      await this.#appendAudit({
        ...baseAudit,
        phase: "finished",
        status: Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : null,
        durationMs: this.#durationSince(started),
        outcome: auditOutcome(brokerError),
        errorCode: brokerError.code,
      }, true);
      throw brokerError;
    }

    await this.#appendAudit({
      ...baseAudit,
      phase: "finished",
      status: raw.status,
      durationMs: this.#durationSince(started),
      outcome: "success",
    }, true);
    this.#assertOpen(input.signal, true);
    return response;
  }

  async #appendAudit(record: AuditRecord, dispatched: boolean): Promise<void> {
    try {
      AuditRecordSchema.parse(record);
      await this.#auditSink.append(Object.freeze(record));
    } catch {
      throw new BrokerError("AUDIT_FAILED", dispatched);
    }
  }

  #durationSince(started: Date): number {
    return Math.max(0, Math.round(this.#now().getTime() - started.getTime()));
  }

  #assertOpen(signal: AbortSignal, dispatched: boolean): void {
    if (this.#state !== "open" || signal.aborted) throw new BrokerError("REQUEST_ABORTED", dispatched);
  }

  async #finish(reason: FinishReason): Promise<void> {
    await Promise.allSettled([...this.#inFlight]);
    const now = this.#now();
    const vaultReason = this.#policy.isExpired(now) ? "expired" : reason;
    try {
      await this.#vault.finishPolicy({ policyDigest: this.#policy.policyDigest, reason: vaultReason, at: now });
    } catch {
      this.#state = "closed";
      throw new BrokerError("TOKEN_UNAVAILABLE", false);
    }
    this.#state = "closed";
  }
}
