import type {
  BlizzardGateway,
  BlizzardProfileRequestObserver
} from "@slashwho/blizzard";
import type { FingerprintGateway } from "@slashwho/domain";
import { isUpstreamFailure } from "@slashwho/upstream-http";

import { createPrepaidRequests } from "./prepaid-requests";

/**
 * The most requests one setup call can make: a root roster reads the profile,
 * the class names and the roster, and a guild's reads the last two.
 */
const ROOT_ROSTER_REQUESTS = 3;
const GUILD_ROSTER_REQUESTS = 2;

/**
 * The most requests a sweep can make before its first candidate, one retry of
 * each call included: the root's roster and achievements, and every former
 * guild's roster.
 *
 * A read whose token was refused is sent again (#1023), which is charged and
 * held to the cap like any request but not foreseen here. Setup would need
 * that and a failure of nearly every call to pass this bound, and then ends at
 * the cap as any sweep does.
 */
export function setupRequestBound(historicalGuilds: number): number {
  return (
    2 * (ROOT_ROSTER_REQUESTS + 1 + historicalGuilds * GUILD_ROSTER_REQUESTS)
  );
}

function capReached(): Error {
  return Object.assign(new Error("fingerprint_cap_reached"), {
    kind: "fingerprint_cap_reached"
  });
}

export function createBlizzardFingerprintAdapter(
  gateway: BlizzardGateway,
  options: {
    requestCap: number;
    /** Durably charges `count` requests, which stay counted from `countedAt`. */
    chargeRequests: (count: number, countedAt: Date) => Promise<void>;
    now: () => Date;
    /** Called for each charged request as it is handed to the client to send. */
    onRequest?: () => void;
    onRateLimited?: () => Promise<void> | void;
  }
): FingerprintGateway {
  // Counted when a request is reserved, not when its write lands, so reads in
  // flight together can never reserve more than the cap between them.
  let requestsReserved = 0;
  // Reads called for but not yet drawn, and the candidate reads the sweep may
  // still call for: together, what a block is worth charging for.
  let undrawnReads = 0;
  let readsToCome = 0;
  const prepaid = createPrepaidRequests({
    cap: options.requestCap,
    charge: options.chargeRequests,
    now: options.now,
    capReached
  });

  function reserve(): void {
    if (requestsReserved >= options.requestCap) throw capReached();
    requestsReserved += 1;
  }

  /** Charged one at a time: how many more will follow is not known. */
  async function recordProfileRequest(): Promise<void> {
    reserve();
    await prepaid.take(() => 1, options.onRequest);
  }

  /**
   * Reserves the first of a call's requests when the call is made rather than
   * when the client gets round to it. Setup reads made together so share one
   * charge (#839), and concurrent candidate reads are made in candidate order,
   * so a cap reached mid-window refuses one candidate and every one after it,
   * never an earlier one: the sweep's resume cursor depends on that. Any
   * further request in the same call reserves as usual.
   *
   * An abandoned block is the exception: it uses up cap that these
   * reservations did not foresee, so any one of them can then be refused. That
   * only costs repeated reads, as the cursor stops at the first unread one.
   */
  function reservedRead(readsAhead: number): {
    observer: BlizzardProfileRequestObserver;
    settle: () => void;
  } {
    reserve();
    readsToCome = readsAhead - 1;
    undrawnReads += 1;
    let undrawn = true;
    const settle = () => {
      if (undrawn) undrawnReads -= 1;
      undrawn = false;
    };
    let first = true;
    return {
      settle,
      observer: async () => {
        if (!first) return recordProfileRequest();
        first = false;
        await prepaid.take(
          () => undrawnReads + readsToCome,
          () => {
            settle();
            options.onRequest?.();
          }
        );
      }
    };
  }

  async function request<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        isUpstreamFailure(error) &&
        error.kind === "transient" &&
        error.status === 429
      ) {
        await options.onRateLimited?.();
      }
      throw error;
    }
  }

  function reservedRequest<T>(
    operation: (observer: BlizzardProfileRequestObserver) => Promise<T>,
    readsAhead = 1
  ): Promise<T> {
    let read: ReturnType<typeof reservedRead>;
    try {
      read = reservedRead(readsAhead);
    } catch (error) {
      return Promise.reject(error);
    }
    return request(() => operation(read.observer)).finally(read.settle);
  }

  return {
    getGuildRoster: (root, signal) =>
      reservedRequest((observer) =>
        gateway.getGuildRoster(root, signal, observer)
      ),
    getGuildRosterByIdentity: (guild, signal) =>
      reservedRequest((observer) =>
        gateway.getGuildRosterByIdentity(guild, signal, observer)
      ),
    getAchievementFingerprint: (key, signal, readsAhead) =>
      reservedRequest(
        (observer) => gateway.getAchievementFingerprint(key, signal, observer),
        readsAhead
      ),
    coversSetup: (historicalGuilds) =>
      options.requestCap - requestsReserved >=
      setupRequestBound(historicalGuilds)
  };
}
