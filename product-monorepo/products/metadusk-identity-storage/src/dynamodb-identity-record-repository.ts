import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import type { IdentityRecordRepository, PutRecordCommand, IdentityRecord, IdentityRecordPage } from "./types.js";
import { VersionConflictError } from "./identity-record-service.js";

function partitionKey(tenantId: string, identityId: string): string {
  return `TENANT#${tenantId}#IDENTITY#${identityId}`;
}

function sortKey(recordId: string): string {
  return `RECORD#${recordId}`;
}

function encodeCursor(sortKeyValue: string): string {
  return Buffer.from(sortKeyValue, "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new Error("Invalid pagination cursor.");
  }
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    throw new Error("Invalid pagination cursor.");
  }
  if (!decoded.startsWith("RECORD#") || decoded.length <= 7 || decoded.length > 136) {
    throw new Error("Invalid pagination cursor.");
  }
  return decoded;
}

/**
 * DynamoDB adapter for the MIS single-table design.
 * The caller must pass the table name from trusted deployment configuration.
 * The AWS role must be restricted to this table and its required indexes.
 */
export class DynamoDbIdentityRecordRepository implements IdentityRecordRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async put(command: PutRecordCommand): Promise<void> {
    const item = {
      PK: partitionKey(command.tenantId, command.identityId),
      SK: sortKey(command.record.recordId),
      ...command.record,
      entityType: "IDENTITY_RECORD",
    };
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: command.expectedVersion === undefined
          ? "attribute_not_exists(PK) AND attribute_not_exists(SK)"
          : "#version = :expectedVersion",
        ...(command.expectedVersion === undefined ? {} : {
          ExpressionAttributeNames: { "#version": "version" },
          ExpressionAttributeValues: { ":expectedVersion": command.expectedVersion },
        }),
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new VersionConflictError();
      }
      throw error;
    }
  }

  async get(input: {
    tenantId: string;
    identityId: string;
    recordId: string;
  }): Promise<IdentityRecord | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        PK: partitionKey(input.tenantId, input.identityId),
        SK: sortKey(input.recordId),
      },
      ConsistentRead: true,
    }));
    if (!result.Item) return null;
    const { PK: _pk, SK: _sk, entityType: _entityType, ...record } = result.Item;
    return record as IdentityRecord;
  }

  async list(input: {
    tenantId: string;
    identityId: string;
    limit: number;
    cursor?: string;
  }): Promise<IdentityRecordPage> {
    const exclusiveSortKey = decodeCursor(input.cursor);
    const result = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :recordPrefix)",
      ExpressionAttributeValues: {
        ":pk": partitionKey(input.tenantId, input.identityId),
        ":recordPrefix": "RECORD#",
      },
      Limit: input.limit,
      ScanIndexForward: false,
      ConsistentRead: true,
      ...(exclusiveSortKey === undefined ? {} : {
        ExclusiveStartKey: {
          PK: partitionKey(input.tenantId, input.identityId),
          SK: exclusiveSortKey,
        },
      }),
    }));
    const items = (result.Items ?? []).map((item) => {
      const { PK: _pk, SK: _sk, entityType: _entityType, ...record } = item;
      return record as IdentityRecord;
    });
    const lastSortKey = result.LastEvaluatedKey?.SK;
    return {
      items,
      nextCursor: typeof lastSortKey === "string" ? encodeCursor(lastSortKey) : null,
    };
  }

  async delete(input: {
    tenantId: string;
    identityId: string;
    recordId: string;
    expectedVersion: number;
  }): Promise<void> {
    try {
      await this.client.send(new DeleteCommand({
        TableName: this.tableName,
        Key: {
          PK: partitionKey(input.tenantId, input.identityId),
          SK: sortKey(input.recordId),
        },
        ConditionExpression: "#version = :expectedVersion",
        ExpressionAttributeNames: { "#version": "version" },
        ExpressionAttributeValues: { ":expectedVersion": input.expectedVersion },
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new VersionConflictError();
      }
      throw error;
    }
  }
}
