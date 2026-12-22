import type { Pool } from "pg";
import type { CallerCharge } from "./repositories";
import { one, type Queryable } from "./sql";

export type CallerBucketDecision = { allowed: boolean; retryAt: Date | null };

function requireLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("rate_limit_out_of_range");
  }
}

function requireFutureExpiry(expiresAt: Date, at: Date): void {
  if (expiresAt <= at) {
    throw new RangeError("rate_limit_expiry_out_of_range");
  }
}

/**
 * Whether the bucket has a slot left at `at`, and when the oldest live event
 * leaves it if not. A read alone promises nothing to a later insert: only
 * `chargeCallerBucket` holds the limit against concurrent callers.
 */
export async function readCallerBucket(
  client: Queryable,
  callerBucketHash: string,
  limit: number,
  at: Date
): Promise<CallerBucketDecision> {
  requireLimit(limit);
  const usage = one(
    await client.query<{ count: string; retry_at: Date | null }>(
      `SELECT count(*)::text AS count, min(expires_at) AS retry_at
         FROM rate_limit_events
        WHERE caller_bucket_hash = $1 AND expires_at > $2`,
      [callerBucketHash, at]
    )
  );
  return Number(usage.count) >= limit
    ? { allowed: false, retryAt: usage.retry_at }
    : { allowed: true, retryAt: null };
}

/**
 * Takes one slot, or reports when one frees up. `client` must be inside a
 * transaction: the bucket's lock is held until it ends, so the count and the
 * insert are one step to every other caller charging the bucket.
 *
 * The key and seed are the ones the search reservation uses for its bucket
 * (`bucket:<hash>`, seed 0), so a create and a refresh charging the same
 * bucket cannot both read 59 of 60 and insert.
 *
 * `reserve_read_slot` (migration 0083) repeats these steps for public reads.
 * Change the lock key, the count or the insert in both, or the two stop
 * sharing one limit.
 */
export async function chargeCallerBucket(
  client: Queryable,
  { callerBucketHash, limit, expiresAt }: CallerCharge,
  at: Date
): Promise<CallerBucketDecision> {
  requireFutureExpiry(expiresAt, at);
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('bucket:' || $1, 0))",
    [callerBucketHash]
  );
  const decision = await readCallerBucket(client, callerBucketHash, limit, at);
  if (!decision.allowed) return decision;
  await client.query(
    `INSERT INTO rate_limit_events (caller_bucket_hash, expires_at)
     VALUES ($1, $2)`,
    [callerBucketHash, expiresAt]
  );
  return decision;
}

/**
 * `chargeCallerBucket` as one statement, for a charge that stands alone: the
 * database function takes the lock, counts and inserts, so no client is held
 * between round trips (#790), and commits without waiting for the disk.
 *
 * It must not run inside a wider transaction. That would hold the bucket's
 * lock until the transaction ended, and make its whole commit asynchronous, so
 * a database crash could lose the caller's other writes too.
 */
export async function reserveReadSlot(
  pool: Pool,
  { callerBucketHash, limit, expiresAt }: CallerCharge,
  at: Date
): Promise<CallerBucketDecision> {
  requireLimit(limit);
  requireFutureExpiry(expiresAt, at);
  const slot = one(
    await pool.query<{ allowed: boolean; retry_at: Date | null }>(
      `SELECT slot_allowed AS allowed, slot_retry_at AS retry_at
         FROM reserve_read_slot($1, $2, $3, $4)`,
      [callerBucketHash, limit, expiresAt, at]
    )
  );
  return { allowed: slot.allowed, retryAt: slot.retry_at };
}
