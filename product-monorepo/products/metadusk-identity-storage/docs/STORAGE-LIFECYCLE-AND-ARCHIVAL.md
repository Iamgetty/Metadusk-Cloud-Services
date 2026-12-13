# MIS Storage Lifecycle and Archival Architecture

**Architecture:** hot / warm / cold tiers.  
**Implementation:** lifecycle controls, warm movement/read-through/rehydration, cold S3 Glacier archive/read/restore/rehydration, and guarded source cleanup are implemented on PR #6. AWS provisioning and production qualification remain outstanding.  
**Roadmap authority:** [Master Roadmap](../ROADMAP.md), Programme 1, Stage 4.

## Storage tiers

| Tier | AWS storage | Purpose | Current implementation |
|---|---|---|---|
| Hot | DynamoDB Standard | Active, frequently accessed records | Existing hot table and API repository |
| Warm | Separate DynamoDB Standard-IA table | Infrequent records with DynamoDB access latency | Atomic mover, hot-pointer read-through and rehydration implemented; table/IaC not provisioned |
| Cold | S3 Glacier Instant Retrieval, Flexible Retrieval or Deep Archive | Long-term archive | S3 SSE-KMS adapter, manifest, async restore worker, archive-aware read and rehydration implemented; bucket/KMS/IAM not provisioned |

DynamoDB table class applies to the whole table, not individual items. Warm storage must use a separate table. Hot and warm tables must be in the same AWS account and region for the cross-table DynamoDB transaction. The existing `mis-identity-records` table is verified read-only as ACTIVE in `eu-north-1`, PAY_PER_REQUEST, STANDARD, with PK/SK String, deletion protection and 35-day PITR enabled. See [AWS Environment Baseline](AWS-ENVIRONMENT-BASELINE.md).

## Lifecycle safety controls

- Policy evaluation fails closed for missing/unverified policy, missing activity, legal holds, invalid retention, raw identity documents or unapproved transitions.
- Activity metadata is stored separately under the tenant/identity partition; timestamps are monotonic and millisecond precision.
- Candidate inventory uses Query, not Scan, and requires a complete MCS-attested identity inventory.
- Activity backfill requires a complete verified baseline and suspended tenant; each write checks tenant state and metadata version.
- MCS lifecycle policy submission/approval uses separate scopes, two-person approval and optimistic versioning. The MCS operator HTTP integration for lifecycle policies remains separate work.
- Durable lifecycle operation ledger checkpoints copy, destination verification, source commit and completion. Workers use conditional leases and resumable stages.

## Warm DynamoDB tier

`src/dynamodb-warm-storage.ts` moves a record payload from the hot table to a separate warm table using one DynamoDB transaction:
1. Strongly reads the source and tenant metadata.
2. Computes a canonical record digest.
3. Writes the complete payload and transition metadata to the warm table.
4. Replaces the hot payload with a metadata-only pointer under the same PK/SK, conditioned on source version and active tenant.
5. Preserves the original hot-table Query partition and sort key, so existing list pagination does not need to merge separate table cursors.

Customer GET/list resolves the hot pointer, reads the warm payload consistently and verifies tenant, identity, record, version, transition ID and digest. Missing or tampered warm data fails closed.

Customer update/delete automatically rehydrates a warm record to hot in a transaction before applying the requested mutation. The warm item is deleted only in the same transaction that restores the verified payload to the hot record. Storage-byte accounting remains unchanged by tier movement.

Configure `MIS_WARM_IDENTITY_RECORDS_TABLE` only after a separate DynamoDB table has been provisioned as `STANDARD_INFREQUENT_ACCESS` through reviewed IaC and least-privilege IAM. AWS inspection confirms no warm table exists yet. CI now includes an ephemeral DynamoDB Local integration test for hot CRUD, quota accounting, warm movement, read-through and rehydration; this is not a substitute for AWS integration testing.

## Cold S3 Glacier archive

`src/s3-glacier-archive-store.ts`:
- Supports Glacier Instant Retrieval, Flexible Retrieval and Deep Archive.
- Uses hashed tenant/identity/record/transition object keys; raw identifiers are not embedded in object paths.
- Uses SSE-KMS, tenant/identity/transition encryption context, SHA-256 body checksum and canonical record digest.
- Uses create-only object writes and validates existing objects on idempotent retries.
- Verifies KMS key, ownership metadata, record version, body checksum and canonical digest.
- Uses HeadObject metadata/checksum validation before source cleanup; it does not GET a Glacier object before restore.
- Provides RestoreObject request/status and verified archive-record download helpers. Standard retrieval is the default; Deep Archive Expedited is rejected.

## Cold archive read and restore behavior

After verified archive cleanup, the hot table retains a metadata-only `ARCHIVED` pointer. The archive manifest is tenant-scoped and binds archive reference, storage class, transition ID, record version and digest.

Customer GET/list:
- HOT: reads the hot record.
- WARM: reads and verifies the warm table payload.
- ARCHIVE_PENDING_CLEANUP: the hot payload remains and is still readable.
- ARCHIVED + Glacier Instant Retrieval: reads directly from S3 and verifies the full record.
- ARCHIVED + Glacier Flexible/Deep Archive: reads only while the manifest has `AVAILABLE` state and an unexpired restore window. Otherwise the API returns HTTP 409 `restore_required`; the customer can request restore.

A list page containing a cold record that is not currently available returns `restore_required` rather than silently omitting data or returning an empty placeholder. Internal archive references and digests are never returned to customers.

The standalone restore worker:
1. Claims the durable tenant-scoped restore operation lease.
2. Requests Glacier restore or polls an existing request.
3. Downloads the restored object only after S3 reports availability.
4. Verifies tenant, identity, record ID, version and canonical digest.
5. Marks the manifest AVAILABLE only while the original source pointer/version still exists.
6. Marks the restore ledger available with an expiry timestamp.

The worker is not auto-started by the customer API process. No live Glacier retrieval has been initiated.

## Rehydration and re-archival

Warm-to-hot rehydration is atomic across the hot and warm tables. Cold-to-hot rehydration verifies the S3 object and performs one DynamoDB transaction that restores the payload, removes archive pointer fields and marks the archive manifest `REHYDRATED`. Tenant status/version, record version, transition ID and digest are checked.

A rehydrated record can be archived again under a new transition ID. The archive manifest may be replaced only when the prior manifest is in `REHYDRATED` state.

## Source cleanup safety gate

Cold source payload cleanup is no longer an unconditional no-op. It is allowed only when the transition worker is explicitly configured with the same archive read/rehydration capability used by the customer API:
- `MIS_ARCHIVE_READS_ENABLED=true` in the separate lifecycle transition worker.
- `MIS_ARCHIVE_BUCKET` and `MIS_ARCHIVE_KMS_KEY_ID` configured in both customer API and worker environments.
- The destination S3 object passes HeadObject/KMS/checksum/digest validation.
- The archive manifest matches tenant, identity, record, transition, version and digest.
- The worker still owns the record lease.
- The tenant remains SUSPENDED.
- Source payload deletion and manifest state change to ARCHIVED occur in one DynamoDB transaction.

If the archive read capability is not configured, the source remains in place and the lifecycle operation remains at SOURCE_COMMITTED with a resumable `SOURCE_RETAINED` result. It is not marked COMPLETED. A later worker run can resume cleanup after the read path is configured.

The cleanup transaction removes only the payload field; the hot pointer remains for customer GET/list, restore and rehydration. If cleanup succeeds but the worker crashes before the ledger completion checkpoint, the next run verifies the ARCHIVED pointer and destination, then safely completes the ledger.

## Remaining Stage 4 work

1. Add reviewed IaC for the Standard-IA table, S3 bucket, KMS key/policies, workload IAM and lifecycle configuration.
2. Run the DynamoDB Local integration suite and isolated AWS integration/failure-injection tests against real tables and S3 test objects.
3. The bounded restore-expiry ledger worker is implemented and tested; MCS must still provide the trusted restore inventory, scheduler and alerting. S3 automatically expires temporary restored copies under the requested restore window.
4. Add retrieval tier/cost estimation and customer disclosure before any billable Glacier retrieval.
5. Add operational scheduling, monitoring, alerting and runbooks for lifecycle, usage-outbox and restore workers.
6. Qualify full hot/warm/cold export and deletion across manifests, S3 objects and backups in Programme 2.

## Infrastructure and approval boundary

No warm table, MIS archive bucket, dedicated MIS KMS key, IAM role/policy, scheduler, queue or production worker has been provisioned by this implementation. No paid retrieval, deployment or production cleanup has been performed. AWS integration, IaC, security review and operational qualification remain required. Any AWS resource creation, IAM change, live retrieval or production deployment requires separate explicit approval.


## Restore expiry operations

Glacier Flexible/Deep Archive restores use S3's temporary restored-copy expiry configured by `restoreDays`. MIS customer reads independently check the manifest's `restoreAvailableUntil` and refuse access after expiry, even if the cleanup worker has not run. The standalone `StorageRestoreExpiryWorker` marks the corresponding MIS restore ledger operations `EXPIRED`; it is explicitly invoked and accepts only a bounded (1–100 unique IDs) MCS-verified restore inventory for one verified tenant. It never enumerates tenants or scans the table. MCS must provide the scheduler, trusted inventory, alerting and retry operations. This worker does not delete the permanent Glacier archive object or change the retained record pointer.


## Retrieval cost estimation and disclosure

`quoteArchiveRestore()` calculates an estimate for Glacier Flexible/Deep Archive using an MCS-approved rate card supplied at runtime. The rate card is region- and storage-class-specific, versioned, time-bounded, sourced and attributed to an approver. The estimator itemizes data retrieval, restore request, temporary restored-copy storage and transfer, and labels the result `ESTIMATE_ONLY_NOT_A_BILL_OR_CHARGE`. It contains no hardcoded AWS prices and cannot initiate retrieval or collect payment.

This is only the calculation primitive. MCS has not approved or supplied a production rate card, and the customer restore endpoint does not yet return a quote or require customer acknowledgement. Do not present test rates as real prices or enable billable restore flows until MCS Finance approves the rate card, taxes/egress assumptions, quote validity, customer disclosure and billing ownership.
