import { randomUUID } from "node:crypto";
import type {
  AuthenticatedTenantContext,
  CreateIdentityRecordInput,
  IdentityRecord,
  IdentityRecordPage,
  IdentityRecordRepository,
  RecordIdempotencyWrite,
  IdempotencyReplayUnavailableError,
} from "./types.js";
import { assertOpaqueId, validateCreateRecordInput } from "./validation.js";
import type { RecordActivityTracker } from "./record-activity.js";

export class RecordNotFoundError extends Error {
  constructor() {
    super("Identity record not found.");
    this.name = "RecordNotFoundError";
  }
}

export class VersionConflictError extends Error {
  constructor() {
    super("Identity record version conflict.");
    this.name = "VersionConflictError";
  }
}

function requireTenant(context: AuthenticatedTenantContext): string {
  // The HTTP authentication middleware must construct this context from
  // validated credentials. Never populate it from a client-supplied tenant ID.
  if (!context?.tenantId || !context.subjectId) {
    throw new Error("Authenticated tenant context is required.");
  }
  if (!context.scopes.includes("mis.records.write") &&
      !context.scopes.includes("mis.records.read")) {
    throw new Error("MIS record scope is required.");
  }
  assertOpaqueId(context.tenantId, "tenantId");
  return context.tenantId;
}

export class IdentityRecordService {
  constructor(
    private readonly repository: IdentityRecordRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
    private readonly activityTracker?: RecordActivityTracker,
  ) {}

  async create(
    context: AuthenticatedTenantContext,
    identityId: string,
    input: CreateIdentityRecordInput,
    idempotency?: RecordIdempotencyWrite,
  ): Promise<IdentityRecord> {
    const tenantId = requireTenant(context);
    if (!context.scopes.includes("mis.records.write")) {
      throw new Error("Write scope is required.");
    }
    assertOpaqueId(identityId, "identityId");
    validateCreateRecordInput(input);

    if (idempotency) {
      const prior = await this.repository.getIdempotencyResult?.({
        tenantId, requestId: idempotency.requestId,
        requestFingerprint: idempotency.requestFingerprint, operation: idempotency.operation,
      });
      if (prior) {
        const replay = await this.repository.get({ tenantId, identityId: prior.identityId, recordId: prior.recordId });
        if (!replay || replay.version !== prior.recordVersion) throw new IdempotencyReplayUnavailableError();
        return replay;
      }
    }

    const timestamp = this.now().toISOString();
    const record: IdentityRecord = {
      tenantId,
      identityId,
      recordId: this.newId(),
      recordType: input.recordType,
      schemaVersion: input.schemaVersion,
      version: 1,
      data: input.data,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (idempotency && this.repository.putIdempotent) {
      const committed = await this.repository.putIdempotent({ tenantId, identityId, record, idempotency });
      await this.recordActivity(tenantId, identityId, committed.recordId);
      return committed;
    }
    await this.repository.put({ tenantId, identityId, record });
    await this.recordActivity(tenantId, identityId, record.recordId);
    return record;
  }

  async get(
    context: AuthenticatedTenantContext,
    identityId: string,
    recordId: string,
  ): Promise<IdentityRecord> {
    const tenantId = requireTenant(context);
    if (!context.scopes.includes("mis.records.read")) {
      throw new Error("Read scope is required.");
    }
    assertOpaqueId(identityId, "identityId");
    assertOpaqueId(recordId, "recordId");
    const record = await this.repository.get({ tenantId, identityId, recordId });
    if (!record || record.tenantId !== tenantId) throw new RecordNotFoundError();
    await this.recordActivity(tenantId, identityId, recordId);
    return record;
  }

  async list(
    context: AuthenticatedTenantContext,
    identityId: string,
    limit = 25,
    cursor?: string,
  ): Promise<IdentityRecordPage> {
    const tenantId = requireTenant(context);
    if (!context.scopes.includes("mis.records.read")) {
      throw new Error("Read scope is required.");
    }
    assertOpaqueId(identityId, "identityId");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("limit must be an integer between 1 and 100.");
    }
    const page = await this.repository.list({
      tenantId,
      identityId,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const items = page.items.filter((record) => record.tenantId === tenantId && record.identityId === identityId);
    await Promise.all(items.map((record) => this.recordActivity(tenantId, identityId, record.recordId)));
    return { items, nextCursor: page.nextCursor };
  }

  async update(
    context: AuthenticatedTenantContext,
    identityId: string,
    recordId: string,
    input: CreateIdentityRecordInput,
    expectedVersion: number,
    idempotency?: RecordIdempotencyWrite,
  ): Promise<IdentityRecord> {
    const tenantId = requireTenant(context);
    if (!context.scopes.includes("mis.records.write")) {
      throw new Error("Write scope is required.");
    }
    assertOpaqueId(identityId, "identityId");
    assertOpaqueId(recordId, "recordId");
    validateCreateRecordInput(input);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error("A valid expectedVersion is required.");
    }
    if (idempotency) {
      const prior = await this.repository.getIdempotencyResult?.({
        tenantId, requestId: idempotency.requestId,
        requestFingerprint: idempotency.requestFingerprint, operation: idempotency.operation,
      });
      if (prior) {
        const replay = await this.repository.get({ tenantId, identityId: prior.identityId, recordId: prior.recordId });
        if (!replay || replay.version !== prior.recordVersion) throw new IdempotencyReplayUnavailableError();
        return replay;
      }
    }

    if (idempotency) {
      const prior = await this.repository.getIdempotencyResult?.({
        tenantId, requestId: idempotency.requestId,
        requestFingerprint: idempotency.requestFingerprint, operation: idempotency.operation,
      });
      if (prior) {
        const replay = await this.repository.get({ tenantId, identityId: prior.identityId, recordId: prior.recordId });
        if (!replay || replay.version !== prior.recordVersion) throw new IdempotencyReplayUnavailableError();
        return replay;
      }
    }

    const current = await this.repository.get({ tenantId, identityId, recordId });
    if (!current) throw new RecordNotFoundError();
    if (current.version !== expectedVersion) throw new VersionConflictError();

    const updated: IdentityRecord = {
      ...current,
      recordType: input.recordType,
      schemaVersion: input.schemaVersion,
      data: input.data,
      version: current.version + 1,
      updatedAt: this.now().toISOString(),
    };
    if (idempotency && this.repository.putIdempotent) {
      const committed = await this.repository.putIdempotent({ tenantId, identityId, record: updated, expectedVersion, idempotency });
      await this.recordActivity(tenantId, identityId, recordId);
      return committed;
    }
    await this.repository.put({ tenantId, identityId, record: updated, expectedVersion });
    await this.recordActivity(tenantId, identityId, recordId);
    return updated;
  }

  async delete(
    context: AuthenticatedTenantContext,
    identityId: string,
    recordId: string,
    expectedVersion: number,
    idempotency?: RecordIdempotencyWrite,
  ): Promise<void> {
    const tenantId = requireTenant(context);
    if (!context.scopes.includes("mis.records.write")) {
      throw new Error("Write scope is required.");
    }
    assertOpaqueId(identityId, "identityId");
    assertOpaqueId(recordId, "recordId");
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error("A valid expectedVersion is required.");
    }
    const current = await this.repository.get({ tenantId, identityId, recordId });
    if (!current) throw new RecordNotFoundError();
    if (current.version !== expectedVersion) throw new VersionConflictError();
    if (idempotency && this.repository.deleteIdempotent) {
      await this.repository.deleteIdempotent({ tenantId, identityId, recordId, expectedVersion, idempotency });
      return;
    }
    await this.repository.delete({ tenantId, identityId, recordId, expectedVersion });
  }
  private async recordActivity(tenantId: string, identityId: string, recordId: string): Promise<void> {
    if (!this.activityTracker) return;
    await this.activityTracker.recordActivity({
      tenantId,
      identityId,
      recordId,
      occurredAt: this.now().toISOString(),
    });
  }
}
