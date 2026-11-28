/**
 * Every PostgreSQL connection the service can hold at once, against the one
 * database the web, the worker and both processes' pg-boss queues share.
 * `connection-budget.test.ts` fails when the peak no longer fits, so a pool
 * cannot grow without the arithmetic being redone (#819).
 */

/**
 * `max_connections` on Railway's PostgreSQL (the postgres-ssl:18 template),
 * read on the **test** environment on 2026-11-28; it is PostgreSQL's own
 * default. Production's value has not been read. It runs the same template,
 * but until someone reads it (`SHOW max_connections;`, read-only), this
 * budget passing is evidence about test, not production.
 */
export const POSTGRES_MAX_CONNECTIONS = 100;
/** `superuser_reserved_connections` on test, read the same day; production unread. */
export const POSTGRES_SUPERUSER_RESERVED_CONNECTIONS = 3;

/**
 * The web's own pool. A dossier read gathers every key concurrently, so a
 * 14-character dossier or a group page asks for more clients than this at
 * once; the rest queue for at most the web's acquisition timeout. Gather was
 * 52 ms p50 for 14 characters on test (#819), so a short queue costs little,
 * and the budget below is what a larger pool would break. One per web
 * process: the proxy shares the routes' container through the web's
 * `sharedContainerSlot`, so its separate copy of `container.ts` opens no
 * second pool or queue.
 */
export const WEB_POOL_MAX = 12;
/** The worker's pool. pg's default of 10, now stated so the budget sees it. */
export const WORKER_POOL_MAX = 10;
/**
 * Each process's pg-boss pool: the web starts a queue to enqueue, the worker
 * one to work. pg-boss sets no `max` of its own, so this was pg's default of
 * 10 before it was stated. LISTEN/NOTIFY, which would add a dedicated client,
 * is off (pg-boss `useListenNotify` defaults to false and is not set).
 */
export const QUEUE_POOL_MAX = 10;
/** `cli-migrate`'s pre-deploy run checks out one client for its advisory lock. */
export const MIGRATION_CONNECTIONS = 1;
/**
 * Left for operators: `railway ssh` checks and `psql` sessions. The ops
 * scripts under `scripts/` each open a default pg pool (max 10), and
 * `ops:rebuild` and `ops:backfill-uploader-provenance` a pg-boss queue too.
 * They fit only because they are run one at a time and hold a client or two;
 * the headroom assumes that, it does not guarantee it.
 */
export const OPERATOR_CONNECTIONS = 5;
/**
 * Live instances of one service while Railway deploys it. Both services run
 * one replica, and `overlapSeconds` keeps the old one serving for about 10 s
 * after the new one is healthy (the worker then drains for up to 35 s more), so
 * two of each can hold their pools at once. A change under `packages/`
 * redeploys the web and the worker together, so both overlaps can coincide.
 */
export const DEPLOYMENT_INSTANCES = 2;

/** Connections the service can hold at its worst moment: both deploys overlapping. */
export function peakConnections(): number {
  const web = WEB_POOL_MAX + QUEUE_POOL_MAX;
  const worker = WORKER_POOL_MAX + QUEUE_POOL_MAX;
  return (
    DEPLOYMENT_INSTANCES * (web + worker + MIGRATION_CONNECTIONS) +
    OPERATOR_CONNECTIONS
  );
}

/** Connections an ordinary role may open: the reserved slots are not counted on. */
export function availableConnections(): number {
  return POSTGRES_MAX_CONNECTIONS - POSTGRES_SUPERUSER_RESERVED_CONNECTIONS;
}
