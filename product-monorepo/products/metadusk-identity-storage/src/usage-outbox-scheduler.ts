import { randomUUID } from "node:crypto";
import type { McsOperatorContext } from "./auth.js";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type {
  UsageOutboxCursor,
  UsageOutboxRunner,
  UsageOutboxRunResult,
  VerifiedUsageTenantInventory,
} from "./usage-outbox.js";

export interface UsageOutboxCheckpoint {
  readonly tenantId: string;
  readonly cursor?: UsageOutboxCursor;
  readonly revision: number;
}

export interface UsageOutboxCheckpointStore {
  acquireTenantLease(tenantId: string, owner: string, now: string, leaseUntil: string): Promise<boolean>;
  renewTenantLease(tenantId: string, owner: string, now: string, leaseUntil: string): Promise<boolean>;
  loadTenantCheckpoint(tenantId: string): Promise<UsageOutboxCheckpoint>;
  saveTenantCheckpoint(checkpoint: UsageOutboxCheckpoint, owner: string, now: string, nextCursor?: UsageOutboxCursor): Promise<UsageOutboxCheckpoint>;
  releaseTenantLease(tenantId: string, owner: string): Promise<void>;
  loadLastTenant(): Promise<string | undefined>;
  saveLastTenant(tenantId: string): Promise<void>;
}

function validateTenantId(tenantId: string): void {
  if (!/^tnt_[A-Za-z0-9_-]{16,80}$/.test(tenantId)) throw new Error("tenantId is invalid.");
}
function validateOwner(owner: string): void {
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(owner)) throw new Error("scheduler owner is invalid.");
}
function validateLeaseToken(token: string): void {
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(token)) throw new Error("scheduler lease token is invalid.");
}

/**
 * Durable checkpoint and lease records share the MIS table but use a separate
 * partition. This class does not create infrastructure or start a scheduler.
 */
export class DynamoDbUsageOutboxCheckpointStore implements UsageOutboxCheckpointStore {
  constructor(private readonly client: DynamoDBDocumentClient, private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  private checkpointKey(tenantId: string) {
    return { PK: "MIS#USAGE_OUTBOX", SK: `TENANT#${tenantId}` };
  }

  async acquireTenantLease(tenantId: string, owner: string, now: string, leaseUntil: string): Promise<boolean> {
    validateTenantId(tenantId); validateLeaseToken(owner);
    if (Date.parse(leaseUntil) <= Date.parse(now)) throw new Error("leaseUntil must be later than now.");
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: this.checkpointKey(tenantId),
        UpdateExpression: "SET leaseOwner = :owner, leaseUntil = :leaseUntil, updatedAt = :now ADD revision :one",
        ConditionExpression: "attribute_not_exists(leaseUntil) OR leaseUntil <= :now OR leaseOwner = :owner",
        ExpressionAttributeValues: { ":owner": owner, ":leaseUntil": leaseUntil, ":now": now, ":one": 1 },
      }));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }

  async renewTenantLease(tenantId: string, owner: string, now: string, leaseUntil: string): Promise<boolean> {
    validateTenantId(tenantId); validateLeaseToken(owner);
    if (Date.parse(leaseUntil) <= Date.parse(now)) throw new Error("leaseUntil must be later than now.");
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: this.checkpointKey(tenantId),
        UpdateExpression: "SET leaseUntil = :leaseUntil, updatedAt = :now",
        ConditionExpression: "leaseOwner = :owner AND leaseUntil > :now",
        ExpressionAttributeValues: { ":owner": owner, ":leaseUntil": leaseUntil, ":now": now },
      }));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }

  async loadTenantCheckpoint(tenantId: string): Promise<UsageOutboxCheckpoint> {
    validateTenantId(tenantId);
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName, Key: this.checkpointKey(tenantId), ConsistentRead: true,
    }));
    const item = result.Item as { cursorPK?: string; cursorSK?: string; revision?: number } | undefined;
    const revision = item?.revision ?? 0;
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Persisted outbox checkpoint revision is invalid.");
    const cursor = item?.cursorPK && item.cursorSK ? { PK: item.cursorPK, SK: item.cursorSK } : undefined;
    if (cursor && (cursor.PK !== `TENANT#${tenantId}` || !cursor.SK.startsWith("USAGE_EVENT#"))) {
      throw new Error("Persisted outbox checkpoint cursor is not tenant-bound.");
    }
    return { tenantId, revision, ...(cursor ? { cursor } : {}) };
  }

  async saveTenantCheckpoint(checkpoint: UsageOutboxCheckpoint, owner: string, now: string, nextCursor?: UsageOutboxCursor): Promise<UsageOutboxCheckpoint> {
    validateTenantId(checkpoint.tenantId); validateLeaseToken(owner);
    if (!Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 0) throw new Error("Checkpoint revision is invalid.");
    if (nextCursor && (nextCursor.PK !== `TENANT#${checkpoint.tenantId}` || !nextCursor.SK.startsWith("USAGE_EVENT#"))) {
      throw new Error("Checkpoint cursor does not belong to the tenant event partition.");
    }
    const values: Record<string, unknown> = {
      ":owner": owner, ":now": now, ":revision": checkpoint.revision, ":nextRevision": checkpoint.revision + 1,
    };
    const update = nextCursor
      ? "SET cursorPK = :cursorPK, cursorSK = :cursorSK, updatedAt = :now, revision = :nextRevision"
      : "SET updatedAt = :now, revision = :nextRevision REMOVE cursorPK, cursorSK";
    if (nextCursor) { values[":cursorPK"] = nextCursor.PK; values[":cursorSK"] = nextCursor.SK; }
    await this.client.send(new UpdateCommand({
      TableName: this.tableName, Key: this.checkpointKey(checkpoint.tenantId),
      UpdateExpression: update,
      ConditionExpression: "leaseOwner = :owner AND leaseUntil > :now AND (attribute_not_exists(revision) OR revision = :revision)",
      ExpressionAttributeValues: values,
    }));
    return { tenantId: checkpoint.tenantId, revision: checkpoint.revision + 1, ...(nextCursor ? { cursor: nextCursor } : {}) };
  }

  async releaseTenantLease(tenantId: string, owner: string): Promise<void> {
    validateTenantId(tenantId); validateLeaseToken(owner);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName, Key: this.checkpointKey(tenantId),
        UpdateExpression: "REMOVE leaseOwner, leaseUntil",
        ConditionExpression: "leaseOwner = :owner",
        ExpressionAttributeValues: { ":owner": owner },
      }));
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "ConditionalCheckFailedException") throw error;
    }
  }

  async loadLastTenant(): Promise<string | undefined> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName, Key: { PK: "MIS#USAGE_OUTBOX", SK: "SCHEDULER#ROUND_ROBIN" }, ConsistentRead: true,
    }));
    return (result.Item as { lastTenantId?: string } | undefined)?.lastTenantId;
  }

  async saveLastTenant(tenantId: string): Promise<void> {
    validateTenantId(tenantId);
    await this.client.send(new UpdateCommand({
      TableName: this.tableName, Key: { PK: "MIS#USAGE_OUTBOX", SK: "SCHEDULER#ROUND_ROBIN" },
      UpdateExpression: "SET lastTenantId = :tenantId, updatedAt = :now",
      ExpressionAttributeValues: { ":tenantId": tenantId, ":now": new Date().toISOString() },
    }));
  }
}

/**
 * Trusted MCS provider boundary. Implementations must obtain the inventory
 * from an MCS-controlled source; they must not accept tenant IDs supplied by
 * customer requests or unauthenticated callers.
 */
export interface UsageTenantInventoryProvider {
  listEligibleTenantIds(context: McsOperatorContext): Promise<readonly string[]>;
}

export interface UsageOutboxSchedulerOptions {
  readonly owner: string;
  readonly leaseMilliseconds?: number;
  readonly maxTenantsPerRun?: number;
  readonly createLeaseToken?: () => string;
  readonly now?: () => Date;
}
export interface UsageOutboxTenantScheduleResult {
  readonly tenantId: string;
  readonly status: "PROCESSED" | "LEASE_BUSY" | "FAILED";
  readonly result?: UsageOutboxRunResult;
  readonly error?: string;
}

/**
 * One bounded page per tenant per invocation. Tenant failures are isolated;
 * round-robin order rotates between invocations. The inventory is supplied
 * by trusted MCS and is never discovered by MIS.
 */
export class UsageOutboxScheduler {
  private readonly leaseMilliseconds: number;
  private readonly maxTenantsPerRun: number;
  private readonly createLeaseToken: () => string;
  private readonly now: () => Date;

  constructor(
    private readonly runner: UsageOutboxRunner,
    private readonly checkpoints: UsageOutboxCheckpointStore,
    private readonly options: UsageOutboxSchedulerOptions,
  ) {
    validateOwner(options.owner);
    this.leaseMilliseconds = options.leaseMilliseconds ?? 90_000;
    this.maxTenantsPerRun = options.maxTenantsPerRun ?? 100;
    this.createLeaseToken = options.createLeaseToken ?? (() => `${options.owner}_${randomUUID().replace(/-/g, "")}`);
    this.now = options.now ?? (() => new Date());
    if (!Number.isSafeInteger(this.maxTenantsPerRun) || this.maxTenantsPerRun < 1 || this.maxTenantsPerRun > 100) throw new Error("maxTenantsPerRun must be between 1 and 100.");
    if (!Number.isSafeInteger(this.leaseMilliseconds) || this.leaseMilliseconds < 65_000 || this.leaseMilliseconds > 15 * 60_000) {
      throw new Error("scheduler lease must be between 65 seconds and 15 minutes.");
    }
  }

  /** Confirms the constructed worker uses the exact validated runtime bounds. */
  matchesRuntimeBounds(maxTenantsPerRun: number, leaseMilliseconds: number): boolean {
    return this.maxTenantsPerRun === maxTenantsPerRun && this.leaseMilliseconds === leaseMilliseconds;
  }

  /**
   * Authenticated MCS entry point. The operator context must come from
   * authenticateMcsBearer/createMcsJwtVerifier; the dedicated scope gates
   * access to the MCS tenant-inventory provider. The legacy verified envelope
   * is constructed inside this boundary, never accepted from the HTTP caller.
   */
  async runOnceForMcs(
    context: McsOperatorContext,
    inventoryProvider: UsageTenantInventoryProvider,
  ): Promise<readonly UsageOutboxTenantScheduleResult[]> {
    if (!context?.actorId || !context.scopes.includes("mcs.mis.usage.scheduler.invoke")) {
      throw new Error("MCS usage scheduler invocation scope is required.");
    }
    const tenantIds = await inventoryProvider.listEligibleTenantIds(context);
    if (!Array.isArray(tenantIds)) throw new Error("MCS tenant inventory provider returned an invalid inventory.");
    return this.runOnce({ verified: true, tenantIds });
  }

  /**
   * Internal scheduling primitive. Production HTTP/worker entry points must
   * call runOnceForMcs so an authenticated MCS context and trusted provider
   * are required before inventory reaches this method.
   */
  async runOnce(input: VerifiedUsageTenantInventory): Promise<readonly UsageOutboxTenantScheduleResult[]> {
    if (input.verified !== true || !Array.isArray(input.tenantIds) || input.tenantIds.length < 1 ||
        input.tenantIds.length > 100 || new Set(input.tenantIds).size !== input.tenantIds.length) {
      throw new Error("A verified, unique tenant inventory of 1 to 100 tenants is required.");
    }
    for (const id of input.tenantIds) validateTenantId(id);
    const last = await this.checkpoints.loadLastTenant();
    const lastIndex = last ? input.tenantIds.indexOf(last) : -1;
    const ordered = [...input.tenantIds.slice(lastIndex + 1), ...input.tenantIds.slice(0, lastIndex + 1)];
    const results: UsageOutboxTenantScheduleResult[] = [];
    for (const tenantId of ordered.slice(0, this.maxTenantsPerRun)) {
      const started = this.now();
      const leaseUntil = new Date(started.getTime() + this.leaseMilliseconds).toISOString();
      let acquired = false;
      const leaseToken = this.createLeaseToken();
      validateLeaseToken(leaseToken);
      try {
        acquired = await this.checkpoints.acquireTenantLease(tenantId, leaseToken, started.toISOString(), leaseUntil);
        if (!acquired) {
          results.push({ tenantId, status: "LEASE_BUSY" });
        } else {
          const checkpoint = await this.checkpoints.loadTenantCheckpoint(tenantId);
          const renewLease = async () => {
            const heartbeatAt = this.now();
            const renewed = await this.checkpoints.renewTenantLease(
              tenantId,
              leaseToken,
              heartbeatAt.toISOString(),
              new Date(heartbeatAt.getTime() + this.leaseMilliseconds).toISOString(),
            );
            if (!renewed) throw new Error("Usage outbox scheduler tenant lease was lost.");
          };
          const result = await this.runner.runTenant(tenantId, checkpoint.cursor, renewLease);
          await this.checkpoints.saveTenantCheckpoint(checkpoint, leaseToken, this.now().toISOString(), result.nextCursor);
          results.push({ tenantId, status: "PROCESSED", result });
        }
      } catch (error) {
        results.push({ tenantId, status: "FAILED", error: error instanceof Error ? error.message : "Unknown scheduler failure." });
      } finally {
        if (acquired) {
          try { await this.checkpoints.releaseTenantLease(tenantId, leaseToken); } catch { /* lease expires and is recoverable */ }
        }
      }
      // Advance fairness after every attempted tenant, including LEASE_BUSY.
      // Surface a failed write rather than silently starving later tenants.
      await this.checkpoints.saveLastTenant(tenantId);
    }
    return results;
  }
}
