import test from "node:test";
import assert from "node:assert/strict";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDbUsageReconciliationRepository,
  UsageReconciliationService,
} from "../src/usage-reconciliation.js";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

const tenantId = `tnt_${"a".repeat(32)}`;
const operator = { actorId: "mcs_usage_operator", scopes: ["mcs.mis.usage.reconcile"] };

test("usage reconciliation explicitly reports non-zero drift for operator attention", async () => {
  let applied = 0;
  const repository = {
    async inspect() {
      return { tenantVersion: 4, eventCount: 12, recordedCount: 10 };
    },
    async apply() { applied += 1; },
  } as unknown as DynamoDbUsageReconciliationRepository;
  const service = new UsageReconciliationService(repository);

  const preview = await service.reconcileTenant(operator, tenantId, "2026-12");
  assert.equal(preview.drift, 2);
  assert.equal(preview.driftDetected, true);
  assert.equal(preview.status, "DRIFT_DETECTED");
  assert.equal(preview.applied, false);
  assert.equal(applied, 0);

  const repaired = await service.reconcileTenant(operator, tenantId, "2026-12", true);
  assert.equal(repaired.status, "DRIFT_DETECTED");
  assert.equal(repaired.applied, true);
  assert.equal(applied, 1);
});

test("usage reconciliation reports IN_SYNC when counters agree", async () => {
  const repository = {
    async inspect() {
      return { tenantVersion: 4, eventCount: 10, recordedCount: 10 };
    },
    async apply() { throw new Error("must not apply an in-sync counter"); },
  } as unknown as DynamoDbUsageReconciliationRepository;
  const result = await new UsageReconciliationService(repository)
    .reconcileTenant(operator, tenantId, "2026-12", true);

  assert.equal(result.drift, 0);
  assert.equal(result.driftDetected, false);
  assert.equal(result.status, "IN_SYNC");
  assert.equal(result.applied, false);
});

test("usage reconciliation rejects malformed persisted monthly counters", async () => {
  const client = {
    async send(command: unknown) {
      if (command instanceof GetCommand) {
        if (command.input.Key?.SK === "METADATA") {
          return { Item: { status: "SUSPENDED", version: 1 } };
        }
        return { Item: { successfulRequests: "7" } };
      }
      if (command instanceof QueryCommand) return { Items: [] };
      throw new Error("Unexpected DynamoDB command");
    },
  } as unknown as DynamoDBDocumentClient;
  const repository = new DynamoDbUsageReconciliationRepository(client, "mis-table");

  await assert.rejects(repository.inspect(tenantId, "2026-12"), /Monthly usage counter is invalid/);
});
