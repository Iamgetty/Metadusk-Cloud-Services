import { createHash } from "node:crypto";
import type { AuthenticatedTenantContext } from "./types.js";
import {
  RestoreOperationConflictError,
  type RestoreOperation,
  type RestoreStorageClass,
  type DynamoDbStorageRestoreLedger,
} from "./storage-restore-ledger.js";
import { assertOpaqueId } from "./validation.js";

export interface ArchivedRecordManifest {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly recordVersion: number;
  readonly archiveRef: string;
  readonly transitionId: string;
  readonly digest: string;
  readonly storageClass:
    | RestoreStorageClass
    | "S3_GLACIER_INSTANT_RETRIEVAL";
  readonly state: "ARCHIVE_PENDING_CLEANUP" | "ARCHIVED" | "RESTORING" | "AVAILABLE" | "REHYDRATED";
  readonly restoreAvailableUntil?: number;
}

export interface ArchiveManifestRepository {
  get(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<ArchivedRecordManifest | null>;
}

export interface RestoreOperationView {
  readonly restoreId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly recordVersion: number;
  readonly storageClass: RestoreStorageClass;
  readonly status: RestoreOperation["status"];
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly availableUntil?: number;
}

export class RestoreNotFoundError extends Error {
  constructor() {
    super("Archived record or restore operation not found.");
    this.name = "RestoreNotFoundError";
  }
}

export class RestoreNotRequiredError extends Error {
  constructor() {
    super("This archive storage class supports direct retrieval and does not require an asynchronous restore.");
    this.name = "RestoreNotRequiredError";
  }
}

/**
 * Customer-facing restore domain service. Tenant identity is always derived
 * from authenticated context; opaque archive references never leave the
 * internal service boundary.
 */
export class StorageRestoreService {
  constructor(
    private readonly manifests: ArchiveManifestRepository,
    private readonly ledger: Pick<DynamoDbStorageRestoreLedger, "create" | "get">,
  ) {}

  async requestRestore(
    context: AuthenticatedTenantContext,
    input: {
      readonly identityId: string;
      readonly recordId: string;
      readonly requestId: string;
      readonly restoreDays: number;
    },
  ): Promise<RestoreOperationView> {
    const tenantId = this.requireReadContext(context);
    assertOpaqueId(input.identityId, "identityId");
    assertOpaqueId(input.recordId, "recordId");
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(input.requestId)) {
      throw new Error("A valid requestId is required for restore idempotency.");
    }
    if (!Number.isSafeInteger(input.restoreDays) || input.restoreDays < 1 || input.restoreDays > 30) {
      throw new Error("restoreDays must be an integer between 1 and 30.");
    }

    const restoreId = "restore_" + createHash("sha256")
      .update(tenantId + "\u0000" + input.requestId, "utf8")
      .digest("hex")
      .slice(0, 32);
    const existing = await this.ledger.get(tenantId, restoreId);
    if (existing) {
      if (existing.identityId !== input.identityId ||
          existing.recordId !== input.recordId ||
          existing.requestId !== input.requestId ||
          existing.restoreDays !== input.restoreDays) {
        throw new RestoreOperationConflictError("Request ID was already used for a different restore operation.");
      }
      return this.toView(existing);
    }

    const manifest = await this.manifests.get({
      tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
    });
    if (!manifest || manifest.tenantId !== tenantId ||
        manifest.identityId !== input.identityId ||
        manifest.recordId !== input.recordId) {
      throw new RestoreNotFoundError();
    }
    if (manifest.storageClass === "S3_GLACIER_INSTANT_RETRIEVAL") {
      throw new RestoreNotRequiredError();
    }
    if (manifest.state !== "ARCHIVED" && manifest.state !== "ARCHIVE_PENDING_CLEANUP" && manifest.state !== "AVAILABLE") {
      throw new Error("Restore can only be requested for a fully archived record.");
    }

    const operation = await this.ledger.create({
      tenantId,
      restoreId,
      identityId: input.identityId,
      recordId: input.recordId,
      recordVersion: manifest.recordVersion,
      archiveRef: manifest.archiveRef,
      transitionId: manifest.transitionId,
      digest: manifest.digest,
      storageClass: manifest.storageClass,
      requestedBy: context.subjectId,
      requestId: input.requestId,
      restoreDays: input.restoreDays,
    });
    return this.toView(operation);
  }

  async getRestoreStatus(
    context: AuthenticatedTenantContext,
    restoreId: string,
  ): Promise<RestoreOperationView> {
    const tenantId = this.requireReadContext(context);
    assertOpaqueId(restoreId, "restoreId");
    const operation = await this.ledger.get(tenantId, restoreId);
    if (!operation || operation.tenantId !== tenantId) throw new RestoreNotFoundError();
    return this.toView(operation);
  }

  private requireReadContext(context: AuthenticatedTenantContext): string {
    if (!context?.tenantId || !context.subjectId ||
        !Array.isArray(context.scopes) || !context.scopes.includes("mis.records.read")) {
      throw new Error("MIS read scope is required.");
    }
    assertOpaqueId(context.tenantId, "tenantId");
    return context.tenantId;
  }

  private toView(operation: RestoreOperation): RestoreOperationView {
    return {
      restoreId: operation.restoreId,
      identityId: operation.identityId,
      recordId: operation.recordId,
      recordVersion: operation.recordVersion,
      storageClass: operation.storageClass,
      status: operation.status,
      requestedAt: operation.requestedAt,
      updatedAt: operation.updatedAt,
      ...(operation.availableUntil === undefined ? {} : { availableUntil: operation.availableUntil }),
    };
  }
}
