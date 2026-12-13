# MIS Security and Privacy Threat Model

**Status:** Initial threat register; must be reviewed against the final architecture and data classification.

## Assets

- Tenant identity metadata and approved identity records.
- Tenant ownership and authorization context.
- Encryption keys and service credentials.
- Audit events, retention state and recovery data.
- Availability and integrity of stored records.

## Trust boundaries

1. Customer/client to MIS API.
2. API authentication context to tenant authorization.
3. MIS application role to DynamoDB.
4. MIS to key-management, audit and monitoring services.
5. Operator/admin access to production resources.
6. Backup/export paths and any optional MIVC provider integration.

## Primary threats and required controls

| Threat | Required control |
|---|---|
| Cross-tenant data access (IDOR/confused deputy) | Derive tenant from verified auth context; tenant-scoped keys; deny client-supplied tenant overrides; negative cross-tenant tests |
| Excessive AWS permissions | Dedicated workload role; table/index ARN scope; no routine Scan, wildcard resource or IAM admin permissions |
| Sensitive data leakage | Data minimization; no secrets/credentials in MIS; TLS; encryption at rest; redact logs and traces |
| Unauthorized record mutation | Conditional writes, version checks, authorization on every operation, immutable audit events |
| Malicious or compromised client | Authentication at API boundary, schema validation, rate limits, payload limits, abuse monitoring |
| Insider/operator misuse | Least privilege, MFA for human access, audited break-glass, separation of duties |
| Accidental deletion/ransomware | Deletion protection, PITR, tested restore procedure, restricted change permissions |
| Data retained beyond purpose | Per-class retention schedule, deletion workflows, legal-hold controls and deletion evidence |
| API/provider contract drift | Versioned schemas, compatibility tests, explicit opt-in integration |
| Availability/cost abuse | Request quotas, throttling, alarms, bounded queries, budgets and capacity monitoring |

## Security requirements before production

- Complete data classification, privacy impact assessment and regional/residency review.
- Complete STRIDE-style threat modelling for API, workload identity, tenant isolation and operations.
- Use AWS IAM roles/temporary credentials; no static access keys in application code or repository.
- Enforce TLS in transit and encryption at rest; assess customer-managed KMS keys and rotation requirements.
- Restrict DynamoDB actions to the exact table and approved indexes; deny Scan unless a separately approved operational workflow requires it.
- Enable CloudTrail data events for the table where supported/approved and configure alerting for sensitive administrative changes.
- Define audit event integrity, retention, access and redaction.
- Test backup restoration, deletion behavior, tenant isolation, authorization failures and incident response.
- Establish patching, dependency scanning, secret scanning, SBOM and security release gates.

## Out of scope

This threat model does not authorize storage of credentials, private keys, raw identity-document images or regulated data. Those require separate architecture and approval.
