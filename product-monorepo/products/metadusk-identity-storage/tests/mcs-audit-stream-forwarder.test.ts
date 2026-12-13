import test from "node:test";
import assert from "node:assert/strict";
import { createMcsAuditStreamHandler, projectMcsAuditRecord } from "../src/mcs-audit-stream-forwarder.js";
import { HttpMcsAuditSink } from "../src/http-mcs-audit-sink.js";

const auditImage = {
  PK: { S: "ORG_REVIEW#orgrev_12345678901234567890123456789012" },
  SK: { S: "AUDIT#0000000002" },
  entityType: { S: "MIS_ORGANISATION_REVIEW_AUDIT" },
  reviewCaseId: { S: "orgrev_12345678901234567890123456789012" },
  version: { N: "2" },
  action: { S: "ORGANISATION_REVIEW_APPROVED" },
  actorId: { S: "mcs_reviewer_02" },
  occurredAt: { S: "2026-12-13T00:00:00.000Z" },
  status: { S: "APPROVED" },
  decisionNote: { S: "Contains private case details and must not leave MIS." },
  accountableContactReference: { S: "private-contact-ref" },
};

test("MCS audit projection forwards only allowlisted fields", () => {
  const projected = projectMcsAuditRecord({
    eventID: "stream-event-0001",
    eventName: "INSERT",
    dynamodb: { NewImage: auditImage },
  });
  assert.ok(projected);
  assert.equal(projected.action, "ORGANISATION_REVIEW_APPROVED");
  assert.equal(projected.reviewCaseId, "orgrev_12345678901234567890123456789012");
  assert.equal("decisionNote" in projected, false);
  assert.equal("accountableContactReference" in projected, false);
});

test("MCS audit stream ignores non-audit records and delivers approved audit records", async () => {
  const delivered: unknown[] = [];
  const handler = createMcsAuditStreamHandler({ deliver: async (event) => { delivered.push(event); } });
  const result = await handler({ Records: [
    { eventID: "stream-event-0001", eventName: "INSERT", dynamodb: { NewImage: auditImage } },
    { eventID: "stream-event-0002", eventName: "INSERT", dynamodb: { NewImage: {
      PK: { S: "TENANT#tnt_abc" }, SK: { S: "METADATA" }, entityType: { S: "MIS_TENANT" },
    } } },
  ] });
  assert.deepEqual(result, { delivered: 1, ignored: 1 });
  assert.equal(delivered.length, 1);
});

test("MCS audit stream fails the batch when delivery fails so the stream can retry", async () => {
  const handler = createMcsAuditStreamHandler({ deliver: async () => { throw new Error("sink unavailable"); } });
  await assert.rejects(() => handler({ Records: [
    { eventID: "stream-event-0001", eventName: "INSERT", dynamodb: { NewImage: auditImage } },
  ] }), /sink unavailable/);
});

test("HTTP MCS audit sink enforces HTTPS and idempotency", async () => {
  let captured: RequestInit | undefined;
  const sink = new HttpMcsAuditSink("https://audit.mcs.example/events", "x".repeat(40), 5000, async (_input, init) => {
    captured = init;
    return new Response(null, { status: 202 });
  });
  await sink.deliver({
    eventId: "stream-event-0001", source: "metadusk-identity-storage", eventName: "INSERT",
    entityType: "MIS_TENANT_AUDIT", partitionKey: "TENANT#tnt_abc", sortKey: "AUDIT#0000000001",
  });
  assert.equal(new Headers(captured?.headers).get("idempotency-key"), "stream-event-0001");
  assert.throws(() => new HttpMcsAuditSink("http://audit.mcs.example/events", "x".repeat(40)));
});
