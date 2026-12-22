import type { RateLimitRepository } from "@slashwho/database";
import { describe, expect, it } from "vitest";

import { applicationConfigSchema } from "./config";
import { createRateLimiter } from "./rate-limit";

const config = applicationConfigSchema.parse({
  BOT_API_KEY: "bot-secret-that-is-at-least-32-characters",
  RATE_LIMIT_HASH_SECRET: "rate-secret-that-is-at-least-32-characters"
});
const now = new Date("2026-08-04T12:00:00.000Z");

function fakeRepository(decision: { allowed: boolean; retryAt: Date | null }) {
  const calls: Parameters<RateLimitRepository["reserve"]>[] = [];
  const reads: Parameters<RateLimitRepository["reserveRead"]>[] = [];
  const checks: Parameters<RateLimitRepository["check"]>[] = [];
  const repository: RateLimitRepository = {
    async check(...args) {
      checks.push(args);
      return decision;
    },
    async reserve(...args) {
      calls.push(args);
      return decision;
    },
    async reserveRead(...args) {
      reads.push(args);
      return decision;
    },
    async cleanupExpired() {
      return 0;
    }
  };
  return { repository, calls, reads, checks };
}

describe("rate limiting policy", () => {
  it("uses independent bot and anonymous search allowances", () => {
    // Break caught: bot traffic could accidentally inherit the anonymous capacity.
    const { repository } = fakeRepository({ allowed: true, retryAt: null });
    const limiter = createRateLimiter({ repository, config, now: () => now });

    expect(
      limiter.searchReservation({ callerClass: "anonymous", bucketHash: "a" })
    ).toMatchObject({ bucketHash: "search:a", limit: 10 });
    expect(
      limiter.searchReservation({ callerClass: "bot", bucketHash: "b" })
    ).toMatchObject({ bucketHash: "search:b", limit: 60 });
  });

  it("reserves cached reads in a separate one-minute bucket", async () => {
    // Break caught: serving a cached result could consume scarce search-job allowance.
    const fake = fakeRepository({ allowed: true, retryAt: null });
    const limiter = createRateLimiter({
      repository: fake.repository,
      config,
      now: () => now
    });

    await expect(
      limiter.reservePublicRead({
        callerClass: "anonymous",
        bucketHash: "private-hmac"
      })
    ).resolves.toEqual({ allowed: true, retryAfterSeconds: null });
    expect(fake.reads).toEqual([
      ["read:private-hmac", 300, new Date("2026-08-04T12:01:00.000Z"), now]
    ]);
    // Break caught (#790): a read fell back to the five-round-trip charge.
    expect(fake.calls).toEqual([]);
  });

  it("limits tier searches per caller in their own hourly bucket", async () => {
    // A tier search spends the Warcraft Logs allowance, so it must not share
    // -- or be granted -- the public read allowance.
    const fake = fakeRepository({ allowed: true, retryAt: null });
    const limiter = createRateLimiter({
      repository: fake.repository,
      config,
      now: () => now
    });

    await expect(
      limiter.checkTierSearch({
        callerClass: "anonymous",
        bucketHash: "private-hmac"
      })
    ).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: null,
      charge: {
        callerBucketHash: "tier-search:private-hmac",
        limit: 6,
        expiresAt: new Date("2026-08-04T13:00:00.000Z")
      }
    });

    expect(fake.checks).toEqual([["tier-search:private-hmac", 6, now]]);
    // Break caught (#852): checking spent the slot, so a press that queued
    // nothing still cost one.
    expect(fake.calls).toEqual([]);
  });

  it("returns a whole-second Retry-After when a bucket is exhausted", async () => {
    // Break caught: clients could retry before the oldest active event expires.
    const fake = fakeRepository({
      allowed: false,
      retryAt: new Date("2026-08-04T12:00:01.001Z")
    });
    const limiter = createRateLimiter({
      repository: fake.repository,
      config,
      now: () => now
    });

    await expect(
      limiter.reservePublicRead({ callerClass: "bot", bucketHash: "bot-hmac" })
    ).resolves.toEqual({ allowed: false, retryAfterSeconds: 2 });
  });

  it.each([
    { callerClass: "anonymous" as const, limit: 2 },
    { callerClass: "bot" as const, limit: 7 }
  ])(
    "reserves connection mutations in their own hourly $callerClass bucket",
    async ({ callerClass, limit }) => {
      const fake = fakeRepository({ allowed: true, retryAt: null });
      const limiter = createRateLimiter({
        repository: fake.repository,
        config: {
          ...config,
          ANONYMOUS_SEARCHES_PER_HOUR: 2,
          BOT_SEARCHES_PER_HOUR: 7
        },
        now: () => now
      });

      await expect(
        limiter.reserveConnectionMutation({
          callerClass,
          bucketHash: "private-hmac"
        })
      ).resolves.toEqual({ allowed: true, retryAfterSeconds: null });
      expect(fake.calls).toEqual([
        [
          "connection-mutation:private-hmac",
          limit,
          new Date("2026-08-04T13:00:00.000Z"),
          now
        ]
      ]);
      expect(fake.reads).toEqual([]);
    }
  );

  it("rounds a connection mutation refusal up to a positive retry delay", async () => {
    const fake = fakeRepository({
      allowed: false,
      retryAt: new Date("2026-08-04T12:00:01.001Z")
    });
    const limiter = createRateLimiter({
      repository: fake.repository,
      config,
      now: () => now
    });

    await expect(
      limiter.reserveConnectionMutation({
        callerClass: "anonymous",
        bucketHash: "private-hmac"
      })
    ).resolves.toEqual({ allowed: false, retryAfterSeconds: 2 });
  });
});
