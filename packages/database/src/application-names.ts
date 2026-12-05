/**
 * The `application_name` each of the service's PostgreSQL clients reports
 * (#897), so `pg_stat_activity` shows which process and which pool holds a
 * connection: a long transaction, an idle-in-transaction session or a growing
 * connection count can then be traced to its service. Static labels, never an
 * identifier of a reader or a deployment.
 *
 * pg merges the parsed connection string over the explicit config, so an
 * `application_name=` in `DATABASE_URL` overrides these. That is intended:
 * an operator can relabel a deployment's connections without a release.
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
  migrate: "slashwho-migrate",
  /** The pools of the operator scripts in `scripts/`. */
  script: "slashwho-script",
  /** The pg-boss instances those scripts create to enqueue work. */
  scriptQueue: "slashwho-script-queue"
} as const;

/**
 * An operator script's pool settings, so a run against test or production
 * shows as `slashwho-script` in `pg_stat_activity`.
 */
export function scriptPoolConfig(
  connectionString: string | undefined
): Readonly<{
  connectionString: string | undefined;
  application_name: string;
}> {
  return {
    connectionString,
    application_name: DATABASE_APPLICATION_NAMES.script
  };
}

/** An operator script's pg-boss options, named as `slashwho-script-queue`. */
export function scriptQueueOptions(
  connectionString: string
): Readonly<{ connectionString: string; applicationName: string }> {
  return {
    connectionString,
    applicationName: DATABASE_APPLICATION_NAMES.scriptQueue
  };
}

export type DatabaseApplicationName =
  (typeof DATABASE_APPLICATION_NAMES)[keyof typeof DATABASE_APPLICATION_NAMES];
