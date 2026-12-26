import { describe, expect, it } from "vitest";

import {
  createBlizzardClient,
  createFingerprintParserPool
} from "@slashwho/blizzard";

import { fingerprintReadParts } from "./fingerprint-read-parts";
import { createMeasurementScope } from "./measurement";

function harness() {
  const clock = { now: 0 };
  const monotonic = () => clock.now;
  const scope = createMeasurementScope(monotonic);
  return {
    clock,
    scope,
    read: () => fingerprintReadParts(scope, monotonic)
  };
}

describe("fingerprintReadParts (#718)", () => {
  it("charges each stage of a read to its own part", () => {
    const { clock, scope, read } = harness();
    const parts = read();
    clock.now = 5;
    parts.sent();
    clock.now = 105;
    parts.received();
    clock.now = 135;
    parts.parsing();
    parts.queued(3);
    clock.now = 147;
    parts.settled();
    clock.now = 900;
    parts.settled();
    expect(scope.totals()).toEqual({
      blizzardFingerprintRequests: 1,
      blizzardFingerprintResponseMs: 100,
      blizzardFingerprintBodyMs: 30,
      blizzardFingerprintParses: 1,
      blizzardFingerprintParseMs: 12,
      blizzardFingerprintMaxPendingParses: 3
    });
  });

  it("leaves out the parts a read never reached", () => {
    // Break caught: a cycle of refused reads recording a 0 ms body.
    const { clock, scope, read } = harness();
    const parts = read();
    parts.sent();
    clock.now = 40;
    parts.settled();
    expect(scope.totals()).toEqual({
      blizzardFingerprintRequests: 1,
      blizzardFingerprintResponseMs: 40
    });
  });

  it("records nothing for a read that was never sent", () => {
    const { scope, read } = harness();
    read().settled();
    expect(scope.totals()).toEqual({});
  });

  it("ignores a body that arrives after its read was given up on", () => {
    const { clock, scope, read } = harness();
    const parts = read();
    parts.sent();
    clock.now = 10;
    parts.received();
    clock.now = 25;
    parts.settled();
    clock.now = 500;
    parts.parsing();
    parts.queued(9);
    expect(scope.totals()).toEqual({
      blizzardFingerprintRequests: 1,
      blizzardFingerprintResponseMs: 10,
      blizzardFingerprintBodyMs: 15
    });
  });

  it("adds up reads in flight together and keeps the deepest queue", () => {
    const { clock, scope, read } = harness();
    const reads = [read(), read(), read()];
    for (const parts of reads) parts.sent();
    clock.now = 100;
    for (const parts of reads) parts.received();
    clock.now = 120;
    reads.forEach((parts, index) => {
      parts.parsing();
      parts.queued(index + 1);
    });
    for (const parts of reads) {
      clock.now += 10;
      parts.settled();
    }
    expect(scope.totals()).toEqual({
      blizzardFingerprintRequests: 3,
      blizzardFingerprintResponseMs: 300,
      blizzardFingerprintBodyMs: 60,
      blizzardFingerprintParses: 3,
      // Each waits for those ahead of it: 10, 20 and 30 ms.
      blizzardFingerprintParseMs: 60,
      blizzardFingerprintMaxPendingParses: 3
    });
  });

  it("times a parse that fell back to the main thread as a parse", async () => {
    // Break caught: the fallback parses before `parse` returns, so timing from
    // its return would charge the parse to the body.
    const clock = { now: 0 };
    const scope = createMeasurementScope(() => clock.now);
    const pool = createFingerprintParserPool(1, {
      createWorker: () => {
        // The last step before the fallback's own parse.
        clock.now += 8;
        throw new Error("ERR_WORKER_INIT_FAILED");
      }
    });
    const client = createBlizzardClient({
      fetch: async (input) =>
        new URL(String(input)).pathname === "/token"
          ? Response.json({ access_token: "t", expires_in: 86_400 })
          : Response.json({ achievements: [] }),
      clientId: "id",
      clientSecret: "secret",
      fingerprintParser: pool
    });
    await client.getAchievementFingerprint(
      { region: "eu", realm: "silvermoon", name: "sentinel" },
      undefined,
      undefined,
      undefined,
      fingerprintReadParts(scope, () => clock.now)
    );
    await pool.close();
    expect(scope.totals()).toEqual({
      blizzardFingerprintRequests: 1,
      blizzardFingerprintResponseMs: 0,
      blizzardFingerprintBodyMs: 0,
      blizzardFingerprintParses: 1,
      blizzardFingerprintParseMs: 8,
      // No thread was handed one.
      blizzardFingerprintMaxPendingParses: 0
    });
  });
});
