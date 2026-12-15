import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { S3GlacierArchiveObjectStore } from "./s3-glacier-archive-store.js";
import type { ArchivedRecordManifest, ArchiveManifestRepository } from "./storage-restore-service.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "./storage-transition.js";

export class ArchiveRestoreRequiredError extends Error {
  constructor() {
    super("Archived record requires an active Glacier restore before it can be read.");
    this.name = "ArchiveRestoreRequiredError";
  }
}

export class ArchivedRecordConflictError extends Error {
  constructor() {
    super("Archived record changed during read or rehydration.");
    this.name = "ArchivedRecordConflictError";
  }
}

/**
 * Customer read/rehydration adapter for records whose hot payload has already
 * been removed after verified archival. The hot table retains only a pointer;
 * the archive manifest and S3 adapter remain the source of truth for the copy.
 */
export class DynamoDbArchivedRecordRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly manifests: ArchiveManifestRepository,
    private readonly archive: Pick<S3GlacierArchiveObjectStore, "readArchiveRecord">,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  /**
   * Checks that the customer archive-read resolver can resolve the exact
   * pending pointer/manifest pair before source cleanup. This deliberately
   * performs no S3 object read or Glacier restore request: destination bytes
   * and digest are verified separately by the transition worker.
   */
  async verifyPendingArchivePointer(pointer: Record<string, unknown>): Promise<boolean> {
    const tenantId = pointer.tenantId;
    const identityId = pointer.identityId;
    const recordId = pointer.recordId;
    if (pointer.storageState !== "ARCHIVE_PENDING_CLEANUP" ||
        typeof tenantId !== "string" || typeof identityId !== "string" ||
        typeof recordId !== "string" || !Number.isSafeInteger(pointer.version) ||
        typeof pointer.archiveRef !== "string" ||
        typeof pointer.archiveDigest !== "string" ||
        typeof pointer.archiveTransitionId !== "string" ||
        typeof pointer.archiveStorageClass !== "string") {
      return false;
    }
    const manifest = await this.manifests.get({ tenantId, identityId, recordId });
    return Boolean(manifest &&
      manifest.tenantId === tenantId &&
      manifest.identityId === identityId &&
      manifest.recordId === recordId &&
      manifest.recordVersion === pointer.version &&
      manifest.archiveRef === pointer.archiveRef &&
      manifest.digest === pointer.archiveDigest &&
      manifest.transitionId === pointer.archiveTransitionId &&
      manifest.storageClass === pointer.archiveStorageClass &&
      manifest.state === "ARCHIVE_PENDING_CLEANUP");
  }

  async readRecord(pointer: Record<string, unknown>): Promise<LifecycleRecord> {
    const { manifest, record } = await this.loadVerified(pointer);
    if (manifest.storageClass !== "S3_GLACIER_INSTANT_RETRIEVAL") {
      const nowEpoch = Math.floor(this.now().getTime() / 1000);
      if (manifest.state !== "AVAILABLE" ||
          typeof manifest.restoreAvailableUntil !== "number" ||
          manifest.restoreAvailableUntil <= nowEpoch) {
        throw new ArchiveRestoreRequiredError();
      }
    }
    // S3 retrieval can finish after the temporary Glacier restore expires.
    // Re-read the strongly consistent manifest after fetching bytes and only
    // release the payload if the same archive pointer is still available.
    if (manifest.storageClass !== "S3_GLACIER_INSTANT_RETRIEVAL") {
      const latest = await this.manifests.get({
        tenantId: manifest.tenantId,
        identityId: manifest.identityId,
        recordId: manifest.recordId,
      });
      const nowEpoch = Math.floor(this.now().getTime() / 1000);
      if (!latest ||
          latest.recordVersion !== manifest.recordVersion ||
          latest.transitionId !== manifest.transitionId ||
          latest.archiveRef !== manifest.archiveRef ||
          latest.digest !== manifest.digest ||
          latest.storageClass !== manifest.storageClass) {
        throw new ArchivedRecordConflictError();
      }
      if (latest.state !== "AVAILABLE" ||
          typeof latest.restoreAvailableUntil !== "number" ||
          latest.restoreAvailableUntil <= nowEpoch) {
        throw new ArchiveRestoreRequiredError();
      }
    }
    return record;
  }

  async rehydrate(pointer: Record<string, unknown>): Promise<"REHYDRATED" | "ALREADY_HOT" | "CONFLICT"> {
    const { manifest, record } = await this.loadVerified(pointer);
    const tenant = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { PK: "TENANT#" + manifest.tenantId, SK: "METADATA" },
      ConsistentRead: true,
    }));
    if (!tenant.Item || tenant.Item.status !== "ACTIVE" || !Number.isSafeInteger(tenant.Item.version)) {
      return "CONFLICT";
    }
    const timestamp = this.now().toISOString();
    const nowEpoch = Math.floor(this.now().getTime() / 1000);
    const key = {
      PK: "TENANT#" + manifest.tenantId + "#IDENTITY#" + manifest.identityId,
      SK: "RECORD#" + manifest.recordId,
    };
    const coldRestore = manifest.storageClass !== "S3_GLACIER_INSTANT_RETRIEVAL";
    const manifestStateCondition = coldRestore
      ? "#state = :available AND restoreAvailableUntil > :nowEpoch"
      : "#state IN (:archived, :available)";
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: key,
              UpdateExpression: "SET #data = :data, storageState = :hot, rehydratedFromArchiveTransitionId = :transitionId, rehydratedAt = :now REMOVE archiveRef, archiveDigest, archiveTransitionId, archiveStorageClass, archiveMarkedAt",
              ConditionExpression: "#version = :version AND storageState = :archived AND archiveTransitionId = :transitionId AND archiveDigest = :digest AND archiveRef = :archiveRef AND archiveStorageClass = :storageClass",
              ExpressionAttributeNames: { "#data": "data", "#version": "version" },
              ExpressionAttributeValues: {
                ":data": record.data,
                ":hot": "HOT",
                ":archived": "ARCHIVED",
                ":version": manifest.recordVersion,
                ":transitionId": manifest.transitionId,
                ":digest": manifest.digest,
                ":archiveRef": manifest.archiveRef,
                ":storageClass": manifest.storageClass,
                ":now": timestamp,
              },
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: {
                PK: "TENANT#" + manifest.tenantId,
                SK: "LIFECYCLE_ARCHIVE#IDENTITY#" + manifest.identityId + "#RECORD#" + manifest.recordId,
              },
              UpdateExpression: "SET #state = :rehydrated, rehydratedAt = :now",
              ConditionExpression: "entityType = :manifestType AND transitionId = :transitionId AND recordVersion = :version AND digest = :digest AND archiveRef = :archiveRef AND storageClass = :storageClass AND " + manifestStateCondition,
              ExpressionAttributeNames: { "#state": "state" },
              ExpressionAttributeValues: {
                ":manifestType": "MIS_ARCHIVE_MANIFEST",
                ":transitionId": manifest.transitionId,
                ":version": manifest.recordVersion,
                ":digest": manifest.digest,
                ":archiveRef": manifest.archiveRef,
                ":storageClass": manifest.storageClass,
                ":archived": "ARCHIVED",
                ":available": "AVAILABLE",
                ":rehydrated": "REHYDRATED",
                ":now": timestamp,
                ...(coldRestore ? { ":nowEpoch": nowEpoch } : {}),
              },
            },
          },
          {
            ConditionCheck: {
              TableName: this.tableName,
              Key: { PK: "TENANT#" + manifest.tenantId, SK: "METADATA" },
              ConditionExpression: "#status = :active AND #version = :tenantVersion",
              ExpressionAttributeNames: { "#status": "status", "#version": "version" },
              ExpressionAttributeValues: { ":active": "ACTIVE", ":tenantVersion": tenant.Item.version },
            },
          },
        ],
      }));
      return "REHYDRATED";
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        const latest = await this.client.send(new GetCommand({
          TableName: this.tableName, Key: key, ConsistentRead: true,
        }));
        if (latest.Item?.version === manifest.recordVersion &&
            (latest.Item.storageState === undefined || latest.Item.storageState === "HOT")) return "ALREADY_HOT";
        return "CONFLICT";
      }
      throw error;
    }
  }

  private async loadVerified(pointer: Record<string, unknown>): Promise<{
    readonly manifest: ArchivedRecordManifest;
    readonly record: LifecycleRecord;
  }> {
    const tenantId = pointer.tenantId;
    const identityId = pointer.identityId;
    const recordId = pointer.recordId;
    if (pointer.storageState !== "ARCHIVED" ||
        typeof tenantId !== "string" || typeof identityId !== "string" ||
        typeof recordId !== "string" || !Number.isSafeInteger(pointer.version)) {
      throw new ArchivedRecordConflictError();
    }
    const manifest = await this.manifests.get({ tenantId, identityId, recordId });
    if (!manifest || manifest.tenantId !== tenantId || manifest.identityId !== identityId ||
        manifest.recordId !== recordId || manifest.recordVersion !== pointer.version ||
        manifest.archiveRef !== pointer.archiveRef ||
        manifest.transitionId !== pointer.archiveTransitionId ||
        manifest.digest !== pointer.archiveDigest ||
        manifest.storageClass !== pointer.archiveStorageClass ||
        (manifest.state !== "ARCHIVED" && manifest.state !== "AVAILABLE")) {
      throw new ArchivedRecordConflictError();
    }
    if (manifest.storageClass !== "S3_GLACIER_INSTANT_RETRIEVAL") {
      const nowEpoch = Math.floor(this.now().getTime() / 1000);
      if (manifest.state !== "AVAILABLE" ||
          typeof manifest.restoreAvailableUntil !== "number" ||
          manifest.restoreAvailableUntil <= nowEpoch) {
        throw new ArchiveRestoreRequiredError();
      }
    }
    const record = await this.archive.readArchiveRecord({
      tenantId, identityId, recordId,
      recordVersion: manifest.recordVersion,
      transitionId: manifest.transitionId,
      archiveRef: manifest.archiveRef,
    });
    if (record.tenantId !== tenantId || record.identityId !== identityId ||
        record.recordId !== recordId || record.version !== manifest.recordVersion ||
        lifecycleRecordDigest(record) !== manifest.digest) {
      throw new ArchivedRecordConflictError();
    }
    return { manifest, record };
  }
}
