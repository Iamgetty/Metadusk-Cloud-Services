import test from "node:test";
import assert from "node:assert/strict";
import {
  StorageRestoreService,
  RestoreNotFoundError,
  RestoreNotRequiredError,
  type ArchiveManifestRepository,
  type ArchivedRecordManifest,
} from "../src/storage-restore-service.js";
import type { AuthenticatedTenantContext } from "../src/types.js";
import {
  RestoreOperationConflictError,
  type RestoreOperation,
  type RestoreOperationInput,
} from "../src/storage-restore-ledger.js";

const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const context: AuthenticatedTenantContext = {
  tenantId,
  subjectId: "client_app_01",
  scopes: ["mis.records.read"],
};
const manifest: ArchivedRecordManifest = {
  tenantId,
  identityId: "identity_0001",
  recordId: "record_0001",
  recordVersion: 4,
  archiveRef: "internal-opaque-archive-reference",
  transitionId: "transition_00000001",
  digest: "a".repeat(64),
  storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
  state: "ARCHIVED",
};

function harness(initialManifest: ArchivedRecordManifest | null = manifest) {
  let currentManifest = initialManifest;
  const operations = new Map<string, RestoreOperation>();
  const creates: RestoreOperationInput[] = [];
  const manifests: ArchiveManifestRepository = {
    async get() { return currentManifest; },
  };
  const ledger = {
    async create(input: RestoreOperationInput) {
      creates.push(input);
      const existing = operations.get(input.tenantId + "|" + input.restoreId);
      if (existing) {
        if (existing.requestId !== input.requestId ||
            existing.recordVersion !== input.recordVersion ||
            existing.restoreDays !== input.restoreDays) {
          throw new Error("restore id conflict");
        }
        return existing;
      }
      const operation: RestoreOperation = {
        ...input,
        status: "REQUESTED",
        attempts: 0,
        requestedAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
      };
      operations.set(input.tenantId + "|" + input.restoreId, operation);
      return operation;
    },
    async get(tenant: string, restoreId: string) {
      return operations.get(tenant + "|" + restoreId) ?? null;
    },
  };
  return {
    service: new StorageRestoreService(manifests, ledger),
    operations,
    creates,
    setManifest(value: ArchivedRecordManifest | null) { currentManifest = value; },
  };
}

test("requests restore using verified tenant context and returns no archive reference", async () => {
  const h = harness();
  const result = await h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000001",
    restoreDays: 3,
  });
  assert.equal(result.status, "REQUESTED");
  assert.equal(result.recordVersion, manifest.recordVersion);
  assert.equal("archiveRef" in result, false);
  assert.ok(result.restoreId.startsWith("restore_"));
  assert.equal(h.creates[0]?.tenantId, tenantId);
  assert.equal(h.creates[0]?.requestedBy, context.subjectId);
});

test("repeated request remains idempotent after manifest enters RESTORING state", async () => {
  const h = harness();
  const request = {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000002",
    restoreDays: 3,
  };
  const first = await h.service.requestRestore(context, request);
  h.setManifest({ ...manifest, state: "RESTORING" });
  const second = await h.service.requestRestore(context, request);
  assert.equal(second.restoreId, first.restoreId);
  assert.equal(h.creates.length, 1);
});

test("does not expose records across tenants or unknown archive manifests", async () => {
  const missing = harness(null);
  await assert.rejects(missing.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000003",
    restoreDays: 3,
  }), RestoreNotFoundError);

  const foreign = harness({ ...manifest, tenantId: "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
  await assert.rejects(foreign.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000004",
    restoreDays: 3,
  }), RestoreNotFoundError);
});

test("Glacier Instant Retrieval does not create an asynchronous restore", async () => {
  const h = harness({ ...manifest, storageClass: "S3_GLACIER_INSTANT_RETRIEVAL" });
  await assert.rejects(h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000005",
    restoreDays: 3,
  }), RestoreNotRequiredError);
  assert.equal(h.creates.length, 0);
});

test("rejects records that are not fully archived and invalid request parameters", async () => {
  const h = harness({ ...manifest, state: "RESTORING" });
  await assert.rejects(h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000006",
    restoreDays: 3,
  }), /fully archived/);
  await assert.rejects(h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "short",
    restoreDays: 3,
  }), /requestId/);
  await assert.rejects(h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000007",
    restoreDays: 31,
  }), /restoreDays/);
});

test("restore status is tenant-scoped and requires read scope", async () => {
  const h = harness();
  const created = await h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000008",
    restoreDays: 3,
  });
  assert.equal((await h.service.getRestoreStatus(context, created.restoreId)).status, "REQUESTED");
  await assert.rejects(
    h.service.getRestoreStatus({ ...context, scopes: ["mis.records.write"] }, created.restoreId),
    /read scope/i,
  );
  await assert.rejects(
    h.service.getRestoreStatus({ ...context, tenantId: "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, created.restoreId),
    RestoreNotFoundError,
  );
});


test("rejects reuse of a tenant request ID for a different record or restore duration", async () => {
  const h = harness();
  const original = {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_00000009",
    restoreDays: 3,
  };
  await h.service.requestRestore(context, original);
  await assert.rejects(
    h.service.requestRestore(context, { ...original, recordId: "record_0002" }),
    RestoreOperationConflictError,
  );
  await assert.rejects(
    h.service.requestRestore(context, { ...original, restoreDays: 5 }),
    RestoreOperationConflictError,
  );
});

test("does not start a customer restore while archive source cleanup is still pending", async () => {
  const h = harness({ ...manifest, state: "ARCHIVE_PENDING_CLEANUP" });
  await assert.rejects(h.service.requestRestore(context, {
    identityId: manifest.identityId,
    recordId: manifest.recordId,
    requestId: "request_pending_cleanup_01",
    restoreDays: 3,
  }), /fully archived/);
  assert.equal(h.creates.length, 0);
});
