# MCS — Repository Charter

## Mission
Cloud computing and foundational digital infrastructure for Metadusk and external customers.

## Repository model
This repository is a **product monorepo**, not a service monorepo. The primary unit of ownership and development is a product directory under `products/`. Each product must be independently understandable and buildable within its own directory, with its own code, product contracts, tests, documentation, and product-specific infrastructure definitions.

## Product portfolio
- `products/metadusk-identity-storage/` — Metadusk Identity Storage (MIS).
- DuskMail and Metadusk Backup may receive their own product directories when their product workspaces are authorized and ready.

## Product boundaries
Product-specific implementation belongs inside the relevant `products/<product-name>/` directory. Avoid a top-level `services/` layout that organizes the repository around deployable service components instead of customer-facing products.

Cross-product libraries, shared developer tooling, and reusable platform capabilities belong in `shared/`. Shared components must remain genuinely reusable and must not become a dumping ground for product-specific code. Repository-wide governance, CI, and quality policy belong in `.github/` and `docs/`.

## Planned layout
- `products/`: independently developed product workspaces; each product owns its internal application, packages/contracts, tests, docs, and product-specific infrastructure.
- `shared/`: reviewed cross-product libraries and tooling only.
- `infrastructure/`: reviewed MCS-wide infrastructure-as-code and platform foundations; no resources provisioned by repository setup.
- `docs/`: repository-wide architecture, portfolio catalogue, governance, and operating standards.
- `tests/`: repository-level integration and cross-product policy tests only; product tests remain within each product directory.
- `.github/`: governance and CI workflows.

## MIS ownership and ecosystem boundaries
MCS owns foundational compute, storage, managed databases and hosting, including the MIS product. Network Services owns DNS, CDN, edge, routing and customer-facing connectivity products. MSOC owns group-wide security operations; MCS remains responsible for secure operation of its platform. MIVC owns identity and verification domain contracts and integrations; MAS owns authentication. MIVC may use MIS through an explicit, optional provider integration, but MIS is an MCS product and is not a prerequisite for MIVC.

DII (Metadusk Identity) and MTS (Metadusk Trust Services) remain separate production services. MIS must not duplicate their responsibilities or become a credential vault.

## Required design records
Before provisioning, document region strategy, tenancy/isolation, network boundaries, IAM, encryption/key ownership, data residency, backup/restore, availability targets, metering/billing, cost controls, incident ownership, service limits and teardown. Repository setup provisions no resources.

## Quality
Future checks should include infrastructure static validation, policy/security scanning, product-level tests, cross-product integration, isolation, backup/restore, failure-injection, load/cost, deployment and rollback validation. No test may create billable resources without explicit approval and cleanup plan.
