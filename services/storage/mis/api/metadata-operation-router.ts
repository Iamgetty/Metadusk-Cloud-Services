import { randomUUID } from "node:crypto";

export type MisPrincipal = Readonly<{
  servicePrincipalId: string;
  tenantId: string;
  scopes: readonly string[];
}>;

export type MisOperationContext = Readonly<{
  tenantId: string;
  principalId: string;
  requestId: string;
}>;

export type MisOperationHandler = (...args: readonly unknown[]) => Promise<unknown>;

export type MisMetadataRegistries = Readonly<Record<string, Readonly<Record<string, MisOperationHandler>>>>;

const OPERATION_ALLOWLIST = Object.freeze({
  applications: ["create", "list", "find", "authenticate", "rotate", "revoke", "updateScopes"],
  organisations: ["create", "find", "listForIdentity", "membership", "members", "addMember", "updateRole", "removeMember"],
  serviceIdentities: ["create", "find", "authenticate", "rotate", "revoke", "list", "updateScopes"],
  federation: ["create", "list", "find", "findByAudience", "revoke"],
  system: ["health", "cleanupExpired"],
  oauthState: [
    "getConsent", "saveConsent", "createPending", "consumePending",
    "createAuthorizationCode", "redeemAuthorizationCode", "recordIssuedToken",
    "isTokenRevoked", "revokeToken", "revokeConsent", "getAuthorizationCodeChallenge",
    "createRefreshToken", "rotateRefreshToken", "revokeRefreshToken", "listConsents",
    "saveOidcLoginState", "consumeOidcLoginState", "saveOidcSession",
    "getOidcSession", "deleteOidcSession", "saveOidcIdentity", "getOidcIdentity",
  ],
} as const);

const FORBIDDEN_KEY = /(?:password|passwd|secret|verifier|credentialhash|mfa|totp|recovery|privatekey|private_key|access.?token|refresh.?token|session.?cookie|authorization)/i;
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SECRET_PROVIDER_ONLY_OPERATIONS = new Set([
  "applications.authenticate", "applications.rotate",
  "serviceIdentities.authenticate", "serviceIdentities.rotate",
]);
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;

function json(status: number, body: unknown, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function containsForbiddenMaterial(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (typeof value === "string") {
    const candidate = value.trim();
    // Catch common raw bearer/JWT forms even when a caller hides them under
    // a generic property name. Opaque tokens still require typed schemas.
    return /^Bearer\s+\S{16,}$/i.test(candidate) ||
      /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(candidate);
  }
  if (Array.isArray(value)) return value.some(item => containsForbiddenMaterial(item, depth + 1));
  if (!value || typeof value !== "object") return false;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key) || containsForbiddenMaterial(child, depth + 1)) return true;
  }
  return false;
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
    try { reader.releaseLock(); } catch { /* best-effort stream cleanup */ }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * MIS v1 Fetch-compatible API boundary. Authentication is delegated to the
 * configured service-principal verifier; tenant identity comes only from its
 * verified result. Operation handlers must be backed by the MIS repository.
 */
export function createMisMetadataOperationRouter(options: {
  authenticate: (request: Request) => Promise<MisPrincipal | null>;
  registries: MisMetadataRegistries;
  readiness: (principal: MisPrincipal) => Promise<boolean>;
  createRequestId?: () => string;
}) {
  if (typeof options?.authenticate !== "function" ||
      typeof options?.readiness !== "function" ||
      !options.registries || typeof options.registries !== "object") {
    throw new TypeError("MIS authentication, readiness and metadata registries are required.");
  }
  const createRequestId = options.createRequestId ?? randomUUID;

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health/ready" && request.method === "GET") {
      let principal: MisPrincipal | null;
      try { principal = await options.authenticate(request); } catch { principal = null; }
      if (!principal || !TENANT_ID.test(principal.tenantId)) return json(401, { error: "unauthorized" });
      try {
        if (await options.readiness(principal) !== true) return json(503, { error: "not_ready" });
        return json(200, {
          ok: true,
          ready: true,
          tenantId: principal.tenantId,
          apiVersion: "1.0.0",
          storageProvider: "dynamodb",
          contractVersions: { diiMetadata: "1.1.0", diiOauthState: "1.2.0" },
        });
      } catch {
        return json(503, { error: "not_ready" });
      }
    }

    const match = /^\/v1\/dii\/metadata\/([A-Za-z][A-Za-z0-9]*)\/([A-Za-z][A-Za-z0-9]*)$/.exec(url.pathname);
    if (request.method !== "POST" || !match) return json(404, { error: "not_found" });
    const [, group, method] = match;
    const allowed = (OPERATION_ALLOWLIST as Record<string, readonly string[]>)[group];
    if (!allowed?.includes(method)) return json(404, { error: "not_found" });

    let principal: MisPrincipal | null;
    try { principal = await options.authenticate(request); } catch { principal = null; }
    const readOnlyMethods = new Set(["health", "list", "find", "listForIdentity", "membership", "members",
      "findByAudience", "getConsent", "isTokenRevoked", "listConsents", "getAuthorizationCodeChallenge",
      "getOidcSession", "getOidcIdentity"]);
    const requiredScope = readOnlyMethods.has(method) ? "mis:metadata:read" : "mis:metadata:write";
    if (!principal || !TENANT_ID.test(principal.tenantId) ||
        typeof principal.servicePrincipalId !== "string" || !principal.servicePrincipalId ||
        !Array.isArray(principal.scopes) || !principal.scopes.includes(requiredScope)) {
      return json(401, { error: "unauthorized" });
    }

    let body: unknown;
    try { body = await readBoundedJson(request); }
    catch (error) { return json(error instanceof Error && error.message === "body-too-large" ? 413 : 400, { error: "invalid_request" }); }
    if (!isRecord(body) || Object.keys(body).some(key => !["tenantId", "args"].includes(key)) ||
        body.tenantId !== principal.tenantId || !Array.isArray(body.args) || body.args.length > 32 ||
        containsForbiddenMaterial(body.args)) {
      return json(400, { error: "invalid_request" });
    }

    if (SECRET_PROVIDER_ONLY_OPERATIONS.has(group + "." + method)) {
      return json(501, { error: "separate_secret_provider_required" });
    }
    const handler = options.registries[group]?.[method];
    if (!(group === "system" && method === "health") && typeof handler !== "function") {
      return json(501, { error: "operation_not_implemented" });
    }
    const context: MisOperationContext = Object.freeze({
      tenantId: principal.tenantId,
      principalId: principal.servicePrincipalId,
      requestId: createRequestId(),
    });
    try {
      const result = group === "system" && method === "health"
        ? (await options.readiness(principal) === true ? { status: "ready" } : null)
        : await handler!(...body.args, context);
      if (result === null) return json(503, { error: "not_ready" });
      if (containsForbiddenMaterial(result)) return json(502, { error: "invalid_service_response" });
      const serialized = JSON.stringify({ ok: true, tenantId: principal.tenantId, result });
      if (new TextEncoder().encode(serialized).byteLength > MAX_RESPONSE_BYTES) {
        return json(502, { error: "response_too_large" });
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
      return json(409, { error: "operation_failed" });
    }
  };
}
