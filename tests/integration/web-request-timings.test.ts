import { readFileSync } from "node:fs";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createPostgresRepositories,
  runMigrations,
  webRequestDurationBoundsMs,
  type WebRequestTimingRepository,
  type WebRequestTimings
} from "../../packages/database/src";
import { createWebRequestTimingRepository } from "../../packages/database/src/web-request-timings";
import { startPostgres } from "./postgres";

const document = readFileSync(
  new URL("../../docs/operations/web-request-timings.md", import.meta.url),
  "utf8"
);
/** The documented query under a heading, run verbatim. */
function documented(heading: string): string {
  const section = document.split(`### ${heading}\n`)[1]?.split("\n### ")[0];
  const query = section?.match(/```sql\n([\s\S]*?)```/)?.[1];
  if (!query) throw new Error(`no query under ${heading}`);
  return query;
}

const HOUR = 60 * 60_000;
const thisHour = Math.floor(Date.now() / HOUR) * HOUR;
const writer = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function timings(
  durations: readonly number[],
  overrides: Partial<WebRequestTimings> = {}
): WebRequestTimings {
  const durationCounts = new Array<number>(47).fill(0);
  for (const ms of durations) {
    const slot = webRequestDurationBoundsMs.findIndex((bound) => ms <= bound);
    durationCounts[slot === -1 ? 46 : slot]! += 1;
  }
  return {
    bucketStart: new Date(thisHour),
    endpoint: "dossier",
    status: 200,
    readKind: "full",
    writerId: writer(1),
    requestCount: durations.length,
    durationMsSum: durations.reduce((sum, ms) => sum + ms, 0),
    durationMsMax: Math.max(...durations),
    durationCounts,
    measures: {},
    ...overrides
  };
}

describe("web request timings (#867)", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;
  let pool: Pool;
  let store: WebRequestTimingRepository;

  beforeAll(async () => {
    postgres = await startPostgres();
    pool = postgres.pool;
    await runMigrations(pool);
    store = createPostgresRepositories(pool).webRequestTimings!;
  });
  beforeEach(() => pool.query("TRUNCATE web_request_timings"));
  afterAll(() => postgres?.stop());

  const stored = async () =>
    (
      await pool.query(
        "SELECT * FROM web_request_timings ORDER BY bucket_start, read_kind, writer_id"
      )
    ).rows;

  it("stores a row, with null for what was not measured and 0 for a measured zero", async () => {
    await store.record([
      timings([5, 90], {
        measures: {
          dbMs: { sum: 12, requests: 2 },
          blizzardMs: { sum: 0, requests: 1 }
        }
      })
    ]);
    expect(await stored()).toMatchObject([
      {
        bucket_start: new Date(thisHour),
        endpoint: "dossier",
        status: 200,
        read_kind: "full",
        request_count: 2,
        duration_ms_sum: "95",
        duration_ms_max: 90,
        db_ms_sum: "12",
        db_ms_requests: 2,
        blizzard_ms_sum: "0",
        blizzard_ms_requests: 1,
        assemble_ms_sum: null,
        assemble_ms_requests: 0,
        cache_failures_sum: null,
        cache_failures_requests: 0
      }
    ]);
  });

  it("replaces a process's row with its later totals, and never with earlier ones", async () => {
    // Break caught: a write repeated after a lost answer counting twice, or
    // one that lands late undoing a newer one. A null kind is one row too.
    for (const readKind of ["full", null] as const) {
      await pool.query("TRUNCATE web_request_timings");
      const early = timings([5], { readKind });
      const late = timings([5, 70], { readKind });
      await store.record([early]);
      await store.record([late]);
      await store.record([late]);
      await store.record([early]);
      expect(await stored()).toMatchObject([
        { request_count: 2, duration_ms_sum: "75", duration_ms_max: 70 }
      ]);
    }
  });

  it("keeps two processes' rows apart when they write at once", async () => {
    await Promise.all([
      store.record([timings([5])]),
      store.record([timings([6, 7], { writerId: writer(2) })])
    ]);
    expect((await stored()).map((row) => row.request_count)).toEqual([1, 2]);
  });

  it("refuses anything outside its closed shapes", async () => {
    const refused: Partial<WebRequestTimings>[] = [
      { endpoint: "/api/dossiers/eu/silvermoon/example" },
      { endpoint: "dossier?name=example" },
      { readKind: "example" as never },
      { bucketStart: new Date(thisHour + 1_000) },
      { durationCounts: [1] },
      { measures: { dbMs: { sum: 5, requests: 0 } } }
    ];
    for (const overrides of refused)
      await expect(store.record([timings([5], overrides)])).rejects.toThrow(
        /violates check constraint "web_request_timings_/
      );
    expect(await stored()).toEqual([]);
  });

  it("asks nothing of the database for no rows", async () => {
    const silent = createPostgresRepositories({
      query: () => Promise.reject(new Error("queried"))
    } as unknown as Pool);
    await expect(silent.webRequestTimings!.record([])).resolves.toBeUndefined();
  });

  it("gives up a stuck write and its connection", async () => {
    // Break caught: a write waiting on a lock holding one of the few
    // connections the web answers requests with.
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE web_request_timings");
      const open = pool.totalCount;
      await expect(
        createWebRequestTimingRepository(pool, 100).record([timings([5])])
      ).rejects.toThrow("timeout");
      expect(pool.totalCount).toBeLessThanOrEqual(open);
      expect(pool.idleCount + 1).toBe(pool.totalCount);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await store.record([timings([5, 6])]);
    expect((await stored()).map((row) => row.request_count)).toEqual([2]);
  });

  it("drops the hours before the cutoff", async () => {
    const cutoff = thisHour - 28 * 24 * HOUR;
    const at = (time: number) => timings([5], { bucketStart: new Date(time) });
    await store.record([at(cutoff - HOUR), at(cutoff), at(thisHour)]);
    expect(await store.clearExpired(new Date(cutoff))).toBe(1);
    expect((await stored()).map((row) => row.bucket_start)).toEqual([
      new Date(cutoff),
      new Date(thisHour)
    ]);
    await expect(store.clearExpired(new Date(NaN))).rejects.toThrow(
      "web_request_timing_cutoff_invalid"
    );
  });

  it("repeats the histogram's bounds in the document", () => {
    const arrays = [...document.matchAll(/ARRAY\[([^\]]*)\]/g)].map((match) =>
      match[1]!.split(",").map(Number)
    );
    expect(arrays).toEqual([
      webRequestDurationBoundsMs,
      webRequestDurationBoundsMs
    ]);
  });

  it("reads percentiles from hours and processes added together, as documented", async () => {
    // Break caught: averaging each row's own percentile. The slow process has
    // few requests, so the average of the two p50s would be near 1,000 ms.
    const yesterday = new Date(thisHour - 48 * HOUR);
    await store.record([
      timings(new Array(18).fill(90), {
        bucketStart: yesterday,
        measures: { dbMs: { sum: 180, requests: 18 } }
      }),
      timings([2_000, 2_000], {
        bucketStart: yesterday,
        writerId: writer(2),
        measures: { dbMs: { sum: 20, requests: 2 } }
      }),
      timings([70_000], { bucketStart: yesterday, readKind: "initial" })
    ]);
    const { rows } = await pool.query(documented("Dossier reads by day"));
    expect(rows).toMatchObject([
      {
        read_kind: "full",
        requests: "20",
        p50_ms: 100,
        p90_ms: 100,
        max_ms: 2_000,
        mean_ms: "281.0",
        mean_db_ms: "10.0",
        mean_blizzard_ms: null,
        cache_failures: null
      },
      // Beyond the last bound: no percentile, but an exact maximum.
      { read_kind: "initial", requests: "1", p50_ms: null, max_ms: 70_000 }
    ]);
  });

  it("sets one period against another, as documented", async () => {
    const poll = { endpoint: "dossier_research_status", readKind: null };
    await store.record([
      timings([10, 10, 10], {
        ...poll,
        bucketStart: new Date(thisHour - 72 * HOUR)
      }),
      timings([40, 40, 300], poll),
      timings([10], { ...poll, bucketStart: new Date(thisHour - 240 * HOUR) })
    ]);
    const { rows } = await pool.query(documented("One period against another"));
    expect(rows).toMatchObject([
      { period: "baseline", requests: "3", p50_ms: 10, p90_ms: 10 },
      { period: "now", requests: "3", p50_ms: 40, p90_ms: 315, max_ms: 300 }
    ]);
  });

  it("runs the documented comparison with the log and the row count", async () => {
    await store.record([
      timings([5]),
      timings([7, 8], { writerId: writer(2) })
    ]);
    const log = await pool.query(documented("Against the log"));
    expect(log.rows).toMatchObject([
      { processes: "2", requests: "3", duration_ms: "20", max_ms: 8 }
    ]);
    const daily = await pool.query(documented("Rows a day"));
    expect(daily.rows).toMatchObject([
      { rows: "2", processes: "2", requests: "3" }
    ]);
  });
});
