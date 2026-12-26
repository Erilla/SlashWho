# Web request timings

How long web requests took, kept for 28 days so that a regression can be
compared with the weeks before it.

Every wrapped request writes one `http_request` line, but Railway returns those
lines for only about four and a half days. `web_request_timings` (#867) keeps
the totals. The log line is unchanged and is still the place to look at one
request.

## The table

One row per UTC hour, endpoint, status, kind of dossier read and web process.

- `endpoint` is the fixed name the route passes to `withHttpRequest`, from the
  closed set `webRequestEndpoints` in `apps/web/src/server/request-timings.ts`.
  Any other name is stored as `other`. `/health`, `/ready` and page renders are
  not wrapped, so they are in neither the log nor this table.
- `read_kind` is `initial` or `full` for a dossier read, and null for anything
  else. The two do different work, so never read them together.
- `writer_id` is random, drawn when a web process starts. It keeps two
  processes from writing to one row and says nothing about a visitor.
- `duration_counts` is a histogram of `durationMs`. Its bounds are in
  `packages/database/src/web-request-timings.ts` and in the queries below.
- `duration_ms_sum` and `duration_ms_max` are exact.
- Each other figure is a `_sum` with a `_requests`: how many requests carried
  it. **A null sum means none measured it, never zero.** Divide by the figure's
  own `_requests`, not by `request_count`.

There is no character, realm, guild, address, key, request id or URL, and no
time finer than the hour. In a quiet hour a row can still stand for one
request. It says only that some request reached that endpoint in that hour.

The figures are those of the `http_request` line: `db_ms` is `dbMs`, which
includes the wait for a connection, and `raiderio_rankings_ms` is
`raiderIoRankingsMs`. `cache_failures` counts only requests that had at least
one, because the line leaves the field out otherwise.

`dossier_load` (#795) is the exception to one line a request: anyone can call
it, so its lines are bounded and only this table counts every request. See
[dossier page loads](dossier-page-loads.md).

## Why a histogram

Percentiles from separate hours or processes cannot be averaged. Histogram
counts can be added, so a percentile over any period and any number of
processes comes from the summed counts. Each bound is about a quarter above the
one before, so a percentile is known to within one bucket: `p90_ms` of 630
means more than 500 ms and at most 630 ms. Means and the maximum are exact, so
use the means for a change smaller than a bucket.

## How it is written

A request is added to totals in memory after its log line. Once a minute the
web stores the rows that changed, in one statement, and writes nothing when no
request finished. The write replaces the row with the process's totals so far,
so a repeat counts nothing twice.

- **Database down.** The rows stay in memory and are written when it is back.
  Each failure logs `web_request_timings_write_failed` with how many rows are
  waiting. A write gives up after 5 seconds.
- **Memory.** At most 512 rows are held, about half a megabyte. Beyond that,
  requests needing a new row are left out, and `web_request_timings_left_out`
  counts them.
- **Stopping.** On SIGTERM the web stores what is left before it stops, and
  waits at most 1 second for that.

What is lost:

- a request still running when the process is told to stop;
- up to the last minute of a process that is killed or crashes;
- whatever a stopping process holds while the database is down.

Timings are held in memory until the process has built its container on its
first `/ready` or API call. They are counted in the hour the request finished.

The worker's hourly cleanup deletes hours older than 28 days and logs
`removedWebRequestTimings` on `evidence_cache_cleanup`.

## Queries

All are read-only. A percentile is null when it falls beyond the last bound, 63
seconds; read `max_ms` then.

### Dossier reads by day

```sql
WITH scoped AS (
  SELECT date_trunc('day', bucket_start, 'UTC') AS day, *
  FROM web_request_timings
  WHERE endpoint = 'dossier' AND status = 200
), counted AS (
  SELECT day, read_kind, bucket.slot, sum(bucket.requests) AS requests
  FROM scoped
  CROSS JOIN LATERAL unnest(duration_counts)
    WITH ORDINALITY AS bucket(requests, slot)
  GROUP BY day, read_kind, bucket.slot
), running AS (
  SELECT day, read_kind, slot,
         sum(requests) OVER (PARTITION BY day, read_kind ORDER BY slot)
           AS reached,
         sum(requests) OVER (PARTITION BY day, read_kind) AS total
  FROM counted
), slots AS (
  SELECT day, read_kind,
         min(slot) FILTER (WHERE reached >= 0.5 * total) AS p50,
         min(slot) FILTER (WHERE reached >= 0.9 * total) AS p90
  FROM running
  GROUP BY day, read_kind
), bounds AS (
  SELECT ARRAY[
    1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160,
    200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000, 25000, 31500, 40000,
    50000, 63000
  ] AS upper
)
SELECT scoped.day, scoped.read_kind,
       sum(request_count) AS requests,
       min(bounds.upper[slots.p50]) AS p50_ms,
       min(bounds.upper[slots.p90]) AS p90_ms,
       max(duration_ms_max) AS max_ms,
       round(sum(duration_ms_sum) / sum(request_count), 1) AS mean_ms,
       round(sum(db_ms_sum) / nullif(sum(db_ms_requests), 0), 1) AS mean_db_ms,
       round(sum(assemble_ms_sum) / nullif(sum(assemble_ms_requests), 0), 1)
         AS mean_assemble_ms,
       round(sum(respond_ms_sum) / nullif(sum(respond_ms_requests), 0), 1)
         AS mean_respond_ms,
       round(sum(raiderio_rankings_ms_sum)
         / nullif(sum(raiderio_rankings_ms_requests), 0), 1) AS mean_rankings_ms,
       sum(raiderio_rankings_ms_requests) AS rankings_requests,
       round(sum(blizzard_ms_sum) / nullif(sum(blizzard_ms_requests), 0), 1)
         AS mean_blizzard_ms,
       sum(blizzard_ms_requests) AS blizzard_requests,
       round(sum(response_bytes_sum)
         / nullif(sum(response_bytes_requests), 0)) AS mean_bytes,
       sum(cache_failures_sum) AS cache_failures
FROM scoped
JOIN slots ON slots.day = scoped.day
  AND slots.read_kind IS NOT DISTINCT FROM scoped.read_kind
CROSS JOIN bounds
GROUP BY scoped.day, scoped.read_kind
ORDER BY scoped.day, scoped.read_kind;
```

A slower day with a larger `mean_bytes` read larger dossiers. That is a
different finding from the same dossiers taking longer.

### One period against another

Every endpoint, for the last day against the week before it. Change the two
intervals to suit. Read a percentile only where `requests` is in the dozens or
more.

```sql
WITH scoped AS (
  SELECT CASE WHEN bucket_start >= now() - interval '1 day'
              THEN 'now' ELSE 'baseline' END AS period, *
  FROM web_request_timings
  WHERE bucket_start >= now() - interval '8 days'
), counted AS (
  SELECT endpoint, status, read_kind, period, bucket.slot,
         sum(bucket.requests) AS requests
  FROM scoped
  CROSS JOIN LATERAL unnest(duration_counts)
    WITH ORDINALITY AS bucket(requests, slot)
  GROUP BY endpoint, status, read_kind, period, bucket.slot
), running AS (
  SELECT endpoint, status, read_kind, period, slot,
         sum(requests) OVER (
           PARTITION BY endpoint, status, read_kind, period ORDER BY slot
         ) AS reached,
         sum(requests) OVER (
           PARTITION BY endpoint, status, read_kind, period
         ) AS total
  FROM counted
), slots AS (
  SELECT endpoint, status, read_kind, period,
         min(slot) FILTER (WHERE reached >= 0.5 * total) AS p50,
         min(slot) FILTER (WHERE reached >= 0.9 * total) AS p90
  FROM running
  GROUP BY endpoint, status, read_kind, period
), bounds AS (
  SELECT ARRAY[
    1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160,
    200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000, 25000, 31500, 40000,
    50000, 63000
  ] AS upper
)
SELECT endpoint, status, scoped.read_kind, period,
       sum(request_count) AS requests,
       min(bounds.upper[slots.p50]) AS p50_ms,
       min(bounds.upper[slots.p90]) AS p90_ms,
       max(duration_ms_max) AS max_ms,
       round(sum(duration_ms_sum) / sum(request_count), 1) AS mean_ms,
       round(sum(db_ms_sum) / nullif(sum(db_ms_requests), 0), 1) AS mean_db_ms
FROM scoped
JOIN slots USING (endpoint, status, period)
CROSS JOIN bounds
WHERE slots.read_kind IS NOT DISTINCT FROM scoped.read_kind
GROUP BY endpoint, status, scoped.read_kind, period
ORDER BY endpoint, status, scoped.read_kind, period;
```

### Against the log

The same totals the log lines give, by hour. Compare whole hours after the
deploy, and leave out the current one, whose last minute is not stored yet.

```sql
SELECT to_char(bucket_start AT TIME ZONE 'UTC', 'MM-DD HH24') AS hour,
       endpoint, status, read_kind,
       count(DISTINCT writer_id) AS processes,
       sum(request_count) AS requests,
       sum(duration_ms_sum) AS duration_ms,
       max(duration_ms_max) AS max_ms,
       sum(db_ms_sum) AS db_ms,
       sum(respond_ms_sum) AS respond_ms,
       sum(response_bytes_sum) AS bytes
FROM web_request_timings
WHERE bucket_start >= now() - interval '6 hours'
GROUP BY bucket_start, endpoint, status, read_kind
ORDER BY bucket_start, endpoint, status, read_kind;
```

```bash
railway logs -e test -s web --json -n 5000 --since 6h | node -e '
const groups = new Map(); let lines = 0;
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "http_request") continue;
  lines++;
  const at = new Date(r.time).toISOString();
  const hour = at.slice(5, 10) + " " + at.slice(11, 13);
  const key = [hour, r.endpoint, r.status, r.readKind ?? ""].join("|");
  const g = groups.get(key) ?? { hour, endpoint: r.endpoint, status: r.status,
    read_kind: r.readKind ?? null, requests: 0, duration_ms: 0, max_ms: 0,
    db_ms: null, respond_ms: null, bytes: null };
  g.requests++; g.duration_ms += r.durationMs;
  g.max_ms = Math.max(g.max_ms, r.durationMs);
  for (const [to, from] of [["db_ms", "dbMs"], ["respond_ms", "respondMs"],
    ["bytes", "responseBytes"]])
    if (r[from] !== undefined) g[to] = (g[to] ?? 0) + r[from];
  groups.set(key, g);
}
console.table([...groups.keys()].sort().map((key) => groups.get(key)));
console.log(lines, "http_request lines read; one fetch holds at most 5000");'
```

A fetch covers one deployment and at most 5000 lines, so an hour with a deploy
in it, or cut off at the start of the fetch, shows fewer requests in the log
than in the table. A `web_request_timings_left_out` line, or a process that was
killed, explains the opposite.

### Rows a day

```sql
SELECT date_trunc('day', bucket_start, 'UTC') AS day,
       count(*) AS rows,
       count(DISTINCT writer_id) AS processes,
       sum(request_count) AS requests
FROM web_request_timings
GROUP BY 1
ORDER BY 1;
```

Rows follow how many different endpoints and statuses were used in an hour, not
how many requests there were, so polling adds none.
