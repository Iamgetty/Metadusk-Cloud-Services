import { GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export type MeteredOperation = "record.create" | "record.read" | "record.list" | "record.update" | "record.delete";

export interface UsageQuota {
  /** Maximum successful API operations in the UTC calendar month. */
  readonly monthlyRequests: number | null;
  /** Maximum currently stored record payload bytes for this tenant. */
  readonly storageBytes: number | null;
}

export interface UsageEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly operation: MeteredOperation;
  readonly occurredAt: string;
  /** Signed change in stored record payload bytes. */
  readonly storageDeltaBytes: number;
}

export interface UsageSnapshot {
  readonly tenantId: string;
  readonly month: string;
  readonly successfulRequests: number;
  readonly storageBytes: number;
  readonly monthlyRequestLimit: number | null;
  readonly storageLimitBytes: number | null;
  readonly monthlyRequestsExceeded: boolean;
  readonly storageExceeded: boolean;
}

export interface UsageRepository {
  record(event: UsageEvent): Promise<void>;
  get(tenantId: string, month: string): Promise<{ successfulRequests: number; storageBytes: number }>;
}

export class DuplicateUsageEventError extends Error {
  constructor() { super("Usage event has already been recorded."); this.name = "DuplicateUsageEventError"; }
}
export class InvalidUsageEventError extends Error {
  constructor(message: string) { super(message); this.name = "InvalidUsageEventError"; }
}

function monthOf(timestamp: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new InvalidUsageEventError("occurredAt must be a valid timestamp.");
  return date.toISOString().slice(0, 7);
}

function validateEvent(event: UsageEvent): void {
  if (!/^[A-Za-z0-9_-]{12,128}$/.test(event.eventId)) throw new InvalidUsageEventError("eventId must be an opaque idempotency key.");
  if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(event.tenantId)) throw new InvalidUsageEventError("tenantId is invalid.");
  if (!Number.isSafeInteger(event.storageDeltaBytes)) throw new InvalidUsageEventError("storageDeltaBytes must be an integer.");
  if (event.storageDeltaBytes < -1_000_000_000_000 || event.storageDeltaBytes > 1_000_000_000_000) {
    throw new InvalidUsageEventError("storageDeltaBytes is outside the supported range.");
  }
  monthOf(event.occurredAt);
}

/**
 * Durable, idempotent usage ledger. A transaction writes the event and updates
 * both the monthly request counter and tenant-wide storage counter atomically.
 * Callers should emit events only for successfully completed API operations.
 */
export class DynamoDbUsageRepository implements UsageRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async record(event: UsageEvent): Promise<void> {
    validateEvent(event);
    const month = monthOf(event.occurredAt);
    const tenantPk = `TENANT#${event.tenantId}`;
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                PK: tenantPk,
                SK: `USAGE_EVENT#${event.eventId}`,
                entityType: "MIS_USAGE_EVENT",
                ...event,
                month,
              },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: tenantPk, SK: `USAGE#${month}` },
              UpdateExpression: "ADD successfulRequests :one",
              ExpressionAttributeValues: { ":one": 1 },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: tenantPk, SK: "USAGE#STORAGE" },
              UpdateExpression: "ADD storageBytes :delta",
              ConditionExpression: event.storageDeltaBytes < 0
                ? "storageBytes >= :minimum"
                : "attribute_not_exists(storageBytes) OR storageBytes <= :maximumBefore",
              ExpressionAttributeValues: event.storageDeltaBytes < 0
                ? { ":delta": event.storageDeltaBytes, ":minimum": Math.abs(event.storageDeltaBytes) }
                : { ":delta": event.storageDeltaBytes, ":maximumBefore": Number.MAX_SAFE_INTEGER },
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        // Conditional event collisions are idempotent duplicates. Other
        // transaction cancellations (e.g. throttling) remain visible to caller.
        const existing = await this.client.send(new GetCommand({
          TableName: this.tableName,
          Key: { PK: tenantPk, SK: `USAGE_EVENT#${event.eventId}` },
          ConsistentRead: true,
        }));
        if (existing.Item) throw new DuplicateUsageEventError();
      }
      throw error;
    }
  }

  async get(tenantId: string, month: string): Promise<{ successfulRequests: number; storageBytes: number }> {
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new InvalidUsageEventError("tenantId is invalid.");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new InvalidUsageEventError("month must use YYYY-MM.");
    const [monthly, storage] = await Promise.all([
      this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: { PK: `TENANT#${tenantId}`, SK: `USAGE#${month}` },
        ConsistentRead: true,
      })),
      this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: { PK: `TENANT#${tenantId}`, SK: "USAGE#STORAGE" },
        ConsistentRead: true,
      })),
    ]);
    return {
      successfulRequests: Number(monthly.Item?.successfulRequests ?? 0),
      storageBytes: Number(storage.Item?.storageBytes ?? 0),
    };
  }
}

export class UsageMeteringService {
  constructor(private readonly repository: UsageRepository, private readonly now: () => Date = () => new Date()) {}

  async recordSuccessfulOperation(event: UsageEvent): Promise<void> {
    validateEvent(event);
    await this.repository.record(event);
  }

  async getSnapshot(tenantId: string, quota: UsageQuota, month = this.now().toISOString().slice(0, 7)): Promise<UsageSnapshot> {
    if (quota.monthlyRequests !== null && (!Number.isSafeInteger(quota.monthlyRequests) || quota.monthlyRequests < 1)) {
      throw new InvalidUsageEventError("monthlyRequests quota must be a positive integer or null.");
    }
    if (quota.storageBytes !== null && (!Number.isSafeInteger(quota.storageBytes) || quota.storageBytes < 1)) {
      throw new InvalidUsageEventError("storageBytes quota must be a positive integer or null.");
    }
    const usage = await this.repository.get(tenantId, month);
    return {
      tenantId,
      month,
      successfulRequests: usage.successfulRequests,
      storageBytes: usage.storageBytes,
      monthlyRequestLimit: quota.monthlyRequests,
      storageLimitBytes: quota.storageBytes,
      monthlyRequestsExceeded: quota.monthlyRequests !== null && usage.successfulRequests > quota.monthlyRequests,
      storageExceeded: quota.storageBytes !== null && usage.storageBytes > quota.storageBytes,
    };
  }
}
