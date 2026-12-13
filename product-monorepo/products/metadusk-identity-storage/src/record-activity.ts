import { UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export interface RecordActivityInput {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly occurredAt: string;
}

export interface RecordActivityTracker {
  recordActivity(input: RecordActivityInput): Promise<void>;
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
    const epoch = Math.floor(timestamp / 1000);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: {
          PK: identityPartition(input.tenantId, input.identityId),
          SK: "ACTIVITY#RECORD#" + input.recordId,
        },
        UpdateExpression: "SET entityType = :entityType, tenantId = :tenantId, identityId = :identityId, recordId = :recordId, lastActivityAt = :occurredAt, lastActivityAtEpoch = :epoch",
        ConditionExpression: "attribute_not_exists(lastActivityAtEpoch) OR lastActivityAtEpoch <= :epoch",
        ExpressionAttributeValues: {
          ":entityType": "MIS_RECORD_ACTIVITY",
          ":tenantId": input.tenantId,
          ":identityId": input.identityId,
          ":recordId": input.recordId,
          ":occurredAt": new Date(timestamp).toISOString(),
          ":epoch": epoch,
        },
      }));
    } catch (error) {
      // A delayed older request must never move the inactivity clock backwards.
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return;
      throw error;
    }
  }
}
