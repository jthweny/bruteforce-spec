import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccessPolicySchema,
  BoundAccessPolicy,
  HttpsOriginSchema,
  accessPolicyDigest,
  bindAccessPolicy,
  parseTokenProposal,
  signAccessPolicy,
  signWriteScopeConfirmation,
  tokenProposalDigest,
  type BoundAccessPolicy as BoundPolicy,
} from "../src/site-mapping/schema.ts";
import {
  ApiBroker,
  BrokerError,
  isPublicAddress,
  type ActionApprovalGate,
  type AddressResolver,
  type AuditRecord,
  type AuditSink,
  type HttpsTransport,
  type PinnedHttpsRequest,
  type RawHttpsResponse,
  type WriteActionChallenge,
} from "../src/site-mapping/broker.ts";
import {
  EncryptedFileVault,
  SITE_MAPPING_VAULT_KEY_ENV,
  type TokenMetadata,
} from "../src/site-mapping/vault.ts";

const NOW = new Date("2026-01-01T10:30:00.000Z");
const temporaryDirectories: string[] = [];
const openVaults = new Set<EncryptedFileVault>();

const jsonResponse = (value: unknown, status = 200): RawHttpsResponse => ({
  status,
  contentType: "application/json; charset=utf-8",
  body: new TextEncoder().encode(JSON.stringify(value)),
});

const proposalMetadata = {
  schemaVersion: 1,
  siteOrigin: "https://portal.example.com",
  tokenType: "oauth_access_token",
  issuancePath: "official",
  evidence: "Official provider scope documentation.",
  maxExpiryHours: 8,
  revokeOnFinish: true,
};

const readProposal = () => ({
  ...proposalMetadata,
  proposalId: "broker-read",
  scopes: [{
    id: "projects-read",
    tokenScope: "projects:read",
    authorityOrigin: "https://api.example.com",
    basis: { kind: "official", documentationUrl: "https://docs.example.com/oauth/scopes" },
    access: "read",
    enabled: false,
    routes: [{
      id: "project-get",
      origin: "https://api.example.com",
      pathTemplate: "/v1/projects/{projectId}",
      methods: ["GET"],
      queryParameters: ["include"],
      requestBody: { kind: "none" },
      response: {
        kind: "object",
        fields: [
          { name: "id", shape: { kind: "string" } },
          { name: "display", shape: { kind: "string" } },
          { name: "access_token", shape: { kind: "redacted" } },
          { name: "echo", shape: { kind: "string" } },
        ],
      },
    }],
  }],
});

const writeProposal = () => ({
  ...proposalMetadata,
  proposalId: "broker-write",
  scopes: [{
    id: "projects-write",
    tokenScope: "projects:write",
    authorityOrigin: "https://api.example.com",
    basis: { kind: "official", documentationUrl: "https://docs.example.com/oauth/scopes" },
    access: "write",
    enabled: false,
    routes: [{
      id: "project-update",
      origin: "https://api.example.com",
      pathTemplate: "/v1/projects/{projectId}",
      methods: ["PATCH"],
      queryParameters: ["notify"],
      requestBody: {
        kind: "json",
        required: true,
        maxBytes: 1024,
        shape: {
          kind: "object",
          fields: [{ name: "name", required: true, shape: { kind: "string", maxLength: 80 } }],
        },
      },
      response: { kind: "object", fields: [{ name: "id", shape: { kind: "string" } }] },
    }],
  }],
});

const publicResolver: AddressResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const readRequest = () => ({
  routeId: "project-get",
  method: "GET",
  pathParameters: [{ name: "projectId", value: "project-42" }],
  query: [{ name: "include", value: "summary" }],
});
const writeRequest = () => ({
  routeId: "project-update",
  method: "PATCH",
  pathParameters: [{ name: "projectId", value: "project-42" }],
  query: [{ name: "notify", value: "owners" }],
  body: { name: "Revised project" },
});

type SetupOptions = {
  readonly write?: boolean;
  readonly resolver?: AddressResolver;
  readonly transport?: HttpsTransport;
  readonly auditSink?: AuditSink;
  readonly approvalGate?: ActionApprovalGate;
  readonly routeTemplate?: (token: string) => string;
  readonly now?: () => Date;
  readonly tokenExpiresAt?: string;
};

type BrokerFixture = {
  readonly broker: ApiBroker;
  readonly policy: BoundPolicy;
  readonly vault: EncryptedFileVault;
  readonly metadata: TokenMetadata;
  readonly token: string;
  readonly requests: PinnedHttpsRequest[];
  readonly responseBodies: Uint8Array[];
  readonly audits: AuditRecord[];
  readonly challenges: WriteActionChallenge[];
};

const setupBroker = async (options: SetupOptions = {}): Promise<BrokerFixture> => {
  const directory = await mkdtemp(join(tmpdir(), "site-mapping-broker-"));
  temporaryDirectories.push(directory);
  const token = randomBytes(32).toString("base64url");
  const environment = { [SITE_MAPPING_VAULT_KEY_ENV]: randomBytes(32).toString("base64") };
  const vault = await EncryptedFileVault.open({ path: join(directory, "vault.json"), environment, now: () => NOW });
  openVaults.add(vault);
  const proposal = options.write ? writeProposal() : readProposal();
  const firstRoute = proposal.scopes[0]?.routes[0];
  if (firstRoute !== undefined && options.routeTemplate !== undefined) firstRoute.pathTemplate = options.routeTemplate(token);
  const parsedProposal = parseTokenProposal(proposal);
  const tokenScope = options.write ? "projects:write" : "projects:read";
  const metadata = await vault.storeBearerToken({
    token,
    tokenType: "oauth_access_token",
    origin: HttpsOriginSchema.parse("https://api.example.com"),
    scopes: [tokenScope],
    expiresAt: options.tokenExpiresAt ?? "2026-01-01T20:00:00.000Z",
  });
  const unsignedPolicy = {
    schemaVersion: 1,
    policyId: options.write ? "policy-write" : "policy-read",
    proposalDigest: tokenProposalDigest(parsedProposal),
    approvedAt: "2026-01-01T10:00:00.000Z",
    expiresAt: "2026-01-01T18:00:00.000Z",
    revokeOnFinish: true,
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    origins: [
      { origin: "https://portal.example.com", ownership: "third-party" },
      { origin: "https://api.example.com", ownership: "third-party" },
    ],
    grants: [{
      scopeId: options.write ? "projects-write" : "projects-read",
      tokenRef: metadata.tokenRef,
      routes: [{
        routeId: options.write ? "project-update" : "project-get",
        methods: [options.write ? "PATCH" : "GET"],
      }],
    }],
  };
  const policyObject = { ...unsignedPolicy, signature: signAccessPolicy(unsignedPolicy, environment) };
  const parsedPolicy = AccessPolicySchema.parse(policyObject);
  const unsignedConfirmation = options.write ? {
    schemaVersion: 1,
    kind: "write-scope-confirmation",
    decision: "approve-write-scopes",
    policyId: policyObject.policyId,
    proposalDigest: policyObject.proposalDigest,
    policyDigest: accessPolicyDigest(parsedPolicy),
    confirmedAt: "2026-01-01T10:15:00.000Z",
    nonce: "BBBBBBBBBBBBBBBBBBBBBB",
  } : undefined;
  const writeConfirmation = unsignedConfirmation === undefined ? undefined : {
    ...unsignedConfirmation,
    signature: signWriteScopeConfirmation(unsignedConfirmation, environment),
  };
  const policy = bindAccessPolicy({ proposal, policy: policyObject, writeConfirmation, now: NOW, environment });
  const requests: PinnedHttpsRequest[] = [];
  const responseBodies: Uint8Array[] = [];
  const audits: AuditRecord[] = [];
  const challenges: WriteActionChallenge[] = [];
  const transport: HttpsTransport = options.transport ?? (async (request) => {
    requests.push(request);
    const response = options.write
      ? jsonResponse({ id: "project-42" })
      : jsonResponse({
          id: "project-42",
          display: "Visible",
          access_token: randomBytes(24).toString("base64url"),
          echo: token,
          ignored: "must not escape",
        });
    responseBodies.push(response.body);
    return response;
  });
  const auditSink = options.auditSink ?? { append: async (record: AuditRecord) => { audits.push(record); } };
  const approvalGate = options.approvalGate ?? (options.write ? {
    requestApproval: async (challenge: WriteActionChallenge) => {
      challenges.push(challenge);
      return { decision: "approve" as const, actionId: challenge.actionId, actionDigest: challenge.actionDigest };
    },
  } : undefined);
  const broker = await ApiBroker.create({
    policy,
    vault,
    auditSink,
    actionApprovalGate: approvalGate,
    resolver: options.resolver ?? publicResolver,
    transport,
    now: options.now ?? (() => NOW),
  });
  return { broker, policy, vault, metadata, token, requests, responseBodies, audits, challenges };
};

afterEach(async () => {
  await Promise.allSettled([...openVaults].map((vault) => vault.close()));
  openVaults.clear();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("site-mapping HTTPS API broker", () => {
  test("pins public HTTPS, returns type markers, zeros bodies, and audits only the route template", async () => {
    const fixture = await setupBroker();
    const response = await fixture.broker.execute(readRequest());
    expect(fixture.requests[0]).toMatchObject({
      address: "93.184.216.34",
      hostname: "api.example.com",
      servername: "api.example.com",
      path: "/v1/projects/project-42?include=summary",
      headers: { authorization: `Bearer ${fixture.token}`, host: "api.example.com" },
    });
    expect(response).toEqual({
      routeId: "project-get",
      status: 200,
      data: { id: "string", display: "string", access_token: "[REDACTED]", echo: "[REDACTED]" },
    });
    expect(fixture.responseBodies[0]?.every((byte) => byte === 0)).toBe(true);
    expect(fixture.audits.map((record) => record.path)).toEqual([
      "/v1/projects/{projectId}",
      "/v1/projects/{projectId}",
    ]);
    expect(JSON.stringify(fixture.audits)).not.toContain("project-42");
    expect(JSON.stringify(fixture.audits)).not.toContain(fixture.metadata.tokenRef);
  });

  test("rejects prototype-forged policies at broker creation", async () => {
    const fixture = await setupBroker();
    const forged = Object.create(BoundAccessPolicy.prototype);
    await expect(ApiBroker.create({
      policy: forged,
      vault: fixture.vault,
      auditSink: { append: async () => {} },
      resolver: publicResolver,
      transport: async () => jsonResponse({}),
      now: () => NOW,
    })).rejects.toMatchObject({ code: "INVALID_REQUEST", dispatched: false });
  });

  test("blocks request widening, lone surrogates, and private DNS before dispatch", async () => {
    const fixture = await setupBroker();
    for (const attempt of [
      { ...readRequest(), routeId: "other-route" },
      { ...readRequest(), method: "POST" },
      { ...readRequest(), pathParameters: [] },
      { ...readRequest(), query: [{ name: "include", value: "\ud800" }] },
      { ...readRequest(), headers: { authorization: "forbidden" } },
    ]) {
      await expect(fixture.broker.execute(attempt)).rejects.toMatchObject({ dispatched: false });
    }
    expect(fixture.requests).toHaveLength(0);

    const privateDns = await setupBroker({ resolver: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ] });
    await expect(privateDns.broker.execute(readRequest())).rejects.toMatchObject({ code: "DNS_REJECTED", dispatched: false });
  });

  test("handles IPv6 special ranges at their boundaries", () => {
    expect(isPublicAddress("2001:2::1")).toBe(false);
    expect(isPublicAddress("2001:db8::1")).toBe(false);
    expect(isPublicAddress("2001:4860:4860::8888")).toBe(true);
    expect(isPublicAddress("100.64.0.1")).toBe(false);
    expect(isPublicAddress("100.63.255.255")).toBe(true);
    expect(isPublicAddress("100.128.0.1")).toBe(true);
    expect(isPublicAddress("2001:10::1")).toBe(false);
    expect(isPublicAddress("2001:20::1")).toBe(false);
  });

  test("obtains a fresh digest-bound approval for every write and zeros the encoded body", async () => {
    const fixture = await setupBroker({ write: true });
    await fixture.broker.execute(writeRequest());
    await fixture.broker.execute({ ...writeRequest(), body: { name: "Another revision" } });
    expect(fixture.challenges).toHaveLength(2);
    expect(fixture.challenges[0]?.actionDigest).not.toBe(fixture.challenges[1]?.actionDigest);
    expect(fixture.requests[0]?.body?.every((byte) => byte === 0)).toBe(true);
    expect(fixture.challenges[0]?.query).toEqual([{ name: "notify", value: "owners" }]);
  });

  test("rejects exact token containment before calling the write gate and audits the denial", async () => {
    let gateCalls = 0;
    const fixture = await setupBroker({
      write: true,
      approvalGate: {
        requestApproval: async () => {
          gateCalls += 1;
          return { decision: "deny" };
        },
      },
    });
    await expect(fixture.broker.execute({
      ...writeRequest(),
      body: { name: fixture.token },
    })).rejects.toMatchObject({ code: "CREDENTIAL_MATERIAL_FORBIDDEN", dispatched: false });
    expect(gateCalls).toBe(0);
    expect(fixture.audits.map((record) => record.phase)).toEqual(["started", "finished"]);
    expect(fixture.audits.at(-1)?.outcome).toBe("denied");
  });

  test("redacts a bearer token embedded in a literal route before either audit record", async () => {
    const fixture = await setupBroker({ routeTemplate: token => `/v1/${token}` });
    await expect(fixture.broker.execute({
      ...readRequest(),
      pathParameters: [],
    })).rejects.toMatchObject({ code: "CREDENTIAL_MATERIAL_FORBIDDEN", dispatched: false });
    expect(fixture.requests).toHaveLength(0);
    expect(fixture.audits.map(record => record.path)).toEqual(["/[redacted]", "/[redacted]"]);
    expect(JSON.stringify(fixture.audits)).not.toContain(fixture.token);
  });

  test("cancelling while the approval gate is paused prevents late dispatch", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = await setupBroker({
      write: true,
      approvalGate: {
        requestApproval: async (challenge) => {
          entered.resolve();
          await release.promise;
          return { decision: "approve", actionId: challenge.actionId, actionDigest: challenge.actionDigest };
        },
      },
    });
    const execution = fixture.broker.execute(writeRequest());
    await entered.promise;
    const finishing = fixture.broker.finish("cancelled");
    release.resolve();
    await expect(execution).rejects.toMatchObject({ dispatched: false });
    await finishing;
    expect(fixture.requests).toHaveLength(0);
  });

  test("failed finish aborts a paused write transport and reports an unknown outcome", async () => {
    const entered = Promise.withResolvers<void>();
    const fixture = await setupBroker({
      write: true,
      transport: async (_request, signal) => {
        entered.resolve();
        const stopped = Promise.withResolvers<RawHttpsResponse>();
        signal.addEventListener("abort", () => stopped.reject(new Error("aborted")), { once: true });
        return stopped.promise;
      },
    });
    const execution = fixture.broker.execute(writeRequest());
    await entered.promise;
    const finishing = fixture.broker.finish("failed");
    await expect(execution).rejects.toMatchObject({ code: "WRITE_OUTCOME_UNKNOWN", dispatched: true });
    await finishing;
  });

  test("finish revokes, purges, and closes the broker to new work", async () => {
    const fixture = await setupBroker();
    await fixture.broker.execute(readRequest());
    await fixture.broker.finish("completed");
    await expect(fixture.broker.execute(readRequest())).rejects.toMatchObject({ code: "BROKER_CLOSED", dispatched: false });
    expect(await fixture.vault.isPolicyRevoked(fixture.policy.policyDigest)).toBe(true);
    await expect(fixture.vault.tokenMetadata(fixture.metadata.tokenRef)).rejects.toMatchObject({ code: "TOKEN_NOT_FOUND" });
  });

  test("sanitizes post-dispatch transport failures", async () => {
    const fixture = await setupBroker({ transport: async () => { throw new Error(randomBytes(32).toString("base64url")); } });
    try {
      await fixture.broker.execute(readRequest());
      throw new Error("Expected transport failure");
    } catch (error) {
      expect(error).toBeInstanceOf(BrokerError);
      expect(error).toMatchObject({ code: "TRANSPORT_FAILED", dispatched: true });
      expect(String(error)).not.toContain(fixture.token);
    }
  });

  test("rejects dot and dot-dot path parameters to prevent route traversal", async () => {
    const fixture = await setupBroker();
    for (const bad of [".", ".."]) {
      await expect(fixture.broker.execute({
        ...readRequest(),
        pathParameters: [{ name: "projectId", value: bad }],
      })).rejects.toMatchObject({ code: "PATH_PARAMETERS_INVALID", dispatched: false });
    }
    expect(fixture.requests).toHaveLength(0);
  });

  test("does not hold the vault lock across write approval and rejects if revoked while awaiting approval", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = await setupBroker({
      write: true,
      approvalGate: {
        requestApproval: async (challenge) => {
          entered.resolve();
          await release.promise;
          return { decision: "approve", actionId: challenge.actionId, actionDigest: challenge.actionDigest };
        },
      },
    });

    const execution = fixture.broker.execute(writeRequest());
    await entered.promise;

    // Vault queries and policy revocation must succeed immediately while waiting on human approval.
    expect(await fixture.vault.isPolicyRevoked(fixture.policy.policyDigest)).toBe(false);
    expect((await fixture.vault.tokenMetadata(fixture.metadata.tokenRef)).tokenRef).toBe(fixture.metadata.tokenRef);
    await fixture.vault.finishPolicy({ policyDigest: fixture.policy.policyDigest, reason: "cancelled", at: NOW });
    expect(await fixture.vault.isPolicyRevoked(fixture.policy.policyDigest)).toBe(true);

    release.resolve();
    await expect(execution).rejects.toMatchObject({ code: "POLICY_REVOKED", dispatched: false });
    expect(fixture.requests).toHaveLength(0);
    expect(fixture.audits.map((record) => record.phase)).toEqual(["started", "finished"]);
    expect(fixture.audits.at(-1)).toMatchObject({ outcome: "denied", errorCode: "POLICY_REVOKED" });
  });

  test("re-evaluates now after write approval so tokens expiring during the wait are not dispatched", async () => {
    let currentTime = new Date("2026-01-01T10:30:00.000Z");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = await setupBroker({
      write: true,
      now: () => currentTime,
      tokenExpiresAt: "2026-01-01T18:00:00.000Z",
      approvalGate: {
        requestApproval: async (challenge) => {
          entered.resolve();
          await release.promise;
          return { decision: "approve", actionId: challenge.actionId, actionDigest: challenge.actionDigest };
        },
      },
    });

    const execution = fixture.broker.execute(writeRequest());
    await entered.promise;
    // Advance past token & policy expiry while human approval is pending.
    currentTime = new Date("2026-01-01T18:01:00.000Z");
    release.resolve();
    await expect(execution).rejects.toMatchObject({ code: "POLICY_EXPIRED", dispatched: false });
    expect(fixture.requests).toHaveLength(0);
  });

  test("executes concurrent requests in parallel without holding the vault lock across network I/O", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const bothStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = await setupBroker({
      transport: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 2) bothStarted.resolve();
        await release.promise;
        inFlight -= 1;
        return jsonResponse({ id: "project-42", display: "Visible", access_token: "secret", echo: "ok" });
      },
    });

    const first = fixture.broker.execute(readRequest());
    const second = fixture.broker.execute(readRequest());
    await bothStarted.promise;
    expect(maxInFlight).toBe(2);
    expect(await fixture.vault.isPolicyRevoked(fixture.policy.policyDigest)).toBe(false);
    release.resolve();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });
});
