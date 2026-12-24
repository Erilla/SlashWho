import { describe, expect, it, vi } from "vitest";

import {
  createWorkTracker,
  defaultWorkUsageSources,
  LOOP_DELAY_PROBE_MS,
  PARSER_USAGE_FIELDS,
  WORK_MEMORY_FIELDS,
  WORK_USAGE_FIELDS,
  type WorkUsageSources,
  type WorkWindow
} from "./work-usage";

/** A scripted process with a hand-driven probe timer. */
function fakeSources() {
  const state = {
    now: 1_000,
    loop: { idle: 0, active: 0 },
    cpu: { user: 0, system: 0 },
    heapUsed: 50,
    maxRssKilobytes: 100,
    probe: undefined as (() => void) | undefined,
    probeStarts: 0,
    probeStops: 0
  };
  const sources: WorkUsageSources = {
    eventLoopUtilization: () => ({ ...state.loop }),
    cpuUsage: () => ({ ...state.cpu }),
    now: () => state.now,
    heapUsedBytes: () => state.heapUsed,
    maxRssKilobytes: () => state.maxRssKilobytes,
    setInterval: (callback) => {
      state.probe = callback;
      state.probeStarts += 1;
      return state.probeStarts;
    },
    clearInterval: () => {
      state.probe = undefined;
      state.probeStops += 1;
    }
  };
  /** Advances the clock and fires the probe, as a late timer would. */
  const tick = (afterMs: number) => {
    state.now += afterMs;
    state.probe?.();
  };
  return { state, sources, tick };
}

/** A unit of work the test finishes by hand, exposing its window. */
function openWork(tracker: ReturnType<typeof createWorkTracker>) {
  let finish!: () => void;
  let window!: WorkWindow;
  const done = tracker.track(
    (opened) =>
      new Promise<void>((resolve) => {
        window = opened;
        finish = resolve;
      })
  );
  return { done, finish: () => finish(), usage: () => window.usage() };
}

describe("createWorkTracker", () => {
  it("measures CPU and loop use from the start of the work", async () => {
    // Break caught: no record said whether a discovery sweep or a dossier
    // assembly was CPU-bound; Railway's 30 s buckets cannot tell (#878).
    const { state, sources } = fakeSources();
    state.loop = { idle: 500, active: 500 };
    state.cpu = { user: 9_000_000, system: 1_000_000 };
    const tracker = createWorkTracker(sources);
    const work = openWork(tracker);

    state.loop = { idle: 800, active: 1_400 };
    state.cpu = { user: 9_640_000, system: 1_032_000 };
    expect(work.usage()).toEqual({
      cpuUserMs: 640,
      cpuSystemMs: 32,
      eventLoopUtilization: 0.75,
      eventLoopActiveMs: 900,
      eventLoopDelayMaxMs: 0,
      overlapping: 0
    });
    work.finish();
    await work.done;
  });

  it("counts the peak of other work in flight, not the count at the end", async () => {
    // Break caught: process-wide figures read as one request's own when
    // another overlapped it and had finished by the time it logged.
    const { sources } = fakeSources();
    const tracker = createWorkTracker(sources);
    const first = openWork(tracker);
    const second = openWork(tracker);
    const third = openWork(tracker);
    second.finish();
    third.finish();
    await Promise.all([second.done, third.done]);

    expect(first.usage().overlapping).toBe(2);
    expect(openWork(tracker).usage().overlapping).toBe(1);
    first.finish();
    await first.done;
  });

  it("credits a late probe only to work open during the lateness", async () => {
    // Break caught: a stall before a request opened was charged to it,
    // because the late tick fired after the request had started.
    const { state, sources, tick } = fakeSources();
    const tracker = createWorkTracker(sources);
    const early = openWork(tracker);
    tick(LOOP_DELAY_PROBE_MS);
    // The loop stalls for 300 ms past the next due tick; a request opens in
    // the I/O callback that runs once it ends, before the timer catches up.
    state.now += LOOP_DELAY_PROBE_MS + 300;
    const late = openWork(tracker);
    tick(0);

    expect(early.usage().eventLoopDelayMaxMs).toBe(300);
    expect(late.usage().eventLoopDelayMaxMs).toBe(0);
    early.finish();
    late.finish();
    await Promise.all([early.done, late.done]);
  });

  it("reports a stall the probe has not yet caught up with", async () => {
    // Break caught: work that ends synchronously after a stall closes its
    // window in a microtask, before the overdue timer can record anything.
    const { state, sources } = fakeSources();
    const tracker = createWorkTracker(sources);
    const work = openWork(tracker);
    state.now += LOOP_DELAY_PROBE_MS + 1_200;

    expect(work.usage().eventLoopDelayMaxMs).toBe(1_200);
    work.finish();
    await work.done;
  });

  it("runs the probe only while work is in flight", async () => {
    // One timer wake per resolution is cheap, but an idle web process
    // should not pay it at all.
    const { state, sources } = fakeSources();
    const tracker = createWorkTracker(sources);
    expect(state.probe).toBeUndefined();
    const first = openWork(tracker);
    const second = openWork(tracker);
    expect(state.probeStarts).toBe(1);
    first.finish();
    await first.done;
    expect(state.probeStops).toBe(0);
    second.finish();
    await second.done;
    expect(state.probeStops).toBe(1);
    expect(state.probe).toBeUndefined();
  });

  it("closes the window when the work throws", async () => {
    const { state, sources } = fakeSources();
    const tracker = createWorkTracker(sources);
    await expect(
      tracker.track(() => Promise.reject(new Error("boom")))
    ).rejects.toThrow("boom");
    expect(state.probe).toBeUndefined();
    expect(openWork(tracker).usage().overlapping).toBe(0);
  });

  it("carries exactly the listed fields plus the overlap, all finite", async () => {
    // The allowlist tests in both services pin to WORK_USAGE_FIELDS.
    const tracker = createWorkTracker(fakeSources().sources);
    const usage = await tracker.track(async (window) => window.usage());
    expect(Object.keys(usage).sort()).toEqual(
      [...WORK_USAGE_FIELDS, "overlapping"].sort()
    );
    for (const value of Object.values(usage))
      expect(Number.isFinite(value)).toBe(true);
  });

  describe("parser threads (#959)", () => {
    /** A tracker over a scripted parser pool, already busy before the work. */
    function parserTracker() {
      const pool = { reading: { active: 500, idle: 500, parses: 9 } };
      const tracker = createWorkTracker({
        ...fakeSources().sources,
        parserThreads: () => ({ ...pool.reading })
      });
      return { pool, tracker };
    }

    it("measures the pool's threads from the start of the work", async () => {
      const { pool, tracker } = parserTracker();
      const usage = await tracker.track(async (window) => {
        pool.reading = { active: 1_700, idle: 3_300, parses: 40 };
        return window.usage();
      });
      expect(usage).toMatchObject({
        parserEventLoopActiveMs: 1_200,
        parserEventLoopUtilization: 0.3
      });
      expect(Object.keys(usage).sort()).toEqual(
        [...WORK_USAGE_FIELDS, ...PARSER_USAGE_FIELDS, "overlapping"].sort()
      );
    });

    it.each([
      // Threads left idle by an earlier delivery still accrue idle time.
      ["no parse reached a thread", { active: 500, idle: 4_500, parses: 9 }],
      // A thread that died before its first reply was never measured.
      ["its threads were never read", { active: 500, idle: 500, parses: 10 }]
    ])("leaves the fields off when %s", async (_name, reading) => {
      const { pool, tracker } = parserTracker();
      const usage = await tracker.track(async (window) => {
        pool.reading = reading;
        return window.usage();
      });
      for (const field of PARSER_USAGE_FIELDS)
        expect(usage).not.toHaveProperty(field);
    });
  });

  describe("memory (#880)", () => {
    it("records the heap at the start, its highest reading and the RSS peak's growth", async () => {
      // Break caught: a minutely sample misses the peak inside a read, so
      // nothing said how far one dossier read pushed the process's memory.
      const { state, sources, tick } = fakeSources();
      const tracker = createWorkTracker(sources);
      const memory = await tracker.track(
        async (window) => {
          state.heapUsed = 900;
          tick(LOOP_DELAY_PROBE_MS);
          state.heapUsed = 300;
          state.maxRssKilobytes = 164;
          return window.memory();
        },
        { memory: true }
      );
      expect(memory).toEqual({
        heapUsedStartBytes: 50,
        heapUsedPeakBytes: 900,
        rssPeakGrowthBytes: 64 * 1_024
      });
      expect(Object.keys(memory).sort()).toEqual(
        [...WORK_MEMORY_FIELDS].sort()
      );
    });

    it("counts the heap as the record is written, with no probe between", async () => {
      const { state, sources } = fakeSources();
      const memory = await createWorkTracker(sources).track(
        async (window) => {
          state.heapUsed = 700;
          return window.memory();
        },
        { memory: true }
      );
      expect(memory).toEqual({
        heapUsedStartBytes: 50,
        heapUsedPeakBytes: 700,
        // A read that set no new high: a real 0, not an unread one.
        rssPeakGrowthBytes: 0
      });
    });

    it("does not give a later unit a peak from before it opened", async () => {
      const { state, sources, tick } = fakeSources();
      const tracker = createWorkTracker(sources);
      const first = openWork(tracker);
      state.heapUsed = 900;
      tick(LOOP_DELAY_PROBE_MS);
      state.heapUsed = 100;
      const memory = await tracker.track(async (window) => window.memory(), {
        memory: true
      });
      expect(memory.heapUsedPeakBytes).toBe(100);
      first.finish();
      await first.done;
    });

    it.each([
      ["read as zero", () => 0],
      ["are not numbers", () => Number.NaN],
      [
        "throw",
        () => {
          throw new Error("unreadable");
        }
      ]
    ])("leaves the fields off when the readings %s", async (_name, read) => {
      const { sources, tick } = fakeSources();
      const tracker = createWorkTracker({
        ...sources,
        heapUsedBytes: read,
        maxRssKilobytes: read
      });
      const memory = await tracker.track(
        async (window) => {
          tick(LOOP_DELAY_PROBE_MS);
          return window.memory();
        },
        { memory: true }
      );
      expect(memory).toEqual({});
    });

    it("reads no memory for work that did not ask", async () => {
      const { sources, tick } = fakeSources();
      const heapUsedBytes = vi.fn(() => 50);
      const maxRssKilobytes = vi.fn(() => 100);
      const tracker = createWorkTracker({
        ...sources,
        heapUsedBytes,
        maxRssKilobytes
      });
      const memory = await tracker.track(async (window) => {
        tick(LOOP_DELAY_PROBE_MS);
        return window.memory();
      });
      expect(memory).toEqual({});
      expect(heapUsedBytes).not.toHaveBeenCalled();
      expect(maxRssKilobytes).not.toHaveBeenCalled();
    });
  });

  it("measures this process with the default sources", async () => {
    const usage = await createWorkTracker(defaultWorkUsageSources()).track(
      async (window) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return window.usage();
      }
    );
    expect(usage.eventLoopUtilization).toBeGreaterThanOrEqual(0);
    expect(usage.eventLoopUtilization).toBeLessThanOrEqual(1);
    expect(usage.cpuUserMs).toBeGreaterThanOrEqual(0);
  });

  it("measures this process's memory with the default sources", async () => {
    const memory = await createWorkTracker(defaultWorkUsageSources()).track(
      async (window) => window.memory(),
      { memory: true }
    );
    expect(memory.heapUsedStartBytes).toBeGreaterThan(0);
    expect(memory.heapUsedPeakBytes).toBeGreaterThanOrEqual(
      memory.heapUsedStartBytes!
    );
    expect(memory.rssPeakGrowthBytes).toBeGreaterThanOrEqual(0);
  });
});
