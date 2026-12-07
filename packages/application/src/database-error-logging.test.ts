import { describe, expect, it, vi } from "vitest";

import {
  databasePoolErrorLogger,
  discoveryQueueEventLoggers
} from "./database-error-logging";

const secret = "postgres://slashwho:hunter2@db.internal:5432/slashwho";

function droppedConnection(): Error {
  return Object.assign(new Error(`Connection terminated: ${secret}`), {
    code: "57P01"
  });
}

describe("database error records (#868)", () => {
  it("logs a pool error at warn with its pool and closed error fields", () => {
    // Break caught: a pool error logged with its message would print the
    // connection string, and one logged at info would hide a failure.
    const logger = { warn: vi.fn() };
    databasePoolErrorLogger(logger, "slashwho-worker")(droppedConnection());
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "db_pool_error",
      applicationName: "slashwho-worker",
      errorName: "Error",
      errorCode: "57P01"
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /hunter2|db\.internal|terminated/
    );
  });

  it("logs pg-boss errors and warnings at warn with closed fields only", () => {
    // Break caught: a slow-query warning's data holds SQL and its values;
    // a pg-boss error's message can hold the host.
    const logger = { warn: vi.fn() };
    const { onError, onWarning } = discoveryQueueEventLoggers(
      logger,
      "slashwho-worker-queue"
    );
    onError(droppedConnection());
    onWarning("slow_query");
    expect(logger.warn.mock.calls).toEqual([
      [
        {
          event: "queue_error",
          applicationName: "slashwho-worker-queue",
          errorName: "Error",
          errorCode: "57P01"
        }
      ],
      [
        {
          event: "queue_warning",
          applicationName: "slashwho-worker-queue",
          warningType: "slow_query"
        }
      ]
    ]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /hunter2|db\.internal|terminated/
    );
  });

  it("does nothing without a logger", () => {
    expect(() =>
      databasePoolErrorLogger(undefined, "slashwho-web")(droppedConnection())
    ).not.toThrow();
    const { onError, onWarning } = discoveryQueueEventLoggers(
      undefined,
      "slashwho-web-queue"
    );
    expect(() => onError(droppedConnection())).not.toThrow();
    expect(() => onWarning("other")).not.toThrow();
  });
});
