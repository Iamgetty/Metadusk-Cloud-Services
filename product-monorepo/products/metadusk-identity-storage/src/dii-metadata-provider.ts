import type { TokenVerifier } from "./auth.js";

import { randomUUID } from "node:crypto";

export type DiiMetadataPrincipal = Readonly<{
  servicePrincipalId: string;
  tenantId: string;
  scopes: readonly string[];
}>;

export type DiiMetadataOperationContext = Readonly<{
  tenantId: string;
  principalId: string;
  requestId: string;
}>;

export type DiiMetadataOperationDefinition = Readonly<{
  validateArgs: (args: readonly unknown[]) => boolean;
  validateResult: (result: unknown) => boolean;
  handle: (args: readonly unknown[], context: DiiMetadataOperationContext) => Promise<unknown>;
}>;

export type DiiMetadataRegistries = Readonly<
  Record<string, Readonly<Record<string, DiiMetadataOperationDefinition>>>
>;

const GROUPS = Object.freeze({
  applications: ["create", "list", "find", "authenticate", "rotate", "revoke", "updateScopes"],
  organisations: ["create", "find", "listForIdentity", "membership", "members", "addMember", "updateRole", "removeMember"],
  serviceIdentities: ["create", "find", "authenticate", "rotate", "revoke", "list", "updateScopes"],
  federation: ["create", "list", "find", "findByAudience", "revoke"],
  oauthState: [
    "getConsent", "saveConsent", "createPending", "consumePending", "createAuthorizationCode",
    "redeemAuthorizationCode", "recordIssuedToken", "isTokenRevoked", "revokeToken",
    "revokeConsent", "getAuthorizationCodeChallenge", "createRefreshToken", "rotateRefreshToken",
    "revokeRefreshToken", "listConsents", "saveOidcLoginState", "consumeOidcLoginState",
    "saveOidcSession", "getOidcSession", "deleteOidcSession", "saveOidcIdentity", "getOidcIdentity",
  ],
  system: ["cleanupExpired"],
} as const);

const SECRET_PROVIDER_ONLY = new Set([
  "applications.authenticate", "applications.rotate",
  "serviceIdentities.authenticate", "serviceIdentities.rotate",
]);
const FORBIDDEN_KEY = /(?:password|passwd|secret|verifier|credentialhash|mfa|totp|recovery|privatekey|private_key|access.?token|refresh.?token|session.?cookie|authorization)/i;
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;

function json(status: number, body: unknown, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 16_384;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 100 && value.every(item => isJsonValue(item, depth + 1));
  if (!isRecord(value) || Object.keys(value).length > 100) return false;
  return Object.entries(value).every(([key, child]) =>
    key.length > 0 && key.length <= 128 && isJsonValue(child, depth + 1));
}

function containsForbiddenMaterial(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (typeof value === "string") {
    const candidate = value.trim();
    return /^Bearer\s+\S{16,}$/i.test(candidate) ||
      /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(candidate);
  }
  if (Array.isArray(value)) return value.some(item => containsForbiddenMaterial(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) =>
    FORBIDDEN_KEY.test(key) || containsForbiddenMaterial(child, depth + 1));
}

async function readBoundedJson(request: Request): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    throw new Error("body-too-large");
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    throw new Error("invalid-content-type");
  }
  if (!request.body) throw new Error("empty-body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        value.fill(0);
        await reader.cancel();
        throw new Error("body-too-large");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
      chunk.fill(0);
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } finally {
      bytes.fill(0);
    }
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    try { reader.releaseLock(); } catch { /* best-effort cleanup */ }
  }
}

function completeRegistry(registries: DiiMetadataRegistries): boolean {
  for (const [group, methods] of Object.entries(GROUPS)) {
    for (const method of methods) {
      if (SECRET_PROVIDER_ONLY.has(group + "." + method)) continue;
      const operation = registries[group]?.[method];
      if (!operation || typeof operation.handle !== "function" ||
          typeof operation.validateArgs !== "function" ||
          typeof operation.validateResult !== "function") return false;
    }
  }
  return true;
}

/**
 * Build a tenant-bound service-principal authenticator from the independently
 * configured MCS/DII service-token verifier. This deliberately accepts the
 * DII conformance tenant namespace as well as MCS tenant IDs.
 */
export function createDiiMetadataAuthenticator(verifyToken: TokenVerifier) {
  if (typeof verifyToken !== "function") throw new TypeError("A DII service-token verifier is required.");
  return async function authenticate(request: Request): Promise<DiiMetadataPrincipal | null> {
    const match = request.headers.get("authorization")?.match(/^Bearer\s+([^\s]+)$/i);
    if (!match?.[1]) return null;
    try {
      const claims = await verifyToken(match[1]);
      const tenantId = typeof claims.tenant_id === "string" ? claims.tenant_id : "";
      const servicePrincipalId = typeof claims.sub === "string" ? claims.sub : "";
      const rawScopes = claims.scope ?? claims.scp;
      const scopes = Array.isArray(rawScopes)
        ? rawScopes.filter((scope): scope is string => typeof scope === "string")
        : typeof rawScopes === "string" ? rawScopes.split(/\s+/).filter(Boolean) : [];
      if (!TENANT_ID.test(tenantId) || !servicePrincipalId || servicePrincipalId.length > 128) return null;
      return Object.freeze({ tenantId, servicePrincipalId, scopes });
    } catch {
      return null;
    }
  };
}

/**
 * Fetch-compatible DII provider boundary. Each registered operation must ship
 * explicit argument and result validators; incomplete providers fail readiness.
 * Credential verifier operations remain outside MIS and return 501.
 */
export function createDiiMetadataProviderHandler(options: {
  authenticate: (request: Request) => Promise<DiiMetadataPrincipal | null>;
  registries: DiiMetadataRegistries;
  readiness: (principal: DiiMetadataPrincipal) => Promise<boolean>;
  createRequestId?: () => string;
}) {
  if (typeof options?.authenticate !== "function" ||
      typeof options?.readiness !== "function" ||
      !options.registries || typeof options.registries !== "object") {
    throw new TypeError("DII provider authentication, readiness and registries are required.");
  }
  const createRequestId = options.createRequestId ?? randomUUID;

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const readyPath = url.pathname === "/health/ready" && request.method === "GET";
    const match = /^\/v1\/dii\/metadata\/([A-Za-z][A-Za-z0-9]*)\/([A-Za-z][A-Za-z0-9]*)$/.exec(url.pathname);
    if (!readyPath && (request.method !== "POST" || !match)) return json(404, { error: "not_found" });

    let principal: DiiMetadataPrincipal | null;
    try { principal = await options.authenticate(request); } catch { principal = null; }
    if (!principal || !TENANT_ID.test(principal.tenantId) ||
        typeof principal.servicePrincipalId !== "string" || !principal.servicePrincipalId ||
        !Array.isArray(principal.scopes)) return json(401, { error: "unauthorized" });

    let ready = false;
    try { ready = await options.readiness(principal) === true && completeRegistry(options.registries); }
    catch { ready = false; }
    if (readyPath) {
      return ready
        ? json(200, { ok: true, ready: true, tenantId: principal.tenantId, apiVersion: "1.0.0", storageProvider: "dynamodb", contractVersions: { diiMetadata: "1.1.0", diiOauthState: "1.2.0" } })
        : json(503, { ok: false, error: "not_ready" });
    }

    const group = match?.[1];
    const method = match?.[2];
    if (!group || !method) return json(404, { error: "not_found" });
    if (group === "system" && method === "health") {
      return ready
        ? json(200, { ok: true, tenantId: principal.tenantId, result: { status: "ready" } })
        : json(503, { ok: false, error: "not_ready" });
    }
    const methods = (GROUPS as Record<string, readonly string[]>)[group];
    if (group !== "system" && !methods?.includes(method)) return json(404, { error: "not_found" });
    if (SECRET_PROVIDER_ONLY.has(group + "." + method)) {
      return json(501, { ok: false, error: "separate_secret_provider_required" });
    }
    if (!ready) return json(503, { ok: false, error: "not_ready" });
    const readOnly = new Set(["list", "find", "listForIdentity", "membership", "members", "findByAudience",
      "getConsent", "isTokenRevoked", "listConsents", "getAuthorizationCodeChallenge",
      "getOidcSession", "getOidcIdentity"]);
    const requiredScope = readOnly.has(method) ? "mis:metadata:read" : "mis:metadata:write";
    if (!principal.scopes.includes(requiredScope)) return json(403, { ok: false, error: "forbidden" });

    let body: unknown;
    try { body = await readBoundedJson(request); }
    catch (error) {
      return json(error instanceof Error && error.message === "body-too-large" ? 413 : 400, { ok: false, error: "invalid_request" });
    }
    if (!isRecord(body) || Object.keys(body).some(key => !["tenantId", "args"].includes(key)) ||
        body.tenantId !== principal.tenantId || !Array.isArray(body.args) ||
        body.args.length > 32 || !isJsonValue(body.args) || containsForbiddenMaterial(body.args)) {
      return json(400, { ok: false, error: "invalid_request" });
    }

    const operation = options.registries[group]?.[method];
    if (!operation) return json(501, { ok: false, error: "operation_not_implemented" });
    if (!operation.validateArgs(body.args)) return json(400, { ok: false, error: "invalid_arguments" });

    const context: DiiMetadataOperationContext = Object.freeze({
      tenantId: principal.tenantId,
      principalId: principal.servicePrincipalId,
      requestId: createRequestId(),
    });
    try {
      const result = await operation.handle(body.args, context);
      if (!operation.validateResult(result) || !isJsonValue(result) || containsForbiddenMaterial(result)) {
        return json(502, { ok: false, error: "invalid_service_response" });
      }
      const serialized = JSON.stringify({ ok: true, tenantId: principal.tenantId, result });
      if (new TextEncoder().encode(serialized).byteLength > MAX_RESPONSE_BYTES) {
        return json(502, { ok: false, error: "response_too_large" });
      }
      return new Response(serialized, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-request-id": context.requestId,
        },
      });
    } catch {
      return json(409, { ok: false, error: "operation_failed" });
    }
  };
}


/** Compose the provider with its independent verified machine-token issuer. */
export function createDiiMetadataProvider(options: {
  verifyToken: TokenVerifier;
  registries: DiiMetadataRegistries;
  readiness: (principal: DiiMetadataPrincipal) => Promise<boolean>;
  createRequestId?: () => string;
}) {
  return createDiiMetadataProviderHandler({
    authenticate: createDiiMetadataAuthenticator(options.verifyToken),
    registries: options.registries,
    readiness: options.readiness,
    ...(options.createRequestId ? { createRequestId: options.createRequestId } : {}),
  });
}
