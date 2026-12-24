import { describe, expect, it, vi } from "vitest";

import {
  createProcessStatsSampler,
  defaultProcessStatsSources,
  PROCESS_STATS_FIELDS,
  type ProcessStatsSources
} from "./process-stats";

const MS = 1_000_000;

/** A scripted process: each source returns what the test last set. */
function fakeSources() {
  const state = {
    now: 1_000,
    loop: { idle: 0, active: 0 },
    cpu: { user: 0, system: 0 },
    memory: { rss: 100, heapUsed: 40, external: 7 },
    maxRssKilobytes: 200,
    heapLimit: 1_000,
    // Delays recorded since the last reset, in nanoseconds.
    delays: [] as number[]
  };
  const histogram = {
    percentile: vi.fn((percentile: number) => {
      if (state.delays.length === 0) return 0;
      const sorted = [...state.delays].sort((a, b) => a - b);
      const index = Math.ceil((percentile / 100) * sorted.length) - 1;
      return sorted[Math.max(0, index)]!;
    }),
    get max() {
      return state.delays.length === 0 ? 0 : Math.max(...state.delays);
    },
    reset: vi.fn(() => {
      state.delays = [];
    }),
    disable: vi.fn(() => true)
  };
  const sources: ProcessStatsSources = {
    histogram,
    eventLoopUtilization: () => ({ ...state.loop }),
    cpuUsage: () => ({ ...state.cpu }),
    memoryUsage: () => ({ ...state.memory }),
    maxRssKilobytes: () => state.maxRssKilobytes,
    heapLimitBytes: () => state.heapLimit,
    now: () => state.now
  };
  return { state, histogram, sources };
}

describe("createProcessStatsSampler", () => {
  it("reports the interval's loop delay, utilisation and CPU, and memory now", () => {
    // Break caught: nothing recorded process health, so a 5 s dossier
    // assembly stall was logged as a 309 ms database call (#877).
    const { state, sources } = fakeSources();
    const sampler = createProcessStatsSampler(sources);

    state.now += 60_000;
    state.loop = { idle: 45_000, active: 15_000 };
    state.cpu = { user: 12_400_000, system: 1_600_000 };
    state.memory = { rss: 268_435_456, heapUsed: 90_000_000, external: 3_000 };
    state.maxRssKilobytes = 300_000;
    state.heapLimit = 1_124_073_472;
    state.delays = [20 * MS, 21 * MS, 22 * MS, 5_494 * MS];

    expect(sampler.sample()).toEqual({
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
      // Node reports maxRSS in kilobytes; the record is in bytes.
      rssPeakBytes: 307_200_000,
      heapLimitBytes: 1_124_073_472
    });
  });

  it("starts each record where the last one ended, with a reset histogram", () => {
    // Break caught: without a reset, one stall would be reported as the max
    // of every later record; without new baselines, CPU would be cumulative.
    const { state, histogram, sources } = fakeSources();
    const sampler = createProcessStatsSampler(sources);
    state.now += 60_000;
    state.loop = { idle: 30_000, active: 30_000 };
    state.cpu = { user: 5_000_000, system: 1_000_000 };
    state.delays = [4_000 * MS];
    sampler.sample();
    expect(histogram.reset).toHaveBeenCalledTimes(1);

    state.now += 30_000;
    state.loop = { idle: 57_000, active: 33_000 };
    state.cpu = { user: 5_250_000, system: 1_050_000 };
    state.delays.push(25 * MS);

    expect(sampler.sample()).toMatchObject({
      intervalMs: 30_000,
      eventLoopDelayMaxMs: 25,
      eventLoopUtilization: 0.1,
      cpuUserMs: 250,
      cpuSystemMs: 50
    });
  });

  it("writes zeros, not NaN, for an interval with no loop samples", () => {
    const { sources } = fakeSources();
    sources.histogram.percentile = () => Number.NaN;
    const stats = createProcessStatsSampler(sources).sample();
    expect(stats).toMatchObject({
      intervalMs: 0,
      eventLoopDelayP50Ms: 0,
      eventLoopDelayP99Ms: 0,
      eventLoopDelayMaxMs: 0,
      eventLoopUtilization: 0
    });
  });

  it("carries exactly the listed fields, every one a finite number", () => {
    // The allowlist tests in both services pin to PROCESS_STATS_FIELDS, so
    // a field written here but missing from the list would slip past them.
    const stats = createProcessStatsSampler(fakeSources().sources).sample();
    expect(Object.keys(stats).sort()).toEqual([...PROCESS_STATS_FIELDS].sort());
    for (const value of Object.values(stats))
      expect(Number.isFinite(value)).toBe(true);
  });

  it.each([
    ["reads as zero", () => 0],
    ["is not a number", () => Number.NaN],
    [
      "throws",
      () => {
        throw new Error("unreadable");
      }
    ]
  ])("leaves a peak or limit off when it %s, never 0 (#880)", (_name, read) => {
    const { sources } = fakeSources();
    const stats = createProcessStatsSampler({
      ...sources,
      maxRssKilobytes: read,
      heapLimitBytes: read
    }).sample();
    expect(stats).not.toHaveProperty("rssPeakBytes");
    expect(stats).not.toHaveProperty("heapLimitBytes");
    expect(stats.rssBytes).toBe(100);
  });

  it("disables the histogram once, on stop", () => {
    const { histogram, sources } = fakeSources();
    const sampler = createProcessStatsSampler(sources);
    sampler.stop();
    sampler.stop();
    expect(histogram.disable).toHaveBeenCalledTimes(1);
  });

  it("measures this process with the default sources", () => {
    const sampler = createProcessStatsSampler(defaultProcessStatsSources());
    try {
      const stats = sampler.sample();
      expect(stats.rssBytes).toBeGreaterThan(0);
      expect(stats.heapUsedBytes).toBeGreaterThan(0);
      // Holds Node to kilobytes: a peak left unconverted, or converted
      // twice, is a thousandfold away from the RSS read beside it.
      expect(stats.rssPeakBytes).toBeGreaterThan(stats.rssBytes / 2);
      expect(stats.rssPeakBytes).toBeLessThan(stats.rssBytes * 100);
      expect(stats.heapLimitBytes).toBeGreaterThan(stats.heapUsedBytes);
      expect(stats.eventLoopUtilization).toBeGreaterThanOrEqual(0);
      expect(stats.eventLoopUtilization).toBeLessThanOrEqual(1);
    } finally {
      sampler.stop();
    }
  });
});
