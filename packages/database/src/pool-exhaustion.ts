import { AsyncResource } from "node:async_hooks";
import { Pool, type PoolClient, type PoolConfig } from "pg";

import {
  attachPoolErrorListener,
  type DatabaseErrorHandler
} from "./connection-errors";

/**
 * What pg-pool rejects a checkout with when `connectionTimeoutMillis` passes
 * while the request is still queued for a client: every client is in use and
 * none came back in time. A connection that is slow to *open* fails with a
 * different message, because that is an unreachable database, not a full pool.
 */
export const POOL_ACQUISITION_TIMEOUT_MESSAGE =
  "timeout exceeded when trying to connect";

/** A client could not be checked out before the pool's acquisition timeout. */
export class DatabasePoolExhaustedError extends Error {
  override readonly name = "DatabasePoolExhaustedError";
  readonly code = "db_pool_exhausted";
  constructor() {
    super("db_pool_exhausted");
  }
}

export function isPoolAcquisitionTimeout(error: unknown): boolean {
  return (
    error instanceof Error && error.message === POOL_ACQUISITION_TIMEOUT_MESSAGE
  );
}

/**
 * True for the typed error, wherever it sits in a `cause` chain. Matched on
 * its name and code, never `instanceof`: Next bundles the proxy and the
 * routes as separate layers, each with its own copy of this module, and the
 * container they share may have been built by either. An error from one
 * copy's class must still be recognised by the other (#819).
 */
export function isDatabasePoolExhausted(error: unknown): boolean {
  for (let current = error, depth = 0; depth < 8; depth++) {
    if (
      current instanceof Error &&
      current.name === "DatabasePoolExhaustedError" &&
      (current as { code?: unknown }).code === "db_pool_exhausted"
    )
      return true;
    if (!(current instanceof Error) || current.cause === undefined)
      return false;
    current = current.cause;
  }
  return false;
}

/**
 * One checkout, as the pool saw it (#879). `waitMs` runs from asking the pool
 * for a client to getting one, or to the checkout failing: queueing for a
 * busy pool, or opening a new connection when the pool is below its `max`.
 * `waitingCount` is how many checkouts were queued when this one asked,
 * itself included when it found no client free and the pool full;
 * `totalCount` is how many clients the pool held then. Counts and a
 * duration only, never anything about the query.
 */
export type PoolCheckout = Readonly<{
  waitMs: number;
  waitingCount: number;
  totalCount: number;
}>;

export type PoolObservers = Readonly<{
  /**
   * Called when an idle client's connection drops (#868). Required, so no
   * pool is built without a listener: an unheard pool `error` is an uncaught
   * exception.
   */
  onError: DatabaseErrorHandler;
  /** Called once for each checkout that timed out with every client in use. */
  onExhausted?: () => void;
  /** Called once for every checkout, when it settles, whether or not it got a client. */
  onCheckout?: (checkout: PoolCheckout) => void;
  /** The clock checkouts are timed on; monotonic by default. */
  monotonic?: () => number;
}>;

type ConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: unknown) => void
) => void;

/**
 * A `pg` pool whose checkouts fail with `DatabasePoolExhaustedError` instead
 * of pg-pool's untyped timeout, and report each one through `onExhausted`.
 * Every checkout is also timed and reported through `onCheckout`, so the wait
 * for a client can be told apart from the time spent using it (#879).
 * `Pool.query` checks out through `connect` with a callback, so overriding
 * `connect` covers both the repositories' direct queries and their
 * transactions.
 */
export function createExhaustionAwarePool(
  config: PoolConfig,
  observers: PoolObservers
): Pool {
  const onExhausted = observers.onExhausted ?? (() => undefined);
  const onCheckout = observers.onCheckout;
  const monotonic = observers.monotonic ?? (() => performance.now());
  function classify(error: unknown): unknown {
    if (!isPoolAcquisitionTimeout(error)) return error;
    onExhausted();
    return new DatabasePoolExhaustedError();
  }
  class ExhaustionAwarePool extends Pool {
    /**
     * Samples the pool as a checkout asks for a client and returns what
     * reports the checkout once it settles. Sampled before pg-pool sees the
     * request: pg-pool queues even a checkout it can serve from an idle
     * client until the next tick, so its count afterwards would call every
     * checkout queued.
     */
    private startCheckout(): () => void {
      if (!onCheckout) return () => undefined;
      const startedAt = monotonic();
      const mustQueue =
        this.idleCount === 0 && this.totalCount >= (this.options.max ?? 10);
      const waitingCount = this.waitingCount + (mustQueue ? 1 : 0);
      const totalCount = this.totalCount;
      let reported = false;
      return () => {
        if (reported) return;
        reported = true;
        onCheckout({
          waitMs: Math.max(0, monotonic() - startedAt),
          waitingCount,
          totalCount
        });
      };
    }

    override connect(): Promise<PoolClient>;
    override connect(callback: ConnectCallback): void;
    override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
      const settled = this.startCheckout();
      if (callback) {
        // Bound to the context that asked: pg-pool hands a queued client
        // over inside the releasing checkout's callback, so unbound, both the
        // report and the caller's continuation would run as whichever request
        // released it, and the wait would be charged to that request (#879).
        super.connect(
          AsyncResource.bind<ConnectCallback, undefined>(
            (error, client, done) => {
              settled();
              callback(
                error ? (classify(error) as Error) : undefined,
                client,
                done
              );
            }
          )
        );
        return;
      }
      return super.connect().then(
        (client) => {
          settled();
          return client;
        },
        (error: unknown) => {
          settled();
          throw classify(error);
        }
      );
    }
  }
  return attachPoolErrorListener(
    new ExhaustionAwarePool(config),
    observers.onError
  );
}
