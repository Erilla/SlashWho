import type { CallerCharge, RateLimitRepository } from "@slashwho/database";

import type { CallerIdentity } from "./auth";
import type { ApplicationConfig } from "./config";

export type RateLimitDecision = Readonly<{
  allowed: boolean;
  retryAfterSeconds: number | null;
}>;

export type SearchReservationPolicy = Readonly<{
  bucketHash: string;
  limit: number;
  expiresAt: Date;
  at: Date;
}>;

/** Whole seconds until `retryAt`, rounded up so a retry is never early. */
export function retryAfterSeconds(retryAt: Date, at: Date): number {
  return Math.max(1, Math.ceil((retryAt.getTime() - at.getTime()) / 1_000));
}

export function createRateLimiter(options: {
  repository: RateLimitRepository;
  config: ApplicationConfig;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());

  function decision(
    reservation: { allowed: boolean; retryAt: Date | null },
    at: Date
  ): RateLimitDecision {
    return {
      allowed: reservation.allowed,
      retryAfterSeconds: reservation.retryAt
        ? retryAfterSeconds(reservation.retryAt, at)
        : null
    };
  }

  function searchPolicy(caller: CallerIdentity): SearchReservationPolicy {
    const at = now();
    return {
      bucketHash: `search:${caller.bucketHash}`,
      limit:
        caller.callerClass === "bot"
          ? options.config.BOT_SEARCHES_PER_HOUR
          : options.config.ANONYMOUS_SEARCHES_PER_HOUR,
      expiresAt: new Date(at.getTime() + 60 * 60 * 1_000),
      at
    };
  }

  return {
    searchReservation(caller: CallerIdentity): SearchReservationPolicy {
      return searchPolicy(caller);
    },

    /** Charges one search without starting one, for a refresh or a free read. */
    async reserveSearch(caller: CallerIdentity): Promise<RateLimitDecision> {
      const policy = searchPolicy(caller);
      const reservation = await options.repository.reserve(
        policy.bucketHash,
        policy.limit,
        policy.expiresAt,
        policy.at
      );
      return decision(reservation, policy.at);
    },

    async reservePublicRead(
      caller: CallerIdentity
    ): Promise<RateLimitDecision> {
      const at = now();
      const reservation = await options.repository.reserveRead(
        `read:${caller.bucketHash}`,
        options.config.PUBLIC_READS_PER_MINUTE,
        new Date(at.getTime() + 60 * 1_000),
        at
      );
      return decision(reservation, at);
    },

    /**
     * Charges one page's own report of how it loaded (#795). As many as public
     * reads, but in a bucket of its own, so that reports never spend what the
     * caller has left for reading dossiers.
     */
    async reserveClientReport(
      caller: CallerIdentity
    ): Promise<RateLimitDecision> {
      const at = now();
      const reservation = await options.repository.reserveRead(
        `client-report:${caller.bucketHash}`,
        options.config.PUBLIC_READS_PER_MINUTE,
        new Date(at.getTime() + 60 * 1_000),
        at
      );
      return decision(reservation, at);
    },

    /**
     * Whether the caller has a tier search left, without spending it (#852).
     * The slot is the returned `charge`, taken only when the press creates its
     * first run, in that run's transaction.
     */
    async checkTierSearch(
      caller: CallerIdentity
    ): Promise<RateLimitDecision & Readonly<{ charge: CallerCharge }>> {
      const at = now();
      const charge = {
        callerBucketHash: `tier-search:${caller.bucketHash}`,
        limit: options.config.TIER_SEARCHES_PER_HOUR,
        expiresAt: new Date(at.getTime() + 60 * 60 * 1_000)
      };
      const usage = await options.repository.check(
        charge.callerBucketHash,
        charge.limit,
        at
      );
      return { ...decision(usage, at), charge };
    },

    async reserveConnectionMutation(
      caller: CallerIdentity
    ): Promise<RateLimitDecision> {
      const at = now();
      const reservation = await options.repository.reserve(
        `connection-mutation:${caller.bucketHash}`,
        caller.callerClass === "bot"
          ? options.config.BOT_SEARCHES_PER_HOUR
          : options.config.ANONYMOUS_SEARCHES_PER_HOUR,
        new Date(at.getTime() + 60 * 60 * 1_000),
        at
      );
      return decision(reservation, at);
    },

    retryDecision(
      reservation: { allowed: boolean; retryAt: Date | null },
      at: Date
    ): RateLimitDecision {
      return decision(reservation, at);
    }
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
