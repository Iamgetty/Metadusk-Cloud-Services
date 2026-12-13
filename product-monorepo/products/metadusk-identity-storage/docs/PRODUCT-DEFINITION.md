# MIS Product Definition

## Purpose
Managed storage for approved identity-related records and metadata with explicit tenancy, lifecycle, portability and operational controls.

## Ownership
- Metadusk Inc.: corporate product owner.
- MCS: engineering, platform operations, availability, pricing, support and lifecycle.
- MIVC: identity/verification domain contracts; optional consumer through versioned provider contracts.
- DII and MTS: separate services with their own responsibilities.

## Principles
1. Optional adoption; no Metadusk product silently depends on MIS.
2. Strong tenant isolation, including separation from first-party Metadusk data.
3. Provider-independent, versioned integration contracts.
4. No credential-vault function.
5. Explicit durability, consistency and recovery behavior.
6. Portability, retention, deletion and export controls.
7. Least privilege, encryption, key management and auditability.

## Candidate capabilities
Tenant-isolated metadata storage, versioned APIs, encryption and key rotation, lifecycle/retention/deletion/export, backup/restore, residency controls, audit events, metering and service limits. These are planned capabilities, not implemented claims.

## Exclusions
MIS is not an identity provider, IAM/authentication platform, KYC/AML decision engine, credential vault, or replacement for DII or MTS.

## Launch gates
Approve use cases, data classification, tenancy, threat model, authorization, encryption/key management, lifecycle, regional strategy, backup/restore, SLOs, capacity, metering, pricing, support, incident response and provider conformance tests.
