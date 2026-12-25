import type { UpstreamFailureEvent } from "@slashwho/upstream-http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createMeasurementScope, type MeasurementScope } from "./measurement";
import {
  attributeThrottlesTo,
  bindThrottleScope,
  DB_POOL_WAIT_FIELDS,
  FAILURE_LINE_INTERVAL_MS,
  FAILURE_LINES_PER_UNIT,
  failureFields,
  failureReporter,
  recordDatabasePoolCheckout,
  recordUpstreamTimeout,
  recordVisitorTokenUse,
  throttleFields,
  throttleReporter,
  timeoutCounter,
  timeoutFields,
  upstreamThrottleRecord,
  VISITOR_TOKEN_FIELDS,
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

describe("visitor token use (#857)", () => {
  it("counts each request's own part in a shared exchange", async () => {
    const [mine, theirs] = [
      createMeasurementScope(() => 0),
      createMeasurementScope(() => 0)
    ];
    await Promise.all([
      asUnit({ correlationId: "mine" }, mine, async () => {
        recordVisitorTokenUse("exchange");
        recordVisitorTokenUse("reuse");
      }),
      asUnit({ correlationId: "theirs" }, theirs, async () => {
        recordVisitorTokenUse("reuse");
      })
    ]);
    expect(mine.totals()).toEqual({
      [VISITOR_TOKEN_FIELDS.exchange]: 1,
      [VISITOR_TOKEN_FIELDS.reuse]: 1
    });
    expect(theirs.totals()).toEqual({ [VISITOR_TOKEN_FIELDS.reuse]: 1 });
    expect(() => recordVisitorTokenUse("reuse")).not.toThrow();
  });
});

describe("upstream failures (#895)", () => {
  afterEach(() => vi.useRealTimers());

  const outage = (): UpstreamFailureEvent => ({
    callKind: "achievements",
    failureKind: "http_status",
    status: 503
  });
  const recorder = () => ({ info: vi.fn(), warn: vi.fn() });

  it("logs a repeated failure once per unit and counts every request", async () => {
    // Break caught: an outage fails hundreds of requests in one run, and a
    // line for each would bury the log it is meant to explain.
    const logger = recorder();
    const report = failureReporter(logger, "blizzard");
    const scope = createMeasurementScope(() => 0);
    await asUnit({ runId: "run-1" }, scope, async () => {
      for (let index = 0; index < 300; index += 1) report(outage());
      report({ callKind: "achievements", failureKind: "timeout" });
    });
    expect(scope.totals()).toEqual({
      blizzardFailedCalls: 301,
      blizzardFailedHttpCalls: 300
    });
    expect(logger.warn.mock.calls).toEqual([
      [
        {
          event: "upstream_failure",
          provider: "blizzard",
          keySource: "own",
          callKind: "achievements",
          failureKind: "http_status",
          status: 503,
          graphqlCode: null,
          runId: "run-1"
        }
      ],
      [expect.objectContaining({ failureKind: "timeout", status: null })]
    ]);
  });

  it("caps the distinct lines of one unit without capping the count", async () => {
    const logger = recorder();
    const report = failureReporter(logger, "raiderio");
    const scope = createMeasurementScope(() => 0);
    await asUnit({ runId: "run-1" }, scope, async () => {
      for (let status = 500; status < 550; status += 1)
        report({ callKind: "character", failureKind: "http_status", status });
    });
    expect(logger.warn).toHaveBeenCalledTimes(FAILURE_LINES_PER_UNIT);
    expect(scope.totals()).toMatchObject({ raiderIoFailedCalls: 50 });
  });

  it("counts a shared token failure once in each unit waiting on it", async () => {
    // Break caught: counting per waiting read would make one failed token
    // request with many reads behind it look like many failures.
    const logger = recorder();
    const report = failureReporter(logger, "blizzard");
    const shared: UpstreamFailureEvent = {
      callKind: "token",
      failureKind: "network"
    };
    const first = createMeasurementScope(() => 0);
    const second = createMeasurementScope(() => 0);
    await asUnit({ runId: "first" }, first, async () => {
      for (let index = 0; index < 20; index += 1) report(shared);
    });
    await asUnit({ correlationId: "second" }, second, async () =>
      report(shared)
    );
    for (const scope of [first, second])
      expect(scope.totals()).toEqual({
        blizzardFailedCalls: 1,
        blizzardFailedNetworkCalls: 1
      });
    expect(logger.warn.mock.calls.map(([line]) => line)).toEqual([
      expect.objectContaining({ runId: "first" }),
      expect.objectContaining({ correlationId: "second" })
    ]);
  });

  it("limits a repeated failure outside any unit by time, and says how many it held back", () => {
    vi.useFakeTimers();
    const logger = recorder();
    const report = failureReporter(logger, "warcraftlogs");
    for (let index = 0; index < 5; index += 1) report(outage());
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({ suppressed: 0 })
    );
    vi.advanceTimersByTime(FAILURE_LINE_INTERVAL_MS);
    report(outage());
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({ suppressed: 4 })
    );
  });

  it("says a visitor's key was refused, at info, apart from ours", async () => {
    const logger = recorder();
    const refused = (): UpstreamFailureEvent => ({
      callKind: "token",
      failureKind: "auth_rejected",
      status: 401
    });
    await asUnit(
      { correlationId: "c" },
      createMeasurementScope(() => 0),
      async () => {
        failureReporter(logger, "warcraftlogs", "visitor")(refused());
        failureReporter(logger, "warcraftlogs")(refused());
        failureReporter(logger, "warcraftlogs", "visitor")(outage());
      }
    );
    expect(logger.info.mock.calls).toEqual([
      [
        expect.objectContaining({
          keySource: "visitor",
          failureKind: "auth_rejected"
        })
      ]
    ]);
    expect(logger.warn.mock.calls).toEqual([
      [
        expect.objectContaining({
          keySource: "own",
          failureKind: "auth_rejected"
        })
      ],
      [expect.objectContaining({ keySource: "visitor", status: 503 })]
    ]);
  });

  it("lists every field it can write, and counts without a logger", async () => {
    const scope = createMeasurementScope(() => 0);
    await asUnit({ runId: "run" }, scope, async () => {
      for (const provider of ["raiderio", "blizzard", "warcraftlogs"] as const)
        for (const failureKind of [
          "network",
          "timeout",
          "auth_rejected",
          "http_status",
          "malformed_body",
          "unexpected_shape",
          ...(provider === "warcraftlogs" ? (["graphql_error"] as const) : [])
        ] as const)
          failureReporter(
            undefined,
            provider
          )({
            callKind: "token",
            failureKind
          });
    });
    expect(Object.keys(scope.totals()).sort()).toEqual(
      [...failureFields].sort()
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
