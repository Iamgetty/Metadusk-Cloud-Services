# Metadusk Cloud Services (MCS)

**Division:** Metadusk Cloud Services  
**Corporate owner:** Metadusk  
**Repository model:** Product monorepo  
**Portfolio status:** Approved in the group structure; implementation and commercial availability are tracked separately.

## Mission
Cloud computing and foundational digital infrastructure.

## Product portfolio
- **Metadusk Identity Storage (MIS):** `products/metadusk-identity-storage/`
- **DuskMail:** planned product workspace.
- **Metadusk Backup:** planned product workspace.

Each product is developed within its own `products/<product-name>/` directory. Product code, contracts, tests, documentation, and product-specific infrastructure belong inside that product boundary. Shared tooling and cross-product capabilities belong in `shared/` and must not become hidden product dependencies.

## Scope
Compute and serverless; object, block and file storage; managed databases; virtual networks and load balancers; containers/Kubernetes; application hosting; email infrastructure including DuskMail; backup and disaster recovery; resource management, billing and cost optimization; secrets, configuration and certificate management; cloud migration; managed identity-data storage.

## Ownership boundary
MCS owns foundational compute, storage, managed databases and hosting, including MIS. Network Services owns the dedicated network/edge portfolio. MIVC owns identity and verification domain contracts and may integrate with MIS as an optional customer-selected storage provider; it does not own or require MIS. MAS owns authentication, and MSOC owns group-wide security operations.

See [repository charter](docs/REPOSITORY-CHARTER.md), [MIS product workspace](products/metadusk-identity-storage/README.md), and [quality/testing plan](docs/QUALITY-AND-TESTING-PLAN.md). Repository structure does not imply that a product has been implemented, deployed, or made commercially available.
