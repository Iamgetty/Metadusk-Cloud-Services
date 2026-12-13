import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";

export type LifecycleOperationStage =
  | "REQUESTED"
  | "COPYING"
  | "DESTINATION_VERIFIED"
  | "SOURCE_COMMITTED"
  | "COMPLETED";

export interface LifecycleOperationInput {
  readonly tenantId: string;
  readonly transitionId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly expectedVersion: number;
  readonly destination: string;
}

export interface LifecycleOperation extends LifecycleOperationInput {
  readonly stage: LifecycleOperationStage;
  readonly attempts: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly leaseId?: string;
  readonly leaseUntil?: number;
  readonly digest?: string;
  readonly destinationRef?: string;
  readonly lastErrorCode?: string;
}

export interface LifecycleOperationLease {
  readonly operation: LifecycleOperation;
  readonly leaseId: string;
}

export class LifecycleOperationConflictError extends Error {
  constructor(message = "Lifecycle operation conflicts with an existing operation.") {
    super(message);
    this.name = "LifecycleOperationConflictError";
  }
}

function keys(input: Pick<LifecycleOperationInput, "tenantId" | "transitionId">) {
  return {
    PK: "TENANT#" + input.tenantId,
    SK: "LIFECYCLE#TRANSITION#" + input.transitionId,
  };
}

function sameOperation(operation: LifecycleOperation, input: LifecycleOperationInput): boolean {
  return operation.tenantId === input.tenantId &&
    operation.transitionId === input.transitionId &&
    operation.identityId === input.identityId &&
    operation.recordId === input.recordId &&
    operation.expectedVersion === input.expectedVersion &&
    operation.destination === input.destination;
}

/**
 * Durable, tenant-partitioned lifecycle operation ledger on the existing MIS
 * single table. It stores identifiers, state and integrity metadata only;
 * identity payloads and credentials never enter this ledger.
 */
export class DynamoDbLifecycleOperationLedger {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async create(input: LifecycleOperationInput): Promise<LifecycleOperation> {
    this.validateInput(input);
    const timestamp = this.now().toISOString();
    const operation: LifecycleOperation = {
      ...input,
      stage: "REQUESTED",
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    try {
      await this.client.send(new PutCommand({
        TableName: this.tableName,
        Item: { ...keys(input), entityType: "MIS_LIFECYCLE_OPERATION", ...operation },
        ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      }));
      return operation;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "ConditionalCheckFailedException") throw error;
      const existing = await this.get(input.tenantId, input.transitionId);
      if (!existing || !sameOperation(existing, input)) throw new LifecycleOperationConflictError();
      return existing;
    }
  }

  async get(tenantId: string, transitionId: string): Promise<LifecycleOperation | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: keys({ tenantId, transitionId }),
      ConsistentRead: true,
    }));
    if (!result.Item || result.Item.entityType !== "MIS_LIFECYCLE_OPERATION") return null;
    const { PK: _pk, SK: _sk, entityType: _entityType, ...operation } = result.Item;
    return operation as LifecycleOperation;
  }

  /**
   * Claims a new or abandoned operation. An unexpired lease prevents a
   * competing worker; completed operations are never claimable.
   */
  async claim(input: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly leaseId: string;
    readonly leaseSeconds: number;
  }): Promise<LifecycleOperationLease | null> {
    if (!input.tenantId.trim() || !input.transitionId.trim() || !input.leaseId.trim()) {
      throw new Error("Tenant, transition and lease identifiers are required.");
    }
    if (!Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 1 || input.leaseSeconds > 3600) {
      throw new Error("leaseSeconds must be an integer between 1 and 3600.");
    }
    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    try {
      const result = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: keys(input),
        UpdateExpression: "SET leaseId = :leaseId, leaseUntil = :leaseUntil, updatedAt = :updatedAt ADD attempts :one",
        ConditionExpression: "attribute_exists(PK) AND #stage <> :completed AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)",
        ExpressionAttributeNames: { "#stage": "stage" },
        ExpressionAttributeValues: {
          ":leaseId": input.leaseId,
          ":leaseUntil": nowEpoch + input.leaseSeconds,
          ":updatedAt": now.toISOString(),
          ":completed": "COMPLETED",
          ":now": nowEpoch,
          ":one": 1,
        },
        ReturnValues: "ALL_NEW",
      }));
      if (!result.Attributes) throw new Error("Lifecycle lease claim returned no operation.");
      const { PK: _pk, SK: _sk, entityType: _entityType, ...operation } = result.Attributes;
      return { operation: operation as LifecycleOperation, leaseId: input.leaseId };
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return null;
      throw error;
    }
  }

  async advance(input: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly leaseId: string;
    readonly expectedStage: LifecycleOperationStage;
    readonly nextStage: LifecycleOperationStage;
    readonly digest?: string;
    readonly destinationRef?: string;
  }): Promise<LifecycleOperation> {
    const allowed: Record<LifecycleOperationStage, LifecycleOperationStage | null> = {
      REQUESTED: "COPYING",
      COPYING: "DESTINATION_VERIFIED",
      DESTINATION_VERIFIED: "SOURCE_COMMITTED",
      SOURCE_COMMITTED: "COMPLETED",
      COMPLETED: null,
    };
    if (allowed[input.expectedStage] !== input.nextStage) {
      throw new Error("Invalid lifecycle operation stage transition.");
    }
    if (!input.leaseId.trim()) throw new Error("leaseId is required.");
    const now = this.now();
    const names: Record<string, string> = { "#stage": "stage" };
    const values: Record<string, unknown> = {
      ":expected": input.expectedStage,
      ":next": input.nextStage,
      ":leaseId": input.leaseId,
      ":now": Math.floor(now.getTime() / 1000),
      ":updatedAt": now.toISOString(),
    };
    let update = "SET #stage = :next, updatedAt = :updatedAt";
    if (input.digest !== undefined) {
      names["#digest"] = "digest";
      values[":digest"] = input.digest;
      update += ", #digest = :digest";
    }
    if (input.destinationRef !== undefined) {
      names["#destinationRef"] = "destinationRef";
      values[":destinationRef"] = input.destinationRef;
      update += ", #destinationRef = :destinationRef";
    }
    try {
      const result = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: keys(input),
        UpdateExpression: update,
        ConditionExpression: "#stage = :expected AND leaseId = :leaseId AND leaseUntil > :now",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      }));
      if (!result.Attributes) throw new Error("Lifecycle stage update returned no operation.");
      const { PK: _pk, SK: _sk, entityType: _entityType, ...operation } = result.Attributes;
      return operation as LifecycleOperation;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new LifecycleOperationConflictError("Lifecycle lease or expected stage is no longer valid.");
      }
      throw error;
    }
  }

  async release(input: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly leaseId: string;
    readonly lastErrorCode?: string;
  }): Promise<void> {
    const now = this.now();
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {
      ":leaseId": input.leaseId,
      ":updatedAt": now.toISOString(),
    };
    let update = "SET updatedAt = :updatedAt REMOVE leaseId, leaseUntil";
    if (input.lastErrorCode !== undefined) {
      names["#lastErrorCode"] = "lastErrorCode";
      values[":lastErrorCode"] = input.lastErrorCode.slice(0, 80);
      update = "SET updatedAt = :updatedAt, #lastErrorCode = :lastErrorCode REMOVE leaseId, leaseUntil";
    }
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: keys(input),
        UpdateExpression: update,
        ConditionExpression: "leaseId = :leaseId",
        ...(Object.keys(names).length === 0 ? {} : { ExpressionAttributeNames: names }),
        ExpressionAttributeValues: values,
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new LifecycleOperationConflictError("Lifecycle lease is no longer owned by this worker.");
      }
      throw error;
    }
  }

  private validateInput(input: LifecycleOperationInput): void {
    for (const [name, value] of Object.entries({
      tenantId: input.tenantId,
      transitionId: input.transitionId,
      identityId: input.identityId,
      recordId: input.recordId,
      destination: input.destination,
    })) {
      if (!value.trim()) throw new Error(name + " is required.");
    }
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new Error("expectedVersion must be a positive integer.");
    }
  }
}
