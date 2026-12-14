# MIS Usage Metering and Quotas

## Request accounting contract

MIS counts **admitted API requests**, not only successful record operations. A request is admitted after bearer authentication, route matching and required request framing have passed, immediately before its record operation is invoked. An admitted request consumes one unit even if the subsequent record operation fails (for example, because a record does not exist or an optimistic version is stale). Health checks, unauthenticated requests, unmatched routes, unsupported methods and requests rejected by the in-process IP limiter are not admitted.

The client should send a stable `X-Request-ID` for retries. MIS persists that ID as the tenant-scoped idempotency key. A repeat with the same tenant, ID, operation, fingerprint and UTC month is not counted again. Safe reads (`record.read`, `record.list`, `record.restore.status`) are executed again and return the current read result; duplicate mutations and restore requests return `409 request_already_admitted`. A reused ID for another operation/month or with a different fingerprint is rejected as an idempotency conflict. MIS does not yet persist/replay the original HTTP response, so clients should retrieve current resource state after this response rather than blindly retrying a mutation with a new ID.

## Atomic admission and durable outbox

Each admission is one DynamoDB `TransactWriteItems` operation against the existing MIS table:

1. Conditionally put `USAGE_EVENT#<request-id>` with `deliveryStatus=PENDING`, operation, tenant, UTC month and admission timestamp.
2. Condition-check tenant metadata is still `ACTIVE`, at the version read for admission, and its monthly request limit has not changed.
3. Atomically increment `USAGE#YYYY-MM`, conditioned on the current count being below the configured monthly limit (or no limit being configured).

The event and counter either both commit or neither commits. Concurrent requests cannot oversubscribe a configured monthly limit. A retry with the same request ID cannot increment the counter twice. If the usage store is unavailable, the API fails closed and does not invoke the record operation. This replaces the previous best-effort post-operation metering path and removes its silent usage-gap failure mode.

The monthly limit is configured by MCS in tenant metadata as `monthlyRequestLimit`; null means unlimited. It is not customer-controlled. Existing tenant metadata without this attribute is treated as unlimited for compatibility until MCS explicitly assigns a limit. The month boundary is UTC and is derived from the admission timestamp.

The persisted `PENDING` usage event is the durable outbox/ledger record. The monthly aggregate is updated in the same transaction, so the core quota count does not depend on a separate asynchronous worker. A leased at-least-once worker primitive is implemented in `src/usage-outbox.ts`. It queries each tenant's event partition, claims due events with conditional leases, increments delivery attempts, marks successful deliveries `DELIVERED`, and releases failed deliveries with bounded exponential retry delay. An expired `PROCESSING` lease can be reclaimed after a worker crash. Failed deliveries use exponential retry delay and move to terminal `DEAD_LETTER` after the configured maximum attempts (default 12). An MCS operator with `mcs.mis.usage.deadletter.replay` may explicitly replay a dead-letter event; the event is reset to PENDING with attempts reset and an audit item is written in the same DynamoDB transaction. The worker deliberately accepts an injected sink; the generic HTTPS adapter exists, but no approved downstream endpoint or scheduler is configured. Every sink MUST deduplicate by the composite `(tenantId,eventId)`, because a crash after sink acceptance but before the `DELIVERED` update can cause redelivery. The worker never increments the monthly admission counter.

## Usage keys

- Monthly admitted request count: `PK=TENANT#<tenant-id>`, `SK=USAGE#YYYY-MM`.
- Current stored record payload bytes: `PK=TENANT#<tenant-id>`, `SK=USAGE#STORAGE`.
- Durable usage/outbox event: `PK=TENANT#<tenant-id>`, `SK=USAGE_EVENT#<request-id>`.

Internal usage events contain tenant ID, operation name, timestamp, request ID, UTC month, delivery status, storage byte delta and an internal SHA-256 request fingerprint used only for idempotency conflict detection. The downstream sink receives a deliberately smaller projection: tenant ID, event ID, operation, timestamp, UTC month and storage byte delta. The request fingerprint, worker attempts/leases, identity record payloads, document contents, email addresses, phone numbers, government identifiers, tokens and credentials are never sent to the sink.

## Storage accounting and quotas

Storage-byte accounting is independent from request counting. Record create, update and delete use DynamoDB transactions that couple the record mutation with the storage-byte aggregate. Each transaction condition-checks the tenant metadata version, ACTIVE lifecycle state and configured storage limit. Positive storage deltas are admitted only when the resulting aggregate remains within the configured limit; updates account for the difference between old and new payload sizes; deletes release the exact stored payload bytes. Concurrent writes cannot both consume the same remaining capacity.

A tenant with no configured storage limit has no storage cap. Tenant provisioning accepts an explicit `storageLimitBytes` value or null. New tenants begin with no records and therefore a zero storage aggregate. Before activating any tenant that already has records, MCS must reconcile the existing record payload bytes and initialize `USAGE#STORAGE`. Existing tenants without verified aggregate initialization must not be activated for writes.

## Reconciliation

An internal reconciliation service is implemented in `src/storage-reconciliation.ts`. It rebuilds `USAGE#STORAGE` from record payloads using partition-key `Query` operations only; it never uses a table Scan or requires a new index.

Safety requirements:
1. MCS supplies the complete identity ID inventory for the tenant and explicitly attests that the inventory is verified. MIS cannot infer identities omitted from the supplied inventory.
2. The tenant must be `SUSPENDED`. Normal record writes require `ACTIVE`, so suspension prevents concurrent mutations while reconciliation runs.
3. The service reads the tenant metadata version before querying and condition-checks the same `SUSPENDED` status and version in the final transaction.
4. Dry-run mode (`apply: false`) calculates and returns the byte total without writing.
5. Apply mode conditionally replaces the aggregate only if the previous aggregate value is unchanged. A conflict stops the operation; it must be retried from a fresh dry run.
6. MCS reviews the calculated record count and byte total before transitioning the tenant back to `ACTIVE`.

## Operations and current limitations

- Monitor transaction cancellation, throttling, admission failures, aggregate drift and negative-storage invariant failures.
- Reconcile the storage aggregate against record metadata periodically.
- Do not create new DynamoDB tables or indexes for this stage; the existing table's primary key supports these records.
- IAM requires `dynamodb:GetItem` and `dynamodb:TransactWriteItems` for request admission, plus `dynamodb:Query` and `dynamodb:UpdateItem` for the leased outbox worker, in addition to the record API actions. Scope permissions to the exact MIS table ARN.
- Write operations still do not persist/replay their original HTTP response. Duplicate write requests return `409 request_already_admitted`; safe read retries are re-executed without incrementing usage twice.
- The generic HTTPS sink adapter and audited dead-letter replay service are implemented. The replay operation is exposed through the private MCS control-plane listener. An approved endpoint/credential, scheduler/tenant-inventory source, stuck-event alerting and operational dashboards remain outstanding. The worker defaults to 12 attempts with a one-second exponential base capped at one hour; MCS must approve these defaults and define poison-event handling before production use.
- Request admission is now a hard quota boundary; commercial billing, invoice generation and payment collection are not implemented or approved.


## Monthly request-counter reconciliation

`UsageReconciliationService` compares a tenant's monthly `successfulRequests` counter with the count of durable `USAGE_EVENT#` items for that UTC month. It uses a tenant-partition Query with pagination (never a table Scan). Both preview and apply require the tenant to be SUSPENDED and the caller to have the MCS-only `mcs.mis.usage.reconcile` scope. Apply is a conditional transaction checking the exact tenant metadata version and expected old counter before replacing only `successfulRequests`; storage-byte accounting is not changed. A repeated reconciliation is idempotent. Applied reconciliations write an immutable tenant-scoped audit item in the same transaction as the counter repair. The service is exposed only through the private MCS control-plane listener at `POST /internal/v1/tenants/{tenantId}/usage/reconcile`; it is not part of the customer API. No scheduler is configured.


## MCS tenant usage reporting

The private MCS control plane exposes `GET /internal/v1/tenants/{tenantId}/usage?month=YYYY-MM` (month defaults to the current UTC month). It requires the dedicated `mcs.mis.usage.read` scope and returns an aggregate projection using strongly consistent per-item reads (not a transactional snapshot across all three items): tenant status, admitted request count, monthly request allowance/remaining amount, stored payload bytes, and storage allowance/remaining amount. Unlimited quotas are represented as `null` limits and `null` remaining values. The response contains no identity records, record contents or personal data. Successful report reads emit a `tenant.usage_read` MCS audit-forwarding event. This is a read-only operator reporting endpoint; it does not change counters, trigger reconciliation, or create billing events. Dashboarding, alert delivery and scheduled drift detection remain separate operational work.


## Usage drift signal contract

The private MCS monthly reconciliation response includes an explicit `status` of `IN_SYNC` or `DRIFT_DETECTED`, a `driftDetected` boolean and the signed difference between durable monthly usage events and the recorded request counter. A non-zero difference is an operator-attention signal; it is not a commercial billing adjustment and does not automatically repair the counter. Preview remains read-only. Repair still requires an explicit `apply: true`, a SUSPENDED tenant, the dedicated reconciliation scope and the existing conditional transaction.

Persisted monthly counters are validated as non-negative safe integers. Malformed values fail closed rather than being coerced. Event counting is paginated and rejects values outside the supported integer range.

This signal is currently returned synchronously to the authenticated MCS operator. It is not yet an outbound alert: no threshold policy, scheduler, notification destination, alert acknowledgement workflow or on-call routing has been approved or configured. MCS must approve those operational controls before automated alert delivery is added. The current audit-stream forwarding adapter handles durable reconciliation audit records; a drift-preview event is not persisted or forwarded automatically.


## Bounded usage-outbox pagination

Each outbox worker invocation now evaluates at most one DynamoDB Query page per tenant, with the configured batch size as the Query `Limit`. The repository returns the filtered events, DynamoDB's evaluated-item count and an opaque tenant-partition continuation key when more event records remain. The runner surfaces that continuation key as `nextCursor`; the trusted MCS scheduler/orchestrator must persist it per tenant and supply it to the next invocation. A cursor is rejected unless its partition key and sort-key prefix belong to that tenant's usage-event partition.

This bounds read work per invocation even when a tenant has a large history of already-delivered or not-yet-due events. A page may legitimately contain zero eligible events and still return a continuation cursor; the orchestrator must continue from that cursor rather than treating an empty filtered page as end-of-work. Cursor persistence, scheduler ownership, checkpoint recovery and fairness across tenants remain MCS operational integration responsibilities and must be qualified before production scheduling. No tenant discovery, table Scan, scheduler or external endpoint is introduced by this change.

## Durable MCS usage-outbox scheduling and recovery

`UsageOutboxScheduler` is an orchestration primitive, not an activated scheduler. It accepts only a verified MCS tenant inventory (1–100 unique tenant IDs), processes at most one bounded outbox page per selected tenant per invocation, and uses a durable checkpoint store in the existing MIS table. The checkpoint partition is separate from customer data: `PK=MIS#USAGE_OUTBOX`, with per-tenant `SK=TENANT#<tenant-id>` and one `SK=SCHEDULER#ROUND_ROBIN` scheduling pointer. No new table or index is required.

Each tenant checkpoint stores its continuation key and revision. Every tenant attempt uses a fresh, unique lease token, even when concurrent invocations share the same long-lived worker identity; conditional lease ownership prevents those invocations from treating one another as the same owner. The runner renews the tenant lease after the bounded query and before each event, and stops without advancing the cursor if renewal fails. The minimum scheduler lease is 65 seconds to exceed the maximum configured 60-second HTTPS sink timeout. Fairness-pointer persistence is correctness-critical and failures are surfaced rather than silently ignored. The scheduler advances the checkpoint only after `runTenant` has completed the whole page; if the run is interrupted or checkpoint persistence fails, the old cursor remains and the page is retried. Events already claimed have their own durable processing lease and can be reclaimed after expiry. This preserves at-least-once delivery; the sink must still deduplicate by `(tenantId,eventId)`.

The round-robin pointer and `maxTenantsPerRun` bound tenant work per invocation. Each invocation starts after the last tenant selected, preventing a fixed inventory order from starving later tenants when the scheduler has a time or work budget. A tenant failure is reported independently and does not prevent later tenants in the selected batch from running. Tenant inventory ownership, invocation frequency, worker identity, lease duration policy, concurrency limits and actual scheduler deployment remain MCS responsibilities.

The generic HTTPS sink remains disabled until MCS approves the exact HTTPS endpoint, authentication method, secret owner/rotation process, network egress policy, payload contract, idempotency retention and operational owner. No URL, credential, secret or destination is hardcoded or provisioned here.

Dead-letter replay is MCS-scope protected and transactionally audited. A read-only private route, `GET /internal/v1/tenants/{tenantId}/usage-events/dead-letters`, now lists bounded tenant-scoped dead-letter metadata under `mcs.mis.usage.deadletter.read`; it omits identity payloads, request fingerprints and raw error details. Automated alert thresholds, notification destination, named reviewer/on-call ownership, acknowledgement workflow and retention policy still require MCS approval. Do not replay automatically or treat a dead-letter count as proof that the downstream endpoint is healthy.


### Authenticated MCS scheduler invocation boundary

The production orchestration entry point is `UsageOutboxScheduler.runOnceForMcs()`. It requires an `McsOperatorContext` with the dedicated `mcs.mis.usage.scheduler.invoke` scope before it calls the injected `UsageTenantInventoryProvider`. The MCS HTTP/worker adapter must derive the operator context from a verified MCS bearer token using the separate MCS JWT verifier and `authenticateMcsBearer()`; customer JWTs are not accepted as MCS workload identity.

The provider returns only eligible tenant IDs from an MCS-controlled inventory source. MIS validates tenant ID format, uniqueness and the 1–100 inventory bound before scheduling. The provider is an injected boundary; the actual MCS inventory endpoint/source, workload identity/JWKS configuration and scheduler runtime are not yet configured. The lower-level `runOnce()` is an internal scheduling primitive and must not be exposed to untrusted callers. A caller-supplied `verified: true` field is not proof of authentication.

The scheduler entry-point tests verify that the inventory provider is not called without the dedicated scope and that an authorised MCS context is passed to the provider. This does not replace integration testing against the real MCS identity issuer and tenant-inventory service.
