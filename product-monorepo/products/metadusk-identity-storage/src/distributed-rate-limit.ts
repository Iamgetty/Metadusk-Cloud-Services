import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";

export class TenantRateLimitExceededError extends Error {
  constructor() {
    super("Tenant request rate limit exceeded.");
    this.name = "TenantRateLimitExceededError";
  }
}

export interface TenantRateLimiter {
  consume(tenantId: string, now: Date, limit: number, windowMs: number): Promise<void>;
}

/**
 * Cross-instance fixed-window limiter. One tenant-scoped counter item is reused
 * for every window, so it does not depend on DynamoDB TTL being enabled.
 */
export class DynamoDbTenantRateLimiter implements TenantRateLimiter {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async consume(tenantId: string, now: Date, limit: number, windowMs: number): Promise<void> {
    if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new Error("Invalid tenant ID for rate limiting.");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Rate limit must be a positive integer.");
    if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > 3_600_000) {
      throw new Error("Rate-limit window must be between one second and one hour.");
    }
    const windowStart = Math.floor(now.getTime() / windowMs) * windowMs;
    const key = { PK: `TENANT#${tenantId}`, SK: "RATE#MIS_API" };
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: key,
        UpdateExpression: "SET #windowStart = :windowStart, #requestCount = :one",
        ConditionExpression: "attribute_not_exists(#windowStart) OR #windowStart < :windowStart",
        ExpressionAttributeNames: { "#windowStart": "windowStartEpochMs", "#requestCount": "requestCount" },
        ExpressionAttributeValues: { ":windowStart": windowStart, ":one": 1 },
      }));
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "ConditionalCheckFailedException") throw error;
    }

    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: key,
        UpdateExpression: "SET #requestCount = #requestCount + :one",
        ConditionExpression: "#windowStart = :windowStart AND #requestCount < :limit",
        ExpressionAttributeNames: { "#windowStart": "windowStartEpochMs", "#requestCount": "requestCount" },
        ExpressionAttributeValues: { ":windowStart": windowStart, ":one": 1, ":limit": limit },
      }));
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
        throw new TenantRateLimitExceededError();
      }
      throw error;
    }
  }
}
