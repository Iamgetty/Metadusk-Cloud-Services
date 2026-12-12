# MIS Product Definition

## Purpose

Metadusk Identity Storage (MIS) is a managed storage product for applications and organizations that need controlled, durable storage for approved identity-related records and metadata.

MIS provides storage capabilities with explicit tenancy, security, lifecycle, portability and operational controls. It is not an identity provider, authentication system, verification decision engine or credential vault.

## Ownership

- Metadusk Inc. is the corporate product owner.
- MCS owns product engineering, platform operations, availability, pricing, support and lifecycle.
- MIVC owns identity and verification domain contracts and may integrate with MIS through optional, explicit, versioned provider contracts.
- MIVC must remain able to use other conformant, customer-selected storage providers. MIS is optional, not mandatory or assumed to be the default.
- DII and MTS remain separate services and retain their existing responsibilities.

## Product principles

1. **Optional adoption:** no Metadusk product, including MIVC, may silently require MIS.
2. **Customer data separation:** tenant data must be logically and operationally separated from first-party Metadusk identity data and other tenants.
3. **Provider independence:** MIVC integrations use explicit, versioned contracts independent of MIS internals.
4. **No credential-vault role:** MIS does not store passwords, password hashes, MFA secrets, recovery secrets, private signing keys or equivalent authentication secrets.
5. **Explicit durability:** durable state uses an approved durable provider and defined consistency/recovery behavior; fail closed if none is configured.
6. **Portability:** document export, retention, deletion and migration paths.
7. **Security by design:** tenant isolation, encryption, key management, least privilege, auditability and operational monitoring are launch requirements.

## Candidate capabilities

- Tenant-isolated storage for approved identity metadata and records.
- Versioned APIs and provider contracts.
- Encryption and key rotation.
- Lifecycle, retention, deletion and export.
- Backup, restore and disaster recovery.
- Data residency and regional placement where supported.
- Audit events, usage metering and service limits.

These are candidate capabilities, not claims that they currently exist.

## Exclusions

MIS is not an identity provider, IAM/authentication platform, KYC/AML or verification decision engine, credential vault, or replacement for DII or MTS.

## Launch gates

Before production claims or customer availability, approve and validate use cases, data classification, tenancy model, threat model, authorization, encryption/key management, data lifecycle, regional strategy, backup/restore, service objectives, capacity, metering, pricing, support, incident response, and MIVC provider conformance tests for any advertised integration.

No cloud resources may be provisioned without explicit approval.
