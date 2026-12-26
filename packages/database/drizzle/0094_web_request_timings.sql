-- How long web requests took, kept after their `http_request` lines have
-- rotated away (#867). One row per UTC hour, endpoint, status, kind of dossier
-- read and web process, holding totals: `writer_id` is drawn at random when a
-- process starts and names nothing else. `duration_counts` is a histogram over
-- the fixed bounds in web-request-timings.ts, so rows can be added together
-- and a percentile read from the sum. Counts, times and fixed names only. A
-- null sum is a figure no request in the row measured, never zero.
CREATE TABLE web_request_timings (
  bucket_start timestamptz NOT NULL,
  endpoint text NOT NULL,
  status smallint NOT NULL,
  read_kind text,
  writer_id uuid NOT NULL,
  request_count integer NOT NULL,
  duration_ms_sum bigint NOT NULL,
  duration_ms_max integer NOT NULL,
  duration_counts integer[] NOT NULL,
  db_ms_sum bigint,
  db_ms_requests integer NOT NULL,
  assemble_ms_sum bigint,
  assemble_ms_requests integer NOT NULL,
  respond_ms_sum bigint,
  respond_ms_requests integer NOT NULL,
  raiderio_rankings_ms_sum bigint,
  raiderio_rankings_ms_requests integer NOT NULL,
  blizzard_ms_sum bigint,
  blizzard_ms_requests integer NOT NULL,
  response_bytes_sum bigint,
  response_bytes_requests integer NOT NULL,
  cache_failures_sum bigint,
  cache_failures_requests integer NOT NULL,
  CONSTRAINT web_request_timings_key
    UNIQUE NULLS NOT DISTINCT
    (bucket_start, endpoint, status, read_kind, writer_id),
  CONSTRAINT web_request_timings_hour_check
    CHECK (extract(epoch FROM bucket_start) % 3600 = 0),
  -- A fixed route name. A path or anything with a parameter cannot match.
  CONSTRAINT web_request_timings_endpoint_check
    CHECK (endpoint ~ '^[a-z]+(_[a-z]+)*$'),
  CONSTRAINT web_request_timings_read_kind_check
    CHECK (read_kind IN ('initial', 'full')),
  CONSTRAINT web_request_timings_duration_counts_check
    CHECK (cardinality(duration_counts) = 47),
  CONSTRAINT web_request_timings_unmeasured_check CHECK (
    (db_ms_sum IS NULL) = (db_ms_requests = 0)
    AND (assemble_ms_sum IS NULL) = (assemble_ms_requests = 0)
    AND (respond_ms_sum IS NULL) = (respond_ms_requests = 0)
    AND (raiderio_rankings_ms_sum IS NULL) = (raiderio_rankings_ms_requests = 0)
    AND (blizzard_ms_sum IS NULL) = (blizzard_ms_requests = 0)
    AND (response_bytes_sum IS NULL) = (response_bytes_requests = 0)
    AND (cache_failures_sum IS NULL) = (cache_failures_requests = 0)
  )
);
