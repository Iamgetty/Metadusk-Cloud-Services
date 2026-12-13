import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import type { IdentityRecordRepository, PutRecordCommand, IdentityRecord, IdentityRecordPage, RecordIdempotencyWrite, RecordIdempotencyResult } from "./types.js";
import { IdempotencyReplayUnavailableError } from "./types.js";
import { IdempotencyConflictError } from "./usage-metering.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "./storage-transition.js";
import { DynamoDbWarmStorageMover } from "./dynamodb-warm-storage.js";
import type { DynamoDbArchivedRecordRepository } from "./dynamodb-archived-record.js";
import { VersionConflictError } from "./identity-record-service.js";

function partitionKey(tenantId: string, identityId: string): string {
  return `TENANT#${tenantId}#IDENTITY#${identityId}`;
}

export class RecordTransitionInProgressError extends Error {
  constructor() { super("Identity record is undergoing a storage transition."); this.name = "RecordTransitionInProgressError"; }
}

export class StorageQuotaExceededError extends Error {
  constructor() { super("Tenant storage quota exceeded."); this.name = "StorageQuotaExceededError"; }
}

function payloadBytes(record: IdentityRecord): number {
  return Buffer.byteLength(JSON.stringify(record.data), "utf8");
}

function customerRecord(item: Record<string, unknown>): IdentityRecord {
  const {
    PK: _pk, SK: _sk, entityType: _entityType,
    storageState, archiveRef: _archiveRef, archiveDigest: _archiveDigest,
    archiveTransitionId: _archiveTransitionId, archiveStorageClass: _archiveStorageClass,
    archiveMarkedAt: _archiveMarkedAt, archiveCleanedAt: _archiveCleanedAt,
    warmTransitionId: _warmTransitionId, warmDigest: _warmDigest, warmMarkedAt: _warmMarkedAt,
    rehydratedFromWarmTransitionId: _rehydratedFromWarmTransitionId,
    rehydratedFromArchiveTransitionId: _rehydratedFromArchiveTransitionId,
    rehydratedAt: _rehydratedAt, storageStatus: _storageStatus,
    ...record
  } = item;
  return {
    ...record,
    ...(storageState === "ARCHIVE_PENDING_CLEANUP" ? { storageStatus: "ARCHIVE_PENDING" as const } :
      storageState === "WARM" ? { storageStatus: "WARM" as const } :
      storageState === "ARCHIVED" ? { storageStatus: "ARCHIVED" as const } : { storageStatus: "HOT" as const }),
  } as IdentityRecord;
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
    private readonly warmTableName?: string,
    private readonly archivedRecords?: Pick<DynamoDbArchivedRecordRepository, "readRecord" | "rehydrate">,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
    if (warmTableName !== undefined && (!warmTableName.trim() || warmTableName === tableName)) {
      throw new Error("Warm storage must use a distinct DynamoDB table.");
    }
  }

  private async ensureHotRecord(
    input: { readonly tenantId: string; readonly identityId: string; readonly recordId: string },
    current: IdentityRecord,
  ): Promise<IdentityRecord> {
    if (current.storageStatus === "ARCHIVED") {
      if (!this.archivedRecords) throw new RecordTransitionInProgressError();
      const pointer = await this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: { PK: partitionKey(input.tenantId, input.identityId), SK: sortKey(input.recordId) },
        ConsistentRead: true,
      }));
      if (!pointer.Item || await this.archivedRecords.rehydrate(pointer.Item) === "CONFLICT") {
        throw new RecordTransitionInProgressError();
      }
    } else if (current.storageStatus === "WARM") {
      if (!this.warmTableName) throw new RecordTransitionInProgressError();
      const mover = new DynamoDbWarmStorageMover(this.client, this.tableName, this.warmTableName);
      const result = await mover.rehydrateToHot({ ...input, expectedVersion: current.version });
      if (result === "CONFLICT") throw new RecordTransitionInProgressError();
    } else {
      return current;
    }
    const latest = await this.get(input);
    if (!latest || latest.version !== current.version || latest.storageStatus === "WARM") {
      throw new RecordTransitionInProgressError();
    }
    return latest;
  }

  async put(command: PutRecordCommand): Promise<void> {
    await this.putInternal(command);
  }

  async putIdempotent(command: PutRecordCommand & { readonly idempotency: RecordIdempotencyWrite }): Promise<IdentityRecord> {
    return this.putInternal(command);
  }

  async getIdempotencyResult(input: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly requestFingerprint: string;
    readonly operation: RecordIdempotencyWrite["operation"];
  }): Promise<RecordIdempotencyResult | null> {
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(input.requestId) || !/^[a-f0-9]{64}$/.test(input.requestFingerprint)) {
      throw new Error("Invalid idempotency lookup.");
    }
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: `TENANT#${input.tenantId}`, SK: `IDEMPOTENCY#${input.requestId}` },
      ConsistentRead: true,
    }));
    if (!result.Item) return null;
    if (result.Item.requestFingerprint !== input.requestFingerprint || result.Item.operation !== input.operation) {
      throw new IdempotencyConflictError();
    }
    return {
      tenantId: input.tenantId, requestId: input.requestId,
      requestFingerprint: input.requestFingerprint, operation: input.operation,
      identityId: String(result.Item.identityId), recordId: String(result.Item.recordId),
      recordVersion: Number(result.Item.recordVersion),
      statusCode: Number(result.Item.statusCode) as 200 | 201 | 204,
    };
  }

  private async putInternal(command: PutRecordCommand): Promise<IdentityRecord> {
    if (command.idempotency) {
      const expectedOperation = command.expectedVersion === undefined ? "record.create" : "record.update";
      if (command.idempotency.operation !== expectedOperation ||
          !/^[A-Za-z0-9_-]{12,80}$/.test(command.idempotency.requestId) ||
          !/^[a-f0-9]{64}$/.test(command.idempotency.requestFingerprint)) {
        throw new Error("Invalid record write idempotency metadata.");
      }
      const prior = await this.getIdempotencyResult({
        tenantId: command.tenantId, requestId: command.idempotency.requestId,
        requestFingerprint: command.idempotency.requestFingerprint, operation: command.idempotency.operation,
      });
      if (prior) {
        const priorRecord = await this.get({ tenantId: prior.tenantId, identityId: prior.identityId, recordId: prior.recordId });
        if (!priorRecord || priorRecord.version !== prior.recordVersion) throw new IdempotencyReplayUnavailableError();
        return priorRecord;
      }
    }
    const { storageStatus: _storageStatus, ...recordFields } = command.record;
    const item = {
      PK: partitionKey(command.tenantId, command.identityId),
      SK: sortKey(command.record.recordId),
      ...recordFields,
      entityType: "IDENTITY_RECORD",
    };
    const metadata = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: `TENANT#${command.tenantId}`, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (!metadata.Item || metadata.Item.status !== "ACTIVE") {
      throw new Error("Tenant is not active for MIS record operations.");
    }
    const limit = metadata.Item.storageLimitBytes ?? null;
    const version = metadata.Item.version;
    const newBytes = payloadBytes(command.record);
    let oldBytes = 0;
    if (command.expectedVersion !== undefined) {
      let current = await this.get({ tenantId: command.tenantId, identityId: command.identityId, recordId: command.record.recordId });
      if (!current || current.version !== command.expectedVersion) throw new VersionConflictError();
      current = await this.ensureHotRecord({
        tenantId: command.tenantId, identityId: command.identityId, recordId: command.record.recordId,
      }, current);
      oldBytes = payloadBytes(current);
    }
    const delta = newBytes - oldBytes;
    const remaining = limit === null ? Number.MAX_SAFE_INTEGER - delta : limit - delta;
    const storageCondition = delta < 0
      ? "storageBytes >= :minimum"
      : "(attribute_not_exists(storageBytes) AND :delta <= :limit) OR (attribute_exists(storageBytes) AND storageBytes <= :remaining)";
    const values: Record<string, number> = delta < 0
      ? { ":delta": delta, ":minimum": Math.abs(delta) }
      : { ":delta": delta, ":limit": limit ?? Number.MAX_SAFE_INTEGER, ":remaining": remaining };
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: item,
              ConditionExpression: command.expectedVersion === undefined
                ? "attribute_not_exists(PK) AND attribute_not_exists(SK)"
                : "#version = :expectedVersion AND (attribute_not_exists(storageState) OR storageState = :hot)",
              ...(command.expectedVersion === undefined ? {} : {
                ExpressionAttributeNames: { "#version": "version" },
                ExpressionAttributeValues: { ":expectedVersion": command.expectedVersion, ":hot": "HOT" },
              }),
            },
          },
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${command.tenantId}`, SK: "METADATA" },
              ConditionExpression: "#status = :active AND #version = :tenantVersion AND #limit = :storageLimit",
              ExpressionAttributeNames: { "#status": "status", "#version": "version", "#limit": "storageLimitBytes" },
              ExpressionAttributeValues: { ":active": "ACTIVE", ":tenantVersion": version, ":storageLimit": limit },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${command.tenantId}`, SK: "USAGE#STORAGE" },
              UpdateExpression: "ADD storageBytes :delta",
              ConditionExpression: storageCondition,
              ExpressionAttributeValues: values,
            },
          },
          ...(command.idempotency ? [{
            Put: {
              TableName: this.tableName,
              Item: {
                PK: `TENANT#${command.tenantId}`, SK: `IDEMPOTENCY#${command.idempotency.requestId}`,
                entityType: "MIS_IDEMPOTENCY_RESULT", tenantId: command.tenantId,
                requestId: command.idempotency.requestId,
                requestFingerprint: command.idempotency.requestFingerprint,
                operation: command.idempotency.operation, identityId: command.identityId,
                recordId: command.record.recordId, recordVersion: command.record.version,
                statusCode: command.idempotency.operation === "record.create" ? 201 : 200,
                createdAt: new Date().toISOString(),
              },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          }] : []),
        ],
      }));
      return command.record;
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        if (command.idempotency) {
          const prior = await this.getIdempotencyResult({
            tenantId: command.tenantId, requestId: command.idempotency.requestId,
            requestFingerprint: command.idempotency.requestFingerprint, operation: command.idempotency.operation,
          });
          if (prior) {
            const priorRecord = await this.get({ tenantId: prior.tenantId, identityId: prior.identityId, recordId: prior.recordId });
            if (!priorRecord || priorRecord.version !== prior.recordVersion) throw new IdempotencyReplayUnavailableError();
            return priorRecord;
          }
        }
        const current = command.expectedVersion === undefined ? null : await this.get({
          tenantId: command.tenantId, identityId: command.identityId, recordId: command.record.recordId,
        });
        if (command.expectedVersion !== undefined && current?.version !== command.expectedVersion) throw new VersionConflictError();
        if (command.expectedVersion !== undefined) {
          const stored = await this.client.send(new GetCommand({
            TableName: this.tableName,
            Key: { PK: partitionKey(command.tenantId, command.identityId), SK: sortKey(command.record.recordId) },
            ConsistentRead: true,
          }));
          if (stored.Item?.storageState && stored.Item.storageState !== "HOT") {
            throw new RecordTransitionInProgressError();
          }
        }
        if (delta > 0) {
          const usage = await this.client.send(new GetCommand({
            TableName: this.tableName,
            Key: { PK: `TENANT#${command.tenantId}`, SK: "USAGE#STORAGE" },
            ConsistentRead: true,
          }));
          const used = Number(usage.Item?.storageBytes ?? 0);
          if (limit !== null && used + delta > limit) throw new StorageQuotaExceededError();
        }
      }
      throw error;
    }
  }

  private async toCustomerRecord(item: Record<string, unknown>): Promise<IdentityRecord> {
    if (item.storageState === "ARCHIVED") {
      if (!this.archivedRecords) throw new Error("Cold archive read configuration is unavailable.");
      const record = await this.archivedRecords.readRecord(item);
      return customerRecord({ ...record, storageState: "ARCHIVED" });
    }
    if (item.storageState !== "WARM") return customerRecord(item);
    if (!this.warmTableName) throw new Error("Warm-tier record encountered but MIS_WARM_IDENTITY_RECORDS_TABLE is not configured.");
    const result = await this.client.send(new GetCommand({
      TableName: this.warmTableName,
      Key: { PK: item.PK, SK: item.SK },
      ConsistentRead: true,
    }));
    const warm = result.Item;
    if (!warm || warm.entityType !== "IDENTITY_RECORD" ||
        warm.tenantId !== item.tenantId || warm.identityId !== item.identityId ||
        warm.recordId !== item.recordId || warm.version !== item.version ||
        warm.storageState !== "WARM" ||
        warm.warmTransitionId !== item.warmTransitionId ||
        warm.warmDigest !== item.warmDigest ||
        lifecycleRecordDigest(warm as unknown as LifecycleRecord) !== item.warmDigest) {
      throw new Error("Warm-tier record failed pointer, version or digest verification.");
    }
    return customerRecord(warm);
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
    return this.toCustomerRecord(result.Item);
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
    const items = await Promise.all((result.Items ?? []).map((item) => this.toCustomerRecord(item)));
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
    await this.deleteInternal(input);
  }

  async deleteIdempotent(input: {
    tenantId: string;
    identityId: string;
    recordId: string;
    expectedVersion: number;
    idempotency: RecordIdempotencyWrite;
  }): Promise<void> {
    await this.deleteInternal(input, input.idempotency);
  }

  private async deleteInternal(input: {
    tenantId: string;
    identityId: string;
    recordId: string;
    expectedVersion: number;
  }, idempotency?: RecordIdempotencyWrite): Promise<void> {
    if (idempotency) {
      if (idempotency.operation !== "record.delete" ||
          !/^[A-Za-z0-9_-]{12,80}$/.test(idempotency.requestId) ||
          !/^[a-f0-9]{64}$/.test(idempotency.requestFingerprint)) {
        throw new Error("Invalid record delete idempotency metadata.");
      }
      const prior = await this.getIdempotencyResult({
        tenantId: input.tenantId, requestId: idempotency.requestId,
        requestFingerprint: idempotency.requestFingerprint, operation: idempotency.operation,
      });
      if (prior) return;
    }
    let current = await this.get(input);
    if (!current || current.version !== input.expectedVersion) throw new VersionConflictError();
    current = await this.ensureHotRecord(input, current);
    const metadata = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (!metadata.Item || metadata.Item.status !== "ACTIVE") {
      throw new Error("Tenant is not active for MIS record operations.");
    }
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: this.tableName,
              Key: { PK: partitionKey(input.tenantId, input.identityId), SK: sortKey(input.recordId) },
              ConditionExpression: "#version = :expectedVersion AND (attribute_not_exists(storageState) OR storageState = :hot)",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: { ":expectedVersion": input.expectedVersion, ":hot": "HOT" },
            },
          },
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
              ConditionExpression: "#status = :active AND #version = :tenantVersion AND #limit = :storageLimit",
              ExpressionAttributeNames: { "#status": "status", "#version": "version", "#limit": "storageLimitBytes" },
              ExpressionAttributeValues: {
                ":active": "ACTIVE", ":tenantVersion": metadata.Item.version,
                ":storageLimit": metadata.Item.storageLimitBytes ?? null,
              },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${input.tenantId}`, SK: "USAGE#STORAGE" },
              UpdateExpression: "ADD storageBytes :delta",
              ConditionExpression: "storageBytes >= :minimum",
              ExpressionAttributeValues: { ":delta": -payloadBytes(current), ":minimum": payloadBytes(current) },
            },
          },
          ...(idempotency ? [{
            Put: {
              TableName: this.tableName,
              Item: {
                PK: `TENANT#${input.tenantId}`, SK: `IDEMPOTENCY#${idempotency.requestId}`,
                entityType: "MIS_IDEMPOTENCY_RESULT", tenantId: input.tenantId,
                requestId: idempotency.requestId, requestFingerprint: idempotency.requestFingerprint,
                operation: idempotency.operation, identityId: input.identityId,
                recordId: input.recordId, recordVersion: input.expectedVersion,
                statusCode: 204, createdAt: new Date().toISOString(),
              },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          }] : []),
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        if (idempotency) {
          const prior = await this.getIdempotencyResult({
            tenantId: input.tenantId, requestId: idempotency.requestId,
            requestFingerprint: idempotency.requestFingerprint, operation: idempotency.operation,
          });
          if (prior) return;
        }
        const latest = await this.get(input);
        if (!latest || latest.version !== input.expectedVersion) throw new VersionConflictError();
        const stored = await this.client.send(new GetCommand({
          TableName: this.tableName,
          Key: { PK: partitionKey(input.tenantId, input.identityId), SK: sortKey(input.recordId) },
          ConsistentRead: true,
        }));
        if (stored.Item?.storageState && stored.Item.storageState !== "HOT") {
          throw new RecordTransitionInProgressError();
        }
      }
      throw error;
    }
  }
}
