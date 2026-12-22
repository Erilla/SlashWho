import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { chargeCallerBucket } from "../../packages/database/src/caller-bucket";
import { withTransaction } from "../../packages/database/src/sql";
import { eventually, startRepositoryDatabase } from "./repository-fixtures";
import {
  createTestRepositories,
  type TestRepositories
} from "./test-repositories";

/**
 * A public read's slot is taken by one database function (#790). The search,
 * tier-search and connection charges keep the TypeScript path, and an old web
 * instance uses that path for reads too, so the two must share one limit.
 */
describe("reserving a public read's slot", () => {
  const bucket = "read:hashed-caller";
  const at = new Date("2026-12-22T12:00:00.000Z");
  const later = (ms: number) => new Date(at.getTime() + ms);
  const expiresAt = later(60_000);
  const limit = 5;
  /** node-postgres's default pool size: how many calls can truly overlap. */
  const POOL_SIZE = 10;

  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;
  /** Every statement sent by any client, in order. */
  const statements: string[] = [];

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
    const spy = (client: PoolClient) => {
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      client.query = ((...args: unknown[]) => {
        const [first] = args;
        statements.push(
          typeof first === "string" ? first : (first as { text: string }).text
        );
        return query(...args);
      }) as typeof client.query;
    };
    pool.on("connect", spy);
    // Drop the client migrations used, so every client from here is spied on.
    const migrated = await pool.connect();
    migrated.release(true);
    // Open every client now, so the races below overlap from the first call.
    await Promise.all(
      Array.from({ length: POOL_SIZE }, () =>
        pool.query("SELECT pg_sleep(0.05)")
      )
    );
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE rate_limit_events");
    statements.length = 0;
  });
  afterAll(async () => {
    await stop();
  });

  const reserveRead = (max = limit, now = at) =>
    repositories.rateLimits.reserveRead(bucket, max, expiresAt, now);

  it("lets exactly the limit through when callers race for one bucket", async () => {
    // Break caught: a count and insert without the lock lets racing reads
    // each see a free slot and all take it.
    const decisions = await Promise.all(
      Array.from({ length: 20 }, () => reserveRead())
    );

    expect(decisions.filter(({ allowed }) => allowed)).toHaveLength(limit);
    for (const refused of decisions.filter(({ allowed }) => !allowed)) {
      expect(refused.retryAt).toEqual(expiresAt);
    }
    expect(await repositories.rateLimits.countActive(bucket, at)).toBe(limit);
  });

  it("shares one limit with the transaction an old web version still runs", async () => {
    // Break caught: a different lock key in the function would let old and new
    // instances, side by side during a deployment, exceed the limit together.
    const decisions = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        index % 2 === 0
          ? reserveRead()
          : repositories.rateLimits.reserve(bucket, limit, expiresAt, at)
      )
    );

    expect(decisions.filter(({ allowed }) => allowed)).toHaveLength(limit);
    expect(await repositories.rateLimits.countActive(bucket, at)).toBe(limit);
  });

  it("counts a slot committed while it waited for the bucket's lock", async () => {
    // Break caught: taking the lock and counting in one statement reads from
    // before the wait, so the slot the holder just took would be missed.
    let waiting: ReturnType<typeof reserveRead> | undefined;
    await withTransaction(pool, async (client) => {
      await chargeCallerBucket(
        client,
        { callerBucketHash: bucket, limit: 1, expiresAt },
        at
      );
      waiting = reserveRead(1);
      await eventually(async () => {
        const blocked = await pool.query(
          "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
        );
        return blocked.rowCount === 1;
      }, 5_000);
    });

    await expect(waiting).resolves.toEqual({
      allowed: false,
      retryAt: expiresAt
    });
    expect(await repositories.rateLimits.countActive(bucket, at)).toBe(1);
  });

  it("costs one statement, whether the read is admitted or refused", async () => {
    // Break caught: BEGIN, lock, count, INSERT and COMMIT were five round
    // trips on a client held throughout.
    await expect(reserveRead(1)).resolves.toEqual({
      allowed: true,
      retryAt: null
    });
    expect(statements).toHaveLength(1);
    await expect(reserveRead(1)).resolves.toMatchObject({ allowed: false });
    expect(statements).toHaveLength(2);
  });

  it("refuses until the oldest live slot expires, counting only this bucket's live slots", async () => {
    await repositories.rateLimits.record(bucket, later(-1));
    // Expiring exactly at the read's own time is no longer live.
    await repositories.rateLimits.record(bucket, at);
    await repositories.rateLimits.record("read:someone-else", expiresAt);
    await repositories.rateLimits.record(bucket, later(20_000));
    await repositories.rateLimits.record(bucket, later(10_000));

    await expect(reserveRead(2)).resolves.toEqual({
      allowed: false,
      retryAt: later(10_000)
    });
    expect(await repositories.rateLimits.countActive(bucket, at)).toBe(2);

    // The window rolls: once the oldest slot goes, exactly one is free.
    await expect(reserveRead(2, later(10_000))).resolves.toEqual({
      allowed: true,
      retryAt: null
    });
    await expect(reserveRead(2, later(10_000))).resolves.toEqual({
      allowed: false,
      retryAt: later(20_000)
    });
  });

  it("stores the bucket hash and expiry alone, and expired slots are cleaned up", async () => {
    await reserveRead();
    const rows = await pool.query(
      "SELECT caller_bucket_hash, discovery_run_id, expires_at FROM rate_limit_events"
    );
    expect(rows.rows).toEqual([
      {
        caller_bucket_hash: bucket,
        discovery_run_id: null,
        expires_at: expiresAt
      }
    ]);

    expect(await repositories.rateLimits.cleanupExpired(later(59_999))).toBe(0);
    expect(await repositories.rateLimits.cleanupExpired(expiresAt)).toBe(1);
  });

  it("rejects a limit or expiry that could never hold, without a query", async () => {
    await expect(reserveRead(0)).rejects.toThrow("rate_limit_out_of_range");
    await expect(reserveRead(1.5)).rejects.toThrow("rate_limit_out_of_range");
    await expect(reserveRead(limit, expiresAt)).rejects.toThrow(
      "rate_limit_expiry_out_of_range"
    );
    expect(statements).toEqual([]);
  });

  /**
   * The suites' database commits asynchronously everywhere, for speed, so
   * these run on one connection with the setting on, as a deployed one has it.
   */
  describe("committing without waiting for the disk", () => {
    let durable: Pool;

    beforeAll(() => {
      durable = new Pool({
        connectionString: (pool.options as { connectionString: string })
          .connectionString,
        max: 1,
        options: "-c synchronous_commit=on"
      });
    });
    afterAll(async () => {
      await durable.end();
    });

    const setting = async (client: Pick<PoolClient, "query">) =>
      (
        await client.query<{ synchronous_commit: string }>(
          "SHOW synchronous_commit"
        )
      ).rows[0]!.synchronous_commit;

    it("turns the setting off for the calling transaction, up to its commit", async () => {
      // Break caught: a SET clause on the function is undone when it returns,
      // so the commit that follows would still wait.
      const client = await durable.connect();
      try {
        await client.query("BEGIN");
        expect(await setting(client)).toBe("on");
        await client.query("SELECT * FROM reserve_read_slot($1, $2, $3, $4)", [
          bucket,
          limit,
          expiresAt,
          at
        ]);
        expect(await setting(client)).toBe("off");
        await client.query("COMMIT");
        expect(await setting(client)).toBe("on");
      } finally {
        client.release();
      }
    });

    it("commits a slot before its WAL is flushed, and hands the client back unchanged", async () => {
      // Break caught: a session-wide setting would leave the pooled client
      // committing everything after it asynchronously.
      const { rateLimits } = createTestRepositories(durable);
      let unflushed = 0;
      for (let index = 0; index < 20; index++) {
        await rateLimits.reserveRead(bucket, 20, expiresAt, at);
        const wal = await durable.query<{ behind: boolean }>(
          "SELECT pg_current_wal_flush_lsn() < pg_current_wal_insert_lsn() AS behind"
        );
        if (wal.rows[0]!.behind) unflushed++;
        expect(await setting(durable)).toBe("on");
      }

      // Waiting commits leave none. The WAL writer runs on its own timer, so it
      // may catch up with some of these.
      expect(unflushed).toBeGreaterThan(0);
      expect(await rateLimits.countActive(bucket, at)).toBe(20);
    });
  });
});
