export interface UsageSinkRuntimeConfig {
  readonly endpoint: URL;
  readonly bearerToken: string;
  readonly timeoutMs: number;
}

/**
 * Reads an explicitly configured MCS usage sink.
 * No endpoint or credential is inferred: both absent means disabled.
 * Partial or unsafe configuration fails closed.
 */
export function readUsageSinkRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): UsageSinkRuntimeConfig | undefined {
  const rawEndpoint = env.MIS_USAGE_SINK_URL?.trim() ?? "";
  const bearerToken = env.MIS_USAGE_SINK_TOKEN ?? "";
  if (!rawEndpoint && !bearerToken) return undefined;
  if (!rawEndpoint || !bearerToken) {
    throw new Error("MIS usage sink requires both MIS_USAGE_SINK_URL and MIS_USAGE_SINK_TOKEN.");
  }

  let endpoint: URL;
  try {
    endpoint = new URL(rawEndpoint);
  } catch {
    throw new Error("MIS_USAGE_SINK_URL must be a valid absolute HTTPS URL.");
  }
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("MIS_USAGE_SINK_URL must be a clean HTTPS URL without credentials, query or fragment.");
  }
  if (bearerToken.length < 32 || bearerToken.length > 4096 || /\s/.test(bearerToken)) {
    throw new Error("MIS_USAGE_SINK_TOKEN must be an opaque secret between 32 and 4096 characters.");
  }

  const rawTimeout = env.MIS_USAGE_SINK_TIMEOUT_MS;
  const timeoutMs = rawTimeout === undefined || rawTimeout.trim() === "" ? 10_000 : Number(rawTimeout);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
    throw new Error("MIS_USAGE_SINK_TIMEOUT_MS must be an integer between 1000 and 60000.");
  }

  return { endpoint, bearerToken, timeoutMs };
}
