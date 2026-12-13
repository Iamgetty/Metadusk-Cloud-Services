# MIS Storage Lifecycle and Archival Architecture

**Architecture direction:** approved hot/warm/cold tiering.  
**Implementation state:** lifecycle controls and cold archive/restore primitives exist on PR #6; warm-tier movement and customer-safe archive reads are incomplete.  
**Canonical status:** see `../ROADMAP.md`, Stage 4, for batch-level sequencing.

## Storage tiers

| Tier | Intended AWS storage | Purpose | Current implementation |
|---|---|---|---|
| Hot | DynamoDB Standard | Active records and frequent reads/writes | Existing repository adapter |
| Warm | Separate DynamoDB Standard-IA table | Infrequent records requiring DynamoDB millisecond access | Atomic mover and verified GET/list read-through implemented; table/IaC and AWS qualification pending |
| Cold | S3 Glacier storage class | Long-term archive with asynchronous restore where required | S3 adapter and restore workflow primitives implemented; AWS resources not provisioned |

DynamoDB table class applies to the entire table, not individual items. Standard and Standard-IA cannot be selected per item within one table. Warm storage therefore requires a separate table and a reviewed cross-table movement protocol. The existing `mis-identity-records` table remains the intended hot store unless a separately reviewed migration changes that decision. Its actual AWS configuration has not been independently inspected.

## Lifecycle safety controls implemented

- Deterministic lifecycle policy evaluator with fail-closed behavior for missing or invalid policy/activity information.
- Trusted per-record activity markers in the existing tenant/identity partition. Activity timestamps are monotonic and use millisecond precision.
- Query-only candidate inventory using a complete MCS-attested identity inventory; no table Scan.
- Existing-record activity backfill requires a verified complete baseline and a suspended tenant. Each write condition-checks tenant state and metadata version.
- MCS lifecycle policy metadata resolver requires approved, ownership-matched policy metadata.
- Policy submission/revision and approval domain module uses separate manage/approve scopes, optimistic versions and two-person approval. It is not connected to a trusted MCS operator authentication route.
- Durable lifecycle operation ledger and resumable transition orchestration with leases and ordered checkpoints.
- DynamoDB source adapter writes a transition marker and archive manifest atomically after destination verification.
- Record writes/deletes are blocked during archive transition; customer projection strips internal archive references/digests/transition metadata.

Legal holds block transitions. Expired retention routes to deletion/legal review, not archival. Raw identity documents remain excluded until a separately approved object-storage design exists. Missing activity markers fail closed.

## Warm DynamoDB tier implementation\n\n\`src/dynamodb-warm-storage.ts\` moves an individual record payload from the hot table to a separate warm table in one DynamoDB transaction. The warm payload is written with a canonical digest and transition ID; the hot table retains a metadata-only pointer under the original record key. This preserves the existing hot-table identity-partition Query and cursor ordering, so list pagination does not need to merge two independent table streams.\n\nThe customer repository reads the hot pointer, fetches the warm payload by the same PK/SK, and verifies tenant, identity, record ID, version, transition ID and canonical digest before returning it. GET and list share this verified read-through path. A missing or corrupt warm payload fails closed. Updates/deletes of warm-tier records remain blocked until the safe rehydration path is implemented.\n\nThe warm table must be a separate table configured as DynamoDB `STANDARD_INFREQUENT_ACCESS` by reviewed IaC. Both tables must be in the same AWS account and region for the atomic transaction. Set `MIS_WARM_IDENTITY_RECORDS_TABLE` only after the table exists and its IAM permissions are approved. No warm table has been provisioned or AWS integration tested.\n\n## Cold archive adapter implemented

`src/s3-glacier-archive-store.ts`:
- Supports S3 Glacier Instant Retrieval, Flexible Retrieval and Deep Archive.
- Uses hashed tenant/identity/record/transition object paths; raw identifiers are not embedded in object keys.
- Uses SSE-KMS, tenant/identity/transition encryption context, SHA-256 body checksums and canonical record digests.
- Uses create-only writes and verifies an existing object before accepting an idempotent retry.
- Validates archive reference format, expected record version, ownership metadata, checksum and KMS encryption identity.
- Uses HeadObject metadata/checksum verification before restore; does not attempt premature GET of Glacier objects.
- Provides RestoreObject request/status helpers. Standard retrieval is the default; Deep Archive Expedited is rejected.

The adapter expects an already-created private bucket and KMS key. It does not create either resource. Bucket policy, key policy, versioning, Object Lock/retention decision, logging, lifecycle policy and workload IAM are not yet verified or provisioned.

## Source transition and cleanup boundary

`src/dynamodb-storage-transition.ts`:
1. Acquires a record-scoped conditional lease.
2. Reads and validates the source version.
3. Writes and verifies the destination archive object.
4. Atomically records `ARCHIVE_PENDING_CLEANUP` on the source and writes the tenant-scoped archive manifest, checking lease, tenant suspension and source version.
5. Deliberately refuses to delete the original payload.

The cleanup block is intentional. The current customer record API expects inline record data. Removing it before archive-aware GET/list routing and safe rehydration would make customer reads unsafe. The original DynamoDB payload therefore remains the source of customer reads while the record is pending.

## Restore workflow implemented

- Tenant-authorized restore request and status API; archive references are not returned to customers.
- Durable restore ledger with tenant partitioning, immutable request identity, leases, expired-lease recovery, retry scheduling, bounded attempts and terminal failure.
- Standalone `StorageRestoreWorker` execution logic and explicit factory; it is not started by the API server.
- Worker requests Glacier retrieval idempotently, schedules polling while S3 reports restoration in progress, reads only after availability, and validates tenant, identity, record ID, version and canonical digest.
- Before marking the manifest available, a DynamoDB transaction confirms that the original hot record/version is still present and that the manifest still matches the transition.
- Glacier Instant Retrieval is direct access and does not use the asynchronous restore endpoint.

**Important limitation:** this worker does not rehydrate the record into a warm/hot store and does not make GET/list serve the restored archive copy. The customer read path remains the retained hot source. The worker's factory is present, but a production scheduler/worker deployment, retrieval-cost estimate/disclosure, expiry cleanup and operational monitoring are not implemented. No real retrieval has been initiated.

## Remaining work — ordered

1. Implement and test the separate Standard-IA warm repository/table design and movement protocol.
2. Add an explicit archive-aware record read model; route GET/list correctly for HOT, pending, archived and restored states.
3. Implement safe rehydration with tenant/version/digest checks and conflict behavior if a newer record exists.
4. Implement temporary restored-copy expiry and cleanup, including crash recovery and idempotency.
5. Add retrieval tier/cost estimate and customer disclosure before any billable retrieval.
6. Only after all preceding steps pass, design and enable source payload cleanup with recoverable deletion and verified archive availability.
7. Add isolated AWS integration tests, failure injection and full cross-tier export/deletion coverage.

## Required movement protocol

For every hot→warm or hot/warm→cold transition:
1. Confirm tenant/policy authorization, legal-hold and retention state.
2. Lock or suspend the tenant/record so writes cannot race movement.
3. Read source strongly consistently and capture version plus canonical digest.
4. Write destination with tenant-scoped encryption and immutable transition metadata.
5. Verify destination ownership, version, byte count and digest.
6. Commit a conditional source transition only if the source version and lease remain valid.
7. Delete source payload only after archive-aware reads and restore rehydration are proven safe.
8. Record durable operation/audit evidence and make every step idempotent and resumable.

Never delete the source before destination verification and a tested customer read/restore path. A completed S3 copy is not by itself a completed storage migration.

## Infrastructure and approval boundary

No warm table, archive bucket, KMS key, IAM role/policy, scheduler, queue, production worker or other AWS resource has been provisioned by this implementation. No paid Glacier retrieval or deployment has been performed. Any resource creation, IAM change, live retrieval or production deployment requires separate explicit approval.
