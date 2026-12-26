# What a tier-search press waits for

One press of **Search this tier** queues a run for each dossier character that
needs one, and the worker takes evidence runs one at a time. Since #851 a press
queues its short searches first, and answers a character without a run when an
earlier search proves another would find nothing. What one search costs is in
[evidence-run-cost.md](evidence-run-cost.md#what-a-tier-search-costs).

## The order

Every run of a press has the priority every tier search has (#844), and the
queue takes equal priorities oldest first. So the order is only the order the
press sends them in: it passes no run of that priority that was already
waiting, and no later one passes the press's long searches.

A search is expected to be short or long from what is stored
(`expectedTierSearchRequests`):

- what the last measured search of the tier made, less any guild attendance the
  next one would skip;
- for a character with stored evidence in the tier, at least a share for each
  guild its kills were in, because those guilds are walked;
- a middle value when nothing says: after the known short ones, before any that
  walks a guild.

If the stored signals cannot be read, the press queues in the dossier's order,
settles nobody and logs `tier_search_signals_read_failed`. Which characters get
one of the 50 places is still decided in the dossier's order.

## What settles a character

`settledTierSearch` lists every condition. In short, the newest search of the
tier read every ranking from start to end in one run, found nothing that places
the character in the tier, and so had no guild to walk; and nothing stored since
could change that. The tier must have been over for a week before that search,
and the search answers for a week.

Stored attendance being complete does not settle a character. The worker skips
attendance only while a ranked walk is unfinished, and that walk can still find
kills. Nor does a search that walked guilds: which guilds it walked is not
stored.

A settled character costs no run, no points, no place and no allowance. The
press answers `settled`, with the date of the search that proves it, and the
`http_request` record counts it as `tierSearchSettled`
([the Railway guide](../deployment/railway.md)). Nothing about it is stored.

## Each run of recent presses

One row a run, in the order they ran. `press` numbers the presses, newest first.
No character is named. A run put off for the hourly allowance has `attempts`
above 1, and its `wait_s` is only the wait before the first.

```sql
WITH runs AS (
  SELECT dense_rank() OVER (ORDER BY run.created_at DESC, run.correlation_id)
           AS press,
         run.created_at AS pressed_at,
         run.status,
         run.attempt AS attempts,
         extract(epoch FROM run.started_at - run.created_at) AS wait_s,
         extract(epoch FROM run.completed_at - run.started_at) AS run_s,
         cost.tier_search_outcome,
         cost.tier_search_requests,
         cost.points_spent
    FROM character_evidence_runs run
    LEFT JOIN character_evidence_run_costs cost
      ON cost.run_id = run.id AND cost.attempt = run.attempt
   WHERE run.origin = 'tier_search'
     AND run.created_at >= now() - interval '14 days'
)
SELECT press, pressed_at,
       row_number() OVER (PARTITION BY press ORDER BY wait_s) AS ran,
       status, attempts,
       round(wait_s, 1) AS wait_s,
       round(run_s, 1) AS run_s,
       tier_search_outcome, tier_search_requests, points_spent
  FROM runs
 ORDER BY press, ran;
```

In a press made after #851, the runs with no `tier_search_requests` should come
before the ones that walked guilds. A first search of a tier has nothing
measured to go by, so one that turns out long can still run early.

## Presses compared

One row a press with two or more runs. The last run finishes when it always
did: what falls is `median_done_s`, against `total_run_s`, the time the runs
themselves took.

```sql
SELECT run.created_at AS pressed_at,
       count(*) AS runs,
       round((percentile_cont(0.5) WITHIN GROUP (
         ORDER BY extract(epoch FROM run.completed_at - run.created_at)
       ))::numeric, 1) AS median_done_s,
       round(max(extract(epoch FROM run.completed_at - run.created_at)), 1)
         AS last_done_s,
       round(sum(extract(epoch FROM run.completed_at - run.started_at)), 1)
         AS total_run_s
  FROM character_evidence_runs run
 WHERE run.origin = 'tier_search'
   AND run.status IN ('complete', 'partial')
   AND run.attempt = 1
   AND run.created_at >= now() - interval '28 days'
 GROUP BY run.created_at, run.correlation_id
HAVING count(*) > 1
 ORDER BY pressed_at DESC;
```

## Repeats that found nothing again

Searches that walked no guild, made one to seven days after another of the same
character and tier that walked none. These are what settling can save, so after
#851 only the ones a condition above sent back to the queue should appear.

```sql
SELECT date_trunc('day', run.created_at) AS day,
       count(*) AS repeats,
       round(sum(cost.points_spent)::numeric, 1) AS points,
       count(cost.points_spent) AS measured
  FROM character_evidence_runs run
  JOIN character_evidence_run_costs cost
    ON cost.run_id = run.id AND cost.attempt = run.attempt
 WHERE run.origin = 'tier_search'
   AND run.status = 'complete'
   AND cost.tier_search_outcome = 'complete'
   AND cost.tier_search_requests = 0
   AND run.created_at >= now() - interval '28 days'
   AND EXISTS (
     SELECT 1
       FROM character_evidence_runs earlier
       JOIN character_evidence_run_costs spent
         ON spent.run_id = earlier.id AND spent.attempt = earlier.attempt
      WHERE earlier.region = run.region
        AND earlier.realm_slug = run.realm_slug
        AND earlier.normalized_name = run.normalized_name
        AND earlier.tier_search_raid_id = run.tier_search_raid_id
        AND earlier.status = 'complete'
        AND spent.tier_search_outcome = 'complete'
        AND spent.tier_search_requests = 0
        AND earlier.created_at <= run.created_at - interval '1 day'
        AND earlier.created_at > run.created_at - interval '7 days'
   )
 GROUP BY day
 ORDER BY day;
```
