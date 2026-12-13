import type { UsageEventDelivery, UsageEventSink } from "./usage-outbox.js";

export class HttpUsageEventSink implements UsageEventSink {
  private readonly endpoint: URL;

  constructor(
    endpoint: string,
    private readonly bearerToken: string,
    private readonly timeoutMs = 10_000,
    private readonly send: typeof fetch = fetch,
  ) {
    this.endpoint = new URL(endpoint);
    if (this.endpoint.protocol !== "https:" || this.endpoint.username || this.endpoint.password ||
        this.endpoint.search || this.endpoint.hash) {
      throw new Error("MCS usage sink endpoint must be a clean HTTPS URL.");
    }
    if (bearerToken.length < 32 || bearerToken.length > 4096 || /\s/.test(bearerToken)) {
      throw new Error("MCS usage sink token must be a non-empty opaque secret.");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
      throw new Error("Usage sink timeout must be between one and sixty seconds.");
    }
  }

  async deliver(event: UsageEventDelivery): Promise<void> {
    const response = await this.send(this.endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.bearerToken}`,
        "content-type": "application/json",
        "idempotency-key": `${event.tenantId}:${event.eventId}`,
      },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: "error",
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      // Do not include response bodies, tokens or customer data in thrown errors/logs.
      throw new Error(`MCS_USAGE_SINK_HTTP_${response.status}`);
    }
  }
}
