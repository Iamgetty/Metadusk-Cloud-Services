# MIS Client Integration Guide

**Audience:** external organisations and application developers  
**Status:** product delivery design; API is not deployed.

## Client experience

MIS is consumed as a managed storage platform. Clients integrate through a versioned HTTPS API or supported SDK; they do not receive direct access to the underlying DynamoDB table or AWS credentials.

1. **Organisation onboarding:** MCS verifies the organisation, creates a tenant, agrees the service plan and configures permitted regions, quotas and retention defaults.
2. **Application registration:** the organisation registers one or more server-side applications and receives credentials through a secure onboarding flow. Production credentials are never embedded in browsers or mobile apps.
3. **Authentication:** the client application authenticates using the approved machine-to-machine mechanism. MIS validates the credential and resolves the tenant from trusted server-side identity claims.
4. **Record operations:** the client creates, reads, updates and requests deletion of approved identity-related records through the API.
5. **Operations:** the client can review usage, request exports, manage retention settings where permitted, and contact MCS support.

## Tenant isolation

- Tenant identity is derived from validated authentication context, never accepted as an authoritative request-body or query parameter.
- Every repository operation is scoped to the resolved tenant and opaque identity/record IDs.
- A client cannot select another tenant by changing a path, header or payload field.
- Cross-tenant access attempts must fail closed and be covered by automated negative tests.
- First-party Metadusk identity data uses a separate tenant/security boundary.

## Client API surface

The current versioned API implementation includes:
- `POST /v1/identities/{identityId}/records` — create an approved record.
- `GET /v1/identities/{identityId}/records?limit=25&cursor=...` — list records using cursor pagination (default 25; maximum 100 per page).
- `GET /v1/identities/{identityId}/records/{recordId}` — retrieve a record.
- `PUT /v1/identities/{identityId}/records/{recordId}` — update with optimistic concurrency.
- `DELETE /v1/identities/{identityId}/records/{recordId}` — request policy-controlled deletion.

The list response contains `items` and `nextCursor`; pass a non-null `nextCursor` unchanged as the next request's `cursor` parameter. Cursors are bound to the requested tenant/identity partition and are not DynamoDB keys.

The API contract must not expose DynamoDB keys, AWS account details or internal infrastructure identifiers. The restore request/status endpoints are documented in OpenAPI; the current restore worker does not yet make archived data readable through GET/list.

### Request IDs and monthly request allowance

Send a stable `X-Request-ID` (12–80 URL-safe characters) for every record operation and reuse it only when retrying that same logical request. MIS atomically admits the request, increments the UTC calendar-month counter and stores a durable usage event before invoking the record operation. A repeated ID for the same operation is not charged twice and returns `409 request_already_admitted`; the API does not yet replay the original response. Reusing an ID for another operation returns an idempotency conflict. Requests admitted before a later record-operation failure still count toward the monthly allowance. A configured monthly limit returns `429 monthly_request_quota_exceeded`. If the usage ledger is unavailable, MIS fails closed and does not execute the record operation.

## What clients may store

Only approved identity-related records and metadata. MIS is not a credential vault or verification decision engine. Passwords and hashes, MFA/recovery secrets, private signing keys, access/session tokens and equivalent authentication secrets are prohibited. Raw identity documents require a separately approved object-storage, malware-scanning, encryption and retention design.

## Commercial delivery

MCS may offer subscription tiers with included storage and API allowances, usage-based overages, and enterprise agreements for negotiated capacity, support, residency and service-level commitments. Pricing, quotas and service levels must be published and approved before commercial launch.

## Client responsibilities

Clients remain responsible for lawful collection and use of their data, notices and consent where required, application security, safeguarding their credentials, selecting permitted record types, and requesting retention/deletion actions when appropriate.

## Current limitations

This guide describes the intended customer experience, not a currently available service. The record API, JWT/JWKS validation and DynamoDB adapter are implemented on the open PR #6 branch. Tenant provisioning/operator authentication, application credential issuance, production API hosting, SDKs, usage sink/scheduler, customer support workflows, billing and security/operational qualification remain incomplete. The reported DynamoDB table has not been independently verified. MIS is not production-ready or commercially available.
