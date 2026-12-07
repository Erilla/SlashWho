import type {
  DatabaseErrorHandler,
  QueueWarningType
} from "@slashwho/database";

import { logFailure, type StructuredLogger } from "./log-levels";

/**
 * Writes a pool's dropped idle connection as `db_pool_error` at warn (#868):
 * the pool's configured `application_name` and the error's closed
 * `errorFields`, never its message, which can hold the connection string or
 * host.
 */
export function databasePoolErrorLogger(
  logger: Pick<StructuredLogger, "warn"> | undefined,
  applicationName: string
): DatabaseErrorHandler {
  return (error) =>
    logFailure(logger, { event: "db_pool_error", applicationName }, error);
}

/**
 * Writes pg-boss's `error` as `queue_error` and its `warning` as
 * `queue_warning`, both at warn (#868). A warning carries only its closed
 * type: pg-boss's own message and data can hold SQL and its values.
 */
export function discoveryQueueEventLoggers(
  logger: Pick<StructuredLogger, "warn"> | undefined,
  applicationName: string
): Readonly<{
  onError: DatabaseErrorHandler;
  onWarning: (warningType: QueueWarningType) => void;
}> {
  return {
    onError: (error) =>
      logFailure(logger, { event: "queue_error", applicationName }, error),
    onWarning: (warningType) =>
      logger?.warn({ event: "queue_warning", applicationName, warningType })
  };
}
