/**
 * The web pool's counts on each `process_stats` record (#823): clients open,
 * clients idle, and checkouts queued at that moment. Integers only; the
 * logger allowlist names each, pinned by the process-stats test.
 */
export const WEB_POOL_COUNT_FIELDS = [
  "dbPoolTotal",
  "dbPoolIdle",
  "dbPoolWaiting"
] as const;

export type WebPoolCounts = Record<
  (typeof WEB_POOL_COUNT_FIELDS)[number],
  number
>;

/** The part of a `pg` pool that is counted. */
type CountedPool = Readonly<{
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}>;

const poolKey = Symbol.for("slashwho.web.pool");
const holder = globalThis as Record<symbol, CountedPool | undefined>;

/**
 * Makes the web's pool the one `webPoolCounts` reads. Held on `globalThis`
 * for the same reason as `sharedContainerSlot`: Next may bundle the
 * instrumentation that writes the record apart from the routes that build
 * the pool. A container rebuilt after a failure replaces the failed one's.
 */
export function shareWebPool(pool: CountedPool | undefined): void {
  holder[poolKey] = pool;
}

/** The pool's counts now, or undefined before the container has built one. */
export function webPoolCounts(): WebPoolCounts | undefined {
  const pool = holder[poolKey];
  return (
    pool && {
      dbPoolTotal: pool.totalCount,
      dbPoolIdle: pool.idleCount,
      dbPoolWaiting: pool.waitingCount
    }
  );
}
