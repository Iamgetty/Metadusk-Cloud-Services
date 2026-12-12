# Metadusk Identity Storage (MIS)

**Owner:** Metadusk Cloud Services (MCS)  
**Corporate owner:** Metadusk Inc.  
**Product type:** Cloud infrastructure product  
**Delivery model:** Managed storage service  
**Status:** Planned product workspace — no production implementation, deployment, or commercial availability is implied.

MIS is an MCS-owned managed data-storage product for approved identity-related records and metadata. It is a storage product, not an identity provider, authentication system, verification decision engine, or credential vault.

## Product boundaries
- MCS owns MIS, its engineering, platform operations, availability, pricing, support model, and lifecycle.
- MIVC owns identity and verification domain contracts. It may integrate with MIS through optional, explicit, versioned provider contracts; MIVC does not own or require MIS.
- DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate services. MIS must not duplicate their responsibilities.
- Customer identity data must be isolated from first-party Metadusk identity data and from other tenants.
- MIS must not store passwords, password hashes, MFA secrets, recovery secrets, private signing keys, or equivalent authentication secrets under this product definition.

## Product workspace

- `docs/PRODUCT-DEFINITION.md`: product scope, boundaries, integration model, and launch gates.
- `apps/api/`: future MIS product API.
- `packages/contracts/`: versioned product API and provider contracts.
- `infra/`: MIS-specific infrastructure-as-code, added only after architecture and cost approval.
- `tests/`: MIS unit, integration, security, tenancy, and conformance tests.

All MIS implementation belongs inside this directory. Do not put MIS-specific application code in a repository-level `services/` directory.

## Current phase
Product definition and repository scaffolding only. No cloud resources have been provisioned. Before implementation or launch, approve the product use cases, data classification, tenancy model, encryption and key-management design, data lifecycle, regional strategy, service objectives, pricing, support model, and security/privacy reviews.
