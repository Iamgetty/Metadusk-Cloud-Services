# Metadusk Identity Storage (MIS)

**Product owner:** Metadusk Inc.  
**Engineering and service operator:** Metadusk Cloud Services (MCS)  
**Service boundary:** Cloud Storage  
**Status:** Planned product workspace; no production implementation, deployment or commercial availability is implied.

MIS is a managed storage product for approved identity-related records and metadata. It is a storage product, not an identity provider, IAM/authentication product, verification engine or credential vault.

## Ownership and integration

- MCS owns MIS engineering, platform operations, availability, pricing, support model and lifecycle.
- MIVC owns identity and verification domain contracts. It may integrate with MIS through optional, explicit, versioned provider contracts; MIVC does not own or require MIS.
- DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate production services; MIS must not duplicate their responsibilities.
- Customer identity data must be logically and operationally separated from first-party Metadusk identity data and other tenants.
- MIS must not store passwords/password hashes, MFA secrets, recovery secrets, private signing keys or equivalent authentication secrets under this product definition.

## Product workspace

- `docs/PRODUCT-DEFINITION.md` — product scope, boundaries, integration model and launch gates.
- `api/` — future MIS API.
- `contracts/` — versioned MIS API and optional provider contracts.
- `infra/` — MIS-specific infrastructure-as-code, added only after architecture and cost approval.
- `tests/` — unit, integration, security, tenancy and conformance tests.

Durable state requires an approved durable provider and defined consistency/recovery behavior. Fail closed if no approved provider is configured; never silently fall back to process memory.

## Candidate capabilities

Tenant-isolated storage for approved identity metadata/records; versioned APIs; encryption and key rotation; lifecycle, retention, deletion and export; backup/restore and disaster recovery; data residency; audit events, metering and service limits.

These are candidate capabilities, not claims of existing implementation. No billable infrastructure may be provisioned without explicit approval.
