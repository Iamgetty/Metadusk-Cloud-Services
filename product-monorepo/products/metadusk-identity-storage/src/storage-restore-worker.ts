import { randomUUID } from "node:crypto";
import type { S3GlacierArchiveObjectStore } from "./s3-glacier-archive-store.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "./storage-transition.js";
import type { DynamoDbStorageRestoreLedger, RestoreOperation } from "./storage-restore-ledger.js";

export interface RestoreAvailabilityRepository {
  markRestoreAvailable(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly recordVersion: number;
    readonly transitionId: string;
    readonly archiveRef: string;
    readonly digest: string;
    readonly storageClass: RestoreOperation["storageClass"];
    readonly restoreAvailableUntil: number;
  }): Promise<void>;
}

export interface RestoreWorkerOptions {
  readonly leaseSeconds?: number;
  readonly pollSeconds?: number;
  readonly retrySeconds?: number;
  readonly maxAttempts?: number;
  readonly now?: () => Date;
  readonly createLeaseId?: () => string;
}

export type RestoreWorkerResult =
  | { readonly status: "BUSY" }
  | { readonly status: "PENDING"; readonly retryAt: number }
  | { readonly status: "AVAILABLE"; readonly operation: RestoreOperation }
  | { readonly status: "RETRY" }
  | { readonly status: "FAILED" };

function stableErrorCode(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z0-9_]{1,80}$/.test(error.message)) return error.message.toUpperCase();
  return "RESTORE_WORKER_ERROR";
}

/**
 * Standalone, explicitly invoked Glacier restore worker. It never starts from
 * the public API process and never deletes or rewrites the retained hot source.
 */
export class StorageRestoreWorker {
  private readonly options: Required<RestoreWorkerOptions>;

  constructor(
    private readonly ledger: Pick<DynamoDbStorageRestoreLedger, "claim" | "releasePending" | "releaseForRetry" | "markAvailable">,
    private readonly archive: Pick<S3GlacierArchiveObjectStore, "requestRestore" | "getRestoreStatus" | "readArchiveRecord">,
    private readonly manifests: RestoreAvailabilityRepository,
    options: RestoreWorkerOptions = {},
  ) {
    this.options = {
      leaseSeconds: options.leaseSeconds ?? 120,
      pollSeconds: options.pollSeconds ?? 300,
      retrySeconds: options.retrySeconds ?? 60,
      maxAttempts: options.maxAttempts ?? 12,
      now: options.now ?? (() => new Date()),
      createLeaseId: options.createLeaseId ?? (() => randomUUID()),
    };
    if (!Number.isSafeInteger(this.options.leaseSeconds) || this.options.leaseSeconds < 1 || this.options.leaseSeconds > 3600 ||
        !Number.isSafeInteger(this.options.pollSeconds) || this.options.pollSeconds < 5 ||
        !Number.isSafeInteger(this.options.retrySeconds) || this.options.retrySeconds < 1 ||
        !Number.isSafeInteger(this.options.maxAttempts) || this.options.maxAttempts < 1 || this.options.maxAttempts > 50) {
      throw new Error("Restore worker configuration is invalid.");
    }
  }

  async run(input: { readonly tenantId: string; readonly restoreId: string }): Promise<RestoreWorkerResult> {
    const claim = await this.ledger.claim({
      ...input,
      leaseId: this.options.createLeaseId(),
      leaseSeconds: this.options.leaseSeconds,
    });
    if (!claim) return { status: "BUSY" };
    const operation = claim.operation;
    const lease = { ...input, leaseId: claim.leaseId };
    try {
      const restoreStatus = await this.archive.requestRestore({
        archiveRef: operation.archiveRef,
        storageClass: operation.storageClass,
        restoreDays: operation.restoreDays,
      });
      if (restoreStatus !== "AVAILABLE") {
        const retryAt = Math.floor(this.options.now().getTime() / 1000) + this.options.pollSeconds;
        await this.ledger.releasePending({ ...lease, retryAt });
        return { status: "PENDING", retryAt };
      }

      const restored = await this.archive.readArchiveRecord({
        tenantId: operation.tenantId,
        identityId: operation.identityId,
        recordId: operation.recordId,
        recordVersion: operation.recordVersion,
        transitionId: operation.transitionId,
        archiveRef: operation.archiveRef,
      });
      this.assertRestoredRecord(operation, restored);

      const nowEpoch = Math.floor(this.options.now().getTime() / 1000);
      const availableUntil = nowEpoch + operation.restoreDays * 86_400;
      await this.manifests.markRestoreAvailable({
        tenantId: operation.tenantId,
        identityId: operation.identityId,
        recordId: operation.recordId,
        recordVersion: operation.recordVersion,
        transitionId: operation.transitionId,
        archiveRef: operation.archiveRef,
        digest: operation.digest,
        storageClass: operation.storageClass,
        restoreAvailableUntil: availableUntil,
      });
      const available = await this.ledger.markAvailable({
        ...lease,
        availableDays: operation.restoreDays,
      });
      return { status: "AVAILABLE", operation: available };
    } catch (error) {
      const outcome = await this.ledger.releaseForRetry({
        ...lease,
        retryAt: Math.floor(this.options.now().getTime() / 1000) + this.options.retrySeconds,
        lastErrorCode: stableErrorCode(error),
        maxAttempts: this.options.maxAttempts,
      });
      return { status: outcome === "FAILED" ? "FAILED" : "RETRY" };
    }
  }

  private assertRestoredRecord(operation: RestoreOperation, record: LifecycleRecord): void {
    if (record.tenantId !== operation.tenantId ||
        record.identityId !== operation.identityId ||
        record.recordId !== operation.recordId ||
        record.version !== operation.recordVersion ||
        lifecycleRecordDigest(record) !== operation.digest) {
      throw new Error("RESTORE_INTEGRITY_MISMATCH");
    }
  }
}
