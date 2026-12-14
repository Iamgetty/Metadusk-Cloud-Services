import test from "node:test";
import assert from "node:assert/strict";
import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbUsageOutboxRepository,
  UsageOutboxRunner,
  type PendingUsageEvent,
  type UsageOutboxRepository,
} from "../src/usage-outbox.js";

const tenantId = `tnt_${"b".repeat(32)}`;
const event = (eventId = "event_000000001"): PendingUsageEvent => ({
  eventId, tenantId, operation: "record.create", occurredAt: "2026-12-13T00:00:00.000Z",
  storageDeltaBytes: 0, requestFingerprint: "a".repeat(64), month: "2026-12", deliveryStatus: "PENDING", admittedAt: "2026-12-13T00:00:00.000Z",
});

test("queries only the tenant usage-event partition and paginates until it finds pending events", async () => {
  const commands: unknown[] = [];
  let page = 0;
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (!(command instanceof QueryCommand)) throw new Error("Unexpected command");
      page += 1;
      if (page === 1) return { Items: [], ScannedCount: 1, LastEvaluatedKey: { PK: `TENANT#${tenantId}`, SK: "USAGE_EVENT#old" } };
      return { Items: [event()] };
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageOutboxRepository(client, "mis-identity-records");
  const pending = await repository.listPending(tenantId, 10);
  assert.equal(pending.events.length, 0);
  assert.equal(pending.evaluatedCount, 1);
  assert.deepEqual(pending.nextCursor, { PK: `TENANT#${tenantId}`, SK: "USAGE_EVENT#old" });
  assert.equal(commands.length, 1);
  const first = commands[0] as QueryCommand;
  assert.match(first.input.KeyConditionExpression ?? "", /begins_with\(SK/);
  assert.equal(first.input.ExpressionAttributeValues?.[":pk"], `TENANT#${tenantId}`);
  assert.equal(first.input.FilterExpression?.includes(":pending"), true);
  assert.equal(first.input.ExclusiveStartKey, undefined);
  assert.equal(first.input.Limit, 10);
});

test("claims pending event with a conditional lease and increments attempts", async () => {
  let sent: UpdateCommand | undefined;
  const client = {
    async send(command: unknown) {
      if (!(command instanceof UpdateCommand)) throw new Error("Unexpected command");
      sent = command;
      return { Attributes: { ...event(), deliveryStatus: "PROCESSING", leaseId: "lease_000000001", attempts: 1 } };
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageOutboxRepository(client, "mis-identity-records");
  const claimed = await repository.claim(tenantId, event().eventId, "lease_000000001", "2026-12-13T00:00:00.000Z", "2026-12-13T00:01:00.000Z");
  assert.equal(claimed?.deliveryStatus, "PROCESSING");
  assert.match(sent?.input.ConditionExpression ?? "", /deliveryStatus = :pending/);
  assert.match(sent?.input.ConditionExpression ?? "", /leaseUntil <= :now/);
  assert.match(sent?.input.ConditionExpression ?? "", /nextAttemptAt <= :now/);
  assert.match(sent?.input.UpdateExpression ?? "", /ADD attempts/);
});

test("claim returns null when another worker owns the lease", async () => {
  const client = {
    async send() {
      const error = new Error("conditional check failed");
      error.name = "ConditionalCheckFailedException";
      throw error;
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageOutboxRepository(client, "mis-identity-records");
  assert.equal(await repository.claim(tenantId, event().eventId, "lease_000000001", "2026-12-13T00:00:00.000Z", "2026-12-13T00:01:00.000Z"), null);
});

class MemoryOutbox implements UsageOutboxRepository {
  readonly items = new Map<string, PendingUsageEvent>();
  async listPending(_tenantId: string, limit: number) {
    return { events: [...this.items.values()].filter(x => x.deliveryStatus === "PENDING").slice(0, limit), evaluatedCount: Math.min(this.items.size, limit) };
  }
  async claim(_tenantId: string, eventId: string, leaseId: string, _now: string, leaseUntil: string) {
    const current = this.items.get(eventId);
    if (!current || current.deliveryStatus !== "PENDING") return null;
    const claimed = { ...current, deliveryStatus: "PROCESSING" as const, leaseId, leaseUntil, attempts: (current.attempts ?? 0) + 1 };
    this.items.set(eventId, claimed);
    return claimed;
  }
  async markDelivered(_tenantId: string, eventId: string, leaseId: string, _at: string) {
    const current = this.items.get(eventId);
    if (!current || current.deliveryStatus !== "PROCESSING" || current.leaseId !== leaseId) return false;
    const { leaseId: _leaseId, leaseUntil: _leaseUntil, ...rest } = current;
    this.items.set(eventId, { ...rest, deliveryStatus: "DELIVERED" });
    return true;
  }
  async releaseForRetry(_tenantId: string, eventId: string, leaseId: string, _at: string, retryAt: string, deadLetter: boolean) {
    const current = this.items.get(eventId);
    if (!current || current.deliveryStatus !== "PROCESSING" || current.leaseId !== leaseId) return false;
    const { leaseId: _leaseId, leaseUntil: _leaseUntil, ...rest } = current;
    this.items.set(eventId, { ...rest, deliveryStatus: deadLetter ? "DEAD_LETTER" : "PENDING", ...(deadLetter ? {} : { nextAttemptAt: retryAt }) });
    return true;
  }
}

test("runner delivers and marks events delivered", async () => {
  const repository = new MemoryOutbox();
  repository.items.set(event().eventId, event());
  const delivered: string[] = [];
  const runner = new UsageOutboxRunner(repository, { async deliver(value) {
    delivered.push(value.eventId);
    assert.equal("requestFingerprint" in value, false);
    assert.equal("attempts" in value, false);
  } }, {
    now: () => new Date("2026-12-13T00:00:00.000Z"),
    createLeaseId: () => "lease_000000001",
  });
  const result = await runner.runTenant(tenantId);
  assert.deepEqual(result, { discovered: 1, claimed: 1, delivered: 1, failed: 0, leaseLost: 0, deadLettered: 0, evaluatedCount: 1 });
  assert.deepEqual(delivered, [event().eventId]);
  assert.equal(repository.items.get(event().eventId)?.deliveryStatus, "DELIVERED");
});

test("runner releases failed delivery for retry without marking delivered", async () => {
  const repository = new MemoryOutbox();
  repository.items.set(event().eventId, event());
  const runner = new UsageOutboxRunner(repository, { async deliver() { throw new Error("sink unavailable"); } }, {
    now: () => new Date("2026-12-13T00:00:00.000Z"),
    createLeaseId: () => "lease_000000002",
  });
  const result = await runner.runTenant(tenantId);
  assert.equal(result.failed, 1);
  assert.equal(repository.items.get(event().eventId)?.deliveryStatus, "PENDING");
  assert.equal(repository.items.get(event().eventId)?.nextAttemptAt, "2026-12-13T00:00:01.000Z");
});

test("runner validates tenant batch and lease configuration", async () => {
  const repository = new MemoryOutbox();
  assert.throws(() => new UsageOutboxRunner(repository, { async deliver() {} }, { batchSize: 101 }));
  const runner = new UsageOutboxRunner(repository, { async deliver() {} });
  await assert.rejects(runner.runTenant("not-a-tenant"), /tenantId is invalid/);
});


test("runner dead-letters events after the configured maximum attempts", async () => {
  const repository = new MemoryOutbox();
  repository.items.set(event().eventId, { ...event(), attempts: 2 });
  const runner = new UsageOutboxRunner(repository, { async deliver() { throw new Error("permanent sink failure"); } }, {
    maxAttempts: 2,
    now: () => new Date("2026-12-13T00:00:00.000Z"),
    createLeaseId: () => "lease_000000003",
  });
  const result = await runner.runTenant(tenantId);
  assert.equal(result.deadLettered, 1);
  assert.equal(repository.items.get(event().eventId)?.deliveryStatus, "DEAD_LETTER");
});

test("runner processes only a bounded, verified MCS tenant inventory", async () => {
  const tenantB = `tnt_${"c".repeat(32)}`;
  const seen: string[] = [];
  const repository: UsageOutboxRepository = {
    async listPending(tenantId) { seen.push(tenantId); return { events: [], evaluatedCount: 0 }; },
    async claim() { return null; },
    async markDelivered() { return false; },
    async releaseForRetry() { return false; },
  };
  const runner = new UsageOutboxRunner(repository, { async deliver() {} });
  const results = await runner.runVerifiedInventory({
    verified: true,
    tenantIds: [tenantId, tenantB],
  });
  assert.deepEqual(seen, [tenantId, tenantB]);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.result.discovered, 0);
  await assert.rejects(runner.runVerifiedInventory({
    verified: true,
    tenantIds: [tenantId, tenantId],
  }), /verified, unique tenant inventory/);
  await assert.rejects(runner.runVerifiedInventory({
    verified: false as true,
    tenantIds: [tenantId],
  }), /verified, unique tenant inventory/);
});
