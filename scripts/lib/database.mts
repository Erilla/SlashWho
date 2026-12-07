import {
  databasePoolErrorLogger,
  discoveryQueueEventLoggers,
  type StructuredLogger
} from "@slashwho/application";
import {
  createDatabasePool,
  createDiscoveryQueue,
  DATABASE_APPLICATION_NAMES,
  scriptQueueOptions,
  type DiscoveryQueue
} from "@slashwho/database";
import type { Pool, PoolConfig } from "pg";

/**
 * Where an operator script's database failures go: one JSON line on stderr,
 * built only from the closed fields the loggers put in it (#868).
 */
export const scriptStderrLogger: Pick<StructuredLogger, "warn"> = {
  warn: (record) => {
    process.stderr.write(`${JSON.stringify(record)}\n`);
  }
};

/**
 * An operator script's pool, from `scriptPoolConfig` or a config built on it,
 * with a dropped idle connection logged as `db_pool_error` (#868).
 */
export function createScriptPool(
  config: PoolConfig & Readonly<{ application_name: string }>,
  logger: Pick<StructuredLogger, "warn"> = scriptStderrLogger
): Pool {
  return createDatabasePool(
    config,
    databasePoolErrorLogger(logger, config.application_name)
  );
}

/** An operator script's pg-boss, with `error` and `warning` logged (#868). */
export function createScriptQueue(
  connectionString: string,
  logger: Pick<StructuredLogger, "warn"> = scriptStderrLogger
): DiscoveryQueue {
  return createDiscoveryQueue({
    ...scriptQueueOptions(connectionString),
    ...discoveryQueueEventLoggers(
      logger,
      DATABASE_APPLICATION_NAMES.scriptQueue
    )
  });
}
