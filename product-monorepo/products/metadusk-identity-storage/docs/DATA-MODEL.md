# MIS Initial DynamoDB Data Model

**Status:** Proposed logical model. Validate against approved use cases before production.

## Table
- Name: `mis-identity-records`
- Partition key: `PK` (String)
- Sort key: `SK` (String)
- Billing: on-demand
- PITR and deletion protection: enable and verify in the target environment.

## Key convention
- `PK = TENANT#<tenant-id>#IDENTITY#<identity-id>`
- `SK = PROFILE#<profile-name>`
- `SK = RECORD#<record-id>` for API-managed records; `recordType` is a regular item attribute so the API can query all records for one identity without a Scan.
- `SK = VERSION#<record-type>#<record-id>#<version-id>`

Use opaque generated identifiers only. Never place email, phone, government identifiers or other direct identifiers in keys.

Example synthetic item:
```json
{
  "PK": "TENANT#tnt_01#IDENTITY#idn_01",
  "SK": "PROFILE#PRIMARY",
  "entityType": "IDENTITY_PROFILE",
  "schemaVersion": 1,
  "status": "ACTIVE",
  "createdAt": "2026-12-13T00:00:00Z",
  "updatedAt": "2026-12-13T00:00:00Z"
}
```

Common attributes: `entityType`, `schemaVersion`, UTC `createdAt`/`updatedAt`, opaque actor IDs, approved `retentionClass`, optional TTL `expiresAt`, and application version.

Tenant ID must come from verified server-side authorization context, never from an untrusted request field. Every read/write/update/delete must enforce tenant scope. Add GSIs only for documented access patterns and scope IAM accordingly. Avoid routine table Scan.

Never store passwords/hashes, MFA/recovery secrets, private signing keys, access/session tokens or unreviewed identity-document images here. Use conditional writes/version checks. Deletion must account for replicas, indexes, backups and exports under the approved retention policy.
