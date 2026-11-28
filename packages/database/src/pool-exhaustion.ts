import { Pool, type PoolClient, type PoolConfig } from "pg";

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

type ConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: unknown) => void
) => void;

/**
 * A `pg` pool whose checkouts fail with `DatabasePoolExhaustedError` instead
 * of pg-pool's untyped timeout, and report each one through `onExhausted`.
 * `Pool.query` checks out through `connect` with a callback, so overriding
 * `connect` covers both the repositories' direct queries and their
 * transactions.
 */
export function createExhaustionAwarePool(
  config: PoolConfig,
  onExhausted: () => void = () => undefined
): Pool {
  function classify(error: unknown): unknown {
    if (!isPoolAcquisitionTimeout(error)) return error;
    onExhausted();
    return new DatabasePoolExhaustedError();
  }
  class ExhaustionAwarePool extends Pool {
    override connect(): Promise<PoolClient>;
    override connect(callback: ConnectCallback): void;
    override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
      if (callback) {
        super.connect((error, client, done) =>
          callback(error ? (classify(error) as Error) : undefined, client, done)
        );
        return;
      }
      return super.connect().catch((error: unknown) => {
        throw classify(error);
      });
    }
  }
  return new ExhaustionAwarePool(config);
}
