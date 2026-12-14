# MIS Usage Outbox Scheduler — MCS Operations Runbook

**Owner:** Metadusk Cloud Services (MCS)  
**Status:** Operational procedure template; not an activation approval  
**Implementation:** `UsageOutboxScheduler.runOnceForMcs()`

This runbook describes how MCS operates the usage-outbox scheduler after the required provider, identity, platform, cadence, concurrency and incident policies have been approved. It does not select an execution platform or create a scheduled job.

## 1. Preconditions

Before the first invocation, MCS must have:

- An authenticated workload identity accepted by the private MCS control-plane verifier.
- The dedicated `mcs.mis.usage.scheduler.invoke` scope.
- A configured and authenticated MCS tenant-inventory provider with approved eligibility semantics.
- An approved scheduler platform, execution cadence, invocation timeout and maximum global concurrency.
- Approved per-invocation tenant bound and lease duration, supplied through runtime configuration.
- A configured downstream usage API, authentication method, secret reference, idempotency and retry contract.
- Approved logging, alert thresholds, notification destination, reviewer/on-call assignments, acknowledgement/escalation and retention policy.

Keep `MIS_USAGE_SCHEDULER_ENABLED=false` until MCS approves activation. When enabled, `MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN` must be 1–100 and `MIS_USAGE_SCHEDULER_LEASE_MS` must be 65,000–900,000. Invalid or missing enabled settings fail closed. These settings do not create or start a scheduler.

## 2. Invocation boundary

1. MCS sends `POST /internal/v1/usage-outbox/scheduler/run` with an empty JSON object to the separate private control-plane listener, using its approved workload identity.
2. The listener validates the token and constructs the trusted `McsOperatorContext`; the route requires `mcs.mis.usage.scheduler.invoke` and rejects disabled or mismatched runtime bounds.
3. MIS requires `mcs.mis.usage.scheduler.invoke` before calling the injected inventory provider.
3. The provider returns a bounded, fresh, unique eligible-tenant snapshot under the agreed contract.
4. MIS processes at most the configured tenant count, one bounded outbox page per tenant.
5. The response contains aggregate counts and tenant IDs/statuses, not internal error text or usage-event payloads.
6. MCS records the invocation result and follows the incident procedure below for failures.

Never expose `UsageOutboxScheduler.runOnce()` as an untrusted HTTP or customer-facing operation. Never accept tenant IDs from a customer request or treat a caller-supplied `verified: true` flag as authentication.

## 3. Result handling

| Result | Meaning | MCS action |
|---|---|---|
| `PROCESSED` | One bounded tenant page completed and its checkpoint was saved | Record the safe result summary; the next invocation continues from the persisted cursor |
| `LEASE_BUSY` | Another invocation currently owns that tenant lease | Do not force-release the lease; allow the owning invocation or lease expiry to resolve it |
| `FAILED` | Tenant processing or checkpoint persistence failed | Record the safe error category and invocation reference; investigate and retry through the normal MCS schedule |
| Invocation-level error | Authentication, provider, inventory, fairness checkpoint or other pre-/post-tenant scheduler operation failed | Record the invocation failure and use the MCS escalation policy |

Do not log identity-record contents, document payloads, access tokens, provider credentials, raw response bodies or internal secret values.

## 4. Recovery and overlap

- **Overlapping invocations:** unique invocation lease tokens and conditional per-tenant leases prevent one invocation from impersonating another. A busy tenant is reported as `LEASE_BUSY`; do not bypass its lease. The fairness pointer advances after the busy attempt so later tenants are not repeatedly blocked behind it.
- **Interrupted tenant work:** the per-tenant cursor advances only after the bounded runner page completes and the conditional checkpoint write succeeds. A failed page leaves the prior cursor available for retry.
- **Worker crash with lease held:** do not delete the checkpoint or manually clear a lease. The lease expires; a later invocation may acquire it and resume from the last committed cursor.
- **Lost lease during processing:** the runner must stop and must not advance the cursor. Investigate repeated lease loss as an overlap, timeout or execution-duration problem.
- **Delivery succeeded but checkpoint write failed:** delivery is at-least-once. The sink must deduplicate using the agreed composite `(tenantId,eventId)` idempotency key.
- **Fairness checkpoint failure:** treat the invocation as operationally failed; investigate DynamoDB access/availability and verify round-robin progress on the next invocation.

Do not manually edit checkpoint or lease items as a routine recovery method. Any exceptional data repair requires a separately approved, audited MCS change procedure.

## 5. Dead-letter review

1. MCS monitoring detects a configured dead-letter or delivery-failure condition.
2. An assigned reviewer acknowledges the incident and records its incident reference.
3. The reviewer uses the private read-only review interface to inspect safe metadata and delivery history.
4. An authorised MCS operator decides whether replay is appropriate under the approved policy.
5. Replay is explicit, authorised, idempotent and transactionally audited. Never automatically replay dead-letter events.
6. Record the resolution or the reason the event remains unresolved.
7. Retain the event and audit evidence according to the approved MCS retention policy.

No numeric alert thresholds, reviewer identities, acknowledgement targets or retention periods are prescribed here; MCS must approve them.

## 6. Operational evidence

For each invocation, retain the approved safe operational evidence:

- Invocation ID and timestamp.
- Authenticated workload identity reference (never the bearer token).
- Provider snapshot reference/version and freshness result.
- Number of eligible tenants and number attempted.
- Counts of `PROCESSED`, `LEASE_BUSY` and `FAILED` results.
- Safe error categories, retry decisions and incident references.
- Checkpoint/fairness progress evidence where available.
- Software commit/deployment reference and configuration version.

The evidence must not contain customer identity data, usage-event payloads, credentials or secret values.

## 7. Change control

This runbook does not authorise PR merges, AWS resource or IAM changes, deployment, production activation, external notifications, paid Glacier retrieval or archive source-payload cleanup. Those remain separate approval gates. Archive source-payload cleanup stays disabled until archive-aware reads, rehydration, expiry and recovery are fully qualified.
