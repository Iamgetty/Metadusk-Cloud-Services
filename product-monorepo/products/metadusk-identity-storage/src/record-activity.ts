import { GetCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export interface RecordActivityInput {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly occurredAt: string;
}

export interface RecordActivityTracker {
  recordActivity(input: RecordActivityInput): Promise<void>;
}

export interface SuspendedTenantRecordActivityTracker extends RecordActivityTracker {
  recordActivityForSuspendedTenant(input: RecordActivityInput, expectedTenantVersion: number): Promise<void>;
}

function identityPartition(tenantId: string, identityId: string): string {
  return "TENANT#" + tenantId + "#IDENTITY#" + identityId;
}

/**
 * Stores monotonic per-record activity metadata separately from the identity
 * payload. This allows reads and writes to refresh inactivity without changing
 * the record version or returning internal lifecycle metadata to clients.
 */
export class DynamoDbRecordActivityTracker implements RecordActivityTracker {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async recordActivity(input: RecordActivityInput): Promise<void> {
    for (const [name, value] of Object.entries(input)) {
      if (!value.trim()) throw new Error(name + " is required.");
    }
    const timestamp = Date.parse(input.occurredAt);
    if (!Number.isFinite(timestamp)) throw new Error("occurredAt must be a valid timestamp.");
    const epochMs = timestamp;
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: {
          PK: identityPartition(input.tenantId, input.identityId),
          SK: "ACTIVITY#RECORD#" + input.recordId,
        },
        UpdateExpression: "SET entityType = :entityType, tenantId = :tenantId, identityId = :identityId, recordId = :recordId, lastActivityAt = :occurredAt, lastActivityAtEpochMs = :epochMs",
        ConditionExpression: "attribute_not_exists(lastActivityAtEpochMs) OR lastActivityAtEpochMs <= :epochMs",
        ExpressionAttributeValues: {
          ":entityType": "MIS_RECORD_ACTIVITY",
          ":tenantId": input.tenantId,
          ":identityId": input.identityId,
          ":recordId": input.recordId,
          ":occurredAt": new Date(timestamp).toISOString(),
          ":epochMs": epochMs,
        },
      }));
    } catch (error) {
      // A delayed older request must never move the inactivity clock backwards.
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return;
      throw error;
    }
  }
  async recordActivityForSuspendedTenant(input: RecordActivityInput, expectedTenantVersion: number): Promise<void> {
    this.validateInput(input);
    if (!Number.isSafeInteger(expectedTenantVersion) || expectedTenantVersion < 1) {
      throw new Error("expectedTenantVersion must be a positive integer.");
    }
    const timestamp = Date.parse(input.occurredAt);
    const epochMs = timestamp;
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: "TENANT#" + input.tenantId, SK: "METADATA" },
              ConditionExpression: "#status = :suspended AND #version = :tenantVersion",
              ExpressionAttributeNames: { "#status": "status", "#version": "version" },
              ExpressionAttributeValues: { ":suspended": "SUSPENDED", ":tenantVersion": expectedTenantVersion },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: {
                PK: identityPartition(input.tenantId, input.identityId),
                SK: "ACTIVITY#RECORD#" + input.recordId,
              },
              UpdateExpression: "SET entityType = :entityType, tenantId = :tenantId, identityId = :identityId, recordId = :recordId, lastActivityAt = :occurredAt, lastActivityAtEpochMs = :epochMs",
              ConditionExpression: "attribute_not_exists(lastActivityAtEpochMs) OR lastActivityAtEpochMs <= :epochMs",
              ExpressionAttributeValues: {
                ":entityType": "MIS_RECORD_ACTIVITY",
                ":tenantId": input.tenantId,
                ":identityId": input.identityId,
                ":recordId": input.recordId,
                ":occurredAt": new Date(timestamp).toISOString(),
                ":epochMs": epochMs,
              },
            },
          },
        ],
      }));
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TransactionCanceledException") throw error;
      const [tenant, activity] = await Promise.all([
        this.client.send(new GetCommand({
          TableName: this.tableName,
          Key: { PK: "TENANT#" + input.tenantId, SK: "METADATA" },
          ConsistentRead: true,
        })),
        this.client.send(new GetCommand({
          TableName: this.tableName,
          Key: {
            PK: identityPartition(input.tenantId, input.identityId),
            SK: "ACTIVITY#RECORD#" + input.recordId,
          },
          ConsistentRead: true,
        })),
      ]);
      if (tenant.Item?.status !== "SUSPENDED" || tenant.Item?.version !== expectedTenantVersion) {
        throw new Error("Tenant status or version changed during activity baseline backfill.");
      }
      if (Number(activity.Item?.lastActivityAtEpochMs ?? -1) >= epochMs) return;
      throw error;
    }
  }

  private validateInput(input: RecordActivityInput): number {
    for (const [name, value] of Object.entries(input)) {
      if (!value.trim()) throw new Error(name + " is required.");
    }
    const timestamp = Date.parse(input.occurredAt);
    if (!Number.isFinite(timestamp)) throw new Error("occurredAt must be a valid timestamp.");
    return timestamp;
  }

}
