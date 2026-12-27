# Evidence run cost

What an evidence run actually spends, and how to settle the points budget from
it without reading a deployment log.

`EVIDENCE_POINTS_RESERVE`, `EVIDENCE_REQUEST_CAP` and
`EVIDENCE_PARSE_REQUEST_CAP` all carve up the same hourly Warcraft Logs
allowance, and all three are set from measured run cost. Until #342 that
measurement existed only as an `event="evidence_job"` line in the worker's
deployment logs, which `railway logs` serves for the current deployment alone —
so re-deriving any of the three meant iterating deployment ids and grepping
each. `character_evidence_run_costs` makes it a query.

## The table

One row per **attempt**, keyed `(run_id, attempt)`. A retry pays for its own
collection, so collapsing a run's attempts would hide exactly the spend the
retry cost ceiling is set from.

The row is opened as `running` just before the attempt collects anything, and
replaced when it ends (#890). The final row is written from the same record the
`evidence_job` log line is built from, at the same moment, so the two can never
disagree. It carries no region, realm or name: it is reachable from the run
only by id.

Retention is **28 days**, swept by the worker's maintenance cleanup. Weeks, not
years, and deliberately: the question is always _what does a run cost now_, and
an older row describes a configuration that no longer runs. Keeping those
around would re-open the trap this table was built to close.

Since #554 the table is also read by the dossier, not only by people: a stale
read queues a light run instead of a full one only when a published run's
Raider.IO lookup answered (`raiderio_historic_outcome = 'evidence'`) within
the last seven days. Retention must stay above that week, or a settled
character falls back to a full run before the week is out.

### Cancelled attempts

A deploy that stops a running attempt leaves it no time to measure its spend or
write its cost. The opening row is what remains:

- `running`: the attempt has not recorded its end. It may still be working, or
  be waiting for its retry. **Never count it as finished.**
- `cancelled`: the attempt ended without recording a cost. The five-minute
  evidence sweep sets this once the run has moved to a later attempt or is no
  longer active, so a run that never gets another attempt is covered too. The
  sweep's log line counts them in `cancelledRunCosts`.

Both hold what was known at the start: the caps, the credentials class, the
origin, the opening allowance reading, and the queue and slot waits. The spend,
the closing reading, every request count, every limitation code and the other
timings are null.
**They are unknown, never zero.** Their `recorded_at` is when the row was
opened; a finished row's is when the attempt ended.

`cancelled` is nearly always a deploy, but it also covers a hard-killed worker
and an attempt whose final cost write failed. The log tells them apart: a
deploy logs `evidence_job` with `outcome: "cancelled"`, a failed write logs
`evidence_run_cost_record_failed`, and a hard kill logs nothing.

An attempt stopped before its row was opened leaves none. It had at most read
its opening allowance and identity. One whose opening write failed
also leaves none, and one whose write took over a second may not; both log
`evidence_run_cost_open_failed`.
Attempts cancelled before #890 left no row and are not backfilled.

### Reading the columns

- `points_spent` is the run's own delta. **Null means unavailable** — the
  allowance could not be read, or the attempt outlasted the hourly reset (see
  [Within a row: the reset](#within-a-row-the-reset)) — and is never a zero. A
  run that genuinely spent nothing reads `0`. Do not `coalesce` the two
  together; every query below counts the measured rows separately for this
  reason.
- `points_reset_in_seconds_before` is the opening reading's countdown to the
  hourly reset (#888). Null when the allowance could not be read, and on every
  row recorded before #888 — whose `points_spent` was never checked against
  the reset and may be negative or understated.
- `request_cap_used` and `parse_request_cap_used` are the caps the run was
  _given_, which since #320 are not the caps that are configured: the scan cap
  scales to the reported allowance. These two plus `credentials` are the
  grouping key — a distribution not grouped by them is an average across
  different budgets.
- `limitation_code` and `parse_limitation_code` say _why_ a run fell short.
  `outcome` alone tells you a run was limited but not by what, and the cost of
  a run that hit parse drift is not the cost of a clean one.
- `raiderio_limitation_code` and `limitation_query` say why where those two do
  not (#891). **Null on an older row means not recorded, not that nothing fell
  short.** See [Why a run was partial](#why-a-run-was-partial).

## Settling the reserve

The distribution of per-run spend over the last day, grouped by the
configuration in force. This is the query #342 asks for; everything else here
is a check on whether its rows can be trusted.

```sql
SELECT credentials,
       request_cap_used,
       parse_request_cap_used,
       limitation_code,
       parse_limitation_code,
       count(*) AS attempts,
       count(points_spent) AS measured,
       round(
         percentile_cont(0.5) WITHIN GROUP (ORDER BY points_spent)::numeric, 2
       ) AS p50,
       round(
         percentile_cont(0.9) WITHIN GROUP (ORDER BY points_spent)::numeric, 2
       ) AS p90,
       round(max(points_spent)::numeric, 2) AS max_spent,
       count(*) FILTER (
         WHERE points_spent IS NOT NULL
           AND points_remaining_before IS NOT NULL
           AND points_remaining_after IS NOT NULL
           AND abs(
                 points_spent
                 - (points_remaining_before - points_remaining_after)
               ) > 0.01
       ) AS window_moved,
       count(*) FILTER (
         WHERE points_spent IS NULL
           AND points_remaining_before IS NOT NULL
           AND points_remaining_after IS NOT NULL
           AND points_reset_in_seconds_before IS NOT NULL
       ) AS reset_crossed,
       count(*) FILTER (
         WHERE points_spent IS NOT NULL
           AND points_reset_in_seconds_before IS NULL
       ) AS reset_unchecked
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '1 day'
  AND outcome <> 'running'
GROUP BY credentials, request_cap_used, parse_request_cap_used,
         limitation_code, parse_limitation_code
ORDER BY attempts DESC;
```

`attempts` minus `measured` is how many rows in that group have no spend
reading at all, cancelled attempts included. The percentiles are over the
measured rows only, because PostgreSQL's ordered-set aggregates skip nulls — which is the behaviour wanted
here, and the reason the two counts are reported side by side rather than one
being inferred from the other.

`window_moved`, `reset_crossed` and `reset_unchecked` are explained below. A
group with a non-zero `window_moved` or `reset_unchecked` is not a clean
sample. `reset_crossed` rows are already out of `measured` and the
percentiles; the count says how many expensive, long attempts the sample is
missing, which matters because they are the ones most likely to outlast the
hour.

## Why three spend columns, not one

`points_spent`, `points_remaining_before` and `points_remaining_after` look
redundant. They are not, and the next person to read this schema will be
tempted to drop one, so: **keep all three.** They are what make a contaminated
measurement detectable by query instead of by somebody eventually noticing that
the arithmetic does not work. That has already produced three wrong numbers —
a 63.13-point per-page scan cost, a 2,998-point scan estimate, and the reserve
sample taken under a parse cap of 48.

The checks are different, and the difference matters when deciding whether to
throw a sample away.

### Within a row: the limit changed

`points_spent` is the delta of the account's `pointsSpentThisHour`;
`points_remaining_*` is `limitPerHour - pointsSpentThisHour` at each end. So
`points_spent = points_remaining_before - points_remaining_after` holds **by
construction**, as long as the reported limit is the same at both readings.

A non-zero residual therefore means the account's limit changed between them.
That is the `window_moved` column above, and it is **all** it detects. The
spend itself is still the run's — the counter did not move — but the run was
capped against a different allowance from the one it finished under, so it is
not a sample of the configuration it is grouped by.

Before #888 this section said the residual also caught the hourly reset. It
cannot: the reset moves `pointsSpentThisHour`, and the remaining readings are
derived from the same counter, so they move with it and the residual stays
zero. On `prod` in the week to 2026-09-30 it read zero on all 976 rows while
seven rows held negative spend totalling −52,047 points.

Note what this check does **not** catch either: another run spending against
the same counter inflates both readings equally, so the residual stays zero.
For that, use [Across rows](#across-rows-something-else-spent).

### Within a row: the reset

`pointsSpentThisHour` restarts at the hourly reset, so a delta taken across it
is the new hour's spend minus the old hour's: negative when the old hour had
spent more, and positive but **understated** otherwise. The second case looks
exactly like a clean row, which is why the readings alone cannot be trusted to
catch it.

Since #888 the handler checks time instead. It stores the opening reading's
countdown as `points_reset_in_seconds_before`, and records `points_spent` as
null — unavailable, never a negative number or a zero — when the time from
just before the opening read to just after the closing read reaches that
countdown less one second. The second covers upstream reporting whole seconds
without saying how it rounds; the clock is started early and stopped late for
the same reason. Both err towards an unmeasured row rather than a corrupt one.

That is the `reset_crossed` column: both readings present, the countdown
present, and no spend. `reset_unchecked` is a measured row with no countdown —
a row from before #888, whose spend may be negative or understated. Settle
nothing from a window that still holds those.

`duration_ms` is not a substitute for re-deriving the check: it spans the whole
attempt, including the publish after the closing read, so a row with
`duration_ms` past the countdown can still be a clean measurement.

### Across rows: something else spent

Runs against the worker's own credentials all draw on one hourly counter.
Ordered by time, each attempt's `points_remaining_before` should therefore sit
one point below the previous attempt's `points_remaining_after`, and a wider
**drop** is spend by something this table did not record — a concurrent run,
another deployment, or a person with the same credentials. Any per-run cost
derived from a window containing one is contaminated.

A **rise** is the hourly reset refilling the allowance, which is expected and
is not flagged.

#### The one point

Reading the allowance is itself a metered Warcraft Logs request. Every run
opens by reading it, and that request's own point lands between the previous
run's closing reading and this run's opening one — so a perfectly clean
handover shows a gap of exactly 1, not 0.

That is the `- 1` in the query below. Measured, not assumed:
twelve consecutive handovers in `prod` on 2026-09-19 were each exactly 1.00,
on a worker running strictly serially with nothing else holding the
credentials.

`raw_gap` is reported beside the adjusted figure so the constant stays
visible. If **every** row is off by the same non-zero amount, suspect the
constant rather than the runs — an upstream that started charging differently
for `rateLimitData` would look exactly like that, and a uniform offset is
never what real contamination looks like.

```sql
WITH attempts AS (
  SELECT *,
         count(*) FILTER (WHERE outcome = 'cancelled') OVER (
           ORDER BY recorded_at, run_id, attempt
         ) AS cancelled_so_far
  FROM character_evidence_run_costs
  WHERE recorded_at >= now() - interval '1 day'
    AND credentials IN ('own', 'service_fallback')
),
handovers AS (
  SELECT recorded_at,
         run_id,
         attempt,
         points_remaining_before,
         lag(points_remaining_after) OVER w AS previous_remaining_after,
         cancelled_so_far - lag(cancelled_so_far) OVER w AS cancelled_between
  FROM attempts
  WHERE points_remaining_before IS NOT NULL
    AND points_remaining_after IS NOT NULL
  WINDOW w AS (ORDER BY recorded_at, run_id, attempt)
)
SELECT recorded_at,
       run_id,
       attempt,
       points_remaining_before,
       previous_remaining_after,
       round(
         (previous_remaining_after - points_remaining_before)::numeric, 2
       ) AS raw_gap,
       round(
         (previous_remaining_after - points_remaining_before - 1)::numeric, 2
       ) AS unaccounted_spend,
       cancelled_between
FROM handovers
ORDER BY recorded_at, run_id, attempt;
```

A row whose `unaccounted_spend` is above about `0.01` is the marker. Scoped to
`own` and `service_fallback` on purpose: a visitor's run draws on their own
account's counter, so its readings are not comparable to the worker's or to each
other's.

`cancelled_between` is how many cancelled attempts opened between the two
readings (#890). When it is above zero, the gap holds their spend: suspect the
deploy that stopped them before an outsider. [What a cancelled attempt
spent](#what-a-cancelled-attempt-spent) bounds how much.

One more reading of a wide gap, worth knowing before blaming a third party:
an attempt whose closing measurement failed has a null `points_remaining_after`
and drops out of this query entirely, so the comparison then spans _two_
handovers and the attempt in between. Its spend is genuinely unaccounted for —
that is why it is flagged — but the culprit is a run this table knows about
and failed to measure, not an outsider. Check the distribution query's
`attempts` against `measured` for the same window before concluding anything
else.

Settle the reserve from a window whose `window_moved` and `reset_unchecked`
are zero and whose `unaccounted_spend` is clean. A sample that fails any of
these checks describes something other than what one run costs.

## What one request costs

Warcraft Logs publishes no price per field, so the per-request figures come
from measuring one request at a time: read the allowance, send the request,
read it again, and take the delta less the one point of the second read.
Measured on 2026-09-26 (#538) with the worker's credentials. Each figure was
repeated three times and matched to the hundredth of a point, so nothing else
spent in between.

| Request                                | Every actor | `actors(type: "Player")` |
| -------------------------------------- | ----------- | ------------------------ |
| History page (`RecentReports`, 10)     | 20.81       | 20.81                    |
| Hydrated report (`ReportByCode`)       | 2.07        | 2.07                     |
| History page complexity, at 50 reports | 81,254      | 81,254                   |

**Asking only for players saves nothing.** #525 made that change; the report
used lost 1,040 of its 2,829 actors and cost the same. The saving is response
size, not points.

Points are charged per report, not per response size. A hydrated report cost
2.07 across six reports of 31 to 77 fights and 32 to 1,789 player actors (one
read 2.10). A history page is linear in its page size: 2.09 for one report,
10.41 for five, 20.81 for ten, 41.73 for twenty and 52.19 for twenty-five,
which is about 2.08 a report. An earlier figure of about 6 a hydrated report
does not reproduce; the 2026-09-23 research note had about 2.2.

Query complexity is scored from the query's shape, not its data. It is about
1,625 a report, identical with either actor selection, so the 50,000 ceiling
admits at most 30 reports a page. A query over the ceiling is rejected and
still costs one point.

`REPORTS_PER_PAGE` therefore stays at 10. A larger page would fit, but it
saves no points because they scale by report. It would also:

- move every stored history cursor, because the cursor is a page number;
- make a light refresh, which reads one page, cost more;
- change what a request is worth against `EVIDENCE_REQUEST_CAP`, which is
  counted in requests and was sized at 30 points a page.

The one thing it would save is round trips.

### Which parts of a report are charged

Measured on 2026-09-27 (#712), the same way. Every request costs at least one
point, and a report is charged per part that is loaded, not per field:

| Selection                                           | Points |
| --------------------------------------------------- | ------ |
| Any request (the floor)                             | 1      |
| 10 reports, `code startTime zone owner guild` only  | 1      |
| 100 reports, the same fields                        | 2.03   |
| 10 reports with `fights`                            | 10.11  |
| 10 reports with `masterData`                        | 10.11  |
| 10 reports with both                                | 20.11  |
| 10 `report(code)` aliases with both, in one request | 20     |
| `rankedCharacters`, once `fights` is loaded         | 0      |

Filters do not change it: `fights(difficulty: 5)` costs the same as `fights`.

Since #784 every server these requests select, a ranked character's included,
also gives its `slug`, `name`, `normalizedName` and region, which is how a
log's own spelling of a realm is matched. No request was added, but the fields
are not free under `rankedCharacters`. The same report query, asked one at a
time in a quiet hour, 1 point of each figure being the allowance reading
(2026-12-26):

| Report | `server { slug name }` | With `normalizedName region { slug }` |
| ------ | ---------------------- | ------------------------------------- |
| 1      | 3.00                   | 3.21                                  |
| 2      | 3.00                   | 3.22                                  |
| 3      | 3.00                   | 3.19                                  |

So about 0.2 points a report, which fits 0.01 for each ranked character. Which
of the two fields costs it was not measured, nor was the history page, where
the server is asked for once.

`rankedCharacters` is free only beside `fights`. Beside `masterData` and
`rankings` alone, as in `ReportFightParses`, it costs 0.01 a ranked character:
0.22 for 22 and 0.31 for 31, repeated exactly (2026-09-28). Taking it there to
drop `RankingCharacterIdentities` would save that request's 1 point a run but
add about 0.25 a parse report, so it breaks even at four reports and costs
more at the seven a capped run can reach. It agreed with `character(id)` on all
120 identities sampled, renamed characters included, so the identity proof
would hold; the points are what rule it out.

Only about a third of a character's reports hold a Mythic encounter fight (40
of 117 across six raiders), and nothing else can become a kill or a wipe. So
since #712 a history page selects `fights` without `masterData`, and the actors
of the page's reports that hold a Mythic encounter follow in one aliased
`ReportActors` request. A page of ten costs about 10 points plus one for each
Mythic report, instead of 20.81.

The follow-up is part of reading the page. It is counted apart, in
`history_actor_requests`, and spends none of the scan cap, so
`history_scan_requests` still counts pages and a capped scan reaches as deep
as it did. A page with no Mythic encounter sends none. Rows recorded before
#712 read zero there, because their pages carried actors themselves.

### Fight parses overlap

Since #850 a run has up to four `ReportFightParses` requests in flight, where
it used to wait for each one. It is still one report a request, so the points
are the same. Putting several reports in one request would cost no more by the
table above, though that was measured without `rankings`. It was not chosen
because the client fails a whole document on any GraphQL error, so one private
report would throw away the answers paid for beside it.

- **Caps are unchanged.** `EVIDENCE_PARSE_REQUEST_CAP` counts each request
  before it is sent, zone rankings included, and still keeps one back for
  `RankingCharacterIdentities`.
- **One report's failure is its own.** A private or missing report, one in a
  zone Warcraft Logs ranks nobody in, or one the decoder cannot read leaves
  only its own fights unread. A missing report or an unranked zone reads as
  `parse_unavailable` but schedules no retry, because asking again would meet
  the same answer; anything retryable in the same run still does.
- **Any other failure stops new requests.** A throttle, a timeout, an outage, a
  refused token, or an HTTP 403 or 404 from the API itself does this. The requests already sent are waited for and their
  answers kept, so such a run can send up to three more than it used to, and a
  few more when the failure is slow to show. A timeout also skips the identity
  request, so what was read is not applied and is asked for again.

`fight_parses_requests` still counts one a report and compares with older rows,
except for the second request a former name's report needs (below).
`fightParsesMs` in the `evidence_job` log line does not: it adds up requests
that now overlap, so it can exceed the time the phase took. Use the phase's
wall time instead. The phase opens when its first answer arrives and closes
when the identity answer does, before and after #850 alike.

```sql
-- Set the timestamp to when #850 was deployed.
WITH runs AS (
  SELECT run.completed_at >= timestamptz '2026-12-24 00:00+00' AS after_850,
         cost.fight_parses_requests AS requests,
         cost.points_spent,
         extract(epoch FROM phase.completed_at - phase.started_at) AS wall_s,
         'parse_rate_limited' = ANY (
           coalesce(run.parse_limitation_codes_seen, '{}')
         ) AS throttled
  FROM character_evidence_runs run
  JOIN character_evidence_run_costs cost ON cost.run_id = run.id
  JOIN character_evidence_run_phases phase
    ON phase.run_id = run.id
   AND phase.phase_id = 'warcraft_logs_fight_parses'
  WHERE run.completed_at >= now() - interval '14 days'
    AND run.status IN ('complete', 'partial')
    AND phase.completed_at IS NOT NULL
    -- A retried run's phase spans every attempt.
    AND NOT EXISTS (
      SELECT 1 FROM character_evidence_run_costs other
      WHERE other.run_id = run.id AND other.attempt <> cost.attempt
    )
)
SELECT after_850,
       CASE WHEN requests >= 12 THEN '12+' ELSE '1-11' END AS size,
       count(*) AS runs,
       round(avg(requests)::numeric, 1) AS mean_requests,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY wall_s)::numeric, 1)
         AS wall_p50_s,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY wall_s)::numeric, 1)
         AS wall_p95_s,
       round((sum(wall_s) / sum(requests))::numeric, 2) AS wall_s_a_request,
       count(points_spent) AS points_measured,
       round(avg(points_spent)::numeric, 1) AS mean_points,
       round(100.0 * count(*) FILTER (WHERE throttled) / count(*), 1)
         AS throttled_pct
FROM runs
WHERE requests > 0
GROUP BY after_850, size
ORDER BY size, after_850;
```

Read the `12+` rows for the speed-up; a run of a few reports is over in one
round. A higher `throttled_pct` would mean four at once is too many. Scan depth
moves `mean_points` more than parses do, so compare it only between similar
samples.

### Parses under a former name

A renamed player's ranking rows carry the ID, name and realm of the night, not
the current ones (measured 2026-12-26, #784). So a kill credited through a
former name used to be read as having no parses. Now, when `ReportFightParses`
ranks somebody for the fights asked about and the character's current name is
not among the report's players, one `ReportRankedCharacters` request asks that
report which of its IDs is the character's.

- **Cost: 1 point a request**, measured on 2026-12-26 on three reports of 19 to
  22 ranked characters (#784). Only such a report sends it. A character
  who was never renamed is among the players, so their runs make the same
  requests.
- **Counted** in `fight_parses_requests` and against
  `EVIDENCE_PARSE_REQUEST_CAP`. A run with more of those than reports read has
  met a former name.
- **Asked once.** An answer settles the fight, whether or not it paired
  anybody. An outage, a throttle or a spent cap leaves the fight unread, under
  the usual retries. So does a run whose own character lookup failed for a
  passing reason, since it has no current ID to pair by.
- **Near the cap a run overlaps less.** It keeps a second request back for each
  report still unanswered, so a cap split between several former names finishes
  some reports each run instead of half-reading four. A cap of 2 leaves one
  request, which cannot finish such a report.
- **Not retroactive.** A settled fight recorded as read before this keeps its
  `parses_read_at`, and no run asks for it again. `ops:rebuild` does not change
  that: it clears terminal marks, not that stamp.

### History pages overlap

Since #849 the next page's `RecentReports` is asked for while the current
page's `ReportActors` loads, where a scan used to wait for one and then the
other. Two requests are in flight at most, and pages are decoded in order.

- **A finished scan reads the same pages.** The scan floor, the end of the
  history, the five-page ceiling and the request cap are all known from a
  page's listing, before the next is asked for. A page with no actors to load
  asks for nothing early.
- **At most one page a scan is asked for and thrown away**, about 10 points.
  That happens only when the page before it cannot be read or decoded. The
  request is cancelled if it has not answered, and why it failed, if it did, is
  not reported as the run's. It still counts in `history_scan_requests` and against the cap, and the resume cursor
  stays on the last page decoded. Five pages are well inside what
  `EVIDENCE_POINTS_RESERVE` holds back, so the overlap reads no allowance of
  its own.
- **The gain is the shorter wait of each pair**, usually the actors', for every
  page but the last. It is bounded by the ceiling: at most four waits a scan.

`warcraftLogsHistoryScanMs` and `warcraftLogsHistoryActorsMs` in the
`evidence_job` log line now add up requests that overlap, so use wall time. The
query is under [History page wall time](#history-page-wall-time).

### The opening read

A run's opening allowance and its `ResolveCharacter` travel in one document
since #712: apart they cost a point each, together one. An in-document
`rateLimitData` reports the counter as it stood before that document's own
charge, exactly as a lone `RateLimit` read does. In three repeats each reading
was exactly 1 above the preceding lone read and 1 below the following one. So
`points_remaining_before` means what it meant, the handover gap above stays at
one point, and `points_spent_by_run` falls by the point saved.

A character Warcraft Logs does not know is answered with `character: null`
beside the allowance, in the one document. A GraphQL error fails the whole
document, and what happens next depends on what it said:

| The document failed with         | Then                                               | Requests |
| -------------------------------- | -------------------------------------------------- | -------- |
| `private` or `not_found`         | that is the identity; a lone `RateLimit` follows   | 2        |
| `rate_limited` or `unavailable`  | both are that limitation; nothing more is asked    | 1        |
| `schema_drift` (unreadable body) | a lone `RateLimit`; the run resolves the character | 3        |

The lone read after a private character is what keeps the admission gate from
failing open for every private character. The two requests match what the
opening cost before #712.

## What attendance recovery costs, and what it finds

Guild attendance is searched only for Mythic kills Raider.IO attributes to the
character that no stored or decoded evidence covers (#436). A kill an earlier
run already recovered is not searched for again. Instead, after a fresh scan
that finished (the only kind that publishes complete), the report of every
stored kill outside a terminal raid that the scan did not read is re-read
directly, because a complete publish keeps only what the run finds again
there. That list comes from stored evidence, never from Raider.IO, so a
Raider.IO failure cannot drop what it once helped find. After a full scan, it
is only the kills attendance recovered.

Recovery's requests are counted apart from the history scan:
`guild_report_requests` per page of a guild's reports, and
`report_hydration_requests` per report read, whether a search hit or a re-read.
All three draw on the same scan cap. Rows written before the split read zero in
both, with their recovery counted inside `history_scan_requests`. Rows written
before #712 count recovery's pages in `guild_attendance_requests` instead, and
read zero in `guild_report_requests`.

A search lists the guild's reports that started in the kill's night window:
from 16 hours before the kill to 2 hours after it, the same lead and clock
slack a span is allowed. Nights that overlap are listed once. Each report in
the window that the run has not read is hydrated. A page holds up to 100
reports and costs about 1 point, so a night is usually one request, however
old it is.

Before #712, a search galloped through the guild's attendance: every report
the guild ever logged, newest first, at about a point a report. A night 40
pages back cost about a dozen pages of 25, and the walk had to pass the night
by two days before it could stop. The listing is a superset of attendance
(31 reports against 25 for one guild, none missing, measured 2026-09-28).
What it lacks is attendance's player list, which let a walk skip a report
that did not name the character. So every report on the night is hydrated,
at about 2 points each, where attendance could rule some out. A night rarely
holds more than three.

A hydrated report is decoded under the character's current name. If that credits nothing, it is decoded again under the name the report's `rankedCharacters` gives for the character's Warcraft Logs id, when that name differs (#733). A renamed character's nights from before the rename name them only as they were then. This applies to recovery and to stored-kill re-reads alike: a re-read that decoded to nothing would read as a kill the run stopped finding, and a complete publish would drop it. `rankedCharacters` costs nothing once `fights` is loaded (2.1 points with and without it, measured 2026-09-28). A report that ranks nobody by that id, such as one with only unranked fights, cannot be matched this way.

A search never limits the run: a guild Warcraft Logs does not know, a page it
will not serve, or a spent budget recovers nothing and leaves the run's status
to its history scan. A re-read that fails for any reason other than the report
being gone **does** limit it, because the stored kill depends on it and a
partial publish is what carries that kill forward. A report that is gone
(Warcraft Logs answers "This report does not exist.") is a kill the run
stopped finding, which a complete publish is meant to drop.

### A `request_cap` that is not the cap

A resumed history scan never publishes complete (#437). When it reaches the end
of the history below its cursor it records `limitation_code = 'request_cap'`
and restarts from page one next time, although the cap was not reached. When
sizing the cap from `request_cap` rows, tell the two apart:
`history_scan_requests < request_cap_used` is a resumed scan that finished, not
budget exhaustion.

A light refresh is a manual refresh inside its cooldown or, since #554, a
stale dossier read of a settled character. Its cost row reads `mode = 'full'`;
tell it apart by joining `character_evidence_runs.light_refresh` on `run_id`.

A light refresh neither resumes nor moves the history cursor: it reads the
newest page and republishes the stored cursor unchanged on its own run. It has
to republish it: the cursor lives on each run's row and is read from the
newest published run, so a run that left it out would clear it. Before, its
one-page cap
saved "resume at page 2", which sent the next full run on a resumed scan and
the run after that back to page one, so every light refresh on an active
character paid for its history twice. A light run's `request_cap` is its
one-page budget, not a cursor to follow.

The same holds for a former name's cursor in `historic_alias_progress`. A
light refresh scans no former name: its one request goes to the newest page of
the current name, and it republishes each alias's stored progress unchanged.
Before, the alias whose turn it was took the request, and its capped page one
saved "resume at page 2" for that alias. Because the former name goes unread,
such a run always publishes partial, so it never drops kills only that name
holds.

A light refresh re-reads no stored report either. Its page can be the
character's whole history, and then the run publishes complete, which used to
drop kills and wipes recovered from guild reports that are never on that page
(#847). It now lists the stored reports outside finished raids that it did not
read, and the publish carries their rows forward. This is not a shortfall: the
run stays `complete`, with no limitation and no retry. A report it did read is
treated as before, and a full run still re-reads every one of them. A raid with
an unread row is not marked finished by that run.

A kill whose first defeat was never logged can never be held, so it would be
searched for on every full run until its tier settles. For a character with no
stored Warcraft Logs evidence at all, that is never, because nothing gives it a
scan floor. Measured on 2026-09-23, 6 of 38 active characters were in that
state. So a night searched to the end and found empty is remembered in
`character_attendance_searches` and not searched again for **seven days**
(#434). The memory is kept per character and per collection version, and
lapses because a log can still be uploaded late.

Only a search that finished counts: every night's listing read to its last
page, or Warcraft Logs has no such guild (it answers "No guild exists for
this name/server/region."). A transient refusal,
a report that could not be read, or a spent budget proves nothing, so the kill
is searched again next run. Losing the memory costs a repeated search, never a
kill, so failing to read or write it never fails the run.

The recovery columns carry the three evidence states this repository
distinguishes, and a query must not merge them:

- `raiderio_historic_outcome` is `evidence`, or the limitation Raider.IO
  answered with (`private`, `not_found`, `rate_limited`, `unavailable`,
  `schema_drift`). **Null means Raider.IO was not asked**: a light run or a
  parse-only resume, neither of which can search attendance.
- `raiderio_historic_ms` is how long the lookup took; null when not asked.
- `verified_kills_searched` is how many kills were left to search after
  stored evidence and the scan floor removed the rest. Re-reads are not
  counted here: they come from stored evidence, not from Raider.IO. `0` is a
  lookup that left nothing to search; null is no lookup.
- `verified_kills_skipped_empty` is how many kills were left out because their
  night was searched empty within the last week. Null is no lookup.
- `attendance_recovered_kills` is how many kills an attendance search added
  that the run had not already found. Re-reads are not counted: they recover
  nothing new. Null when no attendance request was made, which can happen with
  kills to search when the history scan covers them or the budget is already
  spent. `0` is a search that found nothing.

Points are not split by class, so weigh cost with the per-request figures
measured one request at a time: about 1 point a guild listing page
(2026-09-28), about 28 an attendance page (2026-09-23), and about 2 a
hydrated report (2026-09-26, see
[What one request costs](#what-one-request-costs)).

```sql
SELECT raiderio_historic_outcome,
       count(*) AS attempts,
       count(verified_kills_searched) AS asked,
       coalesce(sum(verified_kills_searched), 0) AS kills_searched,
       coalesce(sum(verified_kills_skipped_empty), 0) AS kills_skipped_empty,
       count(attendance_recovered_kills) AS searches,
       coalesce(sum(attendance_recovered_kills), 0) AS kills_recovered,
       sum(guild_report_requests) AS guild_report_pages,
       sum(guild_attendance_requests) AS attendance_pages,
       sum(report_hydration_requests) AS reports_hydrated,
       round(
         percentile_cont(0.5) WITHIN GROUP (ORDER BY raiderio_historic_ms)::numeric
       ) AS raiderio_p50_ms,
       max(raiderio_historic_ms) AS raiderio_max_ms
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '7 days'
  AND outcome NOT IN ('running', 'cancelled')
GROUP BY raiderio_historic_outcome
ORDER BY attempts DESC;
```

The `coalesce` is on the sums only, where "no rows contributed" and "the
rows contributed zero" answer the same question. The counts beside them keep
the not-asked rows visible: `attempts` minus `asked` is how many attempts never
asked Raider.IO, and `asked` minus `searches` is how many asked and had
nothing to search.

## What a tier search costs

A tier search is a targeted collection of one tier, asked for from the dossier
(#435). It walks the tier's guild attendance and its ranked kills, and parses
what those find. It searches every guild known for the character (the stored
kills', and the ones Warcraft Logs lists for the character) across the tier's
current-content window. It hydrates each report there that may list the
character, whether or not it holds a known kill, so guildless kills, wipe-only
nights and kills below the scan floor can be found.

Since #450 it does nothing else. It resolves the character's Warcraft Logs
identity, but it does not scan the character's history or former names, and
it does not ask Raider.IO or Blizzard. It publishes additively: it keeps every
stored kill, wipe and parse, in the searched raid as well as the others, even
when it finds nothing, is capped, or fails. It keeps only the searched raid's
share of what it finds, and it marks no tier terminal. The ordinary run's
freshness, limitations, retry deadline, history cursor and cutting edges stay
as that run left them. A published search has `publication_scope = 'tier'` on
`character_evidence_runs`, and readers take those facts from the newest
`'full'` publication instead.

One press of **Search this tier** queues a search of that tier for every
included dossier character: the submitted character and each connected one,
including any beyond the dossier's character ceiling
(`DOSSIER_CHARACTER_CEILING`), but never an excluded one (#449). Characters
sharing a Warcraft Logs ID are one character and are searched once. Each
character's search is a run of its own, with its own reservation, cap, cooldown
and cost row, so a character that is cooling down or already collecting never
stops the others being queued. One press queues at most 50 searches
(`DOSSIER_TIER_SEARCH_CHARACTER_LIMIT`, raised from 30 in #557). Only searches
it queues, or tries to queue and fails, count: a character that is cooling down, collecting or
has nothing collected takes no place, so a later press reaches the characters
after it. Characters a press cannot reach are reported as not queued, never
dropped. A press can therefore spend up to that many runs' tier-search caps,
spread across the worker's hourly allowance. Since #851 it queues its short
searches first, and answers a character an earlier search has settled without a
run: see [tier-search-press.md](tier-search-press.md).

It is reserved only by that explicit request, never by a read, a resume or a
retry, and at most once per tier per character a day. The one exception is a
capped ranked walk, which continues automatically after its retry time. It has
its own cap, `EVIDENCE_TIER_SEARCH_REQUEST_CAP` (60 by default). The cap is
carved out of the run's scan cap, and the search takes at most half of it. The
share the split leaves for history goes unspent, so a search never spends more
than the ordinary run's budget allowed. It gallops through a guild's attendance to find
the window, then walks it page by page, so an old tier behind years of newer
reports costs a few requests a guild instead of one for every page in between.

The dossier says when a press cannot queue anything, and why (#853). A 429
disables every tier's button until its `Retry-After`, because the limit is the
caller's. The buttons are also disabled while another tier is being searched,
or while every character a press could reach is being collected. A search
refused for the points reserve shows as waiting, with the time of its next try.
The run does not record that time: it stays `running` with the
`points_budget_low` limitation, and the time is read from its queue job's
`start_after`. The retry delay is capped at 30 minutes, so a search can wait
more than once. [The Railway guide](../deployment/railway.md)
lists what is waiting on `prod`, and until when.

Refused presses are the `http_request` lines whose `endpoint` is
`dossier_tier_search` with status 429 or 409, counted by the command in
[the Railway guide](../deployment/railway.md). They name no caller, so repeated
presses show only as refusals seconds apart.

Since #733 the ranked walk goes first, and the attendance walk depends on it:

- **Guilds are walked** only for a character something places in the tier: a
  kill the ranked walk found, or stored kills or wipes there.
- **Nothing places them there, and the ranked walk finished:** no guild is
  walked. The search is recorded `complete`, with no requests and no guilds,
  so the runs that continue the press do not ask again.
- **The ranked walk stopped with a limitation a later run continues**
  (`request_cap`, `rate_limited`, `unavailable`) **and has found nothing
  yet:** the walk is recorded `deferred`, so the continuation decides again.
  It is recorded rather than left null because a continuation reads the
  tier's newest outcome, and a null would let it take an earlier press's
  `complete` for this one's.
- **The ranked walk failed for good** (`schema_drift`, `private`,
  `not_found`): it says nothing either way, and the guilds are walked as
  before. A deferral there would never be continued. The set of continued
  codes is pinned against `retryDelayMsFor` by a test.
- **Reports the ranked walk read are still hydrated.** It loads only the
  report's Mythic kills, so the report's wipes, and kills of encounters the
  character is not ranked on in the zone, are attendance's to find.

Since #712 the ranked walk reads each report once a zone, not once a ranked
fight. A raid night holds several ranked bosses, and one read of a report
costs 2.1 points whether it loads one fight or every Mythic kill in it
(measured 2026-09-28).

- **What one read credits:** every kill in the report of an encounter the
  character is ranked on in the zone. Identity is proved once for the report,
  by canonical id and a unique actor.
- **When the report counts as read:** after one read, always. Everything the
  decoder judges (zone, identity, which kills count) is the report's, not the
  ranked fight's, so no later ranking of it can change the answer. The
  ranking's spec is not checked against the fight. Checked on only the fight
  a read was for, it made the kills credited depend on which boss the walk
  reached first (#741 review), and a spec logged differently makes the kill no
  less the character's.
- **A ranked fight missing from the read** is `schema_drift`. That covers both
  the read it triggered and a read of its report made for another boss. The
  ranking named a Mythic kill that the report's kills leave out.
- **Duplicate copies:** a report ranked for some bosses often also holds
  another uploader's copy of the night's other kills. These are now credited,
  as the history scan has always done: about 90% of stored kills have a copy
  of the same boss within ten minutes in another report.

Measured live on one character across four tiers, the walk went from 265
reads to 169, and no kill was lost. The kills credited rose from 125 to 200,
nearly all of them duplicate copies. On one tier with no `rankedCharacters`
at all (2017), a read of each ranked fight became a read of each report: 73
reads to 48.

### Reports that rank nobody (#742)

Logs from before `rankedCharacters` existed answer it with `null`: all 48
of one character's Tomb of Sargeras reports did (July to November 2017).
Nothing in those reports names the character by id. The ranking does. It is
asked for by the character's Warcraft Logs id and names the report and fight,
so the character was one of that fight's players. Such a report is proved
through the ranked fight instead:

- **The actor** is the one player in the ranked fight's `friendlyPlayers`
  carrying a name the character is known by, whose `friendlySpecs` entry is
  the spec the ranking gives. Known names are the current one, the linked
  historic aliases, and any name the walk has already proved by canonical id.
  Two players with known names, a different spec, no known name at all, or
  `friendlySpecs` missing or out of line with the players prove nothing, and
  credit nothing. None of them is drift, which would end the walk and park
  every later press on that one report.
- **Any ranked fight can prove it, whenever.** A report that ranks nobody and
  is not proved yet stays in memory for the rest of the walk, with every
  ranked fight of it seen so far. It is decoded again, with no second read,
  when another boss's or the other metric's ranking names it, and whenever
  the walk proves a new name by canonical id. The kills credited do not
  depend on which boss or report the walk reached first.
- **What it credits** once proved is what a proved report always credits:
  every kill of the zone's ranked encounters that the actor was in.
- **Stopping:** once three reports that rank nobody have credited nothing in
  one zone and partition, the walk reads no more of that scope's reports. It
  does not stop if it has accepted a kill, or if the scope has read a report
  that ranks anyone. Partitions are walked oldest first, and a later one may
  rank the character, or teach the walk a former name, so each counts on its
  own. The count restarts when a capped walk resumes.
- **A stop is not a search.** The walk reports `unreadReports`, and when it
  found nothing the tier search is recorded as `unprovable`, not `complete`.
  Attendance is not walked: it matches by the same names that proved
  nothing. The stop is meant for a tier wholly from before
  `rankedCharacters`, as Tomb is. A scope whose first three reports rank
  nobody, and whose later ones name the character, would leave those unread.

Measured live on 2026-09-28 (one character in Tomb, two partitions, serial
requests): all 73 ranked fights held exactly one player with the character's
former name and the ranked spec, and none held the current name. With the
former name linked, the walk credited 154 kills in all 48 reports, up from
none. Without it, the walk read 6 reports instead of 48, three a partition:
about 88 points less a press.

### Reports that keep failing (#1063)

A walk that cannot read a ranked report saves its place on that report, and
the resume sweep starts it again about every 15 minutes. Until #1063 it asked
for the same report for ever: on 26 December 2026 two searches did so 28 times
in five hours. Now:

- **Three failed reads and the report is skipped.** The walk goes on to the
  reports after it. A timeout ends a run's requests, so there the next run
  goes on.
- **An outage is not counted.** Before asking again for a report that failed,
  the run reads another one: the last that answered, or else another the
  character is ranked in. If that fails too, nothing is counted, and the
  search waits 15 minutes longer each time, up to six hours. The next such run
  tries a different report, so several broken ones cannot hold the walk.
- **A tier with one report** has no other to compare with. It is counted when
  every ranking the run asked for answered.
- **HTTP 403 and 404** are the API refusing the request, not a private or
  deleted report, so they are failures too. A report that a GraphQL answer
  calls private or missing is still passed over at once.
- **The search ends `partial`,** with `limitation_code` `unavailable`, no
  `retry_after_at` and no cursor. The dossier shows the tier as "Searched,
  incomplete". Kills already stored are kept. A new press starts a new walk
  and asks for the report again.

The counts are kept in `ranked_backfill_cursor`, as `failingReport`,
`skippedReportCodes` and `answeredReportCode`.

Before #733, a press searched every connected character's guilds whether or
not they raided the tier. From 25 to 28 September 2026 that was 406 attendance
pages, about 10,000 points, and not one report hydrated: 13 of the 14
characters searched started raiding years after the 2017–2019 tiers they were
searched for.

The cost of the gate is a character whose kills in a tier are all unranked, and
of whom nothing else is stored there: no guild is searched for them.

Attendance lists each player by the name they used that night. So a report
counts as listing the character if it names them under any name they raided
under:

- their current name;
- their explicit former names (`character_historic_aliases`);
- every name the tier's ranked walk found them ranked under, confirmed by
  their Warcraft Logs id.

Each hydrated report is decoded under each of those names. The current name is tried first, and a report that credits the character under it is not read under a former name too: one character is one actor, so a second actor under a former name in the same report is someone else. Before this, a
renamed character's nights from before the rename were ruled out unread
(#733). The ranked walk, which works by character id, was the only thing that
found those kills.

A ranked name is known only in the run whose ranked walk accepted that report.
A continuation whose walk accepts nothing new walks attendance with the
current name and the explicit former names only.

One press searches every dossier character (#494), one run after another, and
alts share guilds. A guild's walk across a window that finished is kept by the
worker for 30 minutes and replayed for the next character, which judges each
report by its own name and still pays for its own hydrations. So within one
press, the first character's row carries the attendance pages and later rows
read lower: that is what they spent, not an undercount. A walk the budget cut
short, or one with an unreadable page, is never kept. Runs on a visitor's own
key use a client of their own and share nothing. The ranked walk's zone
catalogue is kept the same way, for six hours.

Its rows carry `mode = 'tier_search'`, and these columns, all null on a run that
searched no tier:

- `tier_search_raid_id` is the Journal raid id the dossier asked for. It is
  present even when the search did not run, because the catalogue had no
  window for the raid.
- `tier_search_outcome` is one of:
  - `complete`: every guild walked across the whole window, or, since #733,
    none needed walking, with 0 requests and 0 guilds;
  - `request_cap`: the search's own cap ran out;
  - `incomplete`: some guild's attendance or report could not be read;
  - `deferred` (since #733): nothing places the character in the tier yet,
    and the ranked walk that decides it continues in a later run.

  None of them limits the run: a search only ever adds evidence. Null means
  it never ran.

- `tier_search_requests`, `tier_search_guilds` and
  `tier_search_reports_hydrated` are what it spent and walked.
- `tier_search_recovered_kills` and `tier_search_recovered_wipes` are what it
  added that the run had not already found. `0` is a search that found
  nothing.

Its requests are also counted in the per-class columns:
`character_guilds_requests` (one, for the character's guild list),
`guild_attendance_requests` and `report_hydration_requests`.

```sql
SELECT tier_search_outcome,
       count(*) AS searches,
       sum(tier_search_requests) AS requests,
       sum(tier_search_guilds) AS guilds,
       sum(tier_search_reports_hydrated) AS reports_hydrated,
       sum(tier_search_recovered_kills) AS kills_recovered,
       sum(tier_search_recovered_wipes) AS wipes_recovered,
       sum(history_scan_requests) AS history_requests,
       round(avg(points_spent)::numeric, 1) AS mean_points,
       count(points_spent) AS measured
FROM character_evidence_run_costs
WHERE mode = 'tier_search'
  AND recorded_at >= now() - interval '28 days'
  AND outcome NOT IN ('running', 'cancelled')
GROUP BY tier_search_outcome
ORDER BY searches DESC;
```

Since #450, `mean_points` is the search's own spend: its attendance, its ranked
walk, and the parses of the kills it found. Rows recorded before #450 were full
collections, so their points include the history scan and the other providers.
`history_requests` tells the two apart, because it is zero for a targeted
search. To compare them, filter `recorded_at` on either side of the deploy.

## What Raider.IO and Blizzard cost

Everything above measures Warcraft Logs, which is where the scarce budget is.
A run also asks two other providers, and #298 asks whether retaining their
answers for concluded tiers is worth doing. That turns on what they cost, so
since #298 each attempt counts its physical requests to them:

- `raiderio_historic_requests` — Raider.IO `raid-progress`, one per tier
  asked. It runs only when the history scan does in earnest. A character with
  a scan floor is asked only for the tiers whose raids were still current at
  or after it, and always for the newest pinned tier, so this falls from 17
  towards 1 as their history settles.
- `raiderio_rankings_requests` — Raider.IO boss rankings for the run's kills.
  A guild query costs two requests, the world rankings one.
- `blizzard_achievements_requests` — the Blizzard achievements profile, for
  Cutting Edge.

A request counts when it is sent, whether or not it succeeds. OAuth token
requests are not counted. A tier search asks neither provider, so it reads
zero.

**Null is a row recorded before these were counted**, not a zero: those runs
did ask both providers, and nothing counted what it cost. The query counts
those rows apart rather than averaging them in.

```sql
SELECT mode,
       count(*) AS attempts,
       count(raiderio_historic_requests) AS counted,
       round(avg(raiderio_historic_requests)::numeric, 1) AS mean_raiderio_historic,
       max(raiderio_historic_requests) AS max_raiderio_historic,
       round(avg(raiderio_rankings_requests)::numeric, 1) AS mean_raiderio_rankings,
       max(raiderio_rankings_requests) AS max_raiderio_rankings,
       round(avg(blizzard_achievements_requests)::numeric, 1) AS mean_blizzard,
       max(blizzard_achievements_requests) AS max_blizzard,
       round(
         avg(
           history_scan_requests + history_actor_requests
           + character_guilds_requests + guild_report_requests
           + guild_attendance_requests + report_hydration_requests
           + zone_rankings_requests + fight_parses_requests
           + ranking_identities_requests
         ) FILTER (WHERE raiderio_historic_requests IS NOT NULL)::numeric, 1
       ) AS mean_warcraft_logs
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '7 days'
  AND outcome NOT IN ('running', 'cancelled')
GROUP BY mode
ORDER BY attempts DESC;
```

`mean_warcraft_logs` is taken over the same counted rows, so the three
providers are compared per run on the same sample.

What it showed on 2026-09-26, the first day it counted (37 full runs on
`prod`): Raider.IO `raid-progress` was 17 requests on every run that asked it
(mean 13.6, as some runs skip it), against 13.3 Warcraft Logs requests, and
its lookup's median time (`raiderio_historic_ms`) was 4.7 s of a 17.4 s median
run. Raider.IO rankings averaged 3.4 requests and Blizzard exactly 1; even the
busiest hour on record, 56 attempts, is 0.2% of
`BLIZZARD_HOURLY_REQUEST_BUDGET`. So retention was worth doing for
`raid-progress` alone, and #298 did it by asking only the tiers above the
character's scan floor.

Two things these counts do not cover. The web process reads Blizzard
achievements and Raider.IO boss rankings for the dossier too, behind its own
15-minute caches (`docs/dossier-cache-policy.md`), and nothing here counts
those. And `BLIZZARD_HOURLY_REQUEST_BUDGET` governs discovery's fingerprint
sweep only: an evidence run's achievements request is not charged against it.
Weigh `blizzard_achievements_requests` against that budget by hand, not as if
the budget already accounted for it. The budget is hourly and the query above
is per run, so the comparison also needs attempts per hour: bucket `count(*)`
by `date_trunc('hour', recorded_at)`.

### Why Raider.IO rankings lookups failed

Since #892 each attempt also counts the rankings lookups of its
`raiderio_rankings` phase that failed, by closed class:

- `raiderio_rankings_failures` — the total.
- `raiderio_rankings_failure_not_found`, `_private` and `_schema` — the
  provider's not-found (a confirmed unknown guild included), forbidden and
  schema-drift answers.
- `raiderio_rankings_failure_throttled` — a 429, or any answer with a
  `Retry-After`.
- `raiderio_rankings_failure_http_4xx` and `_http_5xx` — any other HTTP
  failure, by status class.
- `raiderio_rankings_failure_timeout` and `_network` — no HTTP answer at all.
- `raiderio_rankings_failure_thrown` — a lookup that threw something that is
  none of the above, such as a bug.

The classes partition the total: each failed lookup counts once, in exactly
one class. The same names, in camel case, are on the `evidence_job` record and
on the web's `http_request` record for a dossier read's own lookups. The
first-kill ranking lookups of the logged-encounter phase (#732) are not
counted here.

**Null is not a zero.** It is a row recorded before #892, or an attempt that
never reached the rankings phase: no Raider.IO client, a tier search, or a
failure earlier in the run. A zero is an attempt whose lookups all answered,
or that had none to make.

```sql
SELECT count(*) AS attempts,
       sum(raiderio_rankings_requests) AS requests,
       sum(raiderio_rankings_failures) AS failures,
       sum(raiderio_rankings_failure_not_found) AS not_found,
       sum(raiderio_rankings_failure_private) AS private,
       sum(raiderio_rankings_failure_schema) AS schema,
       sum(raiderio_rankings_failure_throttled) AS throttled,
       sum(raiderio_rankings_failure_http_4xx) AS http_4xx,
       sum(raiderio_rankings_failure_http_5xx) AS http_5xx,
       sum(raiderio_rankings_failure_timeout) AS timeout,
       sum(raiderio_rankings_failure_network) AS network,
       sum(raiderio_rankings_failure_thrown) AS thrown
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '7 days'
  AND raiderio_rankings_failures IS NOT NULL;
```

`requests` counts physical requests, two per guild lookup, and `failures`
counts lookups, so the two are not a ratio.

## Where a run's time goes

Since #502 each attempt also keeps the timing totals from its `evidence_job`
line, so run latency outlives Railway's log rotation:

- `duration_ms`: the attempt, from when the handler picked the job up to when
  it logged.
- `queue_wait_ms`: the total time since the job was first queued. On a retry it
  includes every earlier attempt and the delays between them, such as a
  30-minute points deferral, so a large value does not mean the worker was
  busy. Not part of `duration_ms`.
- `slot_wait_ms`: how long this attempt was ready to run before a worker picked
  it up (#889). Retry backoff, points deferrals and earlier attempts are left
  out, so this is the one that shows contention. It also counts time the worker
  was down or deploying, and up to half a second of polling.
- `warcraft_logs_ms` and `warcraft_logs_historic_alias_ms`: time inside the
  Warcraft Logs collection, and inside the extra scan for a historic alias.
- `db_ms`: the attempt's repository calls added together. `db_max_call_name`
  names the single slowest call and `db_max_call_ms` is how long it took.

Since #887 it also keeps the time of each step:

- `warcraft_logs_allowance_ms`: the opening and closing reads of the hourly
  allowance. Each is made on its own, before and after the collection, so this
  is not part of `warcraft_logs_ms` and overlaps nothing. The opening read also
  resolves the character's Warcraft Logs identity when one request can do both.
- `warcraft_logs_<kind>_ms`: one column per query kind, from
  `warcraft_logs_history_scan_ms` to `warcraft_logs_ranking_identities_ms`.
  Each adds its requests' own times together, historic alias scans included.
  Requests run at the same time, so the kinds can sum to far more than
  `warcraft_logs_ms`. Read them to see which kind was slow, never as shares
  of the run.
- `raiderio_historic_ms` (kept since before #502), `raiderio_rankings_ms` and
  `raiderio_logged_encounters_ms`: the kill list, the world-rank lookups and
  the logged encounters. The rankings time covers Warcraft Logs kills and
  Raider.IO first kills, one after the other.
- `blizzard_ms`: the achievements read.
- `publish_ms`: staging the collection and publishing it. A republished stage
  was staged by an earlier attempt, so its time is the publication alone. This
  is repository time, so `db_ms` holds it too.

A step that fails still records the time it took.

The `publication` row in `character_evidence_run_phases` is timed on the
database's clock, from the start of the publishing transaction. It leaves out
staging and the final commit, which `publish_ms` includes. **Rows from before
#887 always read 0 ms**, so do not average across that deploy.

**Null means not measured**, never a zero. That covers a job enqueued without
a timestamp, a bucket the attempt never entered (no historic alias, or a run
stopped before it reached Warcraft Logs) and every row recorded before #502,
before #889 for `slot_wait_ms`, or before #887 for the step times.
The query counts measured rows apart for this reason.

```sql
SELECT mode,
       count(*) AS attempts,
       count(duration_ms) AS measured,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)::numeric
         AS duration_p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric
         AS duration_p95_ms,
       max(duration_ms) AS duration_max_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY queue_wait_ms)::numeric
         AS queue_wait_p95_ms,
       count(slot_wait_ms) AS slot_wait_measured,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY slot_wait_ms)::numeric
         AS slot_wait_p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY slot_wait_ms)::numeric
         AS slot_wait_p95_ms,
       round(avg(warcraft_logs_ms)::numeric) AS mean_warcraft_logs_ms,
       round(avg(db_ms)::numeric) AS mean_db_ms
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '7 days'
  AND outcome <> 'running'
GROUP BY mode
ORDER BY attempts DESC;
```

How a run's time divides between its steps:

```sql
WITH attempts AS (
  SELECT mode,
         duration_ms,
         coalesce(warcraft_logs_ms, 0)
           + coalesce(warcraft_logs_historic_alias_ms, 0) AS warcraft_logs,
         coalesce(warcraft_logs_allowance_ms, 0) AS allowance,
         coalesce(raiderio_historic_ms, 0)
           + coalesce(raiderio_rankings_ms, 0)
           + coalesce(raiderio_logged_encounters_ms, 0) AS raiderio,
         coalesce(blizzard_ms, 0) AS blizzard,
         coalesce(db_ms, 0) AS db,
         coalesce(publish_ms, 0) AS publish
  FROM character_evidence_run_costs
  WHERE recorded_at >= now() - interval '7 days'
    AND outcome <> 'running'
    -- Only attempts recorded since #887, whose steps were timed.
    AND db_max_call_ms IS NOT NULL
)
SELECT mode,
       count(*) AS attempts,
       round(avg(duration_ms)) AS mean_duration_ms,
       round(avg(warcraft_logs)) AS mean_warcraft_logs_ms,
       round(avg(allowance)) AS mean_allowance_ms,
       round(avg(raiderio)) AS mean_raiderio_ms,
       round(avg(blizzard)) AS mean_blizzard_ms,
       round(avg(duration_ms - warcraft_logs - allowance - raiderio - blizzard))
         AS mean_other_ms,
       round(avg(db)) AS mean_db_ms,
       round(avg(publish)) AS mean_publish_ms
FROM attempts
GROUP BY mode
ORDER BY attempts DESC;
```

- `mean_other_ms` is the attempt less its provider steps: database work,
  publishing and the handler's own work.
- `mean_db_ms` and `mean_publish_ms` stand beside the split, not in it. Some
  database calls run while Warcraft Logs is being read, and the
  logged-encounter step makes its own, so do not subtract them from `other`.
- **A null step counts as no time here**, because every row the query reads was
  recorded since #887 and a null then means the attempt never entered that
  step. Older rows are left out by `db_max_call_ms`, which every attempt since
  has: on them a null means not recorded, and `other` would be too large.
- `other` can be negative if steps overlap. It is shown as it is, so that an
  overlap is seen rather than hidden.

## What asked for the run

Since #708 every run records `origin`, the path that reserved it, and each
cost row copies it. It is set once, when the run is reserved, and kept on the
run like `mode`. So a re-claimed attempt, or a job re-enqueued with no payload,
still says what asked for it. A caller that joins a run already in flight does
not change it.

| `origin`                | Reserved by                                                            |
| ----------------------- | ---------------------------------------------------------------------- |
| `dossier_initial`       | `readInitial`: the root-only dossier while discovery runs              |
| `dossier_read`          | an ordinary dossier read that found stale or missing evidence          |
| `refresh`               | the reader-facing refresh control                                      |
| `rebuild`               | an operator's rebuild, from the console or `scripts/rebuild-character` |
| `historic_alias`        | adding or removing a historic alias                                    |
| `tier_search`           | an explicit tier search                                                |
| `resume_sweep`          | the worker's sweep of runs whose retry is due                          |
| `applicant_sheet`       | an applicant sheet submission                                          |
| `discovery`             | a Raider.IO linked character found by ordinary discovery               |
| `fingerprint_admission` | a character newly connected by the fingerprint sweep                   |
| `unknown`               | a run reserved before #708; never a guess at which path it was         |

`origin` is a class, never an identity. It holds no visitor, account, request
URL or referrer. The credential columns already show whether a visitor's key
was supplied.

Why the queue is long, with no other join:

```sql
SELECT origin, count(*) AS runs
FROM character_evidence_runs
WHERE status IN ('queued', 'running', 'retrying')
GROUP BY origin
ORDER BY runs DESC;
```

What each origin spent:

```sql
SELECT origin,
       count(*) AS attempts,
       round(sum(points_spent)::numeric, 1) AS points_spent,
       count(*) - count(points_spent) AS unmeasured
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '7 days'
  AND outcome <> 'running'
GROUP BY origin
ORDER BY points_spent DESC NULLS LAST;
```

`unmeasured` counts the attempts whose allowance could not be read, or whose
attempt outlasted the hourly reset (#888). Their spend is unknown, not zero,
so `points_spent` leaves them out, and the sum is a floor rather than the
origin's whole spend. Rows from before #888 may still carry a negative or
understated spend; the distribution query's `reset_unchecked` counts them.

## Which search it serves

A run also records its root: the dossier it was reserved for, held in
`root_region`, `root_realm_slug` and `root_normalized_name`. That is the
character whose search started the discovery, not necessarily the character
being collected. An alt's run names the main that was searched. Like `origin`,
it is set once at reservation, and a caller that joins a run in flight does not
change it. The collection monitor links it in the Started by column.

| `origin`                                      | Root                                                |
| --------------------------------------------- | --------------------------------------------------- |
| `dossier_initial`, `dossier_read`             | the dossier being read                              |
| `historic_alias`                              | the dossier the alias was edited in                 |
| `tier_search`                                 | the dossier the search was pressed on               |
| `applicant_sheet`                             | the applicant, the root of its own discovery        |
| `discovery`                                   | the root whose discovery found the linked character |
| `fingerprint_admission`                       | the root of the discovery that admitted it          |
| `refresh`, `rebuild`, `resume_sweep`, unknown | none: these reach one character, not a dossier      |

A missing root is null in all three columns, never the run's own key. A check
constraint keeps the three columns all set or all null.

Which searches the queue is working for:

```sql
SELECT root_region, root_realm_slug, root_normalized_name, count(*) AS runs
FROM character_evidence_runs
WHERE status IN ('queued', 'running', 'retrying')
GROUP BY 1, 2, 3
ORDER BY runs DESC;
```

## Keeping this honest

`tests/integration/repositories-evidence-searches.test.ts` extracts every query
from this file and runs them verbatim against a seeded database. A column
renamed out from under them fails the integration suite rather than leaving a
document that silently stopped being true.

## What a cancelled attempt spent

Its spend was never measured, so `points_spent` stays null. What can be derived
is an **upper bound**: its opening reading less the next opening reading on the
same counter. Anything else that spent points in between, such as another run
or a person using the same credentials, is inside that figure too.

```sql
WITH openings AS (
  SELECT run_id,
         attempt,
         outcome,
         points_limit_per_hour,
         points_remaining_before,
         points_reset_in_seconds_before,
         CASE
           WHEN outcome IN ('running', 'cancelled') THEN recorded_at
           ELSE recorded_at - duration_ms * interval '1 millisecond'
         END AS opened_at
  FROM character_evidence_run_costs
  WHERE recorded_at >= now() - interval '7 days'
    AND credentials IN ('own', 'service_fallback')
    AND points_remaining_before IS NOT NULL
)
SELECT cancelled.run_id,
       cancelled.attempt,
       cancelled.opened_at,
       CASE
         WHEN next.points_limit_per_hour = cancelled.points_limit_per_hour
          AND next.opened_at < cancelled.opened_at
                + cancelled.points_reset_in_seconds_before * interval '1 second'
                - interval '1 minute'
         THEN round(
           (cancelled.points_remaining_before
             - next.points_remaining_before)::numeric, 2
         )
       END AS spent_upper_bound
FROM openings cancelled
LEFT JOIN LATERAL (
  SELECT later.points_limit_per_hour,
         later.points_remaining_before,
         later.opened_at
  FROM openings later
  WHERE later.opened_at > cancelled.opened_at
  ORDER BY later.opened_at
  LIMIT 1
) next ON true
WHERE cancelled.outcome = 'cancelled'
ORDER BY cancelled.opened_at, cancelled.run_id;
```

Null means it cannot be bounded: no later attempt has opened, the hourly
counter reset in between, or the limit changed. The minute's margin covers the
time between a reading and its row. No point is taken off for the reading, as
the handover query does: an opening reading is charged after it is reported, so
the cancelled attempt's own is part of what it spent.

Never add this figure to `points_spent`, or settle a cap from it. The applicant
watcher's reserve and the percentiles above read measured spend only.

## Why a run was partial

Four things make a run partial, and a run can have several at once:

- `limitation_code`: the Warcraft Logs history scan fell short.
- `parse_limitation_code`: its parses did.
- `raiderio_limitation_code` (#891): the reads of Raider.IO's logged encounters
  did. One of `not_found`, `private`, `rate_limited`, `request_cap`,
  `unavailable` or `schema_drift`. A run can be partial for this alone.
- The history scan was skipped, as on a retry that only reads parses. That is
  by design and has no code; the run holds it as `kill_scan_skipped`.

`limitation_query` (#891) is the class of Warcraft Logs request the attempt last
met a `schema_drift` in, such as `history_scan` or `fight_parses`. The
`evidence_job` log line carries the same values as `raiderIoLimitationCode` and
`limitationQuery`, from the same record. An attempt that republishes an earlier
one's collection repeats that collection's reasons.

```sql
SELECT cost.limitation_code,
       cost.limitation_query,
       cost.parse_limitation_code,
       coalesce(cost.raiderio_limitation_code, run.raiderio_limitation_code)
         AS raiderio_limitation_code,
       cost.mode = 'full' AND run.kill_scan_skipped AS scan_skipped,
       count(*) AS attempts,
       count(*) FILTER (
         WHERE cost.raiderio_limitation_code IS NULL
           AND run.raiderio_limitation_code IS NOT NULL
       ) AS raiderio_only_on_run,
       max(cost.recorded_at) AS newest
FROM character_evidence_run_costs cost
JOIN character_evidence_runs run ON run.id = cost.run_id
WHERE cost.recorded_at >= now() - interval '7 days'
  AND cost.outcome IN ('partial', 'republished')
  AND run.status = 'partial'
GROUP BY 1, 2, 3, 4, 5
ORDER BY attempts DESC, newest DESC;
```

A row with every code null and `scan_skipped` false is a partial run nothing
explains, and is a bug.

### Rows from before #891

Both columns are null on them, and nothing was backfilled:

- **Partial and complete attempts can still be read.** The run keeps its own
  `raiderio_limitation_code`, which the query falls back to.
  `raiderio_only_on_run` counts those attempts: all are from before #891, or
  from the old worker as #891 was deployed, so `newest` on such a group should
  not move past that deployment. A complete run had no shortfall by definition.
- **Any other outcome, and `limitation_query` on every outcome, is unknown.**
  Only the row's `recorded_at` against the deployment of #891 tells that null
  from a real one.

On a row from after #891, a null `raiderio_limitation_code` means that phase did
not fall short, or that the attempt never reached it: a tier search, a
`limitation`, a refusal or an early failure. A null on a `running` or
`cancelled` row is always unknown. The log line of a cancelled attempt may still
name a query its row does not.

A null `limitation_query` beside a drift is possible:

- `parse_schema_drift` names its query only when the answer as a whole could not
  be read, not when a ranking inside it could not, and never on a former
  name's parses.
- A drift in the character lookup or the allowance reading belongs to none of
  the classes.

And a query can be named with no `schema_drift` code beside it, when another
limitation was the one the run was judged by.

## Swallowed best-effort failures (#872)

Some steps of a run may fail without failing the run, at the price of a
repeated search or read later. The `evidence_job` log line counts them in
`bestEffortFailures`, one count per closed stage, with their sum in
`bestEffortFailureTotal`. They are on the log line only, not the cost row.

- A zero means no failure was recorded. It includes a stage the attempt never
  reached, so it does not say the stage ran and succeeded.
- Counts are per attempt. A cancelled attempt adds nothing after its abort.
- `empty_searches_read` and `empty_searches_write` can cost repeated Warcraft
  Logs searches, and so points; `tier_reads` and `tier_marks` cost repeated
  Raider.IO requests.

In recovery, `republishFailed` on `evidence_resume_sweep` counts staged
collections whose publish failed. Each also logs `evidence_republish_failed`
with the run's id and the error's class and code. A run that had already
settled is not counted: nothing was lost.

## What holds each scan floor

A full run stops paging at the character's scan floor: the oldest kill or wipe
in a raid not yet marked finished for `kills`. One zone that can never be marked
therefore keeps it low. Since #764 a scan reads at most five pages, so a low
floor costs at most four extra pages a run, where it once cost over 250.

The query lists the zones holding the floors, for characters that have at least
one mark and so have a floor at all.

```sql
WITH newest AS (
  SELECT DISTINCT ON (region, realm_slug, normalized_name)
         id, region, realm_slug, normalized_name
    FROM character_evidence_runs
   WHERE status IN ('complete', 'partial')
   ORDER BY region, realm_slug, normalized_name, completed_at DESC, id DESC
), held AS (
  SELECT evidence_run_id, raid_id, raid_name, boss_name, killed_at AS at,
         true AS killed
    FROM character_mythic_kills
  UNION ALL
  SELECT evidence_run_id, raid_id, raid_name, boss_name, attempted_at, false
    FROM character_mythic_wipes
), marks AS (
  SELECT newest.id, tier.raid_id
    FROM newest
    JOIN character_terminal_tiers tier USING (region, realm_slug, normalized_name)
   WHERE tier.domain = 'kills'
     AND tier.collection_version >= 2 -- CURRENT_COLLECTION_VERSIONS.kills
), outstanding AS (
  SELECT held.evidence_run_id, held.raid_id, min(held.raid_name) AS raid_name,
         min(held.at) AS oldest, bool_or(held.killed) AS has_kill,
         array_agg(DISTINCT held.boss_name) AS bosses
    FROM held
   WHERE held.evidence_run_id IN (SELECT id FROM marks)
     AND NOT EXISTS (
       SELECT 1 FROM marks
        WHERE marks.id = held.evidence_run_id
          AND marks.raid_id = held.raid_id
     )
   GROUP BY held.evidence_run_id, held.raid_id
), floor_holder AS (
  SELECT DISTINCT ON (evidence_run_id) *
    FROM outstanding
   ORDER BY evidence_run_id, oldest, raid_id
)
SELECT raid_id, raid_name, has_kill,
       count(DISTINCT evidence_run_id) AS characters,
       min(oldest) AS oldest,
       array_agg(DISTINCT boss) AS bosses
  FROM floor_holder
 CROSS JOIN LATERAL unnest(bosses) AS boss
 GROUP BY raid_id, raid_name, has_kill
 ORDER BY characters DESC, raid_id;
```

How to read a row:

- **A raid that is still open** is right to hold the floor.
- **A closed raid with `has_kill = false`** holds only wipes. Nothing marks it,
  on purpose: it would save very little, and a permanent mark could hide a log
  uploaded late that holds the character's first kill (#847).
- **A closed raid with kills** waits for a scan that finishes. One that stops at
  page five (`history_limit`) marks nothing.
- **Any other name** is a zone or boss the catalogue cannot place. Look for the
  boss in `bosses`. A reviewed alias in `raid-catalogue.ts`, or a dungeon entry
  in `dungeon-catalogue.ts`, fixes it.
- **A dungeon** can show until the character's next publication drops its rows.
  The code already ignores it.

## Whose allowance a run spent

`credentials` is a class, never an identity:

| Value              | The attempt spent                                                    |
| ------------------ | -------------------------------------------------------------------- |
| `own`              | the service's allowance, on a run reserved without a key             |
| `visitor`          | the allowance of the visitor's or account's key it was reserved with |
| `service_fallback` | the service's allowance, on a run whose reserved key was not usable  |

A `service_fallback` attempt (#856) belongs to a run reserved with a key that
was gone or unusable when a worker looked for it: the hourly cleanup cleared a
queued key after six hours, or the account's saved key was replaced or removed.
It collects as any service run does, under the same caps. Before #856 it was
recorded as `own`. **Anything about the service's allowance has to count both.**

`character_evidence_runs.reserved_with_visitor_key` is what the run was reserved
with, and outlives the key. Null is a run from before the column.

This lists what runs reserved with a key went on to spend. A `fell_back` above
zero is a visitor's search paid for by the service. A `marked_own` is an attempt
that ended before it settled on a key, such as one that republished a stored
collection, and spent nothing.

```sql
SELECT run.reserved_with_visitor_key,
       count(*) AS attempts,
       count(*) FILTER (WHERE cost.credentials = 'visitor') AS on_their_key,
       count(*) FILTER (
         WHERE cost.credentials = 'service_fallback'
       ) AS fell_back,
       count(*) FILTER (WHERE cost.credentials = 'own') AS marked_own,
       round(
         sum(cost.points_spent) FILTER (
           WHERE cost.credentials = 'service_fallback'
         )::numeric, 2
       ) AS service_points_spent
FROM character_evidence_run_costs cost
JOIN character_evidence_runs run ON run.id = cost.run_id
WHERE cost.recorded_at >= now() - interval '28 days'
GROUP BY run.reserved_with_visitor_key
ORDER BY run.reserved_with_visitor_key;
```

## History page wall time

What the overlap of history pages (#849) is worth. The history phase opens when
its first answer arrives and closes when the first tier-best, fight-parse or
identity answer does, before and after alike. Only runs that read at least two
pages and recovered nothing are compared, since recovery shares the phase.

```sql
-- Set the timestamp to when #849 was deployed.
WITH runs AS (
  SELECT run.completed_at >= timestamptz '2026-12-25 00:00+00' AS after_849,
         cost.history_scan_requests AS pages,
         cost.history_actor_requests AS actor_requests,
         cost.points_spent,
         extract(epoch FROM phase.completed_at - phase.started_at) AS history_s,
         extract(epoch FROM run.completed_at - run.started_at) AS run_s,
         coalesce(run.limitation_code = 'rate_limited', false) AS throttled
  FROM character_evidence_runs run
  JOIN character_evidence_run_costs cost ON cost.run_id = run.id
  JOIN character_evidence_run_phases phase
    ON phase.run_id = run.id
   AND phase.phase_id = 'warcraft_logs_history'
  WHERE run.completed_at >= now() - interval '14 days'
    AND run.status IN ('complete', 'partial')
    AND phase.completed_at IS NOT NULL
    AND cost.history_scan_requests >= 2
    AND cost.history_actor_requests > 0
    AND cost.guild_attendance_requests = 0
    AND cost.guild_report_requests = 0
    AND cost.report_hydration_requests = 0
    -- A retried run's phase spans every attempt.
    AND NOT EXISTS (
      SELECT 1 FROM character_evidence_run_costs other
      WHERE other.run_id = run.id AND other.attempt <> cost.attempt
    )
)
SELECT after_849,
       pages,
       count(*) AS runs,
       round(avg(actor_requests)::numeric, 1) AS mean_actor_requests,
       round((sum(history_s) / sum(pages))::numeric, 2) AS history_s_a_page,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY history_s)::numeric, 1)
         AS history_p50_s,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY run_s)::numeric, 1)
         AS run_p50_s,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY run_s)::numeric, 1)
         AS run_p95_s,
       round(avg(points_spent)::numeric, 1) AS mean_points,
       round(100.0 * count(*) FILTER (WHERE throttled) / count(*), 1)
         AS throttled_pct
FROM runs
GROUP BY after_849, pages
ORDER BY pages, after_849;
```

Compare rows with the same `pages`. `mean_points` should not move and
`throttled_pct` should not rise.
