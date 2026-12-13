import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type {
  LifecyclePolicyMetadataResolver,
  VerifiedLifecyclePolicyMetadata,
} from "./storage-lifecycle-inventory.js";

interface StoredLifecyclePolicy {
  readonly entityType?: string;
  readonly tenantId?: string;
  readonly identityId?: string;
  readonly recordId?: string;
  readonly approvalStatus?: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly version?: number;
  readonly legalHold?: boolean;
  readonly archivalApproved?: boolean;
  readonly containsRawIdentityDocument?: boolean;
  readonly retentionExpiresAt?: string | null;
}

export class DynamoDbLifecyclePolicyMetadataResolver implements LifecyclePolicyMetadataResolver {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!tableName.trim()) throw new Error("MIS table name is required.");
  }

  async resolve(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
  }): Promise<VerifiedLifecyclePolicyMetadata | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        PK: "TENANT#" + input.tenantId,
        SK: "LIFECYCLE_POLICY#IDENTITY#" + input.identityId + "#RECORD#" + input.recordId,
      },
      ConsistentRead: true,
    }));
    if (!result.Item) return null;
    const policy = result.Item as StoredLifecyclePolicy;
    if (policy.entityType !== "MIS_LIFECYCLE_POLICY" ||
        policy.tenantId !== input.tenantId ||
        policy.identityId !== input.identityId ||
        policy.recordId !== input.recordId ||
        policy.approvalStatus !== "APPROVED" ||
        typeof policy.approvedBy !== "string" || !policy.approvedBy.trim() ||
        !Number.isSafeInteger(policy.version) || (policy.version ?? 0) < 1 ||
        typeof policy.legalHold !== "boolean" ||
        typeof policy.archivalApproved !== "boolean" ||
        typeof policy.containsRawIdentityDocument !== "boolean") {
      return null;
    }
    if (typeof policy.approvedAt !== "string" || !Number.isFinite(Date.parse(policy.approvedAt))) {
      return null;
    }
    let retentionExpired = false;
    if (policy.retentionExpiresAt !== undefined && policy.retentionExpiresAt !== null) {
      const expiry = Date.parse(policy.retentionExpiresAt);
      if (!Number.isFinite(expiry)) return null;
      const now = this.now().getTime();
      if (!Number.isFinite(now)) throw new Error("Lifecycle policy resolver clock is invalid.");
      retentionExpired = expiry <= now;
    }
    return {
      verified: true,
      legalHold: policy.legalHold,
      retentionExpired,
      archivalApproved: policy.archivalApproved,
      containsRawIdentityDocument: policy.containsRawIdentityDocument,
    };
  }
}
