import { expect, it, vi } from "vitest";

import { createReadinessReporter } from "./readiness";

function reporter() {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const clock = { ms: 0 };
  return {
    logger,
    clock,
    report: createReadinessReporter(logger, () => clock.ms)
  };
}

it("logs nothing while the web stays ready (#865)", () => {
  // Break caught: a per-probe record would write one line every few seconds
  // for the life of the web.
  const { logger, report } = reporter();

  report({ ready: true });
  report({ ready: true });

  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});

it("logs a failing check once, by class only, however many probes fail (#865)", () => {
  // Break caught: a database down through a 60 s health check would write
  // the same failure on every probe.
  const { logger, report } = reporter();
  const error = Object.assign(
    new Error("connect postgresql://Fakename:secret@db"),
    { code: "57P03" }
  );

  report({ ready: true });
  report({ ready: false, error });
  report({ ready: false, error });
  report({ ready: false, error: new TypeError("other") });

  expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
    event: "readiness_check_failed",
    errorName: "Error",
    errorCode: "57P03"
  });
  expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
    /Fakename|postgresql:/
  );
  expect(logger.info).not.toHaveBeenCalled();
});

it("logs a recovery with how long readiness was lost and how many probes failed (#865)", () => {
  // Break caught: logging only the failure leaves no record of when, or
  // whether, the web came back.
  const { logger, clock, report } = reporter();

  clock.ms = 1_000;
  report({ ready: false, error: new Error("down") });
  clock.ms = 4_000;
  report({ ready: false, error: new Error("down") });
  clock.ms = 7_500;
  report({ ready: true });
  report({ ready: true });

  expect(logger.info).toHaveBeenCalledExactlyOnceWith({
    event: "readiness_changed",
    status: "ready",
    durationMs: 6_500,
    count: 2
  });
});

it("logs a not-ready answer as a state change, not a failure (#865)", () => {
  // Break caught: a check that answered "not ready" without throwing has no
  // error to name, and is a state rather than a failure.
  const { logger, report } = reporter();

  report({ ready: false });
  report({ ready: false });

  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenCalledExactlyOnceWith({
    event: "readiness_changed",
    status: "not_ready"
  });
});

it("logs each separate outage (#865)", () => {
  // Break caught: a reporter that latched after its first record would miss
  // the second outage.
  const { logger, report } = reporter();

  report({ ready: false, error: new Error("down") });
  report({ ready: true });
  report({ ready: false, error: new Error("down") });

  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledOnce();
});
