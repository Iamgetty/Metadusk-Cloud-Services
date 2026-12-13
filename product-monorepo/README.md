# Metadusk Cloud Services — Product Monorepo

This directory contains customer-facing products owned by Metadusk and engineered/operated by MCS. It is separate from the MCS service monorepo under `services/`.

Each product owns its application code, APIs/BFF where justified, contracts, tests, documentation and product-specific deployment definitions. Shared libraries must remain genuinely reusable.

## Products

- `products/metadusk-identity-storage/` — Metadusk Identity Storage (MIS).
- Additional MCS products receive their own independent directories as approved.

A product directory does not imply implementation, deployment, certification or commercial availability.
