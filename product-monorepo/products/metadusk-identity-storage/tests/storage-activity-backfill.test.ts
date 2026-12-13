import test from "node:test";
import assert from "node:assert/strict";
import {
  StorageActivityBackfillService,
  type LifecycleCandidateLoader,
  type TenantLifecycleStatusReader,
  type VerifiedActivityBaseline,
} from "../src/storage-activity-backfill.js";
import type { StorageLifecycleCandidate } from "../src/storage-lifecycle.js";
import type { RecordActivityInput, SuspendedTenantRecordActivityTracker } from "../src/record-activity.js";

const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const identityIds = ["identity_0001"];
const records: StorageLifecycleCandidate[] = [
  {
    tenantId, identityId: identityIds[0]!, recordId: "record_0001",
    currentTier: "HOT", createdAt: "2025-01-01T00:00:00.000Z",
    legalHold: false, retentionExpired: false, archivalApproved: true,
    containsRawIdentityDocument: false,
  },
  {
    tenantId, identityId: identityIds[0]!, recordId: "record_0002",
    currentTier: "HOT", createdAt: "2025-02-01T00:00:00.000Z",
    lastActivityAt: "2026-10-01T00:00:00.000Z",
    legalHold: false, retentionExpired: false, archivalApproved: true,
    containsRawIdentityDocument: false,
  },
];
const baselines: VerifiedActivityBaseline[] = [
  { identityId: identityIds[0]!, recordId: "record_0001", lastActivityAt: "2026-09-01T00:00:00.000Z" },
  { identityId: identityIds[0]!, recordId: "record_0002", lastActivityAt: "2026-09-15T00:00:00.000Z" },
];

function harness(status = "SUSPENDED") {
  const writes: RecordActivityInput[] = [];
  const loader: LifecycleCandidateLoader = {
    async load(input) {
      assert.equal(input.tenantId, tenantId);
      assert.equal(input.identityInventoryVerified, true);
      return records;
    },
  };
  const statusReader: TenantLifecycleStatusReader = {
    async getTenantMetadata() { return { status, version: 1 }; },
  };
  const tracker: SuspendedTenantRecordActivityTracker = {
    async recordActivity(input) { writes.push(input); },
    async recordActivityForSuspendedTenant(input, expectedTenantVersion) {
      assert.equal(expectedTenantVersion, 1);
      writes.push(input);
    },
  };
  return {
    service: new StorageActivityBackfillService(
      loader,
      statusReader,
      tracker,
      () => new Date("2026-12-13T00:00:00.000Z"),
    ),
    writes,
  };
}

const baseInput = {
  tenantId,
  identityIds,
  identityInventoryVerified: true as const,
  activityBaselineVerified: true as const,
  activityBaselines: baselines,
};

test("dry run calculates missing and newer activity markers without writing", async () => {
  const h = harness();
  const result = await h.service.run({ ...baseInput, mode: "DRY_RUN" });
  assert.deepEqual(result, {
    mode: "DRY_RUN",
    recordsReviewed: 2,
    markersMissing: 1,
    markersToUpdate: 1,
    markersAlreadyNewer: 1,
    markersWritten: 0,
  });
  assert.equal(h.writes.length, 0);
});

test("apply writes only missing or newer verified baselines", async () => {
  const h = harness();
  const result = await h.service.run({ ...baseInput, mode: "APPLY" });
  assert.equal(result.markersWritten, 1);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0]?.recordId, "record_0001");
  assert.equal(h.writes[0]?.occurredAt, "2026-09-01T00:00:00.000Z");
});

test("requires tenant suspension before reading or writing baseline data", async () => {
  const h = harness("ACTIVE");
  await assert.rejects(h.service.run({ ...baseInput, mode: "APPLY" }), /versioned SUSPENDED tenant/);
  assert.equal(h.writes.length, 0);
});

test("requires both identity and activity baseline attestations", async () => {
  const h = harness();
  await assert.rejects(h.service.run({
    ...baseInput,
    activityBaselineVerified: false as true,
    mode: "APPLY",
  }), /MCS verification/);
  assert.equal(h.writes.length, 0);
});

test("requires exactly one baseline entry for every inventoried record", async () => {
  const h = harness();
  await assert.rejects(h.service.run({
    ...baseInput,
    activityBaselines: [baselines[0]!],
    mode: "APPLY",
  }), /exactly one verified entry/);
  assert.equal(h.writes.length, 0);
});

test("rejects baseline entries for records outside the verified inventory", async () => {
  const h = harness();
  await assert.rejects(h.service.run({
    ...baseInput,
    activityBaselines: [
      ...baselines,
      { identityId: identityIds[0]!, recordId: "record_9999", lastActivityAt: "2026-09-01T00:00:00.000Z" },
    ],
    mode: "APPLY",
  }), /absent from the verified inventory/);
  assert.equal(h.writes.length, 0);
});

test("rejects future or invalid activity timestamps", async () => {
  const h = harness();
  await assert.rejects(h.service.run({
    ...baseInput,
    activityBaselines: [
      { ...baselines[0]!, lastActivityAt: "2027-01-01T00:00:00.000Z" },
      baselines[1]!,
    ],
    mode: "APPLY",
  }), /invalid or future timestamp/);
  await assert.rejects(h.service.run({
    ...baseInput,
    activityBaselines: [
      { ...baselines[0]!, lastActivityAt: "not-a-date" },
      baselines[1]!,
    ],
    mode: "APPLY",
  }), /invalid or future timestamp/);
  assert.equal(h.writes.length, 0);
});

test("rejects duplicate baseline entries", async () => {
  const h = harness();
  await assert.rejects(h.service.run({
    ...baseInput,
    activityBaselines: [...baselines, baselines[0]!],
    mode: "APPLY",
  }), /duplicate records/);
  assert.equal(h.writes.length, 0);
});


test("stops a backfill if the tenant resumes before a marker write", async () => {
  let statusReads = 0;
  const writes: RecordActivityInput[] = [];
  const loader: LifecycleCandidateLoader = { async load() { return records; } };
  const statusReader: TenantLifecycleStatusReader = {
    async getTenantMetadata() {
      statusReads += 1;
      return { status: statusReads === 1 ? "SUSPENDED" : "ACTIVE", version: 1 };
    },
  };
  const tracker: SuspendedTenantRecordActivityTracker = {
    async recordActivity(input) { writes.push(input); },
    async recordActivityForSuspendedTenant(input) { writes.push(input); },
  };
  const service = new StorageActivityBackfillService(
    loader,
    statusReader,
    tracker,
    () => new Date("2026-12-13T00:00:00.000Z"),
  );
  await assert.rejects(service.run({ ...baseInput, mode: "APPLY" }), /status or version changed during activity baseline backfill/);
  assert.equal(writes.length, 0);
});
