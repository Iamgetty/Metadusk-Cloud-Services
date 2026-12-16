import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  ArchiveRestoreRequiredError,
  DynamoDbArchivedRecordRepository,
} from "../src/dynamodb-archived-record.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "../src/storage-transition.js";
import type { ArchivedRecordManifest } from "../src/storage-restore-service.js";

const tenantId = "tnt_" + "a".repeat(32);
const identityId = "identity_0001";
const recordId = "record_0001";
const transitionId = "archive_transition_0001";
const archiveRef = "mis/v1/" + "a".repeat(32) + "/" + "b".repeat(32) + "/" + "c".repeat(32) + "/" + "d".repeat(32) + ".json";
const record: LifecycleRecord = {
  tenantId, identityId, recordId, version: 4, schemaVersion: 1,
  data: { displayName: "Archived identity metadata" },
};
const digest = lifecycleRecordDigest(record);
const pointer = {
  PK: `TENANT#${tenantId}#IDENTITY#${identityId}`,
  SK: `RECORD#${recordId}`,
  entityType: "IDENTITY_RECORD",
  tenantId, identityId, recordId, version: 4, schemaVersion: 1,
  recordType: "CONTACT_PROFILE",
  storageState: "ARCHIVED",
  archiveRef, archiveDigest: digest, archiveTransitionId: transitionId,
  archiveStorageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
};

function manifest(overrides: Partial<ArchivedRecordManifest> = {}): ArchivedRecordManifest {
  return {
    tenantId, identityId, recordId, recordVersion: 4,
    archiveRef, transitionId, digest,
    storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    state: "AVAILABLE", restoreAvailableUntil: 2_000_000_000,
    ...overrides,
  };
}

test("cold read requires an unexpired Glacier restore before downloading", async () => {
  let reads = 0;
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    { async get() { return manifest({ state: "ARCHIVED" }); } },
    { async readArchiveRecord() { reads += 1; return record; } } as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
  );
  await assert.rejects(repository.readRecord(pointer), ArchiveRestoreRequiredError);
  assert.equal(reads, 0);
});

test("cold read returns verified Glacier payload after restore is available", async () => {
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    { async get() { return manifest(); } },
    { async readArchiveRecord() { return record; } } as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
  );
  assert.deepEqual(await repository.readRecord(pointer), record);
});

test("Instant Retrieval records can be read without asynchronous restore", async () => {
  const instantPointer = { ...pointer, archiveStorageClass: "S3_GLACIER_INSTANT_RETRIEVAL" };
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    { async get() { return manifest({ storageClass: "S3_GLACIER_INSTANT_RETRIEVAL", state: "ARCHIVED" }); } },
    { async readArchiveRecord() { return record; } } as never,
  );
  assert.deepEqual(await repository.readRecord(instantPointer), record);
});

test("cold rehydration atomically restores the payload and marks the manifest rehydrated", async () => {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) return { Item: { status: "ACTIVE", version: 9 } };
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbArchivedRecordRepository(
    client,
    "mis-table",
    { async get() { return manifest(); } },
    { async readArchiveRecord() { return record; } } as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
  );
  assert.equal(await repository.rehydrate(pointer), "REHYDRATED");
  const transaction = commands.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  const items = transaction.input.TransactItems ?? [];
  assert.equal(items.length, 3);
  const sourceUpdate = items.find((item) => "Update" in item && item.Update?.UpdateExpression?.includes("SET #data = :data"))?.Update;
  assert.ok(sourceUpdate);
  assert.match(String(sourceUpdate.ConditionExpression), /archiveRef = :archiveRef/);
  assert.match(String(sourceUpdate.ConditionExpression), /archiveStorageClass = :storageClass/);
  const manifestUpdate = items.find((item) => "Update" in item && item.Update?.ExpressionAttributeValues?.[":rehydrated"] === "REHYDRATED")?.Update;
  assert.ok(manifestUpdate);
  assert.match(String(manifestUpdate.ConditionExpression), /restoreAvailableUntil > :nowEpoch/);
  assert.match(String(manifestUpdate.ConditionExpression), /archiveRef = :archiveRef/);
  assert.ok(items.some((item) => "ConditionCheck" in item));
});

test("cold read rejects manifest and pointer ownership or digest mismatch", async () => {
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    { async get() { return manifest({ digest: "f".repeat(64) }); } },
    { async readArchiveRecord() { return record; } } as never,
  );
  await assert.rejects(repository.readRecord(pointer), /changed during read or rehydration/);
});

test("pending archive pointer preflight resolves the exact manifest without reading Glacier", async () => {
  let archiveReads = 0;
  const pendingPointer = {
    ...pointer,
    storageState: "ARCHIVE_PENDING_CLEANUP",
  };
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    { async get() { return manifest({ state: "ARCHIVE_PENDING_CLEANUP" }); } },
    { async readArchiveRecord() { archiveReads += 1; return record; } } as never,
  );
  assert.equal(await repository.verifyPendingArchivePointer(pendingPointer), true);
  assert.equal(archiveReads, 0);
});

test("pending archive pointer preflight rejects mismatched manifest metadata", async () => {
  const pendingPointer = {
    ...pointer,
    storageState: "ARCHIVE_PENDING_CLEANUP",
  };
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    { async get() { return manifest({ state: "ARCHIVE_PENDING_CLEANUP", archiveRef: "mis/v1/wrong.json" }); } },
    { async readArchiveRecord() { throw new Error("must not read archive payload"); } } as never,
  );
  assert.equal(await repository.verifyPendingArchivePointer(pendingPointer), false);
});


test("rehydration refuses a pointer while archive source cleanup is pending", async () => {
  let archiveReads = 0;
  let databaseWrites = 0;
  const pendingPointer = { ...pointer, storageState: "ARCHIVE_PENDING_CLEANUP" };
  const client = {
    async send() {
      databaseWrites += 1;
      throw new Error("database must not be touched before archive cleanup commits");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbArchivedRecordRepository(
    client,
    "mis-table",
    { async get() { return manifest({ state: "ARCHIVE_PENDING_CLEANUP" }); } },
    { async readArchiveRecord() { archiveReads += 1; return record; } } as never,
  );
  await assert.rejects(repository.rehydrate(pendingPointer), /changed during read or rehydration/);
  assert.equal(archiveReads, 0);
  assert.equal(databaseWrites, 0);
});


test("rehydration transaction rechecks restore expiry after the initial availability read", async () => {
  const commands: unknown[] = [];
  let getCount = 0;
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) {
        getCount += 1;
        return getCount === 1
          ? { Item: { status: "ACTIVE", version: 9 } }
          : { Item: pointer };
      }
      if (command instanceof TransactWriteCommand) {
        const error = new Error("restore expired before transaction commit");
        error.name = "TransactionCanceledException";
        throw error;
      }
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const times = [
    new Date("2026-12-13T00:00:00.000Z"),
    new Date("2033-05-18T03:33:21.000Z"),
    new Date("2033-05-18T03:33:21.000Z"),
  ];
  const repository = new DynamoDbArchivedRecordRepository(
    client,
    "mis-table",
    { async get() { return manifest({ restoreAvailableUntil: 2_000_000_000 }); } },
    { async readArchiveRecord() { return record; } } as never,
    () => times.shift() ?? new Date("2033-05-18T03:33:21.000Z"),
  );
  assert.equal(await repository.rehydrate(pointer), "CONFLICT");
  const transaction = commands.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  const items = transaction.input.TransactItems ?? [];
  const manifestUpdate = items.find((item) => "Update" in item && item.Update?.ExpressionAttributeValues?.[":rehydrated"] === "REHYDRATED")?.Update;
  assert.ok(manifestUpdate);
  assert.ok(Number(manifestUpdate.ExpressionAttributeValues?.[":nowEpoch"]) > 2_000_000_000);
  assert.match(String(manifestUpdate.ConditionExpression), /restoreAvailableUntil > :nowEpoch/);
});


test("cold read withholds payload when restore expires during archive download", async () => {
  let manifestReads = 0;
  let archiveReads = 0;
  const times = [
    new Date("2026-12-13T00:00:00.000Z"),
    new Date("2033-05-18T03:33:21.000Z"),
  ];
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    {
      async get() {
        manifestReads += 1;
        return manifestReads === 1
          ? manifest({ restoreAvailableUntil: 2_000_000_000 })
          : manifest({ restoreAvailableUntil: 2_000_000_000 });
      },
    },
    {
      async readArchiveRecord() {
        archiveReads += 1;
        return record;
      },
    } as never,
    () => times.shift() ?? new Date("2033-05-18T03:33:21.000Z"),
  );
  await assert.rejects(repository.readRecord(pointer), ArchiveRestoreRequiredError);
  assert.equal(archiveReads, 1);
  assert.equal(manifestReads, 2);
});

test("cold read rejects archive pointer replacement during download", async () => {
  let manifestReads = 0;
  const repository = new DynamoDbArchivedRecordRepository(
    {} as DynamoDBDocumentClient,
    "mis-table",
    {
      async get() {
        manifestReads += 1;
        return manifestReads === 1
          ? manifest()
          : manifest({ archiveRef: "mis/v1/replaced.json" });
      },
    },
    { async readArchiveRecord() { return record; } } as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
  );
  await assert.rejects(repository.readRecord(pointer), /changed during read or rehydration/);
});
