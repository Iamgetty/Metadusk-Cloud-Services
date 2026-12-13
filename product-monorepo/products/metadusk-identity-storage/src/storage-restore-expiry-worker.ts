import type { DynamoDbStorageRestoreLedger } from "./storage-restore-ledger.js";

export interface RestoreExpiryLedger {
  expireAvailable(input: { readonly tenantId: string; readonly restoreId: string }): Promise<boolean>;
}

export interface RestoreExpiryBatchResult {
  readonly inspected: number;
  readonly expired: number;
  readonly unchanged: number;
}

/**
 * Explicitly invoked MCS cleanup worker. It never enumerates tenants or restore
 * operations itself; MCS supplies a verified, bounded tenant/restore inventory.
 * S3 Glacier's temporary restored copy expires under the requested S3 restore
 * window; this worker expires the corresponding MIS customer-visible ledger.
 */
export class StorageRestoreExpiryWorker {
  constructor(private readonly ledger: RestoreExpiryLedger) {}

  async run(input: {
    readonly tenantId: string;
    readonly restoreIds: readonly string[];
  }): Promise<RestoreExpiryBatchResult> {
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(input.tenantId)) {
      throw new Error("A verified tenant ID is required.");
    }
    if (!Array.isArray(input.restoreIds) || input.restoreIds.length < 1 || input.restoreIds.length > 100 ||
        input.restoreIds.some((id) => !/^restore_[a-f0-9]{32}$/.test(id)) ||
        new Set(input.restoreIds).size !== input.restoreIds.length) {
      throw new Error("Restore expiry inventory must contain 1–100 unique valid restore IDs.");
    }
    let expired = 0;
    for (const restoreId of input.restoreIds) {
      if (await this.ledger.expireAvailable({ tenantId: input.tenantId, restoreId })) expired += 1;
    }
    return {
      inspected: input.restoreIds.length,
      expired,
      unchanged: input.restoreIds.length - expired,
    };
  }
}
