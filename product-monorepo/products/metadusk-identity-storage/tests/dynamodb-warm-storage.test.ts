import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbWarmStorageMover } from "../src/dynamodb-warm-storage.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "../src/storage-transition.js";

const tenantId = "tnt_" + "a".repeat(32);
const identityId = "identity_0001";
const recordId = "record_0001";
const transitionId = "warm_transition_0001";
const record: LifecycleRecord = {
  tenantId, identityId, recordId, version: 3, schemaVersion: 1,
  data: { displayName: "Warm record" },
};
const hotItem = {
  PK: `TENANT#${tenantId}#IDENTITY#${identityId}`,
  SK: `RECORD#${recordId}`,
  entityType: "IDENTITY_RECORD",
  ...record,
};

function fakeClient(options: { source?: Record<string, unknown>; warm?: Record<string, unknown> } = {}) {
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") return { Item: { status: "ACTIVE", version: 7 } };
        if (command.input.TableName === "warm-table") return { Item: options.warm };
        return { Item: options.source ?? hotItem };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  return { client, commands };
}

test("moves a record atomically from hot payload to warm table and retains a hot pointer", async () => {
  const fake = fakeClient();
  const mover = new DynamoDbWarmStorageMover(fake.client, "hot-table", "warm-table", () => new Date("2026-12-13T00:00:00.000Z"));
  const result = await mover.moveToWarm({ tenantId, identityId, recordId, expectedVersion: 3, transitionId });
  assert.equal(result, "MOVED");
  const transaction = fake.commands.find((x) => x instanceof TransactWriteCommand) as TransactWriteCommand;
  const items = transaction.input.TransactItems ?? [];
  assert.equal(items.length, 3);
  const warmPut = items.find((x) => "Put" in x && x.Put?.TableName === "warm-table");
  assert.ok(warmPut && "Put" in warmPut);
  assert.equal(warmPut.Put?.Item?.storageState, "WARM");
  assert.equal(warmPut.Put?.Item?.warmDigest, lifecycleRecordDigest(record));
  const hotUpdate = items.find((x) => "Update" in x && x.Update?.TableName === "hot-table");
  assert.ok(hotUpdate && "Update" in hotUpdate);
  assert.match(hotUpdate.Update?.UpdateExpression ?? "", /REMOVE #data/);
  assert.match(hotUpdate.Update?.ConditionExpression ?? "", /#version = :expectedVersion/);
  assert.ok(items.some((x) => "ConditionCheck" in x));
});

test("returns ALREADY_WARM only when the same transition and warm payload digest verify", async () => {
  const digest = lifecycleRecordDigest(record);
  const pointer = { ...hotItem, storageState: "WARM", warmTransitionId: transitionId, warmDigest: digest };
  const warm = { ...hotItem, storageState: "WARM", warmTransitionId: transitionId, warmDigest: digest };
  const fake = fakeClient({ source: pointer, warm });
  const mover = new DynamoDbWarmStorageMover(fake.client, "hot-table", "warm-table");
  assert.equal(await mover.moveToWarm({ tenantId, identityId, recordId, expectedVersion: 3, transitionId }), "ALREADY_WARM");
  assert.equal(fake.commands.some((x) => x instanceof TransactWriteCommand), false);
});

test("does not overwrite an existing warm payload from a different transition", async () => {
  const pointer = { ...hotItem, storageState: "WARM", warmTransitionId: "warm_transition_other", warmDigest: "a".repeat(64) };
  const fake = fakeClient({ source: pointer });
  const mover = new DynamoDbWarmStorageMover(fake.client, "hot-table", "warm-table");
  assert.equal(await mover.moveToWarm({ tenantId, identityId, recordId, expectedVersion: 3, transitionId }), "CONFLICT");
  assert.equal(fake.commands.some((x) => x instanceof TransactWriteCommand), false);
});

test("rejects using the same DynamoDB table for hot and warm tiers", () => {
  assert.throws(() => new DynamoDbWarmStorageMover({} as DynamoDBDocumentClient, "same", "same"));
});

test("rehydrates warm payload to hot with one verified transaction", async () => {
  const digest = lifecycleRecordDigest(record);
  const pointer = { ...hotItem, storageState: "WARM", warmTransitionId: transitionId, warmDigest: digest };
  const warm = { ...hotItem, storageState: "WARM", warmTransitionId: transitionId, warmDigest: digest };
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") return { Item: { status: "ACTIVE", version: 7 } };
        if (command.input.TableName === "warm-table") return { Item: warm };
        return { Item: pointer };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const mover = new DynamoDbWarmStorageMover(client, "hot-table", "warm-table");
  assert.equal(await mover.rehydrateToHot({ tenantId, identityId, recordId, expectedVersion: 3 }), "REHYDRATED");
  const transaction = commands.find((x) => x instanceof TransactWriteCommand) as TransactWriteCommand;
  const items = transaction.input.TransactItems ?? [];
  assert.equal(items.length, 3);
  const hotUpdate = items.find((x) => "Update" in x && x.Update?.TableName === "hot-table");
  assert.ok(hotUpdate && "Update" in hotUpdate);
  assert.match(hotUpdate.Update?.UpdateExpression ?? "", /SET #data = :data/);
  const warmDelete = items.find((x) => "Delete" in x && x.Delete?.TableName === "warm-table");
  assert.ok(warmDelete && "Delete" in warmDelete);
  assert.ok(items.some((x) => "ConditionCheck" in x));
});

test("rehydration fails closed on a warm payload digest mismatch", async () => {
  const digest = lifecycleRecordDigest(record);
  const pointer = { ...hotItem, storageState: "WARM", warmTransitionId: transitionId, warmDigest: digest };
  const warm = { ...hotItem, storageState: "WARM", warmTransitionId: transitionId, warmDigest: digest, data: { displayName: "Tampered" } };
  const commands: unknown[] = [];
  const client = {
    async send(command: unknown) {
      commands.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") return { Item: { status: "ACTIVE", version: 7 } };
        if (command.input.TableName === "warm-table") return { Item: warm };
        return { Item: pointer };
      }
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const mover = new DynamoDbWarmStorageMover(client, "hot-table", "warm-table");
  assert.equal(await mover.rehydrateToHot({ tenantId, identityId, recordId, expectedVersion: 3 }), "CONFLICT");
  assert.equal(commands.some((x) => x instanceof TransactWriteCommand), false);
});

test("rehydration is idempotent when the record is already hot", async () => {
  const client = {
    async send(command: unknown) {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") return { Item: { status: "ACTIVE", version: 7 } };
        return { Item: { ...hotItem, storageState: "HOT" } };
      }
      throw new Error("Unexpected command");
    },
  } as unknown as DynamoDBDocumentClient;
  const mover = new DynamoDbWarmStorageMover(client, "hot-table", "warm-table");
  assert.equal(await mover.rehydrateToHot({ tenantId, identityId, recordId, expectedVersion: 3 }), "ALREADY_HOT");
});
