import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbIdentityRecordRepository } from "../src/dynamodb-identity-record-repository.js";

const stored = {
  PK: "TENANT#tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#IDENTITY#identity_0001",
  SK: "RECORD#record_0001",
  entityType: "IDENTITY_RECORD",
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
  recordType: "CONTACT_PROFILE",
  schemaVersion: 1,
  version: 4,
  data: { displayName: "Example" },
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-02T00:00:00.000Z",
  storageState: "ARCHIVE_PENDING_CLEANUP",
  archiveRef: "mis/v1/private/opaque.json",
  archiveDigest: "a".repeat(64),
  archiveTransitionId: "transition_00000001",
  archiveStorageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  archiveMarkedAt: "2026-12-03T00:00:00.000Z",
};

function makeRepository() {
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      if (command.constructor.name === "GetCommand") return { Item: stored };
      if (command.constructor.name === "QueryCommand") return { Items: [stored] };
      throw new Error("Unexpected command " + command.constructor.name);
    },
  };
  return new DynamoDbIdentityRecordRepository(client as unknown as DynamoDBDocumentClient, "mis-table");
}

test("get exposes archive-pending status without leaking internal archive metadata", async () => {
  const record = await makeRepository().get({
    tenantId: stored.tenantId,
    identityId: stored.identityId,
    recordId: stored.recordId,
  });
  assert.equal(record?.storageStatus, "ARCHIVE_PENDING");
  assert.deepEqual(record?.data, { displayName: "Example" });
  for (const key of ["archiveRef", "archiveDigest", "archiveTransitionId", "archiveStorageClass", "archiveMarkedAt", "storageState"]) {
    assert.equal(record && key in record, false, key + " must not be returned");
  }
});

test("list exposes safe storage status and strips internal archive metadata", async () => {
  const page = await makeRepository().list({
    tenantId: stored.tenantId,
    identityId: stored.identityId,
    limit: 25,
  });
  assert.equal(page.items[0]?.storageStatus, "ARCHIVE_PENDING");
  assert.equal(page.items[0]?.recordId, stored.recordId);
  assert.equal(page.items[0] && "archiveRef" in page.items[0], false);
  assert.equal(page.items[0] && "archiveDigest" in page.items[0], false);
});
