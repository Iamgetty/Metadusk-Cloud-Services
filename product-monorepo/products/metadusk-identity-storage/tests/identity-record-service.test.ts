import test from "node:test";
import assert from "node:assert/strict";
import { IdentityRecordService, RecordNotFoundError } from "../src/identity-record-service.js";
import type { IdentityRecord, IdentityRecordRepository, PutRecordCommand } from "../src/types.js";

const tenantA = `tnt_${"a".repeat(32)}`;
const tenantB = `tnt_${"b".repeat(32)}`;
const context = { tenantId: tenantA, subjectId: "client_app_01", scopes: ["mis.records.read", "mis.records.write"] };

const record = (tenantId: string, identityId = "identity_0001"): IdentityRecord => ({
  tenantId, identityId, recordId: "record_0001", recordType: "CONTACT_PROFILE",
  schemaVersion: 1, version: 1, data: { displayName: "Private" },
  createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
});

class IsolationRepository implements IdentityRecordRepository {
  readonly puts: PutRecordCommand[] = [];
  returnedRecord: IdentityRecord | null = null;
  returnedItems: readonly IdentityRecord[] = [];
  async put(command: PutRecordCommand) { this.puts.push(command); }
  async get() { return this.returnedRecord; }
  async list() { return { items: this.returnedItems, nextCursor: null }; }
  async delete() {}
}

test("create derives tenant ownership only from authenticated context", async () => {
  const repository = new IsolationRepository();
  const service = new IdentityRecordService(repository, () => new Date("2026-12-13T00:00:00.000Z"), () => "record_0002");
  const created = await service.create(context, "identity_0001", {
    recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Client A" },
  });
  assert.equal(created.tenantId, tenantA);
  assert.equal(repository.puts[0]?.tenantId, tenantA);
  assert.equal(repository.puts[0]?.record.tenantId, tenantA);
});

test("get fails closed if a repository ever returns another tenant's record", async () => {
  const repository = new IsolationRepository();
  repository.returnedRecord = record(tenantB);
  const service = new IdentityRecordService(repository);
  await assert.rejects(service.get(context, "identity_0001", "record_0001"), RecordNotFoundError);
});

test("list filters out records belonging to another tenant or identity", async () => {
  const repository = new IsolationRepository();
  repository.returnedItems = [
    record(tenantA, "identity_0001"),
    record(tenantB, "identity_0001"),
    record(tenantA, "identity_0002"),
  ];
  const service = new IdentityRecordService(repository);
  const page = await service.list(context, "identity_0001");
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.tenantId, tenantA);
  assert.equal(page.items[0]?.identityId, "identity_0001");
});

test("read and write scopes remain separate", async () => {
  const repository = new IsolationRepository();
  const service = new IdentityRecordService(repository);
  await assert.rejects(service.create(
    { ...context, scopes: ["mis.records.read"] },
    "identity_0001",
    { recordType: "CONTACT_PROFILE", schemaVersion: 1, data: {} },
  ), /Write scope is required/);
  await assert.rejects(service.get(
    { ...context, scopes: ["mis.records.write"] },
    "identity_0001",
    "record_0001",
  ), /Read scope is required/);
});


test("records lifecycle activity for create, read, list and update", async () => {
  const repository = new IsolationRepository();
  repository.returnedRecord = record(tenantA);
  repository.returnedItems = [record(tenantA)];
  const events: Array<{ tenantId: string; identityId: string; recordId: string; occurredAt: string }> = [];
  const tracker = {
    async recordActivity(input: { tenantId: string; identityId: string; recordId: string; occurredAt: string }) {
      events.push(input);
    },
  };
  const service = new IdentityRecordService(
    repository,
    () => new Date("2026-12-13T00:00:00.000Z"),
    () => "record_0002",
    tracker,
  );

  await service.create(context, "identity_0001", {
    recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "New" },
  });
  await service.get(context, "identity_0001", "record_0001");
  await service.list(context, "identity_0001");
  await service.update(context, "identity_0001", "record_0001", {
    recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Updated" },
  }, 1);

  assert.equal(events.length, 4);
  assert.ok(events.every((event) => event.tenantId === tenantA));
  assert.ok(events.every((event) => event.identityId === "identity_0001"));
  assert.deepEqual(events.map((event) => event.recordId), [
    "record_0002", "record_0001", "record_0001", "record_0001",
  ]);
});
