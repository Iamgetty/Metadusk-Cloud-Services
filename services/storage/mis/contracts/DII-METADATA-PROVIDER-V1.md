# MIS DII Metadata Provider Contract v1

**Status:** Proposed, not implemented or production-qualified.
**Owner:** Metadusk Cloud Services (MCS).
**Consumer:** Metadusk Identity (DII), optional provider only.

## 1. Service boundary

MIS is a managed storage service. DII remains the identity authority and owns identity policy, proofing, authentication, credential issuance, MFA and recovery decisions. MIS stores only approved tenant-scoped metadata and state records.

MIS is optional. DII must continue to support standalone database-independent and customer-owned storage without MIS. No DII runtime may silently fall back to MIS or memory.

MIS must never store passwords or password hashes; MFA secrets, recovery secrets or authenticator private keys; DII signing private keys; raw bearer tokens, OAuth access/refresh tokens or session cookies; or equivalent authentication secrets and credential verifiers.

Public holder keys, credential identifiers/status, challenge digests, token identifiers/revocation markers and non-secret audit metadata may be stored when required by an approved DII contract. Raw proofing documents and unnecessary personal data are out of scope.

## 2. Transport and service authentication

- HTTPS only; TLS certificate and hostname validation are mandatory.
- Requests use a bearer service token provisioned and rotated by MCS; tokens are never returned by MIS.
- The service token is bound to a tenant and named service principal. The server derives the authorized tenant from the authenticated principal and compares it to the request tenantId. A body-supplied tenant is never sufficient authorization.
- Redirects are not permitted for authenticated requests.
- Responses use Cache-Control: no-store and Content-Type: application/json.
- The API returns generic errors; it must not expose DynamoDB keys, raw provider errors, token values or personal data in diagnostics.

## 3. HTTP contract

Base URL is an HTTPS origin. Version 1 uses these operations.

### Readiness

GET /health/ready

Success response fields: ready=true, tenantId, apiVersion=1.0.0, storageProvider=dynamodb, contractVersions.diiMetadata=1.1.0 and contractVersions.diiOauthState=1.2.0.

Readiness is tenant-scoped and must fail if the principal is not authorized for that tenant, the backing store is unavailable, the required table/key schema is incompatible, or the service cannot meet its advertised consistency guarantees.

### Metadata operation

POST /v1/dii/metadata/{group}/{method}

Request JSON contains tenantId and args (an array of operation arguments). Success JSON contains `ok=true`, `tenantId` and `result`. The system health operation returns `result.status=ready`; it is used by the DII adapter's provider health check. `system.health` and `system.cleanupExpired` are service operations, not identity metadata groups.

The route and method must be allowlisted. The service must validate each method's argument and result schema against the versioned contract; it must not expose arbitrary DynamoDB Query, Scan, PutItem, UpdateItem, DeleteItem or PartiQL access.

### Supported v1 groups

| Group | Operations |
|---|---|
| applications | create, list, find, authenticate, rotate, revoke, updateScopes |
| organisations | create, find, listForIdentity, membership, members, addMember, updateRole, removeMember |
| serviceIdentities | create, find, authenticate, rotate, revoke, list, updateScopes |
| federation | create, list, find, findByAudience, revoke |
| oauthState | getConsent, saveConsent, createPending, consumePending, createAuthorizationCode, redeemAuthorizationCode, recordIssuedToken, isTokenRevoked, revokeToken, revokeConsent, getAuthorizationCodeChallenge, createRefreshToken, rotateRefreshToken, revokeRefreshToken, listConsents, saveOidcLoginState, consumeOidcLoginState, saveOidcSession, getOidcSession, deleteOidcSession, saveOidcIdentity, getOidcIdentity |

A method is not supported merely because the route exists. MCS must implement it and pass its operation-specific tests.

## 4. Data and transaction semantics

The initial table contract is mis-identity-records with string partition/sort keys PK and SK. The tenant is the first partition-key component; every read/write key is constructed server-side from the authenticated tenant. Clients cannot submit arbitrary partition keys.

- All writes include a monotonically increasing record version.
- Updates use conditional version checks; stale writes return a conflict.
- Single-use state consumption uses an atomic conditional transaction: only one concurrent caller may consume a pending state, authorization code or challenge.
- Credential lifecycle transitions (status change, prior-session invalidation, audit receipt) must be atomic or return a non-success result. Partial success must never be reported as complete.
- Revocation reads are strongly consistent. Any cache must have an explicit, tested maximum freshness interval and must not permit a revoked credential/session to authenticate beyond that bound.
- List operations are tenant-partition scoped, paginated and bounded. They must not use a cross-tenant table scan.
- TTL is cleanup assistance only. Expiry is checked in application logic and conditional writes; correctness must not depend on asynchronous TTL deletion.
- Transactions are idempotent under caller-supplied idempotency keys and request hashes. Reusing a key with different content is rejected.
- Audit records are append-only, tenant-scoped, tamper-evident and carry a verifiable receipt. Audit retention and privacy deletion exceptions are explicit.

## 5. Secret boundary

The current DII metadata-store contract includes operations that can carry client/service credential verifiers. Those fields are prohibited in MIS. The DII adapter rejects payloads containing secret fields before network transmission.

Full DII parity is unavailable until a separate approved secret-provider contract is implemented and the DII metadata contract is split so MIS receives only non-secret metadata. Do not weaken this prohibition to make MIS conformance pass.

## 6. Conformance requirements

MCS must supply API contract tests for every group/method and strict request/response validation; cross-tenant read/write denial using two synthetic tenants and distinct service principals; concurrent single-use challenge, authorization-code and pending-state tests where exactly one operation succeeds; optimistic concurrency and idempotent-retry tests including idempotency-key payload mismatch; lifecycle tests for active, suspended, revoked and deleted records with atomic session invalidation and audit receipts; strongly consistent revocation reads across independent service instances; export, deletion, retention-exception and audit-integrity tests; secret-field rejection tests; backup/restore and recovery qualification; encryption and key-rotation evidence; and load, throttling, quota, pagination and bounded-response tests.

DII must run its existing metadata/OAuth-state conformance runner against a synthetic MIS tenant after the API is deployed to an isolated staging environment. A green unit suite or readiness response alone does not qualify the provider.

## 7. Release boundary

This contract creates no cloud resources and authorizes no deployment. MIS must not be enabled as a DII persistence provider until the API implementation, service authentication, tenant isolation, transaction semantics, secret separation and full provider conformance have passed review. MIS remains optional and is not a prerequisite for DII Choices 1 or 2.

## 8. Secret-provider split status

The MCS API implementation intentionally returns `501 separate_secret_provider_required` for:

- `applications.authenticate`
- `applications.rotate`
- `serviceIdentities.authenticate`
- `serviceIdentities.rotate`

These operations must not be implemented by persisting client/service secret verifiers in MIS. DII is defining a separate versioned customer credential secret-store contract for verifier creation, verification, staged rotation, commit/abort and revocation. Until an approved secret provider is integrated, the above operations remain unsupported and full DII metadata-provider parity is unavailable.

The API also rejects secret-bearing request payloads and secret-bearing operation results. The repository applies the same secret exclusion defensively before persistence; a router-only check is not considered sufficient.


### Additional transport guard (not a substitute for schemas)

The current router and repository secret scanners reject forbidden field names recursively and now also reject common raw bearer-token and compact JWT string forms, including when hidden under generic metadata fields. This is defense in depth only: opaque tokens cannot be reliably identified from arbitrary strings. Operation-specific argument/result schemas and typed secret boundaries remain mandatory before the API can be considered production-safe or conformant.
