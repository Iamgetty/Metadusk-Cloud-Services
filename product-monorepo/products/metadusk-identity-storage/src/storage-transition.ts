import { createHash } from "node:crypto";
import type { JsonValue } from "./types.js";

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
  }): Promise<LifecycleLease | null>;
  readSource(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<LifecycleSourceSnapshot | null>;
  writeDestination(input: {
    readonly transitionId: string;
    readonly destination: string;
    readonly record: LifecycleRecord;
    readonly digest: string;
  }): Promise<void>;
  readDestination(input: {
    readonly transitionId: string;
    readonly destination: string;
  }): Promise<{ readonly record: LifecycleRecord; readonly digest: string } | null>;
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
  }): Promise<void>;
  releaseLease(input: { readonly transitionId: string; readonly leaseId: string }): Promise<void>;
}

export interface StorageTransitionInput {
  readonly transitionId: string;
  readonly destination: string;
  readonly tenantId: string;
  readonly identityId: string;
  readonly recordId: string;
  readonly expectedVersion: number;
}

export type StorageTransitionResult =
  | { readonly status: "BUSY" }
  | { readonly status: "CONFLICT" }
  | { readonly status: "COMPLETED"; readonly digest: string; readonly destinationRef: string };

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
 * Repository implementations must make destination writes idempotent by
 * transitionId and enforce lease/version conditions on source mutations.
 */
export async function executeStorageTransition(
  repository: StorageTransitionRepository,
  input: StorageTransitionInput,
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

    const digest = lifecycleRecordDigest(source.record);
    let destinationRef: string;

    if (source.state === "TRANSITIONED") {
      if (source.transitionId !== input.transitionId || source.digest !== digest || !source.destinationRef) {
        return { status: "CONFLICT" };
      }
      destinationRef = source.destinationRef;
    } else {
      await repository.writeDestination({
        transitionId: input.transitionId,
        destination: input.destination,
        record: source.record,
        digest,
      });
      const destination = await repository.readDestination({
        transitionId: input.transitionId,
        destination: input.destination,
      });
      if (!destination || destination.digest !== digest ||
          lifecycleRecordDigest(destination.record) !== digest) {
        throw new Error("Destination verification failed; source payload was retained.");
      }
      destinationRef = input.destination + "/" + input.transitionId;
      const committed = await repository.markSourceTransitioned({
        transitionId: input.transitionId,
        leaseId: lease.leaseId,
        expectedVersion: input.expectedVersion,
        destinationRef,
        digest,
      });
      if (committed !== "COMMITTED") return { status: "CONFLICT" };
    }

    await repository.deleteSourcePayload({
      transitionId: input.transitionId,
      leaseId: lease.leaseId,
      expectedVersion: input.expectedVersion,
    });
    return { status: "COMPLETED", digest, destinationRef };
  } finally {
    await repository.releaseLease({ transitionId: input.transitionId, leaseId: lease.leaseId });
  }
}
