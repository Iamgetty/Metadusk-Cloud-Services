import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createMisInternalControlPlaneServer } from "../src/internal-control-plane-server.js";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbLifecyclePolicyControlPlane } from "../src/lifecycle-policy-control-plane.js";
import { UsageDeadLetterReplayService, UsageDeadLetterReviewService } from "../src/usage-outbox.js";
import type { UsageReconciliationService } from "../src/usage-reconciliation.js";
import type { UsageOutboxScheduler } from "../src/usage-outbox-scheduler.js";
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
      if (token !== "mcs-valid" && token !== "mcs-no-scope" && token !== "mcs-approver" && token !== "mcs-manage-only") throw new Error("invalid token");
      return {
        sub: token === "mcs-approver" ? "mcs_reviewer_02" : "mcs_operator_01",
        scope: token === "mcs-approver"
          ? "mcs.mis.tenants.manage mcs.mis.tenants.approve"
          : token === "mcs-valid" ? "mcs.mis.tenants.manage mcs.mis.tenants.provision.unreviewed" : "mcs.mis.tenants.read",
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

  const managedOnly = await fetch(`${base}/internal/v1/tenants`, {
    method: "POST",
    headers: { authorization: "Bearer mcs-manage-only", "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Bypass Org", region: "eu-north-1", retentionDays: 365 }),
  });
  assert.equal(managedOnly.status, 403);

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
    verifyMcsToken: async () => ({ sub: "mcs_operator_01", scope: "mcs.mis.tenants.manage mcs.mis.tenants.provision.unreviewed" }),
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


test("private MCS control plane exposes scoped usage reconciliation and audited dead-letter replay", async (t) => {
  const replayCalls: string[] = [];
  const usageDeadLetters = new UsageDeadLetterReplayService({
    async replayDeadLetter(tenant, eventId, actorId) {
      replayCalls.push(`${tenant}:${eventId}:${actorId}`);
      return true;
    },
  });
  const reconciliationCalls: unknown[] = [];
  const usageReconciliation = {
    async reconcileTenant(context: { actorId: string; scopes: readonly string[] }, tenant: string, month: string, apply = false) {
      if (!context.scopes.includes("mcs.mis.usage.reconcile")) throw new Error("MCS usage reconciliation scope is required.");
      reconciliationCalls.push({ actorId: context.actorId, tenant, month, apply });
      return { tenantId: tenant, month, eventCount: 3, recordedCount: 2, drift: 1, applied: apply };
    },
  } as unknown as UsageReconciliationService;
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async (token) => ({
      sub: token === "mcs-usage-unauthorized" ? "mcs_viewer" : "mcs_usage_operator",
      scope: token === "mcs-usage-unauthorized"
        ? "mcs.mis.tenants.read"
        : "mcs.mis.usage.reconcile mcs.mis.usage.deadletter.replay",
    }),
    usageDeadLetters,
    usageReconciliation,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}/internal/v1/tenants/${tenantId}`;

  const replay = await fetch(`${base}/usage-events/event_usage_0001/replay`, {
    method: "POST", headers: { authorization: "Bearer mcs-usage-operator" },
  });
  assert.equal(replay.status, 202);
  assert.deepEqual(await replay.json(), { replayed: true });
  assert.deepEqual(replayCalls, [`${tenantId}:event_usage_0001:mcs_usage_operator`]);

  const preview = await fetch(`${base}/usage/reconcile`, {
    method: "POST",
    headers: { authorization: "Bearer mcs-usage-operator", "content-type": "application/json" },
    body: JSON.stringify({ month: "2026-12" }),
  });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json() as { applied: boolean }).applied, false);

  const apply = await fetch(`${base}/usage/reconcile`, {
    method: "POST",
    headers: { authorization: "Bearer mcs-usage-operator", "content-type": "application/json" },
    body: JSON.stringify({ month: "2026-12", apply: true }),
  });
  assert.equal(apply.status, 200);
  assert.equal((await apply.json() as { applied: boolean }).applied, true);
  assert.deepEqual(reconciliationCalls, [
    { actorId: "mcs_usage_operator", tenant: tenantId, month: "2026-12", apply: false },
    { actorId: "mcs_usage_operator", tenant: tenantId, month: "2026-12", apply: true },
  ]);

  const forbidden = await fetch(`${base}/usage/reconcile`, {
    method: "POST",
    headers: { authorization: "Bearer mcs-usage-unauthorized", "content-type": "application/json" },
    body: JSON.stringify({ month: "2026-12", apply: true }),
  });
  assert.equal(forbidden.status, 403);
});


test("private MCS dead-letter review route requires its read scope and returns only safe event metadata", async (t) => {
  const calls: unknown[] = [];
  const usageDeadLetterReview = new UsageDeadLetterReviewService({
    async listDeadLetters(tenant, limit, cursor) {
      calls.push({ tenant, limit, cursor });
      return {
        events: [{
          tenantId: tenant, eventId: "event_usage_0001", operation: "record.create",
          month: "2026-12", admittedAt: "2026-12-13T00:00:00.000Z",
          attempts: 12, deliveryStatus: "DEAD_LETTER",
        }],
        nextCursor: { PK: `TENANT#${tenant}`, SK: "USAGE_EVENT#event_usage_0001" },
        evaluatedCount: 25,
      };
    },
  });
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async (token) => ({
      sub: "mcs_usage_reviewer",
      scope: token === "reviewer" ? "mcs.mis.usage.deadletter.read" : "mcs.mis.tenants.read",
    }),
    usageDeadLetterReview,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/internal/v1/tenants/${tenantId}/usage-events/dead-letters?limit=25`;
  const forbidden = await fetch(url, { headers: { authorization: "Bearer viewer" } });
  assert.equal(forbidden.status, 403);
  const response = await fetch(url, { headers: { authorization: "Bearer reviewer" } });
  assert.equal(response.status, 200);
  const body = await response.json() as { events: Array<Record<string, unknown>>; nextCursor: string; evaluatedCount: number };
  assert.equal(body.events[0]?.deliveryStatus, "DEAD_LETTER");
  assert.equal("requestFingerprint" in (body.events[0] ?? {}), false);
  assert.equal("lastError" in (body.events[0] ?? {}), false);
  assert.equal(typeof body.nextCursor, "string");
  assert.deepEqual(calls, [{ tenant: tenantId, limit: 25, cursor: undefined }]);
});


test("MCS usage scheduler route requires its scope and enabled runtime configuration", async (t) => {
  const invocations: unknown[] = [];
  const scheduler = {
    matchesRuntimeBounds(maxTenantsPerRun: number, leaseMilliseconds: number) {
      return maxTenantsPerRun === 10 && leaseMilliseconds === 90_000;
    },
    async runOnceForMcs(context: unknown, provider: unknown) {
      const tenantIds = await (provider as { listEligibleTenantIds(context: unknown): Promise<readonly string[]> }).listEligibleTenantIds(context);
      invocations.push({ context, provider, tenantIds });
      return [
        { tenantId, status: "PROCESSED", result: { processed: 4, delivered: 4, failed: 0 } },
        { tenantId: "tnt_" + "b".repeat(32), status: "LEASE_BUSY" },
      ];
    },
  } as unknown as UsageOutboxScheduler;
  const inventoryProvider = {
    async listEligibleTenantIds(context: unknown) {
      invocations.push({ inventoryContext: context });
      return [tenantId];
    },
  };
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async (token) => ({
      sub: token === "scheduler" ? "mcs_usage_scheduler" : "mcs_read_only",
      scope: token === "scheduler"
        ? "mcs.mis.usage.scheduler.invoke"
        : "mcs.mis.tenants.read",
    }),
    usageOutboxScheduler: {
      scheduler,
      inventoryProvider,
      config: { enabled: true, maxTenantsPerRun: 10, leaseMilliseconds: 90_000 },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/internal/v1/usage-outbox/scheduler/run`;

  const forbidden = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer read-only", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(invocations, []);

  const invalidBody = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer scheduler", "content-type": "application/json" },
    body: JSON.stringify({ tenantIds: [tenantId] }),
  });
  assert.equal(invalidBody.status, 400);
  assert.deepEqual(invocations, []);

  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer scheduler", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    invocation: { actorId: string };
    summary: { attempted: number; processed: number; leaseBusy: number; failed: number };
    results: Array<{ tenantId: string; status: string }>;
  };
  assert.equal(body.invocation.actorId, "mcs_usage_scheduler");
  assert.deepEqual(body.summary, { attempted: 2, processed: 1, leaseBusy: 1, failed: 0 });
  assert.deepEqual(body.results.map((item) => item.status), ["PROCESSED", "LEASE_BUSY"]);
  assert.equal(invocations.length, 2);
  assert.equal((invocations[0] as unknown as { inventoryContext: { actorId: string } }).inventoryContext.actorId, "mcs_usage_scheduler");
  assert.equal((invocations[1] as unknown as { context: { actorId: string } }).context.actorId, "mcs_usage_scheduler");
});

test("MCS usage scheduler route sanitizes provider and worker failures", async (t) => {
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async () => ({
      sub: "mcs_usage_scheduler",
      scope: "mcs.mis.usage.scheduler.invoke",
    }),
    usageOutboxScheduler: {
      scheduler: {
        matchesRuntimeBounds: () => true,
        async runOnceForMcs() {
          throw new Error("credential=do-not-leak");
        },
      } as unknown as UsageOutboxScheduler,
      inventoryProvider: { async listEligibleTenantIds() { return [tenantId]; } },
      config: { enabled: true, maxTenantsPerRun: 10, leaseMilliseconds: 90_000 },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/internal/v1/usage-outbox/scheduler/run`, {
    method: "POST",
    headers: { authorization: "Bearer scheduler", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 500);
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: "internal_error" }));
  assert.equal(body.includes("do-not-leak"), false);
});

test("MCS usage scheduler route fails closed on incomplete enabled bounds", async (t) => {
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async () => ({ sub: "mcs_usage_scheduler", scope: "mcs.mis.usage.scheduler.invoke" }),
    usageOutboxScheduler: {
      scheduler: {} as UsageOutboxScheduler,
      inventoryProvider: { async listEligibleTenantIds() { throw new Error("must not be called"); } },
      config: { enabled: true, maxTenantsPerRun: 0, leaseMilliseconds: 90_000 },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/internal/v1/usage-outbox/scheduler/run`, {
    method: "POST",
    headers: { authorization: "Bearer scheduler", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "usage_scheduler_unavailable" });
});

test("MCS usage scheduler route remains unavailable when runtime configuration is disabled", async (t) => {
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async () => ({
      sub: "mcs_usage_scheduler",
      scope: "mcs.mis.usage.scheduler.invoke",
    }),
    usageOutboxScheduler: {
      scheduler: {} as UsageOutboxScheduler,
      inventoryProvider: { async listEligibleTenantIds() { return []; } },
      config: { enabled: false },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/internal/v1/usage-outbox/scheduler/run`, {
    method: "POST",
    headers: { authorization: "Bearer scheduler", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "usage_scheduler_unavailable" });
});

test("MCS usage scheduler route sanitizes tenant-inventory provider failures", async (t) => {
  const server = createMisInternalControlPlaneServer({
    tenants: new TenantControlPlaneService(new MemoryTenantRepository()),
    verifyMcsToken: async () => ({
      sub: "mcs_usage_scheduler",
      scope: "mcs.mis.usage.scheduler.invoke",
    }),
    usageOutboxScheduler: {
      scheduler: {
        matchesRuntimeBounds: () => true,
        async runOnceForMcs() {
          throw new Error("scheduler should not be called when inventory retrieval fails");
        },
      } as unknown as UsageOutboxScheduler,
      inventoryProvider: {
        async listEligibleTenantIds() {
          throw new Error("inventory-token=must-not-leak");
        },
      },
      config: { enabled: true, maxTenantsPerRun: 10, leaseMilliseconds: 90_000 },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/internal/v1/usage-outbox/scheduler/run`, {
    method: "POST",
    headers: { authorization: "Bearer scheduler", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 500);
  const body = await response.text();
  assert.equal(body, JSON.stringify({ error: "internal_error" }));
  assert.equal(body.includes("inventory-token"), false);
});
