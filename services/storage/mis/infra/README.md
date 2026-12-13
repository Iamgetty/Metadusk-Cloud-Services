# MIS Infrastructure

Infrastructure for MIS is intentionally not provisioned by this repository scaffold.

## AWS resources to manage through reviewed IaC

- DynamoDB table: `mis-identity-records`.
- Dedicated MIS workload IAM role using temporary credentials.
- Least-privilege DynamoDB policy scoped to the table and explicitly approved indexes.
- CloudTrail data-event coverage and CloudWatch alarms/logging as approved.
- KMS key strategy, rotation and key policy if customer-managed encryption is required.
- Backup/restore runbook and recovery validation.

## Existing manual resource

The operator reported creating `mis-identity-records` in `eu-north-1` and an IAM policy named `MISIdentityRecordsAccess`. These facts have not been independently queried from AWS in this repository workflow. Before production, reconcile the live configuration into version-controlled IaC and verify drift.

## Provisioning gate

Do not create or modify billable AWS resources from this scaffold. Obtain explicit budget and environment approval, review the IaC plan, and apply through an authorized deployment workflow. Never commit account IDs, credentials, access keys or secrets.
