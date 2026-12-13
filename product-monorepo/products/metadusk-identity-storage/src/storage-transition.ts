import { createHash } from "node:crypto";
import type { JsonValue } from "./types.js";
import type {
  LifecycleOperationInput,
  LifecycleOperationStage,
} from "./lifecycle-operation-ledger.js";

export type StorageArchiveDestination =
  | "S3_GLACIER_INSTANT_RETRIEVAL"
  | "S3_GLACIER_FLEXIBLE_RETRIEVAL"
  | "S3_GLACIER_DEEP_ARCHIVE";

export interface LifecycleRecord {
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly version: number;
  readonly schemaVersion: number;
  readonly data: { readonly [key: string]: JsonValue };
}

export interface LifecycleSourceSnapshot {
  readonly record: LifecycleRecord;
  readonly state: "ACTIVE" | "TRANSITIONED";
  readonly destinationRef?: string;
  readonly digest?: string;
  readonly transitionId?: string;
}

export interface LifecycleLease {
  readonly leaseId: string;
}

export interface StorageTransitionRepository {
  acquireLease(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly expectedVersion: number;
    readonly transitionId: string;
    readonly destination: StorageArchiveDestination;
  }): Promise<LifecycleLease | null>;
  readSource(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<LifecycleSourceSnapshot | null>;
  writeDestination(input: {
    readonly transitionId: string;
    readonly destination: StorageArchiveDestination;
    readonly record: LifecycleRecord;
    readonly digest: string;
  }): Promise<{ readonly destinationRef: string }>;
  readDestination(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly recordVersion: number;
    readonly transitionId: string;
    readonly destination: StorageArchiveDestination;
  }): Promise<{ readonly record?: LifecycleRecord; readonly digest: string } | null>;
  markSourceTransitioned(input: {
    readonly transitionId: string;
    readonly leaseId: string;
    readonly expectedVersion: number;
    readonly destinationRef: string;
    readonly digest: string;
  }): Promise<"COMMITTED" | "CONFLICT">;
  deleteSourcePayload(input: {
    readonly transitionId: string;
    readonly leaseId: string;
    readonly expectedVersion: number;
  }): Promise<"DELETED" | "RETAINED">;
  releaseLease(input: { readonly transitionId: string; readonly leaseId: string }): Promise<void>;
}

export interface StorageTransitionInput {
  readonly transitionId: string;
  readonly destination: StorageArchiveDestination;
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly expectedVersion: number;
}

export type StorageTransitionResult =
  | { readonly status: "BUSY" }
  | { readonly status: "CONFLICT" }
  | { readonly status: "SOURCE_RETAINED"; readonly digest: string; readonly destinationRef: string; readonly sourcePayloadRetained: true }\n  | { readonly status: "COMPLETED"; readonly digest: string; readonly destinationRef: string };

export interface StorageTransitionProgress {
  copyStarted(): Promise<void>;
  destinationVerified(input: { readonly digest: string; readonly destinationRef: string }): Promise<void>;
  sourceCommitted(): Promise<void>;
  completed(): Promise<void>;
}

export interface LifecycleOperationLedgerPort {
  create(input: LifecycleOperationInput): Promise<{
    readonly stage: LifecycleOperationStage;
    readonly digest?: string;
    readonly destinationRef?: string;
  }>;
  claim(input: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly leaseId: string;
    readonly leaseSeconds: number;
  }): Promise<{ readonly operation: {
    readonly stage: LifecycleOperationStage;
    readonly digest?: string;
    readonly destinationRef?: string;
  }; readonly leaseId: string } | null>;
  advance(input: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly leaseId: string;
    readonly expectedStage: LifecycleOperationStage;
    readonly nextStage: LifecycleOperationStage;
    readonly digest?: string;
    readonly destinationRef?: string;
  }): Promise<{ readonly stage: LifecycleOperationStage; readonly digest?: string; readonly destinationRef?: string }>;
  release(input: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly leaseId: string;
    readonly lastErrorCode?: string;
  }): Promise<void>;
}

function stableJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => stableJson(item)).join(",") + "]";
  const object = value as { readonly [key: string]: JsonValue };
  return "{" + Object.keys(object).sort().map((key) => JSON.stringify(key) + ":" + stableJson(object[key] ?? null)).join(",") + "}";
}

export function lifecycleRecordDigest(record: LifecycleRecord): string {
  const canonical = stableJson({
    tenantId: record.tenantId,
    identityId: record.identityId,
    recordId: record.recordId,
    version: record.version,
    schemaVersion: record.schemaVersion,
    data: record.data,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Coordinates copy → verify → conditional source transition → source cleanup.
 * The optional progress port lets the durable operation ledger checkpoint
 * each irreversible boundary. Destination adapters must be idempotent by ID.
 */
export async function executeStorageTransition(
  repository: StorageTransitionRepository,
  input: StorageTransitionInput,
  progress?: StorageTransitionProgress,
): Promise<StorageTransitionResult> {
  for (const [name, value] of Object.entries({
    transitionId: input.transitionId,
    destination: input.destination,
    tenantId: input.tenantId,
    identityId: input.identityId,
    recordId: input.recordId,
  })) {
    if (!value.trim()) throw new Error(name + " is required.");
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new Error("expectedVersion must be a positive integer.");
  }

  const lease = await repository.acquireLease({
    tenantId: input.tenantId,
    identityId: input.identityId,
    recordId: input.recordId,
    expectedVersion: input.expectedVersion,
    transitionId: input.transitionId,
    destination: input.destination,
  });
  if (!lease) return { status: "BUSY" };

  try {
    const source = await repository.readSource({
      tenantId: input.tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
    });
    if (!source || source.record.tenantId !== input.tenantId ||
        source.record.identityId !== input.identityId ||
        source.record.recordId !== input.recordId ||
        source.record.version !== input.expectedVersion) {
      return { status: "CONFLICT" };
    }

    const digest = source.state === "TRANSITIONED" && source.digest
    ? source.digest
    : lifecycleRecordDigest(source.record);
    let destinationRef: string;

    if (source.state === "TRANSITIONED") {
      if (source.transitionId !== input.transitionId || source.digest !== digest || !source.destinationRef) {
        return { status: "CONFLICT" };
      }
      destinationRef = source.destinationRef;
    } else {
      await progress?.copyStarted();
      const written = await repository.writeDestination({
        transitionId: input.transitionId,
        destination: input.destination,
        record: source.record,
        digest,
      });
      if (!written.destinationRef.trim()) {
        throw new Error("Destination adapter did not return a durable destination reference.");
      }
      destinationRef = written.destinationRef;
    }

    const destination = await repository.readDestination({
      tenantId: input.tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
      recordVersion: input.expectedVersion,
      transitionId: input.transitionId,
      destination: input.destination,
    });
    if (!destination || destination.digest !== digest ||
        (destination.record !== undefined && lifecycleRecordDigest(destination.record) !== digest)) {
      throw new Error("Destination verification failed; source payload was retained.");
    }
    await progress?.destinationVerified({ digest, destinationRef });

    if (source.state !== "TRANSITIONED") {
      const committed = await repository.markSourceTransitioned({
        transitionId: input.transitionId,
        leaseId: lease.leaseId,
        expectedVersion: input.expectedVersion,
        destinationRef,
        digest,
      });
      if (committed !== "COMMITTED") return { status: "CONFLICT" };
    }
    await progress?.sourceCommitted();

    const cleanup = await repository.deleteSourcePayload({
      transitionId: input.transitionId,
      leaseId: lease.leaseId,
      expectedVersion: input.expectedVersion,
    });
    if (cleanup === "RETAINED") {
      return { status: "SOURCE_RETAINED", digest, destinationRef, sourcePayloadRetained: true };
    }
    await progress?.completed();
    return { status: "COMPLETED", digest, destinationRef };
  } finally {
    await repository.releaseLease({ transitionId: input.transitionId, leaseId: lease.leaseId });
  }
}

/**
 * Durable wrapper: records immutable operation intent, claims a persisted
 * lease, and checkpoints every copy/verify/commit/cleanup boundary. A crash
 * leaves the last durable stage available for a later worker to resume.
 */
export async function executeDurableStorageTransition(
  repository: StorageTransitionRepository,
  ledger: LifecycleOperationLedgerPort,
  input: StorageTransitionInput & { readonly leaseId: string; readonly leaseSeconds?: number },
): Promise<StorageTransitionResult> {
  const operationInput: LifecycleOperationInput = {
    tenantId: input.tenantId,
    transitionId: input.transitionId,
    identityId: input.identityId,
    recordId: input.recordId,
    expectedVersion: input.expectedVersion,
    destination: input.destination,
  };
  const existing = await ledger.create(operationInput);
  if (existing.stage === "COMPLETED") {
    if (!existing.digest || !existing.destinationRef) return { status: "CONFLICT" };
    return { status: "COMPLETED", digest: existing.digest, destinationRef: existing.destinationRef };
  }

  const claim = await ledger.claim({
    tenantId: input.tenantId,
    transitionId: input.transitionId,
    leaseId: input.leaseId,
    leaseSeconds: input.leaseSeconds ?? 120,
  });
  if (!claim) return { status: "BUSY" };

  let stage = claim.operation.stage;
  let lastErrorCode: string | undefined;
  const advanceTo = async (
    target: LifecycleOperationStage,
    metadata?: { readonly digest?: string; readonly destinationRef?: string },
  ) => {
    const order: LifecycleOperationStage[] = [
      "REQUESTED", "COPYING", "DESTINATION_VERIFIED", "SOURCE_COMMITTED", "COMPLETED",
    ];
    const targetIndex = order.indexOf(target);
    while (order.indexOf(stage) < targetIndex) {
      const nextStage = order[order.indexOf(stage) + 1];
      if (!nextStage) throw new Error("Lifecycle operation is already at its terminal stage.");
      const result = await ledger.advance({
        tenantId: input.tenantId,
        transitionId: input.transitionId,
        leaseId: claim.leaseId,
        expectedStage: stage,
        nextStage,
        ...(nextStage === "DESTINATION_VERIFIED" ? metadata : {}),
      });
      stage = result.stage;
    }
  };

  try {
    if (stage === "COMPLETED") {
      if (!claim.operation.digest || !claim.operation.destinationRef) return { status: "CONFLICT" };
      return {
        status: "COMPLETED",
        digest: claim.operation.digest,
        destinationRef: claim.operation.destinationRef,
      };
    }
    const progress: StorageTransitionProgress = {
      copyStarted: async () => advanceTo("COPYING"),
      destinationVerified: async ({ digest, destinationRef }) =>
        advanceTo("DESTINATION_VERIFIED", { digest, destinationRef }),
      sourceCommitted: async () => advanceTo("SOURCE_COMMITTED"),
      completed: async () => advanceTo("COMPLETED"),
    };
    const result = await executeStorageTransition(repository, input, progress);
    if (result.status === "CONFLICT") lastErrorCode = "SOURCE_VERSION_OR_COMMIT_CONFLICT";
    if (result.status === "BUSY") lastErrorCode = "SOURCE_TRANSITION_BUSY";
    return result;
  } catch (error) {
    lastErrorCode = error instanceof Error && error.name === "LifecycleOperationConflictError"
      ? "LEDGER_CONFLICT"
      : "LIFECYCLE_STEP_FAILED";
    throw error;
  } finally {
    await ledger.release({
      tenantId: input.tenantId,
      transitionId: input.transitionId,
      leaseId: claim.leaseId,
      ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
    });
  }
}
