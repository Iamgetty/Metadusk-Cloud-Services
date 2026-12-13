# MIS API Operations

## Runtime requirements

- Node.js 24 or the supplied container image.
- Dedicated workload identity with short-lived AWS credentials from the AWS SDK default credential chain.
- DynamoDB hot table configured through `MIS_IDENTITY_RECORDS_TABLE`.
- Approved machine-to-machine identity issuer exposing JWKS over HTTPS.
- For warm/cold reads, configure the corresponding warm table and archive bucket/KMS settings.

## Environment configuration

| Variable | Purpose |
|---|---|
| `MIS_IDENTITY_RECORDS_TABLE` | Exact DynamoDB hot table name |
| `AWS_REGION` | AWS region, initially `eu-north-1` |
| `MIS_JWKS_URL` | HTTPS customer-token JWKS endpoint |
| `MIS_JWT_ISSUER` | Exact expected customer JWT issuer |
| `MIS_JWT_AUDIENCE` | Expected customer API audience |
| `PORT` | Customer API listen port, default 8080 |
| `MIS_API_AUTOSTART` | Set to `true` for customer API process entrypoint |
| `MIS_WARM_IDENTITY_RECORDS_TABLE` | Optional separate DynamoDB Standard-IA warm table |
| `MIS_ARCHIVE_BUCKET` | Private S3 archive bucket |
| `MIS_ARCHIVE_KMS_KEY_ID` | KMS key used for archive SSE-KMS |
| `MIS_MCS_JWKS_URL` | Separate HTTPS JWKS endpoint for MCS operator/workload tokens |
| `MIS_MCS_JWT_ISSUER` | Exact expected MCS token issuer |
| `MIS_MCS_JWT_AUDIENCE` | Dedicated MCS control-plane audience |
| `MIS_ARCHIVE_READS_ENABLED` | Set to `true` only in lifecycle transition workers after the customer API archive read path is deployed; otherwise source payload cleanup remains deferred |
| `MIS_USAGE_SINK_URL` | Approved MCS usage-event HTTPS endpoint for the standalone outbox worker |
| `MIS_USAGE_SINK_TOKEN` | Runtime-injected MCS usage sink bearer secret; never commit to source control |

Do not place AWS access keys, signing private keys, client secrets or production tokens in environment files, container images or source control. Use workload roles and managed identity/secret providers.

## Customer JWT contract

The customer API accepts signed bearer JWTs verified against the configured remote JWKS. It restricts accepted algorithms to RS256 and ES256 and validates signature, issuer and audience. Required claims:
- `sub`: registered client application subject.
- `tenant_id`: opaque tenant identifier bound by the trusted issuer.
- `scope` or `scp`: one or more of `mis.records.read`, `mis.records.write`.

Tenant identity is never accepted from a body, query parameter or client-controlled header. See [DII Machine Identity Integration Contract](DII-MACHINE-IDENTITY-INTEGRATION.md).

## Customer API run

```sh
npm install
npm run typecheck
npm test
npm run build
cp .env.example .env
# Configure issuer settings and AWS workload identity securely.
npm start
```

## Container

```sh
docker build -t metadusk-mis-api .
docker run --rm -p 8080:8080 --env-file .env metadusk-mis-api
```

Production deployments should inject configuration from the platform's secret/configuration manager and attach a dedicated workload role. Do not bake `.env` into the image.

## Customer API behavior

- Updates/deletes require `If-Match` with the current integer record version.
- Customer-safe `storageStatus` values are HOT, WARM, ARCHIVED and ARCHIVE_PENDING.
- WARM records are read through the warm table and rehydrated to hot before update/delete.
- Glacier Instant Retrieval records can be read directly after archival.
- Glacier Flexible/Deep Archive records require an unexpired restore window. GET/list and mutation return HTTP 409 `restore_required` until available.
- A list page containing an unavailable cold record returns `restore_required`; the API does not silently omit records or return empty placeholders.
- Internal archive references, digests, DynamoDB keys and AWS identifiers are never returned.

## Separate MCS tenant control plane

The internal server is created with `createInternalControlPlaneServer()` and is not auto-started by the customer API entrypoint. It provides:
- `POST /internal/v1/tenants`
- `GET /internal/v1/tenants/{tenantId}`
- `PATCH /internal/v1/tenants/{tenantId}/status`
- `GET /internal/v1/tenants/{tenantId}/audit?limit=25`
- `POST /internal/v1/tenants/{tenantId}/usage/reconcile` — body `{ "month": "YYYY-MM", "apply": false }`; apply requires suspended tenant and `mcs.mis.usage.reconcile`.
- `POST /internal/v1/tenants/{tenantId}/usage-events/{eventId}/replay` — requires `mcs.mis.usage.deadletter.replay`; returns 202 when replay is queued, 409 when event is not dead-lettered.
- `POST /internal/v1/tenants/{tenantId}/identities/{identityId}/records/{recordId}/lifecycle-policy`
- `POST /internal/v1/tenants/{tenantId}/identities/{identityId}/records/{recordId}/lifecycle-policy/approve`

It uses a separate MCS JWT verifier. Tenant management requires `mcs.mis.tenants.manage`; activation additionally requires `mcs.mis.tenants.approve` and an approver different from the creator. Tenant metadata changes and versioned audit events are committed in one DynamoDB transaction. Lifecycle policy submission/approval uses `mcs.mis.lifecycle.policies.manage` and `mcs.mis.lifecycle.policies.approve`, with two-person approval and transactional policy audit records. Run it as a separate service behind private networking; never bind it to the public customer listener. See [Tenant Control Plane](TENANT-CONTROL-PLANE.md) and [Tenant Onboarding Runbook](TENANT-ONBOARDING-RUNBOOK.md).

## Worker boundaries

The customer API process does not start lifecycle, usage-outbox or restore workers. Explicit factories exist for:
- Lifecycle transition worker. It may remove a cold source payload only when `MIS_ARCHIVE_READS_ENABLED=true`, the archive read/rehydration adapter is configured, destination and manifest are verified, the lease is valid and the tenant remains suspended. Otherwise it returns SOURCE_RETAINED and the durable operation remains resumable at SOURCE_COMMITTED.
- Glacier restore worker. It claims durable leases, requests/polls retrieval, verifies restored content and updates manifest/ledger. It is not auto-started.
- Usage outbox runner. `createMcsUsageOutboxRunner()` builds the HTTPS sink adapter from runtime-injected configuration. MCS must still supply a verified tenant inventory and approved endpoint; delivery is at-least-once and deduplicated by `(tenantId,eventId)`.
- Restore expiry worker. `createStorageRestoreExpiryWorker()` marks expired restore ledger entries using a bounded, MCS-verified inventory. S3's temporary restored copy expires under the requested restore window; MIS reads independently enforce the expiry timestamp.
- Usage dead-letter replay. `createUsageDeadLetterReplayService()` requires `mcs.mis.usage.deadletter.replay`; each replay resets the bounded attempt counter and writes an audit record atomically.
- Monthly usage reconciliation. `createUsageReconciliationService()` requires `mcs.mis.usage.reconcile`; preview/apply requires a SUSPENDED tenant and apply writes a durable audit record atomically.
- Archive retrieval quote calculation. `quoteArchiveRestore()` accepts an MCS-approved, currently effective rate card and returns an itemized estimate only. No production rate card, customer quote endpoint or payment action is configured.

No scheduler, sink, queue, Lambda, production worker or AWS resource is created by the repository code.

## Operational notes and limitations

- `/healthz` is an unauthenticated liveness endpoint and does not prove DynamoDB readiness.
- A bounded pre-auth process-local IP guard is retained as a local abuse filter. After JWT validation, a DynamoDB-backed tenant-wide fixed-window limiter enforces 120 requests per 60 seconds across API instances. The tenant counter is a single reused item and does not require TTL. The distributed limiter is wired into the API runtime and fails closed if its table is unavailable.
- Audit events are structured JSON on stdout; production log collection must forward and retain them with access controls and retention.
- Retrieval cost estimation/disclosure, production worker scheduling, real AWS integration, security review and disaster-recovery qualification remain outstanding. Restore expiry ledger cleanup is implemented but requires an MCS scheduler and trusted inventory.
- CI runs a DynamoDB Local integration suite for hot CRUD, metering, distributed rate limiting, monthly usage reconciliation, warm movement, read-through and rehydration. It is not proof of real AWS service configuration or production readiness.


## Write-request idempotency

For record create, update and delete requests, send a stable `x-request-id` header (12–80 URL-safe characters) and reuse it only when retrying the exact same request. MIS fingerprints the method, path, `If-Match` precondition and canonical JSON body. The idempotency result marker is committed atomically with the record mutation and storage-byte accounting.

- Same tenant, request ID, operation and fingerprint: MIS returns the committed resource/version result, or repeats the successful `204` delete response without applying the mutation again.
- Same tenant and request ID with a different operation or fingerprint: MIS returns `409 idempotency_conflict`.
- If the resource has since advanced beyond the version recorded for the original write, MIS returns `409 idempotency_result_unavailable`; it does not return a newer resource as if it were the original response.

The durable marker stores resource and version references only, not a duplicate identity payload. Exact historical response replay after later record changes remains subject to a separate privacy, retention and version-history decision. Keep request IDs unique per tenant and do not treat them as authentication credentials.
