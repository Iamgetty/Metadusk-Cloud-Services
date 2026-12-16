import { randomUUID } from "node:crypto";
import {
  DeleteCommand,
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { S3GlacierArchiveObjectStore } from "./s3-glacier-archive-store.js";
import type { DynamoDbArchivedRecordRepository } from "./dynamodb-archived-record.js";
import type {
  LifecycleRecord,
  LifecycleSourceSnapshot,
  StorageArchiveDestination,
  StorageTransitionRepository,
} from "./storage-transition.js";

/**
 * DynamoDB source-side transition adapter.
 *
 * The archive manifest and source transition marker are committed atomically.
 * Payload deletion occurs only after destination verification, and leaves a
 * durable ARCHIVED pointer that the customer repository resolves through the
 * manifest and verified S3 archive reader.
 */
function recordPartition(tenantId: string, identityId: string): string {
  return "TENANT#" + tenantId + "#IDENTITY#" + identityId;
}

function recordSort(recordId: string): string {
  return "RECORD#" + recordId;
}

function leaseSort(recordId: string): string {
  return "LIFECYCLE_LEASE#RECORD#" + recordId;
}

function manifestKey(tenantId: string, identityId: string, recordId: string) {
  return {
    PK: "TENANT#" + tenantId,
    SK: "LIFECYCLE_ARCHIVE#IDENTITY#" + identityId + "#RECORD#" + recordId,
  };
}

interface StoredRecord extends LifecycleRecord {
  readonly entityType?: string;
  readonly storageState?: string;
  readonly archiveRef?: string;
  readonly archiveDigest?: string;
  readonly archiveTransitionId?: string;
  readonly archiveStorageClass?: StorageArchiveDestination;
}

export class DynamoDbStorageTransitionRepository implements StorageTransitionRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly archive: Pick<S3GlacierArchiveObjectStore, "writeDestination" | "readDestination">,
    private readonly now: () => Date = () => new Date(),
    private readonly archiveReads?: Pick<DynamoDbArchivedRecordRepository, "verifyPendingArchivePointer">,
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async acquireLease(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly expectedVersion: number;
    readonly transitionId: string;
    readonly destination: StorageArchiveDestination;
  }): Promise<{ readonly leaseId: string } | null> {
    const leaseContext = Buffer.from(JSON.stringify({ tenantId: input.tenantId, identityId: input.identityId, recordId: input.recordId, transitionId: input.transitionId, expectedVersion: input.expectedVersion, destination: input.destination }), "utf8").toString("base64url");
    const leaseId = leaseContext + "." + randomUUID();
    const now = Math.floor(this.now().getTime() / 1000);
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: {
          PK: recordPartition(input.tenantId, input.identityId),
          SK: leaseSort(input.recordId),
        },
        UpdateExpression: "SET leaseId = :leaseId, leaseUntil = :leaseUntil, transitionId = :transitionId, expectedVersion = :expectedVersion",
        ConditionExpression: "attribute_not_exists(leaseUntil) OR leaseUntil <= :now",
        ExpressionAttributeValues: {
          ":leaseId": leaseId,
          ":leaseUntil": now + 180,
          ":transitionId": input.transitionId,
          ":expectedVersion": input.expectedVersion,
          ":now": now,
        },
      }));
      return { leaseId };
    } catch (error) {
      if (error instanceof Error && error.name === "ConditionalCheckFailedException") return null;
      throw error;
    }
  }

  async readSource(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<LifecycleSourceSnapshot | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        PK: recordPartition(input.tenantId, input.identityId),
        SK: recordSort(input.recordId),
      },
      ConsistentRead: true,
    }));
    if (!result.Item || result.Item.entityType !== "IDENTITY_RECORD") return null;
    const item = result.Item as StoredRecord;
    if (item.tenantId !== input.tenantId ||
        item.identityId !== input.identityId || item.recordId !== input.recordId) return null;
    const {
      PK: _pk, SK: _sk, entityType: _entityType,
      storageState: _storageState, archiveRef: _archiveRef,
      archiveDigest: _archiveDigest, archiveTransitionId: _archiveTransitionId,
      ...record
    } = result.Item;
    if (item.storageState === "ARCHIVED") {
      return {
        record: { ...record, data: {} } as LifecycleRecord,
        state: "TRANSITIONED",
        ...(item.archiveRef === undefined ? {} : { destinationRef: item.archiveRef }),
        ...(item.archiveDigest === undefined ? {} : { digest: item.archiveDigest }),
        ...(item.archiveTransitionId === undefined ? {} : { transitionId: item.archiveTransitionId }),
      };
    }
    if (!item.data) return null;
    const lifecycleRecord = record as LifecycleRecord;
    if (item.storageState === "ARCHIVE_PENDING_CLEANUP") {
      return {
        record: lifecycleRecord,
        state: "TRANSITIONED",
        ...(item.archiveRef === undefined ? {} : { destinationRef: item.archiveRef }),
        ...(item.archiveDigest === undefined ? {} : { digest: item.archiveDigest }),
        ...(item.archiveTransitionId === undefined ? {} : { transitionId: item.archiveTransitionId }),
      };
    }
    if (item.storageState && item.storageState !== "HOT") return null;
    return { record: lifecycleRecord, state: "ACTIVE" };
  }

  writeDestination(input: Parameters<StorageTransitionRepository["writeDestination"]>[0]) {
    return this.archive.writeDestination(input);
  }

  readDestination(input: Parameters<StorageTransitionRepository["readDestination"]>[0]) {
    return this.archive.readDestination(input);
  }

  async markSourceTransitioned(input: {
    readonly transitionId: string;
    readonly leaseId: string;
    readonly expectedVersion: number;
    readonly destinationRef: string;
    readonly digest: string;
  }): Promise<"COMMITTED" | "CONFLICT"> {
    const lease = await this.findLease(input.leaseId);
    if (!lease) return "CONFLICT";
    const { tenantId, identityId, recordId } = lease;
    const timestamp = this.now().toISOString();
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: {
                PK: recordPartition(tenantId, identityId),
                SK: leaseSort(recordId),
              },
              ConditionExpression: "leaseId = :leaseId AND transitionId = :transitionId AND expectedVersion = :expectedVersion AND leaseUntil > :now",
              ExpressionAttributeValues: {
                ":leaseId": input.leaseId,
                ":transitionId": input.transitionId,
                ":expectedVersion": input.expectedVersion,
                ":now": Math.floor(this.now().getTime() / 1000),
              },
            },
          },
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: "TENANT#" + tenantId, SK: "METADATA" },
              ConditionExpression: "#status = :suspended",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: { ":suspended": "SUSPENDED" },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: {
                PK: recordPartition(tenantId, identityId),
                SK: recordSort(recordId),
              },
              UpdateExpression: "SET storageState = :pending, archiveRef = :archiveRef, archiveDigest = :digest, archiveTransitionId = :transitionId, archiveStorageClass = :storageClass, archiveMarkedAt = :markedAt",
              ConditionExpression: "#version = :expectedVersion AND (attribute_not_exists(storageState) OR storageState = :hot) AND (attribute_not_exists(archiveTransitionId) OR archiveTransitionId = :transitionId)",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: {
                ":pending": "ARCHIVE_PENDING_CLEANUP",
                ":archiveRef": input.destinationRef,
                ":digest": input.digest,
                ":transitionId": input.transitionId,
                ":storageClass": lease.destination,
                ":markedAt": timestamp,
                ":expectedVersion": input.expectedVersion,
                ":hot": "HOT",
              },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: {
                ...manifestKey(tenantId, identityId, recordId),
                entityType: "MIS_ARCHIVE_MANIFEST",
                tenantId,
                identityId,
                recordId,
                recordVersion: input.expectedVersion,
                archiveRef: input.destinationRef,
                storageClass: lease.destination,
                state: "ARCHIVE_PENDING_CLEANUP",
                transitionId: input.transitionId,
                digest: input.digest,
                createdAt: timestamp,
              },
              ConditionExpression: "attribute_not_exists(PK) OR transitionId = :transitionId OR #state = :rehydrated",
              ExpressionAttributeNames: { "#state": "state" },
              ExpressionAttributeValues: { ":transitionId": input.transitionId, ":rehydrated": "REHYDRATED" },
            },
          },
        ],
      }));
      return "COMMITTED";
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") return "CONFLICT";
      throw error;
    }
  }

  async deleteSourcePayload(input: {
    readonly transitionId: string;
    readonly leaseId: string;
    readonly expectedVersion: number;
  }): Promise<"DELETED" | "RETAINED"> {
    if (!this.archiveReads) return "RETAINED";
    const lease = await this.findLease(input.leaseId);
    if (!lease || lease.transitionId !== input.transitionId ||
        lease.expectedVersion !== input.expectedVersion) {
      throw new Error("TRANSITION_LEASE_LOST");
    }
    const { tenantId, identityId, recordId, destination } = lease;
    const key = {
      PK: recordPartition(tenantId, identityId),
      SK: recordSort(recordId),
    };
    const sourceResult = await this.client.send(new GetCommand({
      TableName: this.tableName, Key: key, ConsistentRead: true,
    }));
    const source = sourceResult.Item as StoredRecord | undefined;
    if (!source || source.version !== input.expectedVersion ||
        source.archiveTransitionId !== input.transitionId ||
        typeof source.archiveRef !== "string" ||
        typeof source.archiveDigest !== "string") {
      throw new Error("TRANSITION_SOURCE_CHANGED");
    }

    const destinationCheck = await this.archive.readDestination({
      tenantId, identityId, recordId,
      recordVersion: input.expectedVersion,
      transitionId: input.transitionId,
      destination,
    });
    if (!destinationCheck || destinationCheck.digest !== source.archiveDigest) {
      throw new Error("ARCHIVE_DESTINATION_VERIFICATION_FAILED");
    }

    const manifestResult = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: manifestKey(tenantId, identityId, recordId),
      ConsistentRead: true,
    }));
    const manifest = manifestResult.Item;
    if (!manifest || manifest.entityType !== "MIS_ARCHIVE_MANIFEST" ||
        (manifest.state !== "ARCHIVE_PENDING_CLEANUP" && manifest.state !== "ARCHIVED") ||
        manifest.transitionId !== input.transitionId ||
        manifest.recordVersion !== input.expectedVersion ||
        manifest.digest !== source.archiveDigest ||
        manifest.archiveRef !== source.archiveRef) {
      throw new Error("ARCHIVE_MANIFEST_VERIFICATION_FAILED");
    }
    if (source.storageState === "ARCHIVED") {
      if (manifest.state !== "ARCHIVED") throw new Error("ARCHIVE_MANIFEST_VERIFICATION_FAILED");
      return "DELETED";
    }
    if (source.storageState !== "ARCHIVE_PENDING_CLEANUP" || !source.data ||
        manifest.state !== "ARCHIVE_PENDING_CLEANUP") {
      throw new Error("TRANSITION_SOURCE_NOT_PENDING_CLEANUP");
    }

    // Resolve the pending source pointer through the same manifest repository
    // used by customer archive reads. This is metadata-only: it must not issue
    // an S3 GetObject or trigger a paid/async Glacier restore.
    const pointerVerified = await this.archiveReads.verifyPendingArchivePointer({
      tenantId,
      identityId,
      recordId,
      version: source.version,
      storageState: source.storageState,
      archiveRef: source.archiveRef,
      archiveDigest: source.archiveDigest,
      archiveTransitionId: source.archiveTransitionId,
      archiveStorageClass: source.archiveStorageClass,
    });
    if (!pointerVerified) {
      throw new Error("ARCHIVE_READ_PATH_PREFLIGHT_FAILED");
    }

    const now = this.now();
    const nowEpoch = Math.floor(now.getTime() / 1000);
    const timestamp = now.toISOString();
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: recordPartition(tenantId, identityId), SK: leaseSort(recordId) },
              ConditionExpression: "leaseId = :leaseId AND transitionId = :transitionId AND expectedVersion = :version AND leaseUntil > :now",
              ExpressionAttributeValues: {
                ":leaseId": input.leaseId, ":transitionId": input.transitionId,
                ":version": input.expectedVersion, ":now": nowEpoch,
              },
            },
          },
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: "TENANT#" + tenantId, SK: "METADATA" },
              ConditionExpression: "#status = :suspended",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: { ":suspended": "SUSPENDED" },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: key,
              UpdateExpression: "SET storageState = :archived, archiveCleanedAt = :now REMOVE #data",
              ConditionExpression: "#version = :version AND storageState = :pending AND archiveTransitionId = :transitionId AND archiveDigest = :digest AND archiveRef = :archiveRef AND archiveStorageClass = :storageClass",
              ExpressionAttributeNames: { "#version": "version", "#data": "data" },
              ExpressionAttributeValues: {
                ":archived": "ARCHIVED", ":pending": "ARCHIVE_PENDING_CLEANUP",
                ":version": input.expectedVersion, ":transitionId": input.transitionId,
                ":digest": source.archiveDigest, ":archiveRef": source.archiveRef,
                ":storageClass": destination, ":now": timestamp,
              },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: manifestKey(tenantId, identityId, recordId),
              UpdateExpression: "SET #state = :archived, archivedAt = :now",
              ConditionExpression: "entityType = :manifestType AND #state = :pending AND transitionId = :transitionId AND recordVersion = :version AND digest = :digest AND archiveRef = :archiveRef AND storageClass = :storageClass",
              ExpressionAttributeNames: { "#state": "state" },
              ExpressionAttributeValues: {
                ":manifestType": "MIS_ARCHIVE_MANIFEST",
                ":archived": "ARCHIVED", ":pending": "ARCHIVE_PENDING_CLEANUP",
                ":transitionId": input.transitionId, ":version": input.expectedVersion,
                ":digest": source.archiveDigest, ":archiveRef": source.archiveRef,
                ":storageClass": destination, ":now": timestamp,
              },
            },
          },
        ],
      }));
      return "DELETED";
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        const latest = await this.client.send(new GetCommand({ TableName: this.tableName, Key: key, ConsistentRead: true }));
        const latestManifest = await this.client.send(new GetCommand({
          TableName: this.tableName,
          Key: manifestKey(tenantId, identityId, recordId),
          ConsistentRead: true,
        }));
        const committedSource = latest.Item;
        const committedManifest = latestManifest.Item;
        if (committedSource?.storageState === "ARCHIVED" &&
            committedSource.version === input.expectedVersion &&
            committedSource.archiveTransitionId === input.transitionId &&
            committedSource.archiveDigest === source.archiveDigest &&
            committedSource.archiveRef === source.archiveRef &&
            committedSource.archiveStorageClass === destination &&
            committedManifest?.entityType === "MIS_ARCHIVE_MANIFEST" &&
            committedManifest.state === "ARCHIVED" &&
            committedManifest.transitionId === input.transitionId &&
            committedManifest.recordVersion === input.expectedVersion &&
            committedManifest.digest === source.archiveDigest &&
            committedManifest.archiveRef === source.archiveRef &&
            committedManifest.storageClass === destination) return "DELETED";
      }
      throw error;
    }
  }

  async releaseLease(input: { readonly transitionId: string; readonly leaseId: string }): Promise<void> {
    const lease = await this.findLease(input.leaseId);
    if (!lease || lease.transitionId !== input.transitionId) return;
    await this.client.send(new DeleteCommand({
      TableName: this.tableName,
      Key: {
        PK: recordPartition(lease.tenantId, lease.identityId),
        SK: leaseSort(lease.recordId),
      },
      ConditionExpression: "leaseId = :leaseId AND transitionId = :transitionId",
      ExpressionAttributeValues: {
        ":leaseId": input.leaseId,
        ":transitionId": input.transitionId,
      },
    }));
  }

  private async findLease(leaseId: string): Promise<{
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly transitionId: string;
    readonly expectedVersion: number;
    readonly destination: StorageArchiveDestination;
  } | null> {
    const encoded = leaseId.split(".", 1)[0];
    if (!encoded || leaseId.length > 2048) return null;
    let context: {
      tenantId: string; identityId: string; recordId: string;
      transitionId: string; expectedVersion: number; destination: StorageArchiveDestination;
    };
    try {
      context = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as typeof context;
    } catch {
      return null;
    }
    if (!context.tenantId || !context.identityId || !context.recordId ||
        !context.transitionId || !Number.isSafeInteger(context.expectedVersion) ||
        !["S3_GLACIER_INSTANT_RETRIEVAL", "S3_GLACIER_FLEXIBLE_RETRIEVAL", "S3_GLACIER_DEEP_ARCHIVE"].includes(context.destination)) return null;
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: recordPartition(context.tenantId, context.identityId), SK: leaseSort(context.recordId) },
      ConsistentRead: true,
    }));
    const item = result.Item;
    if (!item || item.leaseId !== leaseId || item.transitionId !== context.transitionId ||
        item.expectedVersion !== context.expectedVersion ||
        Number(item.leaseUntil) <= Math.floor(this.now().getTime() / 1000)) return null;
    return context;
  }
}
