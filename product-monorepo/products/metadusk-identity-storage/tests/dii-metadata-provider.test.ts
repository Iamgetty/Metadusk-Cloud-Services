import test from "node:test";
import assert from "node:assert/strict";
import { createDiiMetadataAuthenticator, createDiiMetadataProviderHandler, type DiiMetadataOperationDefinition } from "../src/dii-metadata-provider.js";

const tenantId = "mdi-conformance-staging";
const principal = {
  servicePrincipalId: "dii-staging-provider",
  tenantId,
  scopes: ["mis:metadata:read", "mis:metadata:write"],
};

function operation(
  handle: DiiMetadataOperationDefinition["handle"],
  validateArgs: DiiMetadataOperationDefinition["validateArgs"] = args => args.length === 1 && typeof args[0] === "string",
  validateResult: DiiMetadataOperationDefinition["validateResult"] = result => Boolean(result && typeof result === "object"),
): DiiMetadataOperationDefinition {
  return { handle, validateArgs, validateResult };
}

const REQUIRED_METHODS: Record<string, readonly string[]> = {
  applications: ["create", "list", "find", "revoke", "updateScopes"],
  organisations: ["create", "find", "listForIdentity", "membership", "members", "addMember", "updateRole", "removeMember"],
  serviceIdentities: ["create", "find", "revoke", "list", "updateScopes"],
  federation: ["create", "list", "find", "findByAudience", "revoke"],
  oauthState: [
    "getConsent", "saveConsent", "createPending", "consumePending", "createAuthorizationCode",
    "redeemAuthorizationCode", "recordIssuedToken", "isTokenRevoked", "revokeToken",
    "revokeConsent", "getAuthorizationCodeChallenge", "createRefreshToken", "rotateRefreshToken",
    "revokeRefreshToken", "listConsents", "saveOidcLoginState", "consumeOidcLoginState",
    "saveOidcSession", "getOidcSession", "deleteOidcSession", "saveOidcIdentity", "getOidcIdentity",
  ],
  system: ["cleanupExpired"],
};

function completeRegistry(overrides: Record<string, Record<string, DiiMetadataOperationDefinition>> = {}) {
  const registry: Record<string, Record<string, DiiMetadataOperationDefinition>> = {};
  for (const [group, methods] of Object.entries(REQUIRED_METHODS)) {
    registry[group] = {};
    for (const method of methods) {
      registry[group][method] = operation(async () => ({}), () => true, () => true);
    }
  }
  for (const [group, methods] of Object.entries(overrides)) {
    Object.assign(registry[group] ??= {}, methods);
  }
  return registry;
}

test("serves the DII adapter route and exact success envelope with validated operation schemas", async () => {
  let context: unknown;
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: completeRegistry({
      applications: {
        find: operation(async (args, receivedContext) => {
          context = receivedContext;
          return { applicationId: args[0] };
        }),
      },
    }),
    createRequestId: () => "req_dii_00000001",
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    tenantId,
    result: { applicationId: "app_00000001" },
  });
  assert.deepEqual(context, {
    tenantId,
    principalId: principal.servicePrincipalId,
    requestId: "req_dii_00000001",
  });
});

test("rejects invalid operation arguments before calling the handler", async () => {
  let called = false;
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: completeRegistry({ applications: { find: operation(async () => { called = true; return {}; }) } }),
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: [{ unexpected: true }] }),
  }));
  assert.equal(response.status, 400);
  assert.equal(called, false);
});

test("rejects secret-bearing inputs, bearer strings and compact JWTs", async () => {
  for (const value of [
    { clientSecret: "not-allowed" },
    { metadata: "Bearer " + "x".repeat(48) },
    { metadata: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.signaturevalue123" },
  ]) {
    let called = false;
    const handler = createDiiMetadataProviderHandler({
      authenticate: async () => principal,
      readiness: async () => true,
      registries: completeRegistry({ applications: { create: operation(async () => { called = true; return {}; }, () => true) } }),
    });
    const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, args: [value] }),
    }));
    assert.equal(response.status, 400);
    assert.equal(called, false);
  }
});

test("rejects secret-bearing results and results outside the declared schema", async () => {
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: completeRegistry({
      applications: {
        find: operation(async () => ({ clientSecret: "must-not-escape" }), undefined, () => true),
      },
    }),
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 502);
  assert.equal(JSON.stringify(await response.json()).includes("must-not-escape"), false);
});

test("keeps verifier operations outside MIS", async () => {
  let called = false;
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: {
      applications: {
        authenticate: operation(async () => { called = true; return {}; }),
      },
    },
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/authenticate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 501);
  assert.equal((await response.json() as { error: string }).error, "separate_secret_provider_required");
  assert.equal(called, false);
});

test("provider readiness stays closed until every non-secret operation has a schema and handler", async () => {
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: operation(async () => ({})) } },
  });
  const response = await handler(new Request("https://mis.example/health/ready"));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "not_ready" });
});

test("requires authenticated tenant context and the correct operation scope", async () => {
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => ({ ...principal, scopes: ["mis:metadata:write"] }),
    readiness: async () => true,
    registries: completeRegistry({ applications: { find: operation(async () => ({})) } }),
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 403);
});

test("rejects tenant spoofing and extra top-level fields", async () => {
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: completeRegistry({ applications: { find: operation(async () => ({})) } }),
  });
  for (const body of [
    { tenantId: "another-tenant", args: ["app_00000001"] },
    { tenantId, args: ["app_00000001"], extra: true },
  ]) {
    const response = await handler(new Request("https://mis.example/v1/dii/metadata/applications/find", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    assert.equal(response.status, 400);
  }
});


test("derives the DII service principal and tenant only from verified token claims", async () => {
  const authenticate = createDiiMetadataAuthenticator(async token => {
    assert.equal(token, "verified-service-token");
    return {
      sub: "dii-workload-identity",
      tenant_id: "mdi-conformance-staging",
      scope: "mis:metadata:read mis:metadata:write",
    };
  });
  const result = await authenticate(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    headers: { authorization: "Bearer verified-service-token" },
  }));
  assert.deepEqual(result, {
    tenantId: "mdi-conformance-staging",
    servicePrincipalId: "dii-workload-identity",
    scopes: ["mis:metadata:read", "mis:metadata:write"],
  });
});

test("rejects missing tenant claims and malformed service authorization", async () => {
  const missingTenant = createDiiMetadataAuthenticator(async () => ({ sub: "service-identity" }));
  const malformed = createDiiMetadataAuthenticator(async () => { throw new Error("invalid signature"); });
  assert.equal(await missingTenant(new Request("https://mis.example")), null);
  assert.equal(await malformed(new Request("https://mis.example", {
    headers: { authorization: "Bearer bad-token" },
  })), null);
});


test("rejects unknown system operations instead of treating them as registered", async () => {
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: completeRegistry(),
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/system/unknown", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: [] }),
  }));
  assert.equal(response.status, 404);
});


test("DII system health returns the adapter-compatible ready envelope only for a complete provider", async () => {
  const handler = createDiiMetadataProviderHandler({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: completeRegistry(),
  });
  const response = await handler(new Request("https://mis.example/v1/dii/metadata/system/health", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: [] }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, tenantId, result: { status: "ready" } });
});
