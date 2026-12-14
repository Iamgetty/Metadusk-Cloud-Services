# MIS — MCS Operations Approval and Integration Contract

**Status:** Architecture and responsibility model approved by the MCS system owner.
**System owner:** Metadusk Cloud Services (MCS).
**Accountable MCS owner:** The project owner, who has approved this operating model.
**Implementation workspace:** `product-monorepo/products/metadusk-identity-storage/`.

This document records the approved MCS responsibility model and defines the concrete integration contract that must be completed before activation. It does not claim that endpoints, credentials, schedules, alert routes or AWS resources have been configured.

## 1. Approved responsibility model

| Responsibility | Accountable owner |
|---|---|
| MCS system owner | Project owner |
| Technical integration authority | MCS |
| Scheduler ownership | MCS |
| Trusted tenant-inventory authority | MCS |
| Downstream usage API ownership | MCS |
| Dead-letter operational accountability | MCS |

MCS owns these systems and is accountable for their technical and operational decisions. Do not introduce a separate operator/administrator role or invent additional teams, departments, employees or approval authorities.

## 2. Approval scope

The MCS owner has approved:
- MCS ownership of the downstream usage API and its integration boundary.
- MCS ownership of the scheduler and trusted tenant inventory.
- Bounded, fair, checkpointed scheduling with conditional per-tenant leases.
- MCS-owned dead-letter monitoring and incident accountability.
- Restricted, explicitly authorised and transactionally audited replay.
- An operational review lifecycle covering detection, acknowledgement, investigation, replay decision, resolution and retention.

This approval establishes architecture and accountability. It does **not** supply runtime configuration or authorise production activation, deployment, AWS resource changes, paid retrieval or PR merges.

## 3. Downstream usage API contract

### MCS must supply
- Staging HTTPS endpoint and API contract.
- Production HTTPS endpoint.
- Approved service-to-service authentication method.
- Workload/service identity and credential issuance owner.
- Secret storage and rotation procedure.
- Accepted payload schema/version and response semantics.
- Idempotency key and downstream deduplication retention.
- Retryable versus permanent response classification.
- Egress/network allowlist and TLS requirements.
- Data retention and residency requirements for received events.

### MIS integration requirements
- Keep the endpoint and authentication configuration external to source code.
- Inject credentials at runtime from an approved secret manager; never commit credentials or place them in logs.
- Require HTTPS, reject redirects, bound request timeouts and avoid logging response bodies.
- Deliver only the allowlisted usage projection; never send identity-record contents, document contents, authentication secrets, internal fingerprints or raw DynamoDB keys.
- Use a stable composite idempotency key `(tenantId,eventId)`; downstream acceptance must be durable before acknowledgement.
- Preserve at-least-once semantics and retry from the durable outbox. The receiver must deduplicate redelivery.
- Fail closed at startup if an enabled sink has missing or invalid configuration. With no approved configuration, leave the sink disabled.

**Current implementation note:** the existing HTTP adapter currently implements bearer-token authentication. Treat that as an adapter capability, not a final MCS authentication decision. The production authentication method remains unselected until MCS supplies its contract.

## 4. Scheduler and trusted tenant inventory

### MCS must supply or decide
- Scheduler execution platform and accountable MCS owner.
- Trusted tenant-inventory provider and its authenticated service identity.
- Provider authentication, authorisation and tenant-eligibility semantics.
- Execution frequency and permitted invocation windows.
- Maximum concurrent invocations and overlap policy.
- Maximum tenants/pages/events per invocation, within the implemented bounds.
- Worker identity format and lease-duration policy.
- Invocation logs, failure recovery and operational escalation procedure.

### MIS integration requirements
- The scheduler is an MCS-owned caller; MIS does not self-start a scheduler or discover tenants with a table Scan.
- The production entry point is `UsageOutboxScheduler.runOnceForMcs()`: it requires an authenticated `McsOperatorContext` carrying `mcs.mis.usage.scheduler.invoke` before it calls the injected `UsageTenantInventoryProvider`. The MCS HTTP/worker boundary must build that context through `authenticateMcsBearer()` with the separately configured MCS JWT verifier. A caller-supplied `verified: true` boolean is not cryptographic proof and must not be treated as an authentication mechanism. The lower-level `runOnce()` remains an internal scheduling primitive and must not be exposed to untrusted callers.
- Bind inventory provenance to the authenticated provider context, validate tenant IDs, uniqueness, eligibility and bounds, and reject stale or malformed inventory.
- Keep per-tenant continuation checkpoints, conditional revisions, unique invocation lease tokens, lease renewal and round-robin fairness.
- Process bounded work and preserve cursors on failure. Delivery remains at-least-once.
- Do not activate scheduling until the provider and scheduler identities, cadence, concurrency and recovery ownership are approved and configured.

### Runtime configuration contract

`readUsageOutboxSchedulerConfig()` defaults to disabled. When enabled, it requires explicit `MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN` (1–100) and `MIS_USAGE_SCHEDULER_LEASE_MS` (65,000–900,000 ms); malformed, missing or out-of-range values fail closed. These settings bound one MCS invocation only. They do not select a scheduler platform, cadence, global concurrency, or create/start a scheduled job. MCS must approve those operational decisions separately. The configuration module is not an activation switch for an autonomous MIS timer. The private MCS control-plane invocation is `POST /internal/v1/usage-outbox/scheduler/run` on the separate internal listener. It requires the `mcs.mis.usage.scheduler.invoke` scope, an empty JSON object body, enabled validated runtime configuration, and a scheduler instance whose tenant/lease bounds exactly match that configuration. The caller cannot submit tenant IDs, cursors, or per-run overrides. MIS obtains inventory only through the injected MCS provider and returns aggregate counts plus tenant IDs/statuses; it omits internal failure messages and event payloads. Missing/disabled/mismatched configuration returns `503 usage_scheduler_unavailable`. `createInternalControlPlaneServer()` now composes the route with `createMcsUsageOutboxScheduler()`. That composition returns no scheduler when disabled; when explicitly enabled it requires valid usage-sink and tenant-inventory endpoint credentials, constructs the DynamoDB runner/checkpoint store and injects the MCS provider. It does not bind a port, start a timer or create infrastructure. MCS deployment wiring, private networking, workload identity/JWKS settings, approved endpoint contracts/credentials and production activation remain pending.

## 5. Dead-letter monitoring and operational review

### MCS must decide
- Alert thresholds for dead-letter count, oldest event age, repeated delivery failure, scheduler failure and usage-counter drift.
- Notification destination and notification credentials/integration.
- Primary and backup reviewer assignments.
- On-call accountability and escalation path.
- Acknowledgement target and incident severity handling.
- Who may inspect dead-letter metadata and who may authorise replay.
- Whether replay requires a second approval.
- Retention period for dead-letter records, review decisions and audit evidence.
- Closure criteria and treatment of events that cannot be replayed.

Do not invent numeric thresholds, names, response-time targets, retention periods or notification destinations.

### MIS operational requirements
1. Detect and expose the failure through the private MCS review interface.
2. A reviewer acknowledges ownership and records the incident reference.
3. The reviewer inspects safe metadata and delivery history; identity payloads and raw secrets remain excluded.
4. An authorised MCS operator decides whether replay is appropriate.
5. Replay uses the existing audited, idempotent path; never automatically replay a dead-letter event.
6. Record the outcome, unresolved reason and closure decision.
7. Retain event and audit evidence according to the MCS-approved policy.

The existing read-only dead-letter review route and transactionally audited replay mechanism are implementation capabilities. Monitoring destinations, alert rules, named reviewers and retention policy are not configured by this document.

## 6. Configuration and activation gates

| Configuration item | Required source | State |
|---|---|---|
| Usage sink URL | MCS API owner | NOT SUPPLIED |
| Usage sink authentication | MCS API owner | METHOD TO BE CONFIRMED |
| Runtime secret reference | MCS credential owner | NOT CONFIGURED |
| Trusted tenant-inventory provider | MCS | NOT CONFIGURED |
| Provider authentication | MCS | NOT CONFIGURED |
| Scheduler platform and identity | MCS | NOT CONFIGURED |
| Execution frequency | MCS owner decision | NOT SET |
| Maximum concurrency | MCS owner decision | NOT SET |
| Alert thresholds | MCS owner decision | NOT SET |
| Notification destination | MCS | NOT CONFIGURED |
| Primary/backup reviewer | MCS owner decision | NOT ASSIGNED |
| Acknowledgement/escalation policy | MCS owner decision | NOT SET |
| Replay approval policy | MCS owner decision | NOT SET |
| DLQ/audit retention | MCS owner decision | NOT SET |

Activation order:
1. Supply and review the non-production API and provider contracts.
2. Implement and test the authenticated MCS provider boundary and configuration validation.
3. Configure non-production credentials through the approved secret manager.
4. Run sink contract, duplicate-delivery, retry, scheduler overlap, lease recovery and dead-letter workflow tests.
5. Approve monitoring and review policies and assign accountable reviewers.
6. Complete security review and exact-head CI.
7. Obtain separate deployment/AWS change approval before production activation.

## 7. Change-control boundaries

- No PR merge is authorised by this document.
- No AWS resource creation or modification is authorised by this document.
- No production deployment, endpoint activation, external notification or scheduler activation is authorised by this document.
- No paid Glacier retrieval is authorised.
- Keep archive source-payload cleanup disabled until archive-aware reads, rehydration, expiry and recovery are qualified.
- Keep the usage sink and scheduler inactive until their configuration and operational gates pass.

## 8. Evidence and review

Record the approved endpoint contract version, identity/provider configuration references, schedule settings, alert policy version, reviewer assignments, retention policy and deployment change reference in the MCS-controlled operational record. Never store secret values in this document or Git.

Revalidate this document against the exact MIS PR head and its CI results whenever the integration contract changes.

## 9. Tenant-inventory provider wire contract

The MIS adapter `HttpMcsTenantInventoryProvider` calls the configured MCS endpoint with a runtime-injected bearer credential and the authenticated scheduler actor context. It rejects redirects, non-JSON responses, non-success HTTP responses, oversized bodies, malformed tenant IDs, duplicates, unexpected provider identity/audience and expired or excessively long-lived inventory snapshots.

MCS must return a JSON object with this shape:

```json
{
  "providerId": "mcs-tenant-registry",
  "audience": "mis-usage-scheduler",
  "generatedAt": "2026-12-14T11:59:00.000Z",
  "expiresAt": "2026-12-14T12:04:00.000Z",
  "tenantIds": ["tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]
}
```

Contract requirements:
- `providerId` and `audience` must exactly match the configured expected values.
- Timestamps must be canonical UTC ISO-8601. The snapshot may not be future-dated beyond the permitted clock tolerance, expired, or valid for more than five minutes.
- `tenantIds` must contain 1–100 unique MIS tenant IDs matching the established tenant identifier format.
- The endpoint must authenticate the MIS service credential and authorise the scheduler actor/audience. The response must be generated from MCS's authoritative eligibility state.
- The bearer credential is a transport authentication mechanism, not a cryptographic signature on the response. Protect the endpoint, credential, TLS trust and runtime environment accordingly. If MCS requires signed snapshots or workload identity instead, implement that as a separately reviewed contract rather than treating these fields as proof.
- Configure `MIS_MCS_TENANT_INVENTORY_URL`, `MIS_MCS_TENANT_INVENTORY_TOKEN`, `MIS_MCS_TENANT_INVENTORY_PROVIDER_ID` and `MIS_MCS_TENANT_INVENTORY_AUDIENCE` together. No values are populated in the example environment. Optional timeout and response-size bounds default to 5 seconds and 16 KiB.
