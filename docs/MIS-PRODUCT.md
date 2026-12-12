# Metadusk Identity Storage (MIS)

**Product owner:** Metadusk Cloud Services (MCS)  
**Corporate owner:** Metadusk Inc.  
**Product type:** Cloud infrastructure product  
**Delivery model:** Managed storage service  
**Portfolio status:** Planned — product definition only; not implemented, deployed, or commercially available.

## 1. Product purpose

Metadusk Identity Storage (MIS) is an MCS-owned managed data-storage product for applications and organizations that need a controlled, durable store for approved identity-related records and metadata.

MIS is a storage product, not an identity provider, authentication system, verification decision engine, or credential vault. Its purpose is to provide storage capabilities with explicit tenancy, security, lifecycle, portability, and operational controls.

## 2. Ownership and ecosystem boundaries

- **MCS** owns the MIS product, its platform engineering, service operations, availability, pricing, support model, and product lifecycle.
- **Metadusk Inc.** is the corporate owner.
- **MIVC** owns identity and verification domain contracts and may integrate with MIS as an optional storage provider. MIVC does not own MIS.
- **MCS** may use its own compute, storage, networking, backup, and managed-database capabilities to operate MIS.
- **DII (Metadusk Identity) and MTS (Metadusk Trust Services)** remain distinct services. MIS must not absorb or duplicate their identity, trust, authentication, or verification responsibilities.

## 3. Product principles

1. **Optional adoption:** MIS is opt-in. No Metadusk product, including MIVC, may silently require customers to use it.
2. **Customer data separation:** Customer identity data must be logically and operationally separated from first-party Metadusk identity data and from other tenants.
3. **Provider independence:** MIVC must remain capable of integrating with other customer-selected storage providers through explicit, versioned contracts. MIS is one supported option, not the default authority by assumption.
4. **No credential-vault role:** MIS must not store passwords, password hashes, MFA secrets, recovery secrets, private signing keys, or equivalent authentication secrets unless a separate, reviewed product architecture explicitly authorizes a narrowly scoped capability.
5. **Explicit durability:** Any feature requiring durable state must use an approved durable provider and defined consistency/recovery behavior. If no approved provider is configured, the feature must fail closed rather than silently fall back to process memory.
6. **Portability:** Customers must have documented export, retention, deletion, and migration paths.
7. **Security by design:** Tenant isolation, encryption, key management, least-privilege access, auditability, and operational monitoring are launch requirements, not optional enhancements.

## 4. Potential capability scope

Subject to product discovery and architecture approval, MIS may provide:
- Tenant-isolated storage for approved identity metadata and records.
- Storage APIs and versioned data contracts.
- Encryption at rest and in transit, key rotation, and access-policy enforcement.
- Data lifecycle, retention, deletion, and customer-controlled export.
- Backup, restore, recovery objectives, and disaster-recovery procedures.
- Data residency and regional placement controls where supported.
- Audit events, usage metering, service limits, and operational status.

This list is a candidate product scope, not a claim that these capabilities currently exist.

## 5. Explicit exclusions

MIS is not:
- An identity provider or IAM product.
- An authentication or MFA product.
- A verification, KYC, AML, or trust-decision engine.
- A replacement for DII or MTS.
- A mandatory database for MIVC or any other Metadusk application.
- A general-purpose store for authentication credentials or cryptographic private keys.

## 6. MIVC integration model

MIVC may integrate with MIS through explicit, versioned provider contracts. The integration must define supported record types, tenant mapping, authorization, consistency, durability, deletion, export, error handling, and audit behavior.

MIVC core must not depend on MIS-specific APIs or schemas. Customers must be able to select another conformant provider or operate without MIS where the relevant feature does not require durable storage. Any durable feature without a configured approved provider must be unavailable or fail closed.

## 7. Launch gates

MIS must not be represented as production-ready until the following are designed, implemented, tested, and approved:
- Tenant isolation and authorization model.
- Encryption, key ownership, rotation, and secrets handling.
- Data minimization, retention, deletion, backup lifecycle, and export.
- Data residency, subprocessors, privacy, and legal review.
- Availability objectives, RTO/RPO, restore testing, and incident response.
- Audit logging, monitoring, abuse controls, and security assessment.
- Capacity, service limits, metering, pricing, support, and cost model.
- MIVC provider conformance tests for any advertised MIVC integration.

## 8. Next product-definition work

Before implementation, MCS should approve target customers and use cases, data classification, supported storage primitives, tenancy model, deployment/region strategy, key-management design, service-level objectives, pricing, operating ownership, and an incremental delivery plan.

No cloud resources should be provisioned and no billable infrastructure should be created as part of this product-definition change.
