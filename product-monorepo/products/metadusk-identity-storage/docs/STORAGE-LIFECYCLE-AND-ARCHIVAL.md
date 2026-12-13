# MIS Storage Lifecycle and Archival Architecture

**Status:** Approved product direction; policy evaluator implemented, data movement and cloud resources not implemented.
**Owner:** Metadusk Cloud Services (MCS)

## Storage tiers

| Tier | AWS storage | Purpose |
|---|---|---|
| Hot | DynamoDB Standard table | Active records and frequent API reads/writes |
| Warm | Separate DynamoDB Standard-IA table | Infrequently accessed records that still need DynamoDB millisecond access |
| Cold | Amazon S3 Glacier storage class | Long-term archive where retrieval latency and restore workflow are acceptable |

**Important DynamoDB constraint:** table class applies to an entire DynamoDB table, not individual items. Standard and Standard-IA records cannot be mixed as per-item classes inside one table. If MIS operates both DynamoDB classes, warm records must be moved to a separately configured Standard-IA table (or a separately approved table design). Do not change the class of the existing operational table as a substitute for per-record tiering.

The existing `mis-identity-records` table remains the hot operational store unless a reviewed migration explicitly changes that decision. The reported table configuration has not been independently inspected.

## Lifecycle rules

The policy evaluator in `src/storage-lifecycle.ts` is deterministic and does not read or write AWS resources.

- A trusted per-record last-activity timestamp is required. Missing activity history fails closed; creation/update timestamps are not silently treated as proof of a later read or write.
- MCS must approve archival for the record/tenant policy.
- Legal holds block all tier transitions.
- Expired retention routes to deletion/legal-review workflow, never to archival as a way to evade deletion.
- Raw identity documents are excluded until a separate object-storage design covers malware scanning, encryption, access authorization and retention.
- Inactivity thresholds are tenant/service policy inputs, not hard-coded commercial promises.
- Cold destination is explicitly selected from supported Glacier storage classes.
- A lifecycle transition must preserve tenant and identity ownership, record version, schema version, integrity metadata and audit history.

## Required safe movement protocol (not yet implemented)

For DynamoDB Standard → Standard-IA or DynamoDB → S3 Glacier:

1. Verify tenant is suspended or use a concurrency-safe lifecycle lock/version condition that prevents mutation during movement.
2. Read source record strongly consistently and capture its version plus canonical payload digest.
3. Write destination with tenant-scoped encryption and immutable transition metadata.
4. Read/verify destination and compare digest, byte count, tenant, identity, record ID and version.
5. Commit a conditional source tombstone/transition marker only if source version is unchanged.
6. Remove source payload only after destination verification and conditional transition commit.
7. Record a durable lifecycle event and audit evidence. Make each stage idempotent and resumable after crashes.
8. Keep a restore manifest mapping opaque record identity to destination locator without exposing bucket keys to clients.

Never delete the source before destination verification. Failed or conflicting transitions remain recoverable and visible to operators.

## Restore contract (not yet implemented)

- Customer requests restoration through MIS HTTPS API; customers never receive S3, Glacier or DynamoDB credentials.
- MCS authorizes the request against verified tenant context, retention policy and service plan.
- Restore is asynchronous with opaque operation ID and states REQUESTED, RESTORING, AVAILABLE, FAILED, EXPIRED.
- Glacier retrieval time and cost vary by storage class and retrieval option; MIS must disclose the selected class and estimate before initiating a billable retrieval.
- Restored data is revalidated against integrity manifest and tenant ownership before becoming readable.
- Restore does not silently overwrite a newer active record. Version conflicts require explicit reconciliation.
- Temporary restored copies have a defined expiry and secure cleanup process.

## Security and privacy

Tenant identity always comes from verified server-side authentication context. Encryption keys, bucket names, object keys and AWS credentials are never returned to customers. Use tenant-aware authorization, least-privilege workload roles, TLS, encryption at rest, audit trails and access monitoring. Apply retention, legal holds, export, deletion and backup policies consistently across tiers and replicas.

Never archive passwords/hashes, MFA/recovery secrets, private signing keys, access/session tokens or equivalent authentication secrets. Glacier is not a substitute for backup, legal retention policy or verified deletion.

## Implementation status and next work

Implemented:
- Pure policy evaluator with thresholds, explicit archival approval, legal-hold and retention handling, raw-document exclusion and fail-closed missing access history.
- Unit tests for transition eligibility and safety boundaries.

Outstanding:
- Trusted last-access event capture and reconciliation.
- Tenant policy persistence/versioning and MCS approval workflow.
- Separate Standard-IA table design and reviewed infrastructure-as-code.
- S3 bucket, encryption/key policy, object layout, lifecycle/retention controls and Glacier retrieval configuration.
- Idempotent copy/verify/commit/delete transition worker and durable operation ledger.
- Restore API, asynchronous state machine, cost disclosure, integrity verification and cleanup.
- Cross-tier export/deletion, backup/restore and failure-injection tests.

No AWS resources, tables, buckets, IAM policies, queues, schedulers or paid retrievals have been created by this implementation.


## Transition coordinator implementation update

The product branch now includes:
- `src/storage-transition.ts`: repository-port orchestration for lease acquisition, source/version validation, idempotent destination write, destination digest verification, conditional source transition and source-payload cleanup.
- SHA-256 digest over canonicalized tenant/identity/record/version/schema/payload metadata.
- Resume path for a source already marked TRANSITIONED: it verifies the destination before retrying source cleanup.
- `tests/storage-transition.test.ts`: tests for stable digests, safe operation ordering, busy leases, corrupted destination, source version conflicts, conditional commit conflicts and recovery after commit.

This is an orchestration contract, not a production storage adapter. No DynamoDB warm-table adapter, S3 object adapter, lease persistence, durable lifecycle event, scheduler or AWS resource is implemented. Repository adapters must enforce tenant-scoped keys, idempotency by transition ID, and lease/version conditions atomically. The destination adapter must return its durable opaque destination reference after writing; the coordinator validates it is non-empty and persists it in the source transition marker and lifecycle ledger. It must not expose raw bucket/object credentials or customer-facing direct storage access.


## Durable lifecycle operation ledger

Implemented on the MIS branch in `src/lifecycle-operation-ledger.ts` and exposed through `createLifecycleOperationLedger()`:

- Tenant partition key: `PK=TENANT#<tenant-id>`.
- Operation sort key: `SK=LIFECYCLE#TRANSITION#<transition-id>`.
- Stores only operation identifiers, destination selection, expected record version, stage, attempt count, lease metadata, timestamps, digest, destination reference and bounded error code. It does not store identity payloads.
- Creation is idempotent for the same immutable operation fingerprint. Reusing a transition ID for different record/destination/version data is rejected.
- Conditional lease claims prevent competing workers and recover expired leases without losing the last completed stage.
- Stage progression is conditional and ordered: REQUESTED → COPYING → DESTINATION_VERIFIED → SOURCE_COMMITTED → COMPLETED.
- Only the current lease owner can advance or release an operation. Completed operations cannot be claimed again.
- Release preserves the checkpoint and can record a bounded operational error code.

Automated tests cover tenant partitioning, payload exclusion, idempotent creation, transition-ID conflicts, competing claims, expired-lease recovery, ordered stage progression, wrong-lease rejection, checkpoint preservation and terminal completion.

**Integration update:** `executeDurableStorageTransition()` now connects the coordinator to the durable ledger and checkpoints REQUESTED → COPYING → DESTINATION_VERIFIED → SOURCE_COMMITTED → COMPLETED. It uses a second, source-repository lease as well as the durable operation lease. If destination verification fails, the ledger remains at COPYING and the source payload is retained. If the source was already transitioned, retry verifies the destination and advances the ledger without repeating the copy or source commit. The integration is covered by tests for full stage order, verification failure checkpoint, recovery from a source-committed state and competing worker rejection.

**Remaining boundary:** concrete DynamoDB source lease/transition adapter, warm-table adapter, S3/Glacier object adapter and AWS integration qualification are not implemented. The operation ledger uses the existing configured MIS table; no new table, index, bucket, queue, scheduler or AWS resource is required for this ledger. Actual AWS behavior still requires an approved isolated integration test.


## Trusted record activity tracking

Implemented on the MIS branch:
- `src/record-activity.ts` writes a separate `MIS_RECORD_ACTIVITY` item in the same tenant/identity partition, with sort key `ACTIVITY#RECORD#<record-id>`.
- Stores only tenant/identity/record identifiers and monotonic `lastActivityAt` metadata; no identity payload is duplicated.
- Conditional millisecond-precision timestamp updates prevent delayed older requests (including requests within the same second) from moving the inactivity clock backwards. Inventory verifies the ISO timestamp matches the stored millisecond epoch before using it.
- `IdentityRecordService` records activity for create, read, list and update operations. The production API factory wires the tracker into the service.
- Activity tracking is awaited when configured. If metadata cannot be recorded, the corresponding operation fails closed rather than allowing a successful read/write to go unobserved by the lifecycle system.
- Added tests for tenant partitioning, payload exclusion, monotonic timestamps and service-level activity capture.

Existing records without an activity marker remain ineligible for age-based archival until activity is recorded or MCS supplies an independently verified activity baseline. Do not automatically substitute `createdAt` or `updatedAt` for read activity. The lifecycle inventory/reconciliation worker must join each record with its activity marker and fail closed if the marker is missing or inconsistent.


## Verified lifecycle candidate inventory

Implemented in `src/storage-lifecycle-inventory.ts`:
- Requires an MCS-attested complete identity inventory; duplicate identity IDs are rejected.
- Uses strongly consistent DynamoDB `Query` operations on each tenant/identity partition, with pagination, to load `RECORD#` records and `ACTIVITY#RECORD#` metadata. It never uses table Scan.
- Joins activity metadata to records by record ID and validates tenant, identity, entity type and timestamp consistency.
- Requires independently verified MCS policy metadata for every record: legal hold, retention expiry, archival approval and raw-document classification. Missing/unverified policy metadata aborts inventory generation.
- Missing activity marker remains absent in the candidate, causing the lifecycle evaluator to fail closed.
- The inventory reader is read-only and does not move, delete or mutate data.

The inventory reader assumes the configured source table is the hot DynamoDB Standard table. It currently emits HOT candidates only; warm/cold source inventory and tier-aware restoration are future adapters.


## Existing-record activity baseline backfill

Implemented in `src/storage-activity-backfill.ts` and exposed through `createStorageActivityBackfillService()`:

- Requires a complete MCS-verified tenant identity inventory and a separately MCS-verified activity baseline with exactly one entry per existing record.
- Reads the tenant metadata and requires `SUSPENDED` status before inventory loading and again before every marker write.
- Loads current records/activity markers through the verified Query-only lifecycle inventory.
- Rejects missing, duplicate, unknown, out-of-inventory, invalid or future-dated baseline entries before writing.
- Supports `DRY_RUN` and `APPLY`. It only writes missing markers or advances a marker when the verified baseline is newer; the activity tracker enforces monotonic millisecond precision so a concurrent newer read/write cannot be overwritten by an older baseline.
- Writes are idempotent. If a worker stops part-way through, rerun the same verified baseline after confirming tenant suspension.

**Operational control:** MCS must keep the tenant suspended for the entire backfill and must not resume it until the operation is complete and reviewed. Each marker write is a DynamoDB transaction that condition-checks the tenant's SUSPENDED status and exact metadata version alongside the activity update. A concurrent resume or tenant metadata change therefore cancels the marker write; the worker stops and must be re-run only after MCS re-verification.

This backfill does not infer activity from `createdAt` or `updatedAt`; the baseline must come from an independently verified source. It does not archive or delete any identity records.


## MCS lifecycle policy metadata resolver

Implemented in `src/lifecycle-policy-resolver.ts` and exposed through `createLifecyclePolicyMetadataResolver()`:

- Reads policy items with strongly consistent `Get` from the existing MIS table.
- Tenant policy key: `PK=TENANT#<tenant-id>`, `SK=LIFECYCLE_POLICY#IDENTITY#<identity-id>#RECORD#<record-id>`.
- Requires entity type, exact tenant/identity/record ownership, APPROVED status, non-empty approver, valid approval timestamp, positive policy version and all required boolean classifications.
- Calculates retention expiry from an explicit `retentionExpiresAt` timestamp using the injected clock.
- Missing, pending, malformed or ownership-mismatched policy metadata returns null; the lifecycle inventory then fails closed.
- The resolver is read-only. The MCS operator policy-authoring/approval workflow and audit trail are not implemented yet; no customer or API caller can create or approve these policy records through this resolver.


## MCS lifecycle policy authoring and approval

Implemented in `src/lifecycle-policy-control-plane.ts` and exposed through `createLifecyclePolicyControlPlane()`. This is an internal domain module only; it is not wired to the public MIS API.

- Policy submission/revision requires `mcs.mis.lifecycle.policies.manage` and a verified MCS operator context. Tenant ID is taken from that context, never from an untrusted request field.
- Submission writes a PENDING policy item and its audit item in one DynamoDB transaction. Revisions require the expected version and return the policy to PENDING, clearing prior approval.
- Approval requires `mcs.mis.lifecycle.policies.approve`, an expected version, PENDING state and a different operator from the submitter (two-person control).
- Approval updates the policy and writes an audit item in the same DynamoDB transaction. Concurrent/stale operations fail closed.
- Policy flags include legal hold, archival approval, raw-document classification and an optional future retention-expiry timestamp.
- The read-only resolver returns policy metadata only after the item is APPROVED and ownership/version/approval metadata validate.

**Not yet wired:** MCS workload identity validation, operator session/role issuance, public or internal HTTP route, approval notifications and operator runbook. The caller must construct `McsLifecycleOperatorContext` only after authenticating the MCS operator; do not accept a caller-created context from customer traffic.


## Durable asynchronous Glacier restore ledger

Implemented in `src/storage-restore-ledger.ts` and exposed through `createStorageRestoreLedger()`:

- Stores tenant-scoped restore operations in the existing MIS table under `SK=LIFECYCLE#RESTORE#<restore-id>`.
- Restore requests are idempotent for the same immutable request; reuse of a restore ID for different archive/version/request data is rejected.
- Supports only asynchronous Glacier Flexible Retrieval and Deep Archive classes. Glacier Instant Retrieval does not need this restore workflow.
- States: REQUESTED, RESTORING, AVAILABLE, FAILED and EXPIRED.
- Conditional leases prevent concurrent restore workers and allow expired-lease recovery.
- Retry release preserves operation identity and records a bounded error code; configured maximum attempts moves the operation to FAILED.
- AVAILABLE records carry an expiry for temporary restored copies; an expiry worker can move them to EXPIRED.
- The ledger stores an opaque internal archive reference and no AWS credentials or customer-visible bucket/object access.

**Not yet implemented:** S3 `RestoreObject` adapter, retrieval-tier/cost estimator, restore scheduler, restore API/status endpoint, temporary copy cleanup and archive integrity revalidation. The ledger is a durable state primitive only; it does not initiate paid retrievals or access S3 by itself.


## Tenant-authorized restore request service

Implemented in `src/storage-restore-service.ts`:

- Requires verified tenant context with `mis.records.read`; tenant ownership is derived only from that context.
- Looks up the archive manifest by tenant, identity and record; validates exact ownership and fully ARCHIVED state.
- Derives a deterministic opaque restore ID from tenant ID and request ID, then checks the durable ledger before reading the manifest again. This preserves idempotent retries after the archive manifest transitions to RESTORING.
- Glacier Instant Retrieval is rejected from the asynchronous restore flow because it supports direct retrieval; Flexible Retrieval and Deep Archive use the durable restore ledger.
- Returns a customer-safe operation view containing restore ID, record version, storage class, status and availability timestamps. Internal archive references and AWS object details are never returned.
- Status lookup is tenant-scoped; a different tenant receives not-found behavior.

**Not yet wired:** archive-manifest DynamoDB adapter, public POST/status API routes, S3 restore worker and cost disclosure. The domain service is implemented but cannot initiate restoration without those adapters.


## Archive manifest repository adapter

Implemented in `src/storage-archive-manifest.ts` and wired through `createStorageRestoreService()`:

- Strongly consistent `Get` from the tenant partition using `LIFECYCLE_ARCHIVE#IDENTITY#<identity-id>#RECORD#<record-id>`.
- Validates manifest entity type, tenant/identity/record ownership, positive record version, opaque archive reference, supported Glacier storage class and archive state.
- Missing or malformed manifests return not-found behavior; cross-tenant records are not disclosed.
- The adapter is read-only. The archive transition worker still needs to write the manifest atomically with the source transition.


## Restore API contract and integration

The MIS API now includes:
- `POST /v1/identities/{identityId}/records/{recordId}/restore` with `restoreDays` and stable `X-Request-ID`; returns HTTP 202 with a customer-safe restore operation view.
- `GET /v1/restores/{restoreId}`; returns tenant-scoped status without archive references.
- Both operations require `mis.records.read` and are included in monthly request metering.
- Audit events are emitted for restore requests and status reads.
- OpenAPI documents the request, response and state enums.

The autostart API composes the restore service from the existing MIS table. Until the archive transition worker writes verified archive manifests, restore requests for records without a manifest return not-found. The API does not initiate S3 retrieval; the S3 RestoreObject worker and retrieval-cost disclosure remain future work.


## S3 Glacier archive object adapter

Implemented in `src/s3-glacier-archive-store.ts` and exposed through `createS3GlacierArchiveObjectStore()`:

- Writes to an already-created private S3 bucket using the configured KMS key; it never creates buckets, keys or IAM resources.
- Supports Glacier Instant Retrieval, Flexible Retrieval and Deep Archive storage classes.
- Object keys are derived from SHA-256 hashes of tenant, identity, record and transition IDs; raw identifiers are not embedded in S3 paths.
- Uses SSE-KMS, a tenant/identity/transition encryption context, S3 SHA-256 upload checksums and metadata containing the canonical record digest/version.
- Conditional `If-None-Match: *` prevents a retry from overwriting an existing transition object. An existing object is accepted only when its metadata and checksum match.
- Uses strongly consistent S3 object metadata/HeadObject checksum verification after upload. This avoids trying to GET a Flexible/Deep Archive object before restoration.
- Provides restored-object read verification and `RestoreObject` request/status helpers. Restore defaults to Standard retrieval tier.
- Archive references are opaque object keys and are not returned by the customer restore API.

Required environment values are `MIS_ARCHIVE_BUCKET` and `MIS_ARCHIVE_KMS_KEY_ID`; see `.env.example`. MCS must approve bucket policy, KMS key policy, versioning, retention/Object Lock requirements, lifecycle rules, logging and least-privilege workload permissions before configuration.

**Remaining:** concrete DynamoDB source/lease adapter, atomic archive-manifest creation during source transition, Glacier restore worker integration with the restore ledger, retrieval-cost estimation/disclosure, warm Standard-IA table adapter and infrastructure-as-code. No S3 bucket, KMS key, IAM policy or paid retrieval has been created.


**Integrity refinement:** the S3 adapter conforms to the lifecycle transition repository port, requires the expected record version during HeadObject verification, and checks restored object tenant/identity/record/version, SHA-256 body checksum, canonical payload digest and SSE-KMS key identity. Glacier Deep Archive explicitly rejects Expedited retrieval tier.

**Verification:** CI run #202 passed on `19d4a67cce2d10ad1d2462a8da2d06699ac352d3` (type-check, production build and full test suite).


Archive references are accepted only in the exact hashed `mis/v1/<tenant-hash>/<identity-hash>/<record-hash>/<transition-hash>.json` form. Deep Archive Expedited retrieval is rejected; Standard is the default restore tier. `MIS_ARCHIVE_KMS_KEY_ID` should be configured with the full KMS key ARN so HeadObject/GetObject encryption identity checks are deterministic.


## DynamoDB source transition and archive-manifest transaction

`src/dynamodb-storage-transition.ts` adds the source-side DynamoDB adapter and `createStorageTransitionRepository()` factory:

- A record-scoped lease is stored in the same tenant/identity partition and expires automatically after its bounded lease period. The opaque lease token carries the immutable source identity, record version, transition ID and destination; the worker re-reads and verifies the persisted lease before any commit.
- After S3 destination verification, one DynamoDB transaction checks lease ownership/expiry and tenant `SUSPENDED` state, conditionally marks the exact source record version as `ARCHIVE_PENDING_CLEANUP`, and writes the tenant-scoped archive manifest with the same transition ID, version, destination, digest and archive reference.
- The manifest remains `ARCHIVE_PENDING_CLEANUP`; the customer restore manifest reader does not treat it as an archived record.
- **Source payload deletion is intentionally blocked.** The current customer record API still assumes every record has inline `data`. Removing it now would make GET/list/update/delete behavior unsafe. The adapter throws `ArchivePayloadCleanupBlockedError` after the atomic marker/manifest commit, leaving the original payload available and the durable operation resumable.
- This is a deliberate safety gate, not a completed tier migration. The next implementation must add an explicit archived-record API representation, read/restore routing and guarded restore rehydration before enabling payload cleanup and changing the manifest to `ARCHIVED`.

No AWS resources were provisioned and no archive objects were written by this code change. Runtime execution still requires separately approved bucket/KMS configuration and an authorized suspended-tenant worker.
