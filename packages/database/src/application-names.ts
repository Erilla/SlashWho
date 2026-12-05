/**
 * The `application_name` each of the service's PostgreSQL clients reports
 * (#897), so `pg_stat_activity` shows which process and which pool holds a
 * connection: a long transaction, an idle-in-transaction session or a growing
 * connection count can then be traced to its service. Static labels, never an
 * identifier of a reader or a deployment.
 */
export const DATABASE_APPLICATION_NAMES = {
  /** The web's repository pool (`createWebPool`). */
  web: "slashwho-web",
  /** The web's pg-boss instance, which enqueues and promotes jobs. */
  webQueue: "slashwho-web-queue",
  /** The worker's repository pool. */
  worker: "slashwho-worker",
  /** The worker's pg-boss instance, which fetches and completes jobs. */
  workerQueue: "slashwho-worker-queue",
  /** The one-shot pool of the deployment's migration command. */
  migrate: "slashwho-migrate"
} as const;

export type DatabaseApplicationName =
  (typeof DATABASE_APPLICATION_NAMES)[keyof typeof DATABASE_APPLICATION_NAMES];
