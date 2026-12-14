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
- `PROVISIONING` → `ACTIVE` or `DELETION_PENDING` (activation requires `mcs.mis.tenants.approve` and a different actor from the creator)
- `ACTIVE` → `SUSPENDED` or `DELETION_PENDING`
- `SUSPENDED` → `ACTIVE` or `DELETION_PENDING`
- `DELETION_PENDING` → `DELETED`
- `DELETED` is terminal.

Every update uses an expected version and a DynamoDB conditional write. A stale or invalid transition fails closed. Provisioning and activation are two-person controlled: the creator cannot approve activation, and the approving operator ID/time are persisted as `approvedBy` and `approvedAt`.

## Internal MCS HTTP control plane

The implementation now includes a separate, explicitly constructed internal HTTP server in `src/internal-control-plane-server.ts`. It is not mounted on the customer API listener and is not auto-started. Its factory is `createInternalControlPlaneServer()`.

Routes:
- `POST /internal/v1/tenants` — exceptional direct provisioning in `PROVISIONING`; requires both `mcs.mis.tenants.manage` and `mcs.mis.tenants.provision.unreviewed`. Normal onboarding must use the approved organisation-review route.
- `GET /internal/v1/tenants/{tenantId}` — read tenant metadata.
- `PATCH /internal/v1/tenants/{tenantId}/status` — version-checked lifecycle transition. Moving a tenant from PROVISIONING to ACTIVE additionally requires `mcs.mis.tenants.approve` and a different operator from the creator.

Every route requires a signed MCS JWT with `mcs.mis.tenants.manage`. MCS authentication uses a separate remote JWKS, issuer and audience configuration:
- `MIS_MCS_JWKS_URL`
- `MIS_MCS_JWT_ISSUER`
- `MIS_MCS_JWT_AUDIENCE`

The actor ID is derived from the verified JWT `sub`; caller-supplied actor/tenant IDs and unknown request fields are rejected. The control-plane server supports an audit callback, but production audit delivery/retention must be supplied by MCS. The server factory is intentionally separate and must be deployed only behind private networking; do not expose it on the public customer API listener.

This completes the MIS-side operator API boundary, not the MCS identity-provider integration. MCS must still issue/configure the dedicated token audience and scope, attach private network controls and define the organisation review, residency approval, quota assignment, support hand-off and deletion workflow. Client application registration and credential issuance remain with DII or another approved issuer. No AWS resources are created by this implementation.


## Durable operator audit and lifecycle policy routes

Tenant provisioning and each versioned lifecycle transition write a tenant audit item in the same DynamoDB transaction as the metadata change. Audit items use the tenant partition and versioned `AUDIT#` sort keys; the internal listener exposes `GET /internal/v1/tenants/{tenantId}/audit?limit=25` for bounded, descending audit history. The optional audit-forwarding callback is best-effort; the transactionally stored event is the durable record.

The same private listener exposes lifecycle policy authoring and approval:
- `POST /internal/v1/tenants/{tenantId}/identities/{identityId}/records/{recordId}/lifecycle-policy` requires `mcs.mis.lifecycle.policies.manage`.
- `POST /internal/v1/tenants/{tenantId}/identities/{identityId}/records/{recordId}/lifecycle-policy/approve` requires `mcs.mis.lifecycle.policies.approve`.

Policy authoring is allowed only for ACTIVE or SUSPENDED tenants. Submission and approval write policy metadata and policy audit items atomically. The creator cannot approve their own policy. The lifecycle policy resolver consumes only APPROVED policy records.


## Organisation review workflow

Organisation review is a separate MCS case record, created before tenant provisioning. It uses the existing MIS DynamoDB table with a separate key namespace:
- `PK = ORG_REVIEW#<review-case-id>`
- `SK = CASE`
- `SK = AUDIT#<zero-padded-version>` for immutable submission/decision events.

The review case stores a structured intake: organisation display name, opaque references to MCS legal-entity/contact/evidence systems, service purpose, permitted data categories, residency/cross-border requirements, retention/legal-hold expectations, expected monthly volumes and requested API scopes. MIS does not store document contents, personal-document contents, credentials or raw identity documents.

Private MCS routes:
- `POST /internal/v1/organisation-reviews` — submit an intake case; requires `mcs.mis.organisations.review`.
- `GET /internal/v1/organisation-reviews/{reviewCaseId}` — read a case; requires `mcs.mis.organisations.review`.
- `POST /internal/v1/organisation-reviews/{reviewCaseId}/decision` — decide NEEDS_INFORMATION, REJECTED or APPROVED; requires `mcs.mis.organisations.approve`.

Approval is version-conditional and two-person: the submitter cannot approve their own case. An APPROVED decision must include explicit region, retention days, storage-byte limit, monthly request limit and approved scopes. Approved scopes must be a subset of requested scopes. No plan, price, quota, region or retention default is inferred by MIS. Review case mutation and audit event are committed in one DynamoDB transaction.

The workflow currently records and approves the service configuration but does not yet atomically provision a tenant from the approved case. The approved values must be used as the inputs to the existing tenant provision workflow until that composition is implemented and tested. MCS policy criteria, support tooling, private deployment and external audit forwarding remain outside this code-only capability.


Approved review provisioning is available through:
- `POST /internal/v1/organisation-reviews/{reviewCaseId}/provision` — requires `mcs.mis.tenants.manage` and the expected review version.

The repository commits four DynamoDB transaction items on the existing table: the review case transition to PROVISIONED, the review audit event, the new tenant metadata in PROVISIONING, and the tenant's initial audit event. The approved region, retention, storage limit, monthly request limit and approved scopes are sourced from the approved review record; they are not re-entered at provisioning time. Tenant activation remains a separate two-person action under the existing tenant lifecycle API. A review cannot be provisioned twice.


## Usage reporting

MCS operators with `mcs.mis.usage.read` may call `GET /internal/v1/tenants/{tenantId}/usage?month=YYYY-MM` to read a strongly consistent aggregate of admitted requests, stored bytes, tenant status and configured quota headroom. The month defaults to the current UTC month. This endpoint is read-only and does not return identity records or personal data. It is separate from the suspended-tenant counter-reconciliation operation.
