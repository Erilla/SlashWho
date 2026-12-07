import type { EventEmitter } from "node:events";

import { Pool, type PoolConfig } from "pg";

/**
 * Told about a connection the pool or pg-boss lost while nothing was using it
 * (#868). Gets the error itself so the caller can name its class and code;
 * it must never log the message, which can hold the connection string.
 */
export type DatabaseErrorHandler = (error: unknown) => void;

/**
 * Listens for `error` on a pool. node-postgres emits it when an idle client's
 * connection drops, for example on a Postgres restart or a network blip, and
 * an `error` event with no listener is thrown as an uncaught exception, which
 * ends the worker mid-job (#868). pg-pool has already removed the broken
 * client from the pool by the time it emits, and the next checkout opens a new
 * connection, so the pool needs nothing further: the listener only reports.
 * A handler that throws is contained here, so reporting cannot re-raise it.
 */
export function attachPoolErrorListener<T extends Pick<EventEmitter, "on">>(
  pool: T,
  onError: DatabaseErrorHandler
): T {
  pool.on("error", (error: unknown) => {
    try {
      onError(error);
    } catch {
      // Reporting failed; the pool has already recovered on its own.
    }
  });
  return pool;
}

/**
 * A `pg` pool that reports a dropped idle connection through `onError`
 * instead of letting it become an uncaught exception. Every pool the service
 * opens is built here or by `createExhaustionAwarePool`, which attaches the
 * same listener.
 */
export function createDatabasePool(
  config: PoolConfig,
  onError: DatabaseErrorHandler
): Pool {
  return attachPoolErrorListener(new Pool(config), onError);
}

/**
 * The pg-boss warnings this service tells apart, as closed labels. pg-boss
 * sends a free-text message and a data object with each, and a slow query's
 * data carries the SQL and its values, so neither is ever logged: the label
 * is recognised from the message pg-boss authored, and anything unrecognised
 * is `other`.
 */
export type QueueWarningType =
  | "slow_query"
  | "queue_backlog"
  | "clock_skew"
  | "listen_notify_unavailable"
  | "backend_profile"
  | "other";

export function queueWarningType(warning: unknown): QueueWarningType {
  const message =
    typeof warning === "object" &&
    warning !== null &&
    typeof (warning as { message?: unknown }).message === "string"
      ? (warning as { message: string }).message
      : "";
  if (/slow query/i.test(message)) return "slow_query";
  if (/queue backlog/i.test(message)) return "queue_backlog";
  if (/clock skew/i.test(message)) return "clock_skew";
  if (/LISTEN\/NOTIFY|useListenNotify/i.test(message))
    return "listen_notify_unavailable";
  if (/backend/i.test(message)) return "backend_profile";
  return "other";
}

/**
 * pg-boss reports a worker's fetch failure and a failed queue-cache refresh
 * as a plain object spread from the error, which loses its class. Rebuilt as
 * an `Error` carrying only the driver's `code`, so the caller's `errorFields`
 * still gets a SQLSTATE; anything else, including an `Error`, passes through.
 */
export function queueErrorCause(error: unknown): unknown {
  if (error instanceof Error || typeof error !== "object" || error === null)
    return error;
  const rebuilt = new Error("pg_boss_error");
  rebuilt.name = "PgBossError";
  const code = (error as { code?: unknown }).code;
  return code === undefined ? rebuilt : Object.assign(rebuilt, { code });
}
