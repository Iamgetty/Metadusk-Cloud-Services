import type { McsOperatorContext } from "./auth.js";
import type { UsageTenantInventoryProvider } from "./usage-outbox-scheduler.js";

export interface McsTenantInventoryConfig {
  readonly endpoint: URL;
  readonly bearerToken: string;
  readonly expectedProviderId: string;
  readonly expectedAudience: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly now?: () => Date;
}

interface McsTenantInventoryPayload {
  readonly providerId: string;
  readonly audience: string;
  readonly generatedAt: string;
  readonly expiresAt: string;
  readonly tenantIds: readonly string[];
}

const TENANT_ID = /^tnt_[A-Za-z0-9_-]{16,80}$/;
const IDENTIFIER = /^[A-Za-z0-9._:-]{3,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== "string") throw new Error(`MCS tenant inventory ${field} must be an ISO timestamp.`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new Error(`MCS tenant inventory ${field} must be canonical UTC ISO-8601.`);
  }
  return parsed;
}

function parsePayload(value: unknown): McsTenantInventoryPayload {
  if (!isRecord(value)) throw new Error("MCS tenant inventory response must be a JSON object.");
  const { providerId, audience, generatedAt, expiresAt, tenantIds } = value;
  if (typeof providerId !== "string" || !IDENTIFIER.test(providerId)) {
    throw new Error("MCS tenant inventory providerId is invalid.");
  }
  if (typeof audience !== "string" || !IDENTIFIER.test(audience)) {
    throw new Error("MCS tenant inventory audience is invalid.");
  }
  if (!Array.isArray(tenantIds) || tenantIds.length < 1 || tenantIds.length > 100) {
    throw new Error("MCS tenant inventory must contain between 1 and 100 tenants.");
  }
  if (!tenantIds.every((id): id is string => typeof id === "string" && TENANT_ID.test(id))) {
    throw new Error("MCS tenant inventory contains an invalid tenant identifier.");
  }
  if (new Set(tenantIds).size !== tenantIds.length) {
    throw new Error("MCS tenant inventory contains duplicate tenant identifiers.");
  }
  return {
    providerId,
    audience,
    generatedAt: generatedAt as string,
    expiresAt: expiresAt as string,
    tenantIds,
  };
}

/**
 * Calls the MCS-controlled inventory endpoint using a runtime-injected
 * service credential. The authenticated MCS operator context is required
 * by the scheduler before this provider is invoked.
 */
export class HttpMcsTenantInventoryProvider implements UsageTenantInventoryProvider {
  private readonly now: () => Date;

  constructor(private readonly config: McsTenantInventoryConfig) {
    const { endpoint, bearerToken, expectedProviderId, expectedAudience, timeoutMs, maxResponseBytes } = config;
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("MCS tenant inventory endpoint must be a clean HTTPS URL.");
    }
    if (bearerToken.length < 32 || bearerToken.length > 4096 || /\\s/.test(bearerToken)) {
      throw new Error("MCS tenant inventory credential is invalid.");
    }
    if (!IDENTIFIER.test(expectedProviderId) || !IDENTIFIER.test(expectedAudience)) {
      throw new Error("Expected MCS provider identity and audience must be valid identifiers.");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
      throw new Error("MCS tenant inventory timeout must be between 1000 and 30000 milliseconds.");
    }
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1024 || maxResponseBytes > 1_048_576) {
      throw new Error("MCS tenant inventory response limit must be between 1024 and 1048576 bytes.");
    }
    this.now = config.now ?? (() => new Date());
  }

  async listEligibleTenantIds(context: McsOperatorContext): Promise<readonly string[]> {
    if (!context?.actorId || !context.scopes.includes("mcs.mis.usage.scheduler.invoke")) {
      throw new Error("Authenticated MCS scheduler context is required for tenant inventory.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(this.config.endpoint, {
        method: "GET",
        headers: {
          authorization: `Bearer ${this.config.bearerToken}`,
          accept: "application/json",
          "x-mcs-actor-id": context.actorId,
          "x-mcs-audience": this.config.expectedAudience,
        },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`MCS tenant inventory request failed with HTTP ${response.status}.`);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") throw new Error("MCS tenant inventory must return application/json.");
      const declaredLength = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > this.config.maxResponseBytes) {
        throw new Error("MCS tenant inventory response exceeds the configured size limit.");
      }
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > this.config.maxResponseBytes) {
        throw new Error("MCS tenant inventory response exceeds the configured size limit.");
      }
      let decoded: unknown;
      try { decoded = JSON.parse(body); } catch { throw new Error("MCS tenant inventory response is not valid JSON."); }
      const payload = parsePayload(decoded);
      if (payload.providerId !== this.config.expectedProviderId) {
        throw new Error("MCS tenant inventory provider identity does not match the configured provider.");
      }
      if (payload.audience !== this.config.expectedAudience) {
        throw new Error("MCS tenant inventory audience does not match MIS.");
      }
      const generatedAt = parseTimestamp(payload.generatedAt, "generatedAt");
      const expiresAt = parseTimestamp(payload.expiresAt, "expiresAt");
      const now = this.now().getTime();
      if (generatedAt > now + 30_000 || expiresAt <= now || expiresAt <= generatedAt) {
        throw new Error("MCS tenant inventory is not currently valid.");
      }
      if (expiresAt - generatedAt > 5 * 60_000) {
        throw new Error("MCS tenant inventory validity window exceeds five minutes.");
      }
      return payload.tenantIds;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("MCS tenant inventory request timed out.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}


/**
 * Runtime parser for the MCS inventory provider. No defaults point to a real
 * service; absent settings mean the provider is not configured.
 */
export function readMcsTenantInventoryConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): McsTenantInventoryConfig | undefined {
  const endpointValue = env.MIS_MCS_TENANT_INVENTORY_URL?.trim() ?? "";
  const token = env.MIS_MCS_TENANT_INVENTORY_TOKEN ?? "";
  const providerId = env.MIS_MCS_TENANT_INVENTORY_PROVIDER_ID?.trim() ?? "";
  const audience = env.MIS_MCS_TENANT_INVENTORY_AUDIENCE?.trim() ?? "";
  const supplied = [endpointValue, token, providerId, audience].filter(Boolean).length;
  if (supplied === 0) return undefined;
  if (supplied !== 4) {
    throw new Error("MCS tenant inventory requires URL, token, provider ID and audience together.");
  }
  let endpoint: URL;
  try { endpoint = new URL(endpointValue); } catch {
    throw new Error("MCS tenant inventory URL must be an absolute HTTPS URL.");
  }
  const timeoutMs = env.MIS_MCS_TENANT_INVENTORY_TIMEOUT_MS === undefined
    ? 5000 : Number(env.MIS_MCS_TENANT_INVENTORY_TIMEOUT_MS);
  const maxResponseBytes = env.MIS_MCS_TENANT_INVENTORY_MAX_RESPONSE_BYTES === undefined
    ? 16_384 : Number(env.MIS_MCS_TENANT_INVENTORY_MAX_RESPONSE_BYTES);
  const parsed: McsTenantInventoryConfig = {
    endpoint, bearerToken: token, expectedProviderId: providerId,
    expectedAudience: audience, timeoutMs, maxResponseBytes,
  };
  // Reuse constructor validation so malformed runtime bounds and unsafe URLs
  // fail during startup rather than on the first scheduled invocation.
  new HttpMcsTenantInventoryProvider(parsed);
  return parsed;
}
