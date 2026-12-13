import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createMisApiServer } from "../src/api-server.js";
import { IdentityRecordService } from "../src/identity-record-service.js";
import type { IdentityRecord, IdentityRecordRepository, PutRecordCommand } from "../src/types.js";

class TestRepository implements IdentityRecordRepository {
  private records = new Map<string, IdentityRecord>();
  private key(t: string, i: string, r: string) { return [t, i, r].join(":"); }
  async put(command: PutRecordCommand) {
    const key = this.key(command.tenantId, command.identityId, command.record.recordId);
    const current = this.records.get(key);
    if (command.expectedVersion !== undefined && current?.version !== command.expectedVersion) {
      throw new Error("conditional write failed");
    }
    if (command.expectedVersion === undefined && current) throw new Error("already exists");
    this.records.set(key, command.record);
  }
  async get(input: { tenantId: string; identityId: string; recordId: string }) {
    return this.records.get(this.key(input.tenantId, input.identityId, input.recordId)) ?? null;
  }
  async delete(input: { tenantId: string; identityId: string; recordId: string; expectedVersion: number }) {
    const key = this.key(input.tenantId, input.identityId, input.recordId);
    if (this.records.get(key)?.version !== input.expectedVersion) throw new Error("conditional delete failed");
    this.records.delete(key);
  }
}

test("HTTP API authenticates and creates tenant-scoped records", async (t) => {
  const server = createMisApiServer({
    service: new IdentityRecordService(new TestRepository()),
    verifyToken: async (token) => {
      if (token !== "valid") throw new Error("bad token");
      return { sub: "client_app_01", tenant_id: "tenant_0001", scope: "mis.records.read mis.records.write" };
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const noAuth = await fetch(`${base}/v1/identities/identity_0001/records`, { method: "POST" });
  assert.equal(noAuth.status, 401);

  const created = await fetch(`${base}/v1/identities/identity_0001/records`, {
    method: "POST",
    headers: { authorization: "Bearer valid", "content-type": "application/json" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Example" } }),
  });
  assert.equal(created.status, 201);
  const record = await created.json() as IdentityRecord;
  assert.equal(record.tenantId, "tenant_0001");
  assert.equal(created.headers.get("location")?.endsWith(record.recordId), true);

  const fetched = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    headers: { authorization: "Bearer valid" },
  });
  assert.equal(fetched.status, 200);
});
