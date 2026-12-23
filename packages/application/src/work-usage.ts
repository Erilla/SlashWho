import { performance } from "node:perf_hooks";

import {
  cpuDeltaMs,
  loopDelta,
  type CpuReading,
  type LoopReading
} from "./process-stats";

/**
 * What one discovery delivery or one HTTP request cost the process while it
 * ran (#878): CPU time, the main loop's busy share and busy time, and the
 * longest the loop was held up. Numbers only. Both services' logger
 * allowlists name each field; their tests pin them to this list.
 *
 * Every figure is the whole process's over the window, not the work's own:
 * anything that ran alongside is in it too. The tracker's `overlapping`
 * count, which each service logs under its own name, says how much did. At
 * 0 the figures are the work's alone; above it they are an upper bound.
 */
export const WORK_USAGE_FIELDS = [
  "cpuUserMs",
  "cpuSystemMs",
  "eventLoopUtilization",
  "eventLoopActiveMs",
  "eventLoopDelayMaxMs"
] as const;

/**
 * The achievement parser threads' busy time over the window, summed across
 * the pool, and its share of the time those threads existed (#959): at 1
 * every thread was busy throughout, and the busy time of several threads can
 * exceed the window. Pool-wide, so shared like the figures above. Absent when
 * no parse reached a thread meanwhile or none could be measured, never 0.
 */
export const PARSER_USAGE_FIELDS = [
  "parserEventLoopActiveMs",
  "parserEventLoopUtilization"
] as const;

type ParserUsage = Record<(typeof PARSER_USAGE_FIELDS)[number], number>;

export type WorkUsage = Record<(typeof WORK_USAGE_FIELDS)[number], number> &
  Partial<ParserUsage> & {
    /** The most other tracked work in flight at once while this ran. */
    overlapping: number;
  };

/** A parser pool's cumulative loop time, and the parses its threads were given. */
export type ParserThreadsReading = LoopReading & { parses: number };

/** What the tracker measures with; injectable so tests need no real loop. */
export type WorkUsageSources = {
  eventLoopUtilization: () => LoopReading;
  /** Cumulative CPU time in microseconds, as `process.cpuUsage()`. */
  cpuUsage: () => CpuReading;
  /** Monotonic milliseconds. */
  now: () => number;
  /** Starts the loop-delay probe; must not keep the process alive. */
  setInterval: (callback: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** The parser pool's cumulative reading, in a process that has a pool. */
  parserThreads?: (() => ParserThreadsReading) | undefined;
};

export type WorkWindow = {
  /**
   * The work's figures so far; read it as the record is written. A
   * property, not a method, so it can be handed on unbound.
   */
  usage: () => WorkUsage;
};

export type WorkTracker = {
  /** Runs `work` as one unit in flight, measuring the process meanwhile. */
  track<T>(work: (window: WorkWindow) => Promise<T> | T): Promise<T>;
};

/**
 * The loop-delay probe's period. The process-stats histogram cannot be read
 * over an arbitrary window, so the tracker times a timer of its own: how late
 * it fires is how long the loop was held. It runs only while work is in
 * flight, so an idle process pays nothing.
 */
export const LOOP_DELAY_PROBE_MS = 20;

export function defaultWorkUsageSources(): WorkUsageSources {
  return {
    eventLoopUtilization: () => performance.eventLoopUtilization(),
    cpuUsage: () => process.cpuUsage(),
    now: () => performance.now(),
    setInterval: (callback, ms) => setInterval(callback, ms).unref(),
    clearInterval: (handle) =>
      clearInterval(handle as ReturnType<typeof setInterval>)
  };
}

function parserDelta(
  from: ParserThreadsReading | undefined,
  to: ParserThreadsReading | undefined
): ParserUsage | undefined {
  if (!from || !to || to.parses <= from.parses) return undefined;
  if (to.active + to.idle <= from.active + from.idle) return undefined;
  const { eventLoopActiveMs, eventLoopUtilization } = loopDelta(from, to);
  return {
    parserEventLoopActiveMs: eventLoopActiveMs,
    parserEventLoopUtilization: eventLoopUtilization
  };
}

type OpenWork = { openedAt: number; peakOthers: number; delayMaxMs: number };

export function createWorkTracker(
  sources: WorkUsageSources = defaultWorkUsageSources()
): WorkTracker {
  const open = new Set<OpenWork>();
  let probe: unknown;
  let lastTick = 0;

  /**
   * How long the loop has been held past the probe's due time, counted only
   * from when `work` opened: a stall that ended before it started is not its
   * own, even when the late tick lands after it opened.
   */
  const lateness = (work: OpenWork, at: number): number =>
    Math.max(
      0,
      Math.round(at - Math.max(lastTick + LOOP_DELAY_PROBE_MS, work.openedAt))
    );

  const tick = () => {
    const at = sources.now();
    for (const work of open)
      work.delayMaxMs = Math.max(work.delayMaxMs, lateness(work, at));
    lastTick = at;
  };

  return {
    async track(work) {
      const openedAt = sources.now();
      const entry: OpenWork = {
        openedAt,
        peakOthers: open.size,
        delayMaxMs: 0
      };
      open.add(entry);
      for (const other of open)
        other.peakOthers = Math.max(other.peakOthers, open.size - 1);
      if (probe === undefined) {
        lastTick = openedAt;
        probe = sources.setInterval(tick, LOOP_DELAY_PROBE_MS);
      }
      const loop = sources.eventLoopUtilization();
      const cpu = sources.cpuUsage();
      const parser = sources.parserThreads?.();
      try {
        return await work({
          usage: () => {
            const { eventLoopUtilization, eventLoopActiveMs } = loopDelta(
              loop,
              sources.eventLoopUtilization()
            );
            return {
              ...cpuDeltaMs(cpu, sources.cpuUsage()),
              eventLoopUtilization,
              eventLoopActiveMs,
              ...parserDelta(parser, sources.parserThreads?.()),
              // A stall the probe has not fired after yet still counts: work
              // that ends synchronously after one closes before the timer runs.
              eventLoopDelayMaxMs: Math.max(
                entry.delayMaxMs,
                lateness(entry, sources.now())
              ),
              overlapping: entry.peakOthers
            };
          }
        });
      } finally {
        open.delete(entry);
        if (open.size === 0 && probe !== undefined) {
          sources.clearInterval(probe);
          probe = undefined;
        }
      }
    }
  };
}
