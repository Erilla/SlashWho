import { describe, expect, it, vi } from "vitest";

import { deferralFailureLog } from "./applicant-deferrals";

describe("deferralFailureLog (#872)", () => {
  it("writes each stage, reason and error code once a tick", () => {
    // Break caught: the tick runs every minute, so an outage would repeat the
    // same warning for every intent it touched.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const log = deferralFailureLog(logger);
    const pgError = (code: string) =>
      Object.assign(new Error("PRIVATE eu-silvermoon-rinn"), { code });

    log("drain", "queue_failed", pgError("57P03"));
    log("drain", "queue_failed", pgError("57P03"));
    log("drain", "queue_failed", pgError("40001"));
    log("drain", "error", pgError("57P03"));
    log("poll", "error", pgError("57P03"));

    expect(logger.warn.mock.calls.map(([record]) => record as unknown)).toEqual(
      [
        ["drain", "queue_failed", "57P03"],
        ["drain", "queue_failed", "40001"],
        ["drain", "error", "57P03"],
        ["poll", "error", "57P03"]
      ].map(([stage, reason, errorCode]) => ({
        event: "applicant_intent_deferred",
        stage,
        reason,
        errorName: "Error",
        errorCode
      }))
    );

    // The next tick starts over.
    deferralFailureLog(logger)("drain", "error", pgError("57P03"));
    expect(logger.warn).toHaveBeenCalledTimes(5);
  });
});
