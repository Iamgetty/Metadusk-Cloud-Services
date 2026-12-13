# MIS Usage Metering and Quotas

## Usage model
MIS records successful-operation usage as an append-only event and maintains two atomic aggregates per tenant:
- Monthly successful API operation count: `PK=TENANT#<tenant-id>`, `SK=USAGE#YYYY-MM`.
- Current stored record payload bytes: `PK=TENANT#<tenant-id>`, `SK=USAGE#STORAGE`.
- Idempotency event: `PK=TENANT#<tenant-id>`, `SK=USAGE_EVENT#<event-id>`.

The event, monthly request increment and storage-byte delta are written in one DynamoDB transaction. Event IDs must be opaque, unique and stable across retries. The transaction prevents duplicate usage increments when a caller retries the same event.

Storage deltas are signed: create adds payload bytes, update adds the difference between new and old payload size, delete subtracts the deleted payload size. Read/list operations add zero storage bytes.

## Quota reporting
The metering service accepts the tenant's configured monthly request and storage limits and reports whether either threshold has been exceeded. A null limit means no limit has been configured. The quota snapshot is a reporting/monitoring view, not a reservation.

## Important enforcement boundary
This stage implements durable metering and quota visibility, not hard write admission. A read-then-write quota check can race under concurrent requests. Hard enforcement must be implemented with an atomic reservation/commit workflow integrated with record mutations (or a transactional outbox/reservation design) before quotas are advertised as enforced. Do not block or reject customer writes based only on a stale snapshot.

## Data and privacy
Usage events contain tenant ID, operation name, timestamp, event ID and storage byte delta only. They must never contain identity record payloads, document contents, email addresses, phone numbers, government identifiers, tokens or credentials.

## Operations
- Retain usage events according to the approved financial/audit retention policy.
- Monitor transaction cancellation, throttling, aggregate drift and negative-storage invariant failures.
- Reconcile the storage aggregate against record metadata periodically.
- Do not create new DynamoDB tables or indexes for this stage; the existing table's primary key supports these records.
- IAM needs `dynamodb:TransactWriteItems` and `dynamodb:GetItem` on the MIS table.
