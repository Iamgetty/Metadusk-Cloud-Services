import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbIdentityRecordRepository, StorageQuotaExceededError } from "../src/dynamodb-identity-record-repository.js";
import type { IdentityRecord } from "../src/types.js";

test("record creation transaction couples persistence with the tenant storage limit", async () => {
  const sent: unknown[] = [];
  const fakeClient = {
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCommand) {
        return { Item: {
          tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          status: "ACTIVE",
          version: 4,
          storageLimitBytes: 2048,
        } };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");
  const record: IdentityRecord = {
    tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    identityId: "identity_0001",
    recordId: "record_0001",
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    version: 1,
    data: { displayName: "Example" },
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  };

  await repository.put({ tenantId: record.tenantId, identityId: record.identityId, record });

  const transaction = sent.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  assert.ok(transaction);
  assert.equal(transaction.input.TransactItems?.length, 3);
  assert.ok(transaction.input.TransactItems?.some((item) => "ConditionCheck" in item));
  const storageUpdate = transaction.input.TransactItems?.find((item) => "Update" in item && item.Update?.Key?.SK === "USAGE#STORAGE");
  assert.ok(storageUpdate && "Update" in storageUpdate);
  assert.match(storageUpdate.Update?.ConditionExpression ?? "", /storageBytes/);
  assert.equal(storageUpdate.Update?.ExpressionAttributeValues?.[":limit"], 2048);
});

test("record creation fails closed when tenant metadata is not ACTIVE", async () => {
  const fakeClient = {
    async send(command: unknown) {
      if (command instanceof GetCommand) return { Item: { status: "SUSPENDED", version: 2, storageLimitBytes: 2048 } };
      throw new Error("A suspended tenant must not reach a write transaction");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");
  const record: IdentityRecord = {
    tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    identityId: "identity_0001",
    recordId: "record_0001",
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    version: 1,
    data: { displayName: "Example" },
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  };
  await assert.rejects(repository.put({ tenantId: record.tenantId, identityId: record.identityId, record }));
});


test("record creation reports a storage quota rejection from the atomic transaction", async () => {
  let reads = 0;
  const fakeClient = {
    async send(command: unknown) {
      if (command instanceof GetCommand) {
        reads += 1;
        if (reads === 1) {
          return { Item: { status: "ACTIVE", version: 1, storageLimitBytes: 10 } };
        }
        return { Item: { storageBytes: 0 } };
      }
      if (command instanceof TransactWriteCommand) {
        const error = new Error("Transaction cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");
  const record: IdentityRecord = {
    tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    identityId: "identity_0001",
    recordId: "record_0002",
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    version: 1,
    data: { displayName: "Example" },
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  };

  await assert.rejects(
    repository.put({ tenantId: record.tenantId, identityId: record.identityId, record }),
    StorageQuotaExceededError,
  );
});


test("record update releases storage bytes atomically when the payload shrinks", async () => {
  const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const current: IdentityRecord = {
    tenantId, identityId: "identity_0001", recordId: "record_0003",
    recordType: "CONTACT_PROFILE", schemaVersion: 1, version: 1,
    data: { displayName: "A much longer display name" },
    createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
  };
  const sent: unknown[] = [];
  const fakeClient = {
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") {
          return { Item: { status: "ACTIVE", version: 2, storageLimitBytes: 4096 } };
        }
        return { Item: {
          PK: `TENANT#${tenantId}#IDENTITY#identity_0001`,
          SK: "RECORD#record_0003", entityType: "IDENTITY_RECORD", ...current,
        } };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");
  const updated: IdentityRecord = {
    ...current, version: 2, data: { displayName: "A" },
    updatedAt: "2026-12-13T00:01:00.000Z",
  };

  await repository.put({ tenantId, identityId: current.identityId, record: updated, expectedVersion: 1 });

  const transaction = sent.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  const storageUpdate = transaction.input.TransactItems?.find((item) => "Update" in item && item.Update?.Key?.SK === "USAGE#STORAGE");
  assert.ok(storageUpdate && "Update" in storageUpdate);
  assert.ok(Number(storageUpdate.Update?.ExpressionAttributeValues?.[":delta"]) < 0);
  assert.match(storageUpdate.Update?.ConditionExpression ?? "", /storageBytes >= :minimum/);
});

test("record deletion releases the exact stored payload bytes in its transaction", async () => {
  const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const current: IdentityRecord = {
    tenantId, identityId: "identity_0001", recordId: "record_0004",
    recordType: "CONTACT_PROFILE", schemaVersion: 1, version: 3,
    data: { displayName: "Delete me" },
    createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
  };
  const sent: unknown[] = [];
  const fakeClient = {
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") {
          return { Item: { status: "ACTIVE", version: 5, storageLimitBytes: null } };
        }
        return { Item: {
          PK: `TENANT#${tenantId}#IDENTITY#identity_0001`,
          SK: "RECORD#record_0004", entityType: "IDENTITY_RECORD", ...current,
        } };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");

  await repository.delete({
    tenantId, identityId: current.identityId, recordId: current.recordId, expectedVersion: 3,
  });

  const transaction = sent.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  const storageUpdate = transaction.input.TransactItems?.find((item) => "Update" in item && item.Update?.Key?.SK === "USAGE#STORAGE");
  assert.ok(storageUpdate && "Update" in storageUpdate);
  assert.ok(Number(storageUpdate.Update?.ExpressionAttributeValues?.[":delta"]) < 0);
  assert.ok(Number(storageUpdate.Update?.ExpressionAttributeValues?.[":minimum"]) > 0);
});


test("record update growth reserves the positive storage delta in the same transaction", async () => {
  const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const current: IdentityRecord = {
    tenantId, identityId: "identity_0001", recordId: "record_0005",
    recordType: "CONTACT_PROFILE", schemaVersion: 1, version: 4,
    data: { displayName: "A" },
    createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
  };
  const sent: unknown[] = [];
  const fakeClient = {
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") {
          return { Item: { status: "ACTIVE", version: 6, storageLimitBytes: 1024 } };
        }
        return { Item: {
          PK: `TENANT#${tenantId}#IDENTITY#identity_0001`,
          SK: "RECORD#record_0005", entityType: "IDENTITY_RECORD", ...current,
        } };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");
  const updated: IdentityRecord = {
    ...current, version: 5, data: { displayName: "A much longer display name" },
    updatedAt: "2026-12-13T00:01:00.000Z",
  };

  await repository.put({ tenantId, identityId: current.identityId, record: updated, expectedVersion: 4 });

  const transaction = sent.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  const storageUpdate = transaction.input.TransactItems?.find((item) => "Update" in item && item.Update?.Key?.SK === "USAGE#STORAGE");
  assert.ok(storageUpdate && "Update" in storageUpdate);
  assert.ok(Number(storageUpdate.Update?.ExpressionAttributeValues?.[":delta"]) > 0);
  assert.match(storageUpdate.Update?.ConditionExpression ?? "", /:remaining/);
});

test("record update growth reports quota rejection without changing the record", async () => {
  const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const current: IdentityRecord = {
    tenantId, identityId: "identity_0001", recordId: "record_0006",
    recordType: "CONTACT_PROFILE", schemaVersion: 1, version: 2,
    data: { displayName: "A" },
    createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
  };
  let usageRead = false;
  const fakeClient = {
    async send(command: unknown) {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") {
          return { Item: { status: "ACTIVE", version: 3, storageLimitBytes: 10 } };
        }
        if (command.input.Key?.SK === "USAGE#STORAGE") {
          usageRead = true;
          return { Item: { storageBytes: 10 } };
        }
        return { Item: {
          PK: `TENANT#${tenantId}#IDENTITY#identity_0001`,
          SK: "RECORD#record_0006", entityType: "IDENTITY_RECORD", ...current,
        } };
      }
      if (command instanceof TransactWriteCommand) {
        const error = new Error("Transaction cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbIdentityRecordRepository(fakeClient, "mis-identity-records");
  const updated: IdentityRecord = {
    ...current, version: 3, data: { displayName: "A payload that grows beyond the configured limit" },
    updatedAt: "2026-12-13T00:01:00.000Z",
  };

  await assert.rejects(
    repository.put({ tenantId, identityId: current.identityId, record: updated, expectedVersion: 2 }),
    StorageQuotaExceededError,
  );
  assert.equal(usageRead, true);
});
