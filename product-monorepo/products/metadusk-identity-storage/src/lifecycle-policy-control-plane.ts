import {
  GetCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { assertOpaqueId } from "./validation.js";

export interface McsLifecycleOperatorContext {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly scopes: readonly string[];
}

export interface SubmitLifecyclePolicyInput {
  readonly identityId: string;
  readonly recordId: string;
  readonly legalHold: boolean;
  readonly archivalApproved: boolean;
  readonly containsRawIdentityDocument: boolean;
  readonly retentionExpiresAt: string | null;
  readonly expectedVersion?: number;
}

export interface LifecyclePolicyRecord extends SubmitLifecyclePolicyInput {
  readonly tenantId: string;
  readonly approvalStatus: "PENDING" | "APPROVED";
  readonly version: number;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
}

export class LifecyclePolicyAuthorizationError extends Error {
  constructor() {
    super("MCS lifecycle policy authorization is required.");
    this.name = "LifecyclePolicyAuthorizationError";
  }
}

export class LifecyclePolicyConflictError extends Error {
  constructor(message = "Lifecycle policy version or approval state changed.") {
    super(message);
    this.name = "LifecyclePolicyConflictError";
  }
}

/**
 * Internal MCS-only policy authoring and two-person approval control plane.
 * This module is not exposed through the public MIS API.
 */
export class DynamoDbLifecyclePolicyControlPlane {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async submit(
    context: McsLifecycleOperatorContext,
    input: SubmitLifecyclePolicyInput,
  ): Promise<LifecyclePolicyRecord> {
    this.requireScope(context, "mcs.mis.lifecycle.policies.manage");
    assertOpaqueId(input.identityId, "identityId");
    assertOpaqueId(input.recordId, "recordId");
    if (typeof input.legalHold !== "boolean" ||
        typeof input.archivalApproved !== "boolean" ||
        typeof input.containsRawIdentityDocument !== "boolean") {
      throw new Error("Lifecycle policy flags must be boolean.");
    }
    if (input.retentionExpiresAt !== null &&
        (!Number.isFinite(Date.parse(input.retentionExpiresAt)) ||
         Date.parse(input.retentionExpiresAt) <= this.now().getTime())) {
      throw new Error("retentionExpiresAt must be a valid future timestamp or null.");
    }
    if (input.expectedVersion !== undefined &&
        (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)) {
      throw new Error("expectedVersion must be a positive integer.");
    }

    const tenantId = context.tenantId;
    const timestamp = this.now().toISOString();
    const key = this.policyKey(tenantId, input.identityId, input.recordId);
    let createdAt = timestamp;
    let version = 1;
    if (input.expectedVersion !== undefined) {
      const existing = await this.client.send(new GetCommand({
        TableName: this.tableName,
        Key: key,
        ConsistentRead: true,
      }));
      if (!existing.Item ||
          existing.Item.entityType !== "MIS_LIFECYCLE_POLICY" ||
          existing.Item.tenantId !== tenantId ||
          existing.Item.identityId !== input.identityId ||
          existing.Item.recordId !== input.recordId ||
          existing.Item.version !== input.expectedVersion) {
        throw new LifecyclePolicyConflictError();
      }
      createdAt = String(existing.Item.createdAt ?? timestamp);
      version = input.expectedVersion + 1;
    }

    const policy: LifecyclePolicyRecord = {
      tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
      legalHold: input.legalHold,
      archivalApproved: input.archivalApproved,
      containsRawIdentityDocument: input.containsRawIdentityDocument,
      retentionExpiresAt: input.retentionExpiresAt,
      approvalStatus: "PENDING",
      version,
      createdBy: context.subjectId,
      createdAt,
      updatedAt: timestamp,
    };
    const audit = this.auditItem(tenantId, input.identityId, input.recordId, version, {
      action: "POLICY_SUBMITTED",
      actorId: context.subjectId,
      occurredAt: timestamp,
    });

    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: { ...key, entityType: "MIS_LIFECYCLE_POLICY", ...policy },
              ...(input.expectedVersion === undefined
                ? { ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)" }
                : {
                    ConditionExpression: "#version = :expectedVersion",
                    ExpressionAttributeNames: { "#version": "version" },
                    ExpressionAttributeValues: { ":expectedVersion": input.expectedVersion },
                  }),
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: audit,
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        throw new LifecyclePolicyConflictError();
      }
      throw error;
    }
    return policy;
  }

  async approve(
    context: McsLifecycleOperatorContext,
    input: { readonly identityId: string; readonly recordId: string; readonly expectedVersion: number },
  ): Promise<LifecyclePolicyRecord> {
    this.requireScope(context, "mcs.mis.lifecycle.policies.approve");
    assertOpaqueId(input.identityId, "identityId");
    assertOpaqueId(input.recordId, "recordId");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new Error("expectedVersion must be a positive integer.");
    }

    const tenantId = context.tenantId;
    const key = this.policyKey(tenantId, input.identityId, input.recordId);
    const currentResult = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: key,
      ConsistentRead: true,
    }));
    const current = currentResult.Item;
    if (!current ||
        current.entityType !== "MIS_LIFECYCLE_POLICY" ||
        current.tenantId !== tenantId ||
        current.identityId !== input.identityId ||
        current.recordId !== input.recordId ||
        current.version !== input.expectedVersion ||
        current.approvalStatus !== "PENDING") {
      throw new LifecyclePolicyConflictError();
    }
    if (current.createdBy === context.subjectId) {
      throw new LifecyclePolicyAuthorizationError();
    }

    const timestamp = this.now().toISOString();
    const nextVersion = input.expectedVersion + 1;
    const audit = this.auditItem(tenantId, input.identityId, input.recordId, nextVersion, {
      action: "POLICY_APPROVED",
      actorId: context.subjectId,
      occurredAt: timestamp,
      previousVersion: input.expectedVersion,
    });
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: key,
              UpdateExpression: "SET approvalStatus = :approved, approvedBy = :approver, approvedAt = :approvedAt, updatedAt = :updatedAt ADD #version :one",
              ConditionExpression: "#version = :expectedVersion AND approvalStatus = :pending AND createdBy <> :approver",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: {
                ":approved": "APPROVED",
                ":pending": "PENDING",
                ":approver": context.subjectId,
                ":approvedAt": timestamp,
                ":updatedAt": timestamp,
                ":expectedVersion": input.expectedVersion,
                ":one": 1,
              },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: audit,
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        throw new LifecyclePolicyConflictError();
      }
      throw error;
    }
    return {
      tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
      legalHold: Boolean(current.legalHold),
      archivalApproved: Boolean(current.archivalApproved),
      containsRawIdentityDocument: Boolean(current.containsRawIdentityDocument),
      retentionExpiresAt: (current.retentionExpiresAt as string | null | undefined) ?? null,
      approvalStatus: "APPROVED",
      version: nextVersion,
      createdBy: String(current.createdBy),
      createdAt: String(current.createdAt),
      updatedAt: timestamp,
      approvedBy: context.subjectId,
      approvedAt: timestamp,
    };
  }

  private requireScope(context: McsLifecycleOperatorContext, scope: string): void {
    if (!context?.tenantId || !context.subjectId || !Array.isArray(context.scopes)) {
      throw new LifecyclePolicyAuthorizationError();
    }
    assertOpaqueId(context.tenantId, "tenantId");
    if (!context.scopes.includes(scope)) throw new LifecyclePolicyAuthorizationError();
  }

  private policyKey(tenantId: string, identityId: string, recordId: string) {
    return {
      PK: "TENANT#" + tenantId,
      SK: "LIFECYCLE_POLICY#IDENTITY#" + identityId + "#RECORD#" + recordId,
    };
  }

  private auditItem(
    tenantId: string,
    identityId: string,
    recordId: string,
    version: number,
    details: { readonly action: string; readonly actorId: string; readonly occurredAt: string; readonly previousVersion?: number },
  ) {
    return {
      PK: "TENANT#" + tenantId,
      SK: "LIFECYCLE_POLICY_AUDIT#IDENTITY#" + identityId + "#RECORD#" + recordId + "#V#" + version,
      entityType: "MIS_LIFECYCLE_POLICY_AUDIT",
      tenantId,
      identityId,
      recordId,
      policyVersion: version,
      ...details,
    };
  }
}
