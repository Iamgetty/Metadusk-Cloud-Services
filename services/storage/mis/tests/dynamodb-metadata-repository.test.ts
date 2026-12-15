import test from "node:test";
import assert from "node:assert/strict";
import { DescribeTableCommand } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbMisMetadataRepository } from "../api/dynamodb-metadata-repository.js";

const tenantId = `tnt_${"a".repeat(32)}`;
const record = {
  PK: `TENANT#${tenantId}`, SK: "IDENTITY#identity_00000001",
  tenantId, recordType: "identity", recordId: "identity_00000001",
  version: 2, createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:01:00.000Z",
  payload: { status: "active" },
};

test("readiness verifies active DynamoDB table and composite tenant key schema", async () => {
  let command: unknown;
  const client = { async send(value: unknown) {
    command = value;
    return { Table: { TableStatus: "ACTIVE", KeySchema: [
      { AttributeName: "PK", KeyType: "HASH" }, { AttributeName: "SK", KeyType: "RANGE" },
    ] } };
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  assert.equal(await repository.healthCheck(), true);
  assert.ok(command instanceof DescribeTableCommand);
});

test("get and list construct tenant partition keys on the server", async () => {
  const commands: unknown[] = [];
  const client = { async send(command: unknown) {
    commands.push(command);
    if (command instanceof GetCommand) return { Item: record };
    if (command instanceof QueryCommand) return { Items: [record] };
    throw new Error("Unexpected command");
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  assert.equal((await repository.get(tenantId, "identity", record.recordId))?.version, 2);
  const listed = await repository.list(tenantId, "identity", 10);
  assert.equal(listed.items.length, 1);
  assert.equal((commands[0] as GetCommand).input.Key?.PK, `TENANT#${tenantId}`);
  assert.equal((commands[1] as QueryCommand).input.ExpressionAttributeValues?.[":pk"], `TENANT#${tenantId}`);
});

test("versioned writes use conditional create/update and reject stale versions", async () => {
  const commands: unknown[] = [];
  const client = { async send(command: unknown) {
    commands.push(command);
    if (command instanceof GetCommand) return { Item: record };
    if (command instanceof PutCommand) return {};
    throw new Error("Unexpected command");
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  const saved = await repository.putVersioned({
    tenantId, recordType: "identity", recordId: record.recordId,
    expectedVersion: 2, payload: { status: "suspended" },
  });
  assert.equal(saved.version, 3);
  assert.match((commands[1] as PutCommand).input.ConditionExpression ?? "", /version/);
  await assert.rejects(() => repository.putVersioned({
    tenantId, recordType: "identity", recordId: record.recordId,
    expectedVersion: 1, payload: { status: "active" },
  }), /version conflict/);
});

test("single-use records are consumed with an atomic conditional update", async () => {
  let command: UpdateCommand | undefined;
  const client = { async send(value: unknown) {
    command = value as UpdateCommand;
    return { Attributes: record };
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  assert.ok(await repository.consumeSingleUse(tenantId, "oauth-state", "state_00000001"));
  assert.match(command?.input.ConditionExpression ?? "", /attribute_not_exists\(consumedAt\)/);
  assert.match(command?.input.ConditionExpression ?? "", /expiresAt/);
});

test("lifecycle record, session invalidation and audit receipt use one transaction", async () => {
  let command: TransactWriteCommand | undefined;
  const client = { async send(value: unknown) { command = value as TransactWriteCommand; return {}; } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  await repository.commitLifecycle({
    tenantId, recordType: "identity", recordId: record.recordId, expectedVersion: 2,
    nextRecord: { ...record, version: 3, payload: { status: "revoked" } },
    sessionRevocation: { recordId: "session_00000001", revokedAt: "2026-12-15T00:02:00.000Z" },
    audit: { receiptId: "receipt_00000001", eventType: "identity.revoked", subjectRef: record.recordId,
      occurredAt: "2026-12-15T00:02:00.000Z", digest: "a".repeat(64) },
  });
  assert.equal(command?.input.TransactItems?.length, 3);
  assert.ok(command?.input.TransactItems?.[0].Put);
  assert.ok(command?.input.TransactItems?.[1].Put);
  assert.ok(command?.input.TransactItems?.[2].Put);
});

test("rejects invalid tenant and arbitrary record identifiers before database access", async () => {
  let called = false;
  const client = { async send() { called = true; return {}; } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  await assert.rejects(() => repository.get("tenant-other", "identity", record.recordId));
  await assert.rejects(() => repository.get(tenantId, "identity", "../other-tenant"));
  assert.equal(called, false);
});


test("accepts reserved DII conformance tenant identifiers as tenant partitions", async () => {
  const diiTenant = "mdi-conformance-mis-isolated";
  let key: Record<string, unknown> | undefined;
  const client = { async send(command: unknown) {
    if (!(command instanceof GetCommand)) throw new Error("Unexpected command");
    key = command.input.Key as Record<string, unknown>;
    return {};
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  assert.equal(await repository.get(diiTenant, "identity", "identity_00000001"), null);
  assert.equal(key?.PK, "TENANT#mdi-conformance-mis-isolated");
});


test("accepts DII external identity identifiers with tenant-bound subject separators", async () => {
  const identityId = "mdi_ext_bWRpLWNvbmZvcm1hdGlvbg.c3ludGhldGljLXVzZXI";
  const client = { async send(command: unknown) {
    if (!(command instanceof GetCommand)) throw new Error("Unexpected command");
    assert.equal(command.input.Key?.SK, "IDENTITY#" + identityId);
    return {};
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  assert.equal(await repository.get("mdi-conformance-test", "identity", identityId), null);
});


test("rejects a pagination cursor from another tenant or record group", async () => {
  let called = false;
  const client = { async send() { called = true; return {}; } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  await assert.rejects(() => repository.list(tenantId, "identity", 10, {
    PK: "TENANT#tnt_" + "b".repeat(32), SK: "IDENTITY#identity_00000001",
  }), /cursor is not bound/);
  await assert.rejects(() => repository.list(tenantId, "identity", 10, {
    PK: "TENANT#" + tenantId, SK: "APPLICATION#app_00000001",
  }), /cursor is not bound/);
  assert.equal(called, false);
});

test("repository rejects secret-bearing metadata even when router is bypassed", async () => {
  let called = false;
  const client = { async send() {
    called = true;
    if (called) return {};
  } } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbMisMetadataRepository(client, "mis-identity-records");
  await assert.rejects(() => repository.putVersioned({
    tenantId, recordType: "identity", recordId: "identity_00000001",
    expectedVersion: null, payload: { nested: { recoverySecret: "forbidden" } },
  }), /must not contain authentication secrets/);
  assert.equal(called, false);
});
