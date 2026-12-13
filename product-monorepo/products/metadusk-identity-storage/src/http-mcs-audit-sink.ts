import type { McsAuditDelivery, McsAuditSink } from "./mcs-audit-stream-forwarder.js";

export class HttpMcsAuditSink implements McsAuditSink {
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
      throw new Error("MCS audit sink endpoint must be a clean HTTPS URL.");
    }
    if (bearerToken.length < 32 || bearerToken.length > 4096 || /\s/.test(bearerToken)) {
      throw new Error("MCS audit sink token must be a non-empty opaque secret.");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
      throw new Error("MCS audit sink timeout must be between one and sixty seconds.");
    }
  }

  async deliver(event: McsAuditDelivery): Promise<void> {
    const response = await this.send(this.endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.bearerToken}`,
        "content-type": "application/json",
        "idempotency-key": event.eventId,
      },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: "error",
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new Error(`MCS_AUDIT_SINK_HTTP_${response.status}`);
  }
}
