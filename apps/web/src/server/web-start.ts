import type { StructuredLogger } from "@slashwho/application";

/**
 * Marks a web process start with one structured record (#865), as
 * `worker_ready` marks the worker's. Next registers instrumentation once per
 * server process, before it serves a request; `uptimeMs` is how long the
 * process took to get there. The container, and so the database, is built
 * lazily on the first `/ready` or API call, and `web_container_ready` or
 * `web_container_failed` records that separately.
 */
export function logWebStart(
  logger: Pick<StructuredLogger, "info">,
  uptimeSeconds: number
): void {
  logger.info({
    event: "web_started",
    uptimeMs: Math.round(uptimeSeconds * 1000)
  });
}
