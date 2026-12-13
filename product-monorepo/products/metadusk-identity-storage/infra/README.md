# MIS infrastructure

This directory contains product-specific infrastructure only. It must remain under the MIS product workspace.

## Runtime configuration

- `MIS_IDENTITY_RECORDS_TABLE`: exact DynamoDB table name.
- `AWS_REGION`: deployment region; defaults in the local repository factory to `eu-north-1`.

The application uses the AWS SDK default credential provider chain. In AWS, attach a dedicated workload IAM role. Do not configure static access keys in source, images, environment files or CI logs.

## Minimum data-plane permissions

The current repository adapter requires only:
- `dynamodb:GetItem`
- `dynamodb:PutItem`
- `dynamodb:DeleteItem`
- `dynamodb:Query` (for tenant/identity-partition record pagination)
- `dynamodb:TransactWriteItems` (for atomic usage event and aggregate updates)

Scope these actions to the exact MIS table ARN. No `Scan`, `UpdateTable`, index, backup or administrative permissions are required by the current adapters. Tenant metadata uses the same table with a separate `TENANT#<tenant-id>` partition and does not require a new table or index. Add permissions only alongside a reviewed feature and tests.

## Required deployment controls before production

- DynamoDB encryption at rest with an approved KMS key and rotation policy.
- Point-in-time recovery and deletion protection enabled and independently verified.
- CloudTrail data events and application audit events with sensitive values excluded.
- Workload role trust policy restricted to the intended runtime.
- Network/API protection, request authentication, quotas and rate limiting.
- Alarm coverage for throttling, errors, latency and spend.
- Tested backup restore, tenant export and deletion/retention procedures.
- Infrastructure-as-code plan reviewed before applying changes.

No AWS infrastructure is created by this repository scaffold. The reported `mis-identity-records` table and `MISIdentityRecordsAccess` policy must be imported/reconciled into IaC rather than assumed to match these requirements.
