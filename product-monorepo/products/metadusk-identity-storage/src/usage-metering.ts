import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export type MeteredOperation = "record.create" | "record.read" | "record.list" | "record.update" | "record.delete" | "record.restore.request" | "record.restore.status";

export interface UsageQuota {
  readonly monthlyRequests: number | null;
  readonly storageBytes: number | null;
}
export interface UsageEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly operation: MeteredOperation;
  readonly occurredAt: string;
  readonly storageDeltaBytes: number;
  /** SHA-256 of the canonical method, path, precondition and request body. */
  readonly requestFingerprint?: string;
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
  /** Atomically admits a request, increments its month counter and persists a pending outbox event. */
  admit(event: UsageEvent): Promise<"admitted" | "duplicate">;
  get(tenantId: string, month: string): Promise<{ successfulRequests: number; storageBytes: number }>;
}

export class DuplicateUsageEventError extends Error {
  constructor() { super("Usage event has already been recorded."); this.name = "DuplicateUsageEventError"; }
}
export class IdempotencyConflictError extends Error {
  constructor() { super("Request ID was already used for a different operation."); this.name = "IdempotencyConflictError"; }
}
export class MonthlyRequestQuotaExceededError extends Error {
  constructor() { super("Monthly request quota exceeded."); this.name = "MonthlyRequestQuotaExceededError"; }
}
export class TenantNotActiveForUsageError extends Error {
  constructor() { super("Tenant is not active for MIS requests."); this.name = "TenantNotActiveForUsageError"; }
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
  if (!["record.create", "record.read", "record.list", "record.update", "record.delete", "record.restore.request", "record.restore.status"].includes(event.operation)) {
    throw new InvalidUsageEventError("operation is invalid.");
  }
  if (!Number.isSafeInteger(event.storageDeltaBytes) || event.storageDeltaBytes < -1_000_000_000_000 || event.storageDeltaBytes > 1_000_000_000_000) {
    throw new InvalidUsageEventError("storageDeltaBytes is outside the supported range.");
  }
  if (event.requestFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(event.requestFingerprint)) {
    throw new InvalidUsageEventError("requestFingerprint must be a lowercase SHA-256 digest.");
  }
  monthOf(event.occurredAt);
}

/**
 * Request admission is the accounting boundary: only authenticated, supported,
 * syntactically valid requests reach this method. Admission atomically writes
 * a durable PENDING outbox event and increments the UTC monthly counter.
 * A request admitted before a later operation failure remains counted.
 */
export class DynamoDbUsageRepository implements UsageRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async admit(event: UsageEvent): Promise<"admitted" | "duplicate"> {
    validateEvent(event);
    const month = monthOf(event.occurredAt);
    const tenantPk = `TENANT#${event.tenantId}`;
    const metadata = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: tenantPk, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (!metadata.Item || metadata.Item.status !== "ACTIVE") throw new TenantNotActiveForUsageError();

    const monthlyLimit = metadata.Item.monthlyRequestLimit ?? null;
    const tenantVersion = metadata.Item.version;
    const limitCondition = monthlyLimit === null
      ? "attribute_not_exists(#monthlyLimit) OR #monthlyLimit = :nullLimit"
      : "#monthlyLimit = :monthlyLimit";
    const names = { "#status": "status", "#version": "version", "#monthlyLimit": "monthlyRequestLimit" };
    const values: Record<string, unknown> = {
      ":active": "ACTIVE",
      ":tenantVersion": tenantVersion,
      ":one": 1,
    };
    if (monthlyLimit === null) values[":nullLimit"] = null;
    else {
      values[":monthlyLimit"] = monthlyLimit;
      values[":monthlyLimitAdmission"] = monthlyLimit;
    }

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
                deliveryStatus: "PENDING",
                admittedAt: new Date().toISOString(),
              },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: tenantPk, SK: "METADATA" },
              ConditionExpression: `#status = :active AND #version = :tenantVersion AND (${limitCondition})`,
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: tenantPk, SK: `USAGE#${month}` },
              UpdateExpression: "ADD successfulRequests :one",
              ...(monthlyLimit === null ? {} : {
                ConditionExpression: "attribute_not_exists(successfulRequests) OR successfulRequests < :monthlyLimitAdmission",
                ExpressionAttributeValues: { ":one": 1, ":monthlyLimitAdmission": monthlyLimit },
              }),
              ...(monthlyLimit === null ? { ExpressionAttributeValues: { ":one": 1 } } : {}),
            },
          },
        ],
      }));
      return "admitted";
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        const existing = await this.client.send(new GetCommand({
          TableName: this.tableName,
          Key: { PK: tenantPk, SK: `USAGE_EVENT#${event.eventId}` },
          ConsistentRead: true,
        }));
        if (existing.Item) {
          if (existing.Item.operation !== event.operation || existing.Item.month !== month ||
              (existing.Item.requestFingerprint ?? null) !== (event.requestFingerprint ?? null)) throw new IdempotencyConflictError();
          return "duplicate";
        }
        const [latestMetadata, monthly] = await Promise.all([
          this.client.send(new GetCommand({ TableName: this.tableName, Key: { PK: tenantPk, SK: "METADATA" }, ConsistentRead: true })),
          this.client.send(new GetCommand({ TableName: this.tableName, Key: { PK: tenantPk, SK: `USAGE#${month}` }, ConsistentRead: true })),
        ]);
        if (!latestMetadata.Item || latestMetadata.Item.status !== "ACTIVE") throw new TenantNotActiveForUsageError();
        const latestLimit = latestMetadata.Item.monthlyRequestLimit ?? null;
        if (latestLimit !== null && Number(monthly.Item?.successfulRequests ?? 0) >= latestLimit) {
          throw new MonthlyRequestQuotaExceededError();
        }
      }
      throw error;
    }
  }

  async get(tenantId: string, month: string): Promise<{ successfulRequests: number; storageBytes: number }> {
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new InvalidUsageEventError("tenantId is invalid.");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new InvalidUsageEventError("month must use YYYY-MM.");
    const [monthly, storage] = await Promise.all([
      this.client.send(new GetCommand({ TableName: this.tableName, Key: { PK: `TENANT#${tenantId}`, SK: `USAGE#${month}` }, ConsistentRead: true })),
      this.client.send(new GetCommand({ TableName: this.tableName, Key: { PK: `TENANT#${tenantId}`, SK: "USAGE#STORAGE" }, ConsistentRead: true })),
    ]);
    return {
      successfulRequests: Number(monthly.Item?.successfulRequests ?? 0),
      storageBytes: Number(storage.Item?.storageBytes ?? 0),
    };
  }
}

export class UsageMeteringService {
  constructor(private readonly repository: UsageRepository, private readonly now: () => Date = () => new Date()) {}
  async admitRequest(event: UsageEvent): Promise<"admitted" | "duplicate"> {
    validateEvent(event);
    return this.repository.admit(event);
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
      tenantId, month,
      successfulRequests: usage.successfulRequests,
      storageBytes: usage.storageBytes,
      monthlyRequestLimit: quota.monthlyRequests,
      storageLimitBytes: quota.storageBytes,
      monthlyRequestsExceeded: quota.monthlyRequests !== null && usage.successfulRequests > quota.monthlyRequests,
      storageExceeded: quota.storageBytes !== null && usage.storageBytes > quota.storageBytes,
    };
  }
}
