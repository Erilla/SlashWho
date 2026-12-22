import {
  createProcessStatsSampler,
  type ProcessStatsSampler,
  type StructuredLogger
} from "@slashwho/application";

import { webPoolCounts } from "./pool-counts";

/** How often the web writes its `process_stats` record (#877). */
export const PROCESS_STATS_INTERVAL_MS = 60_000;

let running: (() => void) | undefined;

/**
 * Writes one `process_stats` record a minute: the event-loop delay and
 * utilisation, CPU time and memory since the last one. A request that waited
 * behind another's synchronous dossier assembly charges that wait to
 * whichever await it was in, so its own record can blame PostgreSQL; this
 * record shows the stall itself. The web pool's counts at that moment go
 * with it once the container has built the pool (#823).
 *
 * Once per process: a second call returns the first one's stop. The timer is
 * unref'd, so it never holds the process open at shutdown, and the record is
 * written whole or not at all -- a failed sample is skipped, never thrown
 * into the timer.
 */
export function startProcessStats(
  logger: Pick<StructuredLogger, "info">,
  options: {
    sampler?: () => ProcessStatsSampler;
    intervalMs?: number;
  } = {}
): () => void {
  if (running) return running;
  const sampler = (options.sampler ?? createProcessStatsSampler)();
  const timer = setInterval(() => {
    let stats;
    try {
      stats = sampler.sample();
    } catch {
      return;
    }
    logger.info({ event: "process_stats", ...stats, ...webPoolCounts() });
  }, options.intervalMs ?? PROCESS_STATS_INTERVAL_MS);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    sampler.stop();
    if (running === stop) running = undefined;
  };
  running = stop;
  return stop;
}
