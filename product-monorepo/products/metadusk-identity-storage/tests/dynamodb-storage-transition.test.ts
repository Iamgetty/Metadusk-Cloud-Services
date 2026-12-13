import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  ArchivePayloadCleanupBlockedError,
  DynamoDbStorageTransitionRepository,
} from "../src/dynamodb-storage-transition.js";
import type { StorageArchiveDestination } from "../src/storage-transition.js";

const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const identityId = "identity_0001";
const recordId = "record_0001";
const transitionId = "transition_00000001";
const destination: StorageArchiveDestination = "S3_GLACIER_FLEXIBLE_RETRIEVAL";

function fakeClient() {
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  let leaseItem: Record<string, unknown> | undefined;
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      const input = command.input;
      commands.push({ name, input });
      if (name === "UpdateCommand") {
        const values = input.ExpressionAttributeValues as Record<string, unknown>;
        leaseItem = {
          ...(input.Key as Record<string, unknown>),
          leaseId: values[":leaseId"],
          leaseUntil: values[":leaseUntil"],
          transitionId: values[":transitionId"],
          expectedVersion: values[":expectedVersion"],
        };
        return {};
      }
      if (name === "GetCommand") return { Item: leaseItem };
      if (name === "TransactWriteCommand") return {};
      if (name === "DeleteCommand") return {};
      throw new Error("Unexpected DynamoDB command: " + name);
    },
  };
  return { client: client as unknown as DynamoDBDocumentClient, commands, getLease: () => leaseItem };
}

test("acquires a durable lease containing source identity and destination", async () => {
  const fake = fakeClient();
  const archive = { writeDestination: async () => ({ destinationRef: "ref" }), readDestination: async () => ({ digest: "a".repeat(64) }) };
  const repository = new DynamoDbStorageTransitionRepository(fake.client, "mis-table", archive as never, () => new Date("2026-12-13T00:00:00.000Z"));
  const lease = await repository.acquireLease({ tenantId, identityId, recordId, expectedVersion: 3, transitionId, destination });
  assert.ok(lease);
  assert.equal(fake.getLease()?.expectedVersion, 3);
  assert.equal(fake.getLease()?.transitionId, transitionId);
  const decoded = JSON.parse(Buffer.from(String(lease.leaseId).split(".")[0] ?? "", "base64url").toString("utf8"));
  assert.equal(decoded.destination, destination);
  assert.equal(decoded.tenantId, tenantId);
});

test("commits source transition and archive manifest in one DynamoDB transaction", async () => {
  const fake = fakeClient();
  const archive = { writeDestination: async () => ({ destinationRef: "ref" }), readDestination: async () => ({ digest: "a".repeat(64) }) };
  const repository = new DynamoDbStorageTransitionRepository(fake.client, "mis-table", archive as never, () => new Date("2026-12-13T00:00:00.000Z"));
  const lease = await repository.acquireLease({ tenantId, identityId, recordId, expectedVersion: 3, transitionId, destination });
  assert.ok(lease);
  const result = await repository.markSourceTransitioned({
    transitionId, leaseId: lease.leaseId, expectedVersion: 3,
    destinationRef: "mis/v1/archive.json", digest: "a".repeat(64),
  });
  assert.equal(result, "COMMITTED");
  const transaction = fake.commands.find((command) => command.name === "TransactWriteCommand");
  assert.ok(transaction);
  const items = (transaction.input.TransactItems as Array<Record<string, unknown>>);
  assert.equal(items.length, 4);
  assert.ok(items.some((item) => "ConditionCheck" in item));
  const sourceUpdate = items.find((item) => "Update" in item)?.Update as Record<string, unknown>;
  assert.match(String(sourceUpdate.UpdateExpression), /storageState = :pending/);
  const manifest = items.find((item) => "Put" in item)?.Put as Record<string, unknown>;
  assert.equal((manifest.Item as Record<string, unknown>).state, "ARCHIVE_PENDING_CLEANUP");
  assert.equal((manifest.Item as Record<string, unknown>).storageClass, destination);
});

test("refuses source payload deletion until API archive-read routing is available", async () => {
  const fake = fakeClient();
  const archive = { writeDestination: async () => ({ destinationRef: "ref" }), readDestination: async () => ({ digest: "a".repeat(64) }) };
  const repository = new DynamoDbStorageTransitionRepository(fake.client, "mis-table", archive as never);
  await assert.rejects(
    repository.deleteSourcePayload({ transitionId, leaseId: "lease", expectedVersion: 3 }),
    ArchivePayloadCleanupBlockedError,
  );
  assert.equal(fake.commands.length, 0);
});
