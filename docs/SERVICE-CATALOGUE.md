# MCS Service Catalogue

This catalogue records the approved service areas in the Metadusk Cloud Services charter. These are portfolio definitions, not claims that the services are implemented, deployed or commercially available.

| # | Service | Directory | Included capabilities | Named product |
|---:|---|---|---|---|
| 1 | Cloud Compute | `services/compute/` | Compute instances, virtual machines, serverless functions | — |
| 2 | Cloud Storage | `services/storage/` | Object, block and file storage; managed identity-related data storage | Metadusk Identity Storage (MIS) |
| 3 | Managed Databases | `services/managed-databases/` | Managed PostgreSQL and other managed database engines | — |
| 4 | Virtual Cloud Networking | `services/virtual-networking/` | Customer virtual networks, load balancers and private networking | — |
| 5 | Containers & Kubernetes | `services/containers/` | Container runtime, orchestration and managed Kubernetes | — |
| 6 | Application & Web Hosting | `services/application-hosting/` | Application hosting, web hosting and deployment runtime | — |
| 7 | Cloud Email | `services/email/` | Email infrastructure, mailboxes and business email | DuskMail |
| 8 | Backup & Disaster Recovery | `services/backup-disaster-recovery/` | Backup, replication, restore and disaster recovery | Metadusk Backup |
| 9 | Cloud Management | `services/cloud-management/` | Resource lifecycle, metering, billing, usage visibility and cost optimization | — |
| 10 | Secrets, Configuration & Certificates | `services/secrets-configuration-certificates/` | Secret storage, configuration delivery and certificate lifecycle | — |
| 11 | Cloud Migration | `services/cloud-migration/` | Migration assessment, planning, transfer and modernization | — |

## Ownership and exclusions

MCS owns foundational cloud compute, storage, managed databases, hosting and virtual cloud networking. Metadusk Network Services owns the dedicated network, DNS, CDN and edge product portfolio. MCS virtual networking is the foundational customer-cloud networking capability; it does not absorb the separate Network Services division.

MIVC owns identity and verification domain contracts. MIS is a Metadusk-owned product developed within the MCS storage service; MIVC may consume it through optional, explicit, versioned provider contracts. MIS does not replace DII or MTS and is not a credential vault.

MAS owns authentication, and MSOC owns group-wide security operations. MCS remains responsible for securing and operating its own cloud platform.

## Status discipline

A service directory or named product is a workspace and portfolio declaration only. Implementation, test completion, deployment, operational readiness and commercial availability must each be evidenced separately. No service scaffold authorizes cloud provisioning or billable resources.
