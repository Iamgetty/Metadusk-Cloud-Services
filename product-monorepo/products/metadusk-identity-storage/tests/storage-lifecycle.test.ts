import test from "node:test";
import assert from "node:assert/strict";
import { evaluateStorageLifecycle, type StorageLifecycleCandidate, type StorageLifecyclePolicy } from "../src/storage-lifecycle.js";

const now = new Date("2026-12-13T00:00:00.000Z");
const policy: StorageLifecyclePolicy = {
  warmAfterDays: 90,
  coldAfterDays: 365,
  coldDestination: "S3_GLACIER_FLEXIBLE_RETRIEVAL",
};
const candidate: StorageLifecycleCandidate = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
  currentTier: "HOT",
  createdAt: "2025-01-01T00:00:00.000Z",
  lastActivityAt: "2025-01-01T00:00:00.000Z",
  legalHold: false,
  retentionExpired: false,
  archivalApproved: true,
  containsRawIdentityDocument: false,
};

test("moves an inactive hot record to the warm DynamoDB class", () => {
  const result = evaluateStorageLifecycle({ ...candidate, lastActivityAt: "2026-08-01T00:00:00.000Z" }, policy, now);
  assert.equal(result.action, "TRANSITION");
  if (result.action !== "TRANSITION") return;
  assert.equal(result.to, "WARM");
  assert.equal(result.destination, "DYNAMODB_STANDARD_IA");
});

test("moves sufficiently inactive records to the configured Glacier destination", () => {
  const result = evaluateStorageLifecycle(candidate, policy, now);
  assert.equal(result.action, "TRANSITION");
  if (result.action !== "TRANSITION") return;
  assert.equal(result.to, "COLD");
  assert.equal(result.destination, "S3_GLACIER_FLEXIBLE_RETRIEVAL");
});

test("legal hold blocks archival", () => {
  const result = evaluateStorageLifecycle({ ...candidate, legalHold: true }, policy, now);
  assert.equal(result.action, "NOOP");
  assert.match(result.reason, /Legal hold/);
});

test("expired retention is routed to deletion review, not archival", () => {
  const result = evaluateStorageLifecycle({ ...candidate, retentionExpired: true }, policy, now);
  assert.equal(result.action, "RETENTION_REVIEW");
});

test("raw identity documents are excluded from the metadata archival path", () => {
  const result = evaluateStorageLifecycle({ ...candidate, containsRawIdentityDocument: true }, policy, now);
  assert.equal(result.action, "NOOP");
  assert.match(result.reason, /separately approved/);
});

test("missing trusted last-activity timestamp fails closed", () => {
  const { lastActivityAt: _lastActivityAt, ...withoutAccess } = candidate;
  const result = evaluateStorageLifecycle(withoutAccess, policy, now);
  assert.equal(result.action, "NOOP");
  assert.match(result.reason, /last-activity timestamp/);
});

test("requires cold threshold not to precede warm threshold", () => {
  assert.throws(() => evaluateStorageLifecycle(candidate, { ...policy, warmAfterDays: 400, coldAfterDays: 90 }, now), /coldAfterDays/);
});

test("rejects invalid timestamp and invalid threshold values", () => {
  assert.throws(() => evaluateStorageLifecycle({ ...candidate, lastActivityAt: "not-a-date" }, policy, now), /valid timestamp/);
  assert.throws(() => evaluateStorageLifecycle(candidate, { ...policy, warmAfterDays: -1 }, now), /non-negative integer/);
});

test("does not downgrade an already warm record", () => {
  const result = evaluateStorageLifecycle({ ...candidate, currentTier: "WARM", lastActivityAt: "2026-08-01T00:00:00.000Z" }, policy, now);
  assert.equal(result.action, "NOOP");
});
