import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  DuplicateUsageEventError,
  IdempotencyConflictError,
  InvalidUsageEventError,
  MonthlyRequestQuotaExceededError,
  UsageMeteringService,
  DynamoDbUsageRepository,
  type UsageEvent,
  type UsageRepository,
} from "../src/usage-metering.js";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

class MemoryUsageRepository implements UsageRepository {
  private readonly events = new Map<string, UsageEvent>();
  private readonly monthly = new Map<string, number>();
  private readonly storage = new Map<string, number>();
  constructor(private readonly monthlyLimit: number | null = null) {}

  async admit(event: UsageEvent): Promise<"admitted" | "duplicate"> {
    const existing = this.events.get(event.eventId);
    if (existing) {
      if (existing.operation !== event.operation || existing.requestFingerprint !== event.requestFingerprint) throw new IdempotencyConflictError();
      return "duplicate";
    }
    const month = new Date(event.occurredAt).toISOString().slice(0, 7);
    const key = `${event.tenantId}#${month}`;
    const count = this.monthly.get(key) ?? 0;
    if (this.monthlyLimit !== null && count >= this.monthlyLimit) throw new MonthlyRequestQuotaExceededError();
    this.events.set(event.eventId, event);
    this.monthly.set(key, count + 1);
    return "admitted";
  }

  async get(tenantId: string, month: string) {
    return {
      successfulRequests: this.monthly.get(`${tenantId}#${month}`) ?? 0,
      storageBytes: this.storage.get(tenantId) ?? 0,
    };
  }
}

const tenantId = `tnt_${"a".repeat(32)}`;
const event = (overrides: Partial<UsageEvent> = {}): UsageEvent => ({
  eventId: "event_000000001",
  tenantId,
  operation: "record.create",
  occurredAt: "2026-12-13T00:00:00.000Z",
  storageDeltaBytes: 0,
  requestFingerprint: "a".repeat(64),
  ...overrides,
});

test("atomically admits a request and increments the monthly counter", async () => {
  const sent: unknown[] = [];
  const client = {
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCommand) return { Item: { status: "ACTIVE", version: 7, monthlyRequestLimit: 50 } };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageRepository(client, "mis-identity-records");
  assert.equal(await repository.admit(event()), "admitted");
  const transaction = sent.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  const items = transaction.input.TransactItems ?? [];
  assert.equal(items.length, 3);
  const outbox = items.find((item) => "Put" in item && item.Put?.Item?.entityType === "MIS_USAGE_EVENT");
  assert.ok(outbox && "Put" in outbox);
  assert.equal(outbox.Put?.Item?.deliveryStatus, "PENDING");
  const counter = items.find((item) => "Update" in item && item.Update?.Key?.SK === "USAGE#2026-12");
  assert.ok(counter && "Update" in counter);
  assert.match(counter.Update?.ConditionExpression ?? "", /successfulRequests < :monthlyLimitAdmission/);
});

test("does not execute a second admission when the same request ID already exists", async () => {
  const client = {
    async send(command: unknown) {
      if (command instanceof GetCommand) {
        return { Item: command.input.Key?.SK === "METADATA"
          ? { status: "ACTIVE", version: 1, monthlyRequestLimit: null }
          : { operation: "record.create", month: "2026-12", requestFingerprint: event().requestFingerprint, deliveryStatus: "PENDING" } };
      }
      if (command instanceof TransactWriteCommand) {
        const error = new Error("transaction cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageRepository(client, "mis-identity-records");
  assert.equal(await repository.admit(event()), "duplicate");
  await assert.rejects(repository.admit(event({ operation: "record.delete" })), IdempotencyConflictError);
});

test("enforces the monthly request limit under transactional admission", async () => {
  const client = {
    async send(command: unknown) {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") return { Item: { status: "ACTIVE", version: 1, monthlyRequestLimit: 2 } };
        if (command.input.Key?.SK === "USAGE#2026-12") return { Item: { successfulRequests: 2 } };
        return {};
      }
      if (command instanceof TransactWriteCommand) {
        const error = new Error("transaction cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageRepository(client, "mis-identity-records");
  await assert.rejects(repository.admit(event()), MonthlyRequestQuotaExceededError);
});

test("memory usage repository applies UTC monthly quota and request idempotency", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository(1));
  assert.equal(await service.admitRequest(event()), "admitted");
  assert.equal(await service.admitRequest(event()), "duplicate");
  await assert.rejects(service.admitRequest(event({ eventId: "event_000000002" })), MonthlyRequestQuotaExceededError);
  const snapshot = await service.getSnapshot(tenantId, { monthlyRequests: 1, storageBytes: null }, "2026-12");
  assert.equal(snapshot.successfulRequests, 1);
});

test("rejects malformed idempotency keys and invalid usage values", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  await assert.rejects(service.admitRequest(event({ eventId: "bad" })), InvalidUsageEventError);
  await assert.rejects(service.admitRequest(event({ storageDeltaBytes: 1.5 })), InvalidUsageEventError);
});

test("rejects invalid quota configuration", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  await assert.rejects(service.getSnapshot(tenantId, { monthlyRequests: 0, storageBytes: null }, "2026-12"), InvalidUsageEventError);
});

test("DynamoDB usage snapshot accepts valid UTC months and rejects malformed months", async () => {
  const client = {
    async send(command: unknown) {
      if (!(command instanceof GetCommand)) throw new Error("Unexpected command");
      return { Item: command.input.Key?.SK === "USAGE#2026-12"
        ? { successfulRequests: 12 }
        : { storageBytes: 4096 } };
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageRepository(client, "mis-identity-records");
  assert.deepEqual(await repository.get(tenantId, "2026-12"), { successfulRequests: 12, storageBytes: 4096 });
  await assert.rejects(repository.get(tenantId, "2026-13"), InvalidUsageEventError);
  await assert.rejects(repository.get(tenantId, "2026-1"), InvalidUsageEventError);
});

test("same idempotency key with a different request fingerprint is rejected", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  assert.equal(await service.admitRequest(event()), "admitted");
  assert.equal(await service.admitRequest(event()), "duplicate");
  await assert.rejects(
    service.admitRequest(event({ requestFingerprint: "b".repeat(64) })),
    IdempotencyConflictError,
  );
  await assert.rejects(
    service.admitRequest(event({ requestFingerprint: "not-a-digest" })),
    InvalidUsageEventError,
  );
});
