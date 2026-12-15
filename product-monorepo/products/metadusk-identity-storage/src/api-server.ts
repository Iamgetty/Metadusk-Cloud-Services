import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { authenticateBearer, AuthenticationError, createJwtVerifier, type TokenVerifier } from "./auth.js";
import { IdentityRecordService, RecordNotFoundError, VersionConflictError } from "./identity-record-service.js";
import { RecordTransitionInProgressError, StorageQuotaExceededError } from "./dynamodb-identity-record-repository.js";
import { ArchiveRestoreRequiredError, ArchivedRecordConflictError } from "./dynamodb-archived-record.js";
import { InvalidRecordError } from "./validation.js";
import type { CreateIdentityRecordInput } from "./types.js";
import { createIdentityRecordRepository, createRecordActivityTracker, createStorageRestoreService, createUsageRepository, createTenantRateLimiter } from "./create-repository.js";
import { DuplicateUsageEventError, IdempotencyConflictError, MonthlyRequestQuotaExceededError, TenantNotActiveForUsageError, UsageMeteringService, type MeteredOperation } from "./usage-metering.js";
import { RestoreNotFoundError, RestoreNotRequiredError, type StorageRestoreService } from "./storage-restore-service.js";
import { RestoreOperationConflictError } from "./storage-restore-ledger.js";
import type { AuthenticatedTenantContext } from "./types.js";
import { IdempotencyReplayUnavailableError } from "./types.js";
import { TenantRateLimitExceededError, type TenantRateLimiter } from "./distributed-rate-limit.js";

const MAX_BODY_BYTES = 64 * 1024;
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 120;
const MAX_LOCAL_RATE_LIMIT_KEYS = 10_000;

type AuditEvent = {
  event: "record.created" | "record.read" | "record.updated" | "record.deleted" | "restore.requested" | "restore.status.read" | "request.denied";
  tenantId?: string;
  subjectId?: string;
  identityId?: string;
  recordId?: string;
  requestId: string;
  timestamp: string;
};

type AuditWriter = (event: AuditEvent) => Promise<void>;

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function requestId(request: IncomingMessage): string {
  const supplied = request.headers["x-request-id"];
  return typeof supplied === "string" && /^[A-Za-z0-9_-]{12,80}$/.test(supplied)
    ? supplied
    : randomUUID();
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new InvalidRecordError("Content-Type must be application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body too large."), { statusCode: 413 });
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidRecordError("Request body must contain valid JSON.");
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(object[key])).join(",") + "}";
}

function requestFingerprint(request: IncomingMessage, body?: unknown): string {
  const url = new URL(request.url ?? "/", "http://mis.internal");
  const material = [
    request.method ?? "UNKNOWN",
    url.pathname + url.search,
    request.headers["if-match"] ?? "",
    canonicalJson(body),
  ].join("\n");
  return createHash("sha256").update(material, "utf8").digest("hex");
}

function expectedVersion(request: IncomingMessage): number {
  const value = request.headers["if-match"];
  if (typeof value !== "string") throw Object.assign(new Error("If-Match header is required."), { statusCode: 428 });
  const parsed = Number(value.replace(/^W\//, "").replace(/^"|"$/g, ""));
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new InvalidRecordError("If-Match must contain a positive record version.");
  return parsed;
}

function statusFor(error: unknown): number {
  if (error instanceof AuthenticationError) return 401;
  if (error instanceof RecordNotFoundError || error instanceof RestoreNotFoundError) return 404;
  if (error instanceof RestoreNotRequiredError || error instanceof RestoreOperationConflictError) return 409;
  if (error instanceof Error && /restoreDays|requestId is required/.test(error.message)) return 400;
  if (error instanceof Error && /fully archived/.test(error.message)) return 409;
  if (error instanceof VersionConflictError || error instanceof RecordTransitionInProgressError || error instanceof StorageQuotaExceededError || error instanceof IdempotencyConflictError || error instanceof DuplicateUsageEventError || error instanceof ArchiveRestoreRequiredError || error instanceof ArchivedRecordConflictError || error instanceof IdempotencyReplayUnavailableError) return 409;
  if (error instanceof MonthlyRequestQuotaExceededError || error instanceof TenantRateLimitExceededError) return 429;
  if (error instanceof TenantNotActiveForUsageError) return 403;
  if (error instanceof InvalidRecordError || (error instanceof Error && /invalid pagination cursor|limit must be/i.test(error.message))) return 400;
  if (error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
  if (error instanceof Error && /scope is required|not authorized/i.test(error.message)) return 403;
  return 500;
}

export function createMisApiServer(options: {
  service: IdentityRecordService;
  verifyToken: TokenVerifier;
  audit?: AuditWriter;
  usage?: Pick<UsageMeteringService, "admitRequest">;
  restoreService?: Pick<StorageRestoreService, "requestRestore" | "getRestoreStatus">;
  rateLimiter?: TenantRateLimiter;
  /** Optional separately authenticated DII service-principal API handler. */
  diiMetadataHandler?: (request: Request) => Promise<Response>;
}): Server {
  const windows = new Map<string, { start: number; count: number }>();
  const audit: AuditWriter = options.audit ?? (async (event) => {
    // Runtime log collection (for example CloudWatch) must retain this stream.
    // Audit payloads intentionally contain identifiers and action metadata only.
    process.stdout.write(JSON.stringify({ level: "audit", ...event }) + "\n");
  });

  const admitUsage = async (operation: MeteredOperation, context: AuthenticatedTenantContext, id: string, fingerprint: string) => {
    const requiredScope = operation === "record.read" || operation === "record.list" || operation.startsWith("record.restore.")
      ? "mis.records.read"
      : "mis.records.write";
    if (!context.scopes.includes(requiredScope)) throw new Error(requiredScope.endsWith(".read") ? "Read scope is required." : "Write scope is required.");
    if (!options.usage) return;
    const result = await options.usage.admitRequest({
      eventId: id,
      tenantId: context.tenantId,
      operation,
      occurredAt: new Date().toISOString(),
      storageDeltaBytes: 0,
      requestFingerprint: fingerprint,
    });
    if (result === "duplicate" && operation === "record.restore.request") {
      throw new DuplicateUsageEventError();
    }
  };

  return createServer(async (request, response) => {
    const id = requestId(request);
    const started = Date.now();
    let context;
    try {
      if (request.method === "GET" && request.url === "/healthz") {
        writeJson(response, 200, { status: "ok", service: "mis-api" });
        return;
      }

      const ip = request.socket.remoteAddress ?? "unknown";
      const window = windows.get(ip);
      if (!window || started - window.start >= WINDOW_MS) {
        if (!window && windows.size >= MAX_LOCAL_RATE_LIMIT_KEYS) {
          for (const [key, value] of windows) {
            if (started - value.start >= WINDOW_MS) windows.delete(key);
          }
          if (windows.size >= MAX_LOCAL_RATE_LIMIT_KEYS) {
            writeJson(response, 429, { error: "rate_limited", requestId: id });
            return;
          }
        }
        windows.set(ip, { start: started, count: 1 });
      } else {
        window.count += 1;
        if (window.count > MAX_REQUESTS_PER_WINDOW) {
          writeJson(response, 429, { error: "rate_limited", requestId: id });
          return;
        }
      }

      const requestPath = new URL(request.url ?? "/", "http://mis.internal").pathname;
      if (options.diiMetadataHandler &&
          (requestPath.startsWith("/v1/dii/metadata/") || requestPath === "/health/ready")) {
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
          if (typeof value === "string") headers.set(name, value);
          else if (Array.isArray(value)) headers.set(name, value.join(", "));
        }
        const init: RequestInit & { duplex?: "half" } = {
          method: request.method ?? "GET",
          headers,
        };
        if (request.method !== "GET" && request.method !== "HEAD") {
          init.body = Readable.toWeb(request) as ReadableStream<Uint8Array>;
          init.duplex = "half";
        }
        const webRequest = new Request(new URL(request.url ?? "/", "http://mis.internal"), init);
        const webResponse = await options.diiMetadataHandler(webRequest);
        const responseHeaders: Record<string, string> = {};
        webResponse.headers.forEach((value, name) => { responseHeaders[name] = value; });
        response.writeHead(webResponse.status, responseHeaders);
        response.end(Buffer.from(await webResponse.arrayBuffer()));
        return;
      }

      context = await authenticateBearer(request.headers.authorization, options.verifyToken);
      await options.rateLimiter?.consume(context.tenantId, new Date(started), MAX_REQUESTS_PER_WINDOW, WINDOW_MS);
      const parsedUrl = new URL(request.url ?? "/", "http://mis.internal");
      const restoreStatusMatch = parsedUrl.pathname.match(/^\/v1\/restores\/([^/]+)$/);
      if (request.method === "GET" && restoreStatusMatch) {
        if (!options.restoreService) throw new Error("Restore service is unavailable.");
        await admitUsage("record.restore.status", context, id, requestFingerprint(request));
        const restore = await options.restoreService.getRestoreStatus(context, decodeURIComponent(restoreStatusMatch[1] ?? ""));
        await audit({
          event: "restore.status.read",
          tenantId: context.tenantId,
          subjectId: context.subjectId,
          identityId: restore.identityId,
          recordId: restore.recordId,
          requestId: id,
          timestamp: new Date().toISOString(),
        });
        writeJson(response, 200, { restore });
        return;
      }
      const restoreRequestMatch = parsedUrl.pathname.match(/^\/v1\/identities\/([^/]+)\/records\/([^/]+)\/restore$/);
      if (request.method === "POST" && restoreRequestMatch) {
        if (!options.restoreService) throw new Error("Restore service is unavailable.");
        const body = await readJson(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new InvalidRecordError("Restore request body must be an object.");
        }
        const restoreDays = (body as { restoreDays?: unknown }).restoreDays;
        if (typeof restoreDays !== "number" || !Number.isSafeInteger(restoreDays) || restoreDays < 1 || restoreDays > 30) {
          throw new InvalidRecordError("restoreDays must be an integer between 1 and 30.");
        }
        const identityId = decodeURIComponent(restoreRequestMatch[1] ?? "");
        const recordId = decodeURIComponent(restoreRequestMatch[2] ?? "");
        await admitUsage("record.restore.request", context, id, requestFingerprint(request, body));
        const restore = await options.restoreService.requestRestore(context, {
          identityId,
          recordId,
          requestId: id,
          restoreDays,
        });
        await audit({
          event: "restore.requested",
          tenantId: context.tenantId,
          subjectId: context.subjectId,
          identityId,
          recordId,
          requestId: id,
          timestamp: new Date().toISOString(),
        });
        response.setHeader("location", "/v1/restores/" + encodeURIComponent(restore.restoreId));
        writeJson(response, 202, { restore });
        return;
      }
      const match = parsedUrl.pathname.match(/^\/v1\/identities\/([^/]+)\/records(?:\/([^/]+))?$/);
      if (!match) {
        writeJson(response, 404, { error: "not_found", requestId: id });
        return;
      }
      const identityId = decodeURIComponent(match[1] ?? "");
      const recordId = match[2] ? decodeURIComponent(match[2]) : undefined;

      if (request.method === "POST" && !recordId) {
        const input = await readJson(request) as CreateIdentityRecordInput;
        const fingerprint = requestFingerprint(request, input);
        await admitUsage("record.create", context, id, fingerprint);
        const record = await options.service.create(context, identityId, input, {
          requestId: id, requestFingerprint: fingerprint, operation: "record.create",
        });
        await audit({ event: "record.created", tenantId: context.tenantId, subjectId: context.subjectId, identityId, recordId: record.recordId, requestId: id, timestamp: new Date().toISOString() });
        response.setHeader("location", `/v1/identities/${encodeURIComponent(identityId)}/records/${encodeURIComponent(record.recordId)}`);
        writeJson(response, 201, record);
        return;
      }
      if (request.method === "GET" && !recordId) {
        const rawLimit = parsedUrl.searchParams.get("limit");
        const limit = rawLimit === null ? 25 : Number(rawLimit);
        const cursor = parsedUrl.searchParams.get("cursor") ?? undefined;
        await admitUsage("record.list", context, id, requestFingerprint(request));
        const page = await options.service.list(context, identityId, limit, cursor);
        writeJson(response, 200, page);
        return;
      }
      if (request.method === "GET" && recordId) {
        await admitUsage("record.read", context, id, requestFingerprint(request));
        const record = await options.service.get(context, identityId, recordId);
        await audit({ event: "record.read", tenantId: context.tenantId, subjectId: context.subjectId, identityId, recordId, requestId: id, timestamp: new Date().toISOString() });
        writeJson(response, 200, record);
        return;
      }
      if (request.method === "PUT" && recordId) {
        const input = await readJson(request) as CreateIdentityRecordInput;
        const version = expectedVersion(request);
        const fingerprint = requestFingerprint(request, input);
        await admitUsage("record.update", context, id, fingerprint);
        const record = await options.service.update(context, identityId, recordId, input, version, {
          requestId: id, requestFingerprint: fingerprint, operation: "record.update",
        });
        await audit({ event: "record.updated", tenantId: context.tenantId, subjectId: context.subjectId, identityId, recordId, requestId: id, timestamp: new Date().toISOString() });
        response.setHeader("etag", `"${record.version}"`);
        writeJson(response, 200, record);
        return;
      }
      if (request.method === "DELETE" && recordId) {
        const version = expectedVersion(request);
        const fingerprint = requestFingerprint(request);
        await admitUsage("record.delete", context, id, fingerprint);
        await options.service.delete(context, identityId, recordId, version, {
          requestId: id, requestFingerprint: fingerprint, operation: "record.delete",
        });
        await audit({ event: "record.deleted", tenantId: context.tenantId, subjectId: context.subjectId, identityId, recordId, requestId: id, timestamp: new Date().toISOString() });
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return;
      }
      writeJson(response, 405, { error: "method_not_allowed", requestId: id });
    } catch (error) {
      const status = statusFor(error);
      if (status >= 500) {
        process.stderr.write(JSON.stringify({ level: "error", requestId: id, error: error instanceof Error ? error.message : "unknown" }) + "\n");
      }
      if (status === 401 || status === 403) {
        await audit({ event: "request.denied", ...(context ? { tenantId: context.tenantId, subjectId: context.subjectId } : {}), requestId: id, timestamp: new Date().toISOString() }).catch(() => undefined);
      }
      writeJson(response, status, {
        error: status === 500 ? "internal_error" : status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "not_found" : status === 409 ? (error instanceof StorageQuotaExceededError ? "storage_quota_exceeded" : error instanceof RecordTransitionInProgressError ? "record_transition_in_progress" : error instanceof DuplicateUsageEventError ? "request_already_admitted" : error instanceof IdempotencyConflictError || error instanceof RestoreOperationConflictError ? "idempotency_conflict" : error instanceof RestoreNotRequiredError ? "restore_not_required" : error instanceof ArchiveRestoreRequiredError ? "restore_required" : error instanceof ArchivedRecordConflictError ? "archive_conflict" : error instanceof IdempotencyReplayUnavailableError ? "idempotency_result_unavailable" : "version_conflict") : status === 413 ? "payload_too_large" : status === 429 ? (error instanceof MonthlyRequestQuotaExceededError ? "monthly_request_quota_exceeded" : "rate_limited") : status === 428 ? "precondition_required" : "invalid_request",
        requestId: id,
      });
    }
  });
}

if (process.env.MIS_API_AUTOSTART === "true") {
  const port = Number(process.env.PORT ?? 8080);
  const service = new IdentityRecordService(createIdentityRecordRepository(), undefined, undefined, createRecordActivityTracker());
  const usage = new UsageMeteringService(createUsageRepository());
  const server = createMisApiServer({ service, verifyToken: createJwtVerifier(), usage, restoreService: createStorageRestoreService(), rateLimiter: createTenantRateLimiter() });
  server.listen(port, "0.0.0.0", () => {
    const address = server.address() as AddressInfo;
    process.stdout.write(`MIS API listening on ${address.address}:${address.port}\n`);
  });
}
