import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createMisApiServer } from "../src/api-server.js";
import { TenantRateLimitExceededError } from "../src/distributed-rate-limit.js";
import { RecordTransitionInProgressError } from "../src/dynamodb-identity-record-repository.js";
import { ArchiveRestoreRequiredError } from "../src/dynamodb-archived-record.js";
import { IdentityRecordService } from "../src/identity-record-service.js";
import type { IdentityRecord, IdentityRecordRepository, PutRecordCommand, RecordIdempotencyWrite, RecordIdempotencyResult } from "../src/types.js";
import { IdempotencyConflictError } from "../src/usage-metering.js";

class TestRepository implements IdentityRecordRepository {
  constructor(private readonly blockUpdatesDuringTransition = false) {}
  private records = new Map<string, IdentityRecord>();
  private idempotency = new Map<string, RecordIdempotencyResult>();
  private key(t: string, i: string, r: string) { return [t, i, r].join(":"); }
  async getIdempotencyResult(input: { tenantId: string; requestId: string; requestFingerprint: string; operation: RecordIdempotencyWrite["operation"] }) {
    const result = this.idempotency.get(input.tenantId + ":" + input.requestId);
    if (!result) return null;
    if (result.requestFingerprint !== input.requestFingerprint || result.operation !== input.operation) throw new IdempotencyConflictError();
    return result;
  }
  async putIdempotent(command: PutRecordCommand & { idempotency: RecordIdempotencyWrite }) {
    const prior = await this.getIdempotencyResult({ tenantId: command.tenantId, ...command.idempotency });
    if (prior) {
      const record = await this.get({ tenantId: prior.tenantId, identityId: prior.identityId, recordId: prior.recordId });
      if (!record || record.version !== prior.recordVersion) throw new Error("idempotency result unavailable");
      return record;
    }
    await this.put(command);
    this.idempotency.set(command.tenantId + ":" + command.idempotency.requestId, {
      tenantId: command.tenantId, ...command.idempotency, identityId: command.identityId,
      recordId: command.record.recordId, recordVersion: command.record.version,
      statusCode: command.idempotency.operation === "record.create" ? 201 : 200,
    });
    return command.record;
  }
  async deleteIdempotent(input: { tenantId: string; identityId: string; recordId: string; expectedVersion: number; idempotency: RecordIdempotencyWrite }) {
    const prior = await this.getIdempotencyResult({ tenantId: input.tenantId, ...input.idempotency });
    if (prior) return;
    await this.delete(input);
    this.idempotency.set(input.tenantId + ":" + input.idempotency.requestId, {
      tenantId: input.tenantId, ...input.idempotency, identityId: input.identityId,
      recordId: input.recordId, recordVersion: input.expectedVersion, statusCode: 204,
    });
  }
  async put(command: PutRecordCommand) {
    if (this.blockUpdatesDuringTransition && command.expectedVersion !== undefined) throw new RecordTransitionInProgressError();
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
  async list(input: { tenantId: string; identityId: string; limit: number; cursor?: string }) {
    const items = [...this.records.values()]
      .filter((record) => record.tenantId === input.tenantId && record.identityId === input.identityId)
      .slice(0, input.limit);
    return { items, nextCursor: null };
  }
  async delete(input: { tenantId: string; identityId: string; recordId: string; expectedVersion: number }) {
    const key = this.key(input.tenantId, input.identityId, input.recordId);
    if (this.records.get(key)?.version !== input.expectedVersion) throw new Error("conditional delete failed");
    this.records.delete(key);
  }
}

test("HTTP API authenticates and creates tenant-scoped records", async (t) => {
  const metered: string[] = [];
  const requestIds = new Set<string>();
  const server = createMisApiServer({
    service: new IdentityRecordService(new TestRepository()),
    verifyToken: async (token) => {
      if (token !== "valid") throw new Error("bad token");
      return { sub: "client_app_01", tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", scope: "mis.records.read mis.records.write" };
    },
    usage: { async admitRequest(event) {
      if (requestIds.has(event.eventId)) return "duplicate" as const;
      requestIds.add(event.eventId);
      metered.push(event.operation);
      return "admitted" as const;
    } },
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
    headers: { authorization: "Bearer valid", "content-type": "application/json", "x-request-id": "req_create_000001" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Example" } }),
  });
  assert.equal(created.status, 201);
  const record = await created.json() as IdentityRecord;
  assert.equal(record.tenantId, "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(created.headers.get("location")?.endsWith(record.recordId), true);

  const replay = await fetch(`${base}/v1/identities/identity_0001/records`, {
    method: "POST",
    headers: { authorization: "Bearer valid", "content-type": "application/json", "x-request-id": "req_create_000001" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Example" } }),
  });
  assert.equal(replay.status, 201);
  const replayedRecord = await replay.json() as IdentityRecord;
  assert.equal(replayedRecord.recordId, record.recordId);
  assert.deepEqual(replayedRecord.data, record.data);

  const mismatchedReplay = await fetch(`${base}/v1/identities/identity_0001/records`, {
    method: "POST",
    headers: { authorization: "Bearer valid", "content-type": "application/json", "x-request-id": "req_create_000001" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Different payload" } }),
  });
  assert.equal(mismatchedReplay.status, 409);
  assert.equal((await mismatchedReplay.json() as { error: string }).error, "idempotency_conflict");

  const listed = await fetch(`${base}/v1/identities/identity_0001/records?limit=10`, {
    headers: { authorization: "Bearer valid", "x-request-id": "req_list_0000001" },
  });
  assert.equal(listed.status, 200);
  const page = await listed.json() as { items: IdentityRecord[]; nextCursor: string | null };
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.recordId, record.recordId);
  assert.equal(page.nextCursor, null);

  const fetched = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    headers: { authorization: "Bearer valid", "x-request-id": "req_read_0000001" },
  });
  assert.equal(fetched.status, 200);

  const updateRequest = {
    method: "PUT",
    headers: {
      authorization: "Bearer valid", "content-type": "application/json",
      "if-match": "\"1\"", "x-request-id": "req_update_replay_0001",
    },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Updated" } }),
  };
  const updated = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, updateRequest);
  assert.equal(updated.status, 200);
  const updatedRecord = await updated.json() as IdentityRecord;
  assert.equal(updatedRecord.version, 2);
  const updateRetry = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, updateRequest);
  assert.equal(updateRetry.status, 200);
  assert.deepEqual(await updateRetry.json(), updatedRecord);

  const deleteRequest = {
    method: "DELETE",
    headers: { authorization: "Bearer valid", "if-match": "\"2\"", "x-request-id": "req_delete_replay_0001" },
  };
  const deleted = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, deleteRequest);
  assert.equal(deleted.status, 204);
  const deleteRetry = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, deleteRequest);
  assert.equal(deleteRetry.status, 204);
  assert.deepEqual(metered, ["record.create", "record.list", "record.read", "record.update", "record.delete"]);
});


test("HTTP API accepts tenant-authorized Glacier restore requests and status reads", async (t) => {
  const metered: string[] = [];
  const restoreCalls: Array<{ method: string; requestId?: string; restoreId?: string }> = [];
  const restoreView = {
    restoreId: "restore_0123456789abcdef0123456789abcdef",
    identityId: "identity_0001",
    recordId: "record_0001",
    recordVersion: 4,
    storageClass: "S3_GLACIER_FLEXIBLE_RETRIEVAL" as const,
    status: "REQUESTED" as const,
    requestedAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  };
  const server = createMisApiServer({
    service: new IdentityRecordService(new TestRepository()),
    verifyToken: async (token) => {
      if (token !== "valid") throw new Error("bad token");
      return {
        sub: "client_app_01",
        tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        scope: "mis.records.read mis.records.write",
      };
    },
    usage: {
      async admitRequest(event) {
        metered.push(event.operation);
        return "admitted" as const;
      },
    },
    restoreService: {
      async requestRestore(_context, input) {
        restoreCalls.push({ method: "request", requestId: input.requestId });
        return restoreView;
      },
      async getRestoreStatus(_context, restoreId) {
        restoreCalls.push({ method: "status", restoreId });
        return restoreView;
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const requested = await fetch(`${base}/v1/identities/identity_0001/records/record_0001/restore`, {
    method: "POST",
    headers: {
      authorization: "Bearer valid",
      "content-type": "application/json",
      "x-request-id": "req_restore_00001",
    },
    body: JSON.stringify({ restoreDays: 3 }),
  });
  assert.equal(requested.status, 202);
  assert.equal(requested.headers.get("location"), "/v1/restores/" + restoreView.restoreId);
  const requestBody = await requested.json() as { restore: Record<string, unknown> };
  assert.equal(requestBody.restore.restoreId, restoreView.restoreId);
  assert.equal("archiveRef" in requestBody.restore, false);

  const status = await fetch(`${base}/v1/restores/${restoreView.restoreId}`, {
    headers: {
      authorization: "Bearer valid",
      "x-request-id": "req_restore_status_01",
    },
  });
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { restore: { status: string } }).restore.status, "REQUESTED");
  assert.deepEqual(metered, ["record.restore.request", "record.restore.status"]);
  assert.deepEqual(restoreCalls, [
    { method: "request", requestId: "req_restore_00001" },
    { method: "status", restoreId: restoreView.restoreId },
  ]);
});

test("restore API requires read scope and validates restore duration", async (t) => {
  const server = createMisApiServer({
    service: new IdentityRecordService(new TestRepository()),
    verifyToken: async () => ({
      sub: "client_app_01",
      tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scope: "mis.records.write",
    }),
    restoreService: {
      async requestRestore() { throw new Error("must not be called"); },
      async getRestoreStatus() { throw new Error("must not be called"); },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const forbidden = await fetch(`${base}/v1/identities/identity_0001/records/record_0001/restore`, {
    method: "POST",
    headers: {
      authorization: "Bearer valid",
      "content-type": "application/json",
      "x-request-id": "req_restore_forbid1",
    },
    body: JSON.stringify({ restoreDays: 3 }),
  });
  assert.equal(forbidden.status, 403);

  const invalid = await fetch(`${base}/v1/identities/identity_0001/records/record_0001/restore`, {
    method: "POST",
    headers: {
      authorization: "Bearer valid",
      "content-type": "application/json",
      "x-request-id": "req_restore_invalid1",
    },
    body: JSON.stringify({ restoreDays: 31 }),
  });
  assert.equal(invalid.status, 400);
});


test("HTTP API returns a stable conflict when a record is locked for archival transition", async (t) => {
  const repository = new TestRepository(true);
  const server = createMisApiServer({
    service: new IdentityRecordService(repository),
    verifyToken: async () => ({
      sub: "client_app_01",
      tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scope: "mis.records.read mis.records.write",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const created = await fetch(`${base}/v1/identities/identity_0001/records`, {
    method: "POST",
    headers: { authorization: "Bearer valid", "content-type": "application/json" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Example" } }),
  });
  const record = await created.json() as IdentityRecord;
  const updated = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    method: "PUT",
    headers: { authorization: "Bearer valid", "content-type": "application/json", "if-match": "\"1\"" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Changed" } }),
  });
  assert.equal(updated.status, 409);
  assert.equal((await updated.json() as { error: string }).error, "record_transition_in_progress");
});

test("HTTP API enforces tenant isolation for GET, list, update and delete", async (t) => {
  const repository = new TestRepository();
  const tenantA = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tenantB = "tnt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const server = createMisApiServer({
    service: new IdentityRecordService(repository),
    verifyToken: async (token) => {
      if (token === "tenant-a") return { sub: "app_a", tenant_id: tenantA, scope: "mis.records.read mis.records.write" };
      if (token === "tenant-b") return { sub: "app_b", tenant_id: tenantB, scope: "mis.records.read mis.records.write" };
      throw new Error("invalid token");
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  const created = await fetch(`${base}/v1/identities/identity_0001/records`, {
    method: "POST",
    headers: { ...auth("tenant-a"), "content-type": "application/json", "x-request-id": "req_tenant_create_01" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Tenant A private" } }),
  });
  assert.equal(created.status, 201);
  const record = await created.json() as IdentityRecord;

  const foreignRead = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    headers: { ...auth("tenant-b"), "x-request-id": "req_tenant_read_0001" },
  });
  assert.equal(foreignRead.status, 404);
  assert.equal((await foreignRead.json() as { error: string }).error, "not_found");

  const foreignList = await fetch(`${base}/v1/identities/identity_0001/records?limit=10`, {
    headers: { ...auth("tenant-b"), "x-request-id": "req_tenant_list_0001" },
  });
  assert.equal(foreignList.status, 200);
  assert.deepEqual((await foreignList.json() as { items: IdentityRecord[] }).items, []);

  const foreignUpdate = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    method: "PUT",
    headers: {
      ...auth("tenant-b"), "content-type": "application/json",
      "if-match": `"${record.version}"`, "x-request-id": "req_tenant_update_01",
    },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Attacker overwrite" } }),
  });
  assert.equal(foreignUpdate.status, 404);

  const foreignDelete = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    method: "DELETE",
    headers: {
      ...auth("tenant-b"), "if-match": `"${record.version}"`,
      "x-request-id": "req_tenant_delete_01",
    },
  });
  assert.equal(foreignDelete.status, 404);

  const ownerRead = await fetch(`${base}/v1/identities/identity_0001/records/${record.recordId}`, {
    headers: { ...auth("tenant-a"), "x-request-id": "req_owner_read_00001" },
  });
  assert.equal(ownerRead.status, 200);
  const ownerRecord = await ownerRead.json() as IdentityRecord;
  assert.equal(ownerRecord.tenantId, tenantA);
  assert.deepEqual(ownerRecord.data, { displayName: "Tenant A private" });
});

test("GET returns an explicit restore_required response for a cold Glacier record", async (t) => {
  class ArchiveRequiredRepository extends TestRepository {
    override async get(): Promise<IdentityRecord | null> {
      throw new ArchiveRestoreRequiredError();
    }
  }
  const server = createMisApiServer({
    service: new IdentityRecordService(new ArchiveRequiredRepository()),
    verifyToken: async () => ({
      sub: "client_app_01",
      tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scope: "mis.records.read",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/identities/identity_0001/records/record_0001`, {
    headers: { authorization: "Bearer valid", "x-request-id": "req_archive_read_01" },
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: string }).error, "restore_required");
});


test("HTTP API maps distributed tenant rate-limit denial to 429", async (t) => {
  let rateLimitTenant = "";
  const server = createMisApiServer({
    service: new IdentityRecordService(new TestRepository()),
    verifyToken: async () => ({
      sub: "client_app_01",
      tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scope: "mis.records.read",
    }),
    rateLimiter: {
      async consume(tenantId) {
        rateLimitTenant = tenantId;
        throw new TenantRateLimitExceededError();
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/identities/identity_0001/records`, {
    headers: { authorization: "Bearer valid", "x-request-id": "req_rate_limit_01" },
  });
  assert.equal(rateLimitTenant, "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(response.status, 429);
  assert.equal((await response.json() as { error: string }).error, "rate_limited");
});


test("HTTP API permits safe GET retries after duplicate usage admission", async (t) => {
  const repository = new TestRepository();
  const tenantId = `tnt_${"a".repeat(32)}`;
  const identityId = "identity_0001";
  const record = await new IdentityRecordService(repository).create(
    { tenantId, subjectId: "client_app_01", scopes: ["mis.records.write"] },
    identityId,
    { recordType: "CONTACT_PROFILE", schemaVersion: 1, data: { displayName: "Read retry" } },
  );
  let admissions = 0;
  const server = createMisApiServer({
    service: new IdentityRecordService(repository),
    verifyToken: async () => ({ sub: "client_app_01", tenant_id: tenantId, scope: "mis.records.read" }),
    usage: {
      async admitRequest() {
        admissions += 1;
        return admissions === 1 ? "admitted" : "duplicate";
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/v1/identities/${identityId}/records/${record.recordId}`;
  const headers = { authorization: "Bearer valid", "x-request-id": "req_read_replay_01" };
  const first = await fetch(url, { headers });
  const retry = await fetch(url, { headers });
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), await first.json());
  assert.equal(admissions, 2);
});


test("HTTP API recovers an admitted write after interruption before the record transaction", async (t) => {
  class InterruptOnceRepository extends TestRepository {
    attempts = 0;
    override async putIdempotent(command: PutRecordCommand & { idempotency: RecordIdempotencyWrite }) {
      this.attempts += 1;
      if (this.attempts === 1) throw new Error("simulated interruption before record transaction");
      return super.putIdempotent(command);
    }
  }

  const repository = new InterruptOnceRepository();
  const tenantId = "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const requestId = "req_crash_recovery_01";
  const body = JSON.stringify({
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    data: { displayName: "Crash recovery" },
  });
  let admissions = 0;
  const server = createMisApiServer({
    service: new IdentityRecordService(repository),
    verifyToken: async () => ({
      sub: "client_app_01",
      tenant_id: tenantId,
      scope: "mis.records.read mis.records.write",
    }),
    usage: {
      async admitRequest(event) {
        admissions += 1;
        assert.equal(event.eventId, requestId);
        assert.equal(event.tenantId, tenantId);
        assert.equal(event.operation, "record.create");
        return admissions === 1 ? "admitted" : "duplicate";
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}/v1/identities/identity_0001/records`;
  const request = () => fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer valid",
      "content-type": "application/json",
      "x-request-id": requestId,
    },
    body,
  });

  // Admission is durable, but the process is interrupted before the record
  // transaction. The client receives a retryable server error.
  const interrupted = await request();
  assert.equal(interrupted.status, 500);
  assert.equal((await interrupted.json() as { error: string }).error, "internal_error");
  assert.equal(admissions, 1);
  assert.equal(repository.attempts, 1);

  // The same logical request is admitted as a duplicate, but the API does not
  // reject it: the missing idempotency result allows the write to complete.
  const recovered = await request();
  assert.equal(recovered.status, 201);
  const recoveredRecord = await recovered.json() as IdentityRecord;
  assert.equal(recoveredRecord.data.displayName, "Crash recovery");
  assert.equal(admissions, 2);
  assert.equal(repository.attempts, 2);

  // A subsequent retry replays the committed resource instead of creating
  // another record.
  const replay = await request();
  assert.equal(replay.status, 201);
  const replayedRecord = await replay.json() as IdentityRecord;
  assert.equal(replayedRecord.recordId, recoveredRecord.recordId);
  assert.equal(replayedRecord.version, recoveredRecord.version);
  assert.equal(repository.attempts, 2);
  assert.equal(admissions, 3);
});

test("HTTP API rejects malformed request IDs and requires one for restore requests", async (t) => {
  let restoreCalls = 0;
  const server = createMisApiServer({
    service: new IdentityRecordService(new TestRepository()),
    verifyToken: async () => ({
      sub: "client_app_01",
      tenant_id: "tnt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scope: "mis.records.read mis.records.write",
    }),
    restoreService: {
      async requestRestore() {
        restoreCalls += 1;
        throw new Error("must not be called");
      },
      async getRestoreStatus() {
        throw new Error("must not be called");
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const authorization = { authorization: "Bearer valid", "content-type": "application/json" };

  const malformed = await fetch(`${base}/v1/identities/identity_0001/records`, {
    method: "POST",
    headers: { ...authorization, "x-request-id": "short" },
    body: JSON.stringify({ recordType: "CONTACT_PROFILE", schemaVersion: 1, data: {} }),
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as { error: string }).error, "invalid_request");

  const missingRestoreId = await fetch(`${base}/v1/identities/identity_0001/records/record_0001/restore`, {
    method: "POST",
    headers: authorization,
    body: JSON.stringify({ restoreDays: 3 }),
  });
  assert.equal(missingRestoreId.status, 400);
  assert.equal((await missingRestoreId.json() as { error: string }).error, "invalid_request");
  assert.equal(restoreCalls, 0);
});
