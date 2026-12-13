import { randomUUID } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export type TenantStatus = "PROVISIONING" | "ACTIVE" | "SUSPENDED" | "DELETION_PENDING" | "DELETED";

export interface McsControlPlaneContext {
  /** Actor identity supplied by trusted MCS internal authentication, never a client payload. */
  readonly actorId: string;
  readonly scopes: readonly string[];
}

export interface ProvisionTenantInput {
  readonly displayName: string;
  readonly region: string;
  readonly retentionDays: number;
  /** Maximum current record-data bytes; null means no configured storage cap. */
  readonly storageLimitBytes?: number | null;
  /** Maximum admitted API requests per UTC calendar month; null means unlimited. */
  readonly monthlyRequestLimit?: number | null;
}

export interface TenantMetadata {
  readonly tenantId: string;
  readonly displayName: string;
  readonly region: string;
  readonly retentionDays: number;
  readonly storageLimitBytes: number | null;
  readonly monthlyRequestLimit: number | null;
  readonly status: TenantStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
}

export interface TenantAuditEvent {
  readonly tenantId: string;
  readonly version: number;
  readonly action: string;
  readonly actorId: string;
  readonly occurredAt: string;
  readonly status: TenantStatus;
  readonly region: string;
  readonly retentionDays: number;
  readonly storageLimitBytes: number | null;
  readonly monthlyRequestLimit: number | null;
}

export interface TenantMetadataRepository {
  create(tenant: TenantMetadata): Promise<void>;
  get(tenantId: string): Promise<TenantMetadata | null>;
  update(tenant: TenantMetadata, expectedVersion: number): Promise<void>;
  listAudit(tenantId: string, limit: number): Promise<readonly TenantAuditEvent[]>;
}

export class TenantNotFoundError extends Error {
  constructor() { super("Tenant not found."); this.name = "TenantNotFoundError"; }
}
export class TenantConflictError extends Error {
  constructor() { super("Tenant state or version conflict."); this.name = "TenantConflictError"; }
}
export class TenantAuthorizationError extends Error {
  constructor() { super("MCS tenant administration scope is required."); this.name = "TenantAuthorizationError"; }
}

function authorize(context: McsControlPlaneContext): void {
  if (!context?.actorId || !context.scopes.includes("mcs.mis.tenants.manage")) {
    throw new TenantAuthorizationError();
  }
}
function validateProvisionInput(input: ProvisionTenantInput): void {
  if (!input || typeof input.displayName !== "string" || input.displayName.trim().length < 2 || input.displayName.length > 160) {
    throw new Error("displayName must contain between 2 and 160 characters.");
  }
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(input.region)) {
    throw new Error("region must be a valid AWS region identifier.");
  }
  if (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 1 || input.retentionDays > 3650) {
    throw new Error("retentionDays must be between 1 and 3650.");
  }
  if (input.storageLimitBytes !== undefined && input.storageLimitBytes !== null &&
      (!Number.isSafeInteger(input.storageLimitBytes) || input.storageLimitBytes < 1)) {
    throw new Error("storageLimitBytes must be a positive integer or null.");
  }
  if (input.monthlyRequestLimit !== undefined && input.monthlyRequestLimit !== null &&
      (!Number.isSafeInteger(input.monthlyRequestLimit) || input.monthlyRequestLimit < 1)) {
    throw new Error("monthlyRequestLimit must be a positive integer or null.");
  }
}

export class TenantControlPlaneService {
  constructor(
    private readonly repository: TenantMetadataRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => randomUUID().replaceAll("-", ""),
  ) {}

  async provision(context: McsControlPlaneContext, input: ProvisionTenantInput): Promise<TenantMetadata> {
    authorize(context);
    validateProvisionInput(input);
    const timestamp = this.now().toISOString();
    const tenant: TenantMetadata = {
      tenantId: `tnt_${this.newId()}`,
      displayName: input.displayName.trim(),
      region: input.region,
      retentionDays: input.retentionDays,
      storageLimitBytes: input.storageLimitBytes ?? null,
      monthlyRequestLimit: input.monthlyRequestLimit ?? null,
      status: "PROVISIONING",
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      createdBy: context.actorId,
      updatedBy: context.actorId,
    };
    await this.repository.create(tenant);
    return tenant;
  }

  async get(context: McsControlPlaneContext, tenantId: string): Promise<TenantMetadata> {
    authorize(context);
    const tenant = await this.repository.get(tenantId);
    if (!tenant) throw new TenantNotFoundError();
    return tenant;
  }

  async listAudit(context: McsControlPlaneContext, tenantId: string, limit = 25): Promise<readonly TenantAuditEvent[]> {
    authorize(context);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100.");
    if (!await this.repository.get(tenantId)) throw new TenantNotFoundError();
    return this.repository.listAudit(tenantId, limit);
  }

  async transition(
    context: McsControlPlaneContext,
    tenantId: string,
    nextStatus: TenantStatus,
    expectedVersion: number,
  ): Promise<TenantMetadata> {
    authorize(context);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new Error("A valid expectedVersion is required.");
    const current = await this.repository.get(tenantId);
    if (!current) throw new TenantNotFoundError();
    if (current.version !== expectedVersion) throw new TenantConflictError();

    const allowed: Record<TenantStatus, readonly TenantStatus[]> = {
      PROVISIONING: ["ACTIVE", "DELETION_PENDING"],
      ACTIVE: ["SUSPENDED", "DELETION_PENDING"],
      SUSPENDED: ["ACTIVE", "DELETION_PENDING"],
      DELETION_PENDING: ["DELETED"],
      DELETED: [],
    };
    if (!allowed[current.status].includes(nextStatus)) throw new TenantConflictError();
    if (current.status === "PROVISIONING" && nextStatus === "ACTIVE") {
      if (!context.scopes.includes("mcs.mis.tenants.approve")) throw new TenantAuthorizationError();
      if (context.actorId === current.createdBy) throw new TenantAuthorizationError();
    }

    const updated: TenantMetadata = {
      ...current,
      status: nextStatus,
      version: current.version + 1,
      updatedAt: this.now().toISOString(),
      updatedBy: context.actorId,
      ...(current.status === "PROVISIONING" && nextStatus === "ACTIVE"
        ? { approvedBy: context.actorId, approvedAt: this.now().toISOString() }
        : {}),
    };
    await this.repository.update(updated, expectedVersion);
    return updated;
  }
}

/** Stores tenant control metadata in the existing MIS table, separate from identity partitions. */
export class DynamoDbTenantMetadataRepository implements TenantMetadataRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async create(tenant: TenantMetadata): Promise<void> {
    const pk = `TENANT#${tenant.tenantId}`;
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: { PK: pk, SK: "METADATA", entityType: "MIS_TENANT", ...tenant },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: this.auditItem(tenant, "TENANT_PROVISIONED"),
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException")) throw new TenantConflictError();
      throw error;
    }
  }

  async get(tenantId: string): Promise<TenantMetadata | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: `TENANT#${tenantId}`, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (!result.Item) return null;
    const { PK: _pk, SK: _sk, entityType: _entityType, ...tenant } = result.Item;
    return tenant as TenantMetadata;
  }

  async update(tenant: TenantMetadata, expectedVersion: number): Promise<void> {
    const pk = `TENANT#${tenant.tenantId}`;
    const action = tenant.status === "ACTIVE"
      ? tenant.version === 2 ? "TENANT_ACTIVATED" : "TENANT_REACTIVATED"
      : tenant.status === "SUSPENDED" ? "TENANT_SUSPENDED"
      : tenant.status === "DELETION_PENDING" ? "TENANT_DELETION_REQUESTED"
      : tenant.status === "DELETED" ? "TENANT_DELETED" : "TENANT_STATUS_CHANGED";
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: { PK: pk, SK: "METADATA", entityType: "MIS_TENANT", ...tenant },
              ConditionExpression: "#version = :expectedVersion",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: { ":expectedVersion": expectedVersion },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: this.auditItem(tenant, action),
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException")) throw new TenantConflictError();
      throw error;
    }
  }

  async listAudit(tenantId: string, limit: number): Promise<readonly TenantAuditEvent[]> {
    const result = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": "AUDIT#" },
      Limit: limit,
      ScanIndexForward: false,
      ConsistentRead: true,
    }));
    return (result.Items ?? []).map((item) => {
      const { PK: _pk, SK: _sk, entityType: _entityType, ...event } = item;
      return event as TenantAuditEvent;
    });
  }

  private auditItem(tenant: TenantMetadata, action: string) {
    return {
      PK: `TENANT#${tenant.tenantId}`,
      SK: `AUDIT#${String(tenant.version).padStart(10, "0")}`,
      entityType: "MIS_TENANT_AUDIT",
      tenantId: tenant.tenantId,
      version: tenant.version,
      action,
      actorId: tenant.updatedBy,
      occurredAt: tenant.updatedAt,
      status: tenant.status,
      region: tenant.region,
      retentionDays: tenant.retentionDays,
      storageLimitBytes: tenant.storageLimitBytes,
      monthlyRequestLimit: tenant.monthlyRequestLimit,
    };
  }
}
