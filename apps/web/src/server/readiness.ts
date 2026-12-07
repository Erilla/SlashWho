import { logFailure, type StructuredLogger } from "@slashwho/application";

/** What one `/ready` probe found: ready, not ready, or a check that threw. */
export type ReadinessOutcome =
  { ready: true } | { ready: false; error?: unknown };

export type ReadinessReporter = (outcome: ReadinessOutcome) => void;

/**
 * Logs `/ready` once per change of state, not once per probe (#865): Railway
 * probes a starting web every few seconds, and a database that stays down
 * would otherwise write the same record on every probe.
 *
 * - Ready to not ready: `readiness_check_failed` at `warn`, with the error's
 *   class and code, when the check threw; `readiness_changed` with
 *   `status: "not_ready"` at `info` when it answered "not ready".
 * - Not ready to ready: `readiness_changed` with `status: "ready"`, how long
 *   it was down (`durationMs`) and how many probes failed meanwhile
 *   (`count`).
 *
 * A start that is ready on its first probe logs nothing here:
 * `web_container_ready` already marks it. A start whose first probe fails is
 * a change from the unknown state, so it is logged.
 */
export function createReadinessReporter(
  logger: Pick<StructuredLogger, "info" | "warn">,
  now: () => number = () => performance.now()
): ReadinessReporter {
  let down: { since: number; failedProbes: number } | undefined;
  return (outcome) => {
    if (outcome.ready) {
      if (down === undefined) return;
      logger.info({
        event: "readiness_changed",
        status: "ready",
        durationMs: Math.round(now() - down.since),
        count: down.failedProbes
      });
      down = undefined;
      return;
    }
    if (down !== undefined) {
      down.failedProbes += 1;
      return;
    }
    down = { since: now(), failedProbes: 1 };
    if ("error" in outcome) {
      // Class and code only: a connection error's message can carry the
      // database URL.
      logFailure(logger, { event: "readiness_check_failed" }, outcome.error);
    } else {
      logger.info({ event: "readiness_changed", status: "not_ready" });
    }
  };
}
