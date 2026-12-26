# Two evidence runs at once, behind a shared points hold (#800)

Status: **Draft**. Plan only: no code until this is approved.

Checked against `origin/main` at `5c91915`. Figures are marked **measured** (with
where), **inferred** or **unknown**. Nothing was read from `test` for this plan.

## Summary

**Recommendation: approve the design, but do not build it yet.** Run the five
read-only queries below on `test` first. The case made on 2026-09-30 has mostly
gone:

- Readers no longer queue behind bulk work (#844). Dossier reads waited 51 s at
  the median and 250 s at p95 from 15 to 22 October, against hours before
  (measured, #844).
- Runs are shorter. A scan reads at most five pages (#764), and pages and parses
  overlap (#849, #850). 24 full runs on 26 December averaged 22 s (measured,
  #887).

What is left is a dossier's own characters waiting for each other, and anyone
waiting behind one long run. For 14 characters at 22 s each, the last starts
after about 4.8 minutes; with two slots, about 2.2 (inferred, if overlapping
does not slow a run). It did for discovery: two cycles at once saved about 15%,
not 50% (estimated in #842).

If the queries justify it, the design is:

1. **A second slot for readers only.** Slot A takes any run, as today. Slot B
   takes only priority 20 and above, so bulk work can never fill both. Tier
   searches run one at a time.
2. **A points hold in PostgreSQL.** Each run on the service's key holds 3,500
   points, today's reserve, from admission until it ends. A second run starts
   only if the allowance covers both holds. Below 7,000 points left, the worker
   goes back to one run at a time.
3. **Honest spend.** A run that shared the allowance records no `points_spent`.
   It records an upper bound in its own column.
4. **A setting, `EVIDENCE_RUNS_AT_ONCE`**, 1 by default, 2 at most.

**What it does not do:** speed up a bulk backlog. The Refresh control's runs have
priority 0, so they still go one at a time. That was the issue's headline case.
See decision 2.

## Decisions for the owner

| #   | Decision                                                      | Recommendation                                                                                                 |
| --- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | Build now, or measure first?                                  | Measure first, and build only if no "do not build" result below applies                                        |
| 2   | May bulk work use the second slot when no reader waits?       | No. A run cannot be interrupted, so a reader arriving next would wait again                                    |
| 3   | Hold a flat 3,500 points, or an estimate per mode?            | Flat. It is already the limit runs are sized to, and it costs nothing until 11,000 points are spent in an hour |
| 4   | Two tier searches at once?                                    | No. Characters in one press share guild reads, and would pay for them twice                                    |
| 5   | Spend of runs that overlapped: leave it null, or estimate it? | Null, with an upper bound beside it                                                                            |
| 6   | Two runs on visitors' own keys at once?                       | No. One at a time, whoever owns the key                                                                        |

## Is it still worth doing?

Run these on `test` in a read-only session (`default_transaction_read_only=on`).
They name no character, and were run against a freshly migrated database with
made-up rows. Cost rows are kept for 28 days. Queries 1 and 3 start on 24
December, after #849, #850 and slot waits (#889) were live. **Run them on or after
7 January**, for two weeks of rows.

**Do not build this if any of these is true:**

| Result                                                                                                                                                             | Why                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| Query 1: reader origins (`dossier_initial`, `applicant_sheet`, `dossier_read`, `fingerprint_admission`) have a p95 wait under 60 s, or under 20 attempts over 60 s | A second slot saves at most about half of a wait       |
| Query 1: under 100 reader attempts                                                                                                                                 | Not enough to decide. Wait, do not guess               |
| Query 2: the bursts readers waited in had under 7,000 points left                                                                                                  | The second slot would be shut when it is needed        |
| Query 5: over 1% of attempts `throttled`                                                                                                                           | Two runs send more requests at once                    |
| Worker heap already over 700 MB                                                                                                                                    | `dossier-read-memory.md` says to raise the limit first |

These thresholds are judgement, not measurement. Two more readings change the
design rather than stop it:

- **Query 3 mostly "tier search":** consider only moving tier searches below
  dossier reads. It is a far smaller change.
- **Query 4 `over_reserve` above 0:** 3,500 is too low. Raise it first.

### 1. Waits by origin and priority

`priority` is null once pg-boss has pruned the job.

```sql
SELECT cost.origin,
       job.priority,
       count(*) AS attempts,
       count(wait.ms) AS measured,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY wait.ms)::numeric
         / 1000, 1) AS wait_p50_s,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY wait.ms)::numeric
         / 1000, 1) AS wait_p95_s,
       round(max(wait.ms) / 1000.0, 1) AS wait_max_s,
       count(*) FILTER (WHERE wait.ms > 60000) AS over_60_s
FROM character_evidence_run_costs cost
JOIN character_evidence_runs run ON run.id = cost.run_id
LEFT JOIN pgboss.job job
  ON job.name = 'collect-character-evidence'
 AND job.id::text = run.queue_job_id
CROSS JOIN LATERAL (
  SELECT coalesce(
    cost.slot_wait_ms,
    CASE WHEN cost.attempt = 1 THEN cost.queue_wait_ms END
  ) AS ms
) wait
WHERE cost.recorded_at >= timestamptz '2026-12-24 00:00+00'
  AND cost.outcome <> 'running'
GROUP BY cost.origin, job.priority
ORDER BY job.priority DESC NULLS LAST, attempts DESC;
```

### 2. How busy the slot was, and the points left

One row per burst of five minutes or more. `points` leaves out the `unmeasured`
attempts, so it is a floor. `least_left` is the lowest opening reading.

```sql
WITH attempts AS (
  SELECT recorded_at - duration_ms * interval '1 millisecond' AS started_at,
         recorded_at AS ended_at,
         duration_ms,
         coalesce(slot_wait_ms, queue_wait_ms) AS wait_ms,
         credentials IN ('own', 'service_fallback') AS service,
         points_spent,
         points_remaining_before
  FROM character_evidence_run_costs
  WHERE recorded_at >= now() - interval '28 days'
    AND duration_ms IS NOT NULL
), marked AS (
  SELECT *,
         started_at > coalesce(
           max(ended_at) OVER (
             ORDER BY started_at, ended_at
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ),
           '-infinity'
         ) + interval '30 seconds' AS opens
  FROM attempts
), numbered AS (
  SELECT *,
         count(*) FILTER (WHERE opens) OVER (ORDER BY started_at, ended_at)
           AS burst
  FROM marked
), bursts AS (
  SELECT min(started_at) AS began,
         count(*) AS attempts,
         extract(epoch FROM max(ended_at) - min(started_at)) AS wall_s,
         sum(duration_ms) / 1000.0 AS busy_s,
         sum(points_spent) FILTER (WHERE service) AS points,
         count(*) FILTER (WHERE service AND points_spent IS NULL) AS unmeasured,
         min(points_remaining_before) FILTER (WHERE service) AS least_left,
         max(wait_ms) / 1000.0 AS longest_wait_s
  FROM numbered
  GROUP BY burst
)
SELECT date_trunc('minute', began) AS began,
       attempts,
       round(wall_s / 60, 1) AS wall_min,
       round(100 * busy_s / wall_s) AS busy_pct,
       round(points::numeric) AS points,
       unmeasured,
       round((points * 3600)::numeric / wall_s) AS points_an_hour,
       round(least_left::numeric) AS least_left,
       round(longest_wait_s) AS longest_wait_s
FROM bursts
WHERE wall_s >= 300
ORDER BY wall_s DESC
LIMIT 30;
```

### 3. What held readers up

```sql
WITH attempts AS (
  SELECT cost.run_id,
         cost.attempt,
         cost.origin,
         run.root_region AS region,
         run.root_realm_slug AS realm,
         run.root_normalized_name AS name,
         cost.recorded_at AS ended_at,
         cost.recorded_at - cost.duration_ms * interval '1 millisecond'
           AS started_at,
         coalesce(
           cost.slot_wait_ms,
           CASE WHEN cost.attempt = 1 THEN cost.queue_wait_ms END
         ) AS wait_ms
  FROM character_evidence_run_costs cost
  JOIN character_evidence_runs run ON run.id = cost.run_id
  WHERE cost.recorded_at >= timestamptz '2026-12-24 00:00+00'
    AND cost.duration_ms IS NOT NULL
), waits AS (
  SELECT *, started_at - wait_ms * interval '1 millisecond' AS ready_at
  FROM attempts
  WHERE wait_ms >= 5000
    AND origin IN ('dossier_initial', 'applicant_sheet', 'dossier_read',
                   'fingerprint_admission')
)
SELECT CASE
         WHEN ahead.origin = 'tier_search' THEN 'tier search'
         WHEN ahead.origin NOT IN ('dossier_initial', 'applicant_sheet',
                                   'dossier_read', 'fingerprint_admission')
           THEN 'background'
         WHEN (ahead.region, ahead.realm, ahead.name)
            = (waits.region, waits.realm, waits.name) THEN 'same dossier'
         ELSE 'another dossier'
       END AS slot_was_on,
       count(DISTINCT (waits.run_id, waits.attempt)) AS readers_held_up,
       round(sum(extract(epoch FROM
         least(ahead.ended_at, waits.started_at)
         - greatest(ahead.started_at, waits.ready_at)))) AS seconds
FROM waits
JOIN attempts ahead
  ON ahead.started_at < waits.started_at
 AND ahead.ended_at > waits.ready_at
 AND (ahead.run_id, ahead.attempt) <> (waits.run_id, waits.attempt)
GROUP BY 1
ORDER BY seconds DESC;
```

### 4. Points and time per run, by mode

```sql
SELECT cost.mode,
       run.light_refresh AS light,
       cost.credentials = 'visitor' AS visitor_key,
       count(*) AS attempts,
       count(cost.points_spent) AS measured,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY cost.points_spent)
         ::numeric) AS points_p50,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY cost.points_spent)
         ::numeric) AS points_p95,
       round(max(cost.points_spent)::numeric) AS points_max,
       count(*) FILTER (WHERE cost.points_spent > 3500) AS over_reserve,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY cost.duration_ms)
         ::numeric / 1000, 1) AS run_p50_s,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY cost.duration_ms)
         ::numeric / 1000, 1) AS run_p95_s,
       round(max(cost.duration_ms) / 1000.0, 1) AS run_max_s,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY cost.db_max_call_ms)
         ::numeric) AS slowest_db_call_p95_ms
FROM character_evidence_run_costs cost
JOIN character_evidence_runs run ON run.id = cost.run_id
WHERE cost.recorded_at >= now() - interval '28 days'
  AND cost.outcome NOT IN ('running', 'points_budget_low')
GROUP BY 1, 2, 3
ORDER BY attempts DESC;
```

### 5. Retries, refusals and throttling

```sql
SELECT outcome,
       count(*) AS attempts,
       count(*) FILTER (WHERE attempt > 1) AS retries,
       count(*) FILTER (
         WHERE limitation_code = 'rate_limited'
            OR parse_limitation_code = 'parse_rate_limited'
       ) AS throttled,
       round(min(points_remaining_before)::numeric) AS least_left
FROM character_evidence_run_costs
WHERE recorded_at >= now() - interval '28 days'
GROUP BY outcome
ORDER BY attempts DESC;
```

### Memory

Run the worker's half of "Is the limit in effect" in
[`dossier-read-memory.md`](../../operations/dossier-read-memory.md). What one
evidence run adds is **unknown**. With two discovery cycles and other work
running, the heap peaked at 61 MB and RSS at 459 MB (measured, #842); the heap
limit is 1,024 MB.

## How it works today

| Subject       | Behaviour                                                                                                                                                      | Where                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Slot          | One worker registration, `localConcurrency: 1`, highest priority first. Per process, so a deploy's overlap can already run two                                 | `packages/database/src/queue.ts` `workCharacterEvidence`                                     |
| Admission     | The run is claimed, then the allowance is read. It is refused if less than the reserve is left: 3,500, at most 30% of the limit. A failed read lets it through | `applicant-evidence-job-handler.ts` `admitOrRefuse`; `evidence-run-budget.ts` `belowReserve` |
| Refusal       | The run stays active and is retried at the reset, or after 30 minutes if sooner. The fifth attempt fails it                                                    | `pointsBudgetRefusal`; `queueOptions`                                                        |
| 429           | No retry in place. The run publishes `partial` with a retry time, and stored kills are carried forward                                                         | `transport.ts` `graphqlOnce`; `repository.ts` `publish`                                      |
| Hourly reset  | Known only from the reading. Spend is null if the run may have crossed it                                                                                      | `pointsSpentWithinWindow` (#888)                                                             |
| Cancelled run | Aborted after a 5 s grace. It has no spend; its opening row becomes `cancelled`                                                                                | `queue.ts` `stop`; `closeCancelledRunCosts` (#890)                                           |
| Dead run      | pg-boss retries it after 30 minutes; the five-minute sweep settles it once no job can run                                                                      | `recover-abandoned-evidence-runs.ts`                                                         |
| Visitor's key | Its own client, its own allowance, reserve at most 30% of it. A lost key falls back to the service's                                                           | `gatewayFor` (#856)                                                                          |

The applicant watcher makes its own check, and already sets points aside for
every active service run. It needs no change.

## Design

### The hold

**What and how much.** One hold per attempt, of the reserve that attempt is
admitted under (`effectiveReserve`), so 3,500 on the service's 18,000. It is an
upper limit, not a forecast:

- Parse-only runs are capped to fit it (`parseOnlyRequestCap`).
- A tier search's caps come to about 2,100 points at the documented prices
  (inferred: 60 attendance pages at 28, 30 report reads at 2.1, 24 parses at
  13.2).
- An ordinary run reads five history pages at most for each name, plus parses and
  attendance recovery. Four on 24 December spent 224 points together (measured,
  #849). Its true maximum is query 4's job.

p95 by mode, as the issue suggests, is exceeded by one run in 20 by definition,
and would come from a sample that overlap makes harder to collect.

**Where.** A new table, `evidence_points_holds`: run id, attempt, `allowance`
(`service` or `visitor`), points, `reserved_at`, `expires_at`, `released_at`. No
key, account or character. Rows go with their run, and after 28 days.

**Taking it.**

1. Note the database time, then read the allowance from Warcraft Logs.
2. In one transaction, under one advisory lock for the allowance, add up the
   other runs' unexpired holds that are unreleased **or were released since step
   1**. Admit if `left - others >= own hold`, and insert the hold.

Counting recent releases closes #291's gap: whatever another run spent after the
reading is still covered by its hold. Points it spent before the reading are
counted twice, which only errs towards waiting. With no other hold, the test is
exactly today's.

**When it does not fit.** If the run would be admitted alone, it waits for the
other hold to go, checking the table every 5 s and reading the allowance again
only then. It keeps its slot, so this is one run at a time, as today. After five
minutes it takes an ordinary refusal. Refusing at once would burn its five
attempts on a wait of seconds. The wait ends on shutdown.

**Letting go.** Released after the closing reading, on every path including a
failure or an abort. A hard kill leaves it until `expires_at`, 31 minutes after
it was taken, just past the job's own 30-minute limit. Until then the worker is
stricter than it need be, never looser. A new attempt replaces its run's older
holds.

**The hourly reset** needs no rule. Holds carry over, and the next reading shows
the new hour. A run across the reset is counted in full against the new hour,
which is cautious.

**Estimate against reality.** Holds are never adjusted mid-run. Warcraft Logs'
own counter is the truth, and each admission reads it afresh. A run that spends
more than its hold shows in query 4.

**Not covered:** a few single-point reads by the web and the applicant watcher,
as today. A failed allowance reading still lets a run through, as today.

### Visitors' own keys

They never touch the service's holds. Two runs on one visitor's key would repeat
#291 on a much smaller allowance, and telling keys apart would mean storing
something derived from them. So one visitor-key run goes at a time, through the
same table with `allowance = 'visitor'`. It can run beside a service run, and
neither marks the other's spend. No visitor-key run had ever been made on `test`
by 30 September (measured, #855), so this should cost nothing.

### Whose points were spent

Two overlapping runs each see the other's spend in their own delta.

- **Alone** (no other hold on the same allowance between the opening and closing
  readings): `points_spent` as today, with #888's reset rule.
- **Shared:** `points_spent` is null, `allowance_shared` is true, and the delta
  goes in `points_spent_at_most`. Null already means "unavailable", so existing
  sums and percentiles stay right and are only less complete.
- **Total for a group that overlapped:** first opening less last closing. This
  stays exact, unless it crosses the reset.

Three readers of `points_spent` need care:

- **#342's `unaccounted_spend` query** compares neighbours. It must compare whole
  overlapping groups instead, or it fires on healthy runs. The query for a
  cancelled attempt's upper bound needs the same.
- **The retry cost limit** treats null as expensive, so a cheap failure that
  overlapped would lose its retry. It uses `points_spent_at_most` instead: at or
  below 250 is proof enough that a retry is cheap.
- **The applicant watcher** reads the 28-day maximum. Shared rows drop out rather
  than inflating it, and its configured minimum still applies.

Waiting for a hold gets its own column, `points_hold_wait_ms`, so it does not
read as run time.

### Fairness

Slot B is a second registration on the same queue with pg-boss's
`minPriority: 20`. It works on the job's current priority, so background work a
reader joins, which #844 promotes, can use slot B at once.

Tier searches share priority 20, and one press can queue 50. They get one pg-boss
group with `localGroupConcurrency: 1`, as discovery uses for a character.
**Both registrations must pass that option.** pg-boss 12.27.0 counts a group per
queue name, so the count spans the two slots, but a registration without the
option neither counts its own jobs nor skips a full group. If only slot B passed
it, slot A could still run a second tier search beside it.

The count is also per process, so two tier searches can overlap while a deploy
replaces the worker. That can happen today and is acceptable: it costs some
repeated guild reads, never evidence.

One at a time also keeps two things true:

- #1048's order, where a press's send order is its run order.
- The guild attendance cache, which only replays finished walks. A page costs
  about 28 points.

| Slot A      | Slot B           | A reader arriving waits for                          |
| ----------- | ---------------- | ---------------------------------------------------- |
| Bulk        | Free or a reader | Nobody, or the shorter run                           |
| Tier search | Free or a reader | Nobody, or the shorter run                           |
| Bulk        | Tier search      | The shorter run: the worst case, no worse than today |
| Reader      | Reader           | The shorter run                                      |

### Safety

| Concern                                 | Why it holds                                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Same character twice                    | A unique index allows one active run per character, and pg-boss one job per run. Unchanged                                                                                                 |
| Partial snapshot visible, or kills lost | `publish` locks the run and commits everything in one transaction, and merges only its own character's evidence. Unchanged                                                                 |
| Two runs writing shared rows            | Raider.IO encounters are the shared table; they are written in id order to avoid a deadlock. Needs a test with two runs                                                                    |
| Shared client                           | Request counts, timings and the stop after a timeout are per call or per run; the token source already allows concurrent use                                                               |
| Requests in flight                      | At most 4 parse requests a run, so 8. Whether Warcraft Logs limits that is **unknown**                                                                                                     |
| Database                                | Pools do not grow, so the budget test still holds. Two runs and two sweeps share the worker's 10 connections. Some evidence calls took 1 to 2.2 s while sweeps overlapped (measured, #842) |
| Idle load                               | One more poll loop, at 1 s                                                                                                                                                                 |
| CPU and memory                          | Runs mostly wait on the network. **Unknown** for two; measured at rollout                                                                                                                  |
| Shutdown                                | Both runs get the same abort at the same time and settle side by side. Each adds one small write to a tight window. If that is lost, the hold expires                                      |

**Points are the limit in a long burst.** At about 56 points (#849's four runs)
and 22 s (#887's 24), one busy slot spends about 9,000 an hour, not the 3,600
measured in September. Two would reach 11,000, where they drop back to one, in
roughly 35 minutes. This is inferred from two small samples; query 2 gives the
real rate. A 14-character dossier is about 800 points, so readers are well inside
it, but a long bulk drain would gain little even with both slots.

## Migration

Number **0096**: 0095 landed with #1049. Check again before starting. It adds `evidence_points_holds` and three
nullable columns on `character_evidence_run_costs`: `allowance_shared`,
`points_spent_at_most` and `points_hold_wait_ms`. No default and no backfill.
Null means not recorded. The old worker ignores all of it during a deploy.

## Pull requests

Each is safe to merge alone. #1048, which changed how tier searches are queued,
is on `main`, so nothing else has to land first.

1. **Record holds and shared spend.** Migration 0096. Holds are written and
   released but never refuse anything. Updates the two queries in
   `evidence-run-cost.md`.
   _Tests:_ released on success, failure, refusal and abort; expiry; shared runs
   record null and an upper bound; the reset rule still applies; a visitor run
   and a service run do not mark each other; the retry limit with a bound; the
   document's queries on overlapping rows.
2. **Enforce holds when two runs are allowed.** Nothing can turn it on yet.
   _Tests, on PostgreSQL:_ two admissions racing for 7,000 and for 6,999 points; a
   release between reading and lock; waiting, then admitted; the wait running out;
   abort while waiting; an expired hold; one visitor run at a time; the same
   answers as today when no other hold exists.
3. **The setting and the second slot.** `EVIDENCE_RUNS_AT_ONCE` accepts 1 or 2,
   and 2 is refused at startup if `EVIDENCE_POINTS_RESERVE` is 0.
   _Tests, on real pg-boss:_ at 1, one registration and today's order; at 2, bulk
   never fills both, a promoted job uses slot B, and tier searches stay single
   and in order, retries included, whichever slot holds the first (tried once
   with it in slot A and once in slot B); two runs publish while readers see
   only whole
   snapshots, with no kill lost; shutdown settles both.

## Rollout

1. Merge all three with the setting at 1. Save the output of the five queries.
2. Set `EVIDENCE_RUNS_AT_ONCE=2` on the `test` worker. That redeploys it.
3. Refresh a dossier of about 14 characters that is due. After a week, rerun the
   queries. Compare reader p95 wait, a dossier's time to its last character, time
   per run, throttling, slowest database call, heap and hold waits.

**Going back:** set it to 1. The worker restarts, any running run is retried as in
any deploy, and leftover holds are ignored at 1. Nothing needs migrating back.

**Go back if:**

- Any snapshot is partial, any verified kill is lost, or a run gets stuck.
- An allowance opens below 0, or refusals rise without more work.
- Over 1% of attempts are throttled.
- Reader p95 wait falls by less than 25%, or runs take over 50% longer.
- Worker heap passes 700 MB.

Leave production at 1 until `test` has run a clean week at 2.

## Alternatives rejected

- **Do nothing.** The right answer if the queries say so, and today's default.
- **More overlap inside one run.** #849 and #850 did the main parts, and it keeps
  spend simple. It helps every run, but a long run still blocks everyone. If
  waits prove to be mostly long runs, look here again first.
- **Just raise `localConcurrency`.** Brings #291 back.
- **Two slots with `reserve >= 2 x worst run`** (#355), no holds. A flat 7,000
  would refuse a lone run that is allowed today, and two runs in one second would
  still not see each other.
- **Holds in the worker's memory.** Simpler, no migration, and enough for one
  worker. But every deploy overlaps two workers, and a shared run could not be
  proved from the database. The nearest alternative if the table seems too much.
- **Charge each request to its run by price.** Prices are measured, not
  published, and vary by query, so the figure would look exact and drift.
- **A separate queue for readers.** Splits #844's priorities and promotions
  across two queues for what `minPriority` does in one.
- **Three or more slots.** Nothing measured supports it, and holds would shut the
  third at 10,500 points left.
