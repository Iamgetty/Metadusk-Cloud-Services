import test from "node:test";
import assert from "node:assert/strict";
import {
  DuplicateUsageEventError,
  InvalidUsageEventError,
  UsageMeteringService,
  type UsageEvent,
  type UsageRepository,
} from "../src/usage-metering.js";

class MemoryUsageRepository implements UsageRepository {
  private readonly events = new Map<string, UsageEvent>();
  private readonly monthly = new Map<string, number>();
  private readonly storage = new Map<string, number>();

  async record(event: UsageEvent): Promise<void> {
    if (this.events.has(event.eventId)) throw new DuplicateUsageEventError();
    const month = new Date(event.occurredAt).toISOString().slice(0, 7);
    const currentStorage = this.storage.get(event.tenantId) ?? 0;
    if (currentStorage + event.storageDeltaBytes < 0) throw new Error("Storage usage cannot become negative.");
    this.events.set(event.eventId, event);
    this.monthly.set(`${event.tenantId}#${month}`, (this.monthly.get(`${event.tenantId}#${month}`) ?? 0) + 1);
    this.storage.set(event.tenantId, currentStorage + event.storageDeltaBytes);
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
  storageDeltaBytes: 512,
  ...overrides,
});

test("records successful operations and updates monthly and storage usage", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  await service.recordSuccessfulOperation(event());
  await service.recordSuccessfulOperation(event({ eventId: "event_000000002", operation: "record.read", storageDeltaBytes: 0 }));
  const snapshot = await service.getSnapshot(tenantId, { monthlyRequests: 1000, storageBytes: 1024 }, "2026-12");
  assert.equal(snapshot.successfulRequests, 2);
  assert.equal(snapshot.storageBytes, 512);
  assert.equal(snapshot.monthlyRequestsExceeded, false);
  assert.equal(snapshot.storageExceeded, false);
});

test("reports quota overages without changing usage data", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  await service.recordSuccessfulOperation(event());
  const snapshot = await service.getSnapshot(tenantId, { monthlyRequests: 1, storageBytes: 128 }, "2026-12");
  assert.equal(snapshot.monthlyRequestsExceeded, false);
  assert.equal(snapshot.storageExceeded, true);
});

test("rejects malformed idempotency keys and invalid usage values", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  await assert.rejects(service.recordSuccessfulOperation(event({ eventId: "bad" })), InvalidUsageEventError);
  await assert.rejects(service.recordSuccessfulOperation(event({ storageDeltaBytes: 1.5 })), InvalidUsageEventError);
});

test("rejects invalid quota configuration", async () => {
  const service = new UsageMeteringService(new MemoryUsageRepository());
  await assert.rejects(service.getSnapshot(tenantId, { monthlyRequests: 0, storageBytes: null }, "2026-12"), InvalidUsageEventError);
});
