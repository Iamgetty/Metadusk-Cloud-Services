import test from "node:test";
import assert from "node:assert/strict";
import { StorageRestoreExpiryWorker } from "../src/storage-restore-expiry-worker.js";

const tenantId = `tnt_${"a".repeat(32)}`;
const restoreIds = [
  "restore_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "restore_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "restore_cccccccccccccccccccccccccccccccc",
];

test("expires only restore operations in the verified bounded tenant inventory", async () => {
  const seen: Array<{ tenantId: string; restoreId: string }> = [];
  const worker = new StorageRestoreExpiryWorker({
    async expireAvailable(input) {
      seen.push(input);
      return input.restoreId !== restoreIds[1];
    },
  });
  const result = await worker.run({ tenantId, restoreIds });
  assert.deepEqual(result, { inspected: 3, expired: 2, unchanged: 1 });
  assert.deepEqual(seen, restoreIds.map((restoreId) => ({ tenantId, restoreId })));
});

test("rejects invalid, duplicate and unbounded expiry inventories", async () => {
  const worker = new StorageRestoreExpiryWorker({ async expireAvailable() { return false; } });
  await assert.rejects(worker.run({ tenantId: "tenant-from-request", restoreIds }), /verified tenant/);
  await assert.rejects(worker.run({ tenantId, restoreIds: [restoreIds[0]!, restoreIds[0]!] }), /unique/);
  await assert.rejects(worker.run({ tenantId, restoreIds: Array.from({ length: 101 }, (_, i) => `restore_${String(i).padStart(32, "a")}`) }), /1–100/);
});
