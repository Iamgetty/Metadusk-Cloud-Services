# MIS source layout

- `types.ts` — domain and repository contracts.
- `validation.ts` — opaque identifier and prohibited-secret validation.
- `identity-record-service.ts` — tenant-scoped record use cases.
- `distributed-rate-limit.ts` — DynamoDB-backed, tenant-wide fixed-window request limiter shared across API instances; reuses one tenant counter item and does not require TTL.
- `auth.ts` — separate customer and MCS JWT/JWKS verification boundaries.
- `internal-control-plane-server.ts` — separately constructed MCS-only tenant administration HTTP listener; never mount on the customer API listener.
- `api-server.ts` — customer HTTPS API routes, request parsing, metering, audit events and error mapping.
- `dynamodb-identity-record-repository.ts` — conditional hot-store persistence, quota transactions and safe customer projection.
- `tenant-control-plane.ts` — internal tenant metadata lifecycle domain, transactional audit events and DynamoDB adapter.
- `lifecycle-policy-control-plane.ts` — private MCS policy submission and two-person approval, exposed only through the internal control-plane listener.
- `create-repository.ts` — AWS SDK repository, worker and explicit internal control-plane server factories.
- `usage-metering.ts`, `usage-outbox.ts`, `usage-reconciliation.ts`, `http-usage-event-sink.ts` — atomic admission, sanitized delivery, audited dead-letter replay and suspended-tenant monthly counter reconciliation.
- `internal-control-plane-server.ts` — private MCS-only tenant, lifecycle-policy, usage reconciliation and dead-letter replay endpoints.
- `storage-lifecycle.ts`, `record-activity.ts`, `storage-lifecycle-inventory.ts`, `storage-activity-backfill.ts` — lifecycle policy, trusted activity, candidate inventory and verified baseline backfill.
- `lifecycle-policy-resolver.ts`, `lifecycle-policy-control-plane.ts` — MCS lifecycle policy metadata and two-person approval domain modules.
- `lifecycle-operation-ledger.ts`, `storage-transition.ts`, `dynamodb-storage-transition.ts` — durable transition state and source/destination orchestration.
- `s3-glacier-archive-store.ts`, `storage-archive-manifest.ts`, `dynamodb-archived-record.ts` — cold archive adapter, manifest repository, archive-aware reads and cold rehydration.
- `dynamodb-warm-storage.ts` — atomic hot/warm movement and warm-to-hot rehydration.
- `storage-restore-ledger.ts`, `storage-restore-service.ts`, `storage-restore-worker.ts` — tenant-authorized restore API domain, durable restore state and standalone worker execution logic.
- `create-repository.ts` — AWS SDK repository/worker factories using the default credential chain.

## Trust boundary

Only the HTTP authentication layer may construct `AuthenticatedTenantContext`, from a validated machine credential. Never derive it from request body, query parameters or an untrusted tenant header. Internal MCS contexts are derived from a separately verified MCS JWT (dedicated JWKS, issuer and audience) and must never be accepted from request bodies. The internal control-plane listener is a separate server and must run only behind private networking.

## Runtime and lifecycle boundaries

The API process does not start lifecycle, usage-outbox or restore workers. Factories and worker logic exist, but production scheduling, worker deployment, approved downstream sinks and operator workflows remain separate work. Customer GET/list now resolves WARM and ARCHIVED pointers; Glacier Flexible/Deep Archive reads require an unexpired restore window. Warm and cold records rehydrate to hot before update/delete.

Cold source payload cleanup is gated by `MIS_ARCHIVE_READS_ENABLED=true` in the lifecycle transition worker. Without that flag, cleanup returns SOURCE_RETAINED and the durable lifecycle operation remains resumable at SOURCE_COMMITTED. Do not bypass this gate or delete source payloads manually.
