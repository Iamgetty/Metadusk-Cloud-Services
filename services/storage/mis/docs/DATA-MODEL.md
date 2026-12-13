# MIS Initial Data Model (DynamoDB)

**Status:** Proposed logical model. Validate against approved use cases before production.

## Design goals

- Every customer-owned record is scoped to a tenant.
- Application-generated opaque identifiers are used in keys; do not put email addresses, phone numbers, government identifiers or other direct identifiers in keys.
- Use point reads and bounded queries. Do not grant routine application roles table Scan.
- Keep authentication credentials and verification decisions outside MIS.
- Store only fields required by a documented purpose and retention schedule.

## Table

| Setting | Initial value |
|---|---|
| Table | `mis-identity-records` |
| Partition key | `PK` (String) |
| Sort key | `SK` (String) |
| Capacity | On-demand |
| Encryption | Enabled at rest |
| PITR | Enabled |
| Deletion protection | Enabled |

## Key conventions

Primary key:
- `PK = TENANT#<tenant-id>#IDENTITY#<identity-id>`
- `SK = PROFILE#<profile-name>` for a current profile projection
- `SK = RECORD#<record-type>#<record-id>` for an independently addressable record
- `SK = VERSION#<record-type>#<record-id>#<version-id>` for immutable version history
- `SK = METADATA` for minimal identity metadata

Example (synthetic identifiers only):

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

## Required common attributes

- `entityType`: item discriminator.
- `schemaVersion`: integer schema version.
- `createdAt`, `updatedAt`: UTC RFC 3339 timestamps.
- `createdBy`, `updatedBy`: opaque actor identifiers where applicable.
- `retentionClass`: approved retention policy identifier.
- `expiresAt`: optional Unix epoch seconds only when TTL behavior is approved for that record class.
- `version`: monotonically increasing application version for mutable projections.

## Tenant isolation

The authenticated service context supplies tenant ID. The API must derive the tenant key prefix from that trusted context, never accept an arbitrary tenant ID as authorization. Every read, write, update and delete must enforce tenant scope. Cross-tenant access tests are mandatory.

## Indexes

Do not add GSIs until a documented access pattern requires one. Any secondary index must use opaque, non-PII keys, have a defined tenant boundary, and be included in IAM resource scoping and privacy review.

## Data exclusions

Never store passwords or password hashes, MFA/recovery secrets, private signing keys, access tokens, session tokens, raw payment credentials, or unreviewed identity-document images in this table. Binary documents require a separately approved object-storage design, malware scanning, encryption/key management, retention and access controls.

## Concurrency and deletion

Use conditional writes/version checks to prevent lost updates. Record changes with an audit event that excludes sensitive field values. Deletion must follow the approved retention/legal-hold policy and cover replicas, indexes, backups and exports according to documented lifecycle guarantees.
