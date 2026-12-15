import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbStorageRestoreLedger,
  RestoreOperationConflictError,
  type RestoreOperationInput,
} from "../src/storage-restore-ledger.js";

const input: RestoreOperationInput = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  restoreId: "restore_00000001",
  identityId: "identity_0001",
  recordId: "record_0001",
  recordVersion: 4,
  archiveRef: "opaque-archive-ref",
  transitionId: "transition_00000001",
  digest: "a".repeat(64),
  storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  requestedBy: "client_app_01",
  requestId: "request_00000001",
  restoreDays: 3,
};

function fakeClient() {
  let item: Record<string, unknown> | null = null;
  let now = new Date("2026-12-13T00:00:00.000Z");
  let loseExpiryResponse = false;
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const conditionalError = () => {
    const error = new Error("conditional check failed");
    error.name = "ConditionalCheckFailedException";
    return error;
  };
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      const params = command.input;
      commands.push({ name, input: params });
      if (name === "PutCommand") {
        if (item) throw conditionalError();
        item = structuredClone(params.Item as Record<string, unknown>);
        return {};
      }
      if (name === "GetCommand") return { Item: item ? structuredClone(item) : undefined };
      if (name === "UpdateCommand") {
        if (!item) throw conditionalError();
        const values = (params.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
        const expression = String(params.UpdateExpression);
        const condition = String(params.ConditionExpression);
        const nowEpoch = Number(values[":now"]);
        if (condition.includes(":requested") && condition.includes(":restoring")) {
          const requested = item.status === "REQUESTED" &&
            (item.retryAt === undefined || Number(item.retryAt) <= nowEpoch);
          const recovering = item.status === "RESTORING" &&
            (item.leaseUntil === undefined || Number(item.leaseUntil) <= nowEpoch);
          if (!requested && !recovering) throw conditionalError();
          item.status = "RESTORING";
          item.leaseId = values[":leaseId"];
          item.leaseUntil = values[":leaseUntil"];
          item.updatedAt = values[":updatedAt"];
          item.attempts = Number(item.attempts) + 1;
        } else if (condition.includes("#status = :restoring")) {
          if (item.status !== "RESTORING" || item.leaseId !== values[":leaseId"] ||
              Number(item.leaseUntil) <= nowEpoch) throw conditionalError();
          if (expression.includes(":available")) {
            item.status = "AVAILABLE";
            item.availableUntil = values[":availableUntil"];
            delete item.leaseId;
            delete item.leaseUntil;
            delete item.retryAt;
            delete item.lastErrorCode;
          } else if (values[":attempts"] === undefined) {
            item.status = "REQUESTED";
            item.retryAt = values[":retryAt"];
            delete item.leaseId;
            delete item.leaseUntil;
            item.updatedAt = values[":updatedAt"];
          } else {
            if (Number(item.attempts) !== Number(values[":attempts"])) throw conditionalError();
            const failed = expression.includes(":failed");
            item.status = failed ? "FAILED" : "REQUESTED";
            if (failed) {
              delete item.retryAt;
            } else {
              item.retryAt = values[":retryAt"];
            }
            item.lastErrorCode = values[":errorCode"];
            delete item.leaseId;
            delete item.leaseUntil;
          }
          item.updatedAt = values[":updatedAt"];
        } else if (condition.includes("#status = :available")) {
          if (item.status !== "AVAILABLE" || Number(item.availableUntil) > nowEpoch) throw conditionalError();
          item.status = "EXPIRED";
          delete item.availableUntil;
          item.updatedAt = values[":updatedAt"];
          if (loseExpiryResponse) {
            loseExpiryResponse = false;
            const error = new Error("simulated response lost after commit");
            error.name = "InternalServerError";
            throw error;
          }
        } else {
          throw new Error("Unexpected restore update condition: " + condition);
        }
        return { Attributes: structuredClone(item) };
      }
      throw new Error("Unexpected command " + name);
    },
  };
  return {
    client: client as unknown as DynamoDBDocumentClient,
    commands,
    now: () => now,
    setNow(value: string) { now = new Date(value); },
    loseNextExpiryResponse() { loseExpiryResponse = true; },
    getItem: () => item,
  };
}

test("creates tenant-partitioned restore operation without customer storage credentials", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  const result = await ledger.create(input);
  assert.equal(result.status, "REQUESTED");
  assert.equal(fake.getItem()?.PK, "TENANT#" + input.tenantId);
  assert.equal(fake.getItem()?.SK, "LIFECYCLE#RESTORE#" + input.restoreId);
  assert.equal(fake.getItem()?.entityType, "MIS_STORAGE_RESTORE_OPERATION");
});

test("create is idempotent for the same restore request and rejects ID reuse", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  const first = await ledger.create(input);
  assert.deepEqual(await ledger.create(input), first);
  await assert.rejects(
    ledger.create({ ...input, recordVersion: 5 }),
    RestoreOperationConflictError,
  );
});

test("claims request and rejects competing workers", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  const claim = await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_1", leaseSeconds: 60,
  });
  assert.ok(claim);
  assert.equal(claim.operation.status, "RESTORING");
  assert.equal(claim.operation.attempts, 1);
  const competing = await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_2", leaseSeconds: 60,
  });
  assert.equal(competing, null);
});

test("expired processing lease is recoverable", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_old", leaseSeconds: 5,
  });
  fake.setNow("2026-12-13T00:00:06.000Z");
  const recovered = await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_new", leaseSeconds: 30,
  });
  assert.equal(recovered?.operation.attempts, 2);
  assert.equal(recovered?.operation.leaseId, "restore_worker_new");
});

test("marks restore available and expires temporary restored copy", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker", leaseSeconds: 60,
  });
  const available = await ledger.markAvailable({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker", availableDays: 2,
  });
  assert.equal(available.status, "AVAILABLE");
  assert.equal(available.availableUntil, Math.floor(fake.now().getTime() / 1000) + 2 * 86400);
  fake.setNow("2026-12-16T00:00:00.000Z");
  assert.equal(await ledger.expireAvailable({ tenantId: input.tenantId, restoreId: input.restoreId }), true);
  assert.equal(fake.getItem()?.status, "EXPIRED");
});

test("failed restore is retried then terminally failed at attempt limit", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_1", leaseSeconds: 60,
  });
  assert.equal(await ledger.releaseForRetry({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_1", retryAt: 1_797_206_400,
    lastErrorCode: "GLACIER_RESTORE_PENDING", maxAttempts: 2,
  }), "RETRY");
  fake.setNow("2026-12-14T00:00:00.000Z");
  const second = await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_2", leaseSeconds: 60,
  });
  assert.ok(second);
  assert.equal(await ledger.releaseForRetry({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_2", retryAt: 1_797_206_500,
    lastErrorCode: "GLACIER_RESTORE_FAILED", maxAttempts: 2,
  }), "FAILED");
  assert.equal(fake.getItem()?.status, "FAILED");
});

test("rejects invalid storage classes, durations and lease bounds", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await assert.rejects(ledger.create({ ...input, storageClass: "S3_GLACIER_INSTANT_RETRIEVAL" as RestoreOperationInput["storageClass"] }), /Only asynchronous Glacier/);
  await assert.rejects(ledger.create({ ...input, restoreDays: 31 }), /restoreDays/);
  await assert.rejects(ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "lease", leaseSeconds: 0,
  }), /leaseSeconds/);
});

test("wrong lease cannot mark a restore available", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker", leaseSeconds: 60,
  });
  await assert.rejects(
    ledger.markAvailable({
      tenantId: input.tenantId, restoreId: input.restoreId,
      leaseId: "intruder", availableDays: 2,
    }),
    RestoreOperationConflictError,
  );
});

test("restore expiry is not applied before the availability deadline and applies at the exact deadline", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_boundary", leaseSeconds: 60,
  });
  const available = await ledger.markAvailable({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_boundary", availableDays: 2,
  });
  const deadline = Number(available.availableUntil);
  fake.setNow(new Date((deadline - 1) * 1000).toISOString());
  assert.equal(await ledger.expireAvailable({ tenantId: input.tenantId, restoreId: input.restoreId }), false);
  assert.equal(fake.getItem()?.status, "AVAILABLE");
  assert.equal(fake.getItem()?.availableUntil, deadline);

  fake.setNow(new Date(deadline * 1000).toISOString());
  assert.equal(await ledger.expireAvailable({ tenantId: input.tenantId, restoreId: input.restoreId }), true);
  assert.equal(fake.getItem()?.status, "EXPIRED");
  assert.equal(fake.getItem()?.availableUntil, undefined);
});


test("restore expiry reconciles a committed update whose response was lost", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbStorageRestoreLedger(fake.client, "mis-table", fake.now);
  await ledger.create(input);
  await ledger.claim({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_expiry", leaseSeconds: 60,
  });
  const available = await ledger.markAvailable({
    tenantId: input.tenantId, restoreId: input.restoreId,
    leaseId: "restore_worker_expiry", availableDays: 1,
  });
  fake.setNow(new Date(Number(available.availableUntil) * 1000).toISOString());
  fake.loseNextExpiryResponse();
  assert.equal(await ledger.expireAvailable({ tenantId: input.tenantId, restoreId: input.restoreId }), true);
  assert.equal(fake.getItem()?.status, "EXPIRED");
  assert.equal(await ledger.expireAvailable({ tenantId: input.tenantId, restoreId: input.restoreId }), true);
});
