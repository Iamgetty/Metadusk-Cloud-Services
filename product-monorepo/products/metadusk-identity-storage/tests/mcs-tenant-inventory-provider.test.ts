import test from "node:test";
import assert from "node:assert/strict";
import { HttpMcsTenantInventoryProvider } from "../src/mcs-tenant-inventory-provider.js";

const token = "m".repeat(48);
const tenantA = `tnt_${"a".repeat(32)}`;
const tenantB = `tnt_${"b".repeat(32)}`;
const now = new Date("2026-12-14T12:00:00.000Z");
const context = { actorId: "mcs-scheduler-service", scopes: ["mcs.mis.usage.scheduler.invoke"] };
const validPayload = {
  providerId: "mcs-tenant-registry",
  audience: "mis-usage-scheduler",
  generatedAt: "2026-12-14T11:59:00.000Z",
  expiresAt: "2026-12-14T12:04:00.000Z",
  tenantIds: [tenantA, tenantB],
};
const config = {
  endpoint: new URL("https://mcs.internal.example/v1/mis/eligible-tenants"),
  bearerToken: token,
  expectedProviderId: "mcs-tenant-registry",
  expectedAudience: "mis-usage-scheduler",
  timeoutMs: 5000,
  maxResponseBytes: 16_384,
  now: () => now,
};

function mockResponse(payload: unknown, status = 200, headers: Record<string, string> = { "content-type": "application/json" }) {
  return new Response(JSON.stringify(payload), { status, headers });
}

test("provider requests tenant inventory with MCS service auth and scheduler context", async () => {
  const originalFetch = globalThis.fetch;
  let request: Request | undefined;
  globalThis.fetch = async (input, init) => {
    request = new Request(input, init);
    return mockResponse(validPayload);
  };
  try {
    const provider = new HttpMcsTenantInventoryProvider(config);
    assert.deepEqual(await provider.listEligibleTenantIds(context), [tenantA, tenantB]);
    assert.equal(request?.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(request?.headers.get("x-mcs-actor-id"), context.actorId);
    assert.equal(request?.redirect, "error");
  } finally { globalThis.fetch = originalFetch; }
});

test("provider rejects unauthorised scheduler context before network access", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return mockResponse(validPayload); };
  try {
    const provider = new HttpMcsTenantInventoryProvider(config);
    await assert.rejects(
      provider.listEligibleTenantIds({ actorId: "mcs-readonly", scopes: ["mcs.mis.usage.read"] }),
      /scheduler context is required/,
    );
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("provider rejects wrong provider identity, audience and expired inventory", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const payload of [
      { ...validPayload, providerId: "untrusted-provider" },
      { ...validPayload, audience: "another-service" },
      { ...validPayload, expiresAt: "2026-12-14T11:59:30.000Z" },
      { ...validPayload, generatedAt: "2026-12-14T12:01:00.000Z" },
      { ...validPayload, expiresAt: "2026-12-14T12:10:00.000Z" },
    ]) {
      globalThis.fetch = async () => mockResponse(payload);
      const provider = new HttpMcsTenantInventoryProvider(config);
      await assert.rejects(provider.listEligibleTenantIds(context));
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("provider rejects malformed, duplicate, oversized and empty tenant inventories", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const payloads = [
      { ...validPayload, tenantIds: [] },
      { ...validPayload, tenantIds: [tenantA, tenantA] },
      { ...validPayload, tenantIds: ["tenant-other"] },
      { ...validPayload, tenantIds: Array.from({ length: 101 }, (_, i) => `tnt_${String(i).padStart(32, "a")}`) },
      { ...validPayload, generatedAt: "not-a-date" },
    ];
    for (const payload of payloads) {
      globalThis.fetch = async () => mockResponse(payload);
      const provider = new HttpMcsTenantInventoryProvider(config);
      await assert.rejects(provider.listEligibleTenantIds(context));
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("provider rejects redirects, non-JSON responses, HTTP errors and oversized bodies", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } });
    await assert.rejects(new HttpMcsTenantInventoryProvider(config).listEligibleTenantIds(context));
    globalThis.fetch = async () => mockResponse(validPayload, 200, { "content-type": "text/plain" });
    await assert.rejects(new HttpMcsTenantInventoryProvider(config).listEligibleTenantIds(context), /application\/json/);
    globalThis.fetch = async () => mockResponse({}, 503);
    await assert.rejects(new HttpMcsTenantInventoryProvider(config).listEligibleTenantIds(context), /HTTP 503/);
    globalThis.fetch = async () => new Response("x".repeat(20_000), { headers: { "content-type": "application/json" } });
    await assert.rejects(new HttpMcsTenantInventoryProvider(config).listEligibleTenantIds(context), /response limit/);
  } finally { globalThis.fetch = originalFetch; }
});

test("provider constructor rejects insecure endpoint and unsafe runtime settings", () => {
  assert.throws(() => new HttpMcsTenantInventoryProvider({ ...config, endpoint: new URL("http://mcs.internal.example/inventory") }), /HTTPS/);
  assert.throws(() => new HttpMcsTenantInventoryProvider({ ...config, bearerToken: "short" }), /credential/);
  assert.throws(() => new HttpMcsTenantInventoryProvider({ ...config, timeoutMs: 100 }), /timeout/);
  assert.throws(() => new HttpMcsTenantInventoryProvider({ ...config, maxResponseBytes: 100 }), /size limit/);
});

test("provider enforces the maximum inventory freshness window", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => mockResponse({
    ...validPayload,
    generatedAt: "2026-12-14T11:50:00.000Z",
    expiresAt: "2026-12-14T12:05:00.000Z",
  });
  try {
    await assert.rejects(
      new HttpMcsTenantInventoryProvider(config).listEligibleTenantIds(context),
      /validity window exceeds/,
    );
  } finally { globalThis.fetch = originalFetch; }
});


test("runtime config is disabled when no MCS inventory settings are supplied", async () => {
  const { readMcsTenantInventoryConfig } = await import("../src/mcs-tenant-inventory-provider.js");
  assert.equal(readMcsTenantInventoryConfig({}), undefined);
});

test("runtime config requires all provider identity and endpoint settings together", async () => {
  const { readMcsTenantInventoryConfig } = await import("../src/mcs-tenant-inventory-provider.js");
  assert.throws(() => readMcsTenantInventoryConfig({
    MIS_MCS_TENANT_INVENTORY_URL: "https://mcs.example/inventory",
  }), /requires URL, token, provider ID and audience/);
});

test("runtime config rejects insecure endpoint and malformed bounds", async () => {
  const { readMcsTenantInventoryConfig } = await import("../src/mcs-tenant-inventory-provider.js");
  const base = {
    MIS_MCS_TENANT_INVENTORY_URL: "https://mcs.example/inventory",
    MIS_MCS_TENANT_INVENTORY_TOKEN: token,
    MIS_MCS_TENANT_INVENTORY_PROVIDER_ID: "mcs-registry",
    MIS_MCS_TENANT_INVENTORY_AUDIENCE: "mis-scheduler",
  };
  assert.throws(() => readMcsTenantInventoryConfig({ ...base, MIS_MCS_TENANT_INVENTORY_URL: "http://mcs.example/inventory" }));
  assert.throws(() => readMcsTenantInventoryConfig({ ...base, MIS_MCS_TENANT_INVENTORY_TIMEOUT_MS: "100" }));
  assert.throws(() => readMcsTenantInventoryConfig({ ...base, MIS_MCS_TENANT_INVENTORY_MAX_RESPONSE_BYTES: "10" }));
  const config = readMcsTenantInventoryConfig(base);
  assert.equal(config?.timeoutMs, 5000);
  assert.equal(config?.maxResponseBytes, 16_384);
});
