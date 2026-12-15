import test from "node:test";
import assert from "node:assert/strict";
import { createMisMetadataOperationRouter } from "../api/metadata-operation-router.js";

const tenantId = `tnt_${"a".repeat(32)}`;
const principal = { servicePrincipalId: "svc_conformance_001", tenantId, scopes: ["mis:metadata:read", "mis:metadata:write"] };

test("binds tenant identity to authenticated service principal, not request body", async () => {
  let received: unknown[] = [];
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async (...args: unknown[]) => { received = args; return { id: "app_00000001" }; } } },
    createRequestId: () => "request_00000001",
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 200);
  const envelope = await response.json() as { ok: boolean; tenantId: string };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.tenantId, tenantId);
  assert.equal((received[1] as { tenantId: string }).tenantId, tenantId);
  assert.equal((received[1] as { principalId: string }).principalId, principal.servicePrincipalId);
});

test("rejects body tenant spoofing before calling an operation", async () => {
  let called = false;
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async () => { called = true; return null; } } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId: "tnt_" + "b".repeat(32), args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 400);
  assert.equal(called, false);
});

test("rejects credential and secret material recursively", async () => {
  let called = false;
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { create: async () => { called = true; return {}; } } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/create", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: [{ display: { passwordHash: "never-store" } }] }),
  }));
  assert.equal(response.status, 400);
  assert.equal(called, false);
});

test("returns not implemented rather than pretending unsupported operations succeeded", async () => {
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: {} },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 501);
});

test("enforces bounded JSON streaming and content type", async () => {
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async () => null } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST", headers: { "content-type": "text/plain" }, body: "{}",
  }));
  assert.equal(response.status, 400);
});


test("does not expose application or service-identity verifier operations through MIS", async () => {
  let called = false;
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: {
      applications: { authenticate: async () => { called = true; return true; } },
      serviceIdentities: { rotate: async () => { called = true; return {}; } },
    },
  });
  for (const route of [
    "/v1/dii/metadata/applications/authenticate",
    "/v1/dii/metadata/serviceIdentities/rotate",
  ]) {
    const response = await router(new Request("https://mis.example" + route, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, args: ["synthetic-id"] }),
    }));
    assert.equal(response.status, 501);
  }
  assert.equal(called, false);
});

test("rejects secret-bearing service results instead of returning them to clients", async () => {
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async () => ({ clientSecret: "must-not-escape" }) } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 502);
  assert.equal(JSON.stringify(await response.json()).includes("must-not-escape"), false);
});


test("accepts application/json with a UTF-8 charset parameter", async () => {
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async () => ({ id: "app_00000002" }) } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ tenantId, args: ["app_00000002"] }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { result: unknown }).result, { id: "app_00000002" });
});

test("rejects malformed declared content length before reading the body", async () => {
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async () => null } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "not-a-number" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"] }),
  }));
  assert.equal(response.status, 413);
});


test("rejects raw bearer and compact JWT strings hidden under generic argument fields", async () => {
  for (const hiddenValue of [
    "Bearer " + "x".repeat(48),
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.signaturevalue123",
  ]) {
    let called = false;
    const router = createMisMetadataOperationRouter({
      authenticate: async () => principal,
      readiness: async () => true,
      registries: { applications: { create: async () => { called = true; return { id: "app_00000001" }; } } },
    });
    const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/create", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, args: [{ metadata: hiddenValue }] }),
    }));
    assert.equal(response.status, 400);
    assert.equal(called, false);
  }
});


test("implements the DII health operation and its success envelope", async () => {
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { system: { health: async () => ({ status: "ready" }) } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/system/health", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: [] }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, tenantId, result: { status: "ready" } });
});

test("rejects extra top-level request fields", async () => {
  let called = false;
  const router = createMisMetadataOperationRouter({
    authenticate: async () => principal,
    readiness: async () => true,
    registries: { applications: { find: async () => { called = true; return null; } } },
  });
  const response = await router(new Request("https://mis.example/v1/dii/metadata/applications/find", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId, args: ["app_00000001"], extra: true }),
  }));
  assert.equal(response.status, 400);
  assert.equal(called, false);
});
