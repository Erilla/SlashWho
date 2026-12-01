import { errorFields, type StructuredLogger } from "@slashwho/application";

type ErrorLogger = Pick<StructuredLogger, "error">;

type ProcessEvents = {
  on(
    event: "uncaughtException" | "unhandledRejection",
    listener: (error: unknown) => void
  ): unknown;
};

/**
 * Adds a structured, allowlisted record alongside the Next.js server's own
 * listeners. Those already keep the server running after an escaped error,
 * so these only log: exiting here would turn one bad request into an outage.
 * They log at `error`: an escaped error is the worst thing the server saw.
 */
export function installProcessErrorHandlers(
  target: ProcessEvents,
  logger: ErrorLogger
): void {
  target.on("uncaughtException", (error) => {
    logger.error({
      event: "web_uncaught_exception",
      ...errorFields(error)
    });
  });
  target.on("unhandledRejection", (reason) => {
    logger.error({
      event: "web_unhandled_rejection",
      ...errorFields(reason)
    });
  });
}
