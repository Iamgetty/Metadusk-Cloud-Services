import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { ArchiveManifestRepository, ArchivedRecordManifest } from "./storage-restore-service.js";

interface StoredArchiveManifest {
  readonly entityType?: string;
  readonly tenantId?: string;
  readonly identityId?: string;
  readonly recordId?: string;
  readonly recordVersion?: number;
  readonly archiveRef?: string;
  readonly transitionId?: string;
  readonly storageClass?: string;
  readonly state?: string;
}

export class DynamoDbArchiveManifestRepository implements ArchiveManifestRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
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
        !["S3_GLACIER_INSTANT_RETRIEVAL", "S3_GLACIER_FLEXIBLE_RETRIEVAL", "S3_GLACIER_DEEP_ARCHIVE"].includes(String(manifest.storageClass)) ||
        !["ARCHIVE_PENDING_CLEANUP", "ARCHIVED", "RESTORING", "AVAILABLE"].includes(String(manifest.state))) {
      return null;
    }
    return {
      tenantId: input.tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
      recordVersion: manifest.recordVersion as number,
      archiveRef: manifest.archiveRef,
      transitionId: manifest.transitionId,
      storageClass: manifest.storageClass as ArchivedRecordManifest["storageClass"],
      state: manifest.state as ArchivedRecordManifest["state"],
    };
  }
}
