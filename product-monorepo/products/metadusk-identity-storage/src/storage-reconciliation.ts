import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { assertOpaqueId } from "./validation.js";

export interface StorageReconciliationInput {
  readonly tenantId: string;
  /** Complete identity inventory supplied by the trusted MCS control plane. */
  readonly identityIds: readonly string[];
  /** Must be true only after MCS has verified that identityIds is complete. */
  readonly identityInventoryVerified: boolean;
  /** False is a read-only dry run. Applying requires an explicitly true value. */
  readonly apply: boolean;
}

export interface StorageReconciliationResult {
  readonly tenantId: string;
  readonly identityCount: number;
  readonly recordCount: number;
  readonly calculatedStorageBytes: number;
  readonly previousStorageBytes: number | null;
  readonly applied: boolean;
}

export class StorageReconciliationConflictError extends Error {
  constructor(message = "Tenant state or storage aggregate changed during reconciliation.") {
    super(message);
    this.name = "StorageReconciliationConflictError";
  }
}

function validateInput(input: StorageReconciliationInput): void {
  if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(input.tenantId)) {
    throw new Error("tenantId must be an opaque MIS tenant identifier.");
  }
  if (input.identityInventoryVerified !== true) {
    throw new Error("A complete, MCS-verified identity inventory is required.");
  }
  if (!Array.isArray(input.identityIds) || input.identityIds.length > 100_000) {
    throw new Error("identityIds must be an array containing at most 100000 identifiers.");
  }
  const seen = new Set<string>();
  for (const identityId of input.identityIds) {
    assertOpaqueId(identityId, "identityId");
    if (seen.has(identityId)) throw new Error("identityIds must not contain duplicates.");
    seen.add(identityId);
  }
}

function payloadBytes(data: unknown): number {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Stored record data is malformed; reconciliation stopped.");
  }
  const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  if (!Number.isSafeInteger(bytes)) throw new Error("Stored record payload size is invalid.");
  return bytes;
}

/**
 * Rebuilds the tenant storage aggregate from an MCS-verified identity inventory.
 * The tenant must remain SUSPENDED for the entire operation; record mutations
 * require ACTIVE and transact against the tenant metadata version.
 */
export async function reconcileTenantStorageUsage(
  client: DynamoDBDocumentClient,
  tableName: string,
  input: StorageReconciliationInput,
): Promise<StorageReconciliationResult> {
  validateInput(input);
  if (!tableName.trim()) throw new Error("MIS table name is required.");

  const tenantPk = `TENANT#${input.tenantId}`;
  const metadataResult = await client.send(new GetCommand({
    TableName: tableName,
    Key: { PK: tenantPk, SK: "METADATA" },
    ConsistentRead: true,
  }));
  const metadata = metadataResult.Item;
  if (!metadata || metadata.status !== "SUSPENDED" || !Number.isSafeInteger(metadata.version)) {
    throw new Error("Storage reconciliation requires an existing SUSPENDED tenant.");
  }

  let recordCount = 0;
  let calculatedStorageBytes = 0;
  for (const identityId of input.identityIds) {
    const partition = `TENANT#${input.tenantId}#IDENTITY#${identityId}`;
    let exclusiveStartKey: { PK: string; SK: string } | undefined;
    do {
      const page = await client.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :recordPrefix)",
        ExpressionAttributeValues: { ":pk": partition, ":recordPrefix": "RECORD#" },
        ProjectionExpression: "#pk, #sk, tenantId, identityId, entityType, #data",
        ExpressionAttributeNames: {
          "#pk": "PK",
          "#sk": "SK",
          "#data": "data",
        },
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }));
      for (const item of page.Items ?? []) {
        if (item.entityType !== "IDENTITY_RECORD" ||
            item.tenantId !== input.tenantId ||
            item.identityId !== identityId) {
          throw new Error("Identity partition contains an unexpected record; reconciliation stopped.");
        }
        const bytes = payloadBytes(item.data);
        calculatedStorageBytes += bytes;
        recordCount += 1;
        if (!Number.isSafeInteger(calculatedStorageBytes) || !Number.isSafeInteger(recordCount)) {
          throw new Error("Calculated tenant usage exceeds the supported integer range.");
        }
      }
      const lastKey = page.LastEvaluatedKey;
      if (lastKey) {
        if (typeof lastKey.PK !== "string" || typeof lastKey.SK !== "string") {
          throw new Error("DynamoDB returned an invalid identity partition cursor.");
        }
        exclusiveStartKey = { PK: lastKey.PK, SK: lastKey.SK };
      } else {
        exclusiveStartKey = undefined;
      }
    } while (exclusiveStartKey);
  }

  const currentAggregate = await client.send(new GetCommand({
    TableName: tableName,
    Key: { PK: tenantPk, SK: "USAGE#STORAGE" },
    ConsistentRead: true,
  }));
  const previousValue = currentAggregate.Item?.storageBytes;
  if (previousValue !== undefined &&
      (!Number.isSafeInteger(previousValue) || previousValue < 0)) {
    throw new Error("Existing storage aggregate is invalid; reconciliation stopped.");
  }
  const previousStorageBytes = typeof previousValue === "number" ? previousValue : null;

  if (input.apply) {
    try {
      await client.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: tableName,
              Key: { PK: tenantPk, SK: "METADATA" },
              ConditionExpression: "#status = :suspended AND #version = :tenantVersion",
              ExpressionAttributeNames: { "#status": "status", "#version": "version" },
              ExpressionAttributeValues: { ":suspended": "SUSPENDED", ":tenantVersion": metadata.version },
            },
          },
          {
            Put: {
              TableName: tableName,
              Item: {
                PK: tenantPk,
                SK: "USAGE#STORAGE",
                entityType: "MIS_STORAGE_USAGE",
                storageBytes: calculatedStorageBytes,
                recordCount,
                identityCount: input.identityIds.length,
                reconciledAt: new Date().toISOString(),
                reconciliationVersion: 1,
              },
              ...(previousStorageBytes === null
                ? { ConditionExpression: "attribute_not_exists(PK)" }
                : {
                    ConditionExpression: "storageBytes = :previousBytes",
                    ExpressionAttributeValues: { ":previousBytes": previousStorageBytes },
                  }),
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        throw new StorageReconciliationConflictError();
      }
      throw error;
    }
  }

  return {
    tenantId: input.tenantId,
    identityCount: input.identityIds.length,
    recordCount,
    calculatedStorageBytes,
    previousStorageBytes,
    applied: input.apply,
  };
}
