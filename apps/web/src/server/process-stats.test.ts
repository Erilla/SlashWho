import {
  PROCESS_STATS_FIELDS,
  type ProcessStats,
  type ProcessStatsSampler
} from "@slashwho/application";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";

import { allowedFields, createWebLogger } from "./logger";
import { shareWebPool, WEB_POOL_COUNT_FIELDS } from "./pool-counts";
import { PROCESS_STATS_INTERVAL_MS, startProcessStats } from "./process-stats";

const stats: ProcessStats = {
  intervalMs: 60_000,
  eventLoopDelayP50Ms: 21,
  eventLoopDelayP99Ms: 5_494,
  eventLoopDelayMaxMs: 5_494,
  eventLoopUtilization: 0.25,
  cpuUserMs: 12_400,
  cpuSystemMs: 1_600,
  rssBytes: 268_435_456,
  heapUsedBytes: 90_000_000,
  externalBytes: 3_000,
  rssPeakBytes: 300_000_000,
  heapLimitBytes: 1_124_073_472
};

function fakeSampler(): ProcessStatsSampler & {
  sample: Mock<() => ProcessStats>;
  stop: Mock<() => void>;
} {
  return { sample: vi.fn(() => ({ ...stats })), stop: vi.fn() };
}

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

it("writes one process_stats record a minute (#877)", () => {
  // Break caught: the web recorded nothing about its own loop, so a request
  // stalled behind a 5.5 s dossier assembly blamed PostgreSQL for the wait.
  const logger = { info: vi.fn() };
  const sampler = fakeSampler();
  stop = startProcessStats(logger, { sampler: () => sampler });

  vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS - 1);
  expect(logger.info).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1);
  expect(logger.info).toHaveBeenCalledExactlyOnceWith({
    event: "process_stats",
    ...stats
  });

  vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS);
  expect(logger.info).toHaveBeenCalledTimes(2);
  expect(sampler.sample).toHaveBeenCalledTimes(2);
});

it("adds the web pool's counts once there is a pool (#823)", () => {
  // Break caught: counts missing from the record, or a pool that does not
  // exist yet reported as an empty one.
  const lines: string[] = [];
  const logger = createWebLogger({ write: (line: string) => lines.push(line) });
  stop = startProcessStats(logger, { sampler: fakeSampler });
  try {
    vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS);
    shareWebPool({ totalCount: 2, idleCount: 1, waitingCount: 0 });
    vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS);
  } finally {
    shareWebPool(undefined);
  }

  const [before, after] = lines.map(
    (line) => JSON.parse(line) as Record<string, unknown>
  );
  for (const field of WEB_POOL_COUNT_FIELDS)
    expect(before).not.toHaveProperty(field);
  expect(after).toMatchObject({
    event: "process_stats",
    ...stats,
    dbPoolTotal: 2,
    dbPoolIdle: 1,
    dbPoolWaiting: 0
  });
  expect(after).not.toHaveProperty("droppedFields");
});

it("never holds the process open, and stops its timer and histogram", () => {
  // Break caught: a ref'd interval keeps a stopping server alive.
  const logger = { info: vi.fn() };
  const sampler = fakeSampler();
  const intervals = vi.spyOn(globalThis, "setInterval");
  stop = startProcessStats(logger, { sampler: () => sampler });
  const timer = intervals.mock.results[0]!.value as NodeJS.Timeout;
  expect(timer.hasRef()).toBe(false);

  stop();
  vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS * 3);
  expect(logger.info).not.toHaveBeenCalled();
  expect(sampler.stop).toHaveBeenCalledOnce();
});

it("starts once per process however often it is called", () => {
  // Break caught: a second register() would double every record.
  const logger = { info: vi.fn() };
  const created = vi.fn(fakeSampler);
  stop = startProcessStats(logger, { sampler: created });
  expect(startProcessStats(logger, { sampler: created })).toBe(stop);

  vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS);
  expect(created).toHaveBeenCalledOnce();
  expect(logger.info).toHaveBeenCalledOnce();
});

it("skips a sample that throws instead of throwing into the timer", () => {
  const logger = { info: vi.fn() };
  const sampler = fakeSampler();
  sampler.sample.mockImplementationOnce(() => {
    throw new Error("boom");
  });
  stop = startProcessStats(logger, { sampler: () => sampler });

  vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS * 2);
  expect(logger.info).toHaveBeenCalledOnce();
});

it("allowlists every process_stats field in the web logger", () => {
  // Break caught: the record spreads the sampler's fields, which the source
  // scan in logger.test.ts cannot see, so a missing allowlist entry would
  // drop them silently.
  expect(PROCESS_STATS_FIELDS.filter((f) => !allowedFields.has(f))).toEqual([]);
  const lines: string[] = [];
  const logger = createWebLogger({ write: (line: string) => lines.push(line) });
  stop = startProcessStats(logger, { sampler: fakeSampler });
  vi.advanceTimersByTime(PROCESS_STATS_INTERVAL_MS);

  const record = JSON.parse(lines[0]!);
  expect(record).toMatchObject({ event: "process_stats", ...stats });
  expect(record).not.toHaveProperty("droppedFields");
});
