# Metadusk Identity Storage (MIS)

**Corporate product owner:** Metadusk Inc.  
**Engineering and operational division:** Metadusk Cloud Services (MCS)  
**Status:** Early implementation; not production-ready or commercially available.

MIS is a managed, multi-tenant store for approved identity-related records and metadata. External organisations integrate through a versioned HTTPS API/SDK. They never receive direct DynamoDB access or AWS credentials.

## Responsibilities and boundaries

- MCS owns engineering, operations, availability, pricing, support and product lifecycle.
- MIVC may integrate through optional, explicit, versioned provider contracts; MIS is not mandatory.
- DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate.
- MIS is not an identity provider, IAM/authentication platform, verification decision engine or credential vault.
- Tenant identity is derived from verified server-side authentication context.
- Passwords/hashes, MFA/recovery secrets, private signing keys, access/session tokens and equivalent authentication secrets are prohibited.
- Raw identity documents require a separate approved object-storage design.

## Delivery roadmap

Delivery is governed by three programmes: Programme 1 (Stages 0–4: Foundation and Core Platform), Programme 2 (Stages 5–6: Governance and Production Operations), and Programme 3 (Stages 7–8: Developer and Customer Launch). Programme 1 is the active priority and must pass its exit gate before Programme 2 begins. See [Master Roadmap](ROADMAP.md) for batches, implementation status, PR dependencies and execution order. See [Client Integration Guide](docs/CLIENT-INTEGRATION-GUIDE.md), [Storage Lifecycle and Archival](docs/STORAGE-LIFECYCLE-AND-ARCHIVAL.md), [DII Machine Identity Contract](docs/DII-MACHINE-IDENTITY-INTEGRATION.md) and [Tenant Onboarding Runbook](docs/TENANT-ONBOARDING-RUNBOOK.md).

## Product workspace

- `api/` — versioned OpenAPI contract.
- `contracts/` — versioned schemas and provider contracts.
- `src/` — API, domain services, auth, DynamoDB/S3 adapters and worker logic.
- `infra/` — reviewed MIS infrastructure definitions and deployment controls.
- `tests/` — unit, API, tenancy, security, concurrency and adapter tests.
- `docs/` — product definition, data model, threat model, integration, operations and lifecycle docs.

## Current implementation

The open PR #6 branch contains a tenant-scoped record API, JWT/JWKS authentication, DynamoDB hot-store adapter, tenant metadata/control-plane domain, atomic usage/storage quotas, usage outbox worker primitive, lifecycle policy/activity/inventory/backfill, durable archival transition orchestration, S3 Glacier adapter, restore API/ledger and standalone restore worker logic.

This is implementation code, not proof of a production service. The tenant operator workflow, usage sink/scheduler, warm Standard-IA adapter, archive-aware customer reads, restore rehydration, retention/export/deletion workflows, production AWS configuration, production worker scheduling and security/operational qualification remain incomplete.

## AWS boundary

The existing DynamoDB hot table `mis-identity-records` was inspected read-only on 2026-12-13: ACTIVE in `eu-north-1`, PAY_PER_REQUEST, STANDARD, PK/SK String, deletion protection enabled, PITR enabled for 35 days and zero items. No warm table, MIS archive bucket or MIS-specific KMS alias was found. See [AWS Environment Baseline](docs/AWS-ENVIRONMENT-BASELINE.md). No AWS resources or policies were changed; real AWS integration and reviewed IaC remain outstanding.

## Local development

- `npm install`
- `npm run typecheck`
- `npm run build`
- `npm test`

See [API Operations](docs/API-OPERATIONS.md) for runtime configuration. CI status is tracked on the current PR #6 head; passing repository tests, including DynamoDB Local, does not constitute real AWS integration or production-readiness evidence.
