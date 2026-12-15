import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbArchiveManifestRepository } from "../src/storage-archive-manifest.js";

const input = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
};
const manifest = {
  entityType: "MIS_ARCHIVE_MANIFEST",
  ...input,
  recordVersion: 4,
  archiveRef: "opaque-internal-archive-reference",
  transitionId: "transition_00000001",
  digest: "a".repeat(64),
  storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  state: "ARCHIVED",
};

function repositoryFor(item: Record<string, unknown> | undefined) {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async send(command: { input: Record<string, unknown> }) {
      calls.push(command.input);
      return { Item: item };
    },
  };
  return {
    repository: new DynamoDbArchiveManifestRepository(client as unknown as DynamoDBDocumentClient, "mis-table"),
    calls,
  };
}

test("reads an archive manifest with strongly consistent tenant-scoped key", async () => {
  const h = repositoryFor(manifest);
  const result = await h.repository.get(input);
  assert.deepEqual(result, {
    ...input,
    recordVersion: 4,
    archiveRef: "opaque-internal-archive-reference",
    transitionId: "transition_00000001",
    digest: "a".repeat(64),
    storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    state: "ARCHIVED",
  });
  assert.equal(h.calls[0]?.ConsistentRead, true);
  assert.equal(
    (h.calls[0]?.Key as Record<string, unknown>).SK,
    "LIFECYCLE_ARCHIVE#IDENTITY#" + input.identityId + "#RECORD#" + input.recordId,
  );
});

test("returns null for missing, mismatched or malformed archive manifest", async () => {
  assert.equal(await repositoryFor(undefined).repository.get(input), null);
  assert.equal(await repositoryFor({ ...manifest, tenantId: "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }).repository.get(input), null);
  assert.equal(await repositoryFor({ ...manifest, recordVersion: 0 }).repository.get(input), null);
  assert.equal(await repositoryFor({ ...manifest, archiveRef: "" }).repository.get(input), null);
  assert.equal(await repositoryFor({ ...manifest, storageClass: "STANDARD" }).repository.get(input), null);
  assert.equal(await repositoryFor({ ...manifest, state: "ACTIVE" }).repository.get(input), null);
});


test("exposes a verified pending-cleanup manifest to the restore workflow", async () => {
  const h = repositoryFor({ ...manifest, state: "ARCHIVE_PENDING_CLEANUP" });
  assert.equal((await h.repository.get(input))?.state, "ARCHIVE_PENDING_CLEANUP");
});


test("restore availability transaction binds exact archived pointer and never shortens an existing restore", async () => {
  const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
  let command: TransactWriteCommand | undefined;
  const client = {
    async send(value: unknown) {
      assert.ok(value instanceof TransactWriteCommand);
      command = value;
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbArchiveManifestRepository(
    client,
    "mis-table",
    () => new Date("2026-12-13T00:00:00.000Z"),
  );
  await repository.markRestoreAvailable({
    ...input,
    recordVersion: 4,
    transitionId: manifest.transitionId,
    archiveRef: manifest.archiveRef,
    digest: manifest.digest,
    storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    restoreAvailableUntil: 1_800_000_000,
  });
  const items = command?.input.TransactItems ?? [];
  const source = items.find((item) => "ConditionCheck" in item)?.ConditionCheck;
  const archiveManifest = items.find((item) => "Update" in item)?.Update;
  assert.ok(source);
  assert.match(String(source.ConditionExpression), /storageState = :archived/);
  assert.match(String(source.ConditionExpression), /archiveRef = :archiveRef/);
  assert.match(String(source.ConditionExpression), /archiveDigest = :digest/);
  assert.match(String(source.ConditionExpression), /archiveStorageClass = :storageClass/);
  assert.ok(archiveManifest);
  assert.match(String(archiveManifest.ConditionExpression), /archiveRef = :archiveRef/);
  assert.match(String(archiveManifest.ConditionExpression), /digest = :digest/);
  assert.match(String(archiveManifest.ConditionExpression), /storageClass = :storageClass/);
  assert.doesNotMatch(String(archiveManifest.ConditionExpression), /:pending/);
  assert.match(String(archiveManifest.ConditionExpression), /restoreAvailableUntil <= :until/);
});
