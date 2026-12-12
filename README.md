# Metadusk Cloud Services (MCS)

**Division:** Metadusk Cloud Services  
**Corporate owner:** Metadusk Inc.  
**Repository model:** Service monorepo  
**Portfolio status:** The service areas are approved in the Metadusk group structure. Individual implementation, deployment and commercial availability require separate evidence.

## Mission

Metadusk Cloud Services provides cloud computing and foundational digital infrastructure for Metadusk and external customers.

## Service portfolio

Every service has an independent workspace under `services/<service-name>/`. Each workspace owns its application code, API contracts, tests, documentation, infrastructure definitions and release lifecycle.

| # | Service | Workspace | Scope |
|---:|---|---|---|
| 1 | Cloud Compute | `services/compute/` | Compute instances, virtual machines and serverless functions |
| 2 | Cloud Storage | `services/storage/` | Object, block and file storage; includes the MIS product workspace |
| 3 | Managed Databases | `services/managed-databases/` | Managed PostgreSQL and other managed database services |
| 4 | Virtual Cloud Networking | `services/virtual-networking/` | Virtual networks, load balancers and private networking |
| 5 | Containers & Kubernetes | `services/containers/` | Container runtime and managed Kubernetes capabilities |
| 6 | Application & Web Hosting | `services/application-hosting/` | Application and website hosting |
| 7 | Cloud Email | `services/email/` | Email infrastructure, including DuskMail and business email |
| 8 | Backup & Disaster Recovery | `services/backup-disaster-recovery/` | Backup, replication and disaster recovery; includes Metadusk Backup |
| 9 | Cloud Management | `services/cloud-management/` | Resource management, billing, usage monitoring and cost optimization |
| 10 | Secrets, Configuration & Certificates | `services/secrets-configuration-certificates/` | Secrets, configuration and certificate management |
| 11 | Cloud Migration | `services/cloud-migration/` | Cloud migration and infrastructure modernization |

See [the service catalogue](docs/SERVICE-CATALOGUE.md) for boundaries and status notes.

## Service monorepo rules

- Each service is independently buildable, testable, versioned and deployable.
- A service owns its internal application, contracts, data migrations, tests, documentation and service-specific infrastructure.
- Services communicate through explicit, versioned APIs or events; they must not import another service's internal implementation.
- Shared code belongs in `shared/` only when it is genuinely reusable and does not encode one service's domain logic.
- CI must identify affected services and run their relevant checks. Deployment of one service must not automatically deploy every other service.
- No cloud resources or billable infrastructure are provisioned by repository scaffolding.

## Ownership boundaries

MCS owns foundational compute, storage, managed databases, hosting and virtual cloud networking. Metadusk Network Services owns the dedicated network, DNS, CDN and edge product portfolio. MIVC owns identity and verification domain contracts; MAS owns authentication; MSOC owns group-wide security operations.

Metadusk Identity Storage (MIS) is a Metadusk-owned product developed within the MCS storage service. MCS owns its engineering and operations; MIVC may integrate through optional, explicit, versioned provider contracts. MIS is not mandatory to MIVC and does not replace DII or MTS.

## Repository layout

- `services/` — independently owned MCS service workspaces.
- `shared/` — minimal cross-service libraries and tooling.
- `infrastructure/` — MCS-wide platform foundations; service-specific IaC stays with its service.
- `docs/` — service catalogue, architecture, governance and operating standards.
- `tests/` — cross-service integration and policy tests; service tests stay inside each service.
- `.github/` — CI, security and repository governance.

See [repository charter](docs/REPOSITORY-CHARTER.md) and [quality/testing plan](docs/QUALITY-AND-TESTING-PLAN.md). A directory or portfolio entry does not imply implementation, deployment, certification or commercial availability.
