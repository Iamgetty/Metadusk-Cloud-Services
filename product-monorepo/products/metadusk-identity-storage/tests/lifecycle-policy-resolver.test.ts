import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDbLifecyclePolicyMetadataResolver } from "../src/lifecycle-policy-resolver.js";

const input = {
  tenantId: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  identityId: "identity_0001",
  recordId: "record_0001",
};
const approvedPolicy = {
  entityType: "MIS_LIFECYCLE_POLICY",
  ...input,
  approvalStatus: "APPROVED",
  approvedBy: "mcs_operator_01",
  approvedAt: "2026-12-01T00:00:00.000Z",
  version: 2,
  legalHold: false,
  archivalApproved: true,
  containsRawIdentityDocument: false,
  retentionExpiresAt: "2027-01-01T00:00:00.000Z",
};

function resolverFor(item: Record<string, unknown> | undefined) {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async send(command: { input: Record<string, unknown> }) {
      calls.push(command.input);
      return { Item: item };
    },
  };
  return {
    resolver: new DynamoDbLifecyclePolicyMetadataResolver(
      client as unknown as DynamoDBDocumentClient,
      "mis-table",
      () => new Date("2026-12-13T00:00:00.000Z"),
    ),
    calls,
  };
}

test("resolves approved MCS policy metadata and calculates retention state", async () => {
  const h = resolverFor(approvedPolicy);
  const result = await h.resolver.resolve(input);
  assert.deepEqual(result, {
    verified: true,
    legalHold: false,
    retentionExpired: false,
    archivalApproved: true,
    containsRawIdentityDocument: false,
  });
  const key = h.calls[0]?.Key as Record<string, unknown>;
  assert.equal(key.PK, "TENANT#" + input.tenantId);
  assert.equal(key.SK, "LIFECYCLE_POLICY#IDENTITY#" + input.identityId + "#RECORD#" + input.recordId);
});

test("routes expired retention to deletion review", async () => {
  const h = resolverFor({ ...approvedPolicy, retentionExpiresAt: "2026-12-12T00:00:00.000Z" });
  const result = await h.resolver.resolve(input);
  assert.equal(result?.retentionExpired, true);
});

test("does not treat pending or unapproved policy as verified", async () => {
  const pending = resolverFor({ ...approvedPolicy, approvalStatus: "PENDING" });
  assert.equal(await pending.resolver.resolve(input), null);
  const notApproved = resolverFor({ ...approvedPolicy, archivalApproved: false });
  assert.equal((await notApproved.resolver.resolve(input))?.archivalApproved, false);
});

test("fails closed on mismatched ownership, missing approver or malformed version", async () => {
  const wrongTenant = resolverFor({ ...approvedPolicy, tenantId: "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
  assert.equal(await wrongTenant.resolver.resolve(input), null);
  const missingApprover = resolverFor({ ...approvedPolicy, approvedBy: "" });
  assert.equal(await missingApprover.resolver.resolve(input), null);
  const invalidVersion = resolverFor({ ...approvedPolicy, version: 0 });
  assert.equal(await invalidVersion.resolver.resolve(input), null);
});

test("fails closed on malformed approval and retention timestamps", async () => {
  const invalidApproval = resolverFor({ ...approvedPolicy, approvedAt: "not-a-date" });
  assert.equal(await invalidApproval.resolver.resolve(input), null);
  const invalidExpiry = resolverFor({ ...approvedPolicy, retentionExpiresAt: "not-a-date" });
  assert.equal(await invalidExpiry.resolver.resolve(input), null);
});

test("returns null when no lifecycle policy exists", async () => {
  const h = resolverFor(undefined);
  assert.equal(await h.resolver.resolve(input), null);
});
