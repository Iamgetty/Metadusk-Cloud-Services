import { createHash } from "node:crypto";
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  RestoreObjectCommand,
  type S3Client,
  type StorageClass,
} from "@aws-sdk/client-s3";
import type { LifecycleRecord, StorageArchiveDestination, StorageTransitionRepository } from "./storage-transition.js";
import { lifecycleRecordDigest } from "./storage-transition.js";
import type { RestoreStorageClass } from "./storage-restore-ledger.js";

export type MisGlacierStorageClass = StorageArchiveDestination;

export type GlacierRestoreStatus = "NOT_REQUESTED" | "RESTORING" | "AVAILABLE";

export interface ArchiveObjectWriteInput {
  readonly transitionId: string;
  readonly destination: MisGlacierStorageClass;
  readonly record: LifecycleRecord;
  readonly digest: string;
}

export interface ArchiveObjectDestination {
  readonly destinationRef: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function bodyChecksum(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("base64");
}

function s3StorageClass(value: MisGlacierStorageClass): StorageClass {
  if (value === "S3_GLACIER_INSTANT_RETRIEVAL") return "GLACIER_IR";
  if (value === "S3_GLACIER_FLEXIBLE_RETRIEVAL") return "GLACIER";
  if (value === "S3_GLACIER_DEEP_ARCHIVE") return "DEEP_ARCHIVE";
  throw new Error("Unsupported MIS Glacier storage class.");
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "NotFound" || error.name === "NoSuchKey" ||
      ("$metadata" in error && typeof error.$metadata === "object" &&
       error.$metadata !== null && "httpStatusCode" in error.$metadata &&
       error.$metadata.httpStatusCode === 404));
}

function isPreconditionFailure(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "PreconditionFailed" ||
      ("$metadata" in error && typeof error.$metadata === "object" &&
       error.$metadata !== null && "httpStatusCode" in error.$metadata &&
       error.$metadata.httpStatusCode === 412));
}

/**
 * S3 Glacier archive adapter. It never provisions a bucket or KMS key.
 * The bucket must already enforce TLS, SSE-KMS, private access, versioning,
 * lifecycle/retention controls and least-privilege access through its policy.
 */
export class S3GlacierArchiveObjectStore implements Pick<StorageTransitionRepository, "writeDestination" | "readDestination"> {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly kmsKeyId: string,
  ) {
    if (!bucket.trim()) throw new Error("MIS archive bucket is required.");
    if (!kmsKeyId.trim()) throw new Error("MIS archive KMS key ID is required.");
  }

  async writeDestination(input: ArchiveObjectWriteInput): Promise<ArchiveObjectDestination> {
    if (!input.transitionId.trim()) throw new Error("transitionId is required.");
    if (input.digest !== lifecycleRecordDigest(input.record)) {
      throw new Error("Archive payload digest does not match the source record.");
    }
    const key = this.objectKey(input.record, input.transitionId);
    const body = Buffer.from(JSON.stringify({ record: input.record }), "utf8");
    const checksum = bodyChecksum(body);
    const tenantHash = sha256(input.record.tenantId);
    const identityHash = sha256(input.record.identityId);
    const transitionHash = sha256(input.transitionId);
    const encryptionContext = Buffer.from(JSON.stringify({
      tenant: tenantHash,
      identity: identityHash,
      transition: transitionHash,
    }), "utf8").toString("base64");

    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentLength: body.byteLength,
        ContentType: "application/json",
        StorageClass: s3StorageClass(input.destination),
        ServerSideEncryption: "aws:kms",
        SSEKMSKeyId: this.kmsKeyId,
        SSEKMSEncryptionContext: encryptionContext,
        BucketKeyEnabled: true,
        ChecksumAlgorithm: "SHA256",
        ChecksumSHA256: checksum,
        IfNoneMatch: "*",
        Metadata: {
          "mis-entity-type": "identity-record-archive",
          "tenant-hash": tenantHash,
          "identity-hash": identityHash,
          "record-hash": sha256(input.record.recordId),
          "transition-hash": transitionHash,
          "record-version": String(input.record.version),
          "payload-digest": input.digest,
          "body-sha256": checksum,
        },
      }));
    } catch (error) {
      if (!isPreconditionFailure(error)) throw error;
      const existing = await this.readDestination({
        tenantId: input.record.tenantId,
        identityId: input.record.identityId,
        recordId: input.record.recordId,
        recordVersion: input.record.version,
        transitionId: input.transitionId,
        destination: input.destination,
      });
      if (!existing || existing.digest !== input.digest) {
        throw new Error("Archive object key already exists with different content.");
      }
    }
    return { destinationRef: key };
  }

  /**
   * Glacier objects cannot be GET-read until restored. HeadObject plus S3's
   * validated upload checksum and immutable metadata verifies the stored
   * object without triggering a retrieval.
   */
  async readDestination(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly recordVersion: number;
    readonly transitionId: string;
    readonly destination: MisGlacierStorageClass;
  }): Promise<{ readonly digest: string } | null> {
    const key = this.objectKey({
      tenantId: input.tenantId,
      identityId: input.identityId,
      recordId: input.recordId,
    }, input.transitionId);
    let head;
    try {
      head = await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ChecksumMode: "ENABLED",
      }));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const metadata = head.Metadata ?? {};
    const digest = metadata["payload-digest"];
    const checksum = metadata["body-sha256"];
    if (metadata["mis-entity-type"] !== "identity-record-archive" ||
        metadata["tenant-hash"] !== sha256(input.tenantId) ||
        metadata["identity-hash"] !== sha256(input.identityId) ||
        metadata["record-hash"] !== sha256(input.recordId) ||
        metadata["transition-hash"] !== sha256(input.transitionId) ||
        !digest || !/^[a-f0-9]{64}$/.test(digest) ||
        !checksum || head.ChecksumSHA256 !== checksum ||
        head.StorageClass !== s3StorageClass(input.destination) ||
        head.ServerSideEncryption !== "aws:kms" ||
        head.SSEKMSKeyId !== this.kmsKeyId ||
        !Number.isSafeInteger(Number(metadata["record-version"])) ||
        Number(metadata["record-version"]) !== input.recordVersion ||
        !Number.isSafeInteger(head.ContentLength) || Number(head.ContentLength) < 1) {
      throw new Error("Archive object integrity metadata or storage configuration does not match.");
    }
    return { digest };
  }

  async readArchiveRecord(input: {
    readonly tenantId: string;
    readonly identityId: string;
    readonly recordId: string;
    readonly recordVersion: number;
    readonly transitionId: string;
    readonly archiveRef: string;
  }): Promise<LifecycleRecord> {
    const expectedKey = this.objectKey(input, input.transitionId);
    if (input.archiveRef !== expectedKey) throw new Error("Archive reference does not match the tenant-scoped record.");
    const result = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: expectedKey,
      ChecksumMode: "ENABLED",
    }));
    if (!result.Body) throw new Error("Archive object body is unavailable.");
    const metadata = result.Metadata ?? {};
    if (result.ServerSideEncryption !== "aws:kms" ||
        result.SSEKMSKeyId !== this.kmsKeyId ||
        metadata["mis-entity-type"] !== "identity-record-archive" ||
        metadata["tenant-hash"] !== sha256(input.tenantId) ||
        metadata["identity-hash"] !== sha256(input.identityId) ||
        metadata["record-hash"] !== sha256(input.recordId) ||
        metadata["transition-hash"] !== sha256(input.transitionId) ||
        metadata["record-version"] !== String(input.recordVersion)) {
      throw new Error("Archive object encryption or ownership metadata does not match.");
    }
    const body = await result.Body.transformToByteArray();
    const checksum = bodyChecksum(body);
    if (result.ChecksumSHA256 !== checksum || metadata["body-sha256"] !== checksum) {
      throw new Error("Archive object body checksum mismatch.");
    }
    const parsed = JSON.parse(Buffer.from(body).toString("utf8")) as { record?: LifecycleRecord };
    const record = parsed.record;
    if (!record ||
        record.tenantId !== input.tenantId ||
        record.identityId !== input.identityId ||
        record.recordId !== input.recordId ||
        record.version !== input.recordVersion ||
        lifecycleRecordDigest(record) !== metadata["payload-digest"]) {
      throw new Error("Restored archive record failed tenant or payload integrity validation.");
    }
    return record;
  }

  async requestRestore(input: {
    readonly archiveRef: string;
    readonly storageClass: RestoreStorageClass;
    readonly restoreDays: number;
    readonly tier?: "Standard" | "Bulk" | "Expedited";
  }): Promise<GlacierRestoreStatus> {
    this.validateArchiveRef(input.archiveRef);
    if (!Number.isSafeInteger(input.restoreDays) || input.restoreDays < 1 || input.restoreDays > 30) {
      throw new Error("restoreDays must be an integer between 1 and 30.");
    }
    if (input.storageClass === "S3_GLACIER_DEEP_ARCHIVE" && input.tier === "Expedited") {
      throw new Error("Expedited retrieval is not supported for Glacier Deep Archive.");
    }
    const current = await this.getRestoreStatus(input.archiveRef, input.storageClass);
    if (current === "AVAILABLE" || current === "RESTORING") return current;
    try {
      await this.client.send(new RestoreObjectCommand({
        Bucket: this.bucket,
        Key: input.archiveRef,
        RestoreRequest: {
          Days: input.restoreDays,
          GlacierJobParameters: {
            Tier: input.tier ?? "Standard",
          },
        },
      }));
      return "RESTORING";
    } catch (error) {
      if (error instanceof Error &&
          (error.name === "RestoreAlreadyInProgress" || error.name === "RestoreAlreadyCompleted")) {
        return error.name === "RestoreAlreadyCompleted" ? "AVAILABLE" : "RESTORING";
      }
      throw error;
    }
  }

  async getRestoreStatus(
    archiveRef: string,
    storageClass: RestoreStorageClass,
  ): Promise<GlacierRestoreStatus> {
    this.validateArchiveRef(archiveRef);
    const head = await this.client.send(new HeadObjectCommand({
      Bucket: this.bucket,
      Key: archiveRef,
    }));
    if (head.StorageClass !== s3StorageClass(storageClass)) {
      throw new Error("Archive storage class does not match the restore operation.");
    }
    const restoreHeader = head.Restore ?? "";
    if (restoreHeader.includes('ongoing-request="false"')) return "AVAILABLE";
    if (restoreHeader.includes('ongoing-request="true"')) return "RESTORING";
    return "NOT_REQUESTED";
  }

  private objectKey(
    record: Pick<LifecycleRecord, "tenantId" | "identityId" | "recordId">,
    transitionId: string,
  ): string {
    return [
      "mis",
      "v1",
      sha256(record.tenantId).slice(0, 32),
      sha256(record.identityId).slice(0, 32),
      sha256(record.recordId).slice(0, 32),
      sha256(transitionId).slice(0, 32) + ".json",
    ].join("/");
  }

  private validateArchiveRef(value: string): void {
    const parts = value.split("/");
    const hashPattern = /^[a-f0-9]{32}$/;
    const fileHash = (parts[5] ?? "").endsWith(".json")
      ? (parts[5] ?? "").slice(0, -5)
      : "";
    if (parts.length !== 6 || parts[0] !== "mis" || parts[1] !== "v1" ||
        !hashPattern.test(parts[2] ?? "") ||
        !hashPattern.test(parts[3] ?? "") ||
        !hashPattern.test(parts[4] ?? "") ||
        !hashPattern.test(fileHash)) {
      throw new Error("Archive reference is invalid.");
    }
  }
}
