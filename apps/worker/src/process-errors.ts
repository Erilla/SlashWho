import { errorFields, type StructuredLogger } from "@slashwho/application";

type ProcessEvents = {
  on(
    event: "uncaughtException" | "unhandledRejection",
    listener: (error: unknown) => void
  ): unknown;
};

/**
 * Registering either listener replaces Node's default crash, so both log a
 * structured record and then terminate, keeping an escaped error fatal. The
 * record is at `error` and names the error by `errorFields` only, never its
 * message: a startup or runtime error can carry a database URL, upstream
 * payload, or credential in its text.
 */
export function installProcessErrorHandlers(
  target: ProcessEvents,
  logger: Pick<StructuredLogger, "error">,
  terminate: (exitCode: number) => void
): void {
  target.on("uncaughtException", (error) => {
    logger.error({
      event: "worker_uncaught_exception",
      ...errorFields(error)
    });
    terminate(1);
  });
  target.on("unhandledRejection", (reason) => {
    logger.error({
      event: "worker_unhandled_rejection",
      ...errorFields(reason)
    });
    terminate(1);
  });
}
