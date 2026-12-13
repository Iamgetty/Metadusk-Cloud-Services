import type { CreateIdentityRecordInput, JsonValue } from "./types.js";

const FORBIDDEN_KEY_PARTS = [
  "password", "passwd", "passphrase", "mfa", "totp", "otp",
  "recovery", "privatekey", "accesstoken", "refreshtoken",
  "sessiontoken", "secret",
];

export class InvalidRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRecordError";
  }
}

function inspectValue(value: JsonValue, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => inspectValue(entry, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const normalizedKey = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
      if (FORBIDDEN_KEY_PARTS.some((part) => normalizedKey.includes(part))) {
        throw new InvalidRecordError(`Prohibited sensitive field at ${path}.${key}`);
      }
      inspectValue(nested, `${path}.${key}`);
    }
  }
}

export function validateCreateRecordInput(input: CreateIdentityRecordInput): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new InvalidRecordError("Request body must be an object.");
  }
  const allowedFields = new Set(["recordType", "schemaVersion", "data"]);
  for (const key of Object.keys(input)) {
    if (!allowedFields.has(key)) {
      throw new InvalidRecordError(`Unexpected request field: ${key}`);
    }
  }
  if (typeof input.recordType !== "string" || !/^[A-Z][A-Z0-9_]{1,63}$/.test(input.recordType)) {
    throw new InvalidRecordError("recordType must be an uppercase identifier.");
  }
  if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 1) {
    throw new InvalidRecordError("schemaVersion must be a positive integer.");
  }
  if (!input.data || typeof input.data !== "object" || Array.isArray(input.data)) {
    throw new InvalidRecordError("data must be a JSON object.");
  }
  inspectValue(input.data, "data");
}

export function assertOpaqueId(value: string, field: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(value)) {
    throw new InvalidRecordError(`${field} must be an opaque generated identifier.`);
  }
}
