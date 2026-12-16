import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { ArchiveManifestRepository, ArchivedRecordManifest } from "./storage-restore-service.js";

interface StoredArchiveManifest {
  readonly entityType?: string;
  readonly tenantId?: string;
  readonly identityId?: string;
  readonly recordId?: string;
  readonly recordVersion?: number;
  readonly archiveRef?: string;
  readonly transitionId?: string;
  readonly digest?: string;
  readonly storageClass?: string;
  readonly state?: string;
  readonly restoreAvailableUntil?: number;
}

export class DynamoDbArchiveManifestRepository implements ArchiveManifestRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async get(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<ArchivedRecordManifest | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        PK: "TENANT#" + input.tenantId,
        SK: "LIFECYCLE_ARCHIVE#IDENTITY#" + input.identityId + "#RECORD#" + input.recordId,
      },
      ConsistentRead: true,
    }));
    if (!result.Item) return null;
    const manifest = result.Item as StoredArchiveManifest;
    if (manifest.entityType !== "MIS_ARCHIVE_MANIFEST" ||
        manifest.tenantId !== input.tenantId ||
        manifest.identityId !== input.identityId ||
        manifest.recordId !== input.recordId ||
        !Number.isSafeInteger(manifest.recordVersion) || (manifest.recordVersion ?? 0) < 1 ||
        typeof manifest.archiveRef !== "string" || !manifest.archiveRef.trim() ||
        typeof manifest.transitionId !== "string" || !manifest.transitionId.trim() ||
        typeof manifest.digest !== "string" || !/^[a-f0-9]{64}$/.test(manifest.digest) ||
        !["S3_GLACIER_INSTANT_RETRIEVAL", "S3_GLACIER_FLEXIBLE_RETRIEVAL", "S3_GLACIER_DEEP_ARCHIVE"].includes(String(manifest.storageClass)) ||
        !["ARCHIVE_PENDING_CLEANUP", "ARCHIVED", "RESTORING", "AVAILABLE", "REHYDRATED"].includes(String(manifest.state))) {
      return null;
    }
    return {
      tenantId: input.tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
      recordVersion: manifest.recordVersion as number,
      archiveRef: manifest.archiveRef,
      transitionId: manifest.transitionId,
      digest: manifest.digest,
      storageClass: manifest.storageClass as ArchivedRecordManifest["storageClass"],
      state: manifest.state as ArchivedRecordManifest["state"],
      ...(Number.isSafeInteger(manifest.restoreAvailableUntil) ? { restoreAvailableUntil: manifest.restoreAvailableUntil } : {}),
    };
  }

  /** Confirm the temporary archive copy only while the original hot source/version is retained. */
  async markRestoreAvailable(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly recordVersion: number;
    readonly transitionId: string;
    readonly archiveRef: string;
    readonly digest: string;
    readonly storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL" | "S3_GLACIER_DEEP_ARCHIVE";
    readonly restoreAvailableUntil: number;
  }): Promise<void> {
    await this.client.send(new TransactWriteCommand({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: this.tableName,
            Key: {
              PK: "TENANT#" + input.tenantId + "#IDENTITY#" + input.identityId,
              SK: "RECORD#" + input.recordId,
            },
            ConditionExpression: "entityType = :recordType AND #version = :version AND storageState = :archived AND archiveTransitionId = :transitionId AND archiveRef = :archiveRef AND archiveDigest = :digest AND archiveStorageClass = :storageClass",
            ExpressionAttributeNames: { "#version": "version" },
            ExpressionAttributeValues: {
              ":recordType": "IDENTITY_RECORD",
              ":version": input.recordVersion,
              ":archived": "ARCHIVED",
              ":transitionId": input.transitionId,
              ":archiveRef": input.archiveRef,
              ":digest": input.digest,
              ":storageClass": input.storageClass,
            },
          },
        },
        {
          Update: {
            TableName: this.tableName,
            Key: {
              PK: "TENANT#" + input.tenantId,
              SK: "LIFECYCLE_ARCHIVE#IDENTITY#" + input.identityId + "#RECORD#" + input.recordId,
            },
            UpdateExpression: "SET #state = :available, restoreAvailableUntil = :until, restoredAt = :now",
            ConditionExpression: "entityType = :manifestType AND transitionId = :transitionId AND recordVersion = :version AND archiveRef = :archiveRef AND digest = :digest AND storageClass = :storageClass AND #state IN (:archived, :restoring, :available) AND (attribute_not_exists(restoreAvailableUntil) OR restoreAvailableUntil <= :until)",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: {
              ":manifestType": "MIS_ARCHIVE_MANIFEST",
              ":transitionId": input.transitionId,
              ":version": input.recordVersion,
              ":archiveRef": input.archiveRef,
              ":digest": input.digest,
              ":storageClass": input.storageClass,
              ":archived": "ARCHIVED",
              ":restoring": "RESTORING",
              ":available": "AVAILABLE",
              ":until": input.restoreAvailableUntil,
              ":now": this.now().toISOString(),
            },
          },
        },
      ],
    }));
  }
}
