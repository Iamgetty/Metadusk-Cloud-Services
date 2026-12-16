import test from "node:test";
import assert from "node:assert/strict";
import { readUsageSinkRuntimeConfig } from "../src/usage-sink-config.js";

const token = "s".repeat(48);

test("usage sink config is disabled when no endpoint or credential is supplied", () => {
  assert.equal(readUsageSinkRuntimeConfig({}), undefined);
});

test("usage sink config accepts a complete approved HTTPS configuration", () => {
  const config = readUsageSinkRuntimeConfig({
    MIS_USAGE_SINK_URL: "https://usage.mcs.internal/v1/events",
    MIS_USAGE_SINK_TOKEN: token,
  });
  assert.equal(config?.endpoint.href, "https://usage.mcs.internal/v1/events");
  assert.equal(config?.timeoutMs, 10_000);
  assert.equal(config?.bearerToken, token);
});

test("usage sink config rejects partial configuration", () => {
  assert.throws(
    () => readUsageSinkRuntimeConfig({ MIS_USAGE_SINK_URL: "https://usage.mcs.internal/events" }),
    /requires both/,
  );
  assert.throws(
    () => readUsageSinkRuntimeConfig({ MIS_USAGE_SINK_TOKEN: token }),
    /requires both/,
  );
});

test("usage sink config rejects unsafe endpoints and credentials", () => {
  for (const endpoint of [
    "http://usage.mcs.internal/events",
    "https://user:pass@usage.mcs.internal/events",
    "https://usage.mcs.internal/events?token=secret",
    "https://usage.mcs.internal/events#fragment",
  ]) {
    assert.throws(
      () => readUsageSinkRuntimeConfig({ MIS_USAGE_SINK_URL: endpoint, MIS_USAGE_SINK_TOKEN: token }),
      /clean HTTPS URL/,
    );
  }
  assert.throws(
    () => readUsageSinkRuntimeConfig({
      MIS_USAGE_SINK_URL: "https://usage.mcs.internal/events",
      MIS_USAGE_SINK_TOKEN: "short",
    }),
    /opaque secret/,
  );
});

test("usage sink config rejects invalid timeout values", () => {
  for (const timeout of ["999", "60001", "1.5", "not-a-number"]) {
    assert.throws(
      () => readUsageSinkRuntimeConfig({
        MIS_USAGE_SINK_URL: "https://usage.mcs.internal/events",
        MIS_USAGE_SINK_TOKEN: token,
        MIS_USAGE_SINK_TIMEOUT_MS: timeout,
      }),
      /TIMEOUT_MS/,
    );
  }
});
