import { describe, expect, it, vi } from "vitest";
import { bestEffort } from "./best-effort";
import { logFailure } from "./log-levels";
import { attributeThrottlesTo } from "./throttle-attribution";

// A message carrying everything a log must never hold: a BattleTag, a URL
// with a key in its query, and a character name.
const leakyMessage =
  "Fakename#1234 https://raider.io/api/v1/characters/profile?name=Fakename&access_key=sk_live_secret";

function recordingLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("logFailure", () => {
  it("joins a failure inside a web request to its http_request line (#861)", async () => {
    // Break caught: a swallowed read-path failure logged without the
    // request's correlationId cannot be tied to the response it degraded.
    const logger = recordingLogger();
    await attributeThrottlesTo({ correlationId: "corr-861" }, async () => {
      logFailure(logger, { event: "x_failed" }, new Error(leakyMessage));
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "x_failed",
      correlationId: "corr-861",
      errorName: "Error",
      errorCode: null
    });
  });

  it("keeps the request's correlationId on a failure logged from a deferred step", async () => {
    // Break caught: a failure logged from a callback the request scheduled
    // (a detached sweep, a pool or timer callback) could lose its request.
    const logger = recordingLogger();
    let detached: Promise<void> = Promise.resolve();
    await attributeThrottlesTo({ correlationId: "corr-861" }, async () => {
      detached = new Promise<void>((resolve) =>
        setTimeout(() => {
          logFailure(logger, { event: "timer_failed" }, new Error("boom"));
          setImmediate(() => {
            logFailure(logger, { event: "immediate_failed" }, new Error("x"));
            resolve();
          });
        }, 0)
      );
    });
    await detached;
    expect(logger.warn.mock.calls.map(([record]) => record)).toEqual([
      expect.objectContaining({
        event: "timer_failed",
        correlationId: "corr-861"
      }),
      expect.objectContaining({
        event: "immediate_failed",
        correlationId: "corr-861"
      })
    ]);
  });

  it("adds no correlationId outside a request or inside a worker run", async () => {
    const logger = recordingLogger();
    logFailure(logger, { event: "x_failed" }, new Error("boom"));
    await attributeThrottlesTo({ runId: "run-1" }, async () => {
      logFailure(logger, { event: "y_failed" }, new Error("boom"));
    });
    for (const [record] of logger.warn.mock.calls)
      expect(record).not.toHaveProperty("correlationId");
  });

  it("writes at warn with the error's class and code, never at info", () => {
    const logger = recordingLogger();
    logFailure(
      logger,
      { event: "queue_depth_failed", durationMs: 3 },
      new Error("discovery_run_not_found")
    );
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "queue_depth_failed",
      durationMs: 3,
      errorName: "Error",
      errorCode: "discovery_run_not_found"
    });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("never carries the message text", () => {
    const logger = recordingLogger();
    logFailure(logger, { event: "x_failed" }, new TypeError(leakyMessage));
    const written = JSON.stringify(logger.warn.mock.calls);
    expect(written).toContain('"errorName":"TypeError"');
    expect(written).not.toContain("Fakename");
    expect(written).not.toContain("raider.io");
    expect(written).not.toContain("sk_live");
  });

  it("tolerates no logger", () => {
    expect(() =>
      logFailure(undefined, { event: "x_failed" }, new Error())
    ).not.toThrow();
  });
});

describe("bestEffort", () => {
  it("hands the error to onFailure", async () => {
    const thrown = new Error("evidence_cache_capacity");
    const onFailure = vi.fn();
    await bestEffort(() => {
      throw thrown;
    }, onFailure);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(thrown);
  });

  it("does not call onFailure when the work succeeds", async () => {
    const onFailure = vi.fn();
    await bestEffort(async () => undefined, onFailure);
    expect(onFailure).not.toHaveBeenCalled();
  });
});
