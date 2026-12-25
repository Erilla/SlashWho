import { AsyncLocalStorage } from "node:async_hooks";

import type {
  TokenUse,
  UpstreamFailureCause,
  UpstreamFailureEvent,
  UpstreamFailureObserver
} from "@slashwho/upstream-http";

import type { MeasurementScope } from "./measurement";

export type ThrottledProvider = "raiderio" | "blizzard" | "warcraftlogs";

/**
 * The identifier the unit of work's own record already carries, repeated on
 * the standalone `upstream_throttle` line so the two can be joined.
 */
export type ThrottleUnit = Readonly<
  { runId: string } | { correlationId: string }
>;

/**
 * Record field prefixes, matching the provider buckets the scopes already
 * time (`raiderIoMs`, `blizzardMs`, `warcraftLogsMs`).
 */
const fieldPrefix: Readonly<Record<ThrottledProvider, string>> = {
  raiderio: "raiderIo",
  blizzard: "blizzard",
  warcraftlogs: "warcraftLogs"
};

/**
 * Every field `recordThrottle` can add to a scope. Exported so the web
 * logger's allowlist can be checked against it rather than against a copy.
 */
export const throttleFields: readonly string[] = Object.values(
  fieldPrefix
).flatMap((prefix) => [`${prefix}Throttles`, `${prefix}RetryAfterMaxMs`]);

/**
 * The one piece of ambient state in the measurement path, and deliberately
 * narrow. Scopes are otherwise passed explicitly, but a throttle is detected
 * inside an upstream client that is a process-wide singleton and must never
 * receive a scope, so the unit of work it belongs to can only be recovered
 * from the async context the call is running in. Unlike a shared mutable
 * scope, async-local storage keeps concurrent units apart.
 *
 * The slot is opened by whoever dispatches the unit and filled by the unit
 * once it has created its scope, so a handler binds with one line instead of
 * running its whole body inside a callback.
 */
type Slot = {
  readonly unit: ThrottleUnit;
  scope: MeasurementScope | null;
  /** Failures already counted here: a shared token request arrives twice. */
  readonly seenFailures: WeakSet<UpstreamFailureEvent>;
  /** The distinct failures already logged for this unit. */
  readonly loggedFailures: Set<string>;
};

const slotsKey = Symbol.for("slashwho.measurement.attribution");

/**
 * One store per process, not per copy of this module. Next bundles the proxy
 * and the routes as separate layers, each with its own copy, while the
 * container (and so the upstream clients and the database pool) is shared
 * between them. A per-copy store would leave a client built by one layer
 * reading a store that the other layer's requests never open, so throttles
 * and pool timeouts would go uncounted (#819).
 */
const slots: AsyncLocalStorage<Slot> = ((
  globalThis as Record<symbol, AsyncLocalStorage<Slot> | undefined>
)[slotsKey] ??= new AsyncLocalStorage<Slot>());

/**
 * Runs `work` as `unit`: any upstream throttle it encounters names the unit
 * on its standalone line, and is counted on the scope `work` binds with
 * `bindThrottleScope`. The innermost enclosing unit wins.
 */
export function attributeThrottlesTo<T>(
  unit: ThrottleUnit,
  work: () => Promise<T>
): Promise<T> {
  return slots.run(
    {
      unit,
      scope: null,
      seenFailures: new WeakSet(),
      loggedFailures: new Set()
    },
    work
  );
}

/**
 * Makes `scope` the one the enclosing unit's throttles are counted on. A
 * no-op outside any unit: the throttle line is then still emitted, without an
 * id, and nothing is counted.
 */
export function bindThrottleScope(scope: MeasurementScope): void {
  const slot = slots.getStore();
  if (slot) slot.scope = scope;
}

/**
 * The enclosing web request's correlation id, or undefined outside one (a
 * worker run's unit carries a `runId` instead). Read by `logFailure`, so a
 * failure a read path swallows can be joined to its `http_request` line
 * without threading the id through every service call (#861).
 */
export function currentCorrelationId(): string | undefined {
  const unit = slots.getStore()?.unit;
  return unit && "correlationId" in unit ? unit.correlationId : undefined;
}

/**
 * Counts a throttle on the enclosing unit's scope and returns that unit, or
 * null when the call ran outside any attributed unit of work.
 */
export function recordThrottle(
  provider: ThrottledProvider,
  retryAfterMs: number | undefined
): ThrottleUnit | null {
  const slot = slots.getStore();
  if (!slot) return null;
  const prefix = fieldPrefix[provider];
  slot.scope?.increment(`${prefix}Throttles`);
  if (retryAfterMs !== undefined) {
    slot.scope?.observeMax(`${prefix}RetryAfterMaxMs`, retryAfterMs);
  }
  return slot.unit;
}

/**
 * The providers whose clients enforce a per-request deadline (#893). Raider.IO
 * has its own timeout and its own failure counts.
 */
export type TimedOutProvider = Exclude<ThrottledProvider, "raiderio">;

/**
 * Every field `recordUpstreamTimeout` can add to a scope. Named `...Calls` so
 * the worker logger's measurement pattern keeps them; exported so the web
 * logger's allowlist is checked against it rather than against a copy.
 */
export const timeoutFields: readonly string[] = (
  ["blizzard", "warcraftlogs"] as const satisfies readonly TimedOutProvider[]
).map((provider) => `${fieldPrefix[provider]}TimeoutCalls`);

/**
 * Counts one request its own deadline ended on the enclosing unit's scope.
 * Counts only: no line of its own, since the unit's record already carries
 * the total. A no-op outside any unit.
 */
export function recordUpstreamTimeout(provider: TimedOutProvider): void {
  slots.getStore()?.scope?.increment(`${fieldPrefix[provider]}TimeoutCalls`);
}

/** An upstream client's `onTimeout` callback for `provider`. */
export function timeoutCounter(provider: TimedOutProvider): () => void {
  return () => recordUpstreamTimeout(provider);
}

/**
 * How a request came by the OAuth tokens it used for a visitor's own key
 * (#857): exchanges it started, and tokens it was given from the cache or
 * from an exchange already in flight. Counts only, and neither names the
 * provider or the key. Exported so the web logger's allowlist is checked
 * against it rather than against a copy.
 */
export const VISITOR_TOKEN_FIELDS = {
  exchange: "visitorTokenExchanges",
  reuse: "visitorTokenReuses"
} as const satisfies Record<TokenUse, string>;

/**
 * A visitor client's `onTokenUse` callback: counts on the enclosing unit's
 * scope, so each request sharing one exchange counts its own part in it.
 */
export function recordVisitorTokenUse(use: TokenUse): void {
  slots.getStore()?.scope?.increment(VISITOR_TOKEN_FIELDS[use]);
}

/**
 * The request-record field counting checkouts that timed out because every
 * database client was in use. Exported so the web logger's allowlist is
 * checked against it rather than against a copy.
 */
export const DB_POOL_EXHAUSTED_FIELD = "dbPoolExhausted";

/**
 * Counts a database pool acquisition timeout on the enclosing unit's scope.
 * The pool is a process-wide singleton, like the upstream clients, so the
 * unit it belongs to is recovered the same way. A no-op outside any unit.
 */
export function recordDatabasePoolExhaustion(): void {
  slots.getStore()?.scope?.increment(DB_POOL_EXHAUSTED_FIELD);
}

/**
 * The request-record fields for the wait to check out a database client
 * (#879), apart from `dbMs`, which times each repository call whole and so
 * still includes it. `dbPoolWaitMs` is the sum of every checkout's own wait,
 * `dbPoolWaitMaxMs` the longest and `dbPoolWaitCalls` how many there were;
 * `dbPoolWaitingPeak` and `dbPoolTotalPeak` are the most checkouts found
 * queued and clients found open as any of them asked. Each is recorded
 * through `observe`, `observeMax` or `increment`, never `time`, so even in an
 * `overlapping: "shared"` scope the wait is each checkout's own, summed, not
 * a share of wall time. Exported so the web logger's allowlist is checked
 * against it rather than against a copy.
 */
export const DB_POOL_WAIT_FIELDS = [
  "dbPoolWaitMs",
  "dbPoolWaitMaxMs",
  "dbPoolWaitCalls",
  "dbPoolWaitingPeak",
  "dbPoolTotalPeak"
] as const;

/**
 * Records one database pool checkout on the enclosing unit's scope, by the
 * same route as `recordDatabasePoolExhaustion`. A no-op outside any unit.
 */
export function recordDatabasePoolCheckout(
  checkout: Readonly<{
    waitMs: number;
    waitingCount: number;
    totalCount: number;
  }>
): void {
  const scope = slots.getStore()?.scope;
  if (!scope) return;
  const [waitMs, waitMaxMs, waitCalls, waitingPeak, totalPeak] =
    DB_POOL_WAIT_FIELDS;
  scope.observe(waitMs, checkout.waitMs);
  scope.observeMax(waitMaxMs, checkout.waitMs);
  scope.increment(waitCalls);
  scope.observeMax(waitingPeak, checkout.waitingCount);
  scope.observeMax(totalPeak, checkout.totalCount);
}

/** How many acquisition timeouts `scope` has counted. */
export function databasePoolExhaustions(scope: MeasurementScope): number {
  const value = scope.totals()[DB_POOL_EXHAUSTED_FIELD];
  return typeof value === "number" ? value : 0;
}

/**
 * The `upstream_throttle` log record for one throttled response, counting it
 * on the enclosing unit of work as a side effect. The line is kept alongside
 * the per-record counts because a throttle outside any unit would otherwise
 * be invisible; it carries the unit's id whenever there is one.
 */
export function upstreamThrottleRecord(
  provider: ThrottledProvider,
  event: Readonly<{ retryAfterMs: number | undefined }>
): Record<string, unknown> {
  const unit = recordThrottle(provider, event.retryAfterMs);
  return {
    event: "upstream_throttle",
    provider,
    retryAfterMs: event.retryAfterMs ?? null,
    ...unit
  };
}

/**
 * An upstream client's `onThrottle` callback: logs each throttled response as
 * its `upstream_throttle` record, counting it on the enclosing unit of work.
 * The record names the provider and the delay only, never whose credentials
 * the client was using.
 */
export function throttleReporter(
  logger: { info(record: Record<string, unknown>): void } | undefined,
  provider: ThrottledProvider
): (event: Readonly<{ retryAfterMs: number | undefined }>) => void {
  return (event) => {
    // Built before the logger is consulted: building it is what counts the
    // throttle, and that should not depend on a logger being wired in.
    const record = upstreamThrottleRecord(provider, event);
    logger?.info(record);
  };
}

/**
 * Whose credentials a client uses: the service's own or a visitor's. A
 * visitor's expired key must not read as ours failing.
 */
export type UpstreamKeySource = "own" | "visitor";

/**
 * The count each failure kind adds to beside the provider's `...FailedCalls`
 * total. A timeout is absent: `...TimeoutCalls` counts it.
 */
const failureKindFields = {
  network: "FailedNetworkCalls",
  auth_rejected: "FailedAuthCalls",
  http_status: "FailedHttpCalls",
  malformed_body: "FailedMalformedCalls",
  unexpected_shape: "FailedShapeCalls",
  graphql_error: "FailedGraphqlCalls"
} as const satisfies Record<Exclude<UpstreamFailureCause, "timeout">, string>;

function failureKindField(
  provider: ThrottledProvider,
  kind: UpstreamFailureCause
): string | null {
  if (kind !== "timeout") {
    return `${fieldPrefix[provider]}${failureKindFields[kind]}`;
  }
  // The other two count theirs through `onTimeout` (#893).
  return provider === "raiderio" ? "raiderIoTimeoutCalls" : null;
}

/**
 * Every field a failure can add to a scope (#895). Named `...Calls` so the
 * worker logger's measurement pattern keeps them; exported so the web
 * logger's allowlist is checked against it rather than against a copy.
 */
export const failureFields: readonly string[] = (
  ["raiderio", "blizzard", "warcraftlogs"] as const
).flatMap((provider) => [
  `${fieldPrefix[provider]}FailedCalls`,
  ...(
    [...Object.keys(failureKindFields), "timeout"] as UpstreamFailureCause[]
  ).flatMap((kind) =>
    // Only Warcraft Logs speaks GraphQL.
    kind === "graphql_error" && provider !== "warcraftlogs"
      ? []
      : (failureKindField(provider, kind) ?? [])
  )
]);

/** How many distinct `upstream_failure` lines one run or request may write. */
export const FAILURE_LINES_PER_UNIT = 20;

/** How often one distinct failure outside any unit is logged again. */
export const FAILURE_LINE_INTERVAL_MS = 60_000;

/**
 * Failures outside any run or request, which have no record to total them.
 * Keyed by closed values and an HTTP status only, so it cannot grow with
 * traffic; `suppressed` is how many went unlogged since the last line.
 */
const looseFailures = new Map<string, { at: number; suppressed: number }>();
const seenLooseFailures = new WeakSet<UpstreamFailureEvent>();

/**
 * Counts one failed upstream request on the enclosing unit's scope and
 * returns its `upstream_failure` record, or null when none is due. An outage
 * can fail hundreds of requests in a run, so a run or request logs each
 * distinct failure once, up to a cap, and its own record carries the totals.
 */
export function upstreamFailureRecord(
  provider: ThrottledProvider,
  keySource: UpstreamKeySource,
  event: UpstreamFailureEvent
): Record<string, unknown> | null {
  const slot = slots.getStore();
  const seen = slot?.seenFailures ?? seenLooseFailures;
  if (seen.has(event)) return null;
  seen.add(event);

  const line = {
    event: "upstream_failure",
    provider,
    keySource,
    callKind: event.callKind,
    failureKind: event.failureKind,
    status: event.status ?? null,
    graphqlCode: event.graphqlCode ?? null
  };
  const key = Object.values(line).join(" ");

  if (slot) {
    slot.scope?.increment(`${fieldPrefix[provider]}FailedCalls`);
    const kindField = failureKindField(provider, event.failureKind);
    if (kindField) slot.scope?.increment(kindField);
    const { loggedFailures } = slot;
    if (
      loggedFailures.has(key) ||
      loggedFailures.size >= FAILURE_LINES_PER_UNIT
    )
      return null;
    loggedFailures.add(key);
    return { ...line, ...slot.unit };
  }

  const now = Date.now();
  const last = looseFailures.get(key);
  if (last && now - last.at < FAILURE_LINE_INTERVAL_MS) {
    last.suppressed += 1;
    return null;
  }
  looseFailures.set(key, { at: now, suppressed: 0 });
  return { ...line, suppressed: last?.suppressed ?? 0 };
}

/**
 * An upstream client's `onFailure` callback. Written at `warn`, except a
 * visitor's own key being refused, which is theirs to fix and no fault of
 * the service.
 */
export function failureReporter(
  logger:
    | {
        info(record: Record<string, unknown>): void;
        warn(record: Record<string, unknown>): void;
      }
    | undefined,
  provider: ThrottledProvider,
  keySource: UpstreamKeySource = "own"
): UpstreamFailureObserver {
  return (event) => {
    // Built before the logger is consulted, since building it is what counts.
    const record = upstreamFailureRecord(provider, keySource, event);
    if (!record) return;
    if (keySource === "visitor" && event.failureKind === "auth_rejected") {
      logger?.info(record);
    } else {
      logger?.warn(record);
    }
  };
}
