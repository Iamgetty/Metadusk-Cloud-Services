import { randomUUID } from "node:crypto";
import { QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { MeteredOperation, UsageEvent } from "./usage-metering.js";
import type { McsOperatorContext } from "./auth.js";

export interface PendingUsageEvent extends UsageEvent {
  readonly month: string;
  readonly deliveryStatus: "PENDING" | "PROCESSING" | "DELIVERED" | "DEAD_LETTER";
  readonly admittedAt: string;
  readonly attempts?: number;
  readonly leaseId?: string;
  readonly leaseUntil?: string;
  readonly nextAttemptAt?: string;
  readonly deliveredAt?: string;
}

export interface UsageOutboxCursor {
  readonly PK: string;
  readonly SK: string;
}
export interface UsageOutboxPage {
  readonly events: readonly PendingUsageEvent[];
  readonly nextCursor?: UsageOutboxCursor;
  /** Number of items evaluated by DynamoDB, including filtered-out items. */
  readonly evaluatedCount: number;
}
export interface UsageOutboxRepository {
  listPending(tenantId: string, limit: number, cursor?: UsageOutboxCursor): Promise<UsageOutboxPage>;
  claim(tenantId: string, eventId: string, leaseId: string, now: string, leaseUntil: string): Promise<PendingUsageEvent | null>;
  markDelivered(tenantId: string, eventId: string, leaseId: string, deliveredAt: string): Promise<boolean>;
  releaseForRetry(tenantId: string, eventId: string, leaseId: string, failedAt: string, retryAt: string, deadLetter: boolean): Promise<boolean>;
}

function assertTenantId(tenantId: string): void {
  if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new Error("tenantId is invalid.");
}
function assertEventId(eventId: string): void {
  if (!/^[A-Za-z0-9_-]{12,128}$/.test(eventId)) throw new Error("eventId is invalid.");
}

/**
 * DynamoDB-backed at-least-once outbox. Consumers MUST be idempotent on the composite tenantId + eventId:
 * a worker can crash after downstream acceptance but before marking DELIVERED.
 */
export class DynamoDbUsageOutboxRepository implements UsageOutboxRepository {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async listPending(tenantId: string, limit: number, cursor?: UsageOutboxCursor): Promise<UsageOutboxPage> {
    assertTenantId(tenantId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100.");
    if (cursor && (cursor.PK !== `TENANT#${tenantId}` || !cursor.SK.startsWith("USAGE_EVENT#"))) {
      throw new Error("Usage outbox cursor does not belong to the tenant event partition.");
    }
    const result = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :eventPrefix)",
      FilterExpression: "(#deliveryStatus = :pending AND (attribute_not_exists(nextAttemptAt) OR nextAttemptAt <= :now)) OR (#deliveryStatus = :processing AND leaseUntil <= :now)",
      ExpressionAttributeNames: { "#deliveryStatus": "deliveryStatus" },
      ExpressionAttributeValues: {
        ":pk": `TENANT#${tenantId}`,
        ":eventPrefix": "USAGE_EVENT#",
        ":pending": "PENDING",
        ":processing": "PROCESSING",
        ":now": new Date().toISOString(),
      },
      Limit: limit,
      ScanIndexForward: true,
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }));
    const next = result.LastEvaluatedKey as UsageOutboxCursor | undefined;
    return {
      events: (result.Items ?? []) as PendingUsageEvent[],
      ...(next ? { nextCursor: next } : {}),
      evaluatedCount: result.ScannedCount ?? result.Count ?? 0,
    };
  }

  async claim(tenantId: string, eventId: string, leaseId: string, now: string, leaseUntil: string): Promise<PendingUsageEvent | null> {
    assertTenantId(tenantId);
    assertEventId(eventId);
    if (!/^[A-Za-z0-9_-]{12,128}$/.test(leaseId)) throw new Error("leaseId is invalid.");
    if (!Number.isFinite(Date.parse(now)) || !Number.isFinite(Date.parse(leaseUntil)) || Date.parse(leaseUntil) <= Date.parse(now)) {
      throw new Error("leaseUntil must be later than now.");
    }
    try {
      const result = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `TENANT#${tenantId}`, SK: `USAGE_EVENT#${eventId}` },
        UpdateExpression: "SET #deliveryStatus = :processing, leaseId = :leaseId, leaseUntil = :leaseUntil, updatedAt = :now ADD attempts :one REMOVE nextAttemptAt",
        ConditionExpression: "attribute_exists(PK) AND ((#deliveryStatus = :pending AND (attribute_not_exists(nextAttemptAt) OR nextAttemptAt <= :now)) OR (#deliveryStatus = :processing AND leaseUntil <= :now))",
        ExpressionAttributeNames: { "#deliveryStatus": "deliveryStatus" },
        ExpressionAttributeValues: {
          ":processing": "PROCESSING", ":pending": "PENDING", ":leaseId": leaseId,
          ":leaseUntil": leaseUntil, ":now": now, ":one": 1,
        },
        ReturnValues: "ALL_NEW",
      }));
      return result.Attributes as PendingUsageEvent;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return null;
      throw error;
    }
  }

  async markDelivered(tenantId: string, eventId: string, leaseId: string, deliveredAt: string): Promise<boolean> {
    assertTenantId(tenantId); assertEventId(eventId);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `TENANT#${tenantId}`, SK: `USAGE_EVENT#${eventId}` },
        UpdateExpression: "SET #deliveryStatus = :delivered, deliveredAt = :deliveredAt REMOVE leaseId, leaseUntil, lastError",
        ConditionExpression: "#deliveryStatus = :processing AND leaseId = :leaseId",
        ExpressionAttributeNames: { "#deliveryStatus": "deliveryStatus" },
        ExpressionAttributeValues: { ":delivered": "DELIVERED", ":processing": "PROCESSING", ":leaseId": leaseId, ":deliveredAt": deliveredAt },
      }));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }

  async listDeadLetters(tenantId: string, limit: number, cursor?: UsageOutboxCursor): Promise<{
    readonly events: readonly Pick<PendingUsageEvent, "eventId" | "tenantId" | "operation" | "month" | "admittedAt" | "attempts" | "deliveryStatus">[];
    readonly nextCursor?: UsageOutboxCursor;
    readonly evaluatedCount: number;
  }> {
    assertTenantId(tenantId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100.");
    if (cursor && (cursor.PK !== `TENANT#${tenantId}` || !cursor.SK.startsWith("USAGE_EVENT#"))) {
      throw new Error("Dead-letter cursor does not belong to the tenant event partition.");
    }
    const result = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :eventPrefix)",
      FilterExpression: "#deliveryStatus = :deadLetter",
      ExpressionAttributeNames: { "#deliveryStatus": "deliveryStatus" },
      ExpressionAttributeValues: {
        ":pk": `TENANT#${tenantId}`, ":eventPrefix": "USAGE_EVENT#", ":deadLetter": "DEAD_LETTER",
      },
      Limit: limit,
      ScanIndexForward: true,
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }));
    const events = ((result.Items ?? []) as PendingUsageEvent[]).map(event => ({
      eventId: event.eventId, tenantId: event.tenantId, operation: event.operation,
      month: event.month, admittedAt: event.admittedAt,
      ...(event.attempts !== undefined ? { attempts: event.attempts } : {}),
      deliveryStatus: event.deliveryStatus,
    }));
    const next = result.LastEvaluatedKey as UsageOutboxCursor | undefined;
    return {
      events,
      ...(next ? { nextCursor: next } : {}),
      evaluatedCount: result.ScannedCount ?? result.Count ?? 0,
    };
  }

  async replayDeadLetter(tenantId: string, eventId: string, actorId: string): Promise<boolean> {
    assertTenantId(tenantId);
    assertEventId(eventId);
    if (!actorId.trim() || actorId.length > 128) throw new Error("MCS replay actor is invalid.");
    const replayedAt = new Date().toISOString();
    const auditId = randomUUID();
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: { PK: `TENANT#${tenantId}`, SK: `USAGE_EVENT#${eventId}` },
              UpdateExpression: "SET #deliveryStatus = :pending, attempts = :zero, replayedAt = :replayedAt, replayedBy = :actor ADD replayCount :one REMOVE leaseId, leaseUntil, nextAttemptAt, lastError",
              ConditionExpression: "#deliveryStatus = :deadLetter",
              ExpressionAttributeNames: { "#deliveryStatus": "deliveryStatus" },
              ExpressionAttributeValues: {
                ":pending": "PENDING", ":deadLetter": "DEAD_LETTER", ":zero": 0,
                ":replayedAt": replayedAt, ":actor": actorId, ":one": 1,
              },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: {
                PK: `TENANT#${tenantId}`,
                SK: `USAGE_DEAD_LETTER_REPLAY#${eventId}#${auditId}`,
                entityType: "MIS_USAGE_DEAD_LETTER_REPLAY",
                tenantId, eventId, replayedBy: actorId, replayedAt,
              },
              ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
            },
          },
        ],
      }));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") return false;
      throw error;
    }
  }

  async releaseForRetry(tenantId: string, eventId: string, leaseId: string, failedAt: string, retryAt: string, deadLetter: boolean): Promise<boolean> {
    assertTenantId(tenantId); assertEventId(eventId);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `TENANT#${tenantId}`, SK: `USAGE_EVENT#${eventId}` },
        UpdateExpression: deadLetter ? "SET #deliveryStatus = :deadLetter, lastFailedAt = :failedAt REMOVE leaseId, leaseUntil, nextAttemptAt" : "SET #deliveryStatus = :pending, lastFailedAt = :failedAt, nextAttemptAt = :retryAt REMOVE leaseId, leaseUntil",
        ConditionExpression: "#deliveryStatus = :processing AND leaseId = :leaseId",
        ExpressionAttributeNames: { "#deliveryStatus": "deliveryStatus" },
        ExpressionAttributeValues: { ":pending": "PENDING", ":processing": "PROCESSING", ":deadLetter": "DEAD_LETTER", ":leaseId": leaseId, ":failedAt": failedAt, ":retryAt": retryAt },
      }));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }
}

/** MCS-only read-only dead-letter review. Payloads, fingerprints and error details are never exposed. */
export class UsageDeadLetterReviewService {
  constructor(private readonly repository: Pick<DynamoDbUsageOutboxRepository, "listDeadLetters">) {}

  async list(context: McsOperatorContext, tenantId: string, limit: number, cursor?: UsageOutboxCursor) {
    if (!context?.actorId || !context.scopes.includes("mcs.mis.usage.deadletter.read")) {
      throw new Error("MCS usage dead-letter read scope is required.");
    }
    return this.repository.listDeadLetters(tenantId, limit, cursor);
  }
}

/** MCS-only dead-letter replay; every replay is transactionally audited. */
export class UsageDeadLetterReplayService {
  constructor(private readonly repository: Pick<DynamoDbUsageOutboxRepository, "replayDeadLetter">) {}

  async replay(context: McsOperatorContext, tenantId: string, eventId: string): Promise<{ replayed: boolean }> {
    if (!context?.actorId || !context.scopes.includes("mcs.mis.usage.deadletter.replay")) {
      throw new Error("MCS usage dead-letter replay scope is required.");
    }
    return { replayed: await this.repository.replayDeadLetter(tenantId, eventId, context.actorId) };
  }
}

export interface UsageEventDelivery {
  readonly eventId: string;
  readonly tenantId: string;
  readonly operation: MeteredOperation;
  readonly occurredAt: string;
  readonly storageDeltaBytes: number;
  readonly month: string;
}

export interface UsageEventSink {
  /** Must be idempotent by the tenantId + eventId pair; receives only a PII-free usage projection. */
  deliver(event: UsageEventDelivery): Promise<void>;
}
export interface VerifiedUsageTenantInventory {
  readonly verified: true;
  readonly tenantIds: readonly string[];
}

export interface UsageOutboxRunResult {
  readonly discovered: number;
  readonly claimed: number;
  readonly delivered: number;
  readonly failed: number;
  readonly leaseLost: number;
  readonly deadLettered: number;
  readonly evaluatedCount: number;
  readonly nextCursor?: UsageOutboxCursor;
}
export interface UsageOutboxRunnerOptions {
  readonly batchSize?: number;
  readonly leaseMilliseconds?: number;
  readonly maxAttempts?: number;
  readonly now?: () => Date;
  readonly createLeaseId?: () => string;
}

/** Processes one bounded page. A scheduler/operator invokes subsequent runs. */
export class UsageOutboxRunner {
  private readonly batchSize: number;
  private readonly leaseMilliseconds: number;
  private readonly maxAttempts: number;
  private readonly now: () => Date;
  private readonly createLeaseId: () => string;

  constructor(
    private readonly repository: UsageOutboxRepository,
    private readonly sink: UsageEventSink,
    options: UsageOutboxRunnerOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 25;
    this.leaseMilliseconds = options.leaseMilliseconds ?? 60_000;
    this.maxAttempts = options.maxAttempts ?? 12;
    this.now = options.now ?? (() => new Date());
    this.createLeaseId = options.createLeaseId ?? (() => randomUUID().replace(/-/g, ""));
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 100) throw new Error("batchSize must be between 1 and 100.");
    if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > 100) throw new Error("maxAttempts must be between 1 and 100.");
    if (!Number.isSafeInteger(this.leaseMilliseconds) || this.leaseMilliseconds < 1_000 || this.leaseMilliseconds > 15 * 60_000) throw new Error("leaseMilliseconds must be between 1 second and 15 minutes.");
  }

  /**
   * Processes a bounded MCS-attested tenant inventory. MIS never enumerates
   * tenants itself and never performs a table Scan for outbox delivery.
   */
  async runVerifiedInventory(input: VerifiedUsageTenantInventory): Promise<readonly {
    readonly tenantId: string;
    readonly result: UsageOutboxRunResult;
  }[]> {
    if (input.verified !== true || !Array.isArray(input.tenantIds) ||
        input.tenantIds.length < 1 || input.tenantIds.length > 100 ||
        new Set(input.tenantIds).size !== input.tenantIds.length) {
      throw new Error("A verified, unique tenant inventory of 1 to 100 tenants is required.");
    }
    for (const tenantId of input.tenantIds) assertTenantId(tenantId);
    const results: Array<{ tenantId: string; result: UsageOutboxRunResult }> = [];
    for (const tenantId of input.tenantIds) {
      results.push({ tenantId, result: await this.runTenant(tenantId) });
    }
    return results;
  }

  async runTenant(tenantId: string, cursor?: UsageOutboxCursor, renewLease?: () => Promise<void>): Promise<UsageOutboxRunResult> {
    assertTenantId(tenantId);
    const page = await this.repository.listPending(tenantId, this.batchSize, cursor);
    await renewLease?.();
    let claimed = 0, delivered = 0, failed = 0, leaseLost = 0, deadLettered = 0;
    for (const candidate of page.events) {
      await renewLease?.();
      const started = this.now();
      const leaseId = this.createLeaseId();
      const leaseUntil = new Date(started.getTime() + this.leaseMilliseconds).toISOString();
      const event = await this.repository.claim(tenantId, candidate.eventId, leaseId, started.toISOString(), leaseUntil);
      if (!event) continue;
      claimed += 1;
      try {
        await this.sink.deliver({
          eventId: event.eventId,
          tenantId: event.tenantId,
          operation: event.operation,
          occurredAt: event.occurredAt,
          storageDeltaBytes: event.storageDeltaBytes,
          month: event.month,
        });
        const marked = await this.repository.markDelivered(tenantId, event.eventId, leaseId, this.now().toISOString());
        if (marked) delivered += 1;
        else leaseLost += 1;
      } catch {
        const failedAt = this.now();
        const delayMs = Math.min(60 * 60_000, 1_000 * (2 ** Math.min(Math.max((event.attempts ?? 1) - 1, 0), 12)));
        const retryAt = new Date(failedAt.getTime() + delayMs).toISOString();
        const deadLetter = (event.attempts ?? 1) >= this.maxAttempts;
        const released = await this.repository.releaseForRetry(tenantId, event.eventId, leaseId, failedAt.toISOString(), retryAt, deadLetter);
        if (released && deadLetter) deadLettered += 1;
        else if (released) failed += 1;
        else leaseLost += 1;
      }
    }
    return {
      discovered: page.events.length, claimed, delivered, failed, leaseLost, deadLettered,
      evaluatedCount: page.evaluatedCount,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }
}
