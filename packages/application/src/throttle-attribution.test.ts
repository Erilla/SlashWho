import { describe, expect, it, vi } from "vitest";

import { createMeasurementScope, type MeasurementScope } from "./measurement";
import {
  attributeThrottlesTo,
  bindThrottleScope,
  DB_POOL_WAIT_FIELDS,
  recordDatabasePoolCheckout,
  recordUpstreamTimeout,
  throttleFields,
  throttleReporter,
  timeoutCounter,
  timeoutFields,
  upstreamThrottleRecord,
  type ThrottleUnit
} from "./throttle-attribution";

/** Opens `unit` and binds `scope` to it, as a dispatcher and handler do. */
function asUnit<T>(
  unit: ThrottleUnit,
  scope: MeasurementScope,
  work: () => Promise<T>
): Promise<T> {
  return attributeThrottlesTo(unit, async () => {
    bindThrottleScope(scope);
    return work();
  });
}

describe("throttle attribution", () => {
  it("counts a throttle on the enclosing unit and names it on the line", async () => {
    const scope = createMeasurementScope(() => 0);

    const line = await asUnit({ runId: "run-1" }, scope, async () => {
      upstreamThrottleRecord("warcraftlogs", { retryAfterMs: 2_000 });
      return upstreamThrottleRecord("warcraftlogs", { retryAfterMs: 500 });
    });

    expect(scope.totals()).toEqual({
      warcraftLogsThrottles: 2,
      warcraftLogsRetryAfterMaxMs: 2_000
    });
    expect(line).toEqual({
      event: "upstream_throttle",
      provider: "warcraftlogs",
      retryAfterMs: 500,
      runId: "run-1"
    });
  });

  it("counts a throttle without Retry-After but records no delay", async () => {
    const scope = createMeasurementScope(() => 0);

    await asUnit({ correlationId: "c-1" }, scope, async () => {
      upstreamThrottleRecord("raiderio", { retryAfterMs: undefined });
    });

    expect(scope.totals()).toEqual({ raiderIoThrottles: 1 });
  });

  it("keeps concurrent units apart", async () => {
    // Break caught: a process-wide "current scope" would charge both
    // throttles to whichever unit bound last.
    const first = createMeasurementScope(() => 0);
    const second = createMeasurementScope(() => 0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const firstRun = asUnit({ correlationId: "first" }, first, async () => {
      await gate;
      return upstreamThrottleRecord("blizzard", { retryAfterMs: 100 });
    });
    const secondRun = asUnit({ correlationId: "second" }, second, async () =>
      upstreamThrottleRecord("raiderio", { retryAfterMs: 300 })
    );
    release();

    expect(await firstRun).toMatchObject({ correlationId: "first" });
    expect(await secondRun).toMatchObject({ correlationId: "second" });
    expect(first.totals()).toEqual({
      blizzardThrottles: 1,
      blizzardRetryAfterMaxMs: 100
    });
    expect(second.totals()).toEqual({
      raiderIoThrottles: 1,
      raiderIoRetryAfterMaxMs: 300
    });
  });

  it("attributes to the innermost unit", async () => {
    const outer = createMeasurementScope(() => 0);
    const inner = createMeasurementScope(() => 0);

    await asUnit({ correlationId: "outer" }, outer, () =>
      asUnit({ runId: "inner" }, inner, async () => {
        upstreamThrottleRecord("blizzard", { retryAfterMs: undefined });
      })
    );

    expect(outer.totals()).toEqual({});
    expect(inner.totals()).toEqual({ blizzardThrottles: 1 });
  });

  it("names a unit that has not bound a scope yet, counting nothing", async () => {
    // A throttle can arrive between the dispatcher opening the unit and the
    // handler creating its scope; the line must still say whose it was.
    const line = await attributeThrottlesTo({ runId: "run-2" }, async () =>
      upstreamThrottleRecord("blizzard", { retryAfterMs: 1_000 })
    );

    expect(line).toMatchObject({ runId: "run-2" });
  });

  it("ignores a bind outside any unit", async () => {
    const scope = createMeasurementScope(() => 0);

    bindThrottleScope(scope);
    upstreamThrottleRecord("blizzard", { retryAfterMs: 1_000 });

    expect(scope.totals()).toEqual({});
  });

  it("still produces a line, without an id, outside any unit", () => {
    expect(upstreamThrottleRecord("blizzard", { retryAfterMs: 1_000 })).toEqual(
      {
        event: "upstream_throttle",
        provider: "blizzard",
        retryAfterMs: 1_000
      }
    );
  });

  it("lists every field it can write", async () => {
    const scope = createMeasurementScope(() => 0);
    await asUnit({ runId: "run" }, scope, async () => {
      for (const provider of [
        "raiderio",
        "blizzard",
        "warcraftlogs"
      ] as const) {
        upstreamThrottleRecord(provider, { retryAfterMs: 1 });
      }
    });

    expect(Object.keys(scope.totals()).sort()).toEqual(
      [...throttleFields].sort()
    );
  });
});

describe("upstream timeout counts (#893)", () => {
  it("counts each provider's timeouts on the enclosing unit, and only there", async () => {
    // Break caught: the clients are process-wide singletons, so a count kept
    // on the client would mix every request's timeouts together.
    const mine = createMeasurementScope(() => 0);
    const theirs = createMeasurementScope(() => 0);

    await Promise.all([
      asUnit({ correlationId: "mine" }, mine, async () => {
        timeoutCounter("blizzard")();
        recordUpstreamTimeout("warcraftlogs");
        recordUpstreamTimeout("warcraftlogs");
      }),
      asUnit({ correlationId: "theirs" }, theirs, async () => {
        timeoutCounter("warcraftlogs")();
      })
    ]);

    expect(mine.totals()).toEqual({
      blizzardTimeoutCalls: 1,
      warcraftLogsTimeoutCalls: 2
    });
    expect(theirs.totals()).toEqual({ warcraftLogsTimeoutCalls: 1 });
    expect(() => recordUpstreamTimeout("blizzard")).not.toThrow();
  });

  it("lists every field it can write", async () => {
    const scope = createMeasurementScope(() => 0);
    await asUnit({ runId: "run" }, scope, async () => {
      recordUpstreamTimeout("blizzard");
      recordUpstreamTimeout("warcraftlogs");
    });

    expect(Object.keys(scope.totals()).sort()).toEqual(
      [...timeoutFields].sort()
    );
  });
});

describe("database pool checkout wait (#879)", () => {
  it("records each checkout's wait, and the queue it found, on the enclosing unit only", async () => {
    // Break caught: the pool is a process-wide singleton, so a wait kept on
    // the pool would mix every request's queueing together, and a wait
    // folded into dbMs could not be told from statement time.
    const mine = createMeasurementScope(() => 0);
    const theirs = createMeasurementScope(() => 0);
    await Promise.all([
      asUnit({ correlationId: "mine" }, mine, async () => {
        recordDatabasePoolCheckout({
          waitMs: 0.4,
          waitingCount: 0,
          totalCount: 3
        });
        recordDatabasePoolCheckout({
          waitMs: 120.6,
          waitingCount: 4,
          totalCount: 12
        });
        recordDatabasePoolCheckout({
          waitMs: 30,
          waitingCount: 1,
          totalCount: 12
        });
      }),
      asUnit({ correlationId: "theirs" }, theirs, async () => {
        recordDatabasePoolCheckout({
          waitMs: 0,
          waitingCount: 0,
          totalCount: 1
        });
      })
    ]);

    expect(mine.totals()).toEqual({
      dbPoolWaitMs: 151,
      dbPoolWaitMaxMs: 121,
      dbPoolWaitCalls: 3,
      dbPoolWaitingPeak: 4,
      dbPoolTotalPeak: 12
    });
    // An idle checkout is a measured zero, not a missing value.
    expect(theirs.totals()).toEqual({
      dbPoolWaitMs: 0,
      dbPoolWaitMaxMs: 0,
      dbPoolWaitCalls: 1,
      dbPoolWaitingPeak: 0,
      dbPoolTotalPeak: 1
    });
    expect(() =>
      recordDatabasePoolCheckout({ waitMs: 1, waitingCount: 0, totalCount: 1 })
    ).not.toThrow();
  });

  it("sums every checkout's wait in a shared scope, where timed buckets are split", async () => {
    // Break caught: in an `overlapping: "shared"` scope dbMs is a share of
    // wall time, so a wait charged through `time` would be split as well
    // and no longer be the time each checkout actually waited.
    let now = 0;
    const scope = createMeasurementScope(() => now, {
      overlapping: "shared"
    });
    await asUnit({ runId: "run" }, scope, async () => {
      await Promise.all([
        scope.time("db", async () => {
          recordDatabasePoolCheckout({
            waitMs: 80,
            waitingCount: 1,
            totalCount: 1
          });
          now = 100;
        }),
        scope.time("db", async () => {
          recordDatabasePoolCheckout({
            waitMs: 80,
            waitingCount: 1,
            totalCount: 1
          });
        })
      ]);
    });
    expect(scope.totals()).toMatchObject({
      dbPoolWaitMs: 160,
      dbPoolWaitCalls: 2
    });
  });

  it("lists every field it can write", async () => {
    const scope = createMeasurementScope(() => 0);
    await asUnit({ runId: "run" }, scope, async () => {
      recordDatabasePoolCheckout({ waitMs: 1, waitingCount: 1, totalCount: 1 });
    });
    expect(Object.keys(scope.totals()).sort()).toEqual(
      [...DB_POOL_WAIT_FIELDS].sort()
    );
  });
});

describe("throttleReporter", () => {
  it("logs each throttle as its record and counts it on the unit", async () => {
    const records: Record<string, unknown>[] = [];
    const report = throttleReporter(
      { info: (record) => records.push(record) },
      "blizzard"
    );
    const scope = createMeasurementScope(() => 0);

    await asUnit({ runId: "run-1" }, scope, async () => {
      report({ retryAfterMs: 250 });
    });

    expect(records).toEqual([
      {
        event: "upstream_throttle",
        provider: "blizzard",
        retryAfterMs: 250,
        runId: "run-1"
      }
    ]);
    expect(scope.totals()).toEqual({
      blizzardThrottles: 1,
      blizzardRetryAfterMaxMs: 250
    });
  });

  it("still counts the throttle when there is no logger", async () => {
    const report = throttleReporter(undefined, "raiderio");
    const scope = createMeasurementScope(() => 0);

    await asUnit({ runId: "run-1" }, scope, async () => {
      report({ retryAfterMs: undefined });
    });

    expect(scope.totals()).toEqual({ raiderIoThrottles: 1 });
  });
});

describe("attribution across copies of this module (#819)", () => {
  it("counts on a scope bound through another copy, as the proxy and routes share one container", async () => {
    // Break caught: a per-copy store left a pool or client built by the
    // proxy's copy reading a store the routes' requests never open.
    vi.resetModules();
    const routes = await import("./throttle-attribution");
    vi.resetModules();
    const proxy = await import("./throttle-attribution");
    expect(routes.recordDatabasePoolExhaustion).not.toBe(
      proxy.recordDatabasePoolExhaustion
    );
    const scope = createMeasurementScope(() => 0);
    await routes.attributeThrottlesTo({ correlationId: "c1" }, async () => {
      routes.bindThrottleScope(scope);
      proxy.recordDatabasePoolExhaustion();
      proxy.recordDatabasePoolCheckout({
        waitMs: 7,
        waitingCount: 2,
        totalCount: 12
      });
      proxy.recordThrottle("raiderio", 1_000);
    });
    expect(scope.totals()).toMatchObject({
      dbPoolExhausted: 1,
      dbPoolWaitMs: 7,
      dbPoolWaitCalls: 1,
      raiderIoThrottles: 1
    });
  });
});
