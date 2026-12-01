import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { installProcessErrorHandlers } from "./process-errors";

class DatabaseUnavailableError extends Error {}

function recordingLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("worker process error handlers", () => {
  it.each([
    ["uncaughtException", "worker_uncaught_exception"],
    ["unhandledRejection", "worker_unhandled_rejection"]
  ] as const)(
    "logs %s at error, by class and code only, then terminates",
    (processEvent, logEvent) => {
      // Break caught: an escaped error left only Node's unredacted stderr
      // trace, and then a record at info that no level filter could find.
      const target = new EventEmitter();
      const logger = recordingLogger();
      const terminate = vi.fn();
      installProcessErrorHandlers(target, logger, terminate);

      target.emit(
        processEvent,
        new DatabaseUnavailableError(
          "Fakename#1234 postgres://user:secret@host/db"
        )
      );

      expect(logger.error).toHaveBeenCalledExactlyOnceWith({
        event: logEvent,
        errorName: "DatabaseUnavailableError",
        errorCode: null
      });
      expect(logger.info).not.toHaveBeenCalled();
      expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(
        /secret|Fakename|postgres:/
      );
      expect(terminate).toHaveBeenCalledExactlyOnceWith(1);
    }
  );

  it("keeps a code-authored identifier", () => {
    const target = new EventEmitter();
    const logger = recordingLogger();
    installProcessErrorHandlers(target, logger, vi.fn());

    target.emit("uncaughtException", new Error("discovery_queue_stop_timeout"));

    expect(logger.error).toHaveBeenCalledExactlyOnceWith({
      event: "worker_uncaught_exception",
      errorName: "Error",
      errorCode: "discovery_queue_stop_timeout"
    });
  });

  it("names a non-Error rejection by its type, never its value", () => {
    const target = new EventEmitter();
    const logger = recordingLogger();
    installProcessErrorHandlers(target, logger, vi.fn());

    target.emit("unhandledRejection", "postgres://user:secret@host/db");
    target.emit("unhandledRejection", undefined);

    expect(logger.error.mock.calls).toEqual([
      [
        {
          event: "worker_unhandled_rejection",
          errorName: "string",
          errorCode: null
        }
      ],
      [
        {
          event: "worker_unhandled_rejection",
          errorName: "undefined",
          errorCode: null
        }
      ]
    ]);
  });
});
