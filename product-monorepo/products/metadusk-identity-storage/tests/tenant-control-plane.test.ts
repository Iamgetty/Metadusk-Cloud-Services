import test from "node:test";
import assert from "node:assert/strict";
import {
  TenantAuthorizationError,
  TenantConflictError,
  TenantControlPlaneService,
  TenantNotFoundError,
  type McsControlPlaneContext,
  type TenantMetadata,
  type TenantMetadataRepository,
} from "../src/tenant-control-plane.js";

class MemoryTenantRepository implements TenantMetadataRepository {
  private readonly tenants = new Map<string, TenantMetadata>();
  async create(tenant: TenantMetadata): Promise<void> {
    if (this.tenants.has(tenant.tenantId)) throw new TenantConflictError();
    this.tenants.set(tenant.tenantId, tenant);
  }
  async get(tenantId: string): Promise<TenantMetadata | null> {
    return this.tenants.get(tenantId) ?? null;
  }
  async listAudit() { return []; }
  async update(tenant: TenantMetadata, expectedVersion: number): Promise<void> {
    const current = this.tenants.get(tenant.tenantId);
    if (!current || current.version !== expectedVersion) throw new TenantConflictError();
    this.tenants.set(tenant.tenantId, tenant);
  }
}

const admin: McsControlPlaneContext = { actorId: "mcs_operator_01", scopes: ["mcs.mis.tenants.manage"] };
const approver: McsControlPlaneContext = { actorId: "mcs_reviewer_02", scopes: ["mcs.mis.tenants.manage", "mcs.mis.tenants.approve"] };
const fixedDate = () => new Date("2026-12-13T00:00:00.000Z");

test("provisions tenant metadata without creating client credentials", async () => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository(), fixedDate, () => "a".repeat(32));
  const tenant = await service.provision(admin, { displayName: "Example Organisation", region: "eu-north-1", retentionDays: 365 });
  assert.equal(tenant.tenantId, `tnt_${"a".repeat(32)}`);
  assert.equal(tenant.status, "PROVISIONING");
  assert.equal(tenant.version, 1);
  assert.equal(tenant.monthlyRequestLimit, null);
  assert.equal(tenant.createdBy, admin.actorId);
  assert.equal("clientSecret" in tenant, false);
});

test("rejects callers without the MCS internal management scope", async () => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository());
  await assert.rejects(
    service.provision({ actorId: "external_app", scopes: ["mis.records.write"] }, {
      displayName: "Example Org", region: "eu-north-1", retentionDays: 365,
    }),
    TenantAuthorizationError,
  );
});

test("enforces tenant lifecycle transitions and optimistic versioning", async () => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository(), fixedDate, () => "b".repeat(32));
  const tenant = await service.provision(admin, { displayName: "Example Organisation", region: "eu-north-1", retentionDays: 365 });
  await assert.rejects(service.transition(admin, tenant.tenantId, "ACTIVE", 1), TenantAuthorizationError);
  const active = await service.transition(approver, tenant.tenantId, "ACTIVE", 1);
  assert.equal(active.status, "ACTIVE");
  assert.equal(active.version, 2);
  assert.equal(active.approvedBy, approver.actorId);
  assert.equal(active.approvedAt, fixedDate().toISOString());
  await assert.rejects(service.transition(approver, tenant.tenantId, "DELETED", 2), TenantConflictError);
  await assert.rejects(service.transition(admin, tenant.tenantId, "SUSPENDED", 1), TenantConflictError);
});

test("returns not found for unknown tenant metadata", async () => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository());
  await assert.rejects(service.get(admin, "tnt_missing"), TenantNotFoundError);
});


test("validates explicitly configured storage quotas", async () => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository(), fixedDate, () => "c".repeat(32));
  const tenant = await service.provision(admin, {
    displayName: "Quota Organisation", region: "eu-north-1", retentionDays: 365, storageLimitBytes: 1024,
  });
  assert.equal(tenant.storageLimitBytes, 1024);
  await assert.rejects(service.provision(admin, {
    displayName: "Invalid Quota", region: "eu-north-1", retentionDays: 365, storageLimitBytes: 0,
  }));
});


test("provisions and validates an explicit monthly request quota", async () => {
  const service = new TenantControlPlaneService(new MemoryTenantRepository(), fixedDate, () => "d".repeat(32));
  const tenant = await service.provision(admin, {
    displayName: "Request Quota Organisation",
    region: "eu-north-1",
    retentionDays: 365,
    monthlyRequestLimit: 25000,
  });
  assert.equal(tenant.monthlyRequestLimit, 25000);
  await assert.rejects(service.provision(admin, {
    displayName: "Invalid Request Quota",
    region: "eu-north-1",
    retentionDays: 365,
    monthlyRequestLimit: 0,
  }));
});
