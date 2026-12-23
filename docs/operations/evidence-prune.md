# Superseded evidence prune

Every evidence publication writes the character's whole merged history again
under its own run. The worker's hourly maintenance cleanup can delete the older
copies (#898, #976). It deletes data, so it is **off** until
`EVIDENCE_PRUNE_ENABLED=true` is set on the worker.

## What it deletes

Rows of `character_mythic_kills`, `character_mythic_wipes`,
`character_tier_best_parses` and `character_raiderio_first_kills`, one
superseded run at a time, oldest first. A row goes only when a strictly newer
publication of the same character holds the same fight (or the same raid and
boss, for a tier best or a first kill), and that newer copy:

- was collected at the same time or later, and its parses were read at the same
  time or later;
- has a parse for every metric the older copy has one for (a parse of `0` is a
  parse), and a spec, historic rank and rank lookup time wherever it does;
- for a first kill, has the same kill time, and a read encounter, an encounter
  id, a guild, a historic rank, a rank lookup time and a passed presence check
  wherever the older copy does.

So every distinct fight, wipe, tier best and first kill keeps at least one copy, and no
dossier, scan or publication reads anything different afterwards.

Never touched:

- the character's newest publication, its newest `full` publication, and its
  newest search of each tier, which are kept whole;
- a run replaced less than 24 hours ago;
- rows on a run that was never published;
- `character_evidence_runs` rows, with their costs and phases.

A finished run is marked in `superseded_evidence_pruned_at`, and its kills,
wipes and tier bests are never looked at again. A row it kept because nothing newer replaced it _then_ stays for good,
even if a later publication does replace it. That leaves a few extra rows, and
never removes one too many. Runs kept whole are not marked.

First kills joined the prune later (#976), when most runs were already marked.
So each pass, once no unmarked run is left, also takes the first kills of marked
runs that still hold a replaced one, and nothing else of theirs.

## Before switching it on

1. Turn volume backups on, and confirm that one has completed. Nothing else can
   bring a deleted row back.
2. Run [`evidence-prune-dry-run.sql`](evidence-prune-dry-run.sql). It is
   read-only, prints counts only, and may take several minutes.
   `deletable_rows` is what the first full pass would delete. `not_published`
   should have no evidence rows; the prune leaves any there alone, but find out
   why they exist first.
3. Compare the free disk on the volume with `max_wal_size` from the same output.
   PostgreSQL stops if it cannot write its log, and SQL cannot see free disk.
4. Run [`evidence-prune-loader-check.sql`](evidence-prune-loader-check.sql) and
   keep its output.

Then set `EVIDENCE_PRUNE_ENABLED=true` on the worker. Set it back to `false` to
stop; a stopped or redeployed worker ends the pass after the run it is on.

After the first pass, run the loader check again. **Every line must be the
same.** Set the same `slashwho.as_of` in both runs, so that publications in
between do not count. One change is legitimate: a fight that had disappeared,
and that a publication after `as_of` found again, may lose its older copy. To
rule that out, compare across one pass at a time and within a day.

## Pace

A pass checks its limits between runs and stops at the first it reaches:

- `EVIDENCE_PRUNE_WAL_BUDGET_MB` (256 by default, 1 to 1024) of write-ahead log written by
  the whole server since the pass began;
- 120 seconds.

A pass can go over by one run. Deleting a row writes about 400 bytes of log, so
the largest on test (15,058 rows on 2026-12-23) adds about 6 MB. Deleting a run
of that size took under 0.3 s locally.

Each pass logs `evidence_prune` with `prunedRuns`, `prunedKills`, `prunedWipes`,
`prunedTierBests`, `prunedFirstKills`, `walBytes`, `durationMs` and a `stopReason`:

| `stopReason`                | Meaning                                                         |
| --------------------------- | --------------------------------------------------------------- |
| `complete`                  | Nothing prunable is left                                        |
| `wal_budget`, `time_budget` | A limit was reached; the next hour continues                    |
| `stopped`                   | The worker was stopping                                         |
| `locked`                    | Another prune was running                                       |
| `failed`                    | Logged as a warning with the SQLSTATE; that run was rolled back |

## Disk space

An ordinary `VACUUM`, which autovacuum runs by itself, makes the space reusable
but does not shrink the files. Returning it to the disk needs a `VACUUM FULL`
of each table, which locks that table while it runs. That is a separate
decision, best made once a pass reports `complete`.

## Removing a published run by hand

Until the prune runs, deleting a character's newest run by hand leaves the
previous one complete behind it. **After it has run, that is only true for the
24 hours after the newer publication.** Later, the previous run holds only what
the newer one lacked, so its dossier would show gaps, and the deleted run's
copies were the last ones of everything it replaced.

Nothing in the application deletes or fails a published run: removing a
character only suppresses it ([removals](removals.md)). To correct a bad
publication, publish over it with `ops:rebuild`. If a run has to be removed by
hand, restore from a backup taken before it was published.
