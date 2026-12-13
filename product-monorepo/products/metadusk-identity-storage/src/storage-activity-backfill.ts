import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { StorageLifecycleCandidate } from "./storage-lifecycle.js";
import type { VerifiedLifecycleIdentityInventory } from "./storage-lifecycle-inventory.js";
import type { RecordActivityInput, SuspendedTenantRecordActivityTracker } from "./record-activity.js";
import { assertOpaqueId } from "./validation.js";

export interface LifecycleCandidateLoader {
  load(input: VerifiedLifecycleIdentityInventory): Promise<StorageLifecycleCandidate[]>;
}

export interface TenantLifecycleMetadata {
  readonly status: string;
  readonly version: number;
}

export interface TenantLifecycleStatusReader {
  getTenantMetadata(tenantId: string): Promise<TenantLifecycleMetadata | null>;
}

export interface VerifiedActivityBaseline {
  readonly identityId: string;
  readonly recordId: string;
  readonly lastActivityAt: string;
}

export interface StorageActivityBackfillInput extends VerifiedLifecycleIdentityInventory {
  readonly activityBaselineVerified: true;
  readonly activityBaselines: readonly VerifiedActivityBaseline[];
  readonly mode: "DRY_RUN" | "APPLY";
}

export interface StorageActivityBackfillResult {
  readonly mode: "DRY_RUN" | "APPLY";
  readonly recordsReviewed: number;
  readonly markersMissing: number;
  readonly markersToUpdate: number;
  readonly markersAlreadyNewer: number;
  readonly markersWritten: number;
}

function recordKey(identityId: string, recordId: string): string {
  return identityId + "\u0000" + recordId;
}

export class DynamoDbTenantLifecycleStatusReader implements TenantLifecycleStatusReader {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async getTenantMetadata(tenantId: string): Promise<TenantLifecycleMetadata | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: "TENANT#" + tenantId, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (typeof result.Item?.status !== "string" || !Number.isSafeInteger(result.Item?.version)) return null;
    return { status: result.Item.status, version: Number(result.Item.version) };
  }
}

/**
 * Seeds missing historical activity markers only from a complete MCS-verified
 * baseline while the tenant is suspended. Writes are monotonic and idempotent.
 */
export class StorageActivityBackfillService {
  constructor(
    private readonly candidateLoader: LifecycleCandidateLoader,
    private readonly tenantStatusReader: TenantLifecycleStatusReader,
    private readonly activityTracker: SuspendedTenantRecordActivityTracker,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async run(input: StorageActivityBackfillInput): Promise<StorageActivityBackfillResult> {
    if (input.identityInventoryVerified !== true || input.activityBaselineVerified !== true) {
      throw new Error("MCS verification is required for both identity inventory and activity baseline.");
    }
    assertOpaqueId(input.tenantId, "tenantId");
    if (!Array.isArray(input.identityIds) || input.identityIds.length === 0 ||
        new Set(input.identityIds).size !== input.identityIds.length) {
      throw new Error("A non-empty, duplicate-free identity inventory is required.");
    }
    for (const identityId of input.identityIds) assertOpaqueId(identityId, "identityId");
    if (input.mode !== "DRY_RUN" && input.mode !== "APPLY") throw new Error("mode must be DRY_RUN or APPLY.");

    const tenantMetadata = await this.tenantStatusReader.getTenantMetadata(input.tenantId);
    if (tenantMetadata?.status !== "SUSPENDED" ||
        !Number.isSafeInteger(tenantMetadata.version) || tenantMetadata.version < 1) {
      throw new Error("Activity baseline backfill requires a versioned SUSPENDED tenant.");
    }

    const inventory = await this.candidateLoader.load({
      tenantId: input.tenantId,
      identityIds: input.identityIds,
      identityInventoryVerified: true,
    });
    const candidates = new Map<string, StorageLifecycleCandidate>();
    for (const candidate of inventory) {
      if (candidate.tenantId !== input.tenantId || !input.identityIds.includes(candidate.identityId)) {
        throw new Error("Lifecycle candidate is outside the verified tenant identity inventory.");
      }
      const key = recordKey(candidate.identityId, candidate.recordId);
      if (candidates.has(key)) throw new Error("Lifecycle inventory contains duplicate records.");
      candidates.set(key, candidate);
    }

    const baselines = new Map<string, VerifiedActivityBaseline>();
    const nowMs = this.now().getTime();
    if (!Number.isFinite(nowMs)) throw new Error("Backfill clock must be valid.");
    for (const baseline of input.activityBaselines) {
      assertOpaqueId(baseline.identityId, "identityId");
      assertOpaqueId(baseline.recordId, "recordId");
      if (!input.identityIds.includes(baseline.identityId)) {
        throw new Error("Activity baseline contains an identity outside the verified inventory.");
      }
      const timestamp = Date.parse(baseline.lastActivityAt);
      if (!Number.isFinite(timestamp) || timestamp > nowMs) {
        throw new Error("Activity baseline contains an invalid or future timestamp.");
      }
      const key = recordKey(baseline.identityId, baseline.recordId);
      if (baselines.has(key)) throw new Error("Activity baseline contains duplicate records.");
      if (!candidates.has(key)) throw new Error("Activity baseline references a record absent from the verified inventory.");
      baselines.set(key, baseline);
    }

    if (baselines.size !== candidates.size) {
      throw new Error("Activity baseline must contain exactly one verified entry for every inventoried record.");
    }

    const writes: RecordActivityInput[] = [];
    let markersMissing = 0;
    let markersAlreadyNewer = 0;
    for (const [key, candidate] of candidates) {
      const baseline = baselines.get(key);
      if (!baseline) throw new Error("Activity baseline is incomplete.");
      const baselineMs = Date.parse(baseline.lastActivityAt);
      if (candidate.lastActivityAt === undefined) {
        markersMissing += 1;
        writes.push({
          tenantId: input.tenantId,
          identityId: candidate.identityId,
          recordId: candidate.recordId,
          occurredAt: new Date(baselineMs).toISOString(),
        });
      } else {
        const currentMs = Date.parse(candidate.lastActivityAt);
        if (!Number.isFinite(currentMs)) throw new Error("Existing activity marker contains an invalid timestamp.");
        if (baselineMs > currentMs) {
          writes.push({
            tenantId: input.tenantId,
            identityId: candidate.identityId,
            recordId: candidate.recordId,
            occurredAt: new Date(baselineMs).toISOString(),
          });
        } else {
          markersAlreadyNewer += 1;
        }
      }
    }

    let markersWritten = 0;
    if (input.mode === "APPLY") {
      for (const activity of writes) {
        const currentTenant = await this.tenantStatusReader.getTenantMetadata(input.tenantId);
        if (currentTenant?.status !== "SUSPENDED" || currentTenant.version !== tenantMetadata.version) {
          throw new Error("Tenant status or version changed during activity baseline backfill; retry only after re-verification.");
        }
        await this.activityTracker.recordActivityForSuspendedTenant(activity, tenantMetadata.version);
        markersWritten += 1;
      }
    }

    return {
      mode: input.mode,
      recordsReviewed: candidates.size,
      markersMissing,
      markersToUpdate: writes.length,
      markersAlreadyNewer,
      markersWritten,
    };
  }
}
