import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbRecordActivityTracker } from "../src/record-activity.js";

function fakeClient() {
  let lastEpoch: number | undefined;
  let stored: Record<string, unknown> | undefined;
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async send(command: { input: Record<string, unknown> }) {
      const input = command.input;
      calls.push(input);
      const values = input.ExpressionAttributeValues as Record<string, unknown>;
      const epochMs = Number(values[":epochMs"]);
      if (lastEpoch !== undefined && lastEpoch > epochMs) {
        const error = new Error("condition failed");
        error.name = "ConditionalCheckFailedException";
        throw error;
      }
      lastEpoch = epochMs;
      stored = {
        PK: (input.Key as Record<string, unknown>).PK,
        SK: (input.Key as Record<string, unknown>).SK,
        entityType: values[":entityType"],
        tenantId: values[":tenantId"],
        identityId: values[":identityId"],
        recordId: values[":recordId"],
        lastActivityAt: values[":occurredAt"],
        lastActivityAtEpochMs: epochMs,
      };
      return {};
    },
  };
  return { client: client as unknown as DynamoDBDocumentClient, calls, stored: () => stored };
}

const activity = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
  occurredAt: "2026-12-13T00:00:00.000Z",
};

test("writes tenant-scoped per-record activity metadata without identity payload", async () => {
  const fake = fakeClient();
  const tracker = new DynamoDbRecordActivityTracker(fake.client, "mis-table");
  await tracker.recordActivity(activity);
  const item = fake.stored();
  assert.equal(item?.PK, "TENANT#" + activity.tenantId + "#IDENTITY#" + activity.identityId);
  assert.equal(item?.SK, "ACTIVITY#RECORD#" + activity.recordId);
  assert.equal(item?.entityType, "MIS_RECORD_ACTIVITY");
  assert.equal(item?.lastActivityAt, activity.occurredAt);
  assert.equal("data" in (item ?? {}), false);
});

test("older delayed activity cannot move the inactivity clock backwards", async () => {
  const fake = fakeClient();
  const tracker = new DynamoDbRecordActivityTracker(fake.client, "mis-table");
  await tracker.recordActivity(activity);
  await tracker.recordActivity({ ...activity, occurredAt: "2026-12-12T23:59:00.000Z" });
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.stored()?.lastActivityAt, activity.occurredAt);
});

test("rejects malformed identifiers and timestamps", async () => {
  const fake = fakeClient();
  const tracker = new DynamoDbRecordActivityTracker(fake.client, "mis-table");
  await assert.rejects(tracker.recordActivity({ ...activity, tenantId: "" }), /tenantId/);
  await assert.rejects(tracker.recordActivity({ ...activity, occurredAt: "not-a-date" }), /valid timestamp/);
});


test("millisecond precision prevents same-second activity from moving backwards", async () => {
  const fake = fakeClient();
  const tracker = new DynamoDbRecordActivityTracker(fake.client, "mis-table");
  await tracker.recordActivity({ ...activity, occurredAt: "2026-12-13T00:00:00.900Z" });
  await tracker.recordActivity({ ...activity, occurredAt: "2026-12-13T00:00:00.100Z" });
  assert.equal(fake.stored()?.lastActivityAt, "2026-12-13T00:00:00.900Z");
});


test("backfill activity write transaction checks suspended tenant version atomically", async () => {
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      commands.push({ name: command.constructor.name, input: command.input });
      return {};
    },
  };
  const tracker = new DynamoDbRecordActivityTracker(client as unknown as DynamoDBDocumentClient, "mis-table");
  await tracker.recordActivityForSuspendedTenant(activity, 7);
  assert.equal(commands[0]?.name, "TransactWriteCommand");
  const items = commands[0]?.input.TransactItems as Array<Record<string, unknown>>;
  assert.equal(items.length, 2);
  const condition = items[0]?.ConditionCheck as Record<string, unknown>;
  assert.equal(condition.ConditionExpression, "#status = :suspended AND #version = :tenantVersion");
  assert.equal(
    (condition.ExpressionAttributeValues as Record<string, unknown>)[":tenantVersion"],
    7,
  );
  const update = items[1]?.Update as Record<string, unknown>;
  assert.match(String(update.ConditionExpression), /lastActivityAtEpochMs/);
});

test("backfill transaction fails if tenant state or metadata version changed", async () => {
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      if (command.constructor.name === "TransactWriteCommand") {
        const error = new Error("transaction cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      const key = command.input.Key as Record<string, unknown>;
      if (key.SK === "METADATA") return { Item: { status: "ACTIVE", version: 8 } };
      return { Item: undefined };
    },
  };
  const tracker = new DynamoDbRecordActivityTracker(client as unknown as DynamoDBDocumentClient, "mis-table");
  await assert.rejects(
    tracker.recordActivityForSuspendedTenant(activity, 7),
    /Tenant status or version changed/,
  );
});
