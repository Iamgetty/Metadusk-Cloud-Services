import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { lifecycleRecordDigest, type LifecycleRecord } from "./storage-transition.js";

export type WarmMoveResult = "MOVED" | "ALREADY_WARM" | "CONFLICT";

function partitionKey(tenantId: string, identityId: string): string {
  return `TENANT#${tenantId}#IDENTITY#${identityId}`;
}
function recordSort(recordId: string): string {
  return `RECORD#${recordId}`;
}
function isConditionalFailure(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "TransactionCanceledException" || error.name === "ConditionalCheckFailedException");
}

/**
 * Moves the record payload from the hot table to a separate DynamoDB table
 * (configured as STANDARD_INFREQUENT_ACCESS in reviewed IaC). A metadata-only
 * pointer remains in the hot table so the existing identity-partition Query
 * and pagination contract stays stable.
 *
 * Both tables must be in the same AWS account and region for the transaction.
 * The move is atomic: the warm payload is created and the hot payload is
 * removed in one TransactWriteItems request. Tenant storage accounting is
 * unchanged because the payload remains customer data in the warm tier.
 */
export class DynamoDbWarmStorageMover {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly hotTableName: string,
    private readonly warmTableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!hotTableName.trim() || !warmTableName.trim() || hotTableName === warmTableName) {
      throw new Error("Distinct hot and warm DynamoDB table names are required.");
    }
  }

  async rehydrateToHot(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly expectedVersion: number;
    readonly transitionId: string;
  }): Promise<"REHYDRATED" | "ALREADY_HOT" | "CONFLICT"> {
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(input.tenantId) ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(input.identityId) ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(input.recordId) ||
        !/^[A-Za-z0-9_-]{12,128}$/.test(input.transitionId) ||
        !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new Error("Warm rehydration identity and expected version are invalid.");
    }
    const key = { PK: partitionKey(input.tenantId, input.identityId), SK: recordSort(input.recordId) };
    const [hotResult, tenantResult] = await Promise.all([
      this.client.send(new GetCommand({ TableName: this.hotTableName, Key: key, ConsistentRead: true })),
      this.client.send(new GetCommand({
        TableName: this.hotTableName,
        Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
        ConsistentRead: true,
      })),
    ]);
    const pointer = hotResult.Item;
    if (!pointer || pointer.entityType !== "IDENTITY_RECORD" ||
        pointer.tenantId !== input.tenantId || pointer.identityId !== input.identityId ||
        pointer.recordId !== input.recordId || pointer.version !== input.expectedVersion) return "CONFLICT";
    if (pointer.storageState !== "WARM") {
      return pointer.storageState === undefined || pointer.storageState === "HOT" ? "ALREADY_HOT" : "CONFLICT";
    }
    if (pointer.warmTransitionId !== input.transitionId || typeof pointer.warmDigest !== "string" ||
        !tenantResult.Item || tenantResult.Item.status !== "ACTIVE" ||
        !Number.isSafeInteger(tenantResult.Item.version)) return "CONFLICT";

    const warmResult = await this.client.send(new GetCommand({
      TableName: this.warmTableName, Key: key, ConsistentRead: true,
    }));
    const warm = warmResult.Item;
    if (!warm || warm.entityType !== "IDENTITY_RECORD" ||
        warm.tenantId !== input.tenantId || warm.identityId !== input.identityId ||
        warm.recordId !== input.recordId || warm.version !== input.expectedVersion ||
        warm.storageState !== "WARM" || warm.warmTransitionId !== input.transitionId ||
        warm.warmDigest !== pointer.warmDigest ||
        lifecycleRecordDigest(warm as unknown as LifecycleRecord) !== pointer.warmDigest) return "CONFLICT";

    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.hotTableName,
              Key: key,
              UpdateExpression: "SET #data = :data, storageState = :hot, rehydratedFromWarmTransitionId = :transitionId, rehydratedAt = :rehydratedAt REMOVE warmTransitionId, warmDigest, warmMarkedAt",
              ConditionExpression: "#version = :expectedVersion AND storageState = :warm AND warmTransitionId = :transitionId AND warmDigest = :digest",
              ExpressionAttributeNames: { "#data": "data", "#version": "version" },
              ExpressionAttributeValues: {
                ":data": warm.data, ":hot": "HOT", ":warm": "WARM",
                ":transitionId": input.transitionId, ":rehydratedAt": this.now().toISOString(),
                ":expectedVersion": input.expectedVersion, ":digest": pointer.warmDigest,
              },
            },
          },
          {
            Delete: {
              TableName: this.warmTableName,
              Key: key,
              ConditionExpression: "#version = :expectedVersion AND storageState = :warm AND warmTransitionId = :transitionId AND warmDigest = :digest",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: {
                ":expectedVersion": input.expectedVersion, ":warm": "WARM",
                ":transitionId": input.transitionId, ":digest": pointer.warmDigest,
              },
            },
          },
          {
            ConditionCheck: {
              TableName: this.hotTableName,
              Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
              ConditionExpression: "#status = :active AND #version = :tenantVersion",
              ExpressionAttributeNames: { "#status": "status", "#version": "version" },
              ExpressionAttributeValues: { ":active": "ACTIVE", ":tenantVersion": tenantResult.Item.version },
            },
          },
        ],
      }));
      return "REHYDRATED";
    } catch (error) {
      if (isConditionalFailure(error)) {
        const latest = await this.client.send(new GetCommand({ TableName: this.hotTableName, Key: key, ConsistentRead: true }));
        if (latest.Item?.version === input.expectedVersion &&
            (latest.Item.storageState === undefined || latest.Item.storageState === "HOT")) return "ALREADY_HOT";
        return "CONFLICT";
      }
      throw error;
    }
  }

  async moveToWarm(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly expectedVersion: number;
    readonly transitionId: string;
  }): Promise<WarmMoveResult> {
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(input.tenantId) ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(input.identityId) ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(input.recordId) ||
        !/^[A-Za-z0-9_-]{12,128}$/.test(input.transitionId) ||
        !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new Error("Warm transition identity and expected version are invalid.");
    }

    const key = { PK: partitionKey(input.tenantId, input.identityId), SK: recordSort(input.recordId) };
    const [sourceResult, tenantResult] = await Promise.all([
      this.client.send(new GetCommand({ TableName: this.hotTableName, Key: key, ConsistentRead: true })),
      this.client.send(new GetCommand({
        TableName: this.hotTableName,
        Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
        ConsistentRead: true,
      })),
    ]);
    const source = sourceResult.Item;
    if (!source || source.entityType !== "IDENTITY_RECORD" ||
        source.tenantId !== input.tenantId || source.identityId !== input.identityId ||
        source.recordId !== input.recordId || source.version !== input.expectedVersion ||
        !source.data || typeof source.data !== "object") {
      return "CONFLICT";
    }

    if (source.storageState === "WARM") {
      if (source.warmTransitionId !== input.transitionId || typeof source.warmDigest !== "string") return "CONFLICT";
      const warm = await this.client.send(new GetCommand({ TableName: this.warmTableName, Key: key, ConsistentRead: true }));
      if (!warm.Item || warm.Item.warmTransitionId !== input.transitionId ||
          warm.Item.warmDigest !== source.warmDigest || warm.Item.version !== input.expectedVersion) return "CONFLICT";
      const digest = lifecycleRecordDigest(warm.Item as unknown as LifecycleRecord);
      return digest === source.warmDigest ? "ALREADY_WARM" : "CONFLICT";
    }

    if ((source.storageState !== undefined && source.storageState !== "HOT") ||
        !tenantResult.Item || tenantResult.Item.status !== "ACTIVE" ||
        !Number.isSafeInteger(tenantResult.Item.version)) return "CONFLICT";

    const record = source as unknown as LifecycleRecord;
    const digest = lifecycleRecordDigest(record);
    const timestamp = this.now().toISOString();
    const warmItem = {
      ...source,
      storageState: "WARM",
      warmTransitionId: input.transitionId,
      warmDigest: digest,
      warmMarkedAt: timestamp,
    };

    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.warmTableName,
              Item: warmItem,
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
          {
            Update: {
              TableName: this.hotTableName,
              Key: key,
              UpdateExpression: "SET storageState = :warm, warmTransitionId = :transitionId, warmDigest = :digest, warmMarkedAt = :markedAt REMOVE #data",
              ConditionExpression: "#version = :expectedVersion AND (attribute_not_exists(storageState) OR storageState = :hot)",
              ExpressionAttributeNames: { "#version": "version", "#data": "data" },
              ExpressionAttributeValues: {
                ":warm": "WARM", ":transitionId": input.transitionId, ":digest": digest,
                ":markedAt": timestamp, ":expectedVersion": input.expectedVersion, ":hot": "HOT",
              },
            },
          },
          {
            ConditionCheck: {
              TableName: this.hotTableName,
              Key: { PK: `TENANT#${input.tenantId}`, SK: "METADATA" },
              ConditionExpression: "#status = :active AND #version = :tenantVersion",
              ExpressionAttributeNames: { "#status": "status", "#version": "version" },
              ExpressionAttributeValues: { ":active": "ACTIVE", ":tenantVersion": tenantResult.Item.version },
            },
          },
        ],
      }));
      return "MOVED";
    } catch (error) {
      if (isConditionalFailure(error)) {
        const [latestHot, latestWarm] = await Promise.all([
          this.client.send(new GetCommand({ TableName: this.hotTableName, Key: key, ConsistentRead: true })),
          this.client.send(new GetCommand({ TableName: this.warmTableName, Key: key, ConsistentRead: true })),
        ]);
        if (latestHot.Item?.storageState === "WARM" &&
            latestHot.Item.warmTransitionId === input.transitionId &&
            latestHot.Item.warmDigest === digest &&
            latestWarm.Item?.warmTransitionId === input.transitionId &&
            latestWarm.Item.warmDigest === digest &&
            lifecycleRecordDigest(latestWarm.Item as unknown as LifecycleRecord) === digest) {
          return "ALREADY_WARM";
        }
        return "CONFLICT";
      }
      throw error;
    }
  }
}
