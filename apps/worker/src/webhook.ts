import { logFailure, type DiscoveryLogger } from "@slashwho/application";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export type WebhookOptions = {
  logger?: DiscoveryLogger | undefined;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /**
   * What a failed delivery logs, at warn: an `event` and any fixed context,
   * to which the failure kind and, for a refusal, the HTTP status or, for a
   * network failure, `errorFields` are added. Never the URL -- a webhook's
   * secret is in its path.
   */
  failureRecord: Readonly<Record<string, unknown>>;
  /**
   * Also throw `webhook_delivery_failed` after logging a failure, for a
   * caller that retries: a queued alert job must fail, not complete, when
   * its alert was not delivered.
   */
  throwOnFailure?: boolean;
};

/**
 * POSTs `body` to a webhook as JSON, best effort: delivery is bounded by the
 * timeout and a failure is logged rather than thrown, because every webhook
 * this worker calls is a convenience for whoever is watching, never a
 * dependency of the work that triggered it.
 */
export async function postWebhook(
  url: string,
  body: unknown,
  options: WebhookOptions
): Promise<void> {
  const fetch = options.fetch ?? globalThis.fetch;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(
        options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS
      )
    });
    if (!response.ok) {
      options.logger?.warn({
        ...options.failureRecord,
        failure: "http_status",
        status: response.status
      });
      if (options.throwOnFailure) throw new WebhookDeliveryError();
    }
  } catch (error) {
    if (error instanceof WebhookDeliveryError) throw error;
    // The class tells a timeout (TimeoutError) from a dropped connection.
    logFailure(
      options.logger,
      { ...options.failureRecord, failure: "network_or_timeout" },
      error
    );
    if (options.throwOnFailure) throw new WebhookDeliveryError();
  }
}

/** A webhook delivery that failed, for a caller that asked to be told. */
export class WebhookDeliveryError extends Error {
  readonly code = "webhook_delivery_failed" as const;

  constructor() {
    super("webhook delivery failed");
    this.name = "WebhookDeliveryError";
  }
}
