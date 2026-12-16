import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";

export type RestoreStorageClass =
  | "S3_GLACIER_FLEXIBLE_RETRIEVAL"
  | "S3_GLACIER_DEEP_ARCHIVE";

export type RestoreOperationStatus = "REQUESTED" | "RESTORING" | "AVAILABLE" | "FAILED" | "EXPIRED";

export interface RestoreOperationInput {
  readonly tenantId: string;
  readonly restoreId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly recordVersion: number;
  readonly archiveRef: string;
  readonly transitionId: string;
  readonly digest: string;
  readonly storageClass: RestoreStorageClass;
  readonly requestedBy: string;
  readonly requestId: string;
  readonly restoreDays: number;
}

export interface RestoreOperation extends RestoreOperationInput {
  readonly status: RestoreOperationStatus;
  readonly attempts: number;
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly leaseId?: string;
  readonly leaseUntil?: number;
  readonly retryAt?: number;
  readonly availableUntil?: number;
  readonly lastErrorCode?: string;
}

export class RestoreOperationConflictError extends Error {
  constructor(message = "Restore operation conflicts with existing state.") {
    super(message);
    this.name = "RestoreOperationConflictError";
  }
}

function operationKey(input: Pick<RestoreOperationInput, "tenantId" | "restoreId">) {
  return {
    PK: "TENANT#" + input.tenantId,
    SK: "LIFECYCLE#RESTORE#" + input.restoreId,
  };
}

function sameRequest(operation: RestoreOperation, input: RestoreOperationInput): boolean {
  return operation.tenantId === input.tenantId &&
    operation.restoreId === input.restoreId &&
    operation.identityId === input.identityId &&
    operation.recordId === input.recordId &&
    operation.recordVersion === input.recordVersion &&
    operation.archiveRef === input.archiveRef &&
    operation.transitionId === input.transitionId &&
    operation.digest === input.digest &&
    operation.storageClass === input.storageClass &&
    operation.requestedBy === input.requestedBy &&
    operation.requestId === input.requestId &&
    operation.restoreDays === input.restoreDays;
}

/** Durable asynchronous Glacier restoration state on the existing MIS table. */
export class DynamoDbStorageRestoreLedger {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async create(input: RestoreOperationInput): Promise<RestoreOperation> {
    this.validateInput(input);
    const timestamp = this.now().toISOString();
    const operation: RestoreOperation = {
      ...input,
      status: "REQUESTED",
      attempts: 0,
      requestedAt: timestamp,
      updatedAt: timestamp,
    };
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          ...operationKey(input),
          entityType: "MIS_STORAGE_RESTORE_OPERATION",
          ...operation,
        },
        ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      }));
      return operation;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "ConditionalCheckFailedException") throw error;
      const existing = await this.get(input.tenantId, input.restoreId);
      if (!existing || !sameRequest(existing, input)) {
        throw new RestoreOperationConflictError("Restore ID is already used by a different request.");
      }
      return existing;
    }
  }

  async get(tenantId: string, restoreId: string): Promise<RestoreOperation | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: operationKey({ tenantId, restoreId }),
      ConsistentRead: true,
    }));
    if (!result.Item || result.Item.entityType !== "MIS_STORAGE_RESTORE_OPERATION") return null;
    const { PK: _pk, SK: _sk, entityType: _entityType, ...operation } = result.Item;
    return operation as RestoreOperation;
  }

  async claim(input: {
    readonly tenantId: string;
    readonly restoreId: string;
    readonly leaseId: string;
    readonly leaseSeconds: number;
  }): Promise<{ readonly operation: RestoreOperation; readonly leaseId: string } | null> {
    if (!input.tenantId.trim() || !input.restoreId.trim() || !input.leaseId.trim()) {
      throw new Error("Tenant, restore and lease identifiers are required.");
    }
    if (!Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 1 || input.leaseSeconds > 3600) {
      throw new Error("leaseSeconds must be an integer between 1 and 3600.");
    }
    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    try {
      const result = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: operationKey(input),
        UpdateExpression: "SET #status = :restoring, leaseId = :leaseId, leaseUntil = :leaseUntil, updatedAt = :updatedAt ADD attempts :one",
        ConditionExpression: "attribute_exists(PK) AND ((#status = :requested AND (attribute_not_exists(retryAt) OR retryAt <= :now)) OR (#status = :restoring AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)))",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":requested": "REQUESTED",
          ":restoring": "RESTORING",
          ":leaseId": input.leaseId,
          ":leaseUntil": nowEpoch + input.leaseSeconds,
          ":updatedAt": now.toISOString(),
          ":now": nowEpoch,
          ":one": 1,
        },
        ReturnValues: "ALL_NEW",
      }));
      if (!result.Attributes) throw new Error("Restore lease claim returned no operation.");
      const { PK: _pk, SK: _sk, entityType: _entityType, ...operation } = result.Attributes;
      return { operation: operation as RestoreOperation, leaseId: input.leaseId };
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return null;
      throw error;
    }
  }

  async markAvailable(input: {
    readonly tenantId: string;
    readonly restoreId: string;
    readonly leaseId: string;
    readonly availableDays: number;
  }): Promise<RestoreOperation> {
    if (!Number.isSafeInteger(input.availableDays) || input.availableDays < 1 || input.availableDays > 30) {
      throw new Error("availableDays must be an integer between 1 and 30.");
    }
    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    try {
      const result = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: operationKey(input),
        UpdateExpression: "SET #status = :available, availableUntil = :availableUntil, updatedAt = :updatedAt REMOVE leaseId, leaseUntil, retryAt, lastErrorCode",
        ConditionExpression: "#status = :restoring AND leaseId = :leaseId AND leaseUntil > :now",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":available": "AVAILABLE",
          ":restoring": "RESTORING",
          ":leaseId": input.leaseId,
          ":now": nowEpoch,
          ":availableUntil": nowEpoch + input.availableDays * 86_400,
          ":updatedAt": now.toISOString(),
        },
        ReturnValues: "ALL_NEW",
      }));
      if (!result.Attributes) throw new Error("Restore availability update returned no operation.");
      const { PK: _pk, SK: _sk, entityType: _entityType, ...operation } = result.Attributes;
      return operation as RestoreOperation;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new RestoreOperationConflictError("Restore lease is no longer valid.");
      }
      throw error;
    }
  }

  async releasePending(input: { readonly tenantId: string; readonly restoreId: string; readonly leaseId: string; readonly retryAt: number }): Promise<void> {
    if (!Number.isSafeInteger(input.retryAt) || input.retryAt < 0) throw new Error("retryAt must be a Unix timestamp.");
    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: operationKey(input),
        UpdateExpression: "SET #status = :requested, retryAt = :retryAt, updatedAt = :updatedAt REMOVE leaseId, leaseUntil",
        ConditionExpression: "#status = :restoring AND leaseId = :leaseId AND leaseUntil > :now",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":requested": "REQUESTED", ":restoring": "RESTORING", ":leaseId": input.leaseId,
          ":retryAt": input.retryAt, ":now": nowEpoch, ":updatedAt": now.toISOString(),
        },
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") throw new RestoreOperationConflictError("Restore lease is no longer valid.");
      throw error;
    }
  }

  async releaseForRetry(input: {
    readonly tenantId: string;
    readonly restoreId: string;
    readonly leaseId: string;
    readonly retryAt: number;
    readonly lastErrorCode: string;
    readonly maxAttempts: number;
  }): Promise<"RETRY" | "FAILED"> {
    if (!Number.isSafeInteger(input.retryAt) || input.retryAt < 0) throw new Error("retryAt must be a Unix timestamp.");
    if (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 50) {
      throw new Error("maxAttempts must be an integer between 1 and 50.");
    }
    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    try {
      const current = await this.get(input.tenantId, input.restoreId);
      if (!current || current.status !== "RESTORING" || current.leaseId !== input.leaseId ||
          typeof current.leaseUntil !== "number" || current.leaseUntil <= nowEpoch) {
        throw new RestoreOperationConflictError("Restore lease is no longer valid.");
      }
      const terminal = current.attempts >= input.maxAttempts;
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: operationKey(input),
        UpdateExpression: terminal
          ? "SET #status = :failed, lastErrorCode = :errorCode, updatedAt = :updatedAt REMOVE leaseId, leaseUntil, retryAt"
          : "SET #status = :requested, retryAt = :retryAt, lastErrorCode = :errorCode, updatedAt = :updatedAt REMOVE leaseId, leaseUntil",
        ConditionExpression: "#status = :restoring AND leaseId = :leaseId AND leaseUntil > :now AND attempts = :attempts",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":failed": "FAILED",
          ":requested": "REQUESTED",
          ":restoring": "RESTORING",
          ":leaseId": input.leaseId,
          ":now": nowEpoch,
          ":attempts": current.attempts,
          ":retryAt": input.retryAt,
          ":errorCode": input.lastErrorCode.slice(0, 80),
          ":updatedAt": now.toISOString(),
        },
      }));
      return terminal ? "FAILED" : "RETRY";
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new RestoreOperationConflictError("Restore lease or attempt count changed.");
      }
      throw error;
    }
  }

  async expireAvailable(input: { readonly tenantId: string; readonly restoreId: string }): Promise<boolean> {
    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: operationKey(input),
        UpdateExpression: "SET #status = :expired, updatedAt = :updatedAt REMOVE availableUntil",
        ConditionExpression: "#status = :available AND availableUntil <= :now",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":expired": "EXPIRED",
          ":available": "AVAILABLE",
          ":now": nowEpoch,
          ":updatedAt": now.toISOString(),
        },
      }));
      return true;
    } catch (error) {
      // A conditional failure may mean another worker already expired this
      // operation. A lost response may also hide a committed update. Confirm
      // the durable state before reporting the outcome.
      const current = await this.get(input.tenantId, input.restoreId);
      if (current?.status === "EXPIRED") return true;
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }

  private validateInput(input: RestoreOperationInput): void {
    for (const [name, value] of Object.entries({
      tenantId: input.tenantId,
      restoreId: input.restoreId,
      identityId: input.identityId,
      recordId: input.recordId,
      archiveRef: input.archiveRef,
      transitionId: input.transitionId,
      digest: input.digest,
      requestedBy: input.requestedBy,
      requestId: input.requestId,
    })) {
      if (!value.trim()) throw new Error(name + " is required.");
    }
    if (!Number.isSafeInteger(input.recordVersion) || input.recordVersion < 1) {
      throw new Error("recordVersion must be a positive integer.");
    }
    if (input.storageClass !== "S3_GLACIER_FLEXIBLE_RETRIEVAL" &&
        input.storageClass !== "S3_GLACIER_DEEP_ARCHIVE") {
      throw new Error("Only asynchronous Glacier storage classes require restore operations.");
    }
    if (!Number.isSafeInteger(input.restoreDays) || input.restoreDays < 1 || input.restoreDays > 30) {
      throw new Error("restoreDays must be an integer between 1 and 30.");
    }
  }
}
