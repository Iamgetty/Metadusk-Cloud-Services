# MIS AWS Environment Baseline

**Inspection date:** 2026-12-13  
**Scope:** read-only inspection of the AWS environment in `eu-north-1` and account-level S3 bucket names.  
**Changes made:** none. No resources, policies, keys, buckets, tables, data or deployments were created, modified or deleted.

## Existing hot table

The existing DynamoDB table `mis-identity-records` was successfully described.

| Attribute | Observed value |
|---|---|
| Region | `eu-north-1` |
| Status | ACTIVE |
| Partition/sort keys | `PK` (String), `SK` (String) |
| Billing | PAY_PER_REQUEST |
| Table class | STANDARD |
| Deletion protection | Enabled |
| Item count at inspection | 0 |
| Table size at inspection | 0 bytes |
| Point-in-time recovery | ENABLED, 35-day recovery window |
| TTL | DISABLED |
| `SSEDescription` | No explicit SSE description returned by DescribeTable |
| Stream specification | None returned |

The table is an appropriate existing hot-tier starting point. Its current empty state means there is no production data migration required at this baseline.

PITR and deletion protection are positive controls. Before production, MCS must verify the exact encryption-at-rest key configuration and decide whether a customer-managed KMS key is required for the confidential identity-data classification. This inspection did not change encryption settings.

## Other storage resources

- DynamoDB `ListTables` in `eu-north-1` returned only `mis-identity-records`; no warm Standard-IA table exists yet.
- S3 `ListBuckets` returned one bucket named for Metadusk Trust Services production artifacts. It is not an MIS archive bucket and must not be repurposed for MIS.
- No MIS-specific KMS alias was present in the alias listing.
- No dedicated MIS Glacier archive bucket or warm table was identified.

## Programme 1 implications

1. Keep `mis-identity-records` as the hot table; the repository's PK/SK design matches it.
2. Warm tier requires a separate table configured as `STANDARD_INFREQUENT_ACCESS`; this is not yet provisioned.
3. Cold tier requires a dedicated private S3 bucket and dedicated KMS key/policy; do not reuse the MTS production artifact bucket or its keys.
4. The application and CI implementation can be completed without provisioning these resources. End-to-end AWS qualification and production source-cleanup enablement remain gated on reviewed IaC, IAM and archive-read configuration.
5. Keep `MIS_ARCHIVE_READS_ENABLED=false` until the customer API is deployed with the matching archive read/rehydration adapter and the AWS integration/recovery tests pass.

## Evidence boundary

This baseline records read-only AWS API results. It is not an IAM policy review, KMS key-policy review, S3 bucket-policy review, penetration test or production readiness approval. No assumptions should be made about other AWS accounts or regions from this inspection.
