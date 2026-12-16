# DII Metadata Provider Contract v1

**Owner:** Metadusk Cloud Services (MIS operator)  
**Consumer:** Metadusk Identity (DII), optional provider  
**Status:** Provider boundary implemented in code; operation handlers and live conformance remain incomplete.  
**Endpoint:** `POST /v1/dii/metadata/{group}/{method}`

## 1. Responsibility boundary

DII owns identity authority, identity records and lifecycle, proofing, identity policy and authorization. MAS owns authentication mechanisms, authenticators, authentication sessions and token services. DII supplies the approved application-to-tenant/scope authorization binding to MAS through a versioned hand-off; MAS authenticates the machine application and issues the short-lived service token that MIS verifies. MIS stores only tenant-scoped non-secret metadata and state. MIS is a required qualified selectable option in the DII launch release, but remains optional per customer and must not become a prerequisite for DII standalone or customer-owned storage choices.

MIS must not store passwords/password hashes, MFA or recovery secrets, private signing keys, raw bearer tokens, OAuth access/refresh tokens, session cookies or equivalent credential verifiers. Four verifier operations remain explicitly outside MIS and return `501 separate_secret_provider_required`:

- `applications.authenticate`
- `applications.rotate`
- `serviceIdentities.authenticate`
- `serviceIdentities.rotate`

These operations require a separate approved credential-secret provider.

## 2. Machine authentication and tenant binding

- DII service traffic uses a dedicated MCS-configured JWKS URL, issuer and audience: `MIS_DII_SERVICE_JWKS_URL`, `MIS_DII_SERVICE_JWT_ISSUER`, and `MIS_DII_SERVICE_JWT_AUDIENCE`.
- These settings are separate from customer JWT and MCS operator JWT configuration.
- The service principal is derived from verified `sub`, tenant from verified `tenant_id`, and scopes from verified `scope`/`scp` claims.
- Request-body tenant IDs are compared with the verified tenant and never establish authorization.
- HTTPS, issuer/audience verification, RS256/ES256 algorithm allowlisting and bounded JWKS refresh are enforced by the dedicated verifier.
- The DII route is mounted only when an explicit DII provider handler is supplied to the MIS API server.

## 3. Request and response

Request body has exactly two top-level properties:

```json
{ "tenantId": "mdi-conformance-staging", "args": ["operation argument"] }
```

Success response:

```json
{ "ok": true, "tenantId": "mdi-conformance-staging", "result": {} }
```

Errors use generic envelopes with `ok=false`; they do not include provider internals, database keys or secret values. Requests and responses are bounded, JSON-only and `Cache-Control: no-store`.

## 4. Operation schema requirements

Every registered operation must provide all three functions:

- `validateArgs(args)` — strict operation-specific request validation.
- `handle(args, context)` — tenant-bound implementation.
- `validateResult(result)` — strict operation-specific response validation.

The router additionally enforces bounded JSON structure, tenant equality, forbidden secret-key detection, common bearer/JWT string detection, result-size bounds and response secret rejection. Recursive scanning is defense in depth, not a substitute for typed schemas.

An operation without a handler and both validators returns `501 operation_not_implemented`. The provider readiness endpoint and `system.health` remain unavailable until every non-secret v1 operation has a registered handler and validators and the backing readiness callback succeeds. Partial registries cannot report ready or serve operations.

## 5. Operation groups

The allowlist covers applications, organisations, service identities, federation and OAuth/OIDC state operations defined by the DII customer metadata adapter. The system group includes `cleanupExpired`; `system.health` is a built-in readiness operation. Unknown groups or methods return 404.

## 6. Persistence and audit

The operation context supplies immutable `tenantId`, verified `principalId` and a server-generated `requestId`. Registered handlers must use tenant-partitioned MIS repositories, conditional version writes, atomic single-use state transitions, idempotency and tamper-evident audit receipts where the operation requires them. No handler may accept caller-supplied DynamoDB keys or expose arbitrary DynamoDB operations.

## 7. Qualification and release gates

Current implementation is a provider boundary, not a complete DII provider. Remaining work includes:

1. Concrete metadata operation handlers and exact per-operation schemas.
2. Tenant-bound repository methods and transaction/idempotency/audit guarantees for each operation.
3. Separate credential-secret provider integration for verifier operations.
4. API server composition with an approved service-principal issuer and registry.
5. Full DII conformance against a live isolated staging tenant, including cross-tenant denial, concurrency, revocation consistency, audit integrity, export/deletion and secret exclusion.
6. Independent security review and operational qualification.

A green unit test, registered handler or readiness stub is not proof of live provider qualification. No MIS AWS resource, secret, deployment or DII provider activation is authorized by this contract.
