import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  reconcileTenantStorageUsage,
  StorageReconciliationConflictError,
} from "../src/storage-reconciliation.js";

const tenantId = `tnt_${"a".repeat(32)}`;
const identityId = "identity_0001";

function fakeClient(options: {
  status?: string;
  aggregate?: number;
  transactionError?: boolean;
} = {}) {
  const sent: unknown[] = [];
  const client = {
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") {
          return { Item: { status: options.status ?? "SUSPENDED", version: 7 } };
        }
        if (command.input.Key?.SK === "USAGE#STORAGE") {
          return options.aggregate === undefined
            ? {}
            : { Item: { storageBytes: options.aggregate } };
        }
      }
      if (command instanceof QueryCommand) {
        return {
          Items: [{
            PK: `TENANT#${tenantId}#IDENTITY#${identityId}`,
            SK: "RECORD#record_0001",
            entityType: "IDENTITY_RECORD",
            tenantId,
            identityId,
            data: { displayName: "Example" },
          }],
        };
      }
      if (command instanceof TransactWriteCommand) {
        if (options.transactionError) {
          const error = new Error("transaction cancelled");
          error.name = "TransactionCanceledException";
          throw error;
        }
        return {};
      }
      throw new Error("Unexpected DynamoDB command");
    },
  };
  return { client: client as unknown as DynamoDBDocumentClient, sent };
}

test("dry-run calculates bytes with Query and never writes", async () => {
  const { client, sent } = fakeClient({ aggregate: 12 });
  const result = await reconcileTenantStorageUsage(client, "mis-identity-records", {
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
    apply: false,
  });
  assert.equal(result.recordCount, 1);
  assert.equal(result.calculatedStorageBytes, Buffer.byteLength(JSON.stringify({ displayName: "Example" }), "utf8"));
  assert.equal(result.previousStorageBytes, 12);
  assert.equal(result.applied, false);
  assert.ok(sent.some((command) => command instanceof QueryCommand));
  assert.equal(sent.some((command) => command instanceof TransactWriteCommand), false);
});

test("apply replaces the aggregate only in a suspended-tenant conditional transaction", async () => {
  const { client, sent } = fakeClient({ aggregate: 12 });
  const result = await reconcileTenantStorageUsage(client, "mis-identity-records", {
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
    apply: true,
  });
  assert.equal(result.applied, true);
  const transaction = sent.find((command) => command instanceof TransactWriteCommand) as TransactWriteCommand;
  assert.ok(transaction);
  assert.equal(transaction.input.TransactItems?.length, 2);
  const condition = transaction.input.TransactItems?.find((item) => "ConditionCheck" in item);
  assert.ok(condition && "ConditionCheck" in condition);
  assert.equal(condition.ConditionCheck?.ExpressionAttributeValues?.[":suspended"], "SUSPENDED");
  const aggregate = transaction.input.TransactItems?.find((item) => "Put" in item && item.Put?.Item?.SK === "USAGE#STORAGE");
  assert.ok(aggregate && "Put" in aggregate);
  assert.equal(aggregate.Put?.Item?.storageBytes, result.calculatedStorageBytes);
  assert.match(aggregate.Put?.ConditionExpression ?? "", /storageBytes = :previousBytes/);
});

test("refuses to reconcile an ACTIVE tenant", async () => {
  const { client } = fakeClient({ status: "ACTIVE" });
  await assert.rejects(reconcileTenantStorageUsage(client, "mis-identity-records", {
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
    apply: true,
  }), /SUSPENDED tenant/);
});

test("requires an explicitly verified identity inventory", async () => {
  const { client, sent } = fakeClient();
  await assert.rejects(reconcileTenantStorageUsage(client, "mis-identity-records", {
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: false,
    apply: true,
  }), /complete, MCS-verified identity inventory/);
  assert.equal(sent.length, 0);
});

test("turns concurrent aggregate changes into a reconciliation conflict", async () => {
  const { client } = fakeClient({ transactionError: true });
  await assert.rejects(reconcileTenantStorageUsage(client, "mis-identity-records", {
    tenantId,
    identityIds: [identityId],
    identityInventoryVerified: true,
    apply: true,
  }), StorageReconciliationConflictError);
});

test("rejects duplicate identities before querying", async () => {
  const { client, sent } = fakeClient();
  await assert.rejects(reconcileTenantStorageUsage(client, "mis-identity-records", {
    tenantId,
    identityIds: [identityId, identityId],
    identityInventoryVerified: true,
    apply: false,
  }), /must not contain duplicates/);
  assert.equal(sent.length, 0);
});
