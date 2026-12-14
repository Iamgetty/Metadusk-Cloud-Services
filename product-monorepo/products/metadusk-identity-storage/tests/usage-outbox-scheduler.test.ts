import test from "node:test";
import assert from "node:assert/strict";
import {
  UsageOutboxScheduler,
  type UsageOutboxCheckpoint,
  type UsageOutboxCheckpointStore,
} from "../src/usage-outbox-scheduler.js";
import type { UsageOutboxRunner, UsageOutboxRunResult } from "../src/usage-outbox.js";

const tenantA = `tnt_${"a".repeat(32)}`;
const tenantB = `tnt_${"b".repeat(32)}`;
const cursor = { PK: `TENANT#${tenantA}`, SK: "USAGE_EVENT#page-1" };

class MemoryCheckpoints implements UsageOutboxCheckpointStore {
  readonly checkpoints = new Map<string, UsageOutboxCheckpoint>();
  readonly acquired: string[] = [];
  readonly savedOrder: string[] = [];
  readonly released: string[] = [];
  last?: string;
  async acquireTenantLease(tenantId: string) { this.acquired.push(tenantId); return true; }
  async loadTenantCheckpoint(tenantId: string) { return this.checkpoints.get(tenantId) ?? { tenantId, revision: 0 }; }
  async saveTenantCheckpoint(checkpoint: UsageOutboxCheckpoint, _owner: string, _now: string, nextCursor?: typeof cursor) {
    const next = { tenantId: checkpoint.tenantId, revision: checkpoint.revision + 1, ...(nextCursor ? { cursor: nextCursor } : {}) };
    this.checkpoints.set(checkpoint.tenantId, next);
    return next;
  }
  async releaseTenantLease(tenantId: string) { this.released.push(tenantId); }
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
  assert.deepEqual(checkpoints.released, [tenantA, tenantB]);
});
