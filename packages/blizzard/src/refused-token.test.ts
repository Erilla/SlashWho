import {
  REFUSED_TOKEN_INTERVAL_MS,
  type UpstreamFailureEvent
} from "@slashwho/upstream-http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBlizzardClient, type RequestLimits } from "./index";

const keys = ["a", "b", "c", "d"].map(
  (suffix) =>
    ({ region: "eu", realm: "silvermoon", name: `sentinel${suffix}` }) as const
);

/**
 * The service's own client, which lives as long as its process, against a
 * Blizzard that issues `t1`, `t2`, ... and answers a read as `answer` says.
 */
function shared(
  answer: (token: string) => number,
  requestLimits?: RequestLimits
) {
  const counts = { exchanges: 0, reads: 0 };
  const reads: string[] = [];
  const upstream = { tokenStatus: 200 };
  const events: UpstreamFailureEvent[] = [];
  const gateway = createBlizzardClient({
    fetch: async (input, init) => {
      if (new URL(String(input)).pathname === "/token") {
        counts.exchanges += 1;
        return upstream.tokenStatus === 200
          ? Response.json({
              access_token: `t${counts.exchanges}`,
              expires_in: 86_400
            })
          : new Response("", { status: upstream.tokenStatus });
      }
      counts.reads += 1;
      const token = new Headers(init?.headers).get("authorization")!.slice(7);
      reads.push(token);
      const status = answer(token);
      return status === 200
        ? Response.json({ achievements: [] })
        : new Response("", { status });
    },
    clientId: "id",
    clientSecret: "secret",
    onFailure: (event) => events.push(event),
    ...(requestLimits ? { requestLimits } : {})
  });
  return { gateway, counts, reads, events, upstream };
}

const refusal = { kind: "transient", status: 401 };

describe("a refused token in a shared Blizzard client (#1023)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("recovers without a restart, each time a token is withdrawn", async () => {
    let revoked = "";
    const { gateway, counts, events } = shared((token) =>
      token === revoked ? 401 : 200
    );
    await gateway.getCompletedAchievements(keys[0]!);
    for (const token of ["t1", "t2"]) {
      revoked = token;
      await expect(gateway.getCompletedAchievements(keys[0]!)).resolves.toEqual(
        []
      );
      vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS);
    }
    expect(counts).toEqual({ exchanges: 3, reads: 5 });
    expect(events).toEqual([]);
  });

  it("shares one replacement between calls refused together", async () => {
    let revoked = "";
    const { gateway, counts, reads } = shared((token) =>
      token === revoked ? 401 : 200
    );
    await gateway.getCompletedAchievements(keys[0]!);
    revoked = "t1";
    await Promise.all(keys.map((key) => gateway.getCompletedAchievements(key)));
    expect(counts.exchanges).toBe(2);
    expect(reads.slice(1).sort()).toEqual([
      ...Array.from({ length: 4 }, () => "t1"),
      ...Array.from({ length: 4 }, () => "t2")
    ]);
  });

  it("charges the retry and sends it through the limiter", async () => {
    // Break caught: a retry sent on the first attempt's charge or slot, which
    // the hourly budget and the per-second limit would never see.
    const { gateway, counts } = shared(
      (token) => (token === "t1" ? 401 : 200),
      {
        maxConcurrent: 1,
        maxPerSecond: 1
      }
    );
    const charge = vi.fn();
    let waits = 0;
    const read = gateway.getCompletedAchievements(
      keys[0]!,
      undefined,
      charge,
      (wait) => {
        waits += 1;
        return wait();
      }
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(counts.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read).resolves.toEqual([]);
    expect(counts.reads).toBe(2);
    expect(charge).toHaveBeenCalledTimes(2);
    expect(waits).toBe(2);
  });

  it("asks for a token once a minute however many calls are refused", async () => {
    const { gateway, counts, events } = shared(() => 401);
    for (let minute = 1; minute <= 3; minute += 1) {
      for (let round = 0; round < 5; round += 1) {
        for (const result of await Promise.allSettled(
          keys.map((key) => gateway.getCompletedAchievements(key))
        )) {
          expect(result).toMatchObject({ status: "rejected", reason: refusal });
        }
      }
      // The first token, then one replacement a minute.
      expect(counts.exchanges).toBe(1 + minute);
      vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS);
    }
    // One failure a call: a refusal that is retried is not reported.
    expect(events).toHaveLength(60);
    // Every call reads once, and only the four sharing a replacement twice.
    expect(counts.reads).toBe(60 + 3 * 4);
  });

  it("asks once a minute when the key itself is refused", async () => {
    // A rotated secret: the kept token and the exchange are both refused.
    let revoked = false;
    const { gateway, counts, upstream } = shared(() => (revoked ? 401 : 200));
    await gateway.getCompletedAchievements(keys[0]!);
    revoked = true;
    upstream.tokenStatus = 401;
    for (let minute = 1; minute <= 3; minute += 1) {
      for (const key of [...keys, ...keys]) {
        await expect(
          gateway.getCompletedAchievements(key)
        ).rejects.toMatchObject(refusal);
      }
      expect(counts.exchanges).toBe(1 + minute);
      vi.advanceTimersByTime(REFUSED_TOKEN_INTERVAL_MS);
    }
    revoked = false;
    upstream.tokenStatus = 200;
    await expect(gateway.getCompletedAchievements(keys[0]!)).resolves.toEqual(
      []
    );
    expect(counts.exchanges).toBe(5);
  });

  it.each([403, 404, 429, 500, 503])(
    "leaves a %i as it was: no new token and no retry",
    async (status) => {
      const { gateway, counts } = shared(() => status);
      await expect(
        gateway.getCompletedAchievements(keys[0]!)
      ).rejects.toMatchObject({
        kind: status === 404 ? "not_found" : "transient"
      });
      expect(counts).toEqual({ exchanges: 1, reads: 1 });
    }
  );

  it("reports the refusal when the budget has no room for the retry", async () => {
    // Break caught: a sweep on a revoked key reading as one that ran out of
    // budget, which publishes, rather than as the failure it is.
    const { gateway, counts, events } = shared(() => 401);
    let charged = 0;
    await expect(
      gateway.getCompletedAchievements(keys[0]!, undefined, () => {
        charged += 1;
        if (charged > 1) {
          throw Object.assign(new Error("fingerprint_cap_reached"), {
            kind: "fingerprint_cap_reached"
          });
        }
      })
    ).rejects.toMatchObject(refusal);
    expect(counts.reads).toBe(1);
    expect(events).toHaveLength(1);
  });

  it("does not hide any other failure to charge the retry", async () => {
    const { gateway } = shared(() => 401);
    const lost = new Error("charge_lost");
    let charged = 0;
    await expect(
      gateway.getCompletedAchievements(keys[0]!, undefined, () => {
        charged += 1;
        if (charged > 1) throw lost;
      })
    ).rejects.toBe(lost);
  });

  it("names no token or secret in what it throws or reports", async () => {
    const { gateway, events } = shared(() => 401);
    const error = await gateway
      .getCompletedAchievements(keys[0]!)
      .catch((thrown: unknown) => thrown);
    const shown = `${String(error)}${JSON.stringify([error, events])}`;
    expect(shown).not.toMatch(/\bt[12]\b|secret/);
  });
});
