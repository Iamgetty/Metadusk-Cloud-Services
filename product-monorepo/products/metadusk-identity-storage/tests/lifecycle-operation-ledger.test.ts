import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbLifecycleOperationLedger,
  LifecycleOperationConflictError,
  type LifecycleOperation,
  type LifecycleOperationInput,
} from "../src/lifecycle-operation-ledger.js";

const baseInput: LifecycleOperationInput = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  transitionId: "transition_00000001",
  identityId: "identity_0001",
  recordId: "record_0001",
  expectedVersion: 3,
  destination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
};

function fakeClient() {
  let item: Record<string, unknown> | null = null;
  let now = new Date("2026-12-13T00:00:00.000Z");
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      const input = command.input;
      commands.push({ name, input });
      if (name === "PutCommand") {
        if (item) {
          const error = new Error("conditional check failed");
          error.name = "ConditionalCheckFailedException";
          throw error;
        }
        item = structuredClone(input.Item as Record<string, unknown>);
        return {};
      }
      if (name === "GetCommand") {
        return { Item: item ? structuredClone(item) : undefined };
      }
      if (name === "UpdateCommand") {
        if (!item) {
          const error = new Error("conditional check failed");
          error.name = "ConditionalCheckFailedException";
          throw error;
        }
        const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
        const expression = String(input.UpdateExpression);
        const condition = String(input.ConditionExpression);
        if (condition.includes("attribute_not_exists(leaseUntil)") || condition.includes("leaseUntil <= :now")) {
          const leaseUntil = item.leaseUntil;
          const stage = item.stage;
          const allowed = stage !== "COMPLETED" &&
            (leaseUntil === undefined || Number(leaseUntil) <= Number(values[":now"]));
          if (!allowed) {
            const error = new Error("conditional check failed");
            error.name = "ConditionalCheckFailedException";
            throw error;
          }
          item.leaseId = values[":leaseId"];
          item.leaseUntil = values[":leaseUntil"];
          item.updatedAt = values[":updatedAt"];
          item.attempts = Number(item.attempts) + 1;
        } else if (condition.includes("#stage = :expected")) {
          if (item.stage !== values[":expected"] || item.leaseId !== values[":leaseId"] ||
              Number(item.leaseUntil) <= Number(values[":now"])) {
            const error = new Error("conditional check failed");
            error.name = "ConditionalCheckFailedException";
            throw error;
          }
          item.stage = values[":next"];
          item.updatedAt = values[":updatedAt"];
          if (expression.includes("#digest = :digest")) item.digest = values[":digest"];
          if (expression.includes("#destinationRef = :destinationRef")) item.destinationRef = values[":destinationRef"];
        } else if (condition === "leaseId = :leaseId") {
          if (item.leaseId !== values[":leaseId"]) {
            const error = new Error("conditional check failed");
            error.name = "ConditionalCheckFailedException";
            throw error;
          }
          delete item.leaseId;
          delete item.leaseUntil;
          item.updatedAt = values[":updatedAt"];
          if (values[":lastErrorCode"] !== undefined) item.lastErrorCode = values[":lastErrorCode"];
        } else {
          throw new Error("Unexpected update condition: " + condition);
        }
        return { Attributes: structuredClone(item) };
      }
      throw new Error("Unexpected command: " + name);
    },
  };
  return {
    client: client as unknown as DynamoDBDocumentClient,
    commands,
    setNow(value: string) { now = new Date(value); },
    now: () => now,
    getItem: () => item,
  };
}

test("creates a tenant-partitioned operation without storing identity payloads", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  const result = await ledger.create(baseInput);
  assert.equal(result.stage, "REQUESTED");
  assert.equal(result.attempts, 0);
  assert.equal(fake.getItem()?.PK, "TENANT#" + baseInput.tenantId);
  assert.equal(fake.getItem()?.SK, "LIFECYCLE#TRANSITION#" + baseInput.transitionId);
  assert.equal(fake.getItem()?.entityType, "MIS_LIFECYCLE_OPERATION");
  assert.equal("data" in (fake.getItem() ?? {}), false);
});

test("repeated create is idempotent for the same immutable operation", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  const first = await ledger.create(baseInput);
  const second = await ledger.create(baseInput);
  assert.deepEqual(second, first);
});

test("reusing a transition ID for a different operation is rejected", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  await assert.rejects(
    ledger.create({ ...baseInput, recordId: "record_0002" }),
    LifecycleOperationConflictError,
  );
});

test("claim grants a lease and increments attempts; a competing worker is rejected", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  const claimed = await ledger.claim({
    tenantId: baseInput.tenantId,
    transitionId: baseInput.transitionId,
    leaseId: "lease_worker_1",
    leaseSeconds: 60,
  });
  assert.ok(claimed);
  assert.equal(claimed.operation.attempts, 1);
  const competing = await ledger.claim({
    tenantId: baseInput.tenantId,
    transitionId: baseInput.transitionId,
    leaseId: "lease_worker_2",
    leaseSeconds: 60,
  });
  assert.equal(competing, null);
});

test("expired lease can be recovered without losing the operation checkpoint", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_old", leaseSeconds: 5,
  });
  fake.setNow("2026-12-13T00:00:06.000Z");
  const recovered = await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_new", leaseSeconds: 30,
  });
  assert.ok(recovered);
  assert.equal(recovered.operation.attempts, 2);
  assert.equal(recovered.operation.leaseId, "lease_new");
});

test("stage advancement requires current stage, live lease and valid sequence", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", leaseSeconds: 60,
  });
  const copying = await ledger.advance({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", expectedStage: "REQUESTED", nextStage: "COPYING",
  });
  assert.equal(copying.stage, "COPYING");
  await assert.rejects(ledger.advance({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", expectedStage: "REQUESTED", nextStage: "DESTINATION_VERIFIED",
  }), /Invalid lifecycle operation stage transition/);
});

test("wrong lease cannot advance or release an operation", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_owner", leaseSeconds: 60,
  });
  await assert.rejects(ledger.advance({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_intruder", expectedStage: "REQUESTED", nextStage: "COPYING",
  }), LifecycleOperationConflictError);
  await assert.rejects(ledger.release({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_intruder",
  }), LifecycleOperationConflictError);
});

test("release preserves stage checkpoint and records bounded error code", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", leaseSeconds: 60,
  });
  await ledger.advance({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", expectedStage: "REQUESTED", nextStage: "COPYING",
  });
  await ledger.release({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", lastErrorCode: "DESTINATION_UNAVAILABLE",
  });
  const operation = await ledger.get(baseInput.tenantId, baseInput.transitionId);
  assert.equal(operation?.stage, "COPYING");
  assert.equal(operation?.leaseId, undefined);
  assert.equal(operation?.lastErrorCode, "DESTINATION_UNAVAILABLE");
});

test("completed operations cannot be claimed again", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await ledger.create(baseInput);
  await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_worker", leaseSeconds: 60,
  });
  const stages: Array<[LifecycleOperation["stage"], LifecycleOperation["stage"]]> = [
    ["REQUESTED", "COPYING"],
    ["COPYING", "DESTINATION_VERIFIED"],
    ["DESTINATION_VERIFIED", "SOURCE_COMMITTED"],
    ["SOURCE_COMMITTED", "COMPLETED"],
  ];
  for (const [expectedStage, nextStage] of stages) {
    await ledger.advance({
      tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
      leaseId: "lease_worker", expectedStage, nextStage,
    });
  }
  const claim = await ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease_second", leaseSeconds: 60,
  });
  assert.equal(claim, null);
});

test("validates lease bounds and required identifiers", async () => {
  const fake = fakeClient();
  const ledger = new DynamoDbLifecycleOperationLedger(fake.client, "mis-table", fake.now);
  await assert.rejects(ledger.create({ ...baseInput, expectedVersion: 0 }), /expectedVersion/);
  await assert.rejects(ledger.claim({
    tenantId: baseInput.tenantId, transitionId: baseInput.transitionId,
    leaseId: "lease", leaseSeconds: 0,
  }), /leaseSeconds/);
});
