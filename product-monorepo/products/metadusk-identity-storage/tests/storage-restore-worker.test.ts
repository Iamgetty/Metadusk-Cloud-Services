import test from "node:test";
import assert from "node:assert/strict";
import { StorageRestoreWorker } from "../src/storage-restore-worker.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "../src/storage-transition.js";
import type { RestoreOperation } from "../src/storage-restore-ledger.js";

const record: LifecycleRecord = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
  version: 4,
  schemaVersion: 1,
  data: { displayName: "Restored identity" },
};
const operation: RestoreOperation = {
  tenantId: record.tenantId,
  restoreId: "restore_00000001",
  identityId: record.identityId,
  recordId: record.recordId,
  recordVersion: record.version,
  archiveRef: "mis/v1/a/b/c/d.json",
  transitionId: "transition_00000001",
  digest: lifecycleRecordDigest(record),
  storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  requestedBy: "client_app_01",
  requestId: "request_00000001",
  restoreDays: 3,
  status: "RESTORING",
  attempts: 1,
  requestedAt: "2026-12-13T00:00:00.000Z",
  updatedAt: "2026-12-13T00:00:00.000Z",
  leaseId: "lease_00000001",
  leaseUntil: 1_797_206_500,
};

function harness(status: "RESTORING" | "AVAILABLE" = "AVAILABLE", restored = record) {
  const calls: string[] = [];
  const ledger = {
    async claim() { return { operation, leaseId: "lease_00000001" }; },
    async releasePending(input: { retryAt: number }) { calls.push("pending:" + input.retryAt); },
    async releaseForRetry(input: { lastErrorCode: string }) { calls.push("failed:" + input.lastErrorCode); return "RETRY" as const; },
    async markAvailable() { calls.push("ledger:available"); return { ...operation, status: "AVAILABLE" as const, availableUntil: 1_797_465_600 }; },
  };
  const archive = {
    async requestRestore() { calls.push("request"); return status; },
    async getRestoreStatus() { return status; },
    async readArchiveRecord() { calls.push("read"); return restored; },
  };
  const manifests = {
    async markRestoreAvailable() { calls.push("manifest:available"); },
  };
  const worker = new StorageRestoreWorker(ledger as never, archive as never, manifests, {
    now: () => new Date("2026-12-13T00:00:00.000Z"),
    createLeaseId: () => "lease_00000001",
    pollSeconds: 60,
  });
  return { worker, calls };
}

test("worker requests Glacier retrieval once per scheduled pass and releases a polling lease without consuming failure attempts", async () => {
  const h = harness("RESTORING");
  const result = await h.worker.run({ tenantId: operation.tenantId, restoreId: operation.restoreId });
  assert.deepEqual(result, { status: "PENDING", retryAt: 1_797_206_460 });
  assert.deepEqual(h.calls, ["request", "pending:1797206460"]);
});

test("worker verifies restored tenant, identity, record, version and digest before availability", async () => {
  const h = harness();
  const result = await h.worker.run({ tenantId: operation.tenantId, restoreId: operation.restoreId });
  assert.equal(result.status, "AVAILABLE");
  assert.deepEqual(h.calls, ["request", "read", "manifest:available", "ledger:available"]);
});

test("worker refuses a restored object whose integrity digest differs", async () => {
  const h = harness("AVAILABLE", { ...record, data: { displayName: "tampered" } });
  const result = await h.worker.run({ tenantId: operation.tenantId, restoreId: operation.restoreId });
  assert.deepEqual(result, { status: "FAILED" });
  assert.ok(h.calls.some(call => call.startsWith("failed:RESTORE_INTEGRITY_MISMATCH")));
  assert.equal(h.calls.includes("manifest:available"), false);
});

test("worker does not proceed when another worker owns the lease", async () => {
  const h = harness();
  const worker = new StorageRestoreWorker({
    async claim() { return null; },
    async releasePending() {},
    async releaseForRetry() { return "RETRY" as const; },
    async markAvailable() { return operation; },
  } as never, {
    async requestRestore() { throw new Error("must not be called"); },
    async getRestoreStatus() { return "NOT_REQUESTED"; },
    async readArchiveRecord() { return record; },
  } as never, { async markRestoreAvailable() {} });
  assert.deepEqual(await worker.run({ tenantId: operation.tenantId, restoreId: operation.restoreId }), { status: "BUSY" });
});
