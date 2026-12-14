# MIS Usage Event Sink Contract

**Owner:** Metadusk Cloud Services (MCS).  
**Accountable system owner:** MCS system owner.  
**Producer:** MIS usage outbox worker.  
**Status:** generic HTTPS adapter and fail-closed configuration parser implemented; no sink endpoint, credential, scheduler or billing integration is configured.

## Delivery semantics

- Delivery is **at least once**, not exactly once.
- The sink must deduplicate using the composite key `(tenantId, eventId)`. Request IDs are tenant-scoped; eventId alone is not globally unique.
- The HTTP adapter sends the same composite key as `Idempotency-Key: <tenantId>:<eventId>`.
- The sink must commit its idempotency record and event effect atomically. A repeated event with the same composite key must be acknowledged without applying its effect twice.
- The sink must acknowledge only after durable acceptance. A lost acknowledgement may cause redelivery.
- Non-2xx responses and network/timeout errors are returned to the outbox worker as retryable failures. A poison event eventually enters the MIS `DEAD_LETTER` state after the configured attempt limit; MCS owns alerting, review and replay decisions.

## Event schema

The worker sends only the following fields:

| Field | Type | Meaning |
|---|---|---|
| `tenantId` | string | Opaque MIS tenant identifier |
| `eventId` | string | Tenant-scoped idempotency event ID |
| `operation` | enum | Metered MIS API operation |
| `occurredAt` | ISO-8601 UTC string | Admission timestamp |
| `month` | `YYYY-MM` | UTC usage month |
| `storageDeltaBytes` | integer | Signed payload storage delta; zero for request-only events |

The sink does **not** receive the internal request fingerprint, raw request ID headers, record IDs, identity IDs, record data, customer identifiers, worker attempts, leases, internal DynamoDB keys, archive references, credentials or tokens.

## Producer behavior

- MIS persists the usage event and increments the monthly request counter atomically before invoking the record operation.
- The worker queries one tenant partition at a time; it never performs a table Scan.
- MCS supplies the tenant inventory through a trusted provider, bounded to 1–100 unique tenant IDs per run. MIS does not enumerate tenants itself.
- Each event is conditionally leased before delivery. Expired PROCESSING leases can be reclaimed.
- Successful sink acknowledgement is followed by a conditional DELIVERED update. Failures receive bounded exponential retry; after the configured maximum they become DEAD_LETTER.
- The API process does not start the worker. An approved MCS scheduler invokes the worker through the authenticated MCS scheduler boundary.
- The HTTP adapter requires `MIS_USAGE_SINK_URL` and `MIS_USAGE_SINK_TOKEN` together. Both absent means the sink is disabled; partial configuration fails closed. The endpoint must be a clean HTTPS URL, redirects are rejected, the timeout is bounded, and error messages never include response bodies.
- `MIS_USAGE_SINK_TIMEOUT_MS` defaults to 10000 and accepts only integer values from 1000 through 60000.

## Security and privacy

The sink must authenticate the MIS workload using the MCS-approved service identity, enforce tenant-aware authorization, encrypt transport and retained data, and log access without recording request bodies or identity payloads. The sink must not use usage events to infer or reconstruct customer identity records.

The current adapter supports bearer-token authentication as an implementation capability. This is not a final authentication-method approval: MCS must select and supply the production authentication contract before activation. Credentials must be injected from the approved runtime secret manager and must never be committed to Git or written into logs.

## MCS-owned decisions before activation

- Actual non-production and production HTTPS endpoints and API contract.
- Authentication method, service identity, secret reference and rotation procedure.
- Durable event retention and data residency.
- Scheduler cadence, concurrency, batch size and retry/poison-event policy.
- Dead-letter alert thresholds, notification destination, reviewer assignments and on-call ownership.
- Acknowledgement, replay authorisation and retention procedure.
- Reconciliation process between MIS monthly aggregates and downstream usage records.
- Whether downstream usage is for analytics only or for a separately approved commercial billing process.

The existence of this contract does not imply that billing, invoices, payments or customer overage charges are implemented or approved. The configuration parser does not activate a sink or provision infrastructure.
