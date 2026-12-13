import test from "node:test";
import assert from "node:assert/strict";
import { assertOpaqueId, InvalidRecordError, validateCreateRecordInput } from "../src/validation.js";

test("accepts an approved metadata record", () => {
  assert.doesNotThrow(() => validateCreateRecordInput({
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    data: { displayName: "Example User", preferences: { language: "en" } },
  }));
});

test("rejects authentication secrets recursively", () => {
  assert.throws(() => validateCreateRecordInput({
    recordType: "CONTACT_PROFILE",
    schemaVersion: 1,
    data: { profile: { recoveryCode: "must-not-be-stored" } },
  }), InvalidRecordError);
});

test("rejects direct identifiers as storage IDs", () => {
  assert.throws(() => assertOpaqueId("person@example.com", "identityId"), InvalidRecordError);
});
