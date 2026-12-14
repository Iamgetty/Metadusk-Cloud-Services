import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbUsageOutboxCheckpointStore,
  UsageOutboxScheduler,
  type UsageOutboxCheckpoint,
  type UsageOutboxCheckpointStore,
  type UsageTenantInventoryProvider,
} from "../src/usage-outbox-scheduler.js";
import type { UsageOutboxRunner, UsageOutboxRunResult } from "../src/usage-outbox.js";

const tenantA = `tnt_${"a".repeat(32)}`;
const tenantB = `tnt_${"b".repeat(32)}`;
const cursor = { PK: `TENANT#${tenantA}`, SK: "USAGE_EVENT#page-1" };

class MemoryCheckpoints implements UsageOutboxCheckpointStore {
  readonly checkpoints = new Map<string, UsageOutboxCheckpoint>();
  readonly acquired: string[] = [];
  readonly leaseTokens: string[] = [];
  readonly savedOrder: string[] = [];
  readonly released: string[] = [];
  last?: string;
  async acquireTenantLease(tenantId: string, owner: string) { this.acquired.push(tenantId); this.leaseTokens.push(owner); return true; }
  async renewTenantLease() { return true; }
  async loadTenantCheckpoint(tenantId: string) { return this.checkpoints.get(tenantId) ?? { tenantId, revision: 0 }; }
  async saveTenantCheckpoint(checkpoint: UsageOutboxCheckpoint, _owner: string, _now: string, nextCursor?: typeof cursor) {
    const next = { tenantId: checkpoint.tenantId, revision: checkpoint.revision + 1, ...(nextCursor ? { cursor: nextCursor } : {}) };
    this.checkpoints.set(checkpoint.tenantId, next);
    return next;
  }
  async releaseTenantLease(tenantId: string, owner: string) { this.released.push(`${tenantId}:${owner}`); }
  async loadLastTenant() { return this.last; }
  async saveLastTenant(tenantId: string) { this.last = tenantId; this.savedOrder.push(tenantId); }
}

const emptyResult: UsageOutboxRunResult = {
  discovered: 0, claimed: 0, delivered: 0, failed: 0, leaseLost: 0, deadLettered: 0, evaluatedCount: 0,
};

test("scheduler persists each tenant cursor only after its bounded page completes", async () => {
  const checkpoints = new MemoryCheckpoints();
  const seen: Array<{ tenantId: string; cursor?: unknown }> = [];
  const runner = {
    async runTenant(tenantId: string, savedCursor?: unknown) {
      seen.push({ tenantId, cursor: savedCursor });
      return tenantId === tenantA ? { ...emptyResult, nextCursor: cursor } : emptyResult;
    },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_owner_0001",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  const results = await scheduler.runOnce({ verified: true, tenantIds: [tenantA, tenantB] });
  assert.deepEqual(seen.map(x => x.tenantId), [tenantA, tenantB]);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.cursor?.SK, "USAGE_EVENT#page-1");
  assert.equal(checkpoints.checkpoints.get(tenantB)?.cursor, undefined);
  assert.deepEqual(results.map(x => x.status), ["PROCESSED", "PROCESSED"]);
});

test("scheduler rotates tenant order between invocations for fair scheduling", async () => {
  const checkpoints = new MemoryCheckpoints();
  const seen: string[] = [];
  const runner = {
    async runTenant(tenantId: string) { seen.push(tenantId); return emptyResult; },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_owner_0002",
    maxTenantsPerRun: 1,
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  const inventory = { verified: true as const, tenantIds: [tenantA, tenantB] };
  await scheduler.runOnce(inventory);
  assert.deepEqual(seen, [tenantA]);
  seen.length = 0;
  await scheduler.runOnce(inventory);
  assert.deepEqual(seen, [tenantB]);
});

test("scheduler advances fairness when a tenant lease is busy", async () => {
  const checkpoints = new MemoryCheckpoints();
  const acquire = checkpoints.acquireTenantLease.bind(checkpoints);
  checkpoints.acquireTenantLease = async (tenantId, owner) =>
    tenantId === tenantA ? false : acquire(tenantId, owner);
  const seen: string[] = [];
  const runner = {
    async runTenant(tenantId: string) { seen.push(tenantId); return emptyResult; },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_worker_busy_01",
    maxTenantsPerRun: 1,
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  const inventory = { verified: true as const, tenantIds: [tenantA, tenantB] };
  const first = await scheduler.runOnce(inventory);
  assert.equal(first[0]?.status, "LEASE_BUSY");
  assert.equal(checkpoints.last, tenantA);
  const second = await scheduler.runOnce(inventory);
  assert.equal(second[0]?.tenantId, tenantB);
  assert.equal(second[0]?.status, "PROCESSED");
  assert.deepEqual(seen, [tenantB]);
});

test("one tenant failure does not prevent other tenants from running and cursor stays unchanged", async () => {
  const checkpoints = new MemoryCheckpoints();
  checkpoints.checkpoints.set(tenantA, { tenantId: tenantA, revision: 4, cursor });
  const seen: string[] = [];
  const runner = {
    async runTenant(tenantId: string) {
      seen.push(tenantId);
      if (tenantA === tenantId) throw new Error("simulated interrupted run");
      return emptyResult;
    },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_owner_0003",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  const results = await scheduler.runOnce({ verified: true, tenantIds: [tenantA, tenantB] });
  assert.deepEqual(seen, [tenantA, tenantB]);
  assert.equal(results[0]?.status, "FAILED");
  assert.equal(results[1]?.status, "PROCESSED");
  assert.equal(checkpoints.checkpoints.get(tenantA)?.cursor?.SK, "USAGE_EVENT#page-1");
  assert.deepEqual(checkpoints.released.map(value => value.split(":")[0]), [tenantA, tenantB]);
});


test("checkpoint persistence failure after successful delivery preserves the old cursor for at-least-once recovery", async () => {
  const checkpoints = new MemoryCheckpoints();
  const previousCursor = { PK: `TENANT#${tenantA}`, SK: "USAGE_EVENT#previous-page" };
  checkpoints.checkpoints.set(tenantA, { tenantId: tenantA, revision: 12, cursor: previousCursor });
  const save = checkpoints.saveTenantCheckpoint.bind(checkpoints);
  let checkpointWrites = 0;
  checkpoints.saveTenantCheckpoint = async (...args) => {
    checkpointWrites += 1;
    if (checkpointWrites === 1) throw new Error("simulated checkpoint write interruption");
    return save(...args);
  };
  const seenCursors: Array<string | undefined> = [];
  let delivered = 0;
  const runner = {
    async runTenant(_tenantId: string, savedCursor?: { SK: string }) {
      seenCursors.push(savedCursor?.SK);
      delivered += 1;
      return { ...emptyResult, claimed: 1, delivered: 1, nextCursor: cursor };
    },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_worker_recovery_01",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });

  const interrupted = await scheduler.runOnce({ verified: true, tenantIds: [tenantA] });
  assert.equal(interrupted[0]?.status, "FAILED");
  assert.match(interrupted[0]?.error ?? "", /simulated checkpoint write interruption/);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.revision, 12);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.cursor?.SK, "USAGE_EVENT#previous-page");

  const recovered = await scheduler.runOnce({ verified: true, tenantIds: [tenantA] });
  assert.equal(recovered[0]?.status, "PROCESSED");
  assert.deepEqual(seenCursors, ["USAGE_EVENT#previous-page", "USAGE_EVENT#previous-page"]);
  assert.equal(delivered, 2);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.revision, 13);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.cursor?.SK, "USAGE_EVENT#page-1");
});

test("DynamoDB checkpoint store uses conditional tenant leases and revision-checked cursor writes", async () => {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) return {
        Item: {
          revision: 3,
          cursorPK: `TENANT#${tenantA}`,
          cursorSK: "USAGE_EVENT#page-3",
        },
      };
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoDbUsageOutboxCheckpointStore(client, "mis-identity-records");
  assert.equal(await store.acquireTenantLease(
    tenantA, "scheduler_owner_0004_1234567890", "2026-12-14T10:00:00.000Z", "2026-12-14T10:01:00.000Z",
  ), true);
  const checkpoint = await store.loadTenantCheckpoint(tenantA);
  assert.equal(checkpoint.revision, 3);
  assert.equal(checkpoint.cursor?.SK, "USAGE_EVENT#page-3");
  const saved = await store.saveTenantCheckpoint(
    checkpoint, "scheduler_owner_0004_1234567890", "2026-12-14T10:00:30.000Z", cursor,
  );
  assert.equal(saved.revision, 4);
  const acquire = commands[0] as UpdateCommand;
  assert.match(acquire.input.ConditionExpression ?? "", /leaseUntil <= :now/);
  const save = commands[2] as UpdateCommand;
  assert.match(save.input.ConditionExpression ?? "", /leaseOwner = :owner/);
  assert.match(save.input.ConditionExpression ?? "", /revision = :revision/);
  assert.equal(save.input.ExpressionAttributeValues?.[":nextRevision"], 4);
  await assert.rejects(store.saveTenantCheckpoint(
    checkpoint, "scheduler_owner_0004_1234567890", "2026-12-14T10:00:30.000Z",
    { PK: `TENANT#${tenantB}`, SK: "USAGE_EVENT#foreign" },
  ), /does not belong to the tenant/);
});

test("DynamoDB checkpoint store treats an active foreign lease as busy and permits reacquisition after expiry", async () => {
  let attempt = 0;
  const commands: UpdateCommand[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command as UpdateCommand);
      attempt += 1;
      if (attempt === 1) {
        const error = new Error("lease is still active");
        error.name = "ConditionalCheckFailedException";
        throw error;
      }
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoDbUsageOutboxCheckpointStore(client, "mis-identity-records");

  const busy = await store.acquireTenantLease(
    tenantA,
    "scheduler_worker_lease_new_0001",
    "2026-12-14T10:00:00.000Z",
    "2026-12-14T10:01:30.000Z",
  );
  const recovered = await store.acquireTenantLease(
    tenantA,
    "scheduler_worker_lease_new_0002",
    "2026-12-14T10:02:00.000Z",
    "2026-12-14T10:03:30.000Z",
  );

  assert.equal(busy, false);
  assert.equal(recovered, true);
  assert.equal(commands.length, 2);
  assert.match(commands[0]?.input.ConditionExpression ?? "", /leaseUntil <= :now/);
  assert.equal(commands[0]?.input.ExpressionAttributeValues?.[":now"], "2026-12-14T10:00:00.000Z");
  assert.equal(commands[1]?.input.ExpressionAttributeValues?.[":owner"], "scheduler_worker_lease_new_0002");
  assert.equal(commands[1]?.input.ExpressionAttributeValues?.[":now"], "2026-12-14T10:02:00.000Z");
});

test("DynamoDB checkpoint store rejects corrupt persisted cursor ownership", async () => {
  const client = {
    async send(command: unknown) {
      if (command instanceof GetCommand) return {
        Item: { revision: 1, cursorPK: `TENANT#${tenantB}`, cursorSK: "USAGE_EVENT#foreign" },
      };
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoDbUsageOutboxCheckpointStore(client, "mis-identity-records");
  await assert.rejects(store.loadTenantCheckpoint(tenantA), /not tenant-bound/);
});


test("concurrent invocations from one scheduler identity use distinct lease tokens", async () => {
  const checkpoints = new MemoryCheckpoints();
  const issued: string[] = [];
  let counter = 0;
  const runner = {
    async runTenant() { return emptyResult; },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_worker_0005",
    createLeaseToken: () => {
      counter += 1;
      const token = `scheduler_worker_0005_${String(counter).padStart(24, "0")}`;
      issued.push(token);
      return token;
    },
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  const inventory = { verified: true as const, tenantIds: [tenantA] };
  await Promise.all([scheduler.runOnce(inventory), scheduler.runOnce(inventory)]);
  assert.equal(new Set(issued).size, 2);
  assert.deepEqual(checkpoints.leaseTokens, issued);
  assert.equal(checkpoints.released.length, 2);
});

test("scheduler surfaces failure to persist fairness state", async () => {
  const checkpoints = new MemoryCheckpoints();
  checkpoints.saveLastTenant = async () => { throw new Error("fairness checkpoint unavailable"); };
  const runner = {
    async runTenant() { return emptyResult; },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_worker_0006",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  await assert.rejects(
    scheduler.runOnce({ verified: true, tenantIds: [tenantA] }),
    /fairness checkpoint unavailable/,
  );
});


test("scheduler renews tenant lease while the runner processes a page", async () => {
  const checkpoints = new MemoryCheckpoints();
  let renewals = 0;
  const runner = {
    async runTenant(_tenantId: string, _cursor?: unknown, renew?: () => Promise<void>) {
      await renew?.();
      await renew?.();
      return emptyResult;
    },
  } as unknown as UsageOutboxRunner;
  const original = checkpoints.renewTenantLease.bind(checkpoints);
  checkpoints.renewTenantLease = async (...args) => {
    renewals += 1;
    return original(...args);
  };
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_worker_0007",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  await scheduler.runOnce({ verified: true, tenantIds: [tenantA] });
  assert.equal(renewals, 2);
});

test("DynamoDB checkpoint store renews only an active lease owned by the invocation token", async () => {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoDbUsageOutboxCheckpointStore(client, "mis-identity-records");
  assert.equal(await store.renewTenantLease(
    tenantA, "scheduler_worker_0008_12345678901234567890",
    "2026-12-14T10:00:30.000Z", "2026-12-14T10:02:00.000Z",
  ), true);
  const renew = commands[0] as UpdateCommand;
  assert.match(renew.input.ConditionExpression ?? "", /leaseOwner = :owner/);
  assert.match(renew.input.ConditionExpression ?? "", /leaseUntil > :now/);
});


test("scheduler stops processing and preserves cursor when tenant lease renewal is lost", async () => {
  const checkpoints = new MemoryCheckpoints();
  checkpoints.checkpoints.set(tenantA, { tenantId: tenantA, revision: 8, cursor });
  checkpoints.renewTenantLease = async () => false;
  let runnerStarted = false;
  const runner = {
    async runTenant(_tenantId: string, _cursor?: unknown, renew?: () => Promise<void>) {
      runnerStarted = true;
      await renew?.();
      return emptyResult;
    },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_worker_0009",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  const result = await scheduler.runOnce({ verified: true, tenantIds: [tenantA] });
  assert.equal(runnerStarted, true);
  assert.equal(result[0]?.status, "FAILED");
  assert.match(result[0]?.error ?? "", /lease was lost/);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.revision, 8);
  assert.equal(checkpoints.checkpoints.get(tenantA)?.cursor?.SK, "USAGE_EVENT#page-1");
});


test("checkpoint store accepts lease tokens derived from maximum-length worker identities", async () => {
  const client = {
    async send() { return {}; },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoDbUsageOutboxCheckpointStore(client, "mis-identity-records");
  const token = `${"w".repeat(80)}_${"a".repeat(32)}`;
  assert.equal(await store.acquireTenantLease(
    tenantA, token, "2026-12-14T10:00:00.000Z", "2026-12-14T10:02:00.000Z",
  ), true);
  await store.releaseTenantLease(tenantA, token);
});


test("MCS scheduler entry point requires the dedicated authenticated invocation scope", async () => {
  const checkpoints = new MemoryCheckpoints();
  const runner = { async runTenant() { return emptyResult; } } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_owner_0005",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  let providerCalls = 0;
  const provider: UsageTenantInventoryProvider = {
    async listEligibleTenantIds() { providerCalls += 1; return [tenantA]; },
  };
  await assert.rejects(
    scheduler.runOnceForMcs({ actorId: "mcs-workload-01", scopes: ["mcs.mis.usage.read"] }, provider),
    /scheduler invocation scope is required/,
  );
  assert.equal(providerCalls, 0);
});

test("MCS scheduler entry point obtains tenant inventory only after scope validation", async () => {
  const checkpoints = new MemoryCheckpoints();
  const seen: string[] = [];
  const runner = {
    async runTenant(tenantId: string) { seen.push(tenantId); return emptyResult; },
  } as unknown as UsageOutboxRunner;
  const scheduler = new UsageOutboxScheduler(runner, checkpoints, {
    owner: "scheduler_owner_0006",
    now: () => new Date("2026-12-14T10:00:00.000Z"),
  });
  let receivedActor = "";
  const provider: UsageTenantInventoryProvider = {
    async listEligibleTenantIds(context) {
      receivedActor = context.actorId;
      return [tenantA, tenantB];
    },
  };
  const results = await scheduler.runOnceForMcs(
    { actorId: "mcs-workload-02", scopes: ["mcs.mis.usage.scheduler.invoke"] },
    provider,
  );
  assert.equal(receivedActor, "mcs-workload-02");
  assert.deepEqual(seen, [tenantA, tenantB]);
  assert.deepEqual(results.map(result => result.status), ["PROCESSED", "PROCESSED"]);
});
