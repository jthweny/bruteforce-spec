import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  ACCESS_POLICY_JSON_SCHEMA,
  AccessPolicySchema,
  BROKER_ROOT_KEY_ENV,
  BoundAccessPolicy,
  PolicyBindingError,
  TOKEN_PROPOSAL_JSON_SCHEMA,
  WRITE_SCOPE_CONFIRMATION_JSON_SCHEMA,
  accessPolicyDigest,
  bindAccessPolicy,
  isBoundAccessPolicy,
  parseTokenProposal,
  signAccessPolicy,
  signWriteScopeConfirmation,
  tokenProposalDigest,
} from "../src/site-mapping/schema.ts";

const NOW = new Date("2026-01-01T10:30:00.000Z");
const TOKEN_REF = "tok_AAAAAAAAAAAAAAAAAAAAAA";
const ENVIRONMENT = { [BROKER_ROOT_KEY_ENV]: randomBytes(32).toString("base64") };

const readProposal = () => ({
  schemaVersion: 1,
  proposalId: "site-map-1",
  siteOrigin: "https://portal.example.com",
  tokenType: "oauth_access_token",
  issuancePath: "official",
  evidence: "Official provider scope documentation.",
  maxExpiryHours: 8,
  revokeOnFinish: true,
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
          { name: "access_token", shape: { kind: "redacted" } },
        ],
      },
    }],
  }],
});

const writeProposal = () => ({
  ...readProposal(),
  proposalId: "site-map-write",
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
      queryParameters: [],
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

const policyFor = (proposalInput: unknown) => {
  const proposal = parseTokenProposal(proposalInput);
  const scope = proposal.scopes[0];
  const route = scope?.routes[0];
  if (scope === undefined || route === undefined) throw new Error("Invalid test proposal");
  const unsigned = {
    schemaVersion: 1,
    policyId: "policy-1",
    proposalDigest: tokenProposalDigest(proposal),
    approvedAt: "2026-01-01T10:00:00.000Z",
    expiresAt: "2026-01-01T18:00:00.000Z",
    revokeOnFinish: true,
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    origins: [
      { origin: "https://portal.example.com", ownership: "third-party" },
      { origin: "https://api.example.com", ownership: "third-party" },
    ],
    grants: [{
      scopeId: scope.id,
      tokenRef: TOKEN_REF,
      routes: [{ routeId: route.id, methods: [...route.methods] }],
    }],
  };
  return { ...unsigned, signature: signAccessPolicy(unsigned, ENVIRONMENT) };
};

const bind = (proposal: unknown, policy: unknown, writeConfirmation?: unknown) => bindAccessPolicy({
  proposal,
  policy,
  writeConfirmation,
  now: NOW,
  environment: ENVIRONMENT,
});

describe("site-mapping proposal and policy schemas", () => {
  test("requires strict proposal metadata and matching issuance evidence", () => {
    expect(parseTokenProposal(readProposal())).toMatchObject({
      tokenType: "oauth_access_token",
      issuancePath: "official",
      maxExpiryHours: 8,
      revokeOnFinish: true,
    });
    expect(() => parseTokenProposal({ ...readProposal(), unexpected: true })).toThrow();
    for (const field of ["tokenType", "issuancePath", "evidence", "maxExpiryHours", "revokeOnFinish"] as const) {
      const proposal: Record<string, unknown> = structuredClone(readProposal());
      delete proposal[field];
      expect(() => parseTokenProposal(proposal)).toThrow();
    }
    const mismatchBase = readProposal();
    const mismatch = {
      ...mismatchBase,
      scopes: mismatchBase.scopes.map(scope => ({ ...scope, basis: { kind: "derived", rationale: "Observed from a first-party implementation." } })),
    };
    expect(() => parseTokenProposal(mismatch)).toThrow();
    const enabledBase = readProposal();
    const enabled = { ...enabledBase, scopes: enabledBase.scopes.map(scope => ({ ...scope, enabled: true })) };
    expect(() => parseTokenProposal(enabled)).toThrow();
    const exposedBase = readProposal();
    const exposedSecret = {
      ...exposedBase,
      scopes: exposedBase.scopes.map(scope => ({
        ...scope,
        routes: scope.routes.map(route => ({
          ...route,
          response: { kind: "object", fields: [{ name: "id", shape: { kind: "string" } }, { name: "access_token", shape: { kind: "string" } }] },
        })),
      })),
    };
    expect(() => parseTokenProposal(exposedSecret)).toThrow();
  });

  test("uses stable canonical proposal digests", () => {
    const proposal = parseTokenProposal(readProposal());
    const reordered = {
      scopes: readProposal().scopes,
      revokeOnFinish: true,
      maxExpiryHours: 8,
      evidence: "Official provider scope documentation.",
      issuancePath: "official",
      tokenType: "oauth_access_token",
      siteOrigin: "https://portal.example.com",
      proposalId: "site-map-1",
      schemaVersion: 1,
    };
    expect(tokenProposalDigest(parseTokenProposal(reordered))).toBe(tokenProposalDigest(proposal));
    const changed = readProposal();
    changed.scopes[0]!.routes[0]!.queryParameters = [];
    expect(tokenProposalDigest(parseTokenProposal(changed))).not.toBe(tokenProposalDigest(proposal));
  });

  test("authenticates policies before narrowing and enforces proposal lifetime", () => {
    const proposal = readProposal();
    const policy = policyFor(proposal);
    const bound = bind(proposal, policy);
    expect(isBoundAccessPolicy(bound)).toBe(true);
    const requirements: unknown = bound.tokenRequirements();
    expect(requirements).toEqual([{
      tokenRef: TOKEN_REF,
      tokenType: "oauth_access_token",
      origin: "https://api.example.com",
      scopes: ["projects:read"],
    }]);

    const tamperedProposal = { ...proposal, evidence: "Different public evidence after signing." };
    const tamperedPolicy = {
      ...policy,
      proposalDigest: tokenProposalDigest(parseTokenProposal(tamperedProposal)),
    };
    expect(() => bind(tamperedProposal, tamperedPolicy)).toThrow(PolicyBindingError);
    expect(() => bind(proposal, { ...policy, expiresAt: "2026-01-01T17:00:00.000Z" })).toThrow(PolicyBindingError);

    const shortProposal = { ...proposal, maxExpiryHours: 1 };
    expect(() => bind(shortProposal, policyFor(shortProposal))).toThrow(PolicyBindingError);
  });

  test("rejects forged bound-policy instances", () => {
    const forged = Object.create(BoundAccessPolicy.prototype);
    expect(forged instanceof BoundAccessPolicy).toBe(true);
    expect(isBoundAccessPolicy(forged)).toBe(false);
    expect(() => Reflect.construct(BoundAccessPolicy, [])).toThrow(PolicyBindingError);
  });

  test("enforces derived-origin ownership after authenticating the policy", () => {
    const base = readProposal();
    const proposal = {
      ...base,
      issuancePath: "derived",
      evidence: "Observed from first-party implementation behavior.",
      scopes: base.scopes.map(scope => ({ ...scope, basis: { kind: "derived", rationale: "Observed from a first-party implementation." } })),
    };
    expect(() => bind(proposal, policyFor(proposal))).toThrow(PolicyBindingError);

    const signed = policyFor(proposal);
    const { signature: _signature, ...unsigned } = signed;
    const firstPartyUnsigned = {
      ...unsigned,
      origins: unsigned.origins.map((entry) => ({ ...entry, ownership: "first-party" })),
    };
    const firstParty = { ...firstPartyUnsigned, signature: signAccessPolicy(firstPartyUnsigned, ENVIRONMENT) };
    expect(bind(proposal, firstParty).resolve("project-get", "GET")).toBeDefined();
  });

  test("requires an independently authenticated write confirmation", () => {
    const proposal = writeProposal();
    const policy = policyFor(proposal);
    const parsedPolicy = AccessPolicySchema.parse(policy);
    expect(() => bind(proposal, policy)).toThrow(PolicyBindingError);

    const unsignedConfirmation = {
      schemaVersion: 1,
      kind: "write-scope-confirmation",
      decision: "approve-write-scopes",
      policyId: policy.policyId,
      proposalDigest: policy.proposalDigest,
      policyDigest: accessPolicyDigest(parsedPolicy),
      confirmedAt: "2026-01-01T10:15:00.000Z",
      nonce: "BBBBBBBBBBBBBBBBBBBBBB",
    };
    const confirmation = {
      ...unsignedConfirmation,
      signature: signWriteScopeConfirmation(unsignedConfirmation, ENVIRONMENT),
    };
    expect(bind(proposal, policy, confirmation).resolve("project-update", "PATCH")).toBeDefined();
    expect(() => bind(proposal, policy, { ...confirmation, confirmedAt: "2026-01-01T10:16:00.000Z" })).toThrow(PolicyBindingError);
  });

  test("keeps checked-in top-level required fields aligned with runtime guidance", async () => {
    const files = [
      ["../schemas/site-mapping-token-proposal.schema.json", TOKEN_PROPOSAL_JSON_SCHEMA],
      ["../schemas/site-mapping-access-policy.schema.json", ACCESS_POLICY_JSON_SCHEMA],
      ["../schemas/site-mapping-write-confirmation.schema.json", WRITE_SCOPE_CONFIRMATION_JSON_SCHEMA],
    ] as const;
    for (const [path, runtimeSchema] of files) {
      const checkedIn = JSON.parse(await readFile(new URL(path, import.meta.url), "utf8")) as { required: string[] };
      expect(new Set(checkedIn.required)).toEqual(new Set(runtimeSchema.required as string[]));
    }
  });
});
