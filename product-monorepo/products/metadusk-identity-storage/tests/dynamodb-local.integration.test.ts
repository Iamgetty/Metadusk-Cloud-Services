import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDbIdentityRecordRepository } from "../src/dynamodb-identity-record-repository.js";
import { DynamoDbTenantMetadataRepository, TenantControlPlaneService } from "../src/tenant-control-plane.js";
import { DynamoDbOrganisationReviewRepository, OrganisationReviewService } from "../src/organisation-review-control-plane.js";
import { DynamoDbUsageReconciliationRepository, UsageReconciliationService } from "../src/usage-reconciliation.js";
import { DynamoDbUsageRepository, IdempotencyConflictError } from "../src/usage-metering.js";
import { DynamoDbUsageOutboxRepository, UsageDeadLetterReplayService } from "../src/usage-outbox.js";
import { DynamoDbUsageOutboxCheckpointStore } from "../src/usage-outbox-scheduler.js";
import { DynamoDbTenantRateLimiter, TenantRateLimitExceededError } from "../src/distributed-rate-limit.js";
import { DynamoDbWarmStorageMover } from "../src/dynamodb-warm-storage.js";
import { DynamoDbArchiveManifestRepository } from "../src/storage-archive-manifest.js";
import { DynamoDbArchivedRecordRepository } from "../src/dynamodb-archived-record.js";
import { lifecycleRecordDigest, type LifecycleRecord } from "../src/storage-transition.js";
import type { IdentityRecord } from "../src/types.js";

const endpoint = process.env.MIS_DYNAMODB_LOCAL_ENDPOINT;

test("DynamoDB Local qualifies hot CRUD, usage idempotency, atomic warm move and warm reads", {
  skip: !endpoint,
}, async (t) => {
  const client = new DynamoDBClient({
    region: "us-east-1",
    endpoint: endpoint!,
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  const document = DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
  const hotTable = `mis-hot-${suffix}`;
  const warmTable = `mis-warm-${suffix}`;
  const tenantId = `tnt_${"a".repeat(32)}`;
  const identityId = "identity_0001";
  const recordId = "record_0001";

  async function createTable(TableName: string) {
    await client.send(new CreateTableCommand({
      TableName,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        { AttributeName: "PK", AttributeType: "S" },
        { AttributeName: "SK", AttributeType: "S" },
      ],
      KeySchema: [
        { AttributeName: "PK", KeyType: "HASH" },
        { AttributeName: "SK", KeyType: "RANGE" },
      ],
    }));
    await waitUntilTableExists({ client, maxWaitTime: 30, minDelay: 1, maxDelay: 2 }, { TableName });
  }
  await createTable(hotTable);
  await createTable(warmTable);

  const checkpointStore = new DynamoDbUsageOutboxCheckpointStore(document, hotTable);
  const checkpointTenant = `tnt_${"d".repeat(32)}`;
  const workerA = "scheduler_worker_a_1234567890";
  const workerB = "scheduler_worker_b_1234567890";
  const leaseStart = "2026-12-13T01:00:00.000Z";
  const leaseExpiry = "2026-12-13T01:02:00.000Z";
  assert.equal(await checkpointStore.acquireTenantLease(
    checkpointTenant, workerA, leaseStart, leaseExpiry,
  ), true);
  assert.equal(await checkpointStore.acquireTenantLease(
    checkpointTenant, workerB, leaseStart, leaseExpiry,
  ), false, "a second worker cannot take an active tenant lease");
  const firstCheckpoint = await checkpointStore.loadTenantCheckpoint(checkpointTenant);
  assert.equal(firstCheckpoint.revision, 1);
  const firstCursor = {
    PK: `TENANT#${checkpointTenant}`,
    SK: "USAGE_EVENT#local-page-0001",
  };
  const persistedCheckpoint = await checkpointStore.saveTenantCheckpoint(
    firstCheckpoint, workerA, "2026-12-13T01:00:30.000Z", firstCursor,
  );
  assert.equal(persistedCheckpoint.revision, 2);
  assert.equal((await checkpointStore.loadTenantCheckpoint(checkpointTenant)).cursor?.SK, firstCursor.SK);
  assert.equal(await checkpointStore.renewTenantLease(
    checkpointTenant, workerA, "2026-12-13T01:01:00.000Z", "2026-12-13T01:03:00.000Z",
  ), true);
  assert.equal(await checkpointStore.renewTenantLease(
    checkpointTenant, workerB, "2026-12-13T01:01:00.000Z", "2026-12-13T01:03:00.000Z",
  ), false, "only the current lease owner can renew");
  await checkpointStore.releaseTenantLease(checkpointTenant, workerA);
  assert.equal(await checkpointStore.acquireTenantLease(
    checkpointTenant, workerB, "2026-12-13T01:04:00.000Z", "2026-12-13T01:06:00.000Z",
  ), true, "a released tenant lease can be acquired by the next worker");
  const secondCheckpoint = await checkpointStore.loadTenantCheckpoint(checkpointTenant);
  assert.equal(secondCheckpoint.cursor?.SK, firstCursor.SK, "cursor survives process/worker handoff");
  assert.equal(secondCheckpoint.revision, 3);
  await assert.rejects(
    checkpointStore.saveTenantCheckpoint(
      firstCheckpoint, workerB, "2026-12-13T01:04:30.000Z",
      { PK: `TENANT#${checkpointTenant}`, SK: "USAGE_EVENT#stale-page" },
    ),
    (error: unknown) => error instanceof Error &&
      (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException"),
    "stale checkpoint revisions cannot overwrite a newer cursor",
  );
  assert.equal(await checkpointStore.acquireTenantLease(
    checkpointTenant, workerA, "2026-12-13T01:07:00.000Z", "2026-12-13T01:09:00.000Z",
  ), false, "the current worker's lease remains exclusive");
  const interruptedTenant = `tnt_${"e".repeat(32)}`;
  assert.equal(await checkpointStore.acquireTenantLease(
    interruptedTenant, workerA, "2026-12-13T02:00:00.000Z", "2026-12-13T02:01:00.000Z",
  ), true);
  assert.equal(await checkpointStore.acquireTenantLease(
    interruptedTenant, workerB, "2026-12-13T02:02:00.000Z", "2026-12-13T02:04:00.000Z",
  ), true, "an interrupted worker's expired lease can be recovered");
  assert.equal(await checkpointStore.renewTenantLease(
    interruptedTenant, workerA, "2026-12-13T02:02:30.000Z", "2026-12-13T02:04:30.000Z",
  ), false, "the expired worker cannot renew after recovery");
  await checkpointStore.releaseTenantLease(interruptedTenant, workerB);
  t.after(async () => {
    await Promise.all([hotTable, warmTable].map(async (TableName) => {
      try { await client.send(new DeleteTableCommand({ TableName })); } catch { /* already removed */ }
    }));
    client.destroy();
  });

  const tenantService = new TenantControlPlaneService(
    new DynamoDbTenantMetadataRepository(document, hotTable),
    () => new Date("2026-12-13T00:00:00.000Z"),
    () => "a".repeat(32),
  );
  const organisationReviews = new OrganisationReviewService(
    new DynamoDbOrganisationReviewRepository(document, hotTable),
    () => new Date("2026-12-13T00:00:00.000Z"),
    () => "c".repeat(32),
  );
  const reviewSubmitter = {
    actorId: "mcs_org_intake_local",
    scopes: ["mcs.mis.organisations.review"],
  };
  const reviewApprover = {
    actorId: "mcs_org_approver_local",
    scopes: ["mcs.mis.organisations.approve"],
  };
  const reviewIntake = {
    organisationName: "DynamoDB Local Review Tenant",
    legalEntityReference: "mcs-legal-local-001",
    accountableContactReference: "mcs-contact-local-001",
    servicePurpose: "Integration test for approved identity metadata storage.",
    permittedDataCategories: ["ORGANISATION_PROFILE"],
    residencyRequirement: "us-east-1 required for this synthetic integration test",
    crossBorderRestrictions: "No additional transfer requested",
    retentionRequirement: "Use the explicitly approved test retention value",
    legalHoldExpectations: "No legal hold requested in synthetic test",
    expectedMonthlyRecords: 100,
    expectedMonthlyRequests: 1000,
    requestedScopes: ["mis.records.read", "mis.records.write"],
    evidenceReferences: ["mcs-evidence://local/review-001"],
  };
  const review = await organisationReviews.submit(reviewSubmitter, reviewIntake);
  const approvedReview = await organisationReviews.decide(
    reviewApprover,
    review.reviewCaseId,
    review.version,
    "APPROVED",
    "Synthetic integration approval.",
    {
      region: "us-east-1",
      retentionDays: 90,
      storageLimitBytes: 100_000,
      monthlyRequestLimit: 1000,
      approvedScopes: ["mis.records.read"],
    },
  );
  const reviewProvisioner = {
    actorId: "mcs_org_provisioner_local",
    scopes: ["mcs.mis.tenants.manage"],
  };
  const provisionedFromReview = await organisationReviews.provisionApproved(
    reviewProvisioner, review.reviewCaseId, approvedReview.version,
  );
  assert.equal(provisionedFromReview.tenant.tenantId, `tnt_${"c".repeat(32)}`);
  assert.equal(provisionedFromReview.tenant.status, "PROVISIONING");
  assert.equal(provisionedFromReview.tenant.region, "us-east-1");
  assert.equal(provisionedFromReview.tenant.retentionDays, 90);
  assert.equal(provisionedFromReview.tenant.monthlyRequestLimit, 1000);
  assert.equal(provisionedFromReview.review.status, "PROVISIONED");
  const reviewAudit = await document.send(new QueryCommand({
    TableName: hotTable,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
    ExpressionAttributeValues: {
      ":pk": `ORG_REVIEW#${review.reviewCaseId}`,
      ":prefix": "AUDIT#",
    },
    ConsistentRead: true,
  }));
  assert.deepEqual(reviewAudit.Items?.map((item) => item.action), [
    "ORGANISATION_REVIEW_SUBMITTED",
    "ORGANISATION_REVIEW_APPROVED",
    "ORGANISATION_REVIEW_TENANT_PROVISIONED",
  ]);
  const createdTenant = await document.send(new GetCommand({
    TableName: hotTable,
    Key: { PK: `TENANT#${provisionedFromReview.tenant.tenantId}`, SK: "METADATA" },
    ConsistentRead: true,
  }));
  assert.equal(createdTenant.Item?.status, "PROVISIONING");
  const createdTenantAudit = await document.send(new GetCommand({
    TableName: hotTable,
    Key: { PK: `TENANT#${provisionedFromReview.tenant.tenantId}`, SK: "AUDIT#0000000001" },
    ConsistentRead: true,
  }));
  assert.equal(createdTenantAudit.Item?.action, "TENANT_PROVISIONED_FROM_ORGANISATION_REVIEW");
  await assert.rejects(
    organisationReviews.provisionApproved(reviewProvisioner, review.reviewCaseId, approvedReview.version),
  );

  const operator = { actorId: "mcs_operator_local", scopes: ["mcs.mis.tenants.manage"] };
  const approver = {
    actorId: "mcs_approver_local",
    scopes: ["mcs.mis.tenants.manage", "mcs.mis.tenants.approve"],
  };
  const provisioned = await tenantService.provision(operator, {
    displayName: "Local Integration Tenant", region: "us-east-1",
    retentionDays: 365, storageLimitBytes: 100_000, monthlyRequestLimit: 100,
  });
  assert.equal(provisioned.tenantId, tenantId);
  await tenantService.transition(approver, tenantId, "ACTIVE", 1);
  const tenantAudit = await tenantService.listAudit(operator, tenantId, 10);
  assert.deepEqual(tenantAudit.map((event) => event.action), ["TENANT_ACTIVATED", "TENANT_PROVISIONED"]);

  const records = new DynamoDbIdentityRecordRepository(document, hotTable);
  const usage = new DynamoDbUsageRepository(document, hotTable);
  const record: IdentityRecord = {
    tenantId, identityId, recordId, recordType: "CONTACT_PROFILE", schemaVersion: 1,
    version: 1, data: { displayName: "Hot payload" },
    createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
  };
  await records.put({ tenantId, identityId, record });
  assert.equal((await records.get({ tenantId, identityId, recordId }))?.storageStatus, "HOT");

  const createKey = {
    requestId: "req_local_create_0001",
    requestFingerprint: "c".repeat(64),
    operation: "record.create" as const,
  };
  const competingCreate: IdentityRecord = {
    ...record, recordId: "record_competing_01", data: { displayName: "Losing concurrent attempt" },
  };
  const firstCommitted = await records.putIdempotent({
    tenantId, identityId, record: competingCreate, idempotency: createKey,
  });
  assert.equal(firstCommitted.recordId, "record_competing_01");
  const retryCreate: IdentityRecord = {
    ...record, recordId: "record_competing_02", data: { displayName: "Retry after commit" },
  };
  const canonicalCreate = await records.putIdempotent({
    tenantId, identityId, record: retryCreate, idempotency: createKey,
  });
  assert.equal(canonicalCreate.recordId, "record_competing_01");
  assert.deepEqual(canonicalCreate.data, { displayName: "Losing concurrent attempt" });
  assert.equal((await records.getIdempotencyResult({ tenantId, ...createKey }))?.recordVersion, 1);
  await assert.rejects(
    records.getIdempotencyResult({ tenantId, ...createKey, requestFingerprint: "d".repeat(64) }),
    IdempotencyConflictError,
  );
  await records.delete({ tenantId, identityId, recordId: "record_competing_01", expectedVersion: 1 });

  const updated: IdentityRecord = {
    ...record, version: 2, data: { displayName: "Updated hot payload" },
    updatedAt: "2026-12-13T00:01:00.000Z",
  };
  const updateKey = {
    requestId: "req_local_update_0001",
    requestFingerprint: "e".repeat(64),
    operation: "record.update" as const,
  };
  const committedUpdate = await records.putIdempotent({
    tenantId, identityId, record: updated, expectedVersion: 1, idempotency: updateKey,
  });
  assert.equal(committedUpdate.version, 2);
  const retryUpdate = {
    ...updated, data: { displayName: "Retry must not overwrite" },
  };
  const replayedUpdate = await records.putIdempotent({
    tenantId, identityId, record: retryUpdate, expectedVersion: 1, idempotency: updateKey,
  });
  assert.deepEqual(replayedUpdate.data, updated.data);
  assert.equal((await records.get({ tenantId, identityId, recordId }))?.version, 2);

  const event = {
    eventId: "event_local_0001", tenantId, operation: "record.update" as const,
    occurredAt: "2026-12-13T00:01:00.000Z", storageDeltaBytes: 0,
    requestFingerprint: "a".repeat(64),
  };
  assert.equal(await usage.admit(event), "admitted");
  assert.equal(await usage.admit(event), "duplicate");
  await assert.rejects(usage.admit({ ...event, requestFingerprint: "b".repeat(64) }), IdempotencyConflictError);

  assert.equal((await usage.get(tenantId, "2026-12")).successfulRequests, 1);

  const deadLetterKey = { PK: `TENANT#${tenantId}`, SK: "USAGE_EVENT#event_local_0001" };
  await document.send(new UpdateCommand({
    TableName: hotTable,
    Key: deadLetterKey,
    UpdateExpression: "SET deliveryStatus = :dead, attempts = :attempts",
    ExpressionAttributeValues: { ":dead": "DEAD_LETTER", ":attempts": 12 },
  }));
  const deadLetterReplay = new UsageDeadLetterReplayService(
    new DynamoDbUsageOutboxRepository(document, hotTable),
  );
  const mcsReplayOperator = {
    actorId: "mcs_usage_reviewer",
    scopes: ["mcs.mis.usage.deadletter.replay"],
  };
  assert.deepEqual(
    await deadLetterReplay.replay(mcsReplayOperator, tenantId, "event_local_0001"),
    { replayed: true },
  );
  const replayedEvent = await document.send(new GetCommand({
    TableName: hotTable, Key: deadLetterKey, ConsistentRead: true,
  }));
  assert.equal(replayedEvent.Item?.deliveryStatus, "PENDING");
  assert.equal(replayedEvent.Item?.attempts, 0);
  assert.equal(replayedEvent.Item?.replayCount, 1);
  const replayAudit = await document.send(new QueryCommand({
    TableName: hotTable,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
    ExpressionAttributeValues: {
      ":pk": `TENANT#${tenantId}`,
      ":prefix": "USAGE_DEAD_LETTER_REPLAY#event_local_0001#",
    },
    ConsistentRead: true,
  }));
  assert.equal(replayAudit.Items?.length, 1);
  assert.equal(replayAudit.Items?.[0]?.replayedBy, "mcs_usage_reviewer");
  await assert.rejects(
    deadLetterReplay.replay({ actorId: "unauthorized", scopes: [] }, tenantId, "event_local_0001"),
    /scope is required/,
  );

  const rateLimiter = new DynamoDbTenantRateLimiter(document, hotTable);
  const rateWindow = new Date("2026-12-13T00:05:00.000Z");
  const attempts = await Promise.allSettled(Array.from({ length: 10 }, () =>
    rateLimiter.consume(tenantId, rateWindow, 3, 60_000),
  ));
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 3);
  assert.equal(attempts.filter((attempt) =>
    attempt.status === "rejected" && attempt.reason instanceof TenantRateLimitExceededError,
  ).length, 7);
  await assert.rejects(
    rateLimiter.consume(tenantId, rateWindow, 3, 60_000),
    TenantRateLimitExceededError,
  );
  await rateLimiter.consume(tenantId, new Date(rateWindow.getTime() + 60_000), 3, 60_000);


  const mover = new DynamoDbWarmStorageMover(document, hotTable, warmTable);
  assert.equal(await mover.moveToWarm({
    tenantId, identityId, recordId, expectedVersion: 2, transitionId: "warm_transition_local_01",
  }), "MOVED");

  const tieredRecords = new DynamoDbIdentityRecordRepository(document, hotTable, warmTable);
  const warmRead = await tieredRecords.get({ tenantId, identityId, recordId });
  assert.equal(warmRead?.storageStatus, "WARM");
  assert.deepEqual(warmRead?.data, { displayName: "Updated hot payload" });
  const page = await tieredRecords.list({ tenantId, identityId, limit: 10 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.storageStatus, "WARM");

  const updatedAfterWarm: IdentityRecord = {
    ...updated, version: 3, data: { displayName: "Updated after warm rehydration" },
    updatedAt: "2026-12-13T00:02:00.000Z",
  };
  await tieredRecords.put({ tenantId, identityId, record: updatedAfterWarm, expectedVersion: 2 });
  const hotAgain = await tieredRecords.get({ tenantId, identityId, recordId });
  assert.equal(hotAgain?.storageStatus, "HOT");
  assert.deepEqual(hotAgain?.data, updatedAfterWarm.data);

  assert.equal(await mover.moveToWarm({
    tenantId, identityId, recordId, expectedVersion: 3, transitionId: "warm_transition_local_02",
  }), "MOVED");
  const deleteKey = {
    requestId: "req_local_delete_0001",
    requestFingerprint: "f".repeat(64),
    operation: "record.delete" as const,
  };
  await tieredRecords.deleteIdempotent({ tenantId, identityId, recordId, expectedVersion: 3, idempotency: deleteKey });
  await tieredRecords.deleteIdempotent({ tenantId, identityId, recordId, expectedVersion: 3, idempotency: deleteKey });
  assert.equal(await tieredRecords.get({ tenantId, identityId, recordId }), null);
  assert.equal((await tieredRecords.getIdempotencyResult({ tenantId, ...deleteKey }))?.statusCode, 204);

  assert.equal((await usage.get(tenantId, "2026-12")).storageBytes, 0);

  const coldIdentityId = "identity_0002";
  const coldRecordId = "record_0002";
  const coldTransitionId = "archive_transition_local_01";
  const coldRecord: LifecycleRecord = {
    tenantId, identityId: coldIdentityId, recordId: coldRecordId,
    version: 5, schemaVersion: 1, data: { displayName: "Cold archived payload" },
  };
  const coldDigest = lifecycleRecordDigest(coldRecord);
  const coldArchiveRef = `mis/v1/${"a".repeat(32)}/${"b".repeat(32)}/${"c".repeat(32)}/${"d".repeat(32)}.json`;
  const coldPointer = {
    PK: `TENANT#${tenantId}#IDENTITY#${coldIdentityId}`,
    SK: `RECORD#${coldRecordId}`,
    entityType: "IDENTITY_RECORD", tenantId, identityId: coldIdentityId,
    recordId: coldRecordId, recordType: "CONTACT_PROFILE",
    version: 5, schemaVersion: 1, storageState: "ARCHIVED",
    archiveRef: coldArchiveRef, archiveDigest: coldDigest,
    archiveTransitionId: coldTransitionId,
    archiveStorageClass: "S3_GLACIER_INSTANT_RETRIEVAL",
  };
  await document.send(new PutCommand({ TableName: hotTable, Item: coldPointer }));
  await document.send(new PutCommand({
    TableName: hotTable,
    Item: {
      PK: `TENANT#${tenantId}`,
      SK: `LIFECYCLE_ARCHIVE#IDENTITY#${coldIdentityId}#RECORD#${coldRecordId}`,
      entityType: "MIS_ARCHIVE_MANIFEST", tenantId, identityId: coldIdentityId,
      recordId: coldRecordId, recordVersion: 5, archiveRef: coldArchiveRef,
      transitionId: coldTransitionId, digest: coldDigest,
      storageClass: "S3_GLACIER_INSTANT_RETRIEVAL", state: "ARCHIVED",
    },
  }));
  const archived = new DynamoDbArchivedRecordRepository(
    document,
    hotTable,
    new DynamoDbArchiveManifestRepository(document, hotTable),
    { async readArchiveRecord() { return coldRecord; } } as never,
  );
  assert.deepEqual(await archived.readRecord(coldPointer), coldRecord);
  assert.equal(await archived.rehydrate(coldPointer), "REHYDRATED");
  const hotColdRecord = await document.send(new GetCommand({
    TableName: hotTable,
    Key: { PK: coldPointer.PK, SK: coldPointer.SK },
    ConsistentRead: true,
  }));
  assert.equal(hotColdRecord.Item?.storageState, "HOT");
  assert.deepEqual(hotColdRecord.Item?.data, coldRecord.data);
  const rehydratedManifest = await document.send(new GetCommand({
    TableName: hotTable,
    Key: { PK: `TENANT#${tenantId}`, SK: `LIFECYCLE_ARCHIVE#IDENTITY#${coldIdentityId}#RECORD#${coldRecordId}` },
    ConsistentRead: true,
  }));

  assert.equal(rehydratedManifest.Item?.state, "REHYDRATED");

  // Request-counter reconciliation is deliberately restricted to suspended tenants.
  await tenantService.transition(operator, tenantId, "SUSPENDED", 2);
  await document.send(new UpdateCommand({
    TableName: hotTable,
    Key: { PK: `TENANT#${tenantId}`, SK: "USAGE#2026-12" },
    UpdateExpression: "SET successfulRequests = :incorrect",
    ExpressionAttributeValues: { ":incorrect": 9 },
  }));
  const reconciliation = new UsageReconciliationService(
    new DynamoDbUsageReconciliationRepository(document, hotTable),
  );
  const mcsUsageOperator = {
    actorId: "mcs_usage_auditor",
    scopes: ["mcs.mis.usage.reconcile"],
  };
  const preview = await reconciliation.reconcileTenant(mcsUsageOperator, tenantId, "2026-12");
  assert.deepEqual(preview, {
    tenantId, month: "2026-12", eventCount: 1, recordedCount: 9, drift: -8,
    driftDetected: true, status: "DRIFT_DETECTED", applied: false,
  });
  const repaired = await reconciliation.reconcileTenant(mcsUsageOperator, tenantId, "2026-12", true);
  assert.equal(repaired.applied, true);
  assert.equal(repaired.eventCount, 1);
  assert.equal((await usage.get(tenantId, "2026-12")).successfulRequests, 1);
  const reconciliationAudit = await document.send(new QueryCommand({
    TableName: hotTable,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
    ExpressionAttributeValues: {
      ":pk": `TENANT#${tenantId}`,
      ":prefix": "USAGE_RECONCILIATION#2026-12#",
    },
    ConsistentRead: true,
  }));
  assert.equal(reconciliationAudit.Items?.length, 1);
  assert.equal(reconciliationAudit.Items?.[0]?.appliedBy, "mcs_usage_auditor");
  const clean = await reconciliation.reconcileTenant(mcsUsageOperator, tenantId, "2026-12");
  assert.equal(clean.drift, 0);
  await assert.rejects(
    reconciliation.reconcileTenant({ actorId: "unprivileged", scopes: [] }, tenantId, "2026-12"),
    /scope is required/,
  );

});
