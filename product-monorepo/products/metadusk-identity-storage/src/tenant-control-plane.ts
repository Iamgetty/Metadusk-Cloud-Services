import { randomUUID } from "node:crypto";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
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

export interface TenantMetadataRepository {
  create(tenant: TenantMetadata): Promise<void>;
  get(tenantId: string): Promise<TenantMetadata | null>;
  update(tenant: TenantMetadata, expectedVersion: number): Promise<void>;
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
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: { PK: `TENANT#${tenant.tenantId}`, SK: "METADATA", entityType: "MIS_TENANT", ...tenant },
        ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") throw new TenantConflictError();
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
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: { PK: `TENANT#${tenant.tenantId}`, SK: "METADATA", entityType: "MIS_TENANT", ...tenant },
        ConditionExpression: "#version = :expectedVersion",
        ExpressionAttributeNames: { "#version": "version" },
        ExpressionAttributeValues: { ":expectedVersion": expectedVersion },
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") throw new TenantConflictError();
      throw error;
    }
  }
}
