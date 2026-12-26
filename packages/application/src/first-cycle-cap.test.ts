import { describe, expect, it } from "vitest";

import { setupRequestBound } from "./blizzard-fingerprint-adapter";
import { firstCycleRequestCap } from "./first-cycle-cap";
import { PREPAID_BLOCK_SIZE } from "./prepaid-requests";

describe("firstCycleRequestCap", () => {
  it("leaves at least one block for candidates, or uses the full cap", () => {
    // Break caught: a cap spent on setup stores no cursor, which ends the
    // chain with the roster unread.
    for (let guilds = 0; guilds <= 60; guilds += 1) {
      const cap = firstCycleRequestCap(
        { requestCap: 300, firstCycleRequestCap: 50 },
        guilds
      );
      expect([50, 300]).toContain(cap);
      if (cap === 50)
        expect(cap - setupRequestBound(guilds)).toBeGreaterThanOrEqual(
          PREPAID_BLOCK_SIZE
        );
    }
  });

  it("never exceeds the sweep cap, and is that cap when none is set", () => {
    expect(firstCycleRequestCap({ requestCap: 300 }, 0)).toBe(300);
    expect(
      firstCycleRequestCap({ requestCap: 40, firstCycleRequestCap: 50 }, 0)
    ).toBe(40);
  });
});
