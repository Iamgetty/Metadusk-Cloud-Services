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

export interface PutRecordCommand {
  readonly tenantId: string;
  readonly identityId: string;
  readonly record: IdentityRecord;
  readonly expectedVersion?: number;
}

export interface IdentityRecordRepository {
  put(command: PutRecordCommand): Promise<void>;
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
