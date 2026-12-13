import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbLifecyclePolicyControlPlane,
  LifecyclePolicyAuthorizationError,
  LifecyclePolicyConflictError,
  type McsLifecycleOperatorContext,
  type SubmitLifecyclePolicyInput,
} from "../src/lifecycle-policy-control-plane.js";

const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const identityId = "identity_0001";
const recordId = "record_0001";
const manageContext: McsLifecycleOperatorContext = {
  tenantId, subjectId: "mcs_operator_writer", scopes: ["mcs.mis.lifecycle.policies.manage"],
};
const approveContext: McsLifecycleOperatorContext = {
  tenantId, subjectId: "mcs_operator_approver", scopes: ["mcs.mis.lifecycle.policies.approve"],
};
const policyInput: SubmitLifecyclePolicyInput = {
  identityId,
  recordId,
  legalHold: false,
  archivalApproved: true,
  containsRawIdentityDocument: false,
  retentionExpiresAt: "2027-01-01T00:00:00.000Z",
};

function harness(existing?: Record<string, unknown>) {
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      commands.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "GetCommand") return { Item: existing };
      return {};
    },
  };
  return {
    control: new DynamoDbLifecyclePolicyControlPlane(
      client as unknown as DynamoDBDocumentClient,
      "mis-table",
      () => new Date("2026-12-13T00:00:00.000Z"),
    ),
    commands,
  };
}

test("submits a pending policy and an audit item atomically", async () => {
  const h = harness();
  const result = await h.control.submit(manageContext, policyInput);
  assert.equal(result.approvalStatus, "PENDING");
  assert.equal(result.version, 1);
  assert.equal(result.createdBy, manageContext.subjectId);
  const tx = h.commands[0]?.input.TransactItems as Array<Record<string, unknown>>;
  assert.equal(h.commands[0]?.name, "TransactWriteCommand");
  assert.equal(tx.length, 2);
  const policyPut = tx[0]?.Put as Record<string, unknown>;
  const item = policyPut.Item as Record<string, unknown>;
  assert.equal(item.PK, "TENANT#" + tenantId);
  assert.equal(item.entityType, "MIS_LIFECYCLE_POLICY");
  assert.equal(item.approvalStatus, "PENDING");
  assert.equal("approvedBy" in item, false);
  const auditPut = tx[1]?.Put as Record<string, unknown>;
  assert.equal((auditPut.Item as Record<string, unknown>).entityType, "MIS_LIFECYCLE_POLICY_AUDIT");
});

test("revises a policy with optimistic version check and returns it to pending", async () => {
  const h = harness({
    entityType: "MIS_LIFECYCLE_POLICY",
    tenantId, identityId, recordId,
    version: 4,
    createdAt: "2026-12-01T00:00:00.000Z",
    approvalStatus: "APPROVED",
  });
  const result = await h.control.submit(manageContext, { ...policyInput, expectedVersion: 4 });
  assert.equal(result.version, 5);
  assert.equal(result.approvalStatus, "PENDING");
  assert.equal(result.createdAt, "2026-12-01T00:00:00.000Z");
  const tx = h.commands[1]?.input.TransactItems as Array<Record<string, unknown>>;
  const policyPut = tx[0]?.Put as Record<string, unknown>;
  assert.equal(policyPut.ConditionExpression, "#version = :expectedVersion");
  assert.equal((policyPut.ExpressionAttributeValues as Record<string, unknown>)[":expectedVersion"], 4);
});

test("requires a different operator to approve a pending policy", async () => {
  const h = harness({
    entityType: "MIS_LIFECYCLE_POLICY",
    tenantId, identityId, recordId,
    version: 2,
    createdBy: manageContext.subjectId,
    createdAt: "2026-12-01T00:00:00.000Z",
    approvalStatus: "PENDING",
    legalHold: false,
    archivalApproved: true,
    containsRawIdentityDocument: false,
    retentionExpiresAt: null,
  });
  const result = await h.control.approve(approveContext, { identityId, recordId, expectedVersion: 2 });
  assert.equal(result.approvalStatus, "APPROVED");
  assert.equal(result.version, 3);
  assert.equal(result.approvedBy, approveContext.subjectId);
  const tx = h.commands[1]?.input.TransactItems as Array<Record<string, unknown>>;
  const update = tx[0]?.Update as Record<string, unknown>;
  assert.match(String(update.ConditionExpression), /createdBy <> :approver/);
  assert.equal((update.ExpressionAttributeValues as Record<string, unknown>)[":expectedVersion"], 2);
  assert.equal((tx[1]?.Put as Record<string, unknown>).Item !== undefined, true);
});

test("rejects self-approval and missing operator scopes", async () => {
  const pending = {
    entityType: "MIS_LIFECYCLE_POLICY",
    tenantId, identityId, recordId,
    version: 1,
    createdBy: manageContext.subjectId,
    approvalStatus: "PENDING",
  };
  const h = harness(pending);
  await assert.rejects(
    h.control.approve({ ...approveContext, subjectId: manageContext.subjectId }, {
      identityId, recordId, expectedVersion: 1,
    }),
    LifecyclePolicyAuthorizationError,
  );
  await assert.rejects(
    h.control.submit(approveContext, policyInput),
    LifecyclePolicyAuthorizationError,
  );
  await assert.rejects(
    h.control.approve(manageContext, { identityId, recordId, expectedVersion: 1 }),
    LifecyclePolicyAuthorizationError,
  );
});

test("rejects invalid retention timestamps and stale policy versions", async () => {
  const h = harness({
    entityType: "MIS_LIFECYCLE_POLICY",
    tenantId, identityId, recordId,
    version: 2,
    approvalStatus: "PENDING",
  });
  await assert.rejects(
    h.control.submit(manageContext, { ...policyInput, retentionExpiresAt: "not-a-date" }),
    /future timestamp/,
  );
  await assert.rejects(
    h.control.submit(manageContext, { ...policyInput, expectedVersion: 1 }),
    LifecyclePolicyConflictError,
  );
  await assert.rejects(
    h.control.approve(approveContext, { identityId, recordId, expectedVersion: 1 }),
    LifecyclePolicyConflictError,
  );
});
