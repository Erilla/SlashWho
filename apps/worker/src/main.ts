import { errorFields, type StructuredLogger } from "@slashwho/application";
import { DiscoveryQueueStopTimeoutError } from "@slashwho/database";

import { loadWorkerConfig, type WorkerConfig } from "./config";
import {
  createHealthFailureRecorder,
  startHealthServer,
  type HealthServer,
  type HealthServerOptions
} from "./health-server";
import { createWorkerLogger, flushLoggerSync } from "./logger";
import { installProcessErrorHandlers } from "./process-errors";
import { createWorkerRuntime, type WorkerRuntime } from "./runtime";

type WorkerLogger = StructuredLogger;

export type WorkerMainDependencies = {
  loadConfig(): WorkerConfig;
  createLogger(): WorkerLogger;
  createRuntime(
    config: WorkerConfig,
    logger: WorkerLogger
  ): Promise<WorkerRuntime>;
  startHealthServer(options: HealthServerOptions): Promise<HealthServer>;
  terminate: (exitCode: number) => void;
};

const defaultDependencies: WorkerMainDependencies = {
  loadConfig: loadWorkerConfig,
  createLogger: createWorkerLogger,
  createRuntime: (config, logger) =>
    createWorkerRuntime(config, undefined, logger),
  startHealthServer,
  terminate: (exitCode) => process.exit(exitCode)
};

export async function main(
  dependencies: WorkerMainDependencies = defaultDependencies,
  logger: WorkerLogger = dependencies.createLogger()
): Promise<void> {
  const config = dependencies.loadConfig();
  const runtime = await dependencies.createRuntime(config, logger);
  // A stop that cannot finish ends the process: `error`, with the cause.
  const terminateAfterStopFailure = (error: unknown) => {
    logger.error({ event: "worker_stop_failed", ...errorFields(error) });
    dependencies.terminate(1);
  };
  let healthServer: HealthServer;
  try {
    healthServer = await dependencies.startHealthServer({
      port: config.port,
      host: config.healthHost,
      health: () => runtime.health(),
      probe: () => runtime.probe(),
      onFailure: createHealthFailureRecorder(logger)
    });
  } catch (error) {
    try {
      await runtime.stop();
    } catch (stopError) {
      if (stopError instanceof DiscoveryQueueStopTimeoutError) {
        terminateAfterStopFailure(stopError);
      } else {
        // The bind failure is still what is thrown, and worker_start_failed
        // reports it; the stop that failed after it is recorded here (#874).
        logger.error({
          event: "worker_stop_failed",
          ...errorFields(stopError)
        });
      }
    }
    throw error;
  }
  let stopping: Promise<void> | undefined;
  const stop = (signal: "SIGTERM" | "SIGINT") => {
    stopping ??= (async () => {
      logger.info({ event: "worker_stopping", signal });
      await healthServer.stop();
      await runtime.stop();
      logger.info({ event: "worker_stopped" });
    })();
    return stopping;
  };

  const requestStop = (signal: "SIGTERM" | "SIGINT") => {
    void stop(signal).catch(terminateAfterStopFailure);
  };
  process.once("SIGTERM", () => requestStop("SIGTERM"));
  process.once("SIGINT", () => requestStop("SIGINT"));
  logger.info({ event: "worker_ready", port: healthServer.port });
}

type WorkerProcess = Parameters<typeof installProcessErrorHandlers>[0] & {
  exitCode?: number | string | null | undefined;
  once(event: "exit", listener: (code: number) => void): unknown;
  uptime(): number;
};

/**
 * Records how the process ended (#874): its exit code and uptime, at `info`
 * for a clean exit and `error` otherwise. An `exit` listener must be
 * synchronous, so the record is flushed synchronously after it is written;
 * it survives every ending except SIGKILL. The listener never throws.
 */
function recordExit(target: WorkerProcess, logger: WorkerLogger): void {
  target.once("exit", (exitCode) => {
    try {
      const record = {
        event: "worker_exit",
        exitCode,
        uptimeMs: Math.round(target.uptime() * 1000)
      };
      if (exitCode === 0) logger.info(record);
      else logger.error(record);
    } catch {
      // The process is ending; there is nowhere left to report this.
    }
    flushLoggerSync(logger);
  });
}

/**
 * The process entry point. The logger is created before the config is read,
 * so a config, database, or health-bind failure still leaves a record naming
 * the error class instead of a silent non-zero exit.
 */
export async function startWorker(
  dependencies: WorkerMainDependencies = defaultDependencies,
  target: WorkerProcess = process
): Promise<void> {
  const logger = dependencies.createLogger();
  installProcessErrorHandlers(target, logger, dependencies.terminate);
  recordExit(target, logger);
  try {
    await main(dependencies, logger);
  } catch (error) {
    logger.error({ event: "worker_start_failed", ...errorFields(error) });
    target.exitCode = 1;
  }
}

if (process.env.NODE_ENV !== "test") {
  void startWorker();
}
