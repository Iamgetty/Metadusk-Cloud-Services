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
  readonly month?: string;
  readonly previousCount?: number;
  readonly reconciledCount?: number;
  readonly drift?: number;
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
    return entityType === "MIS_TENANT_AUDIT" || entityType === "MIS_ORGANISATION_REVIEW_AUDIT";
  }
  if (sortKey.startsWith("LIFECYCLE_POLICY_AUDIT#")) return entityType === "MIS_LIFECYCLE_POLICY_AUDIT";
  if (sortKey.startsWith("USAGE_RECONCILIATION#")) return entityType === "MIS_USAGE_RECONCILIATION";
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
  const version = numberValue(image, "version") ?? numberValue(image, "policyVersion");
  const action = stringValue(image, "action") ?? (entityType === "MIS_USAGE_RECONCILIATION" ? "USAGE_RECONCILIATION_APPLIED" :
    entityType === "MIS_USAGE_DEAD_LETTER_REPLAY" ? "USAGE_DEAD_LETTER_REPLAYED" : undefined);
  const actorId = stringValue(image, "actorId") ?? stringValue(image, "appliedBy") ?? stringValue(image, "replayedBy");
  const occurredAt = stringValue(image, "occurredAt") ?? stringValue(image, "appliedAt") ?? stringValue(image, "replayedAt");
  const tenantId = stringValue(image, "tenantId");
  const reviewCaseId = stringValue(image, "reviewCaseId");
  const status = stringValue(image, "status");
  const region = stringValue(image, "region");
  const retentionDays = numberValue(image, "retentionDays");
  const month = stringValue(image, "month");
  const previousCount = numberValue(image, "previousCount");
  const reconciledCount = numberValue(image, "reconciledCount");
  const drift = numberValue(image, "drift");

  return {
    eventId: record.eventID,
    source: "metadusk-identity-storage",
    eventName: record.eventName,
    entityType,
    partitionKey,
    sortKey,
    ...(version !== undefined ? { version } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(actorId !== undefined ? { actorId } : {}),
    ...(occurredAt !== undefined ? { occurredAt } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(reviewCaseId !== undefined ? { reviewCaseId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(region !== undefined ? { region } : {}),
    ...(retentionDays !== undefined ? { retentionDays } : {}),
    ...(storageLimitBytes !== undefined ? { storageLimitBytes } : {}),
    ...(monthlyRequestLimit !== undefined ? { monthlyRequestLimit } : {}),
    ...(month !== undefined ? { month } : {}),
    ...(previousCount !== undefined ? { previousCount } : {}),
    ...(reconciledCount !== undefined ? { reconciledCount } : {}),
    ...(drift !== undefined ? { drift } : {}),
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
