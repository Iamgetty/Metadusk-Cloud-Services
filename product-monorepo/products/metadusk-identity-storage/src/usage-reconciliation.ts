import { randomUUID } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { McsOperatorContext } from "./auth.js";

export class UsageReconciliationAuthorizationError extends Error {
  constructor() { super("MCS usage reconciliation scope is required."); this.name = "UsageReconciliationAuthorizationError"; }
}
export class UsageReconciliationConflictError extends Error {
  constructor() { super("Tenant state or usage counter changed during reconciliation."); this.name = "UsageReconciliationConflictError"; }
}
export class UsageReconciliationTenantStateError extends Error {
  constructor() { super("Usage reconciliation requires a suspended tenant."); this.name = "UsageReconciliationTenantStateError"; }
}

export interface UsageReconciliationResult {
  readonly tenantId: string;
  readonly month: string;
  readonly eventCount: number;
  readonly recordedCount: number;
  readonly drift: number;
  /** True when the durable event count and monthly aggregate disagree. */
  readonly driftDetected: boolean;
  /** Operator-facing state; no external notification is implied. */
  readonly status: "IN_SYNC" | "DRIFT_DETECTED";
  readonly applied: boolean;
}

export class DynamoDbUsageReconciliationRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async inspect(tenantId: string, month: string): Promise<{
    readonly tenantVersion: number;
    readonly eventCount: number;
    readonly recordedCount: number;
  }> {
    const metadata = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: `TENANT#${tenantId}`, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (!metadata.Item || metadata.Item.status !== "SUSPENDED" || !Number.isSafeInteger(metadata.Item.version)) {
      throw new UsageReconciliationTenantStateError();
    }
    let eventCount = 0;
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        FilterExpression: "#month = :month AND #entityType = :eventType",
        ExpressionAttributeNames: { "#month": "month", "#entityType": "entityType" },
        ExpressionAttributeValues: {
          ":pk": `TENANT#${tenantId}`,
          ":prefix": "USAGE_EVENT#",
          ":month": month,
          ":eventType": "MIS_USAGE_EVENT",
        },
        ConsistentRead: true,
        Limit: 100,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }));
      eventCount += (page.Items ?? []).length;
      if (!Number.isSafeInteger(eventCount) || eventCount < 0) {
        throw new Error("Usage event count exceeds the supported integer range.");
      }
      cursor = page.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor);

    const monthly = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: `TENANT#${tenantId}`, SK: `USAGE#${month}` },
      ConsistentRead: true,
    }));
    const recordedValue = monthly.Item?.successfulRequests ?? 0;
    if (typeof recordedValue !== "number" || !Number.isSafeInteger(recordedValue) || recordedValue < 0) {
      throw new Error("Monthly usage counter is invalid; reconciliation stopped.");
    }
    return {
      tenantVersion: Number(metadata.Item.version),
      eventCount,
      recordedCount: recordedValue,
    };
  }

  async apply(input: {
    readonly tenantId: string;
    readonly month: string;
    readonly tenantVersion: number;
    readonly actorId: string;
    readonly expectedRecordedCount: number;
    readonly eventCount: number;
  }): Promise<void> {
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
              ConditionExpression: "#status = :suspended AND #version = :version",
              ExpressionAttributeNames: { "#status": "status", "#version": "version" },
              ExpressionAttributeValues: { ":suspended": "SUSPENDED", ":version": input.tenantVersion },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${input.tenantId}`, SK: `USAGE#${input.month}` },
              UpdateExpression: "SET successfulRequests = :eventCount",
              ConditionExpression: "attribute_not_exists(successfulRequests) OR successfulRequests = :expected",
              ExpressionAttributeValues: {
                ":eventCount": input.eventCount,
                ":expected": input.expectedRecordedCount,
              },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: {
                PK: `TENANT#${input.tenantId}`,
                SK: `USAGE_RECONCILIATION#${input.month}#${randomUUID()}`,
                entityType: "MIS_USAGE_RECONCILIATION",
                tenantId: input.tenantId,
                month: input.month,
                previousCount: input.expectedRecordedCount,
                reconciledCount: input.eventCount,
                drift: input.eventCount - input.expectedRecordedCount,
                appliedBy: input.actorId,
                appliedAt: new Date().toISOString(),
              },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        throw new UsageReconciliationConflictError();
      }
      throw error;
    }
  }
}

/** Reconciles monthly request counters against durable admitted usage events. */
export class UsageReconciliationService {
  constructor(private readonly repository: DynamoDbUsageReconciliationRepository) {}

  async reconcileTenant(context: McsOperatorContext, tenantId: string, month: string, apply = false): Promise<UsageReconciliationResult> {
    if (!context?.actorId || !context.scopes.includes("mcs.mis.usage.reconcile")) {
      throw new UsageReconciliationAuthorizationError();
    }
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new Error("tenantId is invalid.");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("month must use YYYY-MM.");
    if (typeof apply !== "boolean") throw new Error("apply must be boolean.");
    const inspected = await this.repository.inspect(tenantId, month);
    const drift = inspected.eventCount - inspected.recordedCount;
    if (apply && drift !== 0) {
      await this.repository.apply({
        tenantId, month,
        tenantVersion: inspected.tenantVersion,
        actorId: context.actorId,
        expectedRecordedCount: inspected.recordedCount,
        eventCount: inspected.eventCount,
      });
    }
    const driftDetected = drift !== 0;
    return {
      tenantId, month,
      eventCount: inspected.eventCount,
      recordedCount: inspected.recordedCount,
      drift,
      driftDetected,
      status: driftDetected ? "DRIFT_DETECTED" : "IN_SYNC",
      applied: apply && driftDetected,
    };
  }
}
