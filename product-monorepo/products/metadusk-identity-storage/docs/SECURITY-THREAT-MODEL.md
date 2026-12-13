# MIS Security and Privacy Threat Model

## Assets and trust boundaries
Assets include tenant records, authorization context, encryption keys, audit events and recovery data. Boundaries include client/API, auth-to-tenant authorization, workload-to-DynamoDB, key management/audit services, operator access, backups/exports and optional MIVC integration.

## Threats and controls
| Threat | Required control |
|---|---|
| Cross-tenant access / IDOR | Derive tenant from verified auth context; tenant-scoped keys; deny client tenant overrides; negative tests |
| Excessive AWS permissions | Dedicated workload role; exact table/index ARNs; no routine Scan or wildcard resource |
| Sensitive data leakage | Data minimization; TLS; encryption at rest; log redaction; prohibit credentials/secrets |
| Unauthorized mutation | Conditional writes, version checks, per-operation authorization and audit events |
| Compromised client | Schema validation, rate/payload limits and abuse monitoring |
| Insider misuse | MFA, least privilege, audited break-glass and separation of duties |
| Accidental deletion | Deletion protection, PITR and tested restore |
| Excess retention | Retention schedule, legal hold and deletion evidence |
| Availability/cost abuse | Quotas, throttling, alarms, bounded queries and budgets |

## Production security gates
Complete data classification and privacy review; threat modelling; temporary IAM credentials; TLS and encryption/key rotation; CloudTrail data events and alerts; audit retention/redaction; backup restore tests; tenant isolation and authorization tests; incident response; dependency/secret scanning and SBOM.

This threat model does not authorize credential, private-key or raw identity-document storage. Such data requires separate architecture and approval.
