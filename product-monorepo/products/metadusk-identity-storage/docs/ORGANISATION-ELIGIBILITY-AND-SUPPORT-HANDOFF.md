# MIS Organisation Eligibility and Support Handoff

**Owner:** Metadusk Cloud Services (MCS)  
**Status:** Governance operating model draft; MCS policy owners must ratify the criteria and assign named operational owners before production use.  
**Applies to:** Programme 1, Stage 2.4 and Stage 2.6.

This document defines how MCS reviews an organisation, records a service decision, provisions a tenant and transfers operational responsibility. It does not create eligibility policy, commercial plans, prices, service levels, legal conclusions or residency rules. Those remain decisions of the accountable MCS policy owners.

## 1. Decision authority and separation of duties

| Role | Responsibility | MIS permission boundary |
|---|---|---|
| MCS intake operator | Collects the application, checks completeness, records opaque references to approved MCS evidence systems and responds to information requests. | `mcs.mis.organisations.review` |
| MCS eligibility/service approver | Applies the ratified MCS eligibility, risk, residency, retention and service-plan criteria; records an explicit decision and approved configuration. Must not be the case submitter. | `mcs.mis.organisations.approve` |
| MCS tenant operator | Provisions the tenant only from an APPROVED review and hands the case to the activation owner. | `mcs.mis.tenants.manage` |
| Independent activation approver | Confirms readiness and activates the PROVISIONING tenant. Must be different from its creator. | `mcs.mis.tenants.manage` + `mcs.mis.tenants.approve` |
| MCS service owner | Accepts ongoing service ownership, confirms support coverage, service limits, escalation route and customer communication owner. | Assigned by MCS; no new MIS permission is implied by this document. |
| MCS security/privacy/legal owners | Decide escalations in their own authority domains, including sensitive data, legal hold, cross-border exceptions and suspected compromise. | Their existing MCS authority; never inferred from MIS scopes. |

No role may self-approve a decision where the workflow requires independent approval. Shared operator identities are not acceptable for attributable decisions. MCS must map these roles to named teams, people/on-call rotations and identity-provider groups before non-production qualification.

## 2. Eligibility and service-plan decision record

MCS policy owners must publish a versioned eligibility and service-plan criteria register before approving live organisations. The register must identify its owner, approver, effective date, review date and change history. It must explicitly cover:

1. **Organisation eligibility:** accepted legal-entity types, jurisdictional restrictions, required registration evidence, beneficial/controlling-party checks if applicable, prohibited use cases and rejection/escalation conditions.
2. **Permitted purpose and data:** approved MIS use cases and metadata categories; prohibited authentication secrets and raw identity-document contents; evidence that the proposed use fits the MIS product boundary.
3. **Residency and transfer:** allowed regions, data-location commitments, cross-border transfer rules, subprocessors and exception authority.
4. **Retention and legal controls:** permitted retention ranges, legal-hold handling, deletion obligations, and who can approve exceptions.
5. **Service capacity:** sizing method for monthly records, request volumes, storage and request quotas; overload/abuse thresholds; capacity-review owner.
6. **Scopes and application ownership:** scope-to-purpose mapping, least-privilege requirements, application owner verification and revocation process.
7. **Service plan and commercial terms:** approved plan catalogue, included limits, overage treatment, price authority, billing owner and effective dates. If no approved plan exists, the case must remain pending; MIS must not invent one.
8. **Risk and escalation:** risk rating method, mandatory security/privacy/legal review triggers, exception authority, decision expiry and periodic reassessment.

The reviewer records the policy-register version and evidence references in the MCS case-management system. MIS currently records the intake and decision note plus explicit region, retention days, storage-byte limit, monthly request limit and approved scopes. Until the control-plane contract is extended and approved, the policy-register version and detailed assessment remain in MCS's authoritative case system, referenced through an opaque evidence reference; do not place personal documents or sensitive assessment contents in MIS.

An APPROVED decision must contain explicit values. A missing or unresolved requirement is not a default: the reviewer must request information, reject, or hold the case outside provisioning. Approved scopes must remain a subset of requested scopes. Region, retention, limits and scopes are never inferred from an organisation's country, plan name or expected volume.

## 3. Organisation review workflow

1. **Intake:** MCS intake operator creates an `IN_REVIEW` case through `POST /internal/v1/organisation-reviews`. Evidence remains in approved MCS systems; MIS receives opaque references only.
2. **Completeness check:** intake operator checks required fields against the current criteria-register version. Missing information is returned through `NEEDS_INFORMATION`.
3. **Independent decision:** a different authorised approver records `APPROVED`, `REJECTED` or `NEEDS_INFORMATION` with an expected version and decision note.
4. **Resubmission:** intake operator updates a `NEEDS_INFORMATION` case using its current version. The case returns to `IN_REVIEW`; previous decisions remain in audit history.
5. **Provisioning:** an authorised tenant operator invokes the approved-review provisioning route. MIS atomically changes the case to `PROVISIONED`, creates tenant metadata in `PROVISIONING` and writes both audit records.
6. **Activation:** a separate operator verifies readiness and activates the tenant using the independent two-person activation workflow.
7. **Service handoff:** service owner accepts the tenant and records the support ownership and customer handoff in the MCS system of record.

A rejected, stale, incomplete or unapproved case must not create a tenant. Direct unreviewed provisioning remains an exceptional break-glass capability requiring its separate explicit scope; it is not a normal onboarding route.

## 4. Support ownership and handoff checklist

The provisioning operator must not treat a successful tenant-create response as a completed customer handoff. The service owner accepts the handoff only after the following are recorded in the MCS system of record:

- Organisation and tenant identifiers, review-case reference and approved policy-register version.
- Named service owner, support queue, on-call escalation route and backup owner.
- Customer technical contact and approved communication channel, held in the approved MCS contact system.
- Environment/API base URL, region, permitted scopes and customer application/issuer reference; never credentials or signing secrets.
- Approved retention and quota values, capacity assumptions and any explicit limitations.
- Customer integration owner, onboarding guide/OpenAPI version and acceptance status.
- Security/privacy/legal approvals or open conditions, with owners and due dates.
- Incident severity definitions, notification owner and escalation path.
- Usage/outage monitoring owner and the process for quota changes, suspension, reactivation and offboarding.
- Acceptance timestamp and the identity of both the handing-off and receiving operators.

If any mandatory item is missing, the service owner rejects the handoff and returns it to the named MCS owner. Tenant state alone does not establish support acceptance.

## 5. Support and escalation lifecycle

| Trigger | First owner | Required action |
|---|---|---|
| Customer onboarding or integration question | MCS service owner/support queue | Verify tenant and approved scope; provide customer API guidance. Never request AWS credentials or secrets. |
| Quota/capacity change | MCS service owner, then authorised policy approver | Review measured usage and capacity; approve explicit new limits through a versioned control-plane change. |
| Suspected abuse or compromised client credential | MCS security/identity owner | Coordinate credential revocation with DII/MAS/approved issuer; suspend tenant where authorised; preserve audit evidence. MIS does not revoke issuer credentials. |
| Residency, retention, legal hold or deletion request | MCS privacy/legal owner | Decide applicable policy and record authoritative instruction; do not improvise retention or deletion. |
| Data integrity, archive restore or retrieval-cost issue | MCS storage operations owner | Preserve source data, open an incident and follow approved restore/cost controls. No manual payload deletion or unapproved paid retrieval. |
| Availability or API defect | MCS technical on-call | Use approved incident process, preserve correlation identifiers and communicate through the service owner. |
| Security incident or suspected cross-tenant exposure | MCS security incident lead | Invoke incident response immediately, restrict access as authorised, preserve evidence and follow notification obligations. |

All support actions that change tenant state, quotas, policy or access must use authenticated MCS control-plane workflows. Direct database edits are not a normal support tool. Any emergency exception must be separately authorised, time-bounded, attributable and reconciled into the authoritative audit trail.

## 6. Audit and evidence requirements

The MIS table currently retains transactional review and tenant audit records. That is not equivalent to durable delivery into the MCS enterprise audit system. Before production, MCS and MIS owners must agree:

- the authoritative audit sink, event schema, classification and retention;
- idempotency key and duplicate handling;
- delivery authentication, TLS, endpoint ownership and secret rotation;
- durable retry, backoff, lease recovery, dead-letter review and replay;
- ordering expectations and reconciliation between MIS records and MCS receipts;
- alert ownership, delivery-lag objective and failure escalation;
- privacy-safe event fields and prohibition on credentials, document contents and unnecessary personal data.

Until this is implemented and qualified, the MCS external audit integration remains a production blocker. The current optional callback is best-effort only and must not be described as durable forwarding.

## 7. Readiness and change control

Before the workflow is used beyond controlled non-production testing, MCS must ratify the criteria register, name the role owners, approve the support/on-call model, approve the audit sink contract and complete private listener/IAM/network qualification. Changes to criteria or service plans must be versioned and reviewed; existing tenant approvals must retain the version under which they were made.

This document is an operating-model template, not evidence that MCS has made those policy decisions or staffed those roles.
