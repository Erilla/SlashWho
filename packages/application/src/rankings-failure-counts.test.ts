import type {
  MythicBossRankingsResult,
  RankingsFailureCode
} from "@slashwho/raiderio";
import { describe, expect, it } from "vitest";

import { createMeasurementScope } from "./measurement";
import {
  RANKINGS_FAILURE_CLASS_FIELDS,
  RANKINGS_FAILURE_TOTAL_FIELD,
  countRankingsLimitation,
  countThrownRankingsLookup,
  rankingsFailureCounts
} from "./rankings-failure-counts";

type Limitation = Extract<MythicBossRankingsResult, { kind: "limitation" }>;

const classSum = (totals: Readonly<Record<string, unknown>>) =>
  RANKINGS_FAILURE_CLASS_FIELDS.reduce((sum, field) => {
    const value = totals[field];
    return sum + (typeof value === "number" ? value : 0);
  }, 0);

describe("rankings failure counts (#892)", () => {
  const codes: readonly RankingsFailureCode[] = [
    "not_found",
    "http_4xx",
    "http_5xx",
    "timeout",
    "network",
    "schema",
    "throttled",
    "private"
  ];

  it("gives every closed failure code its own class field", () => {
    const fields = codes.map((failureCode) => {
      const scope = createMeasurementScope();
      countRankingsLimitation(scope, {
        kind: "limitation",
        code: "unavailable",
        failureCode
      });
      return Object.keys(scope.totals()).filter(
        (key) => key !== RANKINGS_FAILURE_TOTAL_FIELD
      );
    });
    expect(fields.map((keys) => keys.length)).toEqual(codes.map(() => 1));
    expect(new Set(fields.flat()).size).toBe(codes.length);
  });

  it("counts a thrown timeout as timeout and any other throw as thrown only", () => {
    const timeout = createMeasurementScope();
    countThrownRankingsLookup(
      timeout,
      new DOMException("PRIVATE_BODY", "TimeoutError")
    );
    expect(timeout.totals()).toEqual({
      raiderIoRankingsFailures: 1,
      raiderIoRankingsFailureTimeout: 1
    });
    const other = createMeasurementScope();
    countThrownRankingsLookup(other, new Error("evidence_cache_capacity"));
    expect(other.totals()).toEqual({
      raiderIoRankingsFailures: 1,
      raiderIoRankingsFailureThrown: 1
    });
  });

  it("partitions the total: the class counts always sum to it", () => {
    const scope = createMeasurementScope();
    const limitations: Limitation[] = [
      ...codes.map((failureCode) => ({
        kind: "limitation" as const,
        code: "unavailable" as const,
        failureCode
      })),
      // No closed code at all, as an older gateway result would carry.
      { kind: "limitation", code: "private" },
      { kind: "limitation", code: "request_cap" }
    ];
    for (const limitation of limitations)
      countRankingsLimitation(scope, limitation);
    countThrownRankingsLookup(scope, new Error("boom"));
    countThrownRankingsLookup(scope, "not even an error");
    countThrownRankingsLookup(
      scope,
      new DOMException("timed out", "TimeoutError")
    );
    const totals = scope.totals();
    expect(totals[RANKINGS_FAILURE_TOTAL_FIELD]).toBe(limitations.length + 3);
    expect(classSum(totals)).toBe(totals[RANKINGS_FAILURE_TOTAL_FIELD]);
  });

  it("keeps the thrown error's message out of the totals", () => {
    const scope = createMeasurementScope();
    countThrownRankingsLookup(
      scope,
      new Error("https://raider.io/PRIVATE_GUILD PRIVATE_BODY")
    );
    expect(JSON.stringify(scope.totals())).not.toMatch(/PRIVATE_|https:/);
  });
});

describe("rankingsFailureCounts (#892)", () => {
  it("reads every class off a scope's totals, zero where none was counted", () => {
    const scope = createMeasurementScope();
    countRankingsLimitation(scope, {
      kind: "limitation",
      code: "unavailable",
      failureCode: "http_5xx"
    });
    countThrownRankingsLookup(scope, new Error("boom"));
    const counts = rankingsFailureCounts(scope.totals());
    expect(counts).toEqual({
      total: 2,
      notFound: 0,
      http4xx: 0,
      http5xx: 1,
      timeout: 0,
      network: 0,
      schema: 0,
      throttled: 0,
      private: 0,
      thrown: 1
    });
    const { total, ...classes } = counts;
    expect(Object.values(classes).reduce((a, b) => a + b, 0)).toBe(total);
  });
});
