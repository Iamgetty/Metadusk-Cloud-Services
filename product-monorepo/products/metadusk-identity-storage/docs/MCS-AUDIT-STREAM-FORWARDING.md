# MIS to MCS Audit Stream Forwarding

**Status:** Consumer and HTTPS sink adapter implemented; AWS stream configuration, failure destination, endpoint approval and operational qualification are not deployed.
**Security boundary:** Forward only allowlisted MIS audit metadata. Never forward record payloads, decision notes, credentials, personal documents or arbitrary DynamoDB attributes.

## 1. Architecture

1. MIS writes audit records transactionally with the business operation in the existing DynamoDB table.
2. An approved DynamoDB Stream captures committed item changes.
3. The `createMcsAuditStreamHandler` consumer in `src/mcs-audit-stream-forwarder.ts` ignores non-audit records and projects an allowlist of audit fields.
4. `HttpMcsAuditSink` sends the projection to an MCS-owned HTTPS endpoint using a secret supplied by deployment configuration and the stream `eventID` as the idempotency key.
5. The receiving MCS audit service must deduplicate the idempotency key and return success only after durable acceptance.

The stream consumer processes records sequentially and throws on a delivery failure. This causes the Lambda event source mapping to retry the batch. The consumer intentionally does not swallow sink errors or log payloads/tokens.

## 2. Allowlist and minimisation

The current projection includes only event identity, source, event name, entity type, partition/sort keys and selected audit metadata: version, action, actor ID, event timestamp, tenant/review identifiers, status, region, retention days and approved quota values.

It does not forward decision notes, intake fields, legal/contact/evidence references, record data, document contents, credentials, signing material or arbitrary attributes. The allowlist must be reviewed whenever a new audit entity type is introduced.

Supported audit record families are explicitly enumerated in `isAuditImage`; an unknown entity type is ignored rather than forwarded by default.

## 3. Required AWS/MCS deployment controls — not yet provisioned

Before production, an approved infrastructure change must:

- Enable DynamoDB Streams with both new and old images on the MIS table, after checking impact and the table's existing configuration.
- Deploy the consumer with a dedicated least-privilege execution role and no customer API permissions.
- Configure the event source mapping with bounded batch size, retry age/attempt limits and partial-batch behavior only if the handler is updated to support it.
- Configure an encrypted SQS on-failure destination (or another explicitly approved durable failure destination), queue retention, redrive/replay procedure and alarms. Stream retention alone is finite and is not a permanent audit archive.
- Store the MCS endpoint credential in an approved secret store, restrict access to the consumer role and define rotation.
- Approve endpoint ownership, HTTPS/TLS policy, authentication, idempotency retention, event schema, data classification and MCS audit retention.
- Alert on iterator age, delivery failures, destination backlog, throttling and missing audit receipts; assign a named MCS on-call owner.
- Reconcile source audit events against MCS receipts and test duplicate delivery, throttling, endpoint outage, poison events, expired credentials and recovery from the failure destination.

No AWS resources, stream settings, IAM roles, secrets, queues, endpoints or deployments are created by this code change.

## 4. Delivery semantics and limitations

Delivery is at-least-once, not exactly-once. The MCS receiver must deduplicate by event ID. Retrying a batch can redeliver earlier records in that batch. The current consumer throws on the first failure and retries the whole batch; it does not claim per-record partial-batch acknowledgement.

DynamoDB Streams have finite retention. A durable on-failure destination and tested replay process are mandatory for production. The adapter is not a substitute for the transactional MIS audit records, and an HTTP 2xx must mean the MCS system has durably accepted the event.

The existing internal control-plane `audit` callback remains best-effort and is not upgraded by this stream consumer. Production readiness requires deploying and qualifying this independent stream path and reconciling its receipts.

## 5. Qualification checklist

- Unit tests prove non-audit records are ignored and unknown audit types fail closed.
- Projection tests prove sensitive/free-form fields are excluded.
- Sink tests prove HTTPS-only endpoint validation, bounded timeout and stable idempotency key.
- Integration tests against an isolated stream/event-source mapping and test SQS destination prove retries, duplicates, redrive and replay.
- Security review approves the event allowlist and endpoint credential handling.
- MCS signs off the event schema and retention contract.

Do not describe external audit forwarding as production-ready until every item above is complete.