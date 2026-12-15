import { DescribeTableCommand } from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export type MisStoredRecord = Readonly<{
  PK: string;
  SK: string;
  tenantId: string;
  recordType: string;
  recordId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  payload: Readonly<Record<string, unknown>>;
  expiresAt?: number;
}>;

export type MisAuditReceipt = Readonly<{
  receiptId: string;
  tenantId: string;
  eventType: string;
  subjectRef: string;
  occurredAt: string;
  previousDigest: string | null;
  digest: string;
}>;

const TENANT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const TYPE = /^[a-z][a-zA-Z0-9_-]{1,63}$/;

function assertTenant(tenantId: string): void {
  if (!TENANT.test(tenantId)) throw new TypeError("MIS tenant identifier is invalid.");
}
function assertType(recordType: string): void {
  if (!TYPE.test(recordType)) throw new TypeError("MIS record type is invalid.");
}
function assertId(recordId: string): void {
  if (!ID.test(recordId)) throw new TypeError("MIS record identifier is invalid.");
}
function tenantKey(tenantId: string): string {
  return `TENANT#${tenantId}`;
}
function recordKey(recordType: string, recordId: string): string {
  return `${recordType.toUpperCase()}#${recordId}`;
}
function containsForbiddenMaterial(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (Array.isArray(value)) return value.some(item => containsForbiddenMaterial(item, depth + 1));
  if (!value || typeof value !== "object") return false;
  for (const [key, child] of Object.entries(value)) {
    if (/(?:password|passwd|secret|verifier|credentialhash|mfa|totp|recovery|privatekey|private_key|access.?token|refresh.?token|session.?cookie|authorization)/i.test(key) ||
        containsForbiddenMaterial(child, depth + 1)) return true;
  }
  return false;
}
function isConditionalFailure(error: unknown): boolean {
  return Boolean(error && typeof error === "object" &&
    "name" in error && (error as { name?: unknown }).name === "ConditionalCheckFailedException");
}

/**
 * MIS v1 single-table repository. All keys are constructed server-side from
 * the authenticated tenant. No arbitrary key, Scan, PartiQL or raw DynamoDB
 * operation is exposed to API consumers.
 */
export class DynamoDbMisMetadataRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName || !tableName.trim()) throw new TypeError("MIS table name is required.");
  }

  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.client.send(new DescribeTableCommand({ TableName: this.tableName }));
      return result.Table?.TableStatus === "ACTIVE" &&
        Array.isArray(result.Table.KeySchema) &&
        result.Table.KeySchema.some(key => key.AttributeName === "PK" && key.KeyType === "HASH") &&
        result.Table.KeySchema.some(key => key.AttributeName === "SK" && key.KeyType === "RANGE");
    } catch {
      return false;
    }
  }

  async get(tenantId: string, recordType: string, recordId: string): Promise<MisStoredRecord | null> {
    assertTenant(tenantId); assertType(recordType); assertId(recordId);
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: tenantKey(tenantId), SK: recordKey(recordType, recordId) },
      ConsistentRead: true,
    }));
    const item = result.Item as MisStoredRecord | undefined;
    if (!item || item.tenantId !== tenantId || item.recordType !== recordType || item.recordId !== recordId) return null;
    if (item.expiresAt !== undefined && item.expiresAt <= Math.floor(this.now().getTime() / 1000)) return null;
    return item;
  }

  async list(tenantId: string, recordType: string, limit = 50, cursor?: Record<string, unknown>): Promise<{
    readonly items: readonly MisStoredRecord[];
    readonly nextCursor: Record<string, unknown> | null;
  }> {
    assertTenant(tenantId); assertType(recordType);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("MIS list limit must be between 1 and 100.");
    const prefix = recordType.toUpperCase() + "#";
    if (cursor && (cursor.PK !== tenantKey(tenantId) ||
        typeof cursor.SK !== "string" || !cursor.SK.startsWith(prefix) ||
        Object.keys(cursor).some(key => !["PK", "SK"].includes(key)))) {
      throw new TypeError("MIS pagination cursor is not bound to the requested tenant and record type.");
    }
    const result = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": tenantKey(tenantId),
        ":prefix": prefix,
      },
      Limit: limit,
      ConsistentRead: true,
      ScanIndexForward: true,
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }));
    const items = ((result.Items ?? []) as MisStoredRecord[]).filter(item =>
      item.tenantId === tenantId && item.recordType === recordType &&
      (item.expiresAt === undefined || item.expiresAt > Math.floor(this.now().getTime() / 1000)));
    return { items, nextCursor: (result.LastEvaluatedKey as Record<string, unknown> | undefined) ?? null };
  }

  async putVersioned(input: {
    tenantId: string;
    recordType: string;
    recordId: string;
    expectedVersion: number | null;
    payload: Readonly<Record<string, unknown>>;
  }): Promise<MisStoredRecord> {
    const { tenantId, recordType, recordId, expectedVersion, payload } = input;
    assertTenant(tenantId); assertType(recordType); assertId(recordId);
    if (expectedVersion !== null && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw new TypeError("Expected MIS record version is invalid.");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        containsForbiddenMaterial(payload)) throw new TypeError("MIS record payload must not contain authentication secrets or credential verifiers.");
    const existing = await this.get(tenantId, recordType, recordId);
    const actualVersion = existing?.version ?? null;
    if (actualVersion !== expectedVersion) throw Object.assign(new Error("MIS record version conflict."), { code: "MIS_VERSION_CONFLICT" });
    const timestamp = this.now().toISOString();
    const record: MisStoredRecord = Object.freeze({
      PK: tenantKey(tenantId),
      SK: recordKey(recordType, recordId),
      tenantId, recordType, recordId,
      version: (actualVersion ?? 0) + 1,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      payload: structuredClone(payload),
    });
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: record,
        ConditionExpression: actualVersion === null
          ? "attribute_not_exists(PK)"
          : "#version = :expectedVersion AND tenantId = :tenantId",
        ...(actualVersion === null ? {} : {
          ExpressionAttributeNames: { "#version": "version" },
          ExpressionAttributeValues: { ":expectedVersion": actualVersion, ":tenantId": tenantId },
        }),
      }));
    } catch (error) {
      if (isConditionalFailure(error)) throw Object.assign(new Error("MIS record version conflict."), { code: "MIS_VERSION_CONFLICT" });
      throw error;
    }
    return record;
  }

  /** Atomic one-time consumption. A second concurrent consumer returns null. */
  async consumeSingleUse(tenantId: string, recordType: string, recordId: string): Promise<MisStoredRecord | null> {
    assertTenant(tenantId); assertType(recordType); assertId(recordId);
    const now = Math.floor(this.now().getTime() / 1000);
    try {
      const result = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: tenantKey(tenantId), SK: recordKey(recordType, recordId) },
        UpdateExpression: "SET consumedAt = :now, updatedAt = :iso ADD version :one",
        ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(consumedAt) AND (attribute_not_exists(expiresAt) OR expiresAt > :now)",
        ExpressionAttributeValues: { ":now": now, ":iso": this.now().toISOString(), ":one": 1 },
        ReturnValues: "ALL_NEW",
      }));
      return (result.Attributes as MisStoredRecord | undefined) ?? null;
    } catch (error) {
      if (isConditionalFailure(error)) return null;
      throw error;
    }
  }

  /** Commits record mutation, session invalidation marker and audit receipt atomically. */
  async commitLifecycle(input: {
    tenantId: string;
    recordType: string;
    recordId: string;
    expectedVersion: number;
    nextRecord: MisStoredRecord;
    sessionRevocation: Readonly<{ recordId: string; revokedAt: string }>;
    audit: Readonly<{ receiptId: string; eventType: string; subjectRef: string; occurredAt: string; digest: string }>;
  }): Promise<void> {
    const { tenantId, recordType, recordId, expectedVersion, nextRecord, sessionRevocation, audit } = input;
    assertTenant(tenantId); assertType(recordType); assertId(recordId);
    assertId(sessionRevocation.recordId); assertId(audit.receiptId);
    if (nextRecord.tenantId !== tenantId || nextRecord.recordType !== recordType ||
        nextRecord.recordId !== recordId || nextRecord.version !== expectedVersion + 1 ||
        nextRecord.PK !== tenantKey(tenantId) || nextRecord.SK !== recordKey(recordType, recordId) ||
        containsForbiddenMaterial(nextRecord.payload) ||
        !/^[a-f0-9]{64}$/.test(audit.digest)) {
      throw new TypeError("MIS lifecycle transaction is invalid.");
    }
    await this.client.send(new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: this.tableName,
            Item: nextRecord,
            ConditionExpression: "#version = :expectedVersion AND tenantId = :tenantId",
            ExpressionAttributeNames: { "#version": "version" },
            ExpressionAttributeValues: { ":expectedVersion": expectedVersion, ":tenantId": tenantId },
          },
        },
        {
          Put: {
            TableName: this.tableName,
            Item: {
              PK: tenantKey(tenantId), SK: "SESSION_REVOKED#" + sessionRevocation.recordId,
              tenantId, recordType: "session-revocation", recordId: sessionRevocation.recordId,
              revokedAt: sessionRevocation.revokedAt,
            },
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
        {
          Put: {
            TableName: this.tableName,
            Item: {
              PK: tenantKey(tenantId), SK: "AUDIT#" + audit.receiptId,
              tenantId, recordType: "audit", ...audit,
            },
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
      ],
    }));
  }
}
