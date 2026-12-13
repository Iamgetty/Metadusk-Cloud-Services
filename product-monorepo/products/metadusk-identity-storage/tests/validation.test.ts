import test from "node:test";
import assert from "node:assert/strict";
import { IdentityRecordService, RecordNotFoundError } from "../src/identity-record-service.js";
import type { IdentityRecord, IdentityRecordRepository, PutRecordCommand } from "../src/types.js";
import { assertOpaqueId, InvalidRecordError, validateCreateRecordInput } from "../src/validation.js";

test("accepts an approved metadata record", () => {
  assert.doesNotThrow(() => validateCreateRecordInput({
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    data: { displayName: "Example User", preferences: { language: "en" } },
  }));
});

test("rejects authentication secrets recursively, including camelCase fields", () => {
  assert.throws(() => validateCreateRecordInput({
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    data: { profile: { recoveryCode: "must-not-be-stored" } },
  }), InvalidRecordError);
});

test("rejects client-supplied tenant routing fields", () => {
  assert.throws(() => validateCreateRecordInput({
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    data: {},
    tenantId: "tenant-override",
  } as never), InvalidRecordError);
});

test("rejects direct identifiers as storage IDs", () => {
  assert.throws(() => assertOpaqueId("person@example.com", "identityId"), InvalidRecordError);
});

class MemoryRepository implements IdentityRecordRepository {
  private readonly records = new Map<string, IdentityRecord>();
  private key(tenantId: string, identityId: string, recordId: string) {
    return [tenantId, identityId, recordId].join(":");
  }
  async put(command: PutRecordCommand): Promise<void> {
    this.records.set(this.key(command.tenantId, command.identityId, command.record.recordId), command.record);
  }
  async get(input: { tenantId: string; identityId: string; recordId: string }) {
    return this.records.get(this.key(input.tenantId, input.identityId, input.recordId)) ?? null;
  }
  async list(input: { tenantId: string; identityId: string; limit: number; cursor?: string }) {
    const items = [...this.records.values()]
      .filter((record) => record.tenantId === input.tenantId && record.identityId === input.identityId)
      .slice(0, input.limit);
    return { items, nextCursor: null };
  }
  async delete(input: { tenantId: string; identityId: string; recordId: string; expectedVersion: number }) {
    const key = this.key(input.tenantId, input.identityId, input.recordId);
    const current = this.records.get(key);
    if (current?.version === input.expectedVersion) this.records.delete(key);
  }
}

test("record lookup is tenant-scoped", async () => {
  const service = new IdentityRecordService(new MemoryRepository());
  const owner = { tenantId: "tenant_0001", subjectId: "app_000001", scopes: ["mis.records.write", "mis.records.read"] };
  const otherTenant = { tenantId: "tenant_0002", subjectId: "app_000002", scopes: ["mis.records.read"] };
  const created = await service.create(owner, "identity_0001", {
    recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Example" },
  });
  await assert.rejects(
    service.get(otherTenant, "identity_0001", created.recordId),
    RecordNotFoundError,
  );
});
