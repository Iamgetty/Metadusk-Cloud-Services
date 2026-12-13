# MCS — Repository Charter

## Mission

Cloud computing and foundational digital infrastructure for Metadusk and external customers.

## Repository model

This repository is a **service monorepo**. The primary unit of engineering ownership and release is an independently buildable and deployable service under `services/<service-name>/`. A service owns its application code, API/event contracts, data migrations, tests, documentation, observability and service-specific infrastructure.

A monorepo does not mean a monolithic runtime or a single release. Services retain independent build, test, version, deployment, rollback and operational lifecycles.

## Service catalogue

1. `services/compute/` — Cloud Compute.
2. `services/storage/` — Cloud Storage, including the MIS product workspace.
3. `services/managed-databases/` — Managed Databases.
4. `services/virtual-networking/` — Virtual Cloud Networking.
5. `services/containers/` — Containers & Kubernetes.
6. `services/application-hosting/` — Application & Web Hosting.
7. `services/email/` — Cloud Email, including DuskMail.
8. `services/backup-disaster-recovery/` — Backup & Disaster Recovery, including Metadusk Backup.
9. `services/cloud-management/` — Cloud Management, billing, metering and cost optimization.
10. `services/secrets-configuration-certificates/` — Secrets, Configuration & Certificates.
11. `services/cloud-migration/` — Cloud Migration and modernization.

The authoritative scope and division boundaries are recorded in [SERVICE-CATALOGUE.md](SERVICE-CATALOGUE.md).

## Service boundaries

- A service must own its runtime, domain logic, data ownership, migrations, tests, API/event contracts, operational documentation and release lifecycle.
- Services must not import one another's internal application or domain code.
- Cross-service communication uses explicit, versioned API or event contracts.
- Do not create a separate deployable service merely to mirror a folder or capability; each service must have a clear operational boundary.
- Service-specific infrastructure-as-code belongs inside that service. MCS-wide foundations belong in `infrastructure/`.
- Shared code belongs in `shared/` only when genuinely cross-service. Avoid shared domain models and grab-bag packages that couple service releases.
- CI should detect affected services and run their checks. A service's release must not require unrelated services to deploy.

## Planned layout

- `services/`: independently buildable and deployable service workspaces; each owns its application, contracts, tests, docs and service-specific infrastructure.
- `shared/`: minimal cross-service libraries and developer tooling.
- `infrastructure/`: reviewed MCS-wide infrastructure-as-code and platform foundations; no resources provisioned by repository setup.
- `docs/`: repository-wide architecture, service catalogue, governance and operating standards.
- `tests/`: cross-service integration and repository policy tests only; service tests remain within each service.
- `.github/`: governance and CI workflows.

## MIS ownership and ecosystem boundaries

Metadusk Identity Storage (MIS) is a Metadusk-owned product developed within `services/storage/`. MCS owns MIS engineering, platform operations, availability, pricing, support model and lifecycle. MIVC owns identity and verification domain contracts and may integrate with MIS through optional, explicit, versioned provider contracts; MIVC does not own or require MIS.

DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate production services. MIS must not duplicate their responsibilities or become a credential vault. Customer identity data must be separated from first-party Metadusk identity data and other tenants.

## Division boundaries

MCS owns foundational compute, storage, managed databases, hosting and virtual cloud networking. Metadusk Network Services owns the dedicated network, DNS, CDN and edge product portfolio. MIVC owns identity and verification; MAS owns authentication; MSOC owns group-wide security operations.

## Required design records

Before provisioning, document region strategy, tenancy/isolation, network boundaries, IAM, encryption/key ownership, data residency, backup/restore, availability targets, metering/billing, cost controls, incident ownership, service limits and teardown. Repository setup provisions no resources.

## Quality

Checks should include service-level build and unit tests, API/event contract validation, dependency-boundary enforcement, integration tests, infrastructure static validation, policy/security scanning, isolation, backup/restore, failure-injection, load/cost, deployment and rollback validation. No test may create billable cloud resources without explicit approval and a cleanup plan.
