export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface AuthenticatedTenantContext {
  /** Derived only from validated server-side authentication claims. */
  readonly tenantId: string;
  readonly subjectId: string;
  readonly scopes: readonly string[];
}

export interface CreateIdentityRecordInput {
  readonly recordType: string;
  readonly schemaVersion: number;
  readonly data: { [key: string]: JsonValue };
}

export interface IdentityRecord {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly recordType: string;
  readonly schemaVersion: number;
  readonly version: number;
  readonly data: { [key: string]: JsonValue };
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Customer-safe lifecycle state; internal archive references remain private. */
  readonly storageStatus?: "HOT" | "WARM" | "ARCHIVED" | "ARCHIVE_PENDING";
}

export interface IdentityRecordPage {
  readonly items: readonly IdentityRecord[];
  readonly nextCursor: string | null;
}

export type RecordWriteOperation = "record.create" | "record.update" | "record.delete";
export interface RecordIdempotencyWrite {
  readonly requestId: string;
  readonly requestFingerprint: string;
  readonly operation: RecordWriteOperation;
}
export interface RecordIdempotencyResult extends RecordIdempotencyWrite {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly recordVersion: number;
  readonly statusCode: 200 | 201 | 204;
}
export interface PutRecordCommand {
  readonly tenantId: string;
  readonly identityId: string;
  readonly record: IdentityRecord;
  readonly expectedVersion?: number;
  readonly idempotency?: RecordIdempotencyWrite;
}
export interface IdentityRecordRepository {
  put(command: PutRecordCommand): Promise<void>;
  putIdempotent?(command: PutRecordCommand & { readonly idempotency: RecordIdempotencyWrite }): Promise<IdentityRecord>;
  getIdempotencyResult?(input: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly requestFingerprint: string;
    readonly operation: RecordWriteOperation;
  }): Promise<RecordIdempotencyResult | null>;
  deleteIdempotent?(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly expectedVersion: number;
    readonly idempotency: RecordIdempotencyWrite;
  }): Promise<void>;
  get(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<IdentityRecord | null>;
  list(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<IdentityRecordPage>;
  delete(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly expectedVersion: number;
  }): Promise<void>;
}

export class IdempotencyReplayUnavailableError extends Error {
  constructor() {
    super("The original idempotent result is no longer available at the recorded version.");
    this.name = "IdempotencyReplayUnavailableError";
  }
}
