# MIS Client Integration Guide

**Audience:** external organisations and application developers  
**Status:** API implementation is on the open PR #6 branch; the service is not deployed or commercially available.

## Intended client experience

MIS is a managed, multi-tenant store for approved identity-related records and metadata. Clients integrate through a versioned HTTPS API or supported SDK; they do not receive direct access to DynamoDB or AWS credentials.

1. MCS reviews the organisation, permitted data, region, retention and quotas.
2. MCS provisions a tenant in PROVISIONING; a different authorised operator approves activation.
3. MIVC DII registers the identity/application relationship, binds the application to the approved MIS tenant and defines allowed scopes. MAS or an approved customer OIDC issuer owns authentication credentials and token issuance, subject to the approved DII/MAS integration contract.
4. The client obtains a short-lived machine-to-machine token from the approved issuer. MIS validates the token and resolves tenant identity from verified claims.
5. The client creates, reads, updates and requests deletion of approved metadata records through the API.

See [Tenant Onboarding Runbook](TENANT-ONBOARDING-RUNBOOK.md) and [DII Machine Identity Integration Contract](DII-MACHINE-IDENTITY-INTEGRATION.md).

## Tenant isolation

- Tenant identity is derived from validated authentication context, never from a request body or query parameter.
- Repository operations are scoped to the resolved tenant and opaque identity/record IDs.
- Cross-tenant GET/list/update/delete attempts are covered by HTTP regression tests.
- First-party Metadusk identity data uses a separate tenant/security boundary.

## Customer API surface

- `POST /v1/identities/{identityId}/records` — create an approved record.
- `GET /v1/identities/{identityId}/records?limit=25&cursor=...` — list records using cursor pagination (default 25; maximum 100).
- `GET /v1/identities/{identityId}/records/{recordId}` — retrieve a record.
- `PUT /v1/identities/{identityId}/records/{recordId}` — update with optimistic concurrency.
- `DELETE /v1/identities/{identityId}/records/{recordId}` — delete according to tenant policy.
- `POST /v1/identities/{identityId}/records/{recordId}/restore` — request asynchronous Glacier Flexible/Deep Archive restore.
- `GET /v1/restores/{restoreId}` — retrieve tenant-scoped restore status.

The list response contains `items` and `nextCursor`; pass a non-null cursor unchanged to the next request. Cursors are bound to the tenant/identity partition and are not DynamoDB keys.

## Storage lifecycle behavior

Customer-safe `storageStatus` values:
- `HOT`: active record in the hot DynamoDB table.
- `WARM`: payload in the separate DynamoDB Standard-IA table; GET/list reads through the hot pointer.
- `ARCHIVE_PENDING`: cold destination is verified but the hot payload remains.
- `ARCHIVED`: payload is in S3 Glacier. Instant Retrieval is directly readable. Flexible/Deep Archive requires an active restore window.

If a cold record is not currently readable, GET/list or mutation returns HTTP 409 with `restore_required`. Request restore using a stable `X-Request-ID`, poll the returned restore ID, then retry the read or mutation. A list page containing an unavailable cold record returns the same explicit state instead of silently skipping it.

Warm and available cold records are rehydrated to hot before update/delete. Internal archive references, object keys, digests and AWS identifiers are never exposed.

## Request IDs and monthly request allowance

Send a stable `X-Request-ID` (12–80 URL-safe characters) for each operation and reuse it only for retries of the same logical request. MIS fingerprints the method, path, precondition and canonical body to detect accidental or malicious reuse with a different request.

The monthly request admission and durable usage event are atomic. A repeated ID is not charged twice. Safe reads (`GET` record/list and restore-status) may be repeated with the same ID and are re-executed. For create/update/delete, MIS commits a tenant-scoped idempotency result marker in the same DynamoDB transaction as the record mutation and storage-byte counter: a same-key/same-fingerprint retry returns the original resource/version result or the successful `204` delete response without repeating the mutation. Reusing the key for a different operation or fingerprint returns HTTP 409 `idempotency_conflict`. If a later write has superseded the recorded version, MIS returns HTTP 409 `idempotency_result_unavailable` rather than returning a newer record as the old response. Duplicate restore requests still return HTTP 409 `request_already_admitted`. A request admitted before an operation failure still counts toward the monthly allowance. The monthly limit returns HTTP 429 `monthly_request_quota_exceeded`. A separate distributed tenant-wide fixed-window rate limit defaults to 120 authenticated requests per 60 seconds and returns HTTP 429 `rate_limited`. If the usage ledger or distributed limiter is unavailable, MIS fails closed.

## Permitted data and prohibited secrets

Only approved identity-related records and metadata. MIS is not a credential vault, IAM provider or verification decision engine. Passwords/hashes, MFA/recovery secrets, private signing keys, access/session tokens and equivalent authentication secrets are prohibited. Raw identity documents require a separately approved object-storage, scanning, encryption and retention design.

## Client responsibilities

Clients remain responsible for lawful collection and use, required notices/consent, application security, safeguarding MAS/approved-issuer credentials, selecting permitted record types and requesting retention/deletion actions.

## Current limitations

The open PR #6 branch contains the customer API, JWT/JWKS verification, hot DynamoDB adapter, MCS tenant control-plane server, two-person tenant activation, metering/outbox primitives, warm/cold tier adapters, archive-aware GET/list and safe rehydration logic. DII/MAS cross-division issuer integration, production hosting, SDKs, approved usage sink endpoint/scheduler, retrieval-cost disclosure, billing, support tooling and security/operational qualification remain incomplete. A generic HTTPS usage sink adapter and restore-expiry ledger worker are implemented but not configured/scheduled. The hot DynamoDB table was inspected read-only; see [AWS Environment Baseline](AWS-ENVIRONMENT-BASELINE.md). MIS is not production-ready or commercially available.
