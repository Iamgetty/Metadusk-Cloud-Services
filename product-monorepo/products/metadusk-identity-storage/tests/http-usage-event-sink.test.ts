import test from "node:test";
import assert from "node:assert/strict";
import { HttpUsageEventSink } from "../src/http-usage-event-sink.js";

const event = {
  eventId: "event_sink_0001",
  tenantId: `tnt_${"a".repeat(32)}`,
  operation: "record.create" as const,
  occurredAt: "2026-12-13T12:00:00.000Z",
  storageDeltaBytes: 256,
  month: "2026-12",
};

test("HTTP usage sink sends only the sanitized event over HTTPS with tenant-scoped idempotency", async () => {
  let captured: { url: URL; init: RequestInit | undefined } | undefined;
  const sink = new HttpUsageEventSink("https://mcs.internal.example/v1/mis/usage", "s".repeat(48), 2_000,
    async (input, init) => {
      captured = { url: new URL(String(input)), init };
      return new Response(null, { status: 202 });
    },
  );
  await sink.deliver(event);
  assert.equal(captured?.url.href, "https://mcs.internal.example/v1/mis/usage");
  assert.equal(captured?.init?.method, "POST");
  const headers = new Headers(captured?.init?.headers);
  assert.equal(headers.get("authorization"), `Bearer ${"s".repeat(48)}`);
  assert.equal(headers.get("idempotency-key"), `${event.tenantId}:${event.eventId}`);
  assert.deepEqual(JSON.parse(String(captured?.init?.body)), event);
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(captured?.init?.redirect, "error");
});

test("HTTP usage sink rejects insecure or credential-bearing endpoints", () => {
  assert.throws(() => new HttpUsageEventSink("http://mcs.internal.example/usage", "s".repeat(48)), /HTTPS/);
  assert.throws(() => new HttpUsageEventSink("https://user:pass@mcs.internal.example/usage", "s".repeat(48)), /HTTPS/);
  assert.throws(() => new HttpUsageEventSink("https://mcs.internal.example/usage?token=secret", "s".repeat(48)), /HTTPS/);
});

test("HTTP usage sink returns a retryable failure without exposing response content", async () => {
  const sink = new HttpUsageEventSink("https://mcs.internal.example/usage", "s".repeat(48), 2_000,
    async () => new Response("sensitive downstream response", { status: 503 }),
  );
  await assert.rejects(sink.deliver(event), (error: unknown) => {
    assert.equal(error instanceof Error ? error.message : "", "MCS_USAGE_SINK_HTTP_503");
    assert.equal(String(error).includes("sensitive downstream response"), false);
    return true;
  });
});
