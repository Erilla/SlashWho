import {
  createServer,
  type IncomingMessage,
  type ServerResponse
} from "node:http";

import { errorFields, type StructuredLogger } from "@slashwho/application";

export type WorkerHealth = {
  live: boolean;
  ready: boolean;
};

export type WorkerHealthProbe = {
  ready: boolean;
  lastSuccessfulRunAgeMs: number | null;
  queueDepth: number;
};

/** Which readiness route a failure came from. */
export type HealthCheck = "ready" | "probe";

export type HealthServerOptions = {
  port: number;
  host?: string;
  health: () => Promise<WorkerHealth>;
  probe: () => Promise<WorkerHealthProbe>;
  /** Told of every exception a check turns into a 503 (#874). */
  onFailure?: (check: HealthCheck, error: unknown) => void;
};

/** How often each check may write a `health_check_failed` record. */
export const HEALTH_FAILURE_RECORD_INTERVAL_MS = 60_000;

/**
 * Records a check's failures as `health_check_failed` at `warn` (#874), by
 * check and error class only, at most once a minute per check: a platform
 * probing a broken worker every few seconds must not flood the log. The
 * failures held back since the last record are its `suppressed` count.
 */
export function createHealthFailureRecorder(
  logger: Pick<StructuredLogger, "warn">,
  now: () => number = Date.now,
  intervalMs = HEALTH_FAILURE_RECORD_INTERVAL_MS
): (check: HealthCheck, error: unknown) => void {
  const state = new Map<HealthCheck, { at: number; suppressed: number }>();
  return (check, error) => {
    const at = now();
    const last = state.get(check);
    if (last && at - last.at < intervalMs) {
      last.suppressed += 1;
      return;
    }
    logger.warn({
      event: "health_check_failed",
      phase: check,
      suppressed: last?.suppressed ?? 0,
      ...errorFields(error)
    });
    state.set(check, { at, suppressed: 0 });
  };
}

export type HealthServer = {
  port: number;
  stop(): Promise<void>;
};

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export async function startHealthServer(
  options: HealthServerOptions
): Promise<HealthServer> {
  const handle = async (
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> => {
    if (request.method !== "GET") {
      json(response, 404, { status: "not_found" });
      return;
    }
    if (request.url === "/health") {
      json(response, 200, { status: "ok" });
      return;
    }
    if (request.url === "/ready") {
      try {
        const health = await options.health();
        json(
          response,
          health.ready ? 200 : 503,
          health.ready ? { status: "ready" } : { status: "not_ready" }
        );
      } catch (error) {
        options.onFailure?.("ready", error);
        json(response, 503, { status: "not_ready" });
      }
      return;
    }
    if (request.url === "/probe") {
      try {
        const probe = await options.probe();
        json(response, probe.ready ? 200 : 503, {
          status: probe.ready ? "ready" : "not_ready",
          lastSuccessfulRunAgeMs: probe.lastSuccessfulRunAgeMs,
          queueDepth: probe.queueDepth
        });
      } catch (error) {
        options.onFailure?.("probe", error);
        json(response, 503, { status: "not_ready" });
      }
      return;
    }
    json(response, 404, { status: "not_found" });
  };
  const server = createServer((request, response) => {
    void handle(request, response);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("health_server_address_unavailable");
  }

  return {
    port: address.port,
    async stop() {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  };
}
