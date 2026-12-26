import { EventEmitter } from "node:events";

import { DiscoveryQueueStopTimeoutError } from "@slashwho/database";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";

import type { WorkerConfig } from "./config";
import { startHealthServer, type HealthServerOptions } from "./health-server";
import { main, startWorker } from "./main";

const config: WorkerConfig = {
  applicantWatcher: {
    enabled: false,
    column: "F",
    cadenceMs: 300_000,
    perTick: 1,
    perDay: 5,
    backlog: 100,
    queueDepth: 10,
    minimumPoints: 3500,
    linkingEnabled: false
  },
  evidencePrune: { enabled: false, walBudgetBytes: 268_435_456 },
  databaseUrl: "postgres://unused",
  healthHost: "127.0.0.1",
  port: 0,
  workerDrainTimeoutMs: 1_000,
  workerAbortGraceMs: 200,
  databaseStartupAttempts: 1,
  databaseStartupRetryMs: 1,
  discoveryRequestCap: 12,
  negativeCacheTtlMs: 300_000,
  raiderIoBaseUrl: "https://raider.io",
  raiderIoTimeoutMs: 1_000,
  blizzardClientId: "worker-client-id",
  blizzardClientSecret: "worker-client-secret",
  warcraftLogsClientId: "warcraft-logs-client-id",
  warcraftLogsClientSecret: "warcraft-logs-client-secret",
  evidenceRequestCap: 500,
  evidenceCapRetryMs: 1_800_000,
  evidenceTransientRetryMs: 900_000,
  evidenceResumeSweepLimit: 25,
  evidenceFreshnessHours: 24,
  evidencePointsReserve: 1_500,
  evidenceKillSettleDays: 7,
  evidenceRetryCostCeiling: 250,
  evidenceFailureCooldownMs: 1_800_000,
  evidenceParseRequestCap: 8,
  evidenceTierSearchRequestCap: 60,
  blizzardSweepRequestCap: 300,
  blizzardSweepFirstCycleCap: 50,
  blizzardHourlyRequestBudget: 28_800,
  fingerprintMinimumCommon: 200,
  fingerprintMinimumIdenticalPercent: 20,
  fingerprintSweepCadenceHours: 168,
  evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
};

/** A stand-in for `process`: its events, exit code and uptime. */
function fakeProcess() {
  return Object.assign(new EventEmitter(), {
    exitCode: undefined as number | undefined,
    uptime: () => 12.3456
  });
}

/** Removes the signal listeners `main` added after `before` was taken. */
function signalListeners() {
  const before = {
    SIGTERM: new Set(process.listeners("SIGTERM")),
    SIGINT: new Set(process.listeners("SIGINT"))
  };
  return {
    restore() {
      for (const signal of ["SIGTERM", "SIGINT"] as const)
        for (const listener of process.listeners(signal))
          if (!before[signal].has(listener))
            process.removeListener(signal, listener);
    }
  };
}

const runtimeStub = {
  health: async () => ({ live: true, ready: true }),
  probe: async () => ({
    ready: true,
    lastSuccessfulRunAgeMs: null,
    queueDepth: 0
  })
};

describe("worker main", () => {
  it("stops an initialized runtime when the health port cannot bind", async () => {
    // Break caught: EADDRINUSE could leak queue/database resources and signal handlers.
    const occupied = await startHealthServer({
      port: 0,
      health: async () => ({ live: true, ready: true }),
      probe: async () => ({
        ready: true,
        lastSuccessfulRunAgeMs: null,
        queueDepth: 0
      })
    });
    const stop = vi.fn(async () => {});
    const sigtermListeners = process.listenerCount("SIGTERM");
    const sigintListeners = process.listenerCount("SIGINT");
    try {
      await expect(
        main({
          loadConfig: () => ({ ...config, port: occupied.port }),
          createLogger: () => ({ info() {}, warn() {}, error() {} }),
          createRuntime: async () => ({
            health: async () => ({ live: true, ready: true }),
            probe: async () => ({
              ready: true,
              lastSuccessfulRunAgeMs: null,
              queueDepth: 0
            }),
            stop
          }),
          startHealthServer,
          terminate() {}
        })
      ).rejects.toMatchObject({ code: "EADDRINUSE" });

      expect(stop).toHaveBeenCalledOnce();
      expect(process.listenerCount("SIGTERM")).toBe(sigtermListeners);
      expect(process.listenerCount("SIGINT")).toBe(sigintListeners);
    } finally {
      await occupied.stop();
    }
  });

  it("requests termination once when health-bind cleanup times out", async () => {
    // Break caught: failed-start cleanup could suppress a non-cooperative stop timeout.
    const bindError = Object.assign(new Error("health bind failed"), {
      code: "EADDRINUSE"
    });
    const terminate = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      main({
        loadConfig: () => config,
        createLogger: () => logger,
        createRuntime: async () => ({
          health: async () => ({ live: true, ready: true }),
          probe: async () => ({
            ready: true,
            lastSuccessfulRunAgeMs: null,
            queueDepth: 0
          }),
          stop: async () => {
            throw new DiscoveryQueueStopTimeoutError();
          }
        }),
        startHealthServer: async () => {
          throw bindError;
        },
        terminate
      })
    ).rejects.toBe(bindError);

    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith(1);
    // Break caught: the record carried no error at all, at info (#869, #870).
    expect(logger.error).toHaveBeenCalledExactlyOnceWith({
      event: "worker_stop_failed",
      errorName: "DiscoveryQueueStopTimeoutError",
      errorCode: "discovery_queue_stop_timeout"
    });
  });

  it("consumes a signal-stop rejection and requests non-graceful termination", async () => {
    // Break caught: voiding a rejected stop promise could emit unhandledRejection.
    const existing = new Set(process.listeners("SIGTERM"));
    let terminated!: () => void;
    const terminationRequested = new Promise<void>((resolve) => {
      terminated = resolve;
    });
    const terminate = vi.fn(() => terminated());
    let onUnhandled!: () => void;
    const unhandled = new Promise<"unhandled">((resolve) => {
      onUnhandled = () => resolve("unhandled");
      process.once("unhandledRejection", onUnhandled);
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await main({
      loadConfig: () => config,
      createLogger: () => logger,
      createRuntime: async () => ({
        health: async () => ({ live: true, ready: true }),
        probe: async () => ({
          ready: true,
          lastSuccessfulRunAgeMs: null,
          queueDepth: 0
        }),
        stop: async () => {
          throw Object.assign(new Error("queue settlement timed out"), {
            code: "discovery_queue_stop_timeout"
          });
        }
      }),
      startHealthServer: async () => ({ port: 3001, async stop() {} }),
      terminate
    });
    const listener = process
      .listeners("SIGTERM")
      .find((candidate) => !existing.has(candidate));
    expect(listener).toBeTypeOf("function");

    try {
      listener!("SIGTERM");
      const outcome = await Promise.race([
        terminationRequested.then(() => "terminated" as const),
        unhandled
      ]);
      expect(outcome).toBe("terminated");
      expect(terminate).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith({
        event: "worker_stop_failed",
        errorName: "Error",
        errorCode: "discovery_queue_stop_timeout"
      });
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
        "settlement"
      );
    } finally {
      process.removeListener("SIGTERM", listener!);
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it("logs a startup failure at error, by class and code, and exits non-zero", async () => {
    // Break caught: a crash-looping deploy logged no reason for the failure.
    class DatabaseStartupError extends Error {}
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const target = fakeProcess();

    await startWorker(
      {
        loadConfig: () => config,
        createLogger: () => logger,
        createRuntime: async () => {
          throw new DatabaseStartupError(
            "Fakename#1234 postgres://user:secret@host/db"
          );
        },
        startHealthServer,
        terminate() {}
      },
      target
    );

    expect(logger.error).toHaveBeenCalledExactlyOnceWith({
      event: "worker_start_failed",
      errorName: "DatabaseStartupError",
      errorCode: null
    });
    expect(logger.info).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(
      /secret|Fakename/
    );
    expect(target.exitCode).toBe(1);
    expect(target.listenerCount("uncaughtException")).toBe(1);
    expect(target.listenerCount("unhandledRejection")).toBe(1);
  });

  it("logs a config failure, which happens before the runtime exists", async () => {
    // Break caught: a logger created after loadConfig cannot report its failure.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const target = fakeProcess();

    await startWorker(
      {
        loadConfig: () => {
          throw new TypeError("DATABASE_URL is missing");
        },
        createLogger: () => logger,
        createRuntime: async () => {
          throw new Error("unreachable");
        },
        startHealthServer,
        terminate() {}
      },
      target
    );

    expect(logger.error).toHaveBeenCalledExactlyOnceWith({
      event: "worker_start_failed",
      errorName: "TypeError",
      errorCode: null
    });
    expect(target.exitCode).toBe(1);
  });

  /**
   * Starts the worker against a fake process and returns it, so a test can
   * emit `exit`; the signal listeners `main` adds are removed again.
   */
  async function startForExit(logger: Parameters<typeof main>[1]) {
    const target = fakeProcess();
    const signals = signalListeners();
    try {
      await startWorker(
        {
          loadConfig: () => config,
          createLogger: () => logger!,
          createRuntime: async () => ({ ...runtimeStub, stop: async () => {} }),
          startHealthServer: async () => ({ port: 3001, async stop() {} }),
          terminate() {}
        },
        target
      );
    } finally {
      signals.restore();
    }
    return target;
  }

  it.each([
    [0, "info", "error"],
    [1, "error", "info"],
    // Any failure code, not only 1, is a failure.
    [2, "error", "info"]
  ] as const)(
    "records exit code %i and uptime at %s when the process exits (#874)",
    async (exitCode, level, otherLevel) => {
      // Break caught: a stop Railway made with no worker_stopping line left
      // no record of the exit code at all.
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const target = await startForExit(logger);
      logger.info.mockClear();
      target.emit("exit", exitCode);

      expect(logger[level]).toHaveBeenCalledExactlyOnceWith({
        event: "worker_exit",
        exitCode,
        uptimeMs: 12_346
      });
      expect(logger[otherLevel]).not.toHaveBeenCalled();
      expect(target.listenerCount("exit")).toBe(0);
    }
  );

  it("flushes the exit record synchronously once it is written (#874)", async () => {
    // Break caught: pino flushes its buffer from an exit listener registered
    // before this one, so an unflushed worker_exit was lost on process.exit.
    const order: string[] = [];
    const flushSync = vi.fn(() => order.push("flush"));
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(() => order.push("error")),
      [pino.symbols.streamSym]: { flushSync }
    };
    const target = await startForExit(logger);

    target.emit("exit", 1);

    expect(order).toEqual(["error", "flush"]);
  });

  it("never throws from the exit listener, and still flushes (#874)", async () => {
    // Break caught: a logger that throws while the process exits replaced the
    // exit with a crash from inside the listener.
    const flushSync = vi.fn();
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(() => {
        throw new Error("stream destroyed");
      }),
      [pino.symbols.streamSym]: { flushSync }
    };
    const target = await startForExit(logger);

    expect(() => target.emit("exit", 1)).not.toThrow();
    expect(flushSync).toHaveBeenCalledOnce();
  });

  it("logs a stop failure after a health-bind failure instead of swallowing it (#874)", async () => {
    // Break caught: a non-timeout stop failure after the bind failed was
    // caught and dropped, so only the bind error was ever reported.
    const bindError = Object.assign(new Error("health bind failed"), {
      code: "EADDRINUSE"
    });
    const terminate = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      main({
        loadConfig: () => config,
        createLogger: () => logger,
        createRuntime: async () => ({
          ...runtimeStub,
          stop: async () => {
            throw new RangeError("Fakename#1234 pool close failed");
          }
        }),
        startHealthServer: async () => {
          throw bindError;
        },
        terminate
      })
    ).rejects.toBe(bindError);

    // Not fatal on its own: the bind error still ends startup.
    expect(terminate).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith({
      event: "worker_stop_failed",
      errorName: "RangeError",
      errorCode: null
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("Fakename");
  });

  it("records a failed health check through the worker logger (#874)", async () => {
    // Break caught: /ready and /probe turned an exception into 503 with no
    // record of why.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let options: HealthServerOptions | undefined;
    const signals = signalListeners();

    await main({
      loadConfig: () => config,
      createLogger: () => logger,
      createRuntime: async () => ({ ...runtimeStub, stop: async () => {} }),
      startHealthServer: async (given) => {
        options = given;
        return { port: 3001, async stop() {} };
      },
      terminate() {}
    });
    try {
      options?.onFailure?.("probe", new TypeError("postgres://user:secret@db"));

      expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
        event: "health_check_failed",
        phase: "probe",
        suppressed: 0,
        errorName: "TypeError",
        errorCode: null
      });
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("secret");
    } finally {
      signals.restore();
    }
  });
});
