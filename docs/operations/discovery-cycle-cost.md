# Discovery cycle cost

What a search's discovery run spent, cycle by cycle, without reading a
deployment log (#883). Every query here is read-only.

A search sweeps a guild roster in **cycles**, each with its own request cap.
Cycle 1 publishes the first dossier, and each later cycle, a continuation,
picks up from the cursor the last one left. Together they are the run's
**chain**, so `discovery_run_id` names the chain.

## The table

`discovery_cycle_costs` has one row for every `discovery_run` line the worker
logs, written at the same moment from the same figures. A failed or retried
attempt has its own line, so it has its own row.

`reservation_id` is the sweep reservation the cycle ran on. It is **null for an
attempt that ended without holding one**: Raider.IO failed first, the hourly
budget made it wait, the sweep was not due, or there was nothing left to
continue. Those rows are kept because the run spent the time, and because a
chain that keeps failing before its sweep would otherwise look idle. A
reservation normally has one row; it has two when an attempt could not release
it and the retry carried on with it. The first row for a reservation's attempt
is never replaced.

Rows are kept for **28 days**, like
[evidence run costs](evidence-run-cost.md), and pruned by the same hourly
cleanup, which logs `removedDiscoveryCycleCosts`.

The table holds counts, times and closed sets only. It does not repeat what is
stored elsewhere:

| Fact                                        | Where it is                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| Request cap, and requests charged to budget | `fingerprint_sweep_reservations.request_cap`, `used_count`                     |
| Whether the cycle published, and its limit  | `published`, `limitation_code`, `release_reason` there                         |
| How long it waited for the hourly budget    | `fingerprint_sweep_admissions.requested_at` to the reservation's `admitted_at` |
| When the chain finished                     | `discovery_runs.sweep_sealed_at`                                               |

### Reading the columns

**Null means not measured, never zero.** Sums skip nulls, so a total covers the
attempts that measured it.

| Column                               | `discovery_run` field             | Meaning                                                                                                     |
| ------------------------------------ | --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `reservation_id`                     | `fingerprintReservationId`        | Above                                                                                                       |
| `attempt`                            | `attempt`                         | The run's attempt. Continuations restart from the run's own, so it is not unique in a chain                 |
| `continuation`                       | `fingerprintContinuation`         | False for cycle 1 and its retries                                                                           |
| `cycle_index`                        | `fingerprintCycleIndex`           | Cycles the run had published, plus one. A failed cycle and its retry share it                               |
| `outcome`                            | `outcome`                         | How the attempt ended                                                                                       |
| `failure`, `failure_status`          | `failure`, `status`               | Why a read failed. Beside `snapshot`, what ended a published cycle early                                    |
| `requests_used`                      | `fingerprintUsedRequests`         | Sweep requests handed to the Blizzard client. 0 is real: none were sent                                     |
| `historical_guilds`                  | `fingerprintHistoricalGuilds`     | Former guilds whose rosters the cycle was given to read                                                     |
| `eligible_candidates`                | `fingerprintEligibleCandidates`   | Characters the cycle had to read. A continuation counts from its cursor                                     |
| `remaining_candidates`               | `fingerprintRemainingCandidates`  | Those still past the cursor when it ended                                                                   |
| `duration_ms`                        | `durationMs`                      | The whole attempt: Raider.IO, setup, sweep and publishing                                                   |
| `queue_wait_ms`                      | `queueWaitMs`                     | From the job being queued to it starting                                                                    |
| `setup_ms`                           | `fingerprintSetupMs`              | The root's and former guilds' reads, before any candidate                                                   |
| `sweep_ms`                           | `fingerprintSweepMs`              | Reading the candidates. Publishing is not in it                                                             |
| `blizzard_calls`, `blizzard_call_ms` | `blizzardCalls`, `blizzardCallMs` | Calls, and each one's own time added up. Calls overlap, so this exceeds elapsed time                        |
| `blizzard_max_call_ms`               | `blizzardMaxCallMs`               | The longest call                                                                                            |
| `blizzard_limiter_wait_ms`           | `blizzardLimiterWaitMs`           | Time calls queued in our own rate limiter, added up. Not in the two above                                   |
| `blizzard_fingerprint_…`             | `blizzardFingerprint…`            | Where the fingerprint reads' part of `blizzard_call_ms` went. [Below](#where-a-fingerprint-reads-time-goes) |
| `db_calls`, `db_ms`                  | `dbCalls`, `dbMs`                 | Repository calls, and the elapsed time they were charged                                                    |

- One Blizzard call can send several requests, so `requests_used` is higher than
  `blizzard_calls`.
- Setup and sweep are null when the attempt never got that far. A root Blizzard
  does not know has a setup but no candidates, so its candidate counts are null.
- The log leaves out a `blizzard` or `db` field nothing measured; here it is
  null.
- `cycle_index` is null for a continuation that found no chain of its own
  (`continuation_without_cursor`, `continuation_superseded`).
- `remaining_candidates` is what the sweep left. If the cycle then failed to
  publish, the cursor did not move and the next cycle starts from the same place.
  It normally equals the next cycle's `eligible_candidates`; a difference is the
  guild's roster changing in between.
- `outcome` `unknown` is an attempt another delivery took over part-way.

### Where a fingerprint read's time goes

A candidate's fingerprint read is one request for its achievements, about
1.9 MB of JSON. These columns split that request (#718). They cover the root's
and the candidates' fingerprint reads and nothing else: a roster read is in
`blizzard_calls` and `blizzard_call_ms` only.

| Column                                    | `discovery_run` field                 | Meaning                                                                                                |
| ----------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `blizzard_fingerprint_requests`           | `blizzardFingerprintRequests`         | Requests sent. A read sent again after a refused token counts twice                                    |
| `blizzard_fingerprint_response_ms`        | `blizzardFingerprintResponseMs`       | From sending each request to its headers                                                               |
| `blizzard_fingerprint_body_ms`            | `blizzardFingerprintBodyMs`           | From the headers to the whole body, decompressed. Successful answers only                              |
| `blizzard_fingerprint_parses`             | `blizzardFingerprintParses`           | Bodies that arrived whole and were parsed                                                              |
| `blizzard_fingerprint_parse_ms`           | `blizzardFingerprintParseMs`          | From the whole body to its fingerprint: waiting for a parser thread, the parse, and collecting it      |
| `blizzard_fingerprint_max_pending_parses` | `blizzardFingerprintMaxPendingParses` | The most parses the threads owed, across every sweep, as one of this cycle's was handed over, included |

- **The three times add up to how long the reads held their limiter slots.** What
  is left of `blizzard_call_ms` is the roster reads, any wait for an access
  token (one a day, and one after a refusal), and up to a millisecond or so of
  rounding a read. `blizzard_limiter_wait_ms` is outside all of it.
- **A read that fails** leaves its time in the part it had reached. A 404, a
  429, a refused token or a connection that failed is response time only; a body
  cut short, or stalled until the deadline, is body time. A failed parse is
  still a parse.
- **A cancelled read** counts up to when it was cancelled. One cancelled before
  it was sent counts nowhere here.
- **A parse on the main thread**, because no thread could take it, is parse time.
  It is not in the pending count, so 0 there means that no thread was handed
  one. The worker logs `fingerprint_parser_fallback` for it.
- **All three are timed on the main thread**, so each includes any wait for a
  busy one. If all three rise together, read `eventLoopUtilization` and
  `eventLoopDelayMaxMs` on the `discovery_run` line before blaming Blizzard.
- Null when the cycle sent no fingerprint request, for a part none reached, and
  for every row from before #718.

### Attempts with no row

A row is written after the snapshot, and never fails or holds up a run: it is
given one second, takes no sweep lock, and is not retried. So a row can be
missing when:

- the write failed, or took over a second and never landed. The worker logs
  `discovery_cycle_cost_record_failed`, and the `discovery_run` line still has
  the figures;
- the worker was killed outright, which logs nothing. Its reservation is
  released later as `delivery_abandoned`;
- the database crashed within about 0.6 s of the write.

Runs from before #883 have none, and are not filled in.

## One chain, cycle by cycle

Put the `runId` of any `discovery_run` line in place of `<runId>`:

```sql
SELECT cost.recorded_at, cost.cycle_index AS cycle, cost.continuation AS cont,
       cost.attempt, cost.outcome, cost.failure, cost.failure_status AS status,
       cost.requests_used AS used, reservation.used_count AS charged,
       reservation.request_cap AS cap,
       cost.historical_guilds AS guilds,
       cost.eligible_candidates AS eligible,
       cost.remaining_candidates AS remaining,
       cost.queue_wait_ms, cost.duration_ms, cost.setup_ms, cost.sweep_ms,
       cost.blizzard_calls, cost.blizzard_call_ms, cost.blizzard_max_call_ms,
       cost.blizzard_limiter_wait_ms, cost.db_calls, cost.db_ms,
       cost.reservation_id
FROM discovery_cycle_costs cost
LEFT JOIN fingerprint_sweep_reservations reservation
  ON reservation.id = cost.reservation_id
WHERE cost.discovery_run_id = '<runId>'
ORDER BY cost.id;
```

## Each chain, added up

One row per chain over the last day. For one chain, replace the `WHERE` line
with `WHERE run.id = '<runId>'`.

```sql
SELECT run.id AS run_id,
       run.status::text AS status,
       count(*) AS attempts,
       count(DISTINCT cost.reservation_id)
         FILTER (WHERE reservation.published) AS published_cycles,
       count(*) FILTER (WHERE cost.failure IS NOT NULL) AS with_failure,
       max(cost.eligible_candidates)
         FILTER (WHERE NOT cost.continuation) AS candidates,
       (array_agg(cost.remaining_candidates ORDER BY cost.id DESC)
         FILTER (WHERE cost.remaining_candidates IS NOT NULL))[1] AS remaining,
       sum(cost.requests_used) AS requests_used,
       sum(cost.duration_ms) AS working_ms,
       sum(cost.queue_wait_ms) AS queue_wait_ms,
       sum(cost.setup_ms) AS setup_ms,
       sum(cost.sweep_ms) AS sweep_ms,
       sum(cost.blizzard_calls) AS blizzard_calls,
       sum(cost.blizzard_call_ms) AS blizzard_call_ms,
       round(sum(cost.blizzard_call_ms)::numeric
         / nullif(sum(cost.blizzard_calls), 0), 1) AS blizzard_mean_call_ms,
       max(cost.blizzard_max_call_ms) AS blizzard_max_call_ms,
       sum(cost.blizzard_limiter_wait_ms) AS blizzard_limiter_wait_ms,
       sum(cost.db_calls) AS db_calls,
       sum(cost.db_ms) AS db_ms,
       round(extract(epoch FROM run.completed_at - run.created_at), 1)
         AS first_dossier_s,
       round(extract(epoch FROM run.sweep_sealed_at - run.created_at), 1)
         AS sealed_s
FROM discovery_cycle_costs cost
JOIN discovery_runs run ON run.id = cost.discovery_run_id
LEFT JOIN fingerprint_sweep_reservations reservation
  ON reservation.id = cost.reservation_id
WHERE run.created_at >= now() - interval '1 day'
GROUP BY run.id
ORDER BY run.created_at DESC;
```

- `working_ms` is time a worker spent on the chain. `sealed_s` is what the whole
  chain took, waits included, and is null until it seals.
- `first_dossier_s` is when the run ended, which for a failed run is not a
  dossier. Read it with `status`.
- A run older than the 28 days, or one still going, is only partly added up.
- `requests_used` is not budget spent. Requests are charged in blocks, so the
  budget is `used_count` on the reservations.

## Fast and slow cycles

Where the fingerprint reads of each cycle in the last day spent their time,
slowest first:

```sql
SELECT cost.discovery_run_id AS run_id, cost.cycle_index AS cycle,
       cost.blizzard_fingerprint_requests AS requests,
       cost.blizzard_fingerprint_parses AS parses,
       round(cost.blizzard_fingerprint_requests * 1000.0
         / nullif(cost.sweep_ms, 0), 1) AS per_second,
       round(cost.blizzard_call_ms::numeric
         / nullif(cost.blizzard_calls, 0)) AS mean_call_ms,
       round(cost.blizzard_fingerprint_response_ms::numeric
         / cost.blizzard_fingerprint_requests) AS response_ms,
       round(cost.blizzard_fingerprint_body_ms::numeric
         / nullif(cost.blizzard_fingerprint_parses, 0)) AS body_ms,
       round(cost.blizzard_fingerprint_parse_ms::numeric
         / nullif(cost.blizzard_fingerprint_parses, 0), 1) AS parse_ms,
       cost.blizzard_fingerprint_max_pending_parses AS deepest,
       cost.blizzard_limiter_wait_ms AS limiter_wait_ms,
       cost.blizzard_call_ms
         - coalesce(cost.blizzard_fingerprint_response_ms, 0)
         - coalesce(cost.blizzard_fingerprint_body_ms, 0)
         - coalesce(cost.blizzard_fingerprint_parse_ms, 0) AS other_call_ms
FROM discovery_cycle_costs cost
WHERE cost.recorded_at >= now() - interval '1 day'
  AND cost.blizzard_fingerprint_requests > 0
ORDER BY mean_call_ms DESC, cost.id;
```

Compare cycles of the same run, leaving out those with few requests, and see
which part makes up the difference in `mean_call_ms`:

- **`response_ms`**: Blizzard was slow to answer. Nothing in the worker changes
  that.
- **`body_ms`**: bodies were slow to arrive. That is the network, or
  decompression waiting its turn.
- **`parse_ms`**, with `deepest` above the pool's four threads: parses queued.
  One takes a thread roughly 5 to 12 ms, so a mean well above that is mostly
  waiting. The threads' own busy time is `parserEventLoopActiveMs` on the
  `discovery_run` line.
- **All three**: the main thread was busy, as above.

`per_second` counts the root's read, which is setup, against `sweep_ms`; for a
full cycle that changes nothing. `other_call_ms` is the roster reads and the
rest listed above.

## Reservations with no row

Sweep cycles that ended in the last day and left no cost:

```sql
SELECT reservation.id, admission.discovery_run_id, admission.dispatch_kind,
       reservation.admitted_at, reservation.release_reason,
       reservation.used_count
FROM fingerprint_sweep_reservations reservation
JOIN fingerprint_sweep_admissions admission
  ON admission.id = reservation.admission_id
WHERE reservation.released_at >= now() - interval '1 day'
  AND NOT EXISTS (
    SELECT 1 FROM discovery_cycle_costs cost
    WHERE cost.reservation_id = reservation.id
  )
ORDER BY reservation.admitted_at DESC;
```

`delivery_abandoned` here is a killed worker. A cycle that ended in the last
second may still be writing its row.

## Checking a run against its log lines

The rows and the log lines of one run, side by side:

```bash
railway logs -e test -s worker --json -n 5000 --since 24h | node -e '
const lines = [];
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event === "discovery_run" && r.runId === process.argv[1]) lines.push(r);
}
console.table(lines.sort((a, b) => a.time - b.time).map((r) => ({
  cycle: r.fingerprintCycleIndex, cont: r.fingerprintContinuation,
  attempt: r.attempt, outcome: r.outcome, failure: r.failure,
  used: r.fingerprintUsedRequests, charged: r.fingerprintChargedRequests,
  guilds: r.fingerprintHistoricalGuilds,
  eligible: r.fingerprintEligibleCandidates,
  remaining: r.fingerprintRemainingCandidates,
  queue_wait_ms: r.queueWaitMs, duration_ms: r.durationMs,
  setup_ms: r.fingerprintSetupMs, sweep_ms: r.fingerprintSweepMs,
  blizzard_calls: r.blizzardCalls, blizzard_call_ms: r.blizzardCallMs,
  blizzard_max_call_ms: r.blizzardMaxCallMs,
  blizzard_limiter_wait_ms: r.blizzardLimiterWaitMs,
  fingerprint_requests: r.blizzardFingerprintRequests,
  fingerprint_response_ms: r.blizzardFingerprintResponseMs,
  fingerprint_body_ms: r.blizzardFingerprintBodyMs,
  fingerprint_parses: r.blizzardFingerprintParses,
  fingerprint_parse_ms: r.blizzardFingerprintParseMs,
  fingerprint_max_pending_parses: r.blizzardFingerprintMaxPendingParses,
  db_calls: r.dbCalls, db_ms: r.dbMs,
  reservation_id: r.fingerprintReservationId
})));' "<runId>"
```

Its columns have the first query's names, and the table's own for the
fingerprint parts, less their `blizzard_`. There should be one line for each
row, in the same order, with the same figures. `railway logs` reads one
deployment at a time, so a chain that ran across a deploy needs both.
