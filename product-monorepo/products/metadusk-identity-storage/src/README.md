# MIS source layout

- `types.ts` — domain and repository contracts.
- `validation.ts` — opaque identifier and prohibited-secret validation.
- `identity-record-service.ts` — tenant-scoped record use cases.
- `auth.ts` — separate customer and MCS JWT/JWKS verification boundaries.
- `internal-control-plane-server.ts` — separately constructed MCS-only tenant administration HTTP listener; never mount on the customer API listener.
- `api-server.ts` — customer HTTPS API routes, request parsing, metering, audit events and error mapping.
- `dynamodb-identity-record-repository.ts` — conditional hot-store persistence, quota transactions and safe customer projection.
- `tenant-control-plane.ts` — internal tenant metadata lifecycle domain and DynamoDB adapter.
- `create-repository.ts` — AWS SDK repository, worker and explicit internal control-plane server factories.
- `usage-metering.ts`, `usage-outbox.ts` — atomic admission/quota primitives and a separately invoked outbox worker primitive.
- `storage-lifecycle.ts`, `record-activity.ts`, `storage-lifecycle-inventory.ts`, `storage-activity-backfill.ts` — lifecycle policy, trusted activity, candidate inventory and verified baseline backfill.
- `lifecycle-policy-resolver.ts`, `lifecycle-policy-control-plane.ts` — MCS lifecycle policy metadata and two-person approval domain modules.
- `lifecycle-operation-ledger.ts`, `storage-transition.ts`, `dynamodb-storage-transition.ts` — durable transition state and source/destination orchestration.
- `s3-glacier-archive-store.ts`, `storage-archive-manifest.ts` — cold archive adapter and manifest repository.
- `storage-restore-ledger.ts`, `storage-restore-service.ts`, `storage-restore-worker.ts` — tenant-authorized restore API domain, durable restore state and standalone worker execution logic.
- `create-repository.ts` — AWS SDK repository/worker factories using the default credential chain.

## Trust boundary

Only the HTTP authentication layer may construct `AuthenticatedTenantContext`, from a validated machine credential. Never derive it from request body, query parameters or an untrusted tenant header. Internal MCS contexts are derived from a separately verified MCS JWT (dedicated JWKS, issuer and audience) and must never be accepted from request bodies. The internal control-plane listener is a separate server and must run only behind private networking.

## Runtime and lifecycle boundaries

The API process does not start lifecycle, usage-outbox or restore workers. Factories and worker logic exist, but production scheduling, worker deployment, approved downstream sinks and operator workflows remain separate work. The restore worker currently verifies an archive and marks the temporary archive copy available while confirming the retained hot source still exists; it does not rehydrate or route customer GET/list to S3.

Source payload cleanup is intentionally blocked until archive-aware reads and safe rehydration are implemented and tested. Do not bypass `ArchivePayloadCleanupBlockedError` or delete source payloads manually.
