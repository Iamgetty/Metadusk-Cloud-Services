export interface DynamoStreamAttribute {
  readonly S?: string;
  readonly N?: string;
  readonly BOOL?: boolean;
  readonly NULL?: boolean;
}

export interface MisDynamoStreamRecord {
  readonly eventID?: string;
  readonly eventName?: "INSERT" | "MODIFY" | "REMOVE";
  readonly dynamodb?: {
    readonly NewImage?: Readonly<Record<string, DynamoStreamAttribute>>;
    readonly OldImage?: Readonly<Record<string, DynamoStreamAttribute>>;
  };
}

export interface MisDynamoStreamEvent {
  readonly Records: readonly MisDynamoStreamRecord[];
}

export interface McsAuditDelivery {
  readonly eventId: string;
  readonly source: "metadusk-identity-storage";
  readonly eventName: "INSERT" | "MODIFY" | "REMOVE";
  readonly entityType: string;
  readonly partitionKey: string;
  readonly sortKey: string;
  readonly version?: number;
  readonly action?: string;
  readonly actorId?: string;
  readonly occurredAt?: string;
  readonly tenantId?: string;
  readonly reviewCaseId?: string;
  readonly status?: string;
  readonly region?: string;
  readonly retentionDays?: number;
  readonly storageLimitBytes?: number | null;
  readonly monthlyRequestLimit?: number | null;
}

export interface McsAuditSink {
  /** Must be idempotent by eventId. Throws on any non-success response. */
  deliver(event: McsAuditDelivery): Promise<void>;
}

function stringValue(image: Readonly<Record<string, DynamoStreamAttribute>>, key: string): string | undefined {
  const value = image[key]?.S;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(image: Readonly<Record<string, DynamoStreamAttribute>>, key: string): number | undefined {
  const raw = image[key]?.N;
  if (typeof raw !== "string") return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function nullableNumberValue(image: Readonly<Record<string, DynamoStreamAttribute>>, key: string): number | null | undefined {
  if (image[key]?.NULL === true) return null;
  return numberValue(image, key);
}

function isAuditImage(image: Readonly<Record<string, DynamoStreamAttribute>>): boolean {
  const entityType = stringValue(image, "entityType");
  const sortKey = stringValue(image, "SK");
  if (!entityType || !sortKey) return false;
  if (sortKey.startsWith("AUDIT#")) {
    return entityType === "MIS_TENANT_AUDIT" ||
      entityType === "MIS_ORGANISATION_REVIEW_AUDIT" ||
      entityType === "MIS_LIFECYCLE_POLICY_AUDIT" ||
      entityType === "MIS_USAGE_RECONCILIATION_AUDIT" ||
      entityType === "MIS_STORAGE_RECONCILIATION_AUDIT";
  }
  return entityType === "MIS_USAGE_DEAD_LETTER_REPLAY" && sortKey.startsWith("USAGE_DEAD_LETTER_REPLAY#");
}

/** Build an allowlisted, PII-minimised projection; decision notes and arbitrary item fields are never forwarded. */
export function projectMcsAuditRecord(record: MisDynamoStreamRecord): McsAuditDelivery | null {
  if (record.eventName !== "INSERT" && record.eventName !== "MODIFY" && record.eventName !== "REMOVE") return null;
  if (!record.eventID) throw new Error("MCS audit stream record is missing eventID.");
  const image = record.dynamodb?.NewImage ?? record.dynamodb?.OldImage;
  if (!image || !isAuditImage(image)) return null;
  const entityType = stringValue(image, "entityType");
  const partitionKey = stringValue(image, "PK");
  const sortKey = stringValue(image, "SK");
  if (!entityType || !partitionKey || !sortKey) throw new Error("MCS audit stream record is missing its key or entity type.");

  const storageLimitBytes = nullableNumberValue(image, "storageLimitBytes");
  const monthlyRequestLimit = nullableNumberValue(image, "monthlyRequestLimit");
  return {
    eventId: record.eventID,
    source: "metadusk-identity-storage",
    eventName: record.eventName,
    entityType,
    partitionKey,
    sortKey,
    ...(numberValue(image, "version") !== undefined ? { version: numberValue(image, "version") } : {}),
    ...(stringValue(image, "action") ? { action: stringValue(image, "action") } : {}),
    ...(stringValue(image, "actorId") ? { actorId: stringValue(image, "actorId") } : {}),
    ...(stringValue(image, "occurredAt") ? { occurredAt: stringValue(image, "occurredAt") } : {}),
    ...(stringValue(image, "tenantId") ? { tenantId: stringValue(image, "tenantId") } : {}),
    ...(stringValue(image, "reviewCaseId") ? { reviewCaseId: stringValue(image, "reviewCaseId") } : {}),
    ...(stringValue(image, "status") ? { status: stringValue(image, "status") } : {}),
    ...(stringValue(image, "region") ? { region: stringValue(image, "region") } : {}),
    ...(numberValue(image, "retentionDays") !== undefined ? { retentionDays: numberValue(image, "retentionDays") } : {}),
    ...(storageLimitBytes !== undefined ? { storageLimitBytes } : {}),
    ...(monthlyRequestLimit !== undefined ? { monthlyRequestLimit } : {}),
  };
}

/**
 * DynamoDB Streams consumer. Process records sequentially and fail the batch on delivery
 * failure so Lambda retries it. The receiving MCS sink must deduplicate eventId.
 * Configure an on-failure SQS destination and alarms in reviewed infrastructure.
 */
export function createMcsAuditStreamHandler(sink: McsAuditSink) {
  return async (event: MisDynamoStreamEvent): Promise<{ readonly delivered: number; readonly ignored: number }> => {
    if (!event || !Array.isArray(event.Records)) throw new Error("DynamoDB stream event is invalid.");
    let delivered = 0;
    let ignored = 0;
    for (const record of event.Records) {
      const projected = projectMcsAuditRecord(record);
      if (!projected) {
        ignored += 1;
        continue;
      }
      await sink.deliver(projected);
      delivered += 1;
    }
    return { delivered, ignored };
  };
}
