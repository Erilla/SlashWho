import {
  type EventLoopUtilization,
  monitorEventLoopDelay,
  performance
} from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

/**
 * The fields of one process health record (#877): event-loop delay since the
 * last record, the share of that time the loop was busy, the CPU time the
 * process used in it, its memory now, the most RSS it has ever held and the
 * heap limit it runs under (#880). Numbers only -- no path, argv,
 * environment or identity -- so the record can say whether a slow request or
 * provider call was really a stalled loop. Both services' logger allowlists
 * name each field; their tests pin them to this list.
 */
export const PROCESS_STATS_FIELDS = [
  "intervalMs",
  "eventLoopDelayP50Ms",
  "eventLoopDelayP99Ms",
  "eventLoopDelayMaxMs",
  "eventLoopUtilization",
  "cpuUserMs",
  "cpuSystemMs",
  "rssBytes",
  "heapUsedBytes",
  "externalBytes",
  "rssPeakBytes",
  "heapLimitBytes"
] as const;

/** Left off a record when they cannot be read, never written as 0. */
type OptionalStat = "rssPeakBytes" | "heapLimitBytes";

export type ProcessStats = Record<
  Exclude<(typeof PROCESS_STATS_FIELDS)[number], OptionalStat>,
  number
> &
  Partial<Record<OptionalStat, number>>;

/** The part of Node's `IntervalHistogram` the sampler reads, in nanoseconds. */
export type LoopDelayHistogram = {
  percentile(percentile: number): number;
  readonly max: number;
  reset(): void;
  disable(): unknown;
};

/** What the sampler measures with; injectable so tests need no real loop. */
export type ProcessStatsSources = {
  /** An enabled histogram; the sampler disables it on `stop`. */
  histogram: LoopDelayHistogram;
  eventLoopUtilization: () => LoopReading;
  /** Cumulative CPU time in microseconds, as `process.cpuUsage()`. */
  cpuUsage: () => CpuReading;
  memoryUsage: () => { rss: number; heapUsed: number; external: number };
  /** The most RSS the process has ever held, as Node reports it: kilobytes. */
  maxRssKilobytes: () => number;
  /** The main thread's V8 heap limit, in bytes. */
  heapLimitBytes: () => number;
  /** Monotonic milliseconds. */
  now: () => number;
};

export type ProcessStatsSampler = {
  /** The record since the last sample (or start), then a fresh interval. */
  sample(): ProcessStats;
  /** Stops the delay histogram's own timer. Idempotent. */
  stop(): void;
};

/**
 * The histogram's sampling interval. A stall shows up whole however coarse
 * this is -- the late tick records the full delay -- so it only bounds the
 * resolution of a short delay, and costs one timer wake per interval.
 */
export const EVENT_LOOP_DELAY_RESOLUTION_MS = 20;

export function defaultProcessStatsSources(): ProcessStatsSources {
  const histogram = monitorEventLoopDelay({
    resolution: EVENT_LOOP_DELAY_RESOLUTION_MS
  });
  histogram.enable();
  return {
    histogram,
    eventLoopUtilization: () => performance.eventLoopUtilization(),
    cpuUsage: () => process.cpuUsage(),
    memoryUsage: () => process.memoryUsage(),
    maxRssKilobytes,
    heapLimitBytes: () => getHeapStatistics().heap_size_limit,
    now: () => performance.now()
  };
}

const NANOSECONDS_PER_MS = 1_000_000;

/** `maxRSS` is in kilobytes, unlike every other memory figure Node gives. */
export function maxRssKilobytes(): number {
  return process.resourceUsage().maxRSS;
}

/** A memory reading, or undefined when it throws or is not a positive number. */
export function readMemory(read: () => number): number | undefined {
  try {
    const value = read();
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The process's lifetime RSS high-water mark, in bytes. */
export function readRssPeakBytes(
  readKilobytes: () => number
): number | undefined {
  const kilobytes = readMemory(readKilobytes);
  return kilobytes === undefined ? undefined : kilobytes * 1_024;
}

/** Whole milliseconds from the histogram's nanoseconds; 0 when it is empty. */
function delayMs(nanoseconds: number): number {
  return Number.isFinite(nanoseconds) && nanoseconds > 0
    ? Math.round(nanoseconds / NANOSECONDS_PER_MS)
    : 0;
}

/** A cumulative `process.cpuUsage()` reading, in microseconds. */
export type CpuReading = { user: number; system: number };
/** A cumulative `performance.eventLoopUtilization()` reading, in ms. */
export type LoopReading = Pick<EventLoopUtilization, "idle" | "active">;

/**
 * The CPU time the process used between two readings, in whole
 * milliseconds. Shared with the per-job and per-request windows (#878).
 */
export function cpuDeltaMs(
  from: CpuReading,
  to: CpuReading
): { cpuUserMs: number; cpuSystemMs: number } {
  return {
    cpuUserMs: Math.max(0, Math.round((to.user - from.user) / 1_000)),
    cpuSystemMs: Math.max(0, Math.round((to.system - from.system) / 1_000))
  };
}

/**
 * The main loop's busy share between two readings, as Node's own delta,
 * and its busy time in whole milliseconds. Zero, not NaN, for no time.
 */
export function loopDelta(
  from: LoopReading,
  to: LoopReading
): { eventLoopUtilization: number; eventLoopActiveMs: number } {
  const idle = to.idle - from.idle;
  const active = to.active - from.active;
  return {
    eventLoopUtilization:
      idle + active > 0
        ? Math.round((active / (idle + active)) * 1_000) / 1_000
        : 0,
    eventLoopActiveMs: Math.max(0, Math.round(active))
  };
}

export function createProcessStatsSampler(
  sources: ProcessStatsSources = defaultProcessStatsSources()
): ProcessStatsSampler {
  let startedAt = sources.now();
  let loop = sources.eventLoopUtilization();
  let cpu = sources.cpuUsage();
  let stopped = false;
  return {
    sample() {
      const now = sources.now();
      const currentLoop = sources.eventLoopUtilization();
      const currentCpu = sources.cpuUsage();
      const memory = sources.memoryUsage();
      const rssPeakBytes = readRssPeakBytes(sources.maxRssKilobytes);
      const heapLimitBytes = readMemory(sources.heapLimitBytes);
      const { histogram } = sources;
      const stats: ProcessStats = {
        intervalMs: Math.max(0, Math.round(now - startedAt)),
        eventLoopDelayP50Ms: delayMs(histogram.percentile(50)),
        eventLoopDelayP99Ms: delayMs(histogram.percentile(99)),
        eventLoopDelayMaxMs: delayMs(histogram.max),
        eventLoopUtilization: loopDelta(loop, currentLoop).eventLoopUtilization,
        ...cpuDeltaMs(cpu, currentCpu),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        externalBytes: memory.external,
        ...(rssPeakBytes === undefined ? {} : { rssPeakBytes }),
        ...(heapLimitBytes === undefined ? {} : { heapLimitBytes })
      };
      histogram.reset();
      startedAt = now;
      loop = currentLoop;
      cpu = currentCpu;
      return stats;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      sources.histogram.disable();
    }
  };
}
