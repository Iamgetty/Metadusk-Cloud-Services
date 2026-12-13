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
