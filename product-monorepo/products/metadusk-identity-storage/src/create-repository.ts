import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { randomUUID } from "node:crypto";
import { createMcsJwtVerifier } from "./auth.js";
import { createMisInternalControlPlaneServer } from "./internal-control-plane-server.js";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbTenantRateLimiter } from "./distributed-rate-limit.js";
import { HttpUsageEventSink } from "./http-usage-event-sink.js";
import { readUsageSinkRuntimeConfig } from "./usage-sink-config.js";
import { HttpMcsTenantInventoryProvider, readMcsTenantInventoryConfig } from "./mcs-tenant-inventory-provider.js";
import { readUsageOutboxSchedulerConfig } from "./usage-outbox-scheduler-config.js";
import { DynamoDbUsageOutboxCheckpointStore, UsageOutboxScheduler } from "./usage-outbox-scheduler.js";
import { DynamoDbIdentityRecordRepository } from "./dynamodb-identity-record-repository.js";
import { DynamoDbArchivedRecordRepository } from "./dynamodb-archived-record.js";
import { DynamoDbTenantMetadataRepository, TenantControlPlaneService } from "./tenant-control-plane.js";
import { DynamoDbUsageRepository } from "./usage-metering.js";
import { DynamoDbUsageOutboxRepository, UsageOutboxRunner, UsageDeadLetterReplayService, type UsageEventSink } from "./usage-outbox.js";
import { DynamoDbUsageReconciliationRepository, UsageReconciliationService } from "./usage-reconciliation.js";
import { DynamoDbUsageReportingRepository, UsageReportingService } from "./usage-reporting.js";
import { DynamoDbLifecycleOperationLedger } from "./lifecycle-operation-ledger.js";
import { DynamoDbRecordActivityTracker } from "./record-activity.js";
import { DynamoDbLifecyclePolicyMetadataResolver } from "./lifecycle-policy-resolver.js";
import { DynamoDbLifecyclePolicyControlPlane } from "./lifecycle-policy-control-plane.js";
import { DynamoDbStorageRestoreLedger } from "./storage-restore-ledger.js";
import { DynamoDbArchiveManifestRepository } from "./storage-archive-manifest.js";
import { StorageRestoreService } from "./storage-restore-service.js";
import { StorageRestoreWorker } from "./storage-restore-worker.js";
import { StorageRestoreExpiryWorker } from "./storage-restore-expiry-worker.js";
import { S3GlacierArchiveObjectStore } from "./s3-glacier-archive-store.js";
import { DynamoDbStorageTransitionRepository } from "./dynamodb-storage-transition.js";
import { DynamoDbWarmStorageMover } from "./dynamodb-warm-storage.js";
import { DynamoDbStorageLifecycleInventory, type LifecyclePolicyMetadataResolver } from "./storage-lifecycle-inventory.js";
import { DynamoDbTenantLifecycleStatusReader, StorageActivityBackfillService } from "./storage-activity-backfill.js";

function createDocumentClient(): DynamoDBDocumentClient {
  const region = process.env.AWS_REGION ?? "eu-north-1";
  return DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
}

function requiredTableName(): string {
  const tableName = process.env.MIS_IDENTITY_RECORDS_TABLE;
  if (!tableName) {
    throw new Error("MIS_IDENTITY_RECORDS_TABLE is required; MIS will not use in-memory fallback storage.");
  }
  return tableName;
}

/**
 * Creates the MIS record repository using the AWS SDK default credential
 * provider chain (for example, an attached workload role).
 */
export function createIdentityRecordRepository() {
  const client = createDocumentClient();
  const tableName = requiredTableName();
  const warmTableName = process.env.MIS_WARM_IDENTITY_RECORDS_TABLE;
  const archiveBucket = process.env.MIS_ARCHIVE_BUCKET;
  const archiveKmsKeyId = process.env.MIS_ARCHIVE_KMS_KEY_ID;
  if (Boolean(archiveBucket) !== Boolean(archiveKmsKeyId)) {
    throw new Error("MIS_ARCHIVE_BUCKET and MIS_ARCHIVE_KMS_KEY_ID must be configured together.");
  }
  const archivedRecords = archiveBucket && archiveKmsKeyId
    ? new DynamoDbArchivedRecordRepository(
        client,
        tableName,
        new DynamoDbArchiveManifestRepository(client, tableName),
        createS3GlacierArchiveObjectStore(),
      )
    : undefined;
  return new DynamoDbIdentityRecordRepository(client, tableName, warmTableName, archivedRecords);
}

/**
 * Creates the internal tenant metadata repository. This adapter is not wired
 * to the public API; callers must first pass MCS internal authorization.
 */
export function createTenantMetadataRepository() {
  return new DynamoDbTenantMetadataRepository(createDocumentClient(), requiredTableName());
}

/** Creates the durable MIS usage ledger repository on the existing table. */
export function createUsageRepository() {
  return new DynamoDbUsageRepository(createDocumentClient(), requiredTableName());
}


/** Creates the durable lifecycle operation ledger on the existing MIS table. */
export function createLifecycleOperationLedger() {
  return new DynamoDbLifecycleOperationLedger(createDocumentClient(), requiredTableName());
}

/** Creates the internal pending-event repository for a separately scheduled MCS worker. */
export function createUsageOutboxRepository() {
  return new DynamoDbUsageOutboxRepository(createDocumentClient(), requiredTableName());
}

/** Creates the tenant-scoped record activity tracker used by lifecycle policies. */
export function createRecordActivityTracker() {
  return new DynamoDbRecordActivityTracker(createDocumentClient(), requiredTableName());
}

/** Creates a Query-only lifecycle inventory reader using an MCS policy resolver. */
export function createStorageLifecycleInventory(policyResolver: LifecyclePolicyMetadataResolver) {
  return new DynamoDbStorageLifecycleInventory(createDocumentClient(), requiredTableName(), policyResolver);
}

/** Creates the suspended-tenant activity baseline backfill service for an MCS worker. */
export function createStorageActivityBackfillService(policyResolver: LifecyclePolicyMetadataResolver) {
  const client = createDocumentClient();
  const tableName = requiredTableName();
  const inventory = new DynamoDbStorageLifecycleInventory(client, tableName, policyResolver);
  const tenantStatus = new DynamoDbTenantLifecycleStatusReader(client, tableName);
  const activityTracker = new DynamoDbRecordActivityTracker(client, tableName);
  return new StorageActivityBackfillService(inventory, tenantStatus, activityTracker);
}

/** Creates the MCS-approved record lifecycle policy resolver. */
export function createLifecyclePolicyMetadataResolver() {
  return new DynamoDbLifecyclePolicyMetadataResolver(createDocumentClient(), requiredTableName());
}

/** Creates the internal MCS lifecycle policy authoring/approval control plane. */
export function createLifecyclePolicyControlPlane() {
  return new DynamoDbLifecyclePolicyControlPlane(createDocumentClient(), requiredTableName());
}

/** Creates the durable asynchronous Glacier restore operation ledger. */
export function createStorageRestoreLedger() {
  return new DynamoDbStorageRestoreLedger(createDocumentClient(), requiredTableName());
}

/** Creates the tenant-authorized restore service using the existing MIS table. */
export function createStorageRestoreService() {
  const client = createDocumentClient();
  const tableName = requiredTableName();
  return new StorageRestoreService(
    new DynamoDbArchiveManifestRepository(client, tableName),
    new DynamoDbStorageRestoreLedger(client, tableName),
  );
}

/** Creates the S3 Glacier adapter from existing bucket/KMS configuration; provisions nothing. */
export function createS3GlacierArchiveObjectStore() {
  const bucket = process.env.MIS_ARCHIVE_BUCKET;
  const kmsKeyId = process.env.MIS_ARCHIVE_KMS_KEY_ID;
  if (!bucket || !kmsKeyId) {
    throw new Error("MIS_ARCHIVE_BUCKET and MIS_ARCHIVE_KMS_KEY_ID are required for archive operations.");
  }
  const region = process.env.AWS_REGION ?? "eu-north-1";
  return new S3GlacierArchiveObjectStore(new S3Client({ region }), bucket, kmsKeyId);
}


/**
 * Creates the guarded source-side archival adapter. It writes and verifies S3
 * destinations and atomically records the source transition plus manifest.
 * Source payload cleanup remains blocked until API archive-read routing ships.
 */
export function createStorageTransitionRepository() {
  const client = createDocumentClient();
  const tableName = requiredTableName();
  const archive = createS3GlacierArchiveObjectStore();
  // Explicit opt-in only after the customer API is deployed with the same
  // archive reader configuration. Otherwise the worker retains the hot payload.
  const archiveReads = process.env.MIS_ARCHIVE_READS_ENABLED === "true"
    ? new DynamoDbArchivedRecordRepository(
        client,
        tableName,
        new DynamoDbArchiveManifestRepository(client, tableName),
        archive,
      )
    : undefined;
  return new DynamoDbStorageTransitionRepository(client, tableName, archive, undefined, archiveReads);
}


/** Creates the standalone Glacier restore worker; it is never started by the API server. */
export function createStorageRestoreWorker() {
  const client = createDocumentClient();
  const tableName = requiredTableName();
  const archive = createS3GlacierArchiveObjectStore();
  const ledger = new DynamoDbStorageRestoreLedger(client, tableName);
  const manifests = new DynamoDbArchiveManifestRepository(client, tableName);
  return new StorageRestoreWorker(ledger, archive, manifests);
}


/** Creates the MCS tenant-management domain service; expose only on the private control-plane listener. */
export function createTenantControlPlaneService() {
  return new TenantControlPlaneService(new DynamoDbTenantMetadataRepository(createDocumentClient(), requiredTableName()));
}


/**
 * Constructs the MCS-invoked usage scheduler only when explicitly enabled.
 * Disabled is the default. Enabling requires separately supplied MCS sink and
 * authoritative tenant-inventory endpoint credentials; this function never
 * starts a timer, binds a listener or provisions AWS resources.
 */
export function createMcsUsageOutboxScheduler() {
  const config = readUsageOutboxSchedulerConfig();
  if (!config.enabled) return undefined;

  const sinkConfig = readUsageSinkRuntimeConfig();
  if (!sinkConfig) {
    throw new Error("Enabled MCS usage scheduler requires an approved usage sink configuration.");
  }
  const inventoryConfig = readMcsTenantInventoryConfig();
  if (!inventoryConfig) {
    throw new Error("Enabled MCS usage scheduler requires an approved MCS tenant inventory provider.");
  }

  const client = createDocumentClient();
  const tableName = requiredTableName();
  const sink = new HttpUsageEventSink(
    sinkConfig.endpoint.href,
    sinkConfig.bearerToken,
    sinkConfig.timeoutMs,
  );
  const runner = new UsageOutboxRunner(
    new DynamoDbUsageOutboxRepository(client, tableName),
    sink,
  );
  const scheduler = new UsageOutboxScheduler(
    runner,
    new DynamoDbUsageOutboxCheckpointStore(client, tableName),
    {
      // Unique per process instance; invocation lease tokens are unique again per tenant attempt.
      owner: `mis_scheduler_${randomUUID()}`,
      maxTenantsPerRun: config.maxTenantsPerRun,
      leaseMilliseconds: config.leaseMilliseconds,
    },
  );
  return {
    scheduler,
    inventoryProvider: new HttpMcsTenantInventoryProvider(inventoryConfig),
    config,
  };
}

/**
 * Creates the separate MCS-only HTTP control-plane listener.
 * It is intentionally not auto-started and must be bound behind private networking.
 */
export function createInternalControlPlaneServer() {
  const usageOutboxScheduler = createMcsUsageOutboxScheduler();
  return createMisInternalControlPlaneServer({
    tenants: createTenantControlPlaneService(),
    lifecyclePolicies: createLifecyclePolicyControlPlane(),
    usageDeadLetters: createUsageDeadLetterReplayService(),
    usageReconciliation: createUsageReconciliationService(),
    usageReporting: createUsageReportingService(),
    ...(usageOutboxScheduler ? { usageOutboxScheduler } : {}),
    verifyMcsToken: createMcsJwtVerifier(),
  });
}


/** Creates a one-batch usage outbox runner; MCS supplies an idempotent sink and verified tenant inventory. */
export function createUsageOutboxRunner(sink: UsageEventSink) {
  return new UsageOutboxRunner(createUsageOutboxRepository(), sink);
}


/** Creates the hot-to-warm mover; warm table class and policies are managed by reviewed IaC. */
export function createWarmStorageMover() {
  const warmTableName = process.env.MIS_WARM_IDENTITY_RECORDS_TABLE;
  if (!warmTableName) throw new Error("MIS_WARM_IDENTITY_RECORDS_TABLE is required for warm-tier movement.");
  return new DynamoDbWarmStorageMover(createDocumentClient(), requiredTableName(), warmTableName);
}


/** Creates the cross-instance tenant API rate limiter on the MIS table. */
export function createTenantRateLimiter() {
  return new DynamoDbTenantRateLimiter(createDocumentClient(), requiredTableName());
}


/** Creates the MCS HTTPS usage sink from runtime-injected secrets; configures no endpoint by default. */
export function createHttpUsageEventSink() {
  const endpoint = process.env.MIS_USAGE_SINK_URL;
  const token = process.env.MIS_USAGE_SINK_TOKEN;
  if (!endpoint || !token) {
    throw new Error("MIS_USAGE_SINK_URL and MIS_USAGE_SINK_TOKEN are required for usage delivery.");
  }
  return new HttpUsageEventSink(endpoint, token);
}

/** Creates the MCS-scheduled usage runner with its configured HTTPS sink. */
export function createMcsUsageOutboxRunner() {
  return createUsageOutboxRunner(createHttpUsageEventSink());
}


/** Creates the explicit MCS-scheduled restore-expiry ledger worker. */
export function createStorageRestoreExpiryWorker() {
  return new StorageRestoreExpiryWorker(createStorageRestoreLedger());
}


/** Creates the MCS-only monthly request usage reconciliation service. */
export function createUsageReconciliationService() {
  return new UsageReconciliationService(
    new DynamoDbUsageReconciliationRepository(createDocumentClient(), requiredTableName()),
  );
}


/** Creates the MCS-only audited usage dead-letter replay service. */
export function createUsageDeadLetterReplayService() {
  return new UsageDeadLetterReplayService(createUsageOutboxRepository());
}


/** Creates the MCS-only read-only tenant usage reporting service. */
export function createUsageReportingService() {
  return new UsageReportingService(
    new DynamoDbUsageReportingRepository(createDocumentClient(), requiredTableName()),
  );
}
