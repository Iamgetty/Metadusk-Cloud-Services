import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { McsOperatorContext } from "./auth.js";

export class UsageReportingAuthorizationError extends Error {
  constructor() {
    super("MCS usage reporting scope is required.");
    this.name = "UsageReportingAuthorizationError";
  }
}

export class UsageReportingTenantNotFoundError extends Error {
  constructor() {
    super("MIS tenant was not found.");
    this.name = "UsageReportingTenantNotFoundError";
  }
}

export class UsageReportingDataIntegrityError extends Error {
  constructor() {
    super("MIS usage reporting data is invalid.");
    this.name = "UsageReportingDataIntegrityError";
  }
}

export type TenantUsageStatus = "PROVISIONING" | "ACTIVE" | "SUSPENDED" | "DELETION_PENDING" | "DELETED";

export interface TenantUsageReport {
  readonly tenantId: string;
  readonly tenantStatus: TenantUsageStatus;
  readonly month: string;
  readonly admittedRequests: number;
  readonly monthlyRequestLimit: number | null;
  readonly monthlyRequestsRemaining: number | null;
  readonly storedBytes: number;
  readonly storageLimitBytes: number | null;
  readonly storageBytesRemaining: number | null;
}

interface UsageReportingSnapshot {
  readonly tenantStatus: TenantUsageStatus;
  readonly monthlyRequestLimit: number | null;
  readonly admittedRequests: number;
  readonly storageLimitBytes: number | null;
  readonly storedBytes: number;
}

export interface UsageReportingRepository {
  get(tenantId: string, month: string): Promise<UsageReportingSnapshot>;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new UsageReportingDataIntegrityError();
  }
  return value;
}

function quota(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new UsageReportingDataIntegrityError();
  }
  return value;
}

/** Read-only, strongly consistent tenant usage projection from the MIS table. */
export class DynamoDbUsageReportingRepository implements UsageReportingRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async get(tenantId: string, month: string): Promise<UsageReportingSnapshot> {
    const pk = `TENANT#${tenantId}`;
    const [metadata, monthly, storage] = await Promise.all([
      this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: { PK: pk, SK: "METADATA" },
        ConsistentRead: true,
      })),
      this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: { PK: pk, SK: `USAGE#${month}` },
        ConsistentRead: true,
      })),
      this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: { PK: pk, SK: "USAGE#STORAGE" },
        ConsistentRead: true,
      })),
    ]);

    if (!metadata.Item || metadata.Item.entityType !== "MIS_TENANT") {
      throw new UsageReportingTenantNotFoundError();
    }
    if (!["PROVISIONING", "ACTIVE", "SUSPENDED", "DELETION_PENDING", "DELETED"].includes(String(metadata.Item.status))) {
      throw new UsageReportingDataIntegrityError();
    }

    return {
      tenantStatus: metadata.Item.status,
      monthlyRequestLimit: quota(metadata.Item.monthlyRequestLimit),
      admittedRequests: nonNegativeInteger(monthly.Item?.successfulRequests, "successfulRequests"),
      storageLimitBytes: quota(metadata.Item.storageLimitBytes),
      storedBytes: nonNegativeInteger(storage.Item?.storageBytes, "storageBytes"),
    };
  }
}

/** Produces a tenant-safe, read-only usage and quota projection for MCS operators. */
export class UsageReportingService {
  constructor(private readonly repository: UsageReportingRepository) {}

  async getTenantUsage(context: McsOperatorContext, tenantId: string, month: string): Promise<TenantUsageReport> {
    if (!context?.actorId || !context.scopes.includes("mcs.mis.usage.read")) {
      throw new UsageReportingAuthorizationError();
    }
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new Error("tenantId is invalid.");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("month must use YYYY-MM.");

    const snapshot = await this.repository.get(tenantId, month);
    if (!["PROVISIONING", "ACTIVE", "SUSPENDED", "DELETION_PENDING", "DELETED"].includes(snapshot.tenantStatus)) {
      throw new UsageReportingDataIntegrityError();
    }
    const admittedRequests = nonNegativeInteger(snapshot.admittedRequests, "admittedRequests");
    const storedBytes = nonNegativeInteger(snapshot.storedBytes, "storedBytes");
    const monthlyRequestLimit = quota(snapshot.monthlyRequestLimit);
    const storageLimitBytes = quota(snapshot.storageLimitBytes);
    return {
      tenantId,
      tenantStatus: snapshot.tenantStatus,
      month,
      admittedRequests,
      monthlyRequestLimit,
      monthlyRequestsRemaining: monthlyRequestLimit === null
        ? null
        : Math.max(0, monthlyRequestLimit - admittedRequests),
      storedBytes,
      storageLimitBytes,
      storageBytesRemaining: storageLimitBytes === null
        ? null
        : Math.max(0, storageLimitBytes - storedBytes),
    };
  }
}
