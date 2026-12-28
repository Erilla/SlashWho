import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { takeOverlappingQueries } from "./overlapping-queries";
import { startPostgres } from "./postgres";

describe("the overlapping query guard (#1074)", () => {
  let pool: Pool;
  let stop: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    ({ pool, stop } = await startPostgres());
  });
  afterAll(async () => {
    await stop?.();
  });

  it("records a second query given to a busy client", async () => {
    // Two, not three: pg itself only warns from the third.
    const client = await pool.connect();
    try {
      await Promise.all([client.query("SELECT 1"), client.query("SELECT 2")]);
    } finally {
      client.release();
    }
    const [overlap, ...rest] = takeOverlappingQueries();
    expect(overlap?.stack).toContain("overlapping-queries.test.ts");
    expect(rest).toEqual([]);
  });

  it("allows awaited queries, one after a failure, and concurrent pool queries", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await expect(client.query("SELECT 1 / 0")).rejects.toThrow();
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    await Promise.all([pool.query("SELECT 1"), pool.query("SELECT 2")]);
    expect(takeOverlappingQueries()).toEqual([]);
  });
});
