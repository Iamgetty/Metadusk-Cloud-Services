# Metadusk Identity Storage (MIS) — Master Roadmap

**Product owner:** Metadusk Inc.  
**Engineering and operations:** Metadusk Cloud Services (MCS)  
**Canonical workspace:** `product-monorepo/products/metadusk-identity-storage/`  
**Current release state:** Early implementation; not production-ready and not commercially available.  
**Roadmap authority:** This file is the single sequencing source for MIS delivery. Older dated progress notes are historical evidence, not a competing task queue.

## 1. Product boundary

MIS is an MCS-owned managed, multi-tenant store for approved identity-related records and metadata. Customers use a versioned HTTPS API/SDK. They never receive DynamoDB access or AWS credentials. Tenant identity is derived from verified server-side authentication context.

MIS is not IAM, an identity provider, authentication/MFA, KYC/AML, a verification decision engine, or a trust service. DII, MIVC and MTS retain their separate responsibilities; MIS is optional to other Metadusk products. Passwords/hashes, MFA/recovery secrets, private signing keys, access/session tokens and equivalent authentication secrets are prohibited. Raw identity documents remain out of scope until a separately approved object-storage, scanning, encryption, authorization and retention design exists.

## 2. Repository and pull-request control

The canonical product workspace currently exists on the open PR branch, not yet on `main`.

| PR | Purpose | Current state | Direction |
|---|---|---|---|
| [#1](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/1) | Repository foundation/governance | Merged | Accepted baseline |
| [#2](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/2) | Initial MCS product monorepo and MIS workspace | Merged | Historical scaffold; later superseded by canonical path |
| [#3](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/3) | Adopt product monorepo and catalogue MCS services | Merged | Accepted repository structure |
| [#4](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/4) | Initial MIS data/API/security documents under `services/storage/mis/` | Open, independent, stale path | Superseded for implementation sequencing; do not merge |
| [#5](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/5) | Move MIS into canonical `product-monorepo/products/` workspace | Open, based on `main` | Merge prerequisite |
| [#6](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/6) | MIS API, DynamoDB, lifecycle, metering and restore implementation | Open, based on PR #5 branch | Merge only after #5 and explicit approval |
| [#7](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/7) | MCS organisation review and approved tenant provisioning | Open, stacked on PR #6 | Rebase/validate after #6; do not merge early |
| [#8](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/8) | Organisation eligibility criteria register and support handoff documentation | Open draft, stacked on PR #7 | Keep dependent; no merge before Programme 1 exit |
| [#9](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/9) | Allowlisted DynamoDB Stream consumer and authenticated MCS HTTPS sink | Open draft, stacked on PR #8 | Exact-head CI passed; security review and stream/DLQ deployment separately approved |
| [#10](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/10) | Qualify write recovery after interruption between usage admission and record commit | Open draft, stacked on PR #9 | Exact-head CI passed; real AWS qualification and historical-response privacy policy remain |
| [#11](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/11) | Require JWT expiry, request-idempotency headers and usage reporting | Open draft, stacked on PR #10 | Earlier exact-head CI passed 216 tests; recheck exact current head before merge |
| [#12](https://github.com/Iamgetty/Metadusk-Cloud-Services/pull/12) | Durable usage-outbox scheduling, checkpoint recovery and dead-letter review | Open draft, stacked on PR #11 | Current head `87fb4f438022ef808f42c3e9632cdff9ff97d942`; exact-head workflow run `49325220442` passed dependency installation, type-check, production build, DynamoDB Local startup/readiness and the full test suite, including archive-pointer preflight failure gates. This is DynamoDB Local qualification, not real AWS qualification |

**Rules:** Active dependency chain is PR #5 → PR #6 → PR #7 → PR #8 → PR #9 → PR #10 → PR #11 → PR #12. Do not merge PR #4 or recreate its files in the canonical workspace. Keep `services/storage/mis/` as a pointer/documentation location only; implementation belongs in the canonical product directory. No PR merge, AWS provisioning, paid retrieval or deployment without explicit approval.

**Latest checked branch verification (2026-12-14):** PR #5 remains open on head `723c0c0a85e67b8665610efa0a605bb8bff70ddc`; no pull-request workflow run was returned for that exact head in the latest check. PR #6 remains open on head `418f6c8c7022325143139628983a4d6b977efad6`, based on PR #5, and exact-head workflow run `49145465526` passed. PR #7 remains open on head `185bd7649c27a18741122e84e9795938b861406e`, based on PR #6, and exact-head workflow run `49149856390` passed, including the organisation-review DynamoDB Local integration test. PR #8 remains open on head `10278e6435a53b7632da082a5469f7340ab8ff80`, based on PR #7, and exact-head workflow run `49150671012` passed. PR #9 remains open on head `d285bfaa84e5e0b506a20f9cfa74833e7b9b239d`, based on PR #8, and exact-head workflow run `49151257083` passed. PR #10 remains open on head `7d46071d1828ac71db9fec76a9d0b644064b9aa4`, based on PR #9, and exact-head workflow run `49169988980` passed the crash-recovery regression test with type-check, production build and DynamoDB Local. PR #11 remains open on head `eaf80ecb79300e2527246c284a74a58490d74c02`, based on PR #10. Earlier exact-head workflow run `49175790293` passed type-check, production build, DynamoDB Local startup and all 213 tests (213 passed, 0 failed) before the latest usage drift and bounded outbox pagination commits; fresh exact-head CI is required for those changes. PR #11 adds MCS-only read-only tenant usage reporting, explicit `IN_SYNC` / `DRIFT_DETECTED` reconciliation status, counter validation, and bounded one-page outbox queries with resumable tenant cursors. Cursor checkpoint persistence, scheduler and external alerting remain MCS operational dependencies. PR #5–#11 were reported mergeable at the latest metadata check. CI is not real AWS integration or production readiness. Recheck exact heads and checks before any merge.

## 3. Three-programme delivery structure

MIS is delivered through exactly three major programmes. The stage numbers remain intact as sub-stages for traceability; they are not separate parallel projects.

| Programme | Included stages | Objective | Priority |
|---|---|---|---|
| **Programme 1 — Foundation and Core Platform** | **Stages 0–4** | Complete product/repository foundation, secure customer API and hot storage, tenant control plane, usage/quota reliability, and hot/warm/cold storage with safe archive reads and restore. | **ACTIVE — finish this programme first** |
| **Programme 2 — Governance and Production Operations** | **Stages 5–6** | Complete retention/export/deletion/privacy governance, then production infrastructure, security, resilience, monitoring and operational qualification. | BLOCKED until Programme 1 exit |
| **Programme 3 — Developer and Customer Launch** | **Stages 7–8** | Complete SDKs, customer/developer experience, commercial readiness, controlled pilot and launch. | BLOCKED until Programme 2 exit |

### Programme 1 completion rule

Stages 0, 1, 2, 3 and 4 are one continuous delivery commitment. We do not declare Programme 1 complete merely because each stage has some code. Every batch in stages 0–4 must reach its stated exit evidence, including tests, exact-head CI, documentation, integration qualification and operational dependencies. A stage can be marked complete only when all of its batches pass.

Execution order within Programme 1:
1. **Stage 0:** finish repository, PR and product/documentation consolidation.
2. **Stage 1:** close customer API security/isolation and hot-store correctness.
3. **Stage 2:** complete trusted MCS tenant provisioning and operator workflows.
4. **Stage 3:** finish reliable metering, quotas, outbox delivery and reconciliation.
5. **Stage 4:** complete warm tier, archive-aware reads, safe rehydration, expiry/cost controls and only then source cleanup.

Do not begin Programme 2 or Programme 3 implementation while Programme 1 is incomplete, except for documenting dependencies that are necessary to finish Programme 1.

### Programme gates

- **Gate 1 — Programme 1 exit:** Stages 0–4 complete; core customer API, tenant operations, usage accounting and all storage tiers work end-to-end with tested recovery and no data-loss path.
- **Gate 2 — Programme 2 exit:** Stages 5–6 complete; retention/export/deletion, production infrastructure, security review, backups, disaster recovery and operational readiness are qualified.
- **Gate 3 — Programme 3 exit:** Stages 7–8 complete; supported SDKs, customer workflows, commercial terms, pilot acceptance and explicit launch approval are complete.

---

## 4. Delivery stages and batches

Each batch has one bounded outcome. A batch is not complete merely because a type or interface exists. Completion requires implementation, relevant tests, exact-head CI, documentation alignment and its stated evidence. Do not reopen completed batches unless a new test, defect or changed requirement demonstrates a real gap.

### Stage 0 — Product definition and repository control
**Status: Product definition and documentation consolidated; canonical-path merge gate outstanding.**

| Batch | Work | Status |
|---|---|---|
| 0.1 | Define product purpose, ownership, customer model, exclusions and MIVC/DII/MTS boundaries | DONE |
| 0.2 | Establish canonical product-monorepo location and pointer directory | IMPLEMENTED IN PR #5; awaiting merge |
| 0.3 | Reconcile PR history and remove duplicate/competing implementation paths | REVIEWED; PR #4 identified as superseded; do not merge |
| 0.4 | Keep roadmap, architecture and implementation status aligned | DONE — master roadmap, README, lifecycle architecture, source map and integration guide reconciled |

**Exit gate:** canonical path accepted; one implementation location; PR dependency order clear.

### Stage 1 — Secure customer record API and hot storage
**Status: Core implementation present; HTTP tenant-isolation matrix, distributed tenant throttling and route-level OpenAPI regression tests implemented; independent security and real AWS qualification remain.**

| Batch | Work | Status |
|---|---|---|
| 1.1 | Record create/read/update/delete domain service and DynamoDB adapter | IMPLEMENTED |
| 1.2 | Tenant-derived authorization, JWT/JWKS validation, scopes, prohibited-secret validation, optimistic concurrency | IMPLEMENTED; customer and MCS JWT verifiers now require an explicit `exp` claim in addition to issuer/audience/signature/algorithm checks; missing-exp regression test added. Independent security review pending |
| 1.3 | Query-only identity pagination, request limits, customer-safe record projection and audit events | IMPLEMENTED; parsed OpenAPI structural checks verify operation IDs, route/path parameters, request-body schema references and response codes; external schema-level conformance review pending |
| 1.4 | Foreign-tenant HTTP negative tests for GET/list/update/delete and authorization edge cases | IMPLEMENTED — HTTP regression test covers cross-tenant GET/list/update/delete and confirms owner data remains unchanged; earlier exact-head CI passed |
| 1.5 | Validate DynamoDB expressions/transactions, concurrent writes and stale-version races | DYNAMODB LOCAL INTEGRATION SUITE PASSED CI #362 (hot CRUD, quota/idempotency, warm movement/read-through/rehydration, cold archive manifest rehydration, tenant audit, concurrent distributed rate limiting and usage counter reconciliation); isolated real AWS qualification remains pending and requires approval |
| 1.6 | JWKS rotation/cache refresh, token expiry/clock skew, distributed throttling and OpenAPI/server conformance | CRYPTOGRAPHIC RS256/JWKS rotation, issuer/audience, expired-token and required-expiry-claim regression tests are present; DynamoDB-backed tenant-wide 120-request/60-second fixed-window limiter and OpenAPI operation-to-handler regression tests remain in place. Request-ID validation rejects malformed values, restore POST requires the documented header, and all authenticated operations document invalid-header 400 responses. Parsed YAML structural checks cover customer and private MCS OpenAPI contracts, including operation IDs, route parameters, request bodies, schema references and response codes; exact-head PR #11 CI run 49175346011 passed 213 tests, type-check, production build and DynamoDB Local. External security review and real AWS concurrency qualification remain pending |

**Exit gate:** complete cross-tenant HTTP matrix, contract tests, concurrency tests and independent security review. Unit fakes are not evidence of real DynamoDB behavior.

### Stage 2 — MCS tenant control plane and organisation onboarding
**Status: Tenant API, two-person activation and durable audit history implemented; MCS provider/network and external audit forwarding remain.**

| Batch | Work | Status |
|---|---|---|
| 2.1 | Tenant metadata schema, lifecycle states, conditional version changes and storage/request limits | IMPLEMENTED |
| 2.2 | Internal MCS tenant-management authorization boundary | SEPARATE MCS JWT verifier with dedicated JWKS/issuer/audience and scope enforcement implemented; transactional tenant audit items and bounded audit-history API implemented; MCS issuer/private-network deployment pending |
| 2.3 | Authenticated operator workflow for provision, activate, suspend, resume and deletion-pending | IMPLEMENTED — separate internal HTTP listener, tenant provision/read/status routes, verified MCS JWT and optimistic concurrency; private deployment pending |
| 2.4 | Organisation review, service-plan approval, region/retention/quota assignment and operator audit | PARTIAL — PR #7 implements structured MCS intake, opaque external evidence references, independent decision/resubmission, explicit approved configuration, scope-subset validation, transactional review audit and atomic approved-review-to-PROVISIONING-tenant creation. PR #8 documents the criteria-register template, decision roles, support ownership and handoff checklist. Audit consumer and HTTPS sink adapters are now implemented on the follow-on branch; MCS must ratify actual criteria, assign named owners, approve the sink contract, and deploy/qualify Streams plus a durable failure destination and private listener. |
| 2.5 | Server-side application registration and credential issuance integration with DII/approved issuer | PROVIDER-NEUTRAL MIS VERIFIER IMPLEMENTED; DII/MAS responsibility boundary and token contract documented. ADR 0001 records the unresolved issuer alternatives and required sign-off; real API contract, issuer/JWKS configuration and non-production conformance remain blocked pending MIVC/MAS/MCS approval. No endpoint or issuer invented |
| 2.6 | Customer onboarding/support hand-off and tenant lifecycle runbook | RUNBOOK AND SUPPORT-HANDOFF OPERATING MODEL DOCUMENTED; named MCS support/on-call owners and operational tooling pending. Audit stream consumer/sink adapters exist, but AWS Streams, SQS failure destination, MCS endpoint and operational qualification are not deployed. |

**Exit gate:** an authorised MCS operator can onboard and manage a tenant end-to-end without direct database edits or customer-controlled tenant identifiers.

### Stage 3 — Usage metering, quotas and request reliability
**Status: Atomic admission, sanitized usage delivery adapter and monthly counter reconciliation implemented; crash-retry semantics have a new API regression test, while historical response retention and operational delivery remain.**

| Batch | Work | Status |
|---|---|---|
| 3.1 | Atomic monthly request admission and tenant request limit | IMPLEMENTED |
| 3.2 | Atomic stored-byte accounting for record create/update/delete | IMPLEMENTED |
| 3.3 | Suspended-tenant storage aggregate reconciliation | IMPLEMENTED as a guarded service; operator workflow/periodic operation pending |
| 3.4 | Durable usage outbox, leases, retry/backoff and dead-letter state | IMPLEMENTED as a worker primitive |
| 3.5 | Approved downstream sink, scheduler, trusted tenant inventory and dead-letter review/replay | IMPLEMENTED: one bounded query page per tenant; durable per-tenant cursor checkpoints with conditional leases/revisions, unique per-invocation lease tokens and active lease renewal during page processing; crash-safe checkpoint advancement; surfaced fairness-checkpoint failures; MCS inventory contract; isolated tenant failures; persisted round-robin fairness; scoped private dead-letter listing and audited replay. **MCS architecture and responsibility model APPROVED by the MCS system owner. The authenticated `UsageOutboxScheduler.runOnceForMcs()` entry point requires `mcs.mis.usage.scheduler.invoke` before calling the injected tenant-inventory provider; tests cover denied and authorised invocation.** Runtime integration remains pending: actual endpoint/API contract, authentication and secret reference, authenticated tenant-inventory provider, scheduler platform/identity/frequency/concurrency, alert thresholds/destination, reviewer assignments, acknowledgement/escalation and retention settings. No scheduler or external sink activated.
| 3.6 | Request response replay/recoverable state after admission but before operation completion | PARTIAL — create/update/delete persist tenant-scoped idempotency result markers atomically with record mutation and storage-byte accounting. Same-key/same-fingerprint retries replay the original resource/version result or 204 delete; key reuse is rejected. API regression coverage proves recovery after durable usage admission but before the record transaction: retry completes the write once and later retries replay the committed result. The result marker stores resource/version metadata only; if a later update supersedes that version, exact original-body replay remains unavailable and returns stable 409. A privacy-approved historical response retention/versioning policy is required before storing full identity-record response bodies. Latest exact-head CI includes the regression test; real AWS transaction/TTL qualification pending |
| 3.7 | Usage/counter reconciliation, drift alerts, tenant usage reporting and operator view | PARTIAL — monthly request-counter dry-run/apply reconciliation with transactional audit, private MCS route and DynamoDB Local qualification implemented; storage-byte reconciliation exists. Read-only MCS tenant usage reporting is implemented at `GET /internal/v1/tenants/{tenantId}/usage` with `mcs.mis.usage.read`, strongly consistent aggregate request/storage counters, quota headroom and `tenant.usage_read` audit-forwarding. Reconciliation now returns explicit `IN_SYNC`/`DRIFT_DETECTED` and `driftDetected` fields, rejects malformed persisted counters and has regression tests. This is an operator-facing synchronous signal, not outbound alerting. Scheduler configuration parser is implemented (disabled by default; explicit MCS-approved bounds required); authenticated private MCS invocation route, validated runtime composition and bound matching; deployment wiring, platform, cadence, global concurrency, activation, approved threshold policy, notification destination, acknowledgement workflow and on-call routing remain. |
| 3.8 | Commercial allowance/overage rules and billing integration | PRODUCT/COMMERCIAL DECISION PENDING; no billing or payment collection exists |

**Exit gate:** recoverable request semantics, reconciled counters, observable outbox delivery and proven quota behavior. No invoice/payment work before commercial approval.

### Stage 4 — Tiered storage, archival and restore
**Status: Warm/cold movement, customer archive-aware reads, rehydration, restore-expiry ledger cleanup and gated source cleanup implemented; infrastructure, cost and real AWS qualification remain.**

Approved direction:
- **Hot:** existing DynamoDB Standard table.
- **Warm:** separate DynamoDB Standard-IA table. DynamoDB table class applies to the whole table, not individual items.
- **Cold:** S3 Glacier storage classes with asynchronous retrieval where required.

| Batch | Work | Status |
|---|---|---|
| 4.1 | Lifecycle evaluator: trusted activity, MCS approval, legal hold, retention expiry and raw-document exclusion | IMPLEMENTED |
| 4.2 | Record activity tracking, complete Query-only inventory and verified suspended-tenant activity backfill | IMPLEMENTED |
| 4.3 | MCS lifecycle policy resolver and two-person policy approval domain module | IMPLEMENTED — private MCS lifecycle-policy submission/approval routes, distinct scopes, two-person approval and transactional policy audit; deployment remains pending |
| 4.4 | Durable lifecycle operation ledger and resumable copy/verify/commit orchestration | IMPLEMENTED and tested |
| 4.5 | S3 Glacier object adapter: hashed object references, SSE-KMS, checksums, metadata verification and restore request/status helpers | IMPLEMENTED as adapter; bucket/KMS/IAM configuration not provisioned or verified |
| 4.6 | DynamoDB source transition adapter, atomic source marker/archive-manifest and guarded cleanup | IMPLEMENTED — source cleanup requires verified destination/manifest, live lease, suspended tenant and a metadata-only preflight through the customer archive-read repository that resolves the exact pending pointer/manifest pair. Preflight mismatch or provider failure prevents the cleanup transaction. It does not read S3 objects or trigger Glacier retrieval; resumable SOURCE_RETAINED state remains when the gate is off |
| 4.7 | Durable restore ledger, tenant-authorized restore API/status endpoint and standalone leased restore worker | IMPLEMENTED; CI verified |
| 4.8 | Warm DynamoDB Standard-IA repository, movement adapter and reconciliation | IMPLEMENTED — atomic hot→warm pointer move, verified GET/list read-through and warm→hot rehydration; AWS inspection confirms no warm table exists; Standard-IA table/IaC and AWS qualification pending |
| 4.9 | Archive-aware GET/list routing and customer-visible restored-record read path | IMPLEMENTED — HOT/WARM/ARCHIVE_PENDING/ARCHIVED projections; Instant Retrieval direct reads; Flexible/Deep Archive returns explicit restore_required until available |
| 4.10 | Safe warm/cold rehydration, version conflict handling and temporary restored-copy expiry/cleanup worker | WARM AND COLD REHYDRATION IMPLEMENTED with digest/version/tenant checks and transactional manifest update; bounded MCS-inventory restore-expiry ledger worker implemented (S3 temporary copies expire under Glacier restore window); scheduler/inventory remains |
| 4.11 | Retrieval tier/cost estimate and customer disclosure before any billable retrieval | PARTIAL — itemized estimator implemented to consume an MCS-approved time-bounded rate card; no production rate card has been approved or supplied, and customer quote endpoint, acknowledgement and billing integration remain unimplemented |
| 4.12 | Enable source payload cleanup only after archive reads, rehydration, restore expiry and recovery tests pass | GUARDED CLEANUP IMPLEMENTED; `MIS_ARCHIVE_READS_ENABLED` remains off. AWS inspection found no MIS archive bucket/KMS or warm table; production opt-in remains gated on provisioning approval, scheduled expiry inventory, AWS integration, failure recovery and customer cost disclosure |

**Critical safety state:** cold cleanup is controlled by `MIS_ARCHIVE_READS_ENABLED=true` in the separate transition worker. Before the source-delete transaction, the worker now also performs a metadata-only `verifyPendingArchivePointer` check through the customer archive repository; this validates tenant/identity/record/version/transition/ref/digest/storage-class linkage against the pending manifest without issuing an S3 object read or Glacier restore. The final DynamoDB transaction independently conditions both source and manifest updates on the exact archive reference and storage class, closing a verify-to-commit pointer substitution window. The durable transition coordinator now has failure-injection tests for two earlier crash boundaries: destination object write succeeds but its response is lost (retry reuses the deterministic transition key and verifies the existing object), and the source/manifest marker transaction commits but its response is lost (retry observes the transitioned source and proceeds without repeating the marker transaction). Both tests assert that source cleanup is not reached before recovery resumes. Failure-injection coverage now models a committed cleanup transaction whose response is lost: the first invocation reports the transport failure, and a retry observes the ARCHIVED source/manifest and returns DELETED without repeating the transaction. Rehydration is explicitly rejected while the pointer remains ARCHIVE_PENDING_CLEANUP, before any archive payload read or DynamoDB write.  Restore-worker availability publication is also bound transactionally to the exact archived source pointer (transition ID, archive reference, digest and storage class) and matching manifest. It rejects a source that is not fully `ARCHIVED`, rejects pending-cleanup manifests, and will not shorten an already-published restore window if a stale worker finishes late. The expiry ledger now reconciles a committed `AVAILABLE`→`EXPIRED` update whose DynamoDB response is lost by strongly reading the operation; retries report the durable `EXPIRED` state idempotently. The conditional update remains deadline-bound (`availableUntil <= now`), so early expiry attempts do not alter the ledger. Regression coverage simulates response loss after commit.  Cold customer reads now revalidate the strongly consistent manifest after the S3 payload download and before releasing bytes: the archive pointer/version/digest/storage class must still match and the restore window must still be unexpired. This closes the read-started-before-expiry/download-finished-after-expiry race; regressions cover expiry and pointer replacement during download. Rehydration's final DynamoDB transaction now rechecks the exact source archive reference/storage class and matching manifest reference/storage class; for cold classes it also requires manifest state AVAILABLE and `restoreAvailableUntil >` the transaction-time epoch. This closes the race where a restore expires after the initial availability read but before rehydration commits; a failed condition returns CONFLICT and leaves the archive pointer intact. Transaction-cancel recovery also requires a consistent ARCHIVED source and matching ARCHIVED manifest (including version, transition, digest, archive reference and storage class); an archived source by itself is not proof that the multi-item cleanup transaction completed. Without the flag or archive-read adapter, source payload is retained and the durable operation remains SOURCE_COMMITTED (SOURCE_RETAINED), not COMPLETED. With the gate enabled, cleanup requires verified S3 destination/manifest, active lease and suspended tenant; it atomically removes only the data field and leaves an ARCHIVED pointer. Customer GET/list resolves that pointer through the archive manifest and S3 adapter; Flexible/Deep Archive requires an unexpired restore. The 2026-12-13 read-only AWS baseline confirms the hot table and its PITR/deletion protection, but no warm table, MIS archive bucket or MIS-specific KMS alias exists. Do not enable cleanup until dedicated resources/IAM are approved and deployed, the customer API archive read path is live, and restore-expiry/cost/recovery tests pass.

**Exit gate:** hot/warm/cold movement, restore and customer read behavior are end-to-end tested with crash recovery, integrity checks, version conflict handling and no data loss. No live Glacier retrievals until approved.

### Stage 5 — Retention, export, deletion and privacy governance
**Status: Not implemented as an end-to-end customer workflow.**

| Batch | Work | Status |
|---|---|---|
| 5.1 | Record/tenant retention classes, policy precedence, legal holds and expiry semantics | PARTIAL — lifecycle policy metadata exists; full retention execution remains |
| 5.2 | Scheduled retention enforcement and auditable expiry decisions | NOT IMPLEMENTED |
| 5.3 | Tenant export with pagination, encryption, integrity manifest, resumability and audit | NOT IMPLEMENTED |
| 5.4 | Tenant deletion state machine across hot, warm, cold, usage, manifests and backups | NOT IMPLEMENTED |
| 5.5 | Grace/cancellation rules, legal hold exceptions and backup/replica treatment | NOT IMPLEMENTED |
| 5.6 | Evidence reports, partial-failure recovery and deletion verification | NOT IMPLEMENTED |
| 5.7 | Separate raw identity-document storage architecture, if required | SEPARATE APPROVAL REQUIRED; excluded from current MIS table |

**Exit gate:** tested export and deletion across every tier and operational copy, with legal-hold protection and verifiable completion evidence.

### Stage 6 — Production infrastructure, security and operations
**Status: Design guidance exists; production environment has not been independently verified.**

| Batch | Work | Status |
|---|---|---|
| 6.1 | Reconcile DynamoDB table/settings and import reviewed IaC | HOT TABLE VERIFIED READ-ONLY — ACTIVE, eu-north-1, PK/SK String, PAY_PER_REQUEST, STANDARD, deletion protection on, PITR enabled 35 days, TTL disabled, 0 items; IaC import and real integration qualification pending |
| 6.2 | Dedicated workload identity, least-privilege IAM, KMS, TLS and key rotation | NOT STARTED — DescribeTable returned no explicit SSEDescription and no MIS-specific KMS alias was found; dedicated CMK/workload IAM and policy review required before production |
| 6.3 | S3 bucket policy, versioning/retention, KMS policy, logging and Glacier controls | NOT STARTED — no MIS archive bucket or MIS-specific KMS alias found; do not reuse the MTS production artifact bucket |
| 6.4 | API hosting, private networking, gateway/WAF, distributed rate limiting and health/readiness | NOT STARTED |
| 6.5 | Central logs, audit retention, metrics, alerts, cost budgets and abuse monitoring | PARTIAL — allowlisted DynamoDB Stream consumer and authenticated HTTPS MCS sink adapters implemented; stream enablement, encrypted SQS failure destination, endpoint/secret, alarms, reconciliation and operational ownership not deployed or qualified |
| 6.6 | PITR/backup, restore drills, RTO/RPO, disaster recovery and incident runbooks | PARTIAL — hot table PITR enabled with 35-day window and deletion protection enabled; restore drills, RTO/RPO, cross-tier backup and DR qualification pending |
| 6.7 | SAST, dependency/secret/container scanning, SBOM/provenance, DAST and penetration test | PARTIAL — CI typecheck/build/test exists; security pipeline and independent testing pending |
| 6.8 | Load, failure injection, throttling, resilience and cost qualification | NOT STARTED |

**Exit gate:** approved IaC and threat model, verified cloud configuration, tested recovery, operational ownership and independent security sign-off. No AWS changes without explicit approval.

### Stage 7 — SDKs, developer experience and commercial readiness
**Status: Documentation/API foundation only.**

| Batch | Work | Status |
|---|---|---|
| 7.1 | Freeze versioned API, error, pagination, idempotency and lifecycle contracts | PARTIAL — OpenAPI exists; conformance and response replay remain |
| 7.2 | Supported server-side SDKs and sample integrations | NOT IMPLEMENTED |
| 7.3 | Sandbox tenant and synthetic test data workflow | NOT IMPLEMENTED |
| 7.4 | Customer usage, support, export and retention controls | NOT IMPLEMENTED |
| 7.5 | Pricing, allowances, overages, residency options, SLA/SLO and support commitments | NOT APPROVED |
| 7.6 | Privacy/security pack, data processing terms, subprocessor list and service documentation | NOT IMPLEMENTED |
| 7.7 | External customer acceptance and provider conformance tests | NOT IMPLEMENTED |

**Exit gate:** an external organisation can onboard, integrate, operate, monitor, export and obtain support through documented supported workflows.

### Stage 8 — Pilot and controlled launch
**Status: Not started.**

| Batch | Work | Status |
|---|---|---|
| 8.1 | Internal pilot using synthetic/non-production data | NOT STARTED |
| 8.2 | Production-readiness review, named on-call owner and rollback plan | NOT STARTED |
| 8.3 | Approve launch region, tenant limits, service plan and operational budgets | NOT STARTED |
| 8.4 | Limited customer cohort with security, isolation, latency, availability and cost monitoring | NOT STARTED |
| 8.5 | Expand only after pilot exit criteria and explicit launch approval | NOT STARTED |

**Exit gate:** explicit launch approval, no unresolved critical/high security findings, passing recovery exercises and operational metrics within approved limits.

## 5. Immediate execution queue — Programme 1 only

Only work on the next incomplete batch in Programme 1, in this order:

1. **Stage 0:** docs/PR reconciliation is complete; canonical workspace acceptance still depends on PR #5 → PR #6 merge sequence and explicit approval.
2. **Stage 1:** DynamoDB Local and JWT/JWKS tests are passing. Complete OpenAPI/server conformance and distributed throttling design; real AWS writes/integration tests require explicit approval.
3. **Stage 2:** PR #7 supplies approved-review provisioning, PR #8 documents the criteria register/support handoff, and PR #9 supplies the audit stream consumer and HTTPS sink adapters. MCS must ratify actual eligibility/plan criteria, assign named support/on-call owners, approve the audit sink contract and provision/qualify Streams plus a durable failure destination and private listener. DII/MAS issuer ownership ADR approval and non-production conformance remain required.
4. **Stage 3:** admitted-write interruption recovery is covered by API regression tests; decide the privacy/retention contract for historical exact response replay; connect an approved usage sink and MCS tenant inventory; the private scheduler invocation route, disabled-by-default runtime composition, durable per-tenant checkpoints, lease recovery and fairness are implemented. PR #12 exact-head CI passed on current head `87fb4f438022ef808f42c3e9632cdff9ff97d942` (run `49325220442`), including scheduler recovery, restore expiry, archive source-cleanup guard and archive-pointer preflight failure tests. Remaining: MCS deployment wiring/private networking and workload identity, real endpoint credentials, execution cadence/global concurrency, alert thresholds/destination, acknowledgement/replay/retention policy and on-call routing. Surface explicit drift status to MCS operators (implemented); complete operator dashboards. Private operator routes for usage reconciliation, audited dead-letter replay and read-only tenant usage reporting are implemented.
5. **Stage 4:** prepare dedicated warm table, S3 archive bucket and KMS key through reviewed IaC after approval; add restore-expiry cleanup, retrieval cost/disclosure, failure-injection and real AWS integration. Keep `MIS_ARCHIVE_READS_ENABLED` off until the customer read path and recovery are qualified.\n\nMCS operational approval evidence and remaining runtime decisions are tracked in [MCS Operations Approval and Integration Contract](docs/MCS-OPERATIONS-APPROVAL-AND-INTEGRATION.md).

Do not start later-stage commercial or launch tasks while an earlier stage has unresolved safety dependencies.

## 6. Current implementation inventory

Implemented code families on PR #6:
- Customer API/auth/domain: `api-server.ts`, `auth.ts`, `identity-record-service.ts`, `validation.ts`, `types.ts`.
- DynamoDB hot store and tenant control plane: `dynamodb-identity-record-repository.ts`, `tenant-control-plane.ts`.
- Usage/quota/reconciliation: `usage-metering.ts`, `usage-outbox.ts` (sanitized sink and audited replay), `http-usage-event-sink.ts`, `usage-reconciliation.ts`, `distributed-rate-limit.ts`, `storage-reconciliation.ts`.
- Archive pricing: `archive-retrieval-quote.ts` (MCS-approved rate-card estimate only; no billing).
- Lifecycle policy/activity/inventory: `storage-lifecycle.ts`, `record-activity.ts`, `storage-lifecycle-inventory.ts`, `storage-activity-backfill.ts`, `lifecycle-policy-resolver.ts`, `lifecycle-policy-control-plane.ts`.
- Durable transition/archive: `lifecycle-operation-ledger.ts`, `storage-transition.ts`, `dynamodb-storage-transition.ts`, `dynamodb-archived-record.ts`, `dynamodb-warm-storage.ts`, `s3-glacier-archive-store.ts`, `storage-archive-manifest.ts`.
- Restore: `storage-restore-ledger.ts`, `storage-restore-service.ts`, `storage-restore-worker.ts`, `storage-restore-expiry-worker.ts`.
- MCS onboarding/audit: `internal-control-plane-server.ts`, `organisation-review-control-plane.ts`, `mcs-audit-stream-forwarder.ts`, `http-mcs-audit-sink.ts`, DII machine identity contract, tenant onboarding runbook, organisation eligibility/support handoff and MCS audit stream forwarding documents.
- API contract, Dockerfile, environment example, CI workflow and docs are present.

The above is repository implementation, not a claim of live infrastructure. No production AWS setup, warm table, MIS archive bucket, dedicated KMS key, IAM role, scheduler or approved downstream endpoint has been provisioned. Generic sink/worker adapters and rate-card estimator are code-only; no paid retrieval or deployment has been performed.

## 7. Completion and change-control rules

A batch is DONE only when:
1. The code is in the canonical MIS workspace.
2. Tests cover normal, failure, concurrency and relevant security boundaries.
3. CI passes on the exact current PR head.
4. Docs and OpenAPI describe actual behavior.
5. Dependencies, operator actions and AWS permissions are documented.
6. The batch exit evidence is recorded here.

A CI pass is not AWS integration proof. A domain module is not an operational workflow. An adapter is not provisioned infrastructure. A restore operation marked AVAILABLE is not customer-safe until GET/list can serve the restored data. A PR being open is not a merge. Merging, provisioning, paid retrieval and production deployment are separate approvals.

When continuing work, first check the current PR head, latest CI, existing code/tests and this roadmap. Do not recreate an existing completed batch. If a dependency is blocked, state the exact blocker and continue only with the next independent batch that does not bypass it.
