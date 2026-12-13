# Metadusk Identity Storage (MIS)

**Corporate product owner:** Metadusk Inc.  
**Engineering and operational division:** Metadusk Cloud Services (MCS)  
**Service capability dependency:** Cloud Storage  
**Status:** Initial product foundation; not production-ready or commercially available.

MIS is a managed storage product for approved identity-related records and metadata. It is not an identity provider, IAM/authentication product, verification engine or credential vault.

## Boundaries

- MCS owns MIS engineering, platform operations, availability, pricing, support model and lifecycle.
- MIVC may integrate through optional, explicit, versioned provider contracts. MIS is not mandatory to MIVC.
- DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate services; MIS must not duplicate their responsibilities.
- Tenant data must be separated from first-party Metadusk identity data and other tenants.
- Never store passwords/password hashes, MFA or recovery secrets, private signing keys, access tokens or equivalent authentication secrets.

## Product workspace

- `api/` — API implementation and OpenAPI contract.
- `contracts/` — versioned schemas and provider contracts.
- `src/` — application and domain implementation.
- `infra/` — MIS-specific infrastructure-as-code.
- `tests/` — unit, integration, tenancy, security and conformance tests.
- `docs/` — product definition, data model, threat model and runbooks.

## Initial AWS data store

The operator reported creating DynamoDB table `mis-identity-records` in `eu-north-1` and policy `MISIdentityRecordsAccess`. These AWS resources have not been independently inspected in this repository workflow. Reconcile them into reviewed IaC before production.

Durable state must use an approved durable provider with defined consistency and recovery behavior. Fail closed if no provider is configured; do not silently fall back to process memory.

## Delivery gates

Implement authenticated tenant context, authorization on every operation, input validation, conditional writes/versioning, audit events, retention/deletion, encryption/key management, backup/restore, monitoring, rate limits and cross-tenant negative tests before production.
