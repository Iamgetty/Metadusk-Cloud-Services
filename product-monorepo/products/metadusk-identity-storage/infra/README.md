# MIS Infrastructure

Manage MIS-specific infrastructure through reviewed IaC. Reconcile the existing manually created DynamoDB table and IAM policy into IaC before production. Do not provision billable resources without explicit budget approval.

Expected resources include DynamoDB, a dedicated workload IAM role, CloudTrail data-event coverage, CloudWatch alarms/logging and an approved KMS strategy. Use temporary role credentials; never commit secrets.
