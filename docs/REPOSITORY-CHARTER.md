# MCS — Repository Charter

## Mission
Cloud computing and foundational digital infrastructure for Metadusk and external customers.

## Portfolio
Compute instances, virtual machines, serverless functions, object/block/file storage, managed PostgreSQL and other managed databases, virtual networks, load balancers, private networking, containers/Kubernetes, application/web hosting, email infrastructure including DuskMail, Metadusk Backup, Metadusk Identity Storage (MIS), disaster recovery and replication, resource management, billing/usage monitoring, cost optimization, secrets/configuration/certificate management, migration and modernization.

## Boundaries
MCS owns foundational compute, storage, managed databases and hosting, including the MIS product. Network Services owns DNS, CDN, edge, routing and customer-facing connectivity products. MSOC owns group-wide security operations; MCS remains responsible for secure operation of its platform. MIVC owns identity and verification domain contracts and integrations; MAS owns authentication. MIVC may use MIS through an explicit, optional provider integration, but MIS is an MCS product and is not a prerequisite for MIVC.

## Planned layout
- `docs/`: platform architecture, service catalogue and operations.
- `services/`: approved cloud service components, created when authorized.
- `infrastructure/`: reviewed infrastructure-as-code; no resources provisioned by repository setup.
- `modules/`: reusable platform modules.
- `tests/`: unit, integration, policy, infrastructure and resilience suites.
- `.github/`: governance and CI.

## Required design records
Before provisioning, document region strategy, tenancy/isolation, network boundaries, IAM, encryption/key ownership, data residency, backup/restore, availability targets, metering/billing, cost controls, incident ownership, service limits and teardown. Repository setup provisions no resources.

## Quality
Future checks should include infrastructure static validation, policy/security scanning, module tests, isolated integration, network/isolation, backup/restore, failure-injection, load/cost, deployment and rollback validation. No test may create billable resources without explicit approval and cleanup plan.
