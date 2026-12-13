import test from "node:test";
import assert from "node:assert/strict";
import type { S3Client } from "@aws-sdk/client-s3";
import { S3GlacierArchiveObjectStore } from "../src/s3-glacier-archive-store.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "../src/storage-transition.js";

const record: LifecycleRecord = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
  version: 3,
  schemaVersion: 1,
  data: { displayName: "Example", nested: { z: 1, a: true } },
};
const transitionId = "transition_00000001";

function fakeS3() {
  const objects = new Map<string, {
    body: Uint8Array;
    metadata: Record<string, string>;
    storageClass: string;
    checksum: string;
    serverSideEncryption: string;
    kmsKeyId: string;
    restore?: string;
  }>();
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      const input = command.input;
      calls.push({ name, input });
      const key = String(input.Key);
      const existing = objects.get(key);
      if (name === "PutObjectCommand") {
        if (existing) {
          const error = new Error("precondition failed");
          error.name = "PreconditionFailed";
          (error as Error & { $metadata: { httpStatusCode: number } }).$metadata = { httpStatusCode: 412 };
          throw error;
        }
        const body = new Uint8Array(input.Body as Uint8Array);
        const object = {
          body,
          metadata: input.Metadata as Record<string, string>,
          storageClass: String(input.StorageClass),
          checksum: String(input.ChecksumSHA256),
          serverSideEncryption: String(input.ServerSideEncryption),
          kmsKeyId: String(input.SSEKMSKeyId),
        };
        objects.set(key, object);
        return { ChecksumSHA256: object.checksum };
      }
      if (name === "HeadObjectCommand") {
        if (!existing) {
          const error = new Error("not found");
          error.name = "NotFound";
          throw error;
        }
        return {
          Metadata: existing.metadata,
          StorageClass: existing.storageClass,
          ChecksumSHA256: existing.checksum,
          ServerSideEncryption: existing.serverSideEncryption,
          SSEKMSKeyId: existing.kmsKeyId,
          ContentLength: existing.body.byteLength,
          Restore: existing.restore,
        };
      }
      if (name === "GetObjectCommand") {
        if (!existing) throw new Error("not found");
        return {
          Body: { async transformToByteArray() { return existing.body; } },
          ChecksumSHA256: existing.checksum,
          Metadata: existing.metadata,
          ServerSideEncryption: existing.serverSideEncryption,
          SSEKMSKeyId: existing.kmsKeyId,
        };
      }
      if (name === "RestoreObjectCommand") {
        if (!existing) throw new Error("not found");
        existing.restore = 'ongoing-request="true"';
        return {};
      }
      throw new Error("Unexpected S3 command: " + name);
    },
  };
  return {
    client: client as unknown as S3Client,
    calls,
    objects,
    setRestore(key: string, value: string) {
      const object = objects.get(key);
      if (object) object.restore = value;
    },
  };
}

test("writes encrypted Glacier object with tenant-hashed key and verifies by HeadObject checksum", async () => {
  const fake = fakeS3();
  const store = new S3GlacierArchiveObjectStore(fake.client, "mis-private-archive", "arn:aws:kms:eu-north-1:123456789012:key/example");
  const digest = lifecycleRecordDigest(record);
  const written = await store.writeDestination({
    transitionId,
    destination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    record,
    digest,
  });
  assert.ok(written.destinationRef.startsWith("mis/v1/"));
  assert.equal(written.destinationRef.includes(record.tenantId), false);
  assert.equal(written.destinationRef.includes(record.identityId), false);
  const put = fake.calls.find((call) => call.name === "PutObjectCommand")?.input;
  assert.equal(put?.ServerSideEncryption, "aws:kms");
  assert.equal(put?.StorageClass, "GLACIER");
  assert.equal(put?.IfNoneMatch, "*");
  const verified = await store.readDestination({
    tenantId: record.tenantId,
    identityId: record.identityId,
    recordId: record.recordId,
    recordVersion: record.version,
    transitionId,
    destination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  });
  assert.deepEqual(verified, { digest });
});

test("same transition is idempotent but conflicting archive content is rejected", async () => {
  const fake = fakeS3();
  const store = new S3GlacierArchiveObjectStore(fake.client, "mis-private-archive", "kms-key");
  const digest = lifecycleRecordDigest(record);
  const first = await store.writeDestination({
    transitionId, destination: "S3_GLACIER_DEEP_ARCHIVE", record, digest,
  });
  const second = await store.writeDestination({
    transitionId, destination: "S3_GLACIER_DEEP_ARCHIVE", record, digest,
  });
  assert.equal(second.destinationRef, first.destinationRef);
  await assert.rejects(store.writeDestination({
    transitionId,
    destination: "S3_GLACIER_DEEP_ARCHIVE",
    record: { ...record, data: { displayName: "Changed" } },
    digest: lifecycleRecordDigest({ ...record, data: { displayName: "Changed" } }),
  }), /different content/);
});

test("restored archive read verifies object checksum and tenant-bound record digest", async () => {
  const fake = fakeS3();
  const store = new S3GlacierArchiveObjectStore(fake.client, "mis-private-archive", "kms-key");
  const written = await store.writeDestination({
    transitionId, destination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    record, digest: lifecycleRecordDigest(record),
  });
  const restored = await store.readArchiveRecord({
    tenantId: record.tenantId,
    identityId: record.identityId,
    recordId: record.recordId,
    recordVersion: record.version,
    transitionId,
    archiveRef: written.destinationRef,
  });
  assert.deepEqual(restored, record);
  await assert.rejects(store.readArchiveRecord({
    tenantId: "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    identityId: record.identityId,
    recordId: record.recordId,
    recordVersion: record.version,
    transitionId,
    archiveRef: written.destinationRef,
  }), /does not match/);
});

test("requests Glacier restore once and reports asynchronous status", async () => {
  const fake = fakeS3();
  const store = new S3GlacierArchiveObjectStore(fake.client, "mis-private-archive", "kms-key");
  const written = await store.writeDestination({
    transitionId, destination: "S3_GLACIER_DEEP_ARCHIVE",
    record, digest: lifecycleRecordDigest(record),
  });
  assert.equal(await store.requestRestore({
    archiveRef: written.destinationRef,
    storageClass: "S3_GLACIER_DEEP_ARCHIVE",
    restoreDays: 3,
  }), "RESTORING");
  assert.equal(await store.requestRestore({
    archiveRef: written.destinationRef,
    storageClass: "S3_GLACIER_DEEP_ARCHIVE",
    restoreDays: 3,
  }), "RESTORING");
  assert.equal(fake.calls.filter((call) => call.name === "RestoreObjectCommand").length, 1);
  fake.setRestore(written.destinationRef, 'ongoing-request="false", expiry-date="Fri, 18 Dec 2026 00:00:00 GMT"');
  assert.equal(await store.getRestoreStatus(written.destinationRef, "S3_GLACIER_DEEP_ARCHIVE"), "AVAILABLE");
});

test("rejects invalid restore duration and mismatched storage class", async () => {
  const fake = fakeS3();
  const store = new S3GlacierArchiveObjectStore(fake.client, "mis-private-archive", "kms-key");
  const written = await store.writeDestination({
    transitionId, destination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    record, digest: lifecycleRecordDigest(record),
  });
  await assert.rejects(store.requestRestore({
    archiveRef: written.destinationRef,
    storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
    restoreDays: 31,
  }), /restoreDays/);
  await assert.rejects(store.getRestoreStatus(
    written.destinationRef,
    "S3_GLACIER_DEEP_ARCHIVE",
  ), /storage class/);
});


test("rejects malformed archive references and unsupported Deep Archive expedited tier", async () => {
  const fake = fakeS3();
  const store = new S3GlacierArchiveObjectStore(fake.client, "mis-private-archive", "kms-key");
  await assert.rejects(store.getRestoreStatus(
    "mis/v1/../unexpected.json",
    "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  ), /Archive reference is invalid/);
  const written = await store.writeDestination({
    transitionId,
    destination: "S3_GLACIER_DEEP_ARCHIVE",
    record,
    digest: lifecycleRecordDigest(record),
  });
  await assert.rejects(store.requestRestore({
    archiveRef: written.destinationRef,
    storageClass: "S3_GLACIER_DEEP_ARCHIVE",
    restoreDays: 3,
    tier: "Expedited",
  }), /not supported for Glacier Deep Archive/);
});
