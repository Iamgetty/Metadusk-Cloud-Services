export type MisStorageTier = "HOT" | "WARM" | "COLD";

export type MisStorageDestination =
  | "DYNAMODB_STANDARD"
  | "DYNAMODB_STANDARD_IA"
  | "S3_GLACIER_INSTANT_RETRIEVAL"
  | "S3_GLACIER_FLEXIBLE_RETRIEVAL"
  | "S3_GLACIER_DEEP_ARCHIVE";

export interface StorageLifecyclePolicy {
  readonly warmAfterDays: number;
  readonly coldAfterDays: number;
  readonly coldDestination: Exclude<MisStorageDestination, "DYNAMODB_STANDARD" | "DYNAMODB_STANDARD_IA">;
}

export interface StorageLifecycleCandidate {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly currentTier: MisStorageTier;
  readonly createdAt: string;
  readonly lastActivityAt?: string;
  readonly legalHold: boolean;
  readonly retentionExpired: boolean;
  readonly archivalApproved: boolean;
  readonly containsRawIdentityDocument: boolean;
}

export type StorageLifecycleDecision =
  | { readonly action: "NOOP"; readonly reason: string }
  | { readonly action: "RETENTION_REVIEW"; readonly reason: string }
  | {
      readonly action: "TRANSITION";
      readonly from: MisStorageTier;
      readonly to: MisStorageTier;
      readonly destination: MisStorageDestination;
      readonly eligibleSince: string;
    };

function validTimestamp(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(field + " must be a valid timestamp.");
  return parsed;
}

function validDays(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(field + " must be a non-negative integer.");
  }
}

/**
 * Pure policy evaluator. It does not move data or access AWS.
 * Callers must supply a trusted last-activity timestamp; absent access history
 * deliberately prevents an age-based transition.
 */
export function evaluateStorageLifecycle(
  candidate: StorageLifecycleCandidate,
  policy: StorageLifecyclePolicy,
  now: Date = new Date(),
): StorageLifecycleDecision {
  validDays(policy.warmAfterDays, "warmAfterDays");
  validDays(policy.coldAfterDays, "coldAfterDays");
  if (policy.coldAfterDays < policy.warmAfterDays) {
    throw new Error("coldAfterDays must be greater than or equal to warmAfterDays.");
  }
  if (!candidate.tenantId.trim() || !candidate.identityId.trim() || !candidate.recordId.trim()) {
    throw new Error("Tenant, identity and record identifiers are required.");
  }
  if (!Number.isFinite(now.getTime())) throw new Error("now must be a valid Date.");

  if (candidate.retentionExpired) {
    return { action: "RETENTION_REVIEW", reason: "Retention has expired; apply the approved deletion or legal-hold workflow, not archival." };
  }
  if (candidate.legalHold) {
    return { action: "NOOP", reason: "Legal hold prevents lifecycle transition." };
  }
  if (!candidate.archivalApproved) {
    return { action: "NOOP", reason: "MCS archival approval is required." };
  }
  if (candidate.containsRawIdentityDocument) {
    return { action: "NOOP", reason: "Raw identity documents require a separately approved object-storage and scanning design." };
  }

  if (!candidate.lastActivityAt) {
    return { action: "NOOP", reason: "No trusted last-activity timestamp is available; age-based archival is not safe." };
  }
  const lastAccessed = validTimestamp(candidate.lastActivityAt, "lastActivityAt");
  validTimestamp(candidate.createdAt, "createdAt");
  if (lastAccessed > now.getTime()) {
    return { action: "NOOP", reason: "Last-access timestamp is in the future; investigate clock or event integrity." };
  }

  const inactiveDays = Math.floor((now.getTime() - lastAccessed) / 86_400_000);
  if (inactiveDays >= policy.coldAfterDays && candidate.currentTier !== "COLD") {
    return {
      action: "TRANSITION",
      from: candidate.currentTier,
      to: "COLD",
      destination: policy.coldDestination,
      eligibleSince: new Date(lastAccessed + policy.coldAfterDays * 86_400_000).toISOString(),
    };
  }
  if (inactiveDays >= policy.warmAfterDays && candidate.currentTier === "HOT") {
    return {
      action: "TRANSITION",
      from: "HOT",
      to: "WARM",
      destination: "DYNAMODB_STANDARD_IA",
      eligibleSince: new Date(lastAccessed + policy.warmAfterDays * 86_400_000).toISOString(),
    };
  }
  return { action: "NOOP", reason: "Record has not reached the next configured inactivity threshold." };
}
