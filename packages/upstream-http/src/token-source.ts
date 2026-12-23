import { requestDeadline, type RequestDeadline } from "./deadline";
import { createUpstreamError, type UpstreamFailure } from "./failure";
import {
  bodyFailureCause,
  reportFailure,
  type UpstreamFailureEvent,
  type UpstreamFailureObserver
} from "./failure-event";
import { finiteNumber, nonEmptyString, record } from "./narrow";
import { classifyResponse, type ThrottleObserver } from "./response";

export type ClientCredentialsTokenSourceOptions = Readonly<{
  /** Prefixes the message of every error this source throws. */
  provider: string;
  fetch: typeof globalThis.fetch;
  url: URL;
  clientId: string;
  clientSecret: string;
  onThrottle?: ThrottleObserver | undefined;
  /**
   * Called for a token request that failed, by each caller still waiting on
   * it and in that caller's own async context, always with the same event
   * object: every run the failure reaches can name it, and none counts it
   * twice.
   */
  onFailure?: UpstreamFailureObserver | undefined;
  /** How long one token request may take. Defaults to 15 seconds. */
  deadlineMs?: number;
}>;

export type ClientCredentialsTokenSource = Readonly<{
  /**
   * Resolves a bearer token, reusing a cached one until a minute before it
   * expires. Throws an `UpstreamError` when no token could be had, or the
   * caller's abort reason when the caller gave up waiting.
   */
  token(signal?: AbortSignal): Promise<string>;
  /**
   * Drops `token` from the cache after upstream refused it, so the next
   * request asks for a fresh one rather than failing until the cached expiry.
   * A token other than the one cached is ignored: a concurrent request may
   * already have replaced it.
   */
  invalidate(token: string): void;
}>;

/** The token request's own deadline passed (#893). */
const tokenTimeout: UpstreamFailure = {
  kind: "transient",
  failureCode: "timeout"
};

type CachedToken = Readonly<{ value: string; expiresAt: number }>;

/**
 * An OAuth client-credentials token cache with single flight: concurrent
 * callers share one token request rather than each asking for their own.
 */
export function createClientCredentialsTokenSource(
  options: ClientCredentialsTokenSourceOptions
): ClientCredentialsTokenSource {
  const deadlineMs = options.deadlineMs ?? 15_000;
  let cached: CachedToken | undefined;
  let pending: Promise<string> | undefined;

  // What each thrown failure is reported as; a throttle has no entry.
  const events = new WeakMap<object, UpstreamFailureEvent>();

  const fail = (
    failure: UpstreamFailure,
    event?: Omit<UpstreamFailureEvent, "callKind">
  ) => {
    const error = createUpstreamError(options.provider, failure);
    if (event) events.set(error, { callKind: "token", ...event });
    return error;
  };
  const timedOut = () => fail(tokenTimeout, { failureKind: "timeout" });

  async function token(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    pending ??= fetchToken(requestDeadline(deadlineMs)).finally(() => {
      pending = undefined;
    });
    let value: string;
    try {
      value = await pending;
    } catch (error) {
      // A caller that has given up is not waiting on this any more.
      if (!signal?.aborted && typeof error === "object" && error !== null) {
        reportFailure(options.onFailure, events.get(error));
      }
      throw error;
    }
    signal?.throwIfAborted();
    return value;
  }

  // The signal is the token request's own deadline, never a caller's: the
  // request is shared, so its expiry is an upstream failure, not a
  // cancellation, and is reported like any other (#564).
  async function fetchToken(deadline: RequestDeadline): Promise<string> {
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    let response: Response;
    try {
      response = await deadline.race(
        options.fetch(options.url.toString(), {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${Buffer.from(
              `${options.clientId}:${options.clientSecret}`
            ).toString("base64")}`
          },
          body: "grant_type=client_credentials",
          signal: deadline.signal
        })
      );
    } catch {
      throw deadline.expired()
        ? timedOut()
        : fail({ kind: "transient" }, { failureKind: "network" });
    }

    if (deadline.expired()) throw timedOut();
    if (!response.ok) {
      // The token endpoint answers for our credentials, never for the thing
      // a caller asked about: a refusal here is ours, so it must not read as
      // `not_found` or `forbidden`, which are statements about that thing
      // (#563).
      let throttled = false;
      const failure = classifyResponse(response, (event) => {
        throttled = true;
        options.onThrottle?.(event);
      });
      const { status } = response;
      throw fail(
        failure.kind === "transient" ? failure : { kind: "transient", status },
        throttled
          ? undefined
          : {
              // The endpoint refusing our credentials, as against failing.
              failureKind:
                status === 400 || status === 401 || status === 403
                  ? "auth_rejected"
                  : "http_status",
              status
            }
      );
    }

    let parsed = false;
    try {
      const json: unknown = await deadline.race(response.json());
      parsed = true;
      const body = record(json);
      if (deadline.expired()) throw new Error("token_deadline");
      const value = body && nonEmptyString(body.access_token);
      const expiresIn = body && finiteNumber(body.expires_in);
      if (!value || expiresIn === null || expiresIn <= 0) {
        throw new Error("invalid_token_response");
      }
      cached = {
        value,
        expiresAt: Date.now() + Math.max(0, expiresIn * 1_000 - 60_000)
      };
      return value;
    } catch (error) {
      if (deadline.expired()) throw timedOut();
      throw fail(
        { kind: "schema_drift" },
        { failureKind: parsed ? "unexpected_shape" : bodyFailureCause(error) }
      );
    }
  }

  return {
    token,
    invalidate(value) {
      if (cached?.value === value) cached = undefined;
    }
  };
}
