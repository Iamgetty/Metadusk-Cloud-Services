# MIS Tenant Control Plane

## Purpose
The tenant control plane is an MCS-operated administrative capability for creating and managing MIS customer tenant metadata. It is not part of the public client record API and must not be exposed through the customer JWT routes.

## Trust boundary
- Calls require a trusted MCS internal identity with the `mcs.mis.tenants.manage` scope.
- Customer credentials and `mis.records.*` scopes are insufficient.
- The actor ID comes from authenticated MCS context, never from a request body.
- Client application registration, credential issuance, signing keys and token lifecycle remain with DII or another approved machine-identity issuer. MIS does not issue credentials.

## Metadata and storage
Tenant metadata is stored in the existing `mis-identity-records` table using a separate key namespace:
- `PK = TENANT#<tenant-id>`
- `SK = METADATA`

Identity record partitions remain `TENANT#<tenant-id>#IDENTITY#<identity-id>`; the namespaces do not overlap. This implementation adds no table, index or AWS resource.

Stored metadata includes opaque tenant ID, display name, selected AWS region, retention policy days, storage-byte limit, monthly admitted-request limit, lifecycle status, version, timestamps and opaque operator IDs. A null monthly request limit means unlimited admission. Limits are assigned only by MCS and are never accepted from customer record API requests. Metadata does not contain credentials, identity documents or end-user identity records.

## Lifecycle
- `PROVISIONING` → `ACTIVE` or `DELETION_PENDING`
- `ACTIVE` → `SUSPENDED` or `DELETION_PENDING`
- `SUSPENDED` → `ACTIVE` or `DELETION_PENDING`
- `DELETION_PENDING` → `DELETED`
- `DELETED` is terminal.

Every update uses an expected version and a DynamoDB conditional write. A stale or invalid transition fails closed.

## Current delivery boundary
The service and DynamoDB adapter are implemented as internal modules with automated tests. They are not wired to an HTTP admin route because the MCS internal authentication contract and operator provisioning mechanism have not yet been approved. Do not expose these methods to the public MIS API or accept a caller-provided actor ID.

Before production use, MCS must define its internal workload identity, operator authorization, audit retention, tenant onboarding review, residency approval, quota assignment and deletion workflow. No AWS resources are created by this implementation.
