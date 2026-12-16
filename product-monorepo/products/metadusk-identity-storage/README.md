# Metadusk Identity Storage (MIS)

**Corporate product owner:** Metadusk Inc.  
**Engineering and operational division:** Metadusk Cloud Services (MCS)  
**Status:** Early implementation; not production-ready or commercially available.

MIS is a managed, multi-tenant store for approved identity-related records and metadata. External organisations integrate through a versioned HTTPS API/SDK. They never receive direct DynamoDB access or AWS credentials.

## Responsibilities and boundaries

- MCS owns engineering, operations, availability, pricing, support and product lifecycle.
- DII integrates through explicit, versioned provider contracts. MIS must be a supported and qualified selectable option in the DII launch release, but remains optional per customer and is not a universal runtime dependency.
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

The open PR #6 branch contains a tenant-scoped record API, JWT/JWKS authentication, DynamoDB hot-store adapter, separate MCS operator API with two-person tenant activation and transactional audit, tenant-wide distributed rate limiting, atomic usage/storage quotas, sanitized usage outbox with generic HTTPS sink adapter and audited dead-letter replay, suspended-tenant usage-counter reconciliation with audit history, lifecycle policy/activity/inventory/backfill, durable archival transitions, S3 Glacier adapter, archive-aware customer reads, warm/cold rehydration, restore API/ledger/worker, bounded restore-expiry worker and an MCS-approved-rate-card cost estimator.

This is implementation code, not proof of a production service. Remaining Programme 1 gaps include the approved MAS issuer integration and DII-to-MAS authorization hand-off, external organisation review workflow, exact historical write-response replay after a later record version supersedes the result, approved usage endpoint and scheduler/inventory, retrieval rate-card approval and customer quote acknowledgement, warm/cold AWS resources and real AWS qualification. Retention/export/deletion, production security and operational qualification remain later programme gates.

### Optional DII metadata provider

A separate DII-to-MIS machine-to-machine boundary is being added in `src/dii-metadata-provider.ts`. It uses a dedicated service-token verifier configuration, verified tenant/principal claims, the DII adapter's `/v1/dii/metadata/{group}/{method}` route and `{ok:true, tenantId, result}` envelope. Each operation must register argument and result validators as well as a handler. Readiness fails closed until every non-secret v1 operation is implemented. Credential-verifier operations remain outside MIS and require a separate secret provider.

The API server accepts an explicitly composed `diiMetadataHandler`; no DII handler registry is configured by default, no endpoint is activated, and no MAS-issued DII service token has been provisioned. See [DII Metadata Provider Contract](contracts/DII-METADATA-PROVIDER-V1.md). This provider boundary is partial implementation, not DII conformance or production qualification.

## AWS boundary

The existing DynamoDB hot table `mis-identity-records` was inspected read-only on 2026-12-13: ACTIVE in `eu-north-1`, PAY_PER_REQUEST, STANDARD, PK/SK String, deletion protection enabled, PITR enabled for 35 days and zero items. No warm table, dedicated MIS archive bucket or MIS-specific KMS alias was found. See [AWS Environment Baseline](docs/AWS-ENVIRONMENT-BASELINE.md). No AWS resources or policies were changed; real AWS integration and reviewed IaC remain outstanding.

## Local development

- `npm install`
- `npm run typecheck`
- `npm run build`
- `npm test`

See [API Operations](docs/API-OPERATIONS.md), [Usage Metering and Quotas](docs/USAGE-METERING-AND-QUOTAS.md) and [Usage Event Sink Contract](docs/USAGE-EVENT-SINK-CONTRACT.md) for runtime configuration and worker contracts. CI status is tracked on the current PR #6 head; passing repository tests, including DynamoDB Local, does not constitute real AWS integration or production-readiness evidence.
