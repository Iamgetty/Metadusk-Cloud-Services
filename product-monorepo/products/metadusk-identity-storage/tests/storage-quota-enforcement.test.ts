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
