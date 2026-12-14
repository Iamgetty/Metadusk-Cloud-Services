import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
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

test("verifies archive destination then atomically removes source payload and marks manifest archived", async () => {
  const leaseId = Buffer.from(JSON.stringify({ tenantId, identityId, recordId, transitionId, expectedVersion: 3, destination }), "utf8").toString("base64url") + ".lease";
  const source = {
    PK: `TENANT#${tenantId}#IDENTITY#${identityId}`, SK: `RECORD#${recordId}`,
    entityType: "IDENTITY_RECORD", tenantId, identityId, recordId, version: 3,
    data: { displayName: "Source payload" }, storageState: "ARCHIVE_PENDING_CLEANUP",
    archiveRef: "mis/v1/a.json", archiveDigest: "a".repeat(64), archiveTransitionId: transitionId,
    archiveStorageClass: destination,
  };
  const manifest = {
    PK: `TENANT#${tenantId}`, SK: `LIFECYCLE_ARCHIVE#IDENTITY#${identityId}#RECORD#${recordId}`,
    entityType: "MIS_ARCHIVE_MANIFEST", tenantId, identityId, recordId, recordVersion: 3,
    archiveRef: source.archiveRef, digest: source.archiveDigest, transitionId,
    storageClass: destination, state: "ARCHIVE_PENDING_CLEANUP",
  };
  const lease = {
    PK: source.PK, SK: `LIFECYCLE_LEASE#RECORD#${recordId}`,
    leaseId, leaseUntil: 2_000_000_000, transitionId, expectedVersion: 3,
  };
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name, input = command.input;
      commands.push({ name, input });
      if (name === "GetCommand") {
        const key = input.Key as Record<string, unknown>;
        if (key.SK === lease.SK) return { Item: lease };
        if (key.SK === source.SK) return { Item: source };
        if (key.SK === manifest.SK) return { Item: manifest };
      }
      if (name === "TransactWriteCommand") return {};
      throw new Error("Unexpected command: " + name);
    },
  };
  const archive = {
    async writeDestination() { return { destinationRef: source.archiveRef }; },
    async readDestination() { return { digest: source.archiveDigest }; },
  };
  let preflightPointer: Record<string, unknown> | undefined;
  const repository = new DynamoDbStorageTransitionRepository(
    client as unknown as DynamoDBDocumentClient, "mis-table", archive as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
    { async verifyPendingArchivePointer(pointer) { preflightPointer = pointer; return true; } },
  );
  const result = await repository.deleteSourcePayload({ transitionId, leaseId, expectedVersion: 3 });
  assert.equal(result, "DELETED");
  assert.equal(preflightPointer?.storageState, "ARCHIVE_PENDING_CLEANUP");
  assert.equal(preflightPointer?.tenantId, tenantId);
  assert.equal(preflightPointer?.identityId, identityId);
  assert.equal(preflightPointer?.recordId, recordId);
  assert.equal(preflightPointer?.archiveRef, source.archiveRef);
  assert.equal(preflightPointer?.archiveDigest, source.archiveDigest);
  assert.equal(preflightPointer?.archiveTransitionId, transitionId);
  assert.equal(preflightPointer?.archiveStorageClass, destination);
  const transaction = commands.find((command) => command.name === "TransactWriteCommand");
  assert.ok(transaction);
  const items = transaction.input.TransactItems as Array<Record<string, unknown>>;
  assert.equal(items.length, 4);
  const sourceUpdate = items.find((item) => "Update" in item && String((item.Update as Record<string, unknown>).UpdateExpression).includes("REMOVE #data"));
  assert.ok(sourceUpdate);
  const sourceUpdateSpec = sourceUpdate.Update as Record<string, unknown>;
  assert.match(String(sourceUpdateSpec.ConditionExpression), /archiveRef = :archiveRef/);
  assert.match(String(sourceUpdateSpec.ConditionExpression), /archiveStorageClass = :storageClass/);
  const manifestUpdate = items.find((item) => "Update" in item && String((item.Update as Record<string, unknown>).UpdateExpression).includes("#state = :archived"))?.Update as Record<string, unknown> | undefined;
  assert.ok(manifestUpdate);
  assert.match(String(manifestUpdate.ConditionExpression), /archiveRef = :archiveRef/);
  assert.match(String(manifestUpdate.ConditionExpression), /storageClass = :storageClass/);
  assert.ok(items.some((item) => "Update" in item && String((item.Update as Record<string, unknown>).UpdateExpression).includes("archiveCleanedAt")));
});

test("reads an already-cleaned source as a transitioned archive pointer for crash recovery", async () => {
  const archived = {
    PK: `TENANT#${tenantId}#IDENTITY#${identityId}`, SK: `RECORD#${recordId}`,
    entityType: "IDENTITY_RECORD", tenantId, identityId, recordId, version: 3,
    storageState: "ARCHIVED", archiveRef: "mis/v1/a.json",
    archiveDigest: "a".repeat(64), archiveTransitionId: transitionId,
  };
  const client = {
    async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === "GetCommand") return { Item: archived };
      throw new Error("Unexpected command");
    },
  };
  const archive = { writeDestination: async () => ({ destinationRef: "ref" }), readDestination: async () => ({ digest: "a".repeat(64) }) };
  const repository = new DynamoDbStorageTransitionRepository(client as unknown as DynamoDBDocumentClient, "mis-table", archive as never);
  const source = await repository.readSource({ tenantId, identityId, recordId });
  assert.equal(source?.state, "TRANSITIONED");
  assert.equal(source?.digest, "a".repeat(64));
  assert.deepEqual(source?.record.data, {});
});

test("keeps source payload when archive-aware customer read capability is not configured", async () => {
  const fake = fakeClient();
  const archive = { writeDestination: async () => ({ destinationRef: "ref" }), readDestination: async () => ({ digest: "a".repeat(64) }) };
  const repository = new DynamoDbStorageTransitionRepository(fake.client, "mis-table", archive as never);
  const result = await repository.deleteSourcePayload({ transitionId, leaseId: "unused", expectedVersion: 3 });
  assert.equal(result, "RETAINED");
  assert.equal(fake.commands.length, 0);
});

test("retains source payload when customer archive pointer preflight cannot resolve the manifest", async () => {
  const leaseId = Buffer.from(JSON.stringify({ tenantId, identityId, recordId, transitionId, expectedVersion: 3, destination }), "utf8").toString("base64url") + ".lease";
  const source = {
    PK: `TENANT#${tenantId}#IDENTITY#${identityId}`, SK: `RECORD#${recordId}`,
    entityType: "IDENTITY_RECORD", tenantId, identityId, recordId, version: 3,
    data: { displayName: "Source payload" }, storageState: "ARCHIVE_PENDING_CLEANUP",
    archiveRef: "mis/v1/a.json", archiveDigest: "a".repeat(64), archiveTransitionId: transitionId,
    archiveStorageClass: destination,
  };
  const manifest = {
    PK: `TENANT#${tenantId}`, SK: `LIFECYCLE_ARCHIVE#IDENTITY#${identityId}#RECORD#${recordId}`,
    entityType: "MIS_ARCHIVE_MANIFEST", tenantId, identityId, recordId, recordVersion: 3,
    archiveRef: source.archiveRef, digest: source.archiveDigest, transitionId,
    storageClass: destination, state: "ARCHIVE_PENDING_CLEANUP",
  };
  const lease = { PK: source.PK, SK: `LIFECYCLE_LEASE#RECORD#${recordId}`, leaseId, leaseUntil: 2_000_000_000, transitionId, expectedVersion: 3 };
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name, input = command.input;
      commands.push({ name, input });
      if (name === "GetCommand") {
        const key = input.Key as Record<string, unknown>;
        if (key.SK === lease.SK) return { Item: lease };
        if (key.SK === source.SK) return { Item: source };
        if (key.SK === manifest.SK) return { Item: manifest };
      }
      if (name === "TransactWriteCommand") return {};
      throw new Error("Unexpected command: " + name);
    },
  };
  const archive = { async readDestination() { return { digest: source.archiveDigest }; }, async writeDestination() { return { destinationRef: source.archiveRef }; } };
  const repository = new DynamoDbStorageTransitionRepository(
    client as unknown as DynamoDBDocumentClient, "mis-table", archive as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
    { async verifyPendingArchivePointer() { return false; } },
  );
  await assert.rejects(
    repository.deleteSourcePayload({ transitionId, leaseId, expectedVersion: 3 }),
    /ARCHIVE_READ_PATH_PREFLIGHT_FAILED/,
  );
  assert.equal(commands.some((command) => command.name === "TransactWriteCommand"), false);
});

test("retains source payload when customer archive pointer preflight throws", async () => {
  const leaseId = Buffer.from(JSON.stringify({ tenantId, identityId, recordId, transitionId, expectedVersion: 3, destination }), "utf8").toString("base64url") + ".lease";
  const source = {
    PK: `TENANT#${tenantId}#IDENTITY#${identityId}`, SK: `RECORD#${recordId}`,
    entityType: "IDENTITY_RECORD", tenantId, identityId, recordId, version: 3,
    data: { displayName: "Source payload" }, storageState: "ARCHIVE_PENDING_CLEANUP",
    archiveRef: "mis/v1/a.json", archiveDigest: "a".repeat(64), archiveTransitionId: transitionId,
    archiveStorageClass: destination,
  };
  const manifest = {
    PK: `TENANT#${tenantId}`, SK: `LIFECYCLE_ARCHIVE#IDENTITY#${identityId}#RECORD#${recordId}`,
    entityType: "MIS_ARCHIVE_MANIFEST", tenantId, identityId, recordId, recordVersion: 3,
    archiveRef: source.archiveRef, digest: source.archiveDigest, transitionId,
    storageClass: destination, state: "ARCHIVE_PENDING_CLEANUP",
  };
  const lease = { PK: source.PK, SK: `LIFECYCLE_LEASE#RECORD#${recordId}`, leaseId, leaseUntil: 2_000_000_000, transitionId, expectedVersion: 3 };
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name, input = command.input;
      commands.push({ name, input });
      if (name === "GetCommand") {
        const key = input.Key as Record<string, unknown>;
        if (key.SK === lease.SK) return { Item: lease };
        if (key.SK === source.SK) return { Item: source };
        if (key.SK === manifest.SK) return { Item: manifest };
      }
      if (name === "TransactWriteCommand") return {};
      throw new Error("Unexpected command: " + name);
    },
  };
  const archive = { async readDestination() { return { digest: source.archiveDigest }; }, async writeDestination() { return { destinationRef: source.archiveRef }; } };
  const repository = new DynamoDbStorageTransitionRepository(
    client as unknown as DynamoDBDocumentClient, "mis-table", archive as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
    { async verifyPendingArchivePointer() { throw new Error("simulated manifest provider outage"); } },
  );
  await assert.rejects(
    repository.deleteSourcePayload({ transitionId, leaseId, expectedVersion: 3 }),
    /simulated manifest provider outage/,
  );
  assert.equal(commands.some((command) => command.name === "TransactWriteCommand"), false);
});


test("recovers idempotently when cleanup transaction commits but its response is lost", async () => {
  const leaseId = Buffer.from(JSON.stringify({ tenantId, identityId, recordId, transitionId, expectedVersion: 3, destination }), "utf8").toString("base64url") + ".lease";
  const sourceKey = {
    PK: `TENANT#${tenantId}#IDENTITY#${identityId}`,
    SK: `RECORD#${recordId}`,
  };
  const manifestKey = {
    PK: `TENANT#${tenantId}`,
    SK: `LIFECYCLE_ARCHIVE#IDENTITY#${identityId}#RECORD#${recordId}`,
  };
  const leaseKey = {
    PK: sourceKey.PK,
    SK: `LIFECYCLE_LEASE#RECORD#${recordId}`,
  };
  const source: Record<string, unknown> = {
    ...sourceKey, entityType: "IDENTITY_RECORD", tenantId, identityId, recordId,
    version: 3, data: { displayName: "Retained until commit" },
    storageState: "ARCHIVE_PENDING_CLEANUP",
    archiveRef: "mis/v1/a.json", archiveDigest: "a".repeat(64),
    archiveTransitionId: transitionId, archiveStorageClass: destination,
  };
  const manifest: Record<string, unknown> = {
    ...manifestKey, entityType: "MIS_ARCHIVE_MANIFEST", tenantId, identityId, recordId,
    recordVersion: 3, archiveRef: source.archiveRef, digest: source.archiveDigest,
    transitionId, storageClass: destination, state: "ARCHIVE_PENDING_CLEANUP",
  };
  const lease = {
    ...leaseKey, leaseId, leaseUntil: 2_000_000_000, transitionId, expectedVersion: 3,
  };
  let transactionCalls = 0;
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      if (name === "GetCommand") {
        const key = command.input.Key as Record<string, unknown>;
        if (key.SK === leaseKey.SK) return { Item: lease };
        if (key.SK === sourceKey.SK) return { Item: { ...source } };
        if (key.SK === manifestKey.SK) return { Item: { ...manifest } };
      }
      if (name === "TransactWriteCommand") {
        transactionCalls += 1;
        // Model DynamoDB committing all writes, then the client losing the response.
        source.storageState = "ARCHIVED";
        delete source.data;
        manifest.state = "ARCHIVED";
        throw new Error("simulated connection reset after committed transaction");
      }
      throw new Error("Unexpected DynamoDB command: " + name);
    },
  };
  const archive = {
    async readDestination() { return { digest: "a".repeat(64) }; },
    async writeDestination() { return { destinationRef: "mis/v1/a.json" }; },
  };
  const repository = new DynamoDbStorageTransitionRepository(
    client as unknown as DynamoDBDocumentClient,
    "mis-table",
    archive as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
    { async verifyPendingArchivePointer() { return true; } },
  );

  await assert.rejects(
    repository.deleteSourcePayload({ transitionId, leaseId, expectedVersion: 3 }),
    /connection reset after committed transaction/,
  );
  assert.equal(source.storageState, "ARCHIVED");
  assert.equal("data" in source, false);
  assert.equal(manifest.state, "ARCHIVED");

  // A retry resolves the committed source + manifest state instead of deleting again.
  const recovered = await repository.deleteSourcePayload({ transitionId, leaseId, expectedVersion: 3 });
  assert.equal(recovered, "DELETED");
  assert.equal(transactionCalls, 1);
  assert.equal("data" in source, false);
});


test("does not treat an archived source alone as successful transaction-cancel recovery", async () => {
  const leaseId = Buffer.from(JSON.stringify({ tenantId, identityId, recordId, transitionId, expectedVersion: 3, destination }), "utf8").toString("base64url") + ".lease";
  const sourceKey = {
    PK: `TENANT#${tenantId}#IDENTITY#${identityId}`,
    SK: `RECORD#${recordId}`,
  };
  const manifestKey = {
    PK: `TENANT#${tenantId}`,
    SK: `LIFECYCLE_ARCHIVE#IDENTITY#${identityId}#RECORD#${recordId}`,
  };
  const leaseKey = { PK: sourceKey.PK, SK: `LIFECYCLE_LEASE#RECORD#${recordId}` };
  const source: Record<string, unknown> = {
    ...sourceKey, entityType: "IDENTITY_RECORD", tenantId, identityId, recordId,
    version: 3, data: { displayName: "Pending source" },
    storageState: "ARCHIVE_PENDING_CLEANUP", archiveRef: "mis/v1/a.json",
    archiveDigest: "a".repeat(64), archiveTransitionId: transitionId,
    archiveStorageClass: destination,
  };
  const manifest: Record<string, unknown> = {
    ...manifestKey, entityType: "MIS_ARCHIVE_MANIFEST", tenantId, identityId, recordId,
    recordVersion: 3, archiveRef: source.archiveRef, digest: source.archiveDigest,
    transitionId, storageClass: destination, state: "ARCHIVE_PENDING_CLEANUP",
  };
  const lease = { ...leaseKey, leaseId, leaseUntil: 2_000_000_000, transitionId, expectedVersion: 3 };
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      if (command.constructor.name === "GetCommand") {
        const key = command.input.Key as Record<string, unknown>;
        if (key.SK === leaseKey.SK) return { Item: lease };
        if (key.SK === sourceKey.SK) return { Item: { ...source } };
        if (key.SK === manifestKey.SK) return { Item: { ...manifest } };
      }
      if (command.constructor.name === "TransactWriteCommand") {
        // Simulate a conflicting writer leaving an inconsistent observation.
        source.storageState = "ARCHIVED";
        delete source.data;
        const error = new Error("conditional transaction cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      throw new Error("Unexpected DynamoDB command: " + command.constructor.name);
    },
  };
  const archive = { async readDestination() { return { digest: "a".repeat(64) }; } };
  const repository = new DynamoDbStorageTransitionRepository(
    client as unknown as DynamoDBDocumentClient, "mis-table", archive as never,
    () => new Date("2026-12-13T00:00:00.000Z"),
    { async verifyPendingArchivePointer() { return true; } },
  );
  await assert.rejects(
    repository.deleteSourcePayload({ transitionId, leaseId, expectedVersion: 3 }),
    (error: unknown) => error instanceof Error && error.name === "TransactionCanceledException",
  );
});
