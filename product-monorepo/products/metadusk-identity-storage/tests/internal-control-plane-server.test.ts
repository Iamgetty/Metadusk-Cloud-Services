import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createMisInternalControlPlaneServer } from "../src/internal-control-plane-server.js";
import {
  TenantControlPlaneService,
  TenantConflictError,
  type TenantMetadata,
  type TenantMetadataRepository,
} from "../src/tenant-control-plane.js";

class MemoryTenantRepository implements TenantMetadataRepository {
  private readonly values = new Map<string, TenantMetadata>();
  async create(value: TenantMetadata) {
    if (this.values.has(value.tenantId)) throw new TenantConflictError();
    this.values.set(value.tenantId, value);
  }
  async get(id: string) { return this.values.get(id) ?? null; }
  async listAudit() { return []; }
  async update(value: TenantMetadata, expectedVersion: number) {
    if (this.values.get(value.tenantId)?.version !== expectedVersion) throw new TenantConflictError();
    this.values.set(value.tenantId, value);
  }
}

const tenantId = "tnt_" + "a".repeat(32);

test("private MCS control plane authenticates, provisions, reads and transitions tenants", async (t) => {
  const audit: string[] = [];
  const service = new TenantControlPlaneService(new MemoryTenantRepository(), () => new Date("2026-12-13T00:00:00.000Z"), () => "a".repeat(32));
  const server = createMisInternalControlPlaneServer({
    tenants: service,
    verifyMcsToken: async (token) => {
      if (token !== "mcs-valid" && token !== "mcs-no-scope" && token !== "mcs-approver") throw new Error("invalid token");
      return {
        sub: token === "mcs-approver" ? "mcs_reviewer_02" : "mcs_operator_01",
        scope: token === "mcs-approver"
          ? "mcs.mis.tenants.manage mcs.mis.tenants.approve"
          : token === "mcs-valid" ? "mcs.mis.tenants.manage" : "mcs.mis.tenants.read",
      };
    },
    audit: async (event) => { audit.push(event.action); },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const unauthenticated = await fetch(`${base}/internal/v1/tenants`, { method: "POST" });
  assert.equal(unauthenticated.status, 401);

  const forbidden = await fetch(`${base}/internal/v1/tenants`, {
    method: "POST",
    headers: { authorization: "Bearer mcs-no-scope", "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Blocked Org", region: "eu-north-1", retentionDays: 365 }),
  });
  assert.equal(forbidden.status, 403);

  const created = await fetch(`${base}/internal/v1/tenants`, {
    method: "POST",
    headers: { authorization: "Bearer mcs-valid", "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Example Organisation", region: "eu-north-1", retentionDays: 365,
      storageLimitBytes: 1048576, monthlyRequestLimit: 10000,
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("location"), `/internal/v1/tenants/${tenantId}`);
  const tenant = (await created.json() as { tenant: TenantMetadata }).tenant;
  assert.equal(tenant.status, "PROVISIONING");
  assert.equal(tenant.createdBy, "mcs_operator_01");

  const read = await fetch(`${base}/internal/v1/tenants/${tenantId}`, {
    headers: { authorization: "Bearer mcs-valid" },
  });
  assert.equal(read.status, 200);

  const activated = await fetch(`${base}/internal/v1/tenants/${tenantId}/status`, {
    method: "PATCH",
    headers: { authorization: "Bearer mcs-approver", "content-type": "application/json" },
    body: JSON.stringify({ status: "ACTIVE", expectedVersion: 1 }),
  });
  assert.equal(activated.status, 200);
  const activatedTenant = (await activated.json() as { tenant: TenantMetadata }).tenant;
  assert.equal(activatedTenant.status, "ACTIVE");
  assert.equal(activatedTenant.approvedBy, "mcs_reviewer_02");

  const auditRead = await fetch(`${base}/internal/v1/tenants/${tenantId}/audit?limit=5`, {
    headers: { authorization: "Bearer mcs-valid" },
  });
  assert.equal(auditRead.status, 200);
  assert.deepEqual((await auditRead.json() as { events: unknown[] }).events, []);

  const stale = await fetch(`${base}/internal/v1/tenants/${tenantId}/status`, {
    method: "PATCH",
    headers: { authorization: "Bearer mcs-valid", "content-type": "application/json" },
    body: JSON.stringify({ status: "SUSPENDED", expectedVersion: 1 }),
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(audit, ["tenant.provisioned", "tenant.read", "tenant.status_changed", "tenant.audit_read"]);
});

test("MCS tenant endpoint rejects unknown input fields", async (t) => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository());
  const server = createMisInternalControlPlaneServer({
    tenants: service,
    verifyMcsToken: async () => ({ sub: "mcs_operator_01", scope: "mcs.mis.tenants.manage" }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/internal/v1/tenants`, {
    method: "POST",
    headers: { authorization: "Bearer valid", "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Example Org", region: "eu-north-1", retentionDays: 365, tenantId: "attacker-controlled" }),
  });
  assert.equal(response.status, 400);
});
