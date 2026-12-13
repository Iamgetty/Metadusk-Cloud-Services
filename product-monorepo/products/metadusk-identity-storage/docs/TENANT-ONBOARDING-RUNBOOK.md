# MIS Tenant Onboarding and Operations Runbook

**Audience:** authorised MCS tenant operators and independent approvers.  
**Status:** operator procedure draft; use only in a non-production environment until MCS IAM, network, audit and AWS controls are approved.

## 1. Intake and eligibility review

Before provisioning, MCS must record and review:
- Legal organisation identity and accountable contacts.
- Service purpose and permitted identity metadata categories.
- Region/residency requirement and any cross-border restrictions.
- Retention requirement, legal hold expectations and deletion obligations.
- Expected record volume, payload size, request volume and growth.
- Required API scopes and customer application ownership.
- Confirmation that passwords/hashes, MFA/recovery secrets, private keys, access/session tokens and raw identity documents are not being submitted to MIS.

Reject or separately escalate raw identity-document storage; it is outside the current MIS design.

## 2. Record organisation review

An authenticated MCS intake operator with `mcs.mis.organisations.review` submits:
`POST /internal/v1/organisation-reviews`

The intake includes organisation name, opaque legal-entity and accountable-contact references, service purpose, permitted data categories, residency and cross-border requirements, retention/legal-hold expectations, expected monthly volumes, requested scopes and opaque evidence references.

Do not put identity documents, passwords, authentication secrets, private keys, access/session tokens or personal-document contents in a review case. Legal, contact and evidence records remain in their approved MCS systems; MIS stores only opaque references.

An independent MCS approver with `mcs.mis.organisations.approve` records one of:
- `NEEDS_INFORMATION` — return the case to MCS intake/support for follow-up.
- `REJECTED` — record the decision and reason; do not provision a tenant.
- `APPROVED` — record an explicit approved region, retention period, storage-byte limit, monthly request limit and subset of requested API scopes.

The submitter cannot approve their own review. Decisions use an expected case version and are stored atomically with a review audit event. MCS must supply actual eligibility criteria and configuration values; MIS does not invent plans, pricing, quotas or residency policy.

## 3. Provision tenant

An authenticated MCS operator with `mcs.mis.tenants.manage` calls:
`POST /internal/v1/tenants`

Supply only the approved organisation display name, AWS region, retention days, storage-byte limit and monthly request limit. The server assigns the opaque tenant ID. Do not accept a tenant ID from the customer.

The new tenant is `PROVISIONING`; customer record operations remain blocked until activation.

## 4. Independent tenant activation

A second MCS operator reviews:
- Organisation review evidence and service eligibility.
- Region/residency assignment.
- Retention and legal requirements.
- Storage and monthly request limits.
- Intended API scopes and application owner.

The approver must use a different MCS identity from the provisioning actor and hold both `mcs.mis.tenants.manage` and `mcs.mis.tenants.approve`. Activate using the expected tenant metadata version. The system stores `approvedBy` and `approvedAt`. The creator cannot approve their own tenant.

## 5. DII application registration

After activation, MIVC DII records the organisation/application relationship, binds the application to the MIS tenant and defines allowed scopes. MAS or an approved customer OIDC issuer handles authentication credentials, token issuance, rotation and revocation, subject to the approved DII/MAS integration contract. MIS only verifies tokens. See [DII/MAS Machine Identity Integration Contract](DII-MACHINE-IDENTITY-INTEGRATION.md).

Do not send credentials through MIS, store them in tenant metadata or add them to support tickets. Do not integrate with a DII/MAS endpoint until the cross-division ownership ADR and non-production contract tests are approved.

## 6. Customer hand-off

Provide the customer with:
- Approved API base URL/environment.
- Approved MAS/customer-IdP client credential onboarding instructions.
- Allowed scopes and token acquisition instructions.
- OpenAPI contract and integration guide.
- Record schema/data restrictions, pagination and version/If-Match behavior.
- Support contact and incident reporting path.

Do not provide AWS credentials, DynamoDB table names, archive object references or internal metadata.

## 7. Suspension and reactivation

Suspend a tenant when access must stop, abuse is suspected, or an operational/legal hold requires it. Suspension blocks new record mutations and metered requests. Coordinate credential revocation with DII. Reactivation requires a version-checked MCS operation and confirmation that the original suspension reason is resolved.

## 8. Audit and escalation

Record the intake decision, operator and approver, tenant ID, region, quotas, retention, DII application reference (not credentials), activation time and support owner in the approved MCS audit system. The MIS listener supports an audit callback, but MCS must configure a durable sink and retention policy before production use.

Escalate legal holds, data export/deletion requests, raw documents, residency exceptions, suspected credential compromise and retrieval-cost disputes to the relevant MCS security/privacy/operations owner. Do not perform direct DynamoDB edits as a normal support procedure.

## 9. Current limitations

The code supplies the organisation review domain, transactional case/decision audit, tenant control-plane domain and separate MCS-authenticated HTTP listener. It does not supply MCS identity infrastructure, private networking, durable audit sink, customer support tooling, DII registration endpoints, production AWS IAM or billing. No production tenant should be onboarded until Programme 2 production controls are complete.
