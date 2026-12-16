import test from "node:test";
import assert from "node:assert/strict";
import { readUsageOutboxSchedulerConfig } from "../src/usage-outbox-scheduler-config.js";

test("scheduler configuration is disabled by default", () => {
  assert.deepEqual(readUsageOutboxSchedulerConfig({}), { enabled: false });
});

test("scheduler configuration rejects an invalid activation flag", () => {
  assert.throws(
    () => readUsageOutboxSchedulerConfig({ MIS_USAGE_SCHEDULER_ENABLED: "yes" }),
    /must be true or false/,
  );
});

test("enabled scheduler requires explicit MCS-approved work and lease bounds", () => {
  assert.throws(
    () => readUsageOutboxSchedulerConfig({ MIS_USAGE_SCHEDULER_ENABLED: "true" }),
    /MAX_TENANTS_PER_RUN is required/,
  );
  assert.throws(
    () => readUsageOutboxSchedulerConfig({
      MIS_USAGE_SCHEDULER_ENABLED: "true",
      MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN: "20",
    }),
    /LEASE_MS is required/,
  );
});

test("enabled scheduler accepts bounded explicit configuration", () => {
  assert.deepEqual(readUsageOutboxSchedulerConfig({
    MIS_USAGE_SCHEDULER_ENABLED: "true",
    MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN: "20",
    MIS_USAGE_SCHEDULER_LEASE_MS: "90000",
  }), { enabled: true, maxTenantsPerRun: 20, leaseMilliseconds: 90_000 });
});

test("enabled scheduler rejects malformed and out-of-range bounds", () => {
  for (const value of ["0", "101", "1.5", "-1", "01", "NaN"]) {
    assert.throws(() => readUsageOutboxSchedulerConfig({
      MIS_USAGE_SCHEDULER_ENABLED: "true",
      MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN: value,
      MIS_USAGE_SCHEDULER_LEASE_MS: "90000",
    }));
  }
  for (const value of ["64999", "900001", "90000ms"]) {
    assert.throws(() => readUsageOutboxSchedulerConfig({
      MIS_USAGE_SCHEDULER_ENABLED: "true",
      MIS_USAGE_SCHEDULER_MAX_TENANTS_PER_RUN: "20",
      MIS_USAGE_SCHEDULER_LEASE_MS: value,
    }));
  }
});
