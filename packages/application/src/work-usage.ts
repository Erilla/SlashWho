import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

import {
  cpuDeltaMs,
  loopDelta,
  maxRssKilobytes,
  readMemory,
  readRssPeakBytes,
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

/**
 * What one unit of work did to the process's memory (#880), for work that
 * asks. Shared like the figures above: with other work overlapping they are
 * the process's, never to be summed over units. Each is left off when it
 * could not be read.
 *
 * `heapUsedPeakBytes` is the highest reading at the start, at the loop-delay
 * probe and as the record is written. It counts garbage not yet collected,
 * and synchronous work blocks the probe, so the true peak may be higher.
 * `rssPeakGrowthBytes` is how far the process's lifetime RSS high-water mark
 * rose, which the kernel keeps and so sees inside synchronous work. 0 means
 * no new high was set, not that no memory was used.
 */
export const WORK_MEMORY_FIELDS = [
  "heapUsedStartBytes",
  "heapUsedPeakBytes",
  "rssPeakGrowthBytes"
] as const;

export type WorkMemory = Partial<
  Record<(typeof WORK_MEMORY_FIELDS)[number], number>
>;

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
  /** The main thread's used heap, in bytes. */
  heapUsedBytes: () => number;
  /** The most RSS the process has ever held, as Node reports it: kilobytes. */
  maxRssKilobytes: () => number;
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
  /** Its memory so far, read likewise. Empty unless the work asked for it. */
  memory: () => WorkMemory;
};

export type WorkTracker = {
  /** Runs `work` as one unit in flight, measuring the process meanwhile. */
  track<T>(
    work: (window: WorkWindow) => Promise<T> | T,
    options?: Readonly<{ memory?: boolean | undefined }>
  ): Promise<T>;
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
    heapUsedBytes: () => getHeapStatistics().used_heap_size,
    maxRssKilobytes,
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

type OpenMemory = {
  heapStart: number | undefined;
  heapPeak: number | undefined;
  rssPeakStart: number | undefined;
};
type OpenWork = {
  openedAt: number;
  peakOthers: number;
  delayMaxMs: number;
  memory?: OpenMemory;
};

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

  const sampleHeap = (memory: OpenMemory, heap: number | undefined) => {
    if (heap !== undefined)
      memory.heapPeak = Math.max(memory.heapPeak ?? heap, heap);
  };

  const openMemory = (): OpenMemory => {
    const heap = readMemory(sources.heapUsedBytes);
    return {
      heapStart: heap,
      heapPeak: heap,
      rssPeakStart: readRssPeakBytes(sources.maxRssKilobytes)
    };
  };

  const memoryOf = ({ memory }: OpenWork): WorkMemory => {
    if (!memory) return {};
    sampleHeap(memory, readMemory(sources.heapUsedBytes));
    const rssPeak = readRssPeakBytes(sources.maxRssKilobytes);
    return {
      ...(memory.heapStart === undefined
        ? {}
        : { heapUsedStartBytes: memory.heapStart }),
      ...(memory.heapPeak === undefined
        ? {}
        : { heapUsedPeakBytes: memory.heapPeak }),
      ...(rssPeak === undefined || memory.rssPeakStart === undefined
        ? {}
        : { rssPeakGrowthBytes: Math.max(0, rssPeak - memory.rssPeakStart) })
    };
  };

  const tick = () => {
    const at = sources.now();
    const measured = [...open].flatMap(({ memory }) => memory ?? []);
    if (measured.length > 0) {
      const heap = readMemory(sources.heapUsedBytes);
      for (const memory of measured) sampleHeap(memory, heap);
    }
    for (const work of open)
      work.delayMaxMs = Math.max(work.delayMaxMs, lateness(work, at));
    lastTick = at;
  };

  return {
    async track(work, options) {
      const openedAt = sources.now();
      const entry: OpenWork = {
        openedAt,
        peakOthers: open.size,
        delayMaxMs: 0,
        ...(options?.memory === true ? { memory: openMemory() } : {})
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
          memory: () => memoryOf(entry),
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
