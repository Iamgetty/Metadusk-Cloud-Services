import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";
import type { IdentityRecordRepository, PutRecordCommand, IdentityRecord } from "./types.js";
import { VersionConflictError } from "./identity-record-service.js";

function partitionKey(tenantId: string, identityId: string): string {
  return `TENANT#${tenantId}#IDENTITY#${identityId}`;
}

function sortKey(recordId: string): string {
  return `RECORD#${recordId}`;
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
