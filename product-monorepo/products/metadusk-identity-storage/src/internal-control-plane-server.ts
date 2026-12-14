import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { authenticateMcsBearer, AuthenticationError, type TokenVerifier } from "./auth.js";
import {
  TenantAuthorizationError,
  TenantConflictError,
  TenantControlPlaneService,
  TenantNotFoundError,
  type ProvisionTenantInput,
  type TenantAuditEvent,
  type TenantStatus,
} from "./tenant-control-plane.js";
import {
  DynamoDbLifecyclePolicyControlPlane,
  LifecyclePolicyAuthorizationError,
  LifecyclePolicyConflictError,
  type SubmitLifecyclePolicyInput,
} from "./lifecycle-policy-control-plane.js";
import type { UsageDeadLetterReplayService, UsageDeadLetterReviewService, UsageOutboxCursor } from "./usage-outbox.js";
import type { UsageReconciliationService } from "./usage-reconciliation.js";
import type { UsageOutboxScheduler, UsageOutboxTenantScheduleResult, UsageTenantInventoryProvider } from "./usage-outbox-scheduler.js";
import type { UsageOutboxSchedulerRuntimeConfig } from "./usage-outbox-scheduler-config.js";
import { UsageReportingAuthorizationError, UsageReportingTenantNotFoundError, type UsageReportingService } from "./usage-reporting.js";
import {
  OrganisationReviewAuthorizationError,
  OrganisationReviewConflictError,
  OrganisationReviewNotFoundError,
  OrganisationReviewService,
  type OrganisationReviewIntake,
  type ApprovedOrganisationConfiguration,
} from "./organisation-review-control-plane.js";

const MAX_BODY_BYTES = 16 * 1024;
const TENANT_ID = /^tnt_[A-Za-z0-9_-]{16,80}$/;

function respond(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw Object.assign(new Error("Content-Type must be application/json."), { statusCode: 400 });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body too large."), { statusCode: 413 });
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON."), { statusCode: 400 });
  }
}

function exactObject(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("Request body must be an object."), { statusCode: 400 });
  }
  const object = value as Record<string, unknown>;
  if (Object.keys(object).some((key) => !allowed.includes(key))) {
    throw Object.assign(new Error("Request body contains unsupported fields."), { statusCode: 400 });
  }
  return object;
}

function statusFor(error: unknown): number {
  if (error instanceof AuthenticationError) return 401;
  if (error instanceof TenantAuthorizationError) return 403;
  if (error instanceof TenantNotFoundError) return 404;
  if (error instanceof TenantConflictError || error instanceof LifecyclePolicyConflictError || error instanceof OrganisationReviewConflictError) return 409;
  if (error instanceof OrganisationReviewAuthorizationError) return 403;
  if (error instanceof OrganisationReviewNotFoundError) return 404;
  if (error instanceof LifecyclePolicyAuthorizationError || error instanceof UsageReportingAuthorizationError) return 403;
  if (error instanceof UsageReportingTenantNotFoundError) return 404;
  if (error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
  if (error instanceof Error && /scope is required|not authorized/.test(error.message)) return 403;
  if (error instanceof Error && /must |is invalid|between /.test(error.message)) return 400;
  return 500;
}

/**
 * Separate MCS-only control-plane listener. Do not mount this server on the
 * customer API listener. Deploy it behind private networking and MCS workload
 * identity; the verifier uses a distinct issuer/audience/JWKS configuration.
 */
async function emitAudit(options: {
  readonly audit?: (event: {
    readonly action: "tenant.provisioned" | "tenant.read" | "tenant.status_changed" | "tenant.audit_read" | "tenant.usage_read";
    readonly actorId: string;
    readonly tenantId: string;
    readonly timestamp: string;
  }) => Promise<void>;
}, event: {
  readonly action: "tenant.provisioned" | "tenant.read" | "tenant.status_changed" | "tenant.audit_read" | "tenant.usage_read";
  readonly actorId: string;
  readonly tenantId: string;
  readonly timestamp: string;
}): Promise<void> {
  try {
    await options.audit?.(event);
  } catch (error) {
    // Tenant metadata and its audit event are committed atomically by the repository.
    // This optional forwarder must not turn a successful mutation into an ambiguous 500.
    process.stderr.write(JSON.stringify({
      level: "error", component: "mis-internal-control-plane-audit-forwarder",
      error: error instanceof Error ? error.message : "unknown",
    }) + "\n");
  }
}

export function createMisInternalControlPlaneServer(options: {
  readonly tenants: TenantControlPlaneService;
  readonly verifyMcsToken: TokenVerifier;
  readonly lifecyclePolicies?: DynamoDbLifecyclePolicyControlPlane;
  readonly usageDeadLetters?: UsageDeadLetterReplayService;
  readonly usageDeadLetterReview?: UsageDeadLetterReviewService;
  readonly usageReconciliation?: UsageReconciliationService;
  readonly usageReporting?: UsageReportingService;
  readonly usageOutboxScheduler?: {
    readonly scheduler: UsageOutboxScheduler;
    readonly inventoryProvider: UsageTenantInventoryProvider;
    readonly config: UsageOutboxSchedulerRuntimeConfig;
  };
  readonly organisationReviews?: OrganisationReviewService;
  readonly audit?: (event: {
    readonly action: "tenant.provisioned" | "tenant.read" | "tenant.status_changed" | "tenant.audit_read" | "tenant.usage_read";
    readonly actorId: string;
    readonly tenantId: string;
    readonly timestamp: string;
  }) => Promise<void>;
}): Server {
  return createServer(async (request, response) => {
    try {
      const context = await authenticateMcsBearer(request.headers.authorization, options.verifyMcsToken);
      const url = new URL(request.url ?? "/", "http://mis.internal");
      if (url.pathname === "/internal/v1/usage-outbox/scheduler/run" && request.method === "POST") {
        if (!context.scopes.includes("mcs.mis.usage.scheduler.invoke")) {
          throw Object.assign(new Error("MCS usage scheduler invocation scope is required."), { statusCode: 403 });
        }
        const configured = options.usageOutboxScheduler;
        if (!configured || configured.config.enabled !== true ||
            !Number.isSafeInteger(configured.config.maxTenantsPerRun) ||
            Number(configured.config.maxTenantsPerRun) < 1 || Number(configured.config.maxTenantsPerRun) > 100 ||
            !Number.isSafeInteger(configured.config.leaseMilliseconds) ||
            Number(configured.config.leaseMilliseconds) < 65_000 || Number(configured.config.leaseMilliseconds) > 900_000 ||
            !configured.scheduler.matchesRuntimeBounds(
              Number(configured.config.maxTenantsPerRun),
              Number(configured.config.leaseMilliseconds),
            )) {
          respond(response, 503, { error: "usage_scheduler_unavailable" });
          return;
        }
        // The caller supplies no tenant IDs or scheduler options. Inventory is
        // obtained only from the injected MCS-owned provider after authentication.
        exactObject(await readBody(request), []);
        let results: readonly UsageOutboxTenantScheduleResult[];
        try {
          results = await configured.scheduler.runOnceForMcs(context, configured.inventoryProvider);
        } catch {
          // Provider and scheduler exceptions may originate in injected integrations.
          // Never reflect their raw messages into internal logs or HTTP responses.
          throw new Error("MCS usage scheduler invocation failed.");
        }
        const summary = {
          attempted: results.length,
          processed: results.filter((item) => item.status === "PROCESSED").length,
          leaseBusy: results.filter((item) => item.status === "LEASE_BUSY").length,
          failed: results.filter((item) => item.status === "FAILED").length,
        };
        respond(response, 200, {
          invocation: { actorId: context.actorId, completedAt: new Date().toISOString() },
          summary,
          results: results.map(({ tenantId, status }) => ({ tenantId, status })),
        });
        return;
      }
      if (url.pathname === "/internal/v1/organisation-reviews" && request.method === "POST") {
        if (!options.organisationReviews) {
          respond(response, 503, { error: "organisation_review_unavailable" });
          return;
        }
        const body = exactObject(await readBody(request), [
          "organisationName", "legalEntityReference", "accountableContactReference", "servicePurpose",
          "permittedDataCategories", "residencyRequirement", "crossBorderRestrictions",
          "retentionRequirement", "legalHoldExpectations", "expectedMonthlyRecords",
          "expectedMonthlyRequests", "requestedScopes", "evidenceReferences",
        ]) as unknown as OrganisationReviewIntake;
        const review = await options.organisationReviews.submit(context, body);
        response.setHeader("location", "/internal/v1/organisation-reviews/" + encodeURIComponent(review.reviewCaseId));
        respond(response, 201, { review });
        return;
      }

      const organisationReviewMatch = url.pathname.match(/^\/internal\/v1\/organisation-reviews\/([^/]+)(?:\/(decision|resubmit|provision))?$/);
      if (organisationReviewMatch && request.method === "GET" && !organisationReviewMatch[2]) {
        if (!options.organisationReviews) {
          respond(response, 503, { error: "organisation_review_unavailable" });
          return;
        }
        const review = await options.organisationReviews.get(context, decodeURIComponent(organisationReviewMatch[1] ?? ""));
        respond(response, 200, { review });
        return;
      }
      if (organisationReviewMatch && request.method === "POST" && organisationReviewMatch[2] === "resubmit") {
        if (!options.organisationReviews) {
          respond(response, 503, { error: "organisation_review_unavailable" });
          return;
        }
        const body = exactObject(await readBody(request), [
          "expectedVersion", "organisationName", "legalEntityReference", "accountableContactReference", "servicePurpose",
          "permittedDataCategories", "residencyRequirement", "crossBorderRestrictions",
          "retentionRequirement", "legalHoldExpectations", "expectedMonthlyRecords",
          "expectedMonthlyRequests", "requestedScopes", "evidenceReferences",
        ]);
        if (!Number.isSafeInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
          throw Object.assign(new Error("A positive expectedVersion is required."), { statusCode: 400 });
        }
        const { expectedVersion, ...intake } = body;
        const review = await options.organisationReviews.resubmit(
          context, decodeURIComponent(organisationReviewMatch[1] ?? ""), Number(expectedVersion),
          intake as unknown as OrganisationReviewIntake,
        );
        respond(response, 200, { review });
        return;
      }
      if (organisationReviewMatch && request.method === "POST" && organisationReviewMatch[2] === "provision") {
        if (!options.organisationReviews) {
          respond(response, 503, { error: "organisation_review_unavailable" });
          return;
        }
        const body = exactObject(await readBody(request), ["expectedVersion"]);
        if (!Number.isSafeInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
          throw Object.assign(new Error("A positive expectedVersion is required."), { statusCode: 400 });
        }
        const result = await options.organisationReviews.provisionApproved(
          context, decodeURIComponent(organisationReviewMatch[1] ?? ""), Number(body.expectedVersion),
        );
        response.setHeader("location", "/internal/v1/tenants/" + encodeURIComponent(result.tenant.tenantId));
        respond(response, 201, result);
        return;
      }
      if (organisationReviewMatch && request.method === "POST" && organisationReviewMatch[2] === "decision") {
        if (!options.organisationReviews) {
          respond(response, 503, { error: "organisation_review_unavailable" });
          return;
        }
        const body = exactObject(await readBody(request), [
          "expectedVersion", "decision", "decisionNote", "configuration",
        ]);
        if (!Number.isSafeInteger(body.expectedVersion) || Number(body.expectedVersion) < 1 ||
            !["NEEDS_INFORMATION", "APPROVED", "REJECTED"].includes(String(body.decision)) ||
            typeof body.decisionNote !== "string") {
          throw Object.assign(new Error("expectedVersion, decision and decisionNote are required."), { statusCode: 400 });
        }
        const review = await options.organisationReviews.decide(
          context,
          decodeURIComponent(organisationReviewMatch[1] ?? ""),
          Number(body.expectedVersion),
          body.decision as "NEEDS_INFORMATION" | "APPROVED" | "REJECTED",
          body.decisionNote,
          body.configuration as ApprovedOrganisationConfiguration | undefined,
        );
        respond(response, 200, { review });
        return;
      }

      if (request.method === "POST" && url.pathname === "/internal/v1/tenants") {
        if (!context.scopes.includes("mcs.mis.tenants.provision.unreviewed")) throw new TenantAuthorizationError();
        const body = exactObject(await readBody(request), [
          "displayName", "region", "retentionDays", "storageLimitBytes", "monthlyRequestLimit",
        ]) as unknown as ProvisionTenantInput;
        const tenant = await options.tenants.provision(context, body);
        await emitAudit(options, {
          action: "tenant.provisioned", actorId: context.actorId,
          tenantId: tenant.tenantId, timestamp: new Date().toISOString(),
        });
        response.setHeader("location", "/internal/v1/tenants/" + encodeURIComponent(tenant.tenantId));
        respond(response, 201, { tenant });
        return;
      }

      const usageReplayMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)\/usage-events\/([A-Za-z0-9_-]{12,128})\/replay$/);
      if (request.method === "POST" && usageReplayMatch) {
        if (!options.usageDeadLetters) {
          respond(response, 503, { error: "usage_dead_letter_replay_unavailable" });
          return;
        }
        const tenantId = decodeURIComponent(usageReplayMatch[1] ?? "");
        const eventId = decodeURIComponent(usageReplayMatch[2] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const result = await options.usageDeadLetters.replay(context, tenantId, eventId);
        respond(response, result.replayed ? 202 : 409, result);
        return;
      }

      const usageDeadLetterListMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)\/usage-events\/dead-letters$/);
      if (request.method === "GET" && usageDeadLetterListMatch) {
        if (!options.usageDeadLetterReview) {
          respond(response, 503, { error: "usage_dead_letter_review_unavailable" });
          return;
        }
        const tenantId = decodeURIComponent(usageDeadLetterListMatch[1] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const rawLimit = url.searchParams.get("limit") ?? "25";
        const limit = Number(rawLimit);
        if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          throw Object.assign(new Error("limit must be an integer between 1 and 100."), { statusCode: 400 });
        }
        let cursor: UsageOutboxCursor | undefined;
        const encodedCursor = url.searchParams.get("cursor");
        if (encodedCursor) {
          try {
            const parsed = JSON.parse(Buffer.from(encodedCursor, "base64url").toString("utf8")) as Record<string, unknown>;
            if (Object.keys(parsed).some(key => key !== "PK" && key !== "SK") ||
                typeof parsed.PK !== "string" || typeof parsed.SK !== "string") throw new Error("invalid cursor");
            cursor = { PK: parsed.PK, SK: parsed.SK };
          } catch {
            throw Object.assign(new Error("cursor must be a valid opaque continuation token."), { statusCode: 400 });
          }
        }
        const result = await options.usageDeadLetterReview.list(context, tenantId, limit, cursor);
        respond(response, 200, {
          ...result,
          nextCursor: result.nextCursor
            ? Buffer.from(JSON.stringify(result.nextCursor), "utf8").toString("base64url")
            : undefined,
        });
        return;
      }

      const usageReportMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)\/usage$/);
      if (request.method === "GET" && usageReportMatch) {
        if (!options.usageReporting) {
          respond(response, 503, { error: "usage_reporting_unavailable" });
          return;
        }
        const tenantId = decodeURIComponent(usageReportMatch[1] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const month = url.searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
        const usage = await options.usageReporting.getTenantUsage(context, tenantId, month);
        await emitAudit(options, {
          action: "tenant.usage_read",
          actorId: context.actorId,
          tenantId,
          timestamp: new Date().toISOString(),
        });
        respond(response, 200, { usage });
        return;
      }

      const usageReconcileMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)\/usage\/reconcile$/);
      if (request.method === "POST" && usageReconcileMatch) {
        if (!options.usageReconciliation) {
          respond(response, 503, { error: "usage_reconciliation_unavailable" });
          return;
        }
        const tenantId = decodeURIComponent(usageReconcileMatch[1] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const body = exactObject(await readBody(request), ["month", "apply"]);
        if (typeof body.month !== "string" || (body.apply !== undefined && typeof body.apply !== "boolean")) {
          throw Object.assign(new Error("month and optional boolean apply are required."), { statusCode: 400 });
        }
        const result = await options.usageReconciliation.reconcileTenant(context, tenantId, body.month, body.apply === true);
        respond(response, 200, result);
        return;
      }

      const statusMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)\/status$/);
      if (request.method === "PATCH" && statusMatch) {
        const tenantId = decodeURIComponent(statusMatch[1] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const body = exactObject(await readBody(request), ["status", "expectedVersion"]);
        const statuses: readonly TenantStatus[] = ["ACTIVE", "SUSPENDED", "DELETION_PENDING", "DELETED"];
        if (typeof body.status !== "string" || !statuses.includes(body.status as TenantStatus) ||
            !Number.isSafeInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
          throw Object.assign(new Error("status and positive expectedVersion are required."), { statusCode: 400 });
        }
        const tenant = await options.tenants.transition(context, tenantId, body.status as TenantStatus, Number(body.expectedVersion));
        await options.audit?.({
          action: "tenant.status_changed", actorId: context.actorId,
          tenantId, timestamp: new Date().toISOString(),
        });
        respond(response, 200, { tenant });
        return;
      }

      const lifecyclePolicyMatch = url.pathname.match(
        /^\/internal\/v1\/tenants\/([^/]+)\/identities\/([^/]+)\/records\/([^/]+)\/lifecycle-policy(\/approve)?$/,
      );
      if (request.method === "POST" && lifecyclePolicyMatch) {
        if (!options.lifecyclePolicies) {
          respond(response, 503, { error: "lifecycle_policy_control_plane_unavailable" });
          return;
        }
        const tenantId = decodeURIComponent(lifecyclePolicyMatch[1] ?? "");
        const identityId = decodeURIComponent(lifecyclePolicyMatch[2] ?? "");
        const recordId = decodeURIComponent(lifecyclePolicyMatch[3] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const tenant = await options.tenants.get(context, tenantId);
        if (tenant.status !== "ACTIVE" && tenant.status !== "SUSPENDED") throw new TenantConflictError();
        const policyContext = { tenantId, subjectId: context.actorId, scopes: context.scopes };
        if (lifecyclePolicyMatch[4] === "/approve") {
          const body = exactObject(await readBody(request), ["expectedVersion"]);
          if (!Number.isSafeInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
            throw Object.assign(new Error("A positive expectedVersion is required."), { statusCode: 400 });
          }
          const policy = await options.lifecyclePolicies.approve(policyContext, {
            identityId, recordId, expectedVersion: Number(body.expectedVersion),
          });
          respond(response, 200, { policy });
          return;
        }
        const body = exactObject(await readBody(request), [
          "legalHold", "archivalApproved", "containsRawIdentityDocument",
          "retentionExpiresAt", "expectedVersion",
        ]) as unknown as SubmitLifecyclePolicyInput;
        const policy = await options.lifecyclePolicies.submit(policyContext, {
          ...body, identityId, recordId,
        });
        respond(response, 201, { policy });
        return;
      }

      const auditMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)\/audit$/);
      if (request.method === "GET" && auditMatch) {
        const tenantId = decodeURIComponent(auditMatch[1] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 25 : Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          throw Object.assign(new Error("limit must be between 1 and 100."), { statusCode: 400 });
        }
        const events: readonly TenantAuditEvent[] = await options.tenants.listAudit(context, tenantId, limit);
        await emitAudit(options, {
          action: "tenant.audit_read", actorId: context.actorId,
          tenantId, timestamp: new Date().toISOString(),
        });
        respond(response, 200, { events });
        return;
      }

      const tenantMatch = url.pathname.match(/^\/internal\/v1\/tenants\/([^/]+)$/);
      if (request.method === "GET" && tenantMatch) {
        const tenantId = decodeURIComponent(tenantMatch[1] ?? "");
        if (!TENANT_ID.test(tenantId)) throw Object.assign(new Error("tenantId is invalid."), { statusCode: 400 });
        const tenant = await options.tenants.get(context, tenantId);
        await options.audit?.({
          action: "tenant.read", actorId: context.actorId,
          tenantId, timestamp: new Date().toISOString(),
        });
        respond(response, 200, { tenant });
        return;
      }

      respond(response, 404, { error: "not_found" });
    } catch (error) {
      const status = statusFor(error);
      if (status >= 500) {
        process.stderr.write(JSON.stringify({
          level: "error", component: "mis-internal-control-plane",
          error: error instanceof Error ? error.message : "unknown",
        }) + "\n");
      }
      respond(response, status, {
        error: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "not_found" :
          status === 409 ? "tenant_conflict" : status === 413 ? "payload_too_large" :
          status === 400 ? "invalid_request" : "internal_error",
      });
    }
  });
}
