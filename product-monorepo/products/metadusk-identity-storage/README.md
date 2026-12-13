# Metadusk Identity Storage (MIS)

**Corporate product owner:** Metadusk Inc.  
**Engineering and operational division:** Metadusk Cloud Services (MCS)  
**Service capability dependency:** Cloud Storage  
**Status:** Early implementation; not production-ready or commercially available.

MIS is a managed, multi-tenant storage product for approved identity-related records and metadata. External organisations integrate through a versioned HTTPS API or SDK; they never receive direct DynamoDB access or AWS credentials.

## Responsibilities and boundaries

- MCS owns engineering, operations, availability, pricing, support and product lifecycle.
- MIVC may integrate through optional, explicit, versioned provider contracts. MIS is not mandatory to MIVC.
- DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate services.
- MIS is not an identity provider, IAM/authentication platform, verification decision engine or credential vault.
- Tenant data is isolated from other tenants and first-party Metadusk identity data.
- Passwords/hashes, MFA and recovery secrets, private signing keys, access/session tokens and equivalent authentication secrets are prohibited.

## Client delivery

See [the MIS Product Roadmap](ROADMAP.md) for the phased delivery plan and implementation status. See [Client Integration Guide](docs/CLIENT-INTEGRATION-GUIDE.md) for integration and [Storage Lifecycle and Archival](docs/STORAGE-LIFECYCLE-AND-ARCHIVAL.md) for the approved hot/warm/cold storage architecture. The intended customer journey is organisation onboarding, tenant provisioning, server-side application registration, machine-to-machine authentication, API-based record operations, and usage/support management.

Tenant identity must be derived from validated server-side authentication context. A client-supplied tenant ID is never authoritative. Clients cannot access the underlying table directly.

## Product workspace

- `api/` — versioned OpenAPI contract.
- `contracts/` — versioned schemas and provider contracts.
- `src/` — domain service, JWT authentication, HTTP API and storage adapters.
- `infra/` — MIS-specific infrastructure-as-code.
- `tests/` — unit, integration, tenancy, security and conformance tests.
- `docs/` — product definition, data model, threat model, integration guide, API operations and runbooks.
- `Dockerfile` — non-root Node.js container build for the MIS API.

## Initial AWS data store

The operator reported creating DynamoDB table `mis-identity-records` in `eu-north-1` and policy `MISIdentityRecordsAccess`. These AWS resources have not been independently inspected in this repository workflow. Reconcile them into reviewed IaC before production.

The initial adapter uses the documented `PK`/`SK` single-table design, strongly consistent point reads and conditional writes/deletes. It does not expose table scans or create secondary indexes. Runtime role permissions, encryption, PITR, deletion protection, audit logging and restore procedures still require infrastructure implementation and verification.

## Local development

- `npm install`
- `npm run typecheck`
- `npm run build`
- `npm test`

See [API Operations](docs/API-OPERATIONS.md) for JWT issuer configuration, local startup, container usage and client request examples.

## Production gates

Implement and verify authentication issuance/rotation, tenant provisioning, API hosting, audit events, retention/deletion workflows, encryption/key management, backup/restore, monitoring, rate limits, billing/quotas, operational runbooks and cross-tenant negative tests before production.


## Usage metering
Atomic monthly request admission, storage-byte quota enforcement and a leased usage-outbox worker primitive are implemented on the open MIS implementation branch. The worker still requires an approved downstream sink, scheduler and trusted tenant inventory. Duplicate request IDs are rejected; response replay is not implemented. See `docs/USAGE-METERING-AND-QUOTAS.md` and `ROADMAP.md`.


## Tiered storage direction

MIS uses DynamoDB Standard for hot operational records, a separate DynamoDB Standard-IA table for warm records, and Amazon S3 Glacier for cold archival. DynamoDB table class applies to an entire table, so Standard and Standard-IA cannot be mixed per item in the same table. Lifecycle policy evaluation, MCS two-person policy approval, tenant-scoped activity metadata, a verified Query-only lifecycle candidate inventory, suspended-tenant activity baseline backfill, durable archive/restore operation ledgers and resumable transition orchestration are implemented and tested. The S3 Glacier object adapter and restore API/ledger are implemented, but the DynamoDB source/lease adapter, warm Standard-IA adapter, actual lifecycle data movement, restore worker and AWS infrastructure are not. See `docs/STORAGE-LIFECYCLE-AND-ARCHIVAL.md`.
