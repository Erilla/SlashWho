import { logFailure, type DiscoveryLogger } from "@slashwho/application";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export type WebhookOptions = {
  logger?: DiscoveryLogger | undefined;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Aborts the delivery early, as a shutdown that has run out of time does. */
  signal?: AbortSignal;
  /** A monotonic clock in milliseconds; `performance.now` unless a test sets one. */
  monotonic?: () => number;
  /**
   * What a failed delivery logs, at warn: an `event` and any fixed context,
   * to which the failure kind, `durationMs` and, for a refusal, the HTTP
   * status and any `retryAfterMs` or, for a network failure, `errorFields`
   * are added. Never the URL -- a webhook's secret is in its path.
   */
  failureRecord: Readonly<Record<string, unknown>>;
  /**
   * What a successful delivery logs, at info, with its `durationMs` (#875).
   * Omitted, a success logs nothing.
   */
  deliveredRecord?: Readonly<Record<string, unknown>>;
  /**
   * Also throw `webhook_delivery_failed` after logging a failure, for a
   * caller that retries: a queued alert job must fail, not complete, when
   * its alert was not delivered.
   */
  throwOnFailure?: boolean;
};

/** How a delivery went, for a caller that paces itself on the answer. */
export type WebhookDelivery =
  | { ok: true; durationMs: number }
  | {
      ok: false;
      durationMs: number;
      /** The refusal's HTTP status; absent for a network failure or timeout. */
      status?: number;
      /** The webhook's own `Retry-After`, when it sent one. */
      retryAfterMs?: number;
    };

/**
 * POSTs `body` to a webhook as JSON, best effort: delivery is bounded by the
 * timeout and a failure is logged rather than thrown, because every webhook
 * this worker calls is a convenience for whoever is watching, never a
 * dependency of the work that triggered it. Every delivery is timed.
 */
export async function postWebhook(
  url: string,
  body: unknown,
  options: WebhookOptions
): Promise<WebhookDelivery> {
  const fetch = options.fetch ?? globalThis.fetch;
  const monotonic = options.monotonic ?? (() => performance.now());
  const startedAt = monotonic();
  const elapsed = () => Math.max(0, Math.round(monotonic() - startedAt));
  const timeout = AbortSignal.timeout(
    options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS
  );
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: options.signal
        ? AbortSignal.any([timeout, options.signal])
        : timeout
    });
    const durationMs = elapsed();
    if (!response.ok) {
      const retryAfterMs = retryAfterMsOf(response);
      options.logger?.warn({
        ...options.failureRecord,
        failure: "http_status",
        status: response.status,
        durationMs,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs })
      });
      if (options.throwOnFailure) throw new WebhookDeliveryError();
      return {
        ok: false,
        durationMs,
        status: response.status,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs })
      };
    }
    if (options.deliveredRecord) {
      options.logger?.info({ ...options.deliveredRecord, durationMs });
    }
    return { ok: true, durationMs };
  } catch (error) {
    if (error instanceof WebhookDeliveryError) throw error;
    const durationMs = elapsed();
    // The class tells a timeout (TimeoutError) from a dropped connection.
    logFailure(
      options.logger,
      { ...options.failureRecord, failure: "network_or_timeout", durationMs },
      error
    );
    if (options.throwOnFailure) throw new WebhookDeliveryError();
    return { ok: false, durationMs };
  }
}

/**
 * Reads `Retry-After` as delta-seconds, fractional or whole, or as an HTTP
 * date. Discord sends seconds; anything unreadable is treated as absent.
 */
export function retryAfterMsOf(response: Response): number | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1_000);
  const retryAt = Date.parse(value);
  return Number.isFinite(retryAt)
    ? Math.max(0, retryAt - Date.now())
    : undefined;
}

/** A webhook delivery that failed, for a caller that asked to be told. */
export class WebhookDeliveryError extends Error {
  readonly code = "webhook_delivery_failed" as const;

  constructor() {
    super("webhook delivery failed");
    this.name = "WebhookDeliveryError";
  }
}
