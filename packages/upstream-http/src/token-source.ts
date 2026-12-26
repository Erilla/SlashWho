import { requestDeadline, type RequestDeadline } from "./deadline";
import {
  createUpstreamError,
  isUpstreamFailure,
  type UpstreamFailure
} from "./failure";
import {
  bodyFailureCause,
  reportFailure,
  type UpstreamFailureEvent,
  type UpstreamFailureObserver
} from "./failure-event";
import { finiteNumber, nonEmptyString, record } from "./narrow";
import { classifyResponse, type ThrottleObserver } from "./response";
import {
  createTokenStore,
  type IssuedToken,
  type TokenCache,
  type TokenLease
} from "./token-cache";

/**
 * How often, at most, one source replaces a refused token, or asks again with
 * a key the token endpoint answered with a 401 (#1023). A key that is always
 * refused then costs one token request a minute and not one a call, while one
 * that works again is picked up within the minute.
 */
export const REFUSED_TOKEN_INTERVAL_MS = 60_000;

/**
 * How one caller came by its token: `exchange` for the caller whose request
 * started a token exchange, `reuse` for one handed a kept token or the result
 * of an exchange someone else started.
 */
export type TokenUse = "exchange" | "reuse";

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
  /**
   * Keeps this source's token beyond the source itself, shared with every
   * other source given the same cache and exactly the same credentials
   * (#857). Only for credentials that arrive with a request; without it, the
   * token is this source's alone.
   */
  tokenCache?: TokenCache | undefined;
  /**
   * Called for each caller, in its own async context: as it starts an
   * exchange, or once it has been given a token it did not ask for itself.
   */
  onTokenUse?: ((use: TokenUse) => void) | undefined;
  /** How long one token request may take. Defaults to 15 seconds. */
  deadlineMs?: number;
}>;

export type ClientCredentialsTokenSource = Readonly<{
  /**
   * Resolves a bearer token, reusing a cached one until a minute before it
   * expires. Throws an `UpstreamError` when no token could be had, or the
   * caller's abort reason when the caller gave up waiting. The endpoint's 401
   * is thrown again, without asking, for {@link REFUSED_TOKEN_INTERVAL_MS}.
   */
  token(signal?: AbortSignal): Promise<string>;
  /**
   * Drops `token` from the cache after upstream refused it, so the next
   * request asks for a fresh one rather than failing until the cached expiry.
   * A token other than the one cached is ignored: a concurrent request may
   * already have replaced it.
   */
  invalidate(token: string): void;
  /**
   * Replaces `refused`, a token upstream answered with a 401, at most once
   * every {@link REFUSED_TOKEN_INTERVAL_MS}. Until then every caller shares
   * that replacement, from `token` too, and shares its failure if it failed.
   * Null when there is no other token to try yet: the replacement was refused
   * in its turn, or is the same token again. Throws as `token` does.
   */
  refresh(refused: string, signal?: AbortSignal): Promise<string | null>;
}>;

/** The token request's own deadline passed (#893). */
const tokenTimeout: UpstreamFailure = {
  kind: "transient",
  failureCode: "timeout"
};

/**
 * What each failed exchange is reported as; a throttle has no entry. Held for
 * every source, because an exchange shared through a cache fails for sources
 * other than the one that ran it.
 */
const events = new WeakMap<object, UpstreamFailureEvent>();

/** Settles with `shared`, or with the caller's abort if that comes first. */
function untilAborted<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return shared;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    shared
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/**
 * An OAuth client-credentials token cache with single flight: concurrent
 * callers share one token request rather than each asking for their own.
 */
export function createClientCredentialsTokenSource(
  options: ClientCredentialsTokenSourceOptions
): ClientCredentialsTokenSource {
  const deadlineMs = options.deadlineMs ?? 15_000;
  const { tokenCache } = options;
  const store = tokenCache ? tokenCache.storeFor(options) : createTokenStore();
  /** The latest replacement, or exchange the endpoint answered with a 401. */
  let replacement:
    | {
        at: number;
        value: Promise<string>;
        failed: boolean;
        /** The token it resolved to, once it has. */
        issued?: string;
      }
    | undefined;

  const fail = (
    failure: UpstreamFailure,
    event?: Omit<UpstreamFailureEvent, "callKind">
  ) => {
    const error = createUpstreamError(options.provider, failure);
    if (event) events.set(error, { callKind: "token", ...event });
    return error;
  };
  const timedOut = () => fail(tokenTimeout, { failureKind: "timeout" });

  const lease = () =>
    store.lease(() => fetchToken(requestDeadline(deadlineMs)));

  function reportUse(use: TokenUse): void {
    try {
      options.onTokenUse?.(use);
    } catch {
      // A counter must never change what a source returns.
    }
  }

  /** The latest replacement while it is still too soon for another. */
  function recentReplacement(): TokenLease | undefined {
    return replacement &&
      Date.now() - replacement.at < REFUSED_TOKEN_INTERVAL_MS
      ? { value: replacement.value, exchanged: false }
      : undefined;
  }

  function replace(): TokenLease {
    const leased = lease();
    const started: NonNullable<typeof replacement> = {
      at: Date.now(),
      value: leased.value,
      failed: false
    };
    leased.value.then(
      (value) => {
        started.issued = value;
      },
      () => {
        started.failed = true;
      }
    );
    replacement = started;
    return leased;
  }

  /** An ordinary lease, held to the same bound if the key is refused. */
  function leaseUnlessRefused(): TokenLease {
    const at = Date.now();
    const leased = lease();
    if (leased.exchanged) {
      leased.value.catch((error: unknown) => {
        if (
          isUpstreamFailure(error) &&
          error.kind === "transient" &&
          error.status === 401
        ) {
          replacement = { at, value: leased.value, failed: true };
        }
      });
    }
    return leased;
  }

  function invalidate(value: string): void {
    store.drop(value);
    if (replacement?.issued === value) replacement = undefined;
  }

  function token(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    // A failed replacement leaves nothing kept, so the next exchange stands in
    // for it, under the same bound.
    const leased =
      recentReplacement() ??
      (replacement?.failed ? replace() : leaseUnlessRefused());
    return settle(leased, signal);
  }

  async function refresh(
    refused: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    signal?.throwIfAborted();
    let leased = recentReplacement();
    if (!leased) {
      // Someone else's request may have replaced it already.
      store.drop(refused);
      leased = replace();
    }
    const value = await settle(leased, signal);
    return value === refused ? null : value;
  }

  async function settle(
    leased: TokenLease,
    signal?: AbortSignal
  ): Promise<string> {
    if (leased.exchanged) reportUse("exchange");
    let value: string;
    try {
      // Callers of a cached exchange are other people's requests, so one that
      // leaves is let go at once and hears its own abort, not their failure.
      value = await (tokenCache
        ? untilAborted(leased.value, signal)
        : leased.value);
    } catch (error) {
      if (tokenCache) signal?.throwIfAborted();
      // A caller that has given up is not waiting on this any more.
      if (!signal?.aborted && typeof error === "object" && error !== null) {
        reportFailure(options.onFailure, events.get(error));
      }
      throw error;
    }
    signal?.throwIfAborted();
    if (!leased.exchanged) reportUse("reuse");
    return value;
  }

  // The signal is the token request's own deadline, never a caller's: the
  // request is shared, so its expiry is an upstream failure, not a
  // cancellation, and is reported like any other (#564).
  async function fetchToken(deadline: RequestDeadline): Promise<IssuedToken> {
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
      return {
        value,
        expiresAt: Date.now() + Math.max(0, expiresIn * 1_000 - 60_000)
      };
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
    invalidate,
    refresh
  };
}
