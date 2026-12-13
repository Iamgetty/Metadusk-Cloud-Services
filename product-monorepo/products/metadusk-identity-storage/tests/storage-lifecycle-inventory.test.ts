import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbStorageLifecycleInventory,
  type LifecyclePolicyMetadataResolver,
} from "../src/storage-lifecycle-inventory.js";

const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const identityId = "identity_0001";
const partition = "TENANT#" + tenantId + "#IDENTITY#" + identityId;

function fakeClient() {
  const rows: Record<string, unknown>[] = [
    { PK: partition, SK: "RECORD#record_0001", entityType: "IDENTITY_RECORD", tenantId, identityId, recordId: "record_0001", createdAt: "2025-01-01T00:00:00.000Z", data: { private: "payload" } },
    { PK: partition, SK: "RECORD#record_0002", entityType: "IDENTITY_RECORD", tenantId, identityId, recordId: "record_0002", createdAt: "2025-02-01T00:00:00.000Z", data: { private: "payload" } },
    { PK: partition, SK: "ACTIVITY#RECORD#record_0001", entityType: "MIS_RECORD_ACTIVITY", tenantId, identityId, recordId: "record_0001", lastActivityAt: "2026-10-01T00:00:00.000Z", lastActivityAtEpochMs: 1790812800000 },
  ];
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async send(command: { input: Record<string, unknown> }) {
      const input = command.input;
      calls.push(input);
      const values = input.ExpressionAttributeValues as Record<string, unknown>;
      const pk = String(values[":pk"]);
      const prefix = String(values[":prefix"]);
      const exclusive = input.ExclusiveStartKey as Record<string, unknown> | undefined;
      const matching = rows.filter((row) => row.PK === pk && String(row.SK).startsWith(prefix));
      const start = exclusive ? matching.findIndex((row) => row.SK === exclusive.SK) + 1 : 0;
      const limit = Number(input.Limit);
      const page = matching.slice(start, start + limit);
      const more = start + page.length < matching.length;
      return {
        Items: page,
        ...(more ? { LastEvaluatedKey: { PK: pk, SK: page.at(-1)?.SK } } : {}),
      };
    },
  };
  return { client: client as unknown as DynamoDBDocumentClient, calls };
}

const resolver: LifecyclePolicyMetadataResolver = {
  async resolve() {
    return {
      verified: true,
      legalHold: false,
      retentionExpired: false,
      archivalApproved: true,
      containsRawIdentityDocument: false,
    };
  },
};

test("loads all pages and joins trusted activity metadata using Query only", async () => {
  const fake = fakeClient();
  const inventory = new DynamoDbStorageLifecycleInventory(fake.client, "mis-table", resolver);
  const candidates = await inventory.load({
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
    pageSize: 1,
  });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0]?.lastActivityAt, "2026-10-01T00:00:00.000Z");
  assert.equal(candidates[1]?.lastActivityAt, undefined);
  assert.ok(fake.calls.length >= 3);
  assert.ok(fake.calls.every((call) => call.KeyConditionExpression === "PK = :pk AND begins_with(SK, :prefix)"));
  assert.ok(fake.calls.every((call) => call.ConsistentRead === true));
  assert.ok(fake.calls.every((call) => !("Select" in call && call.Select === "SCAN")));
  assert.equal("data" in (candidates[0] as unknown as Record<string, unknown>), false);
});

test("requires a complete MCS-verified identity inventory before querying", async () => {
  const fake = fakeClient();
  const inventory = new DynamoDbStorageLifecycleInventory(fake.client, "mis-table", resolver);
  await assert.rejects(inventory.load({
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: false as true,
  }), /MCS-verified identity inventory/);
  assert.equal(fake.calls.length, 0);
});

test("rejects duplicate identity IDs and invalid page sizes", async () => {
  const fake = fakeClient();
  const inventory = new DynamoDbStorageLifecycleInventory(fake.client, "mis-table", resolver);
  await assert.rejects(inventory.load({
    tenantId,
    identityIds: [identityId, identityId],
    identityInventoryVerified: true,
  }), /duplicate IDs/);
  await assert.rejects(inventory.load({
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
    pageSize: 101,
  }), /pageSize/);
});

test("fails closed when MCS policy metadata is absent or unverified", async () => {
  const fake = fakeClient();
  const missingResolver: LifecyclePolicyMetadataResolver = {
    async resolve() { return null; },
  };
  const inventory = new DynamoDbStorageLifecycleInventory(fake.client, "mis-table", missingResolver);
  await assert.rejects(inventory.load({
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
  }), /Verified MCS lifecycle policy metadata/);
});

test("rejects activity metadata that crosses tenant or identity boundaries", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async send(command: { input: Record<string, unknown> }) {
      calls.push(command.input);
      const values = command.input.ExpressionAttributeValues as Record<string, unknown>;
      if (values[":prefix"] === "ACTIVITY#RECORD#") {
        return {
          Items: [{
            entityType: "MIS_RECORD_ACTIVITY",
            tenantId: "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            identityId,
            recordId: "record_0001",
            lastActivityAt: "2026-10-01T00:00:00.000Z", lastActivityAtEpochMs: 1790812800000,
          }],
        };
      }
      return {
        Items: [{
          entityType: "IDENTITY_RECORD",
          tenantId,
          identityId,
          recordId: "record_0001",
          createdAt: "2025-01-01T00:00:00.000Z",
        }],
      };
    },
  };
  const inventory = new DynamoDbStorageLifecycleInventory(client as unknown as DynamoDBDocumentClient, "mis-table", resolver);
  await assert.rejects(inventory.load({
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
  }), /outside the verified tenant identity/);
  assert.ok(calls.length > 0);
});


test("rejects inconsistent activity timestamp and millisecond epoch metadata", async () => {
  const client = {
    async send(command: { input: Record<string, unknown> }) {
      const values = command.input.ExpressionAttributeValues as Record<string, unknown>;
      if (values[":prefix"] === "ACTIVITY#RECORD#") {
        return {
          Items: [{
            entityType: "MIS_RECORD_ACTIVITY",
            tenantId,
            identityId,
            recordId: "record_0001",
            lastActivityAt: "2026-10-01T00:00:00.000Z",
            lastActivityAtEpochMs: 1,
          }],
        };
      }
      return {
        Items: [{
          entityType: "IDENTITY_RECORD",
          tenantId,
          identityId,
          recordId: "record_0001",
          createdAt: "2025-01-01T00:00:00.000Z",
        }],
      };
    },
  };
  const inventory = new DynamoDbStorageLifecycleInventory(client as unknown as DynamoDBDocumentClient, "mis-table", resolver);
  await assert.rejects(inventory.load({
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
  }), /invalid or inconsistent timestamp/);
});
