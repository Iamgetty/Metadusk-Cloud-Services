# Metadusk Identity Storage (MIS) — Product Roadmap

**Product owner:** Metadusk Inc.  
**Engineering and operations:** Metadusk Cloud Services (MCS)  
**Canonical workspace:** `product-monorepo/products/metadusk-identity-storage/`  
**Roadmap status:** Living engineering plan; implementation evidence is tracked in code, tests and linked pull requests.  
**Release status:** Early implementation. Not production-ready and not commercially available.

This roadmap is the working source of truth for sequencing MIS delivery. A phase is not complete because a document or interface exists: completion requires implementation, automated tests, security review, operational evidence and an explicit release decision.

## Product boundaries — non-negotiable

MIS is managed, multi-tenant storage for approved identity-related records and metadata. MCS owns engineering, operations, availability, pricing, support and lifecycle. MIVC may integrate through optional, explicit, versioned provider contracts; MIS must not become mandatory to MIVC.

MIS does not provide IAM, authentication, identity-provider issuance, KYC/AML decisions or trust decisions. DII and MTS remain separate. MIS must never store passwords/hashes, MFA or recovery secrets, private signing keys, access/session tokens or equivalent authentication secrets. Raw identity documents require a separately approved object-storage design with scanning, encryption, access controls and retention.

All customer access is through a versioned HTTPS API/SDK. Customers never receive direct DynamoDB access or AWS credentials. Tenant identity comes only from verified server-side authentication context.

## Current implementation baseline

The following is present on the current MIS implementation branch and has automated coverage where noted:

- Tenant-scoped record create, read, update and delete service/API.
- JWT validation using configured HTTPS JWKS, issuer and audience checks, and RS256/ES256 allowlist.
- Scope checks, tenant derivation from verified claims, request size limits, optimistic concurrency and conditional writes.
- Cursor-paginated identity record listing using DynamoDB `Query`; no table Scan or GSI.
- Internal tenant metadata/lifecycle service with versioned transitions and MCS-only authorization boundary; not exposed as a public admin route.
- Atomic storage-byte quota admission on create/update/delete transactions.
- Atomic monthly request admission: one DynamoDB transaction writes a durable PENDING usage event, checks ACTIVE tenant metadata and increments the UTC monthly counter under the tenant's configured request limit.
- Public API admits create/read/list/update/delete requests before invoking record operations; the usage ledger fails closed if admission cannot be committed.
- Stable X-Request-ID idempotency prevents duplicate admission and rejects replay rather than re-executing the operation; response replay is not yet implemented.
- Tenant provisioning supports an MCS-assigned monthlyRequestLimit; null means unlimited.
- Suspended-tenant storage reconciliation primitive with dry-run/apply, MCS-verified identity inventory, Query-only traversal and conditional aggregate replacement.
- Leased usage outbox worker primitive: tenant-partition Query pagination, conditional processing leases, crash lease recovery, at-least-once delivery contract, exponential retry scheduling and bounded DEAD_LETTER terminal state. A concrete downstream sink and scheduler are not configured.
- Node container, non-root runtime, CI typecheck/build/test workflow and client/operations documentation.

**Latest recorded verification:** CI run #75 passed on commit `1168bba56e16b1e1321ef9df265881271f97d581` (type-check, production build and full tests), including the leased usage outbox worker and its retry/dead-letter tests. CI evidence is branch-level only, not production qualification.

**PR sequence:** [PR #5 — canonical product workspace](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/5) is open against `main`; [PR #6 — core implementation](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/6) is open and stacked on PR #5. Neither is merged. Keep this dependency order; do not merge or deploy without explicit approval.

## Roadmap phases

### Phase 0 — Product definition and repository placement
**Status: Implemented in open PRs; merge gate outstanding.**

- [x] Define MIS purpose, owner, customer model and boundaries.
- [x] Define data model, threat model, initial API contract and client journey.
- [x] Establish canonical product workspace and pointer from storage capability folder.
- [ ] Review and merge PR #5, then PR #6, in dependency order after explicit approval.
- [ ] Reconcile any conflicting repository-level layout documentation after the PR sequence is accepted.

**Exit gate:** approved canonical path and product boundary; no duplicate product implementation elsewhere.

### Phase 1 — Secure record API and persistence core
**Status: Implemented on PR #6 branch; additional security qualification required.**

- [x] Implement record create/read/update/delete use cases and DynamoDB adapter.
- [x] Add identity-scoped cursor pagination with no Scan.
- [x] Validate input and reject prohibited authentication-secret fields.
- [x] Verify JWT signature, issuer, audience and permitted algorithm using remote JWKS.
- [x] Derive tenant from verified claims; enforce scopes and optimistic concurrency.
- [x] Add API integration and authentication tests.
- [x] Add service-level isolation tests proving tenant ownership is derived from authenticated context, cross-tenant records are hidden, list results are filtered, and read/write scopes are separate.
- [ ] Extend the isolation matrix to include update/delete attempts against foreign-tenant identifiers through the HTTP API.
- [ ] Validate DynamoDB transaction/expression behavior against an isolated AWS test environment after approval; unit fakes alone are not AWS integration proof.
- [x] Align JWT tenant claim validation with the control-plane-generated `tnt_` tenant ID namespace. This fixed a mismatch that would otherwise have caused every real API usage event to fail usage-ledger validation; also aligned accepted request-ID lengths with metering idempotency-key validation.
- [ ] Review key rotation, JWKS cache/refresh behavior, token expiry/clock skew, request correlation and distributed throttling.
- [ ] Validate OpenAPI contract against actual server behavior, including error responses and pagination.

**Exit gate:** independent security review, cross-tenant negative tests and reproducible integration evidence.

### Phase 2 — Tenant control plane and onboarding
**Status: Core lifecycle module implemented; operator workflow not implemented.**

- [x] Define tenant lifecycle and metadata persistence.
- [x] Enforce MCS-only tenant-management scope in the domain service.
- [x] Add optimistic version transitions and lifecycle tests.
- [ ] Define and approve MCS internal workload identity and operator authorization.
- [ ] Build authenticated internal tenant provisioning/suspension/resume/deletion workflow; never expose it through customer JWT routes.
- [ ] Define organisation verification, service-plan approval, region selection, retention and quota assignment.
- [ ] Define application registration and credential issuance integration with DII or another approved machine-identity issuer. MIS must not issue credentials.
- [ ] Add operator audit trail, approval controls, idempotency and support procedures.

**Exit gate:** an authorised MCS operator can onboard and manage a tenant end-to-end without manual database edits or customer-controlled tenant identifiers.

### Phase 3 — Usage metering, quotas and reconciliation
**Status: Atomic request admission and leased outbox worker primitive implemented on PR #6 branch; sink/scheduler integration and reconciliation outstanding.**

- [x] Define usage events, monthly aggregates and storage-byte accounting.
- [x] Couple storage byte changes atomically to record create/update/delete.
- [x] Move all five public record operations to pre-operation request admission; authenticated, supported requests are counted even if the later record operation fails.
- [x] Add suspended-tenant storage reconciliation with dry-run/apply and verified identity inventory.
- [x] Replace best-effort post-operation metering with a transactional durable usage event and monthly counter admission; the API fails closed if admission cannot be committed.
- [x] Define request-count semantics as authenticated, admitted requests, UTC month boundaries, stable request IDs and duplicate rejection.
- [x] Implement atomic monthly request quota admission under concurrency using a conditional counter update in the same transaction as the durable event.
- [ ] Implement response replay or a recoverable request state machine for retries after admission but before operation completion.
- [x] Build the leased pending-event delivery runner with idempotent-sink contract, conditional claims, retry/backoff and bounded dead-letter state.
- [ ] Connect an approved downstream sink and scheduler/tenant inventory source; add dead-letter review/replay and delivery observability.
- [ ] Add reconciliation for usage events/monthly counters and operational drift alerts.
- [ ] Add tenant usage reporting API/internal operator view with privacy-safe aggregates.
- [ ] Define included allowances, overage behavior, suspension thresholds and customer-visible quota errors. No billing charges are included without a separately approved commercial design.

**Exit gate:** no silent metering gaps, duplicate counts or concurrent quota oversubscription; reconciled reports and tested quota boundaries.

### Phase 4 — Retention, export, deletion and data lifecycle
**Status: Not implemented.**

- [ ] Define record-level retention classes, legal holds, tenant policy precedence and TTL semantics.
- [ ] Implement policy evaluation and scheduled expiration without relying on DynamoDB TTL as the sole enforcement/audit mechanism.
- [ ] Implement tenant export with pagination, integrity manifest, encryption, access audit and resumability.
- [ ] Implement tenant deletion workflow: suspend, block writes, enumerate all partitions, export/hold where required, delete records and usage data according to policy, verify completion, then mark terminal state.
- [ ] Define deletion grace/cancellation rules and handling of backups/replicas.
- [ ] Add evidence reports for export/deletion and tests for partial failure/retry.
- [ ] Keep raw identity documents outside this table until the separate object-storage architecture is approved.

**Exit gate:** tested end-to-end retention/export/deletion with verifiable completion and legal-hold safeguards.

### Phase 5 — Production infrastructure and security hardening
**Status: Design notes only; no production infrastructure verified.**

- [ ] Reconcile the user-reported DynamoDB table and settings against reviewed IaC; do not assume PITR, deletion protection, encryption or IAM attachment exists.
- [ ] Define dedicated workload identity and least-privilege IAM for exact table actions.
- [ ] Verify encryption at rest, TLS in transit, key ownership/rotation and separation of duties.
- [ ] Implement API hosting, private networking where appropriate, WAF/API gateway, distributed throttling and health/readiness probes.
- [ ] Centralise structured audit/security logs with access control, retention and alerting.
- [ ] Implement backup/restore, point-in-time recovery validation, recovery objectives and restore drills.
- [ ] Add dependency/container scanning, SBOM/provenance, secret scanning, SAST and DAST gates.
- [ ] Add load, throttling, abuse, failure-injection and cost tests.
- [ ] Document incident response, on-call ownership, runbooks, rollback and disaster recovery.
- [ ] Obtain independent penetration test and remediate findings.

**Exit gate:** approved architecture, verified cloud configuration, successful restore/security exercises and operational readiness sign-off.

### Phase 6 — Client SDKs, support and commercial readiness
**Status: Not implemented.**

- [ ] Finalise stable versioned API and error/idempotency contract.
- [ ] Build and publish supported server-side SDKs and sample integrations.
- [ ] Provide sandbox/test tenant lifecycle and non-production test data.
- [ ] Implement customer usage/support visibility and support escalation.
- [ ] Approve service plans, pricing, quotas, data residency options, SLA/SLO and support commitments.
- [ ] Publish onboarding, security, privacy, data-processing and service documentation.
- [ ] Complete customer acceptance testing and provider conformance tests.

**Exit gate:** an external organisation can onboard, integrate, monitor, export and request support using documented supported workflows.

### Phase 7 — Controlled launch and ongoing operations
**Status: Not started.**

- [ ] Run internal pilot with synthetic/non-production data.
- [ ] Complete production-readiness review and named operational ownership.
- [ ] Approve launch scope, regions, tenant limits and rollback plan.
- [ ] Launch to a limited cohort with monitored capacity, cost, latency, error and isolation metrics.
- [ ] Expand availability only after pilot exit criteria are met.
- [ ] Maintain version compatibility, security patching, restore drills, quota reconciliation and customer communications.

**Exit gate:** explicit launch approval; passing operational and security criteria; no unresolved critical/high findings.

## Immediate execution queue

Work in this order; avoid jumping ahead to billing or launch:

1. Continue the focused review of PR #6; tenant namespace mismatch is fixed and service-level isolation tests pass. Keep PR #5 → PR #6 dependency intact.
2. Complete cross-tenant HTTP tests and DynamoDB integration qualification, including concurrent monthly admission and stale metadata/version races.
3. Connect the leased outbox runner to an approved sink and scheduler, then implement response replay/recovery semantics and usage-counter reconciliation.
4. Build the authenticated MCS operator workflow and organisation/application onboarding contracts.
5. Implement retention, export and deletion workflows.
6. Only then undertake production infrastructure, security qualification, SDKs and launch readiness.

## Explicitly out of scope until separately approved

- Creating or changing AWS resources, paid services or production infrastructure.
- Attaching IAM policies or changing account permissions without verified workload identity and approval.
- Deploying a public API or claiming production availability.
- Billing/payment collection or publishing prices.
- Storing authentication secrets or raw identity documents in the MIS DynamoDB table.
- Making MIS mandatory to MIVC, DII or MTS.

## Definition of done for every phase

A phase is complete only when its code is in the canonical workspace, automated tests cover success/failure/security boundaries, CI passes on the exact commit, documentation and runbooks match behavior, operational/security dependencies are identified, and the phase exit gate is evidenced. PR merge, infrastructure provisioning and production release are separate approval decisions.


## Latest architecture decision — tiered storage (2026-12-13)

**Direction approved:** MIS will use a three-tier storage architecture:
- **Hot:** existing operational DynamoDB Standard table.
- **Warm:** a separate DynamoDB Standard-IA table for records that still require DynamoDB millisecond access.
- **Cold:** Amazon S3 Glacier for long-term archive with asynchronous restoration.

DynamoDB table class applies to the whole table, not individual items. Standard and Standard-IA cannot be assigned per item in one table. A separate warm table and a reviewed cross-table movement protocol are therefore required; do not change the existing operational table's class to simulate item-level tiering.

Implementation now includes:
- `src/storage-lifecycle.ts`: pure lifecycle policy evaluator; it does not access AWS or move data.
- `tests/storage-lifecycle.test.ts`: tests for hot→warm, cold eligibility, legal holds, expired retention, raw-document exclusion, missing access history and invalid thresholds.
- `docs/STORAGE-LIFECYCLE-AND-ARCHIVAL.md`: tier architecture, safe movement protocol, restore contract, security and remaining work.

Safety rules: trusted last-access time and MCS archival approval are required; legal holds block movement; expired retention goes to deletion/legal review rather than archival; raw identity documents remain excluded pending a separately approved object-storage design. Missing last-access history fails closed.

**Not implemented:** cross-tier data movement, restore API/worker, trusted access-event capture, warm table, S3 bucket, IAM, scheduler or AWS resources. No provisioning or paid retrieval was performed.

### Immediate execution queue update

1. Complete storage lifecycle policy tests and CI verification on the current branch.
2. Implement trusted last-access event capture and reconciliation without storing identity payloads in usage events.
3. Design and test an idempotent copy → verify digest/metadata → conditional source transition → source cleanup protocol, including crash recovery.
4. Define separate Standard-IA table and S3 object layout/IaC for review; do not provision without approval.
5. Implement asynchronous restore operations and then cross-tier export/deletion safeguards.
6. Continue the previously listed request recovery/replay and usage-counter reconciliation work; these remain open.


### Storage transition coordinator continuation (2026-12-13)

Implemented on the MIS branch:
- `src/storage-transition.ts` coordinates a lease-protected copy → verify → conditional source transition → source-payload cleanup workflow through a repository interface.
- Computes SHA-256 over canonicalized tenant, identity, record ID, version, schema version and record data.
- Refuses cleanup if destination verification fails, source version changed, or conditional transition commit conflicts.
- Supports resuming a source already marked TRANSITIONED by verifying destination digest before retrying cleanup.
- Added six protocol tests covering digest stability, operation ordering, busy lease, destination corruption, source/commit conflict and resumed cleanup.

**Boundary:** this is a tested orchestration contract, not a concrete DynamoDB/S3 implementation. Durable lease storage, destination adapters, actual object references, transition audit events and scheduler remain outstanding. CI runs #82 and #83 passed for the source and validation fix. Run #84 is validating the new transition tests; final test verification is pending.

Next: complete CI #84, then implement a durable lifecycle operation ledger and concrete repository adapters only after the Standard-IA table and S3 object layout are reviewed. No AWS resources have been created.


### Durable lifecycle operation ledger (2026-12-13)

Implemented on the current PR #6 branch:
- Added `src/lifecycle-operation-ledger.ts`, a DynamoDB adapter using the existing MIS table and tenant partition.
- Operation keys use `PK=TENANT#<tenant-id>` and `SK=LIFECYCLE#TRANSITION#<transition-id>`.
- Ledger stores only identifiers, stage, attempt count, leases, timestamps, digest/destination metadata and bounded error codes; it never stores record payloads.
- Operation creation is idempotent for the same immutable operation parameters and rejects transition-ID reuse with a different operation.
- Conditional leases prevent concurrent workers and permit recovery after lease expiry.
- Ordered, lease-guarded stages: REQUESTED → COPYING → DESTINATION_VERIFIED → SOURCE_COMMITTED → COMPLETED.
- Release preserves the last completed stage for retry; completed operations cannot be claimed again.
- Added `createLifecycleOperationLedger()` factory and ten tests for idempotency, key scoping, payload exclusion, conflicts, lease contention/recovery, stage ordering, ownership and completion.

**Remaining integration:** the archival transition coordinator is not yet wired to advance the durable ledger alongside each copy/verify/commit/cleanup operation. That integration must define crash recovery across both state stores and ensure source cleanup cannot occur unless the ledger and source transition agree. Concrete warm/cold storage adapters and AWS integration qualification remain outstanding. No cloud resources were provisioned.


### Durable ledger integration with archival transition worker (2026-12-13)

- Extended `executeStorageTransition()` with progress checkpoints at copy start, destination verification, source commit and source cleanup.
- Added `executeDurableStorageTransition()` to create/reuse the immutable operation, claim the durable lease, coordinate the source repository lease and checkpoint the ledger through REQUESTED → COPYING → DESTINATION_VERIFIED → SOURCE_COMMITTED → COMPLETED.
- Recovery path verifies an already-transitioned source's destination before retrying source cleanup; it does not blindly repeat a copy or source commit.
- Destination verification failure leaves the durable checkpoint at COPYING and retains source payload.
- Added four integration tests for ordered stage progression, verification failure recovery checkpoint, recovery from a source-committed state and competing-worker rejection.

**Current boundary:** durable ledger and worker orchestration are implemented and tested, but actual DynamoDB source-record lease/transition operations and concrete Standard-IA/S3 Glacier adapters are still ports. No AWS resources or paid retrievals have been created.

### Trusted per-record activity tracking (2026-12-13)

- Renamed lifecycle inactivity input from `lastAccessedAt` to `lastActivityAt`, because both reads and writes must prevent premature archival.
- Added `src/record-activity.ts` with a DynamoDB tracker storing a separate tenant-scoped `ACTIVITY#RECORD#<record-id>` item in the existing identity partition.
- Activity timestamps are monotonic; delayed older requests cannot move the timestamp backwards.
- Wired the tracker into production API service construction and record create/read/list/update operations. The tracker stores metadata only and does not mutate record versions or expose lifecycle metadata in API payloads.
- Activity metadata failure is fail-closed when the tracker is configured. Existing records without a trusted marker remain ineligible for age-based archival until observed or independently reconciled by MCS.
- Added tracker tests and service tests covering create/read/list/update activity capture, tenant isolation, payload exclusion and monotonic updates.

**Remaining:** lifecycle inventory must join record items with activity markers and verify completeness; existing records need a verified baseline before they can be aged into warm/cold tiers. No AWS resources were created.


### Verified lifecycle candidate inventory (2026-12-13)

- Added `src/storage-lifecycle-inventory.ts` to assemble lifecycle candidates from an MCS-attested complete identity inventory.
- Uses strongly consistent, paginated DynamoDB `Query` operations scoped to each tenant/identity partition for `RECORD#` and `ACTIVITY#RECORD#` items; no table Scan.
- Joins per-record `lastActivityAt` metadata and validates tenant, identity, entity type and timestamp.
- Requires a verified MCS policy resolver to supply legal hold, retention-expiry, archival-approval and raw-document classification for every record. Missing or unverified metadata fails closed.
- Records with missing activity markers remain ineligible for age-based tier transitions.
- Added tests for pagination, activity joins, query-only behavior, attested inventory requirements, duplicate identity rejection, invalid page sizes, missing policy metadata and tenant/identity mismatch.
- Added `createStorageLifecycleInventory()` factory. The reader is read-only and emits HOT candidates from the existing operational table.

**Remaining:** MCS policy resolver implementation, production inventory source/attestation, activity-marker backfill for existing records, warm/cold inventory adapters and actual transition adapters. No AWS resources were created.


**Verification:** CI run #121 passed on `bc491c7981efcb0e516526b093d67a7f1389624e`; CI run #122 passed on `693af1fe317fd875dc33ec56a8a12c75aee5c527` (type-check, production build and full test suite).


### Lifecycle activity integrity refinement

- Activity ordering now uses millisecond precision (`lastActivityAtEpochMs`) so same-second delayed requests cannot move a record's inactivity clock backwards.
- Lifecycle inventory validates that the ISO activity timestamp exactly matches its stored millisecond epoch; inconsistent metadata aborts candidate generation.
- Added a negative test for timestamp/epoch mismatch.


### Existing-record activity baseline backfill

- Added `src/storage-activity-backfill.ts` and `createStorageActivityBackfillService()` for MCS-controlled activity baseline reconciliation.
- Requires both a complete MCS-attested identity inventory and an independently verified activity baseline with exactly one entry per record.
- Requires tenant SUSPENDED state; checks status before inventory and again before each write.
- Supports DRY_RUN/APPLY, rejects missing/duplicate/unknown/future-dated baseline entries, and only writes missing markers or advances them when the verified baseline is newer.
- Writes use the monotonic millisecond-precision activity tracker and are idempotent, so partial runs can be safely retried.
- Added tests for dry-run, apply, tenant suspension, attestation, completeness, unknown records, invalid/future timestamps and duplicates.

**Operational caveat:** MCS must keep the tenant suspended until the job completes and is reviewed. Tenant status and activity marker writes are not yet guarded by a single cross-item transaction; the operator workflow must prevent concurrent resume. No records are archived or deleted by this backfill.


### Atomic tenant-state guard for activity backfill

- Added `recordActivityForSuspendedTenant()` to the DynamoDB activity tracker.
- Each backfill marker write now uses one DynamoDB transaction containing a condition check for tenant `SUSPENDED` status and the exact metadata version, plus the monotonic activity-marker update.
- A concurrent tenant resume or metadata version change cancels the marker write; the backfill service also rechecks tenant metadata between writes and stops on drift.
- Updated the backfill operational documentation and tests to reflect the stronger guard.


### MCS lifecycle policy metadata resolver

- Added `src/lifecycle-policy-resolver.ts` and `createLifecyclePolicyMetadataResolver()`.
- Performs strongly consistent tenant-partition `Get` for per-record policy metadata.
- Requires exact tenant/identity/record ownership, APPROVED state, approver, valid approval timestamp, positive policy version and complete policy flags.
- Calculates retention expiry from explicit `retentionExpiresAt`; malformed, pending, missing or mismatched policy records fail closed.
- Added resolver tests for approved policies, expiry, missing/pending state, ownership mismatch, malformed timestamps and invalid versions.

**Remaining:** MCS lifecycle policy authoring/approval workflow, operator authorization and audit trail are not yet implemented. Resolver is read-only; no policy record can be approved by a customer-facing route.


### MCS lifecycle policy authoring and two-person approval

- Added `src/lifecycle-policy-control-plane.ts` and `createLifecyclePolicyControlPlane()` as an internal MCS-only policy authoring module.
- Submission/revision requires `mcs.mis.lifecycle.policies.manage`, uses the verified MCS tenant context, and atomically writes a PENDING policy plus audit item.
- Approval requires `mcs.mis.lifecycle.policies.approve`, expected version, PENDING status and a different operator from the submitter; policy approval and audit event commit in one DynamoDB transaction.
- Revisions return policy to PENDING and clear old approval; stale versions and transaction conflicts fail closed.
- Policy resolver only treats approved, ownership-validated policy metadata as verified.
- Added tests for atomic submission/audit, optimistic revision, two-person approval, self-approval rejection, scopes and invalid timestamps.

**Remaining:** MCS workload identity validation, operator session/role issuance, internal route and operational approval workflow are not wired. The module is not exposed through the customer API.


### Durable asynchronous Glacier restore ledger

- Added `src/storage-restore-ledger.ts` and `createStorageRestoreLedger()` using the existing MIS table.
- Tenant-scoped, idempotent restore operation creation keyed by restore ID and immutable archive/version/request fingerprint.
- Supports asynchronous Glacier Flexible Retrieval and Deep Archive classes with REQUESTED, RESTORING, AVAILABLE, FAILED and EXPIRED states.
- Conditional leases, expired-lease recovery, retry scheduling, bounded attempts/dead-letter failure, and temporary availability expiry are implemented.
- Added tests for idempotency, conflicting IDs, worker contention, lease recovery, availability/expiry, retry/failure, invalid class/duration and lease ownership.

**Remaining:** S3 RestoreObject adapter, retrieval-tier/cost disclosure, scheduler, customer restore API/status endpoint, temporary copy cleanup and restored-object integrity verification. The ledger does not initiate retrieval or incur cost.


### Tenant-authorized restore request domain service

- Added `src/storage-restore-service.ts` to authorize restore requests using verified tenant context and `mis.records.read` scope.
- Validates tenant-scoped archive manifest, record version, archived state and supported asynchronous Glacier class.
- Derives deterministic restore IDs from tenant + request ID and checks existing operations before manifest state, preserving idempotency after the manifest changes to RESTORING.
- Returns a customer-safe status view; opaque archive references and AWS details never leave the service boundary.
- Glacier Instant Retrieval is kept out of the asynchronous restore path.
- Added tests for tenant isolation, idempotent retries, direct retrieval behavior, invalid requests and status access control.

**Remaining:** archive manifest adapter, public restore request/status routes, S3 RestoreObject worker, retrieval cost disclosure and integrity revalidation.


### Archive manifest adapter and restore service factory

- Added `src/storage-archive-manifest.ts` with strongly consistent, tenant-scoped archive manifest reads and strict ownership/version/storage-class/state validation.
- Added `createStorageRestoreService()` to compose the archive manifest adapter and durable restore ledger using the existing MIS table.
- Added tests for valid manifests, tenant mismatch, missing/malformed metadata and supported archive states.

**Remaining:** manifest writes must be committed atomically with archive source transition; S3 RestoreObject adapter, public routes and cost disclosure remain outstanding.


### Restore API and OpenAPI integration

- Added `POST /v1/identities/{identityId}/records/{recordId}/restore` (202) and `GET /v1/restores/{restoreId}` (200).
- Restore request uses stable `X-Request-ID` as the idempotency key and validates restore duration.
- Both routes require `mis.records.read`, are monthly-metered and emit audit events.
- Autostart API composes the restore service and archive manifest repository from the existing MIS table.
- Updated OpenAPI with request/response schemas and restore state values.

**Boundary:** requests return not-found until an archive transition writes a verified manifest. No S3 RestoreObject call, scheduler or paid retrieval is implemented yet.


### S3 Glacier archive object adapter

- Added `src/s3-glacier-archive-store.ts` and `@aws-sdk/client-s3` dependency.
- Supports S3 Glacier Instant Retrieval, Flexible Retrieval and Deep Archive storage classes.
- Uses hashed tenant/identity/record/transition object paths, SSE-KMS, tenant-aware KMS encryption context, SHA-256 payload/upload checksums and conditional create-only writes.
- Verifies Glacier objects with HeadObject metadata/checksum rather than issuing premature GET requests; restored object reads validate tenant and record digest.
- Adds RestoreObject request/status helpers and `createS3GlacierArchiveObjectStore()` factory using `MIS_ARCHIVE_BUCKET` and `MIS_ARCHIVE_KMS_KEY_ID`.
- Updated `.env.example` and lifecycle architecture documentation. The adapter provisions nothing.

**Remaining:** concrete DynamoDB source/lease adapter, atomic archive-manifest write, restore worker integration, retrieval-cost disclosure, warm Standard-IA adapter and reviewed IaC. No bucket, KMS key, IAM policy or paid retrieval created.


**Verification and integrity refinement:** S3 adapter now conforms to the transition repository port and validates expected record version, tenant/identity/record ownership, restored-object checksum/digest and SSE-KMS key. Glacier Deep Archive Expedited retrieval is rejected. CI run #202 passed on `19d4a67cce2d10ad1d2462a8da2d06699ac352d3` (type-check, production build and full tests).


**Final S3 adapter verification:** CI run #208 passed on `77951f803bdaa1b53942e751b9552aef27266532` (type-check, production build and full test suite), including strict hashed archive-reference validation and Deep Archive retrieval-tier safeguards.


### DynamoDB archival source adapter — 2026-12-13

- Added `src/dynamodb-storage-transition.ts` and `createStorageTransitionRepository()` to connect the durable transition coordinator to tenant-scoped DynamoDB source records and the S3 Glacier object adapter.
- Record-scoped leases are durable, conditional and expiry-aware. The lease token binds the source identity, expected record version, transition ID and destination; commit re-reads the stored lease before proceeding.
- Source transition marker and tenant-scoped archive manifest are written in one DynamoDB transaction after destination verification. The transaction checks lease ownership/expiry, tenant `SUSPENDED` state and source record version.
- Added tests for lease binding, atomic manifest/source transaction composition and the cleanup guard. CI runs #214, #215 and #216 passed on their respective commits (type-check, production build and full tests); #216 includes the new adapter tests.
- **Not yet a completed archive move:** the record API still requires inline payload data. The adapter marks the record/manifest `ARCHIVE_PENDING_CLEANUP` and deliberately refuses payload deletion. The existing payload remains available, and the restore API does not accept this pending manifest state.
- Next: introduce an explicit archived-record response model and archived-read behavior, prevent writes/deletes during transition, connect the restore worker and integrity-checked rehydration, then enable conditional source payload cleanup and finalize the manifest to `ARCHIVED`. No AWS resources, archive writes, retrievals, merges or deployments were performed.


### Customer record safety during archival transition — 2026-12-13

- DynamoDB record updates and deletes now require the record to remain HOT (or have no legacy storageState); an archival transition marker blocks mutation even when the caller supplies the current record version.
- Conditional-write conflicts are re-read consistently and surfaced as a dedicated `record_transition_in_progress` HTTP 409 response instead of a generic server error or misleading version conflict.
- Internal archive metadata (storage state, archive reference, digest, transition ID, storage class and marker timestamp) is stripped from ordinary customer record responses.
- Added API coverage for the stable transition-conflict response.
- Payload cleanup remains disabled. The existing inline payload stays readable while the manifest is pending; this change prevents concurrent customer mutation from invalidating the archive snapshot.

**Next:** complete the archive-aware read model and restore rehydration path, then enable source payload cleanup only after a verified destination can be served through the public API. No AWS resources or archive retrievals were created.


### Archive-aware customer record projection — 2026-12-13

- Customer record GET and list responses now expose only a safe `storageStatus` value (`HOT` or `ARCHIVE_PENDING`). Internal archive object references, digests, transition IDs, storage classes and lifecycle timestamps are stripped from both projections.
- The inline source payload remains readable while the record is pending cleanup; writes/deletes remain blocked by the conditional DynamoDB mutation guards.
- Added dedicated DynamoDB repository tests for GET and list projection behavior and documented the field in OpenAPI.
- This is an interim compatibility layer, not yet a completed archived-read/restore implementation. The source cleanup guard remains active until restore rehydration and final manifest state transitions are implemented and verified.


### Standalone Glacier restore execution — 2026-12-13

- Restore requests now retain the archive transition ID and expected canonical payload digest from the manifest; malformed or incomplete archive manifests fail closed.
- Added a leased standalone StorageRestoreWorker and explicit factory. It is not started by the customer API process.
- The worker requests retrieval idempotently, schedules non-failure polling while Glacier is restoring, downloads only after S3 reports availability, and validates tenant, identity, record, version and canonical digest before changing state.
- Restore completion atomically confirms that the original hot source record/version is still present and marks the temporary archive copy available; the durable restore ledger is then marked AVAILABLE.
- Added worker tests for pending retrieval, lease contention, successful integrity-checked completion and tampered archive rejection.
- Source payload cleanup remains blocked. This worker does not rewrite or delete the hot record; the source is retained as the safe customer-read path until archive-aware GET/list routing and rehydration are separately implemented.
- No live S3 retrievals, AWS resource changes, deployments or merges were performed.
