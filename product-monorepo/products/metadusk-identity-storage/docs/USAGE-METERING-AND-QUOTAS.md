# MIS Usage Metering and Quotas

## Usage model
MIS records successful-operation usage as an append-only event and maintains two atomic aggregates per tenant:
- Monthly successful API operation count: `PK=TENANT#<tenant-id>`, `SK=USAGE#YYYY-MM`.
- Current stored record payload bytes: `PK=TENANT#<tenant-id>`, `SK=USAGE#STORAGE`.
- Idempotency event: `PK=TENANT#<tenant-id>`, `SK=USAGE_EVENT#<event-id>`.

The event and monthly request increment are written in one DynamoDB transaction. Event IDs must be opaque, unique and stable across retries. The transaction prevents duplicate request increments when a caller retries the same event. The current storage-byte aggregate is updated separately but atomically with each identity-record create, update or delete.

Storage deltas are signed: create adds payload bytes, update adds the difference between new and old payload size, delete subtracts the deleted payload size. Read/list operations do not modify the storage aggregate. Monthly operation events are recorded separately from record-storage accounting to avoid double counting.

## Quota reporting
The metering service accepts the tenant's configured monthly request and storage limits and reports whether either threshold has been exceeded. A null limit means no limit has been configured. The quota snapshot is a reporting/monitoring view, not a reservation.

## Storage quota enforcement
Record create, update and delete now use DynamoDB transactions that couple the record mutation with the storage-byte aggregate. Each transaction condition-checks the tenant metadata version, ACTIVE lifecycle state and configured storage limit. Positive storage deltas are admitted only when the resulting aggregate remains within the configured limit; updates account for the difference between old and new payload sizes; deletes release the exact stored payload bytes. Concurrent writes cannot both consume the same remaining capacity.

A tenant with no configured storage limit has no storage cap. Tenant provisioning accepts an explicit `storageLimitBytes` value or null. The public API does not expose quota configuration. New tenants begin with no records and therefore a zero storage aggregate. Before activating any tenant that already has records, MCS must reconcile the existing record payload bytes and initialize `USAGE#STORAGE`; this backfill is not yet automated. Existing tenants without verified aggregate initialization must not be activated for writes.

Monthly request quota remains reporting-only. A separate atomic request-admission design is required before monthly request limits can be enforced; do not advertise them as hard limits.

## Data and privacy
Usage events contain tenant ID, operation name, timestamp, event ID and storage byte delta only. They must never contain identity record payloads, document contents, email addresses, phone numbers, government identifiers, tokens or credentials.

## Operations
- Retain usage events according to the approved financial/audit retention policy.
- Monitor transaction cancellation, throttling, aggregate drift and negative-storage invariant failures.
- Reconcile the storage aggregate against record metadata periodically.
- Do not create new DynamoDB tables or indexes for this stage; the existing table's primary key supports these records.
- IAM needs `dynamodb:TransactWriteItems` and `dynamodb:GetItem` on the MIS table.


## Public API integration status

The public HTTP API now emits a durable usage event after each successful record operation:
- `record.create`
- `record.read`
- `record.list`
- `record.update`
- `record.delete`

The API uses its request ID as the event idempotency key. Replays with the same tenant and request ID are treated as already metered. Record payload storage bytes remain accounted for only by the atomic record mutation transactions; API usage events use a zero storage delta to prevent double counting.

**Reliability boundary:** usage events are currently reporting telemetry, not a billing or access-control ledger. If the usage repository is temporarily unavailable after a record operation succeeds, the API logs the metering failure and still returns the completed operation result. This avoids reporting a successful mutation as failed, but can leave a usage-count gap. Do not use these counters for invoicing or hard quota admission until a transactional outbox / operation-level atomic metering design is implemented and reconciled.
