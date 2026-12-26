import { setupRequestBound } from "./blizzard-fingerprint-adapter";
import { PREPAID_BLOCK_SIZE } from "./prepaid-requests";

/**
 * How many requests a sweep's first cycle may make for a root nobody has
 * published yet, whose page waits for that cycle (#796). It is the smaller
 * first-cycle cap only when that is sure to read some candidates: a cycle whose
 * cap ends before its first candidate stores no cursor, so its chain would end
 * with the whole roster unread.
 */
export function firstCycleRequestCap(
  caps: Readonly<{ requestCap: number; firstCycleRequestCap?: number }>,
  historicalGuilds: number
): number {
  const { requestCap, firstCycleRequestCap: first = requestCap } = caps;
  return first >= setupRequestBound(historicalGuilds) + PREPAID_BLOCK_SIZE
    ? Math.min(first, requestCap)
    : requestCap;
}
