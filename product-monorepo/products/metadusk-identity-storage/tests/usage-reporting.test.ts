import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createMisInternalControlPlaneServer } from "../src/internal-control-plane-server.js";
import {
  DynamoDbUsageReportingRepository,
  UsageReportingAuthorizationError,
  UsageReportingDataIntegrityError,
  UsageReportingService,
  UsageReportingTenantNotFoundError,
} from "../src/usage-reporting.js";
import type { TenantControlPlaneService } from "../src/tenant-control-plane.js";

const tenantId = "tnt_" + "a".repeat(32);
const context = { actorId: "mcs_usage_reader", scopes: ["mcs.mis.usage.read"] };

test("usage report reads strongly consistent tenant, monthly request and storage counters", async () => {
  const inputs: Array<Record<string, unknown>> = [];
  const client = {
    async send(command: unknown) {
      assert.ok(command instanceof GetCommand);
      const input = command.input as Record<string, unknown>;
      inputs.push(input);
      const key = input.Key as { SK: string };
      if (key.SK === "METADATA") {
        return { Item: {
          entityType: "MIS_TENANT", status: "ACTIVE",
          monthlyRequestLimit: 100, storageLimitBytes: 10_000,
        } };
      }
      if (key.SK === "USAGE#2026-12") return { Item: { successfulRequests: 30 } };
      if (key.SK === "USAGE#STORAGE") return { Item: { storageBytes: 4_096 } };
      throw new Error("Unexpected usage report key");
    },
  } as unknown as DynamoDBDocumentClient;

  const repository = new DynamoDbUsageReportingRepository(client, "mis-table");
  const report = await new UsageReportingService(repository).getTenantUsage(context, tenantId, "2026-12");

  assert.deepEqual(report, {
    tenantId,
    tenantStatus: "ACTIVE",
    month: "2026-12",
    admittedRequests: 30,
    monthlyRequestLimit: 100,
    monthlyRequestsRemaining: 70,
    storedBytes: 4_096,
    storageLimitBytes: 10_000,
    storageBytesRemaining: 5_904,
  });
  assert.equal(inputs.length, 3);
  for (const input of inputs) {
    assert.equal(input.TableName, "mis-table");
    assert.equal(input.ConsistentRead, true);
    assert.deepEqual((input.Key as { PK: string }).PK, `TENANT#${tenantId}`);
  }
});

test("usage report requires the dedicated MCS usage-read scope", async () => {
  let reads = 0;
  const service = new UsageReportingService({
    async get() {
      reads += 1;
      throw new Error("must not read without scope");
    },
  });
  await assert.rejects(
    service.getTenantUsage({ actorId: "mcs_viewer", scopes: ["mcs.mis.tenants.read"] }, tenantId, "2026-12"),
    UsageReportingAuthorizationError,
  );
  assert.equal(reads, 0);
});

test("usage report fails closed for missing tenants and malformed counters", async () => {
  const missing = new UsageReportingService({
    async get() { throw new UsageReportingTenantNotFoundError(); },
  });
  await assert.rejects(missing.getTenantUsage(context, tenantId, "2026-12"), UsageReportingTenantNotFoundError);

  const malformed = new UsageReportingService({
    async get() {
      return {
        tenantStatus: "ACTIVE",
        monthlyRequestLimit: 100,
        admittedRequests: Number.NaN,
        storageLimitBytes: 10_000,
        storedBytes: 1,
      };
    },
  });
  await assert.rejects(malformed.getTenantUsage(context, tenantId, "2026-12"), UsageReportingDataIntegrityError);

  const unknownStatus = new UsageReportingService({
    async get() {
      return {
        tenantStatus: "UNKNOWN" as "ACTIVE",
        monthlyRequestLimit: null,
        admittedRequests: 0,
        storageLimitBytes: null,
        storedBytes: 0,
      };
    },
  });
  await assert.rejects(unknownStatus.getTenantUsage(context, tenantId, "2026-12"), UsageReportingDataIntegrityError);
});

test("usage report validates tenant and UTC month inputs", async () => {
  const service = new UsageReportingService({ async get() { throw new Error("must not read invalid input"); } });
  await assert.rejects(service.getTenantUsage(context, "tenant-other", "2026-12"), /tenantId is invalid/);
  await assert.rejects(service.getTenantUsage(context, tenantId, "2026-13"), /month must use YYYY-MM/);
});

test("private MCS control plane exposes usage reports only to usage-read operators", async (t) => {
  const service = new UsageReportingService({
    async get(id, month) {
      return {
        tenantStatus: "SUSPENDED",
        monthlyRequestLimit: null,
        admittedRequests: 9,
        storageLimitBytes: null,
        storedBytes: 2_048,
      };
    },
  });
  const audit: string[] = [];
  const server = createMisInternalControlPlaneServer({
    tenants: {} as TenantControlPlaneService,
    usageReporting: service,
    audit: async (event) => { audit.push(event.action); },
    verifyMcsToken: async (token) => ({
      sub: "mcs_usage_reader",
      scope: token === "reader" ? "mcs.mis.usage.read" : "mcs.mis.tenants.read",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}/internal/v1/tenants/${tenantId}/usage?month=2026-12`;

  const allowed = await fetch(base, { headers: { authorization: "Bearer reader" } });
  assert.equal(allowed.status, 200);
  const body = await allowed.json() as { usage: { admittedRequests: number; storedBytes: number; monthlyRequestsRemaining: number | null } };
  assert.equal(body.usage.admittedRequests, 9);
  assert.equal(body.usage.storedBytes, 2_048);
  assert.equal(body.usage.monthlyRequestsRemaining, null);

  const forbidden = await fetch(base, { headers: { authorization: "Bearer tenant-reader" } });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(audit, ["tenant.usage_read"]);
});


test("private MCS OpenAPI contract documents the usage report route and response schema", async () => {
  const yaml = await readFile(new URL("../docs/MCS-INTERNAL-CONTROL-PLANE-OPENAPI.yaml", import.meta.url), "utf8");
  const document = parse(yaml) as {
    openapi?: string;
    paths?: Record<string, { get?: {
      operationId?: string;
      description?: string;
      responses?: Record<string, { content?: Record<string, { schema?: { properties?: Record<string, { $ref?: string }> } }> }>;
    } }>;
    components?: { schemas?: Record<string, unknown> };
  };
  assert.equal(document.openapi, "3.1.0");
  const operation = document.paths?.["/internal/v1/tenants/{tenantId}/usage"]?.get;
  assert.equal(operation?.operationId, "getTenantUsageReport");
  assert.match(operation?.description ?? "", /mcs\.mis\.usage\.read/);
  assert.ok(operation?.responses?.["200"]);
  assert.ok(operation?.responses?.["403"]);
  assert.ok(operation?.responses?.["503"]);
  assert.ok(document.components?.schemas?.TenantUsageReport);
});
