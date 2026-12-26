import type { Pool, QueryConfig } from "pg";

import { commitWithoutWaiting } from "./sql";

/**
 * The upper bound, in milliseconds, of each histogram bucket: a bucket holds
 * the durations above the bound before it, up to and including its own, and
 * one more bucket holds everything longer. Each bound is about a quarter above
 * the last, which is how closely a stored percentile can be read.
 *
 * Rows counted over different bounds cannot be added together, so changing
 * these needs a migration. The column's CHECK pins how many there are, and the
 * queries in docs/operations/web-request-timings.md repeat them.
 */
export const webRequestDurationBoundsMs: readonly number[] = [
  1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160,
  200, 250, 315, 400, 500, 630, 800, 1_000, 1_250, 1_600, 2_000, 2_500, 3_150,
  4_000, 5_000, 6_300, 8_000, 10_000, 12_500, 16_000, 20_000, 25_000, 31_500,
  40_000, 50_000, 63_000
];

/** The `http_request` figures summed per row, and their columns' prefixes. */
export const webRequestMeasures = {
  dbMs: "db_ms",
  assembleMs: "assemble_ms",
  respondMs: "respond_ms",
  raiderIoRankingsMs: "raiderio_rankings_ms",
  blizzardMs: "blizzard_ms",
  responseBytes: "response_bytes",
  cacheFailures: "cache_failures"
} as const;

export type WebRequestMeasure = keyof typeof webRequestMeasures;

/**
 * One web process's totals for one hour, endpoint, status and kind of dossier
 * read (#867). Counts, times and fixed names only.
 */
export type WebRequestTimings = Readonly<{
  /** The start of the UTC hour the requests finished in. */
  bucketStart: Date;
  endpoint: string;
  status: number;
  /** Null for anything but a dossier read. */
  readKind: "initial" | "full" | null;
  /** Random per process, so two never write to the same row. */
  writerId: string;
  requestCount: number;
  durationMsSum: number;
  durationMsMax: number;
  /** One count per bound, then one for everything longer. */
  durationCounts: readonly number[];
  /** Each figure's sum over the `requests` that carried it; absent if none. */
  measures: Readonly<
    Partial<
      Record<WebRequestMeasure, Readonly<{ sum: number; requests: number }>>
    >
  >;
}>;

export interface WebRequestTimingRepository {
  /**
   * Stores each row's totals so far, replacing what the same process stored
   * for it before. Repeating a write, or finishing an old one late, changes
   * nothing, so an unanswered write can safely be tried again.
   */
  record(rows: readonly WebRequestTimings[]): Promise<void>;
  /** Drops the hours that started before `cutoff`; returns how many rows. */
  clearExpired(cutoff: Date): Promise<number>;
}

/**
 * How long one write may take once it has a connection. Past it the
 * connection is closed, so a stuck write cannot hold one of the web's.
 */
export const WEB_REQUEST_TIMING_WRITE_TIMEOUT_MS = 5_000;

const columns: readonly (readonly [name: string, type: string])[] = [
  ["bucket_start", "timestamptz"],
  ["endpoint", "text"],
  ["status", "smallint"],
  ["read_kind", "text"],
  ["writer_id", "uuid"],
  ["request_count", "integer"],
  ["duration_ms_sum", "bigint"],
  ["duration_ms_max", "integer"],
  ["duration_counts", "integer[]"],
  ...Object.values(webRequestMeasures).flatMap(
    (prefix) =>
      [
        [`${prefix}_sum`, "bigint"],
        [`${prefix}_requests`, "integer"]
      ] as const
  )
];
const keyColumns = columns.slice(0, 5).map(([name]) => name);
const names = columns.map(([name]) => name).join(", ");

function toRow(timings: WebRequestTimings): Record<string, unknown> {
  return {
    bucket_start: timings.bucketStart.toISOString(),
    endpoint: timings.endpoint,
    status: timings.status,
    read_kind: timings.readKind,
    writer_id: timings.writerId,
    request_count: timings.requestCount,
    duration_ms_sum: timings.durationMsSum,
    duration_ms_max: timings.durationMsMax,
    duration_counts: timings.durationCounts,
    ...Object.fromEntries(
      Object.entries(webRequestMeasures).flatMap(([measure, prefix]) => {
        const measured = timings.measures[measure as WebRequestMeasure];
        return [
          [`${prefix}_sum`, measured?.sum ?? null],
          [`${prefix}_requests`, measured?.requests ?? 0]
        ];
      })
    )
  };
}

export function createWebRequestTimingRepository(
  pool: Pool,
  writeTimeoutMs = WEB_REQUEST_TIMING_WRITE_TIMEOUT_MS
): WebRequestTimingRepository {
  return {
    async record(rows) {
      if (rows.length === 0) return;
      // Lost in a database crash, the last moments are stored again by the
      // process's next write to the same row, or are missing for good if it
      // has none. Only a person reads them (#1029).
      const query: QueryConfig & { query_timeout: number } = {
        text: `INSERT INTO web_request_timings AS stored (${names})
         SELECT ${names}
           FROM jsonb_to_recordset($1::jsonb)
             AS incoming(${columns.map((column) => column.join(" ")).join(", ")})
         ON CONFLICT (${keyColumns.join(", ")}) DO UPDATE SET
           ${columns
             .slice(keyColumns.length)
             .map(([name]) => `${name} = EXCLUDED.${name}`)
             .join(", ")}
         WHERE stored.request_count < EXCLUDED.request_count
         RETURNING ${commitWithoutWaiting}`,
        values: [JSON.stringify(rows.map(toRow))],
        query_timeout: writeTimeoutMs
      };
      await pool.query(query);
    },

    async clearExpired(cutoff) {
      if (Number.isNaN(cutoff.valueOf())) {
        throw new RangeError("web_request_timing_cutoff_invalid");
      }
      const result = await pool.query(
        "DELETE FROM web_request_timings WHERE bucket_start < $1",
        [cutoff]
      );
      return result.rowCount ?? 0;
    }
  };
}
