import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createMisInternalControlPlaneServer } from "../src/internal-control-plane-server.js";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbLifecyclePolicyControlPlane } from "../src/lifecycle-policy-control-plane.js";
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

test("private MCS API submits lifecycle policy and enforces independent approval", async (t) => {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) {
        return { Item: {
          entityType: "MIS_LIFECYCLE_POLICY", tenantId,
          identityId: "identity_0001", recordId: "record_0001",
          legalHold: false, archivalApproved: true, containsRawIdentityDocument: false,
          retentionExpiresAt: "2030-12-31T00:00:00.000Z",
          approvalStatus: "PENDING", version: 1,
          createdBy: "mcs_policy_manager", createdAt: "2026-12-13T00:00:00.000Z",
        } };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const lifecyclePolicies = new DynamoDbLifecyclePolicyControlPlane(client, "mis-table");
  const tenantService = new TenantControlPlaneService(
    new MemoryTenantRepository(),
    () => new Date("2026-12-13T00:00:00.000Z"),
    () => "a".repeat(32),
  );
  await tenantService.provision(
    { actorId: "mcs_tenant_creator", scopes: ["mcs.mis.tenants.manage"] },
    { displayName: "Lifecycle Policy Tenant", region: "eu-north-1", retentionDays: 365 },
  );
  await tenantService.transition(
    { actorId: "mcs_tenant_approver", scopes: ["mcs.mis.tenants.manage", "mcs.mis.tenants.approve"] },
    tenantId, "ACTIVE", 1,
  );
  const server = createMisInternalControlPlaneServer({
    tenants: tenantService,
    lifecyclePolicies,
    verifyMcsToken: async (token) => {
      if (token === "policy-manager") return {
        sub: "mcs_policy_manager",
        scope: "mcs.mis.tenants.manage mcs.mis.lifecycle.policies.manage mcs.mis.lifecycle.policies.approve",
      };
      if (token === "policy-approver") return {
        sub: "mcs_policy_approver",
        scope: "mcs.mis.tenants.manage mcs.mis.lifecycle.policies.approve",
      };
      throw new Error("invalid token");
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}/internal/v1/tenants/${tenantId}/identities/identity_0001/records/record_0001/lifecycle-policy`;

  const submitted = await fetch(base, {
    method: "POST",
    headers: { authorization: "Bearer policy-manager", "content-type": "application/json" },
    body: JSON.stringify({
      legalHold: false, archivalApproved: true, containsRawIdentityDocument: false,
      retentionExpiresAt: "2030-12-31T00:00:00.000Z",
    }),
  });
  assert.equal(submitted.status, 201);
  assert.equal((await submitted.json() as { policy: { approvalStatus: string } }).policy.approvalStatus, "PENDING");

  const selfApproval = await fetch(base + "/approve", {
    method: "POST",
    headers: { authorization: "Bearer policy-manager", "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: 1 }),
  });
  assert.equal(selfApproval.status, 403);

  const approved = await fetch(base + "/approve", {
    method: "POST",
    headers: { authorization: "Bearer policy-approver", "content-type": "application/json" },
    body: JSON.stringify({ expectedVersion: 1 }),
  });
  assert.equal(approved.status, 200);
  const policy = (await approved.json() as { policy: { approvalStatus: string; approvedBy: string } }).policy;
  assert.equal(policy.approvalStatus, "APPROVED");
  assert.equal(policy.approvedBy, "mcs_policy_approver");
  assert.equal(commands.filter((command) => command instanceof TransactWriteCommand).length, 2);
});
