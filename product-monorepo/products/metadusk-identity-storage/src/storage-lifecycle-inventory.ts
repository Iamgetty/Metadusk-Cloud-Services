import { QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { StorageLifecycleCandidate } from "./storage-lifecycle.js";
import { assertOpaqueId } from "./validation.js";

export interface VerifiedLifecycleIdentityInventory {
  readonly tenantId: string;
  readonly identityIds: readonly string[];
  readonly identityInventoryVerified: true;
}

export interface VerifiedLifecyclePolicyMetadata {
  readonly verified: true;
  readonly legalHold: boolean;
  readonly retentionExpired: boolean;
  readonly archivalApproved: boolean;
  readonly containsRawIdentityDocument: boolean;
}

export interface LifecyclePolicyMetadataResolver {
  resolve(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<VerifiedLifecyclePolicyMetadata | null>;
}

interface StoredRecordItem {
  readonly entityType?: string;
  readonly tenantId?: string;
  readonly identityId?: string;
  readonly recordId?: string;
  readonly createdAt?: string;
}

interface StoredActivityItem {
  readonly entityType?: string;
  readonly tenantId?: string;
  readonly identityId?: string;
  readonly recordId?: string;
  readonly lastActivityAt?: string;
  readonly lastActivityAtEpochMs?: number;
}

async function queryAll(
  client: DynamoDBDocumentClient,
  tableName: string,
  partitionKey: string,
  sortKeyPrefix: string,
  pageSize: number,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const result = await client.send(new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": partitionKey,
        ":prefix": sortKeyPrefix,
      },
      ConsistentRead: true,
      Limit: pageSize,
      ...(exclusiveStartKey === undefined ? {} : { ExclusiveStartKey: exclusiveStartKey }),
    }));
    for (const item of result.Items ?? []) items.push(item);
    exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey && Object.keys(exclusiveStartKey).length > 0);
  return items;
}

/**
 * Builds lifecycle candidates from a complete MCS-attested identity inventory.
 * Record and activity rows are read with tenant-partition Query only; no Scan.
 * Policy metadata must come from an independently verified MCS control plane.
 */
export class DynamoDbStorageLifecycleInventory {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly policyResolver: LifecyclePolicyMetadataResolver,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async load(input: VerifiedLifecycleIdentityInventory & { readonly pageSize?: number }): Promise<StorageLifecycleCandidate[]> {
    if (input.identityInventoryVerified !== true) {
      throw new Error("A complete MCS-verified identity inventory is required.");
    }
    assertOpaqueId(input.tenantId, "tenantId");
    if (!Array.isArray(input.identityIds) || input.identityIds.length === 0) {
      throw new Error("A non-empty identity inventory is required.");
    }
    if (new Set(input.identityIds).size !== input.identityIds.length) {
      throw new Error("Identity inventory contains duplicate IDs.");
    }
    for (const identityId of input.identityIds) assertOpaqueId(identityId, "identityId");
    const pageSize = input.pageSize ?? 100;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new Error("pageSize must be an integer between 1 and 100.");
    }

    const candidates: StorageLifecycleCandidate[] = [];
    for (const identityId of input.identityIds) {
      const partition = "TENANT#" + input.tenantId + "#IDENTITY#" + identityId;
      const [recordItems, activityItems] = await Promise.all([
        queryAll(this.client, this.tableName, partition, "RECORD#", pageSize),
        queryAll(this.client, this.tableName, partition, "ACTIVITY#RECORD#", pageSize),
      ]);
      const activityByRecord = new Map<string, string>();
      for (const raw of activityItems) {
        const activity = raw as StoredActivityItem;
        if (activity.entityType !== "MIS_RECORD_ACTIVITY" ||
            activity.tenantId !== input.tenantId ||
            activity.identityId !== identityId ||
            typeof activity.recordId !== "string" ||
            typeof activity.lastActivityAt !== "string" ||
            !Number.isSafeInteger(activity.lastActivityAtEpochMs)) {
          throw new Error("Lifecycle activity metadata is incomplete or outside the verified tenant identity.");
        }
        const activityTimestamp = Date.parse(activity.lastActivityAt);
        if (!Number.isFinite(activityTimestamp) || activity.lastActivityAtEpochMs !== activityTimestamp) {
          throw new Error("Lifecycle activity metadata contains an invalid or inconsistent timestamp.");
        }
        activityByRecord.set(activity.recordId, activity.lastActivityAt);
      }

      for (const raw of recordItems) {
        const record = raw as StoredRecordItem;
        if (record.entityType !== "IDENTITY_RECORD" ||
            record.tenantId !== input.tenantId ||
            record.identityId !== identityId ||
            typeof record.recordId !== "string" ||
            typeof record.createdAt !== "string" ||
            !Number.isFinite(Date.parse(record.createdAt))) {
          throw new Error("Lifecycle source record is incomplete or outside the verified tenant identity.");
        }
        const policy = await this.policyResolver.resolve({
          tenantId: input.tenantId,
          identityId,
          recordId: record.recordId,
        });
        if (!policy || policy.verified !== true ||
            typeof policy.legalHold !== "boolean" ||
            typeof policy.retentionExpired !== "boolean" ||
            typeof policy.archivalApproved !== "boolean" ||
            typeof policy.containsRawIdentityDocument !== "boolean") {
          throw new Error("Verified MCS lifecycle policy metadata is required for every record.");
        }
        const lastActivityAt = activityByRecord.get(record.recordId);
        candidates.push({
          tenantId: input.tenantId,
          identityId,
          recordId: record.recordId,
          currentTier: "HOT",
          createdAt: record.createdAt,
          ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
          legalHold: policy.legalHold,
          retentionExpired: policy.retentionExpired,
          archivalApproved: policy.archivalApproved,
          containsRawIdentityDocument: policy.containsRawIdentityDocument,
        });
      }
    }
    return candidates;
  }
}
