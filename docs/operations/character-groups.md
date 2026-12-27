# Character groups

## Phase 2 reads and deployment gate

Phase 2 reads membership from groups, with the opened character's own latest completed snapshot folded in. A sibling keeps its own URL and root. A fresh group reuses completed discovery; stale searches share one member's active run. A stale page sends one automatic start per load, silently keeping its dossier after refusal or failure. Include and Remove clear the stored group's rows, including suppressed makers; Exclude uses visible makers.

Observation writes remain best effort after the publication commits. A lost recompute is healed by maintenance. A lost observation write is detected by replay and needs a rebuild or another publication; the opened page's snapshot fold-in still preserves its characters.

The Manager must have all four records on the implementation PR before merging or deploying phase 2:

1. Run the replay against the exact deployment commit, with the environment's actual `DOSSIER_CHARACTER_CEILING`. Preserve P1–P7, ledger, drift and path coverage output. Rebuild before replay if phase 1 was reverted.
2. For the seven days immediately preceding deployment, reconcile **every** completed `maintenance-cleanup` job in `pgboss.job` with an `evidence_cache_cleanup` event in Railway's worker logs. Record the UTC interval, job ids and completion times, the matching log events and zero unmatched jobs. A point-in-time connection check cannot replace this reconciliation. The worker's pool uses `application_name=slashwho-worker` and its pg-boss `slashwho-worker-queue` (the web's are `slashwho-web` and `slashwho-web-queue`, the migration command's `slashwho-migrate`, and the operator scripts' `slashwho-script` and `slashwho-script-queue`); use those to identify foreign connections as supporting evidence. Never start a local worker against test or production.
3. Inspect fingerprint observations from chains started before `2026-09-29T11:33:00Z` (#753). Either record an empty list or show every named root's post-#753 chain rerun and a rebuild after those reruns. Check tournament profiles and use chain/run start time rather than observation time. Keep suppressed keys out of published output.
4. Record `APPLICANT_LINKING_ENABLED` from the deployed worker. When enabled, the replay's `applicant_link` coverage must be non-zero. When disabled, record that fact; fixture tests still cover applicant-origin labels.

Keep commit, environment and UTC interval with each record. Do not paste connection strings, passwords or raw provider responses. An approved plan, green CI or clean review does not satisfy these gates.

Worker and web may deploy in either order because publication writes are unchanged. Continue periodic replay after deployment. The legacy page comparison went with `legacyResolveSubjects` (#932); see "The replay's page checks" below. `drift_pending`, `drift_stale_pending` and `maintenance_stale` retain their existing meanings.

Roll phase 2 back by reverting its code; phase 1's writes continue. Before reverting phase 1 itself or emptying its tables, turn `APPLICANT_LINKING_ENABLED` off as described under Rollback below.

## Phase 3: rejection and expiry (#903)

Phase 3 adds the reviewer's "Not the same person" action and 90-day expiry
for observed links. PR #931 carries it as six commits, which squash into
one on main. The first is the one a rollback keeps:

1. **The rejection filters.** One rejection rule now covers both halves of
   the counting links, so a rejected manual or applicant link no longer
   counts. The fold-in skips a rejected character, and the bot API's stored
   reads and adds honour rejections.
2. **Migration 0077.** It adds three columns:
   `character_connections.rejected_character_id`,
   `character_groups.links_valid_until` and
   `applicant_source_applications.skipped_rejected_count`. It also widens
   two CHECKs.
3. **The reviewer controls.** "Not the same person" and its undo, the
   rejoin alert, and #813's `skipped_rejected`.
4. **Expiry.**
5. **Docs**, this section among them.
6. **An end-to-end test** of the reviewer controls, which goes with them on
   a rollback.

### Before the deploy

Expiry applies the moment the code reads, not at the next recompute. Count
what it will remove, so the change on pages is expected. A pair keeps
counting while any of its rows is fresh, and a rejected pair never counts
anyway, so count pairs, not rows:

```sql
-- Pairs that stop counting at once: every row older than the TTL, and no
-- rejection.
WITH expiring AS (
  SELECT c.character_low_id AS low, c.character_high_id AS high
  FROM character_connections c
  WHERE c.kind = 'observed'
  GROUP BY c.character_low_id, c.character_high_id
  HAVING max(c.observed_at) <= now() - interval '90 days'
     AND NOT EXISTS (
       SELECT 1 FROM character_connections r
       WHERE r.kind = 'rejected'
         AND r.character_low_id = c.character_low_id
         AND r.character_high_id = c.character_high_id)
)
SELECT
  (SELECT count(*) FROM expiring) AS expiring_pairs,
  -- Stored groups holding such a pair. Each may split at its next
  -- recompute, within one maintenance pass; only a pair that was the
  -- group's sole bridge splits it.
  (SELECT count(DISTINCT m.group_id)
     FROM expiring e
     JOIN character_group_members m ON m.character_id = e.low) AS groups_that_may_split;
```

Record the two counts with the deploy's commit and UTC time. Do not record
character names.

### After the deploy

- Every group's `links_valid_until` is NULL until it is next recomputed. NULL
  is never due, so the expiry step has nothing to do until the first
  maintenance cycle has rewritten them.
- The replay reports a group that an expired link splits as
  `drift_pending`, under the usual stale bound, until that cycle runs.
- Run the replay after the first maintenance cycle completes.

### Behaviour

- **"Not the same person"** writes `rejected` rows from the cut character
  (and every Warcraft Logs alias of it on the page) to everything the page
  still reaches that it links to directly, at any age, then recomputes.
  - The characters reached only through it leave with it.
  - If the rows did not split the page, the edit rolls back, and the route
    answers `connection_rejection_unavailable` (503). One retry is
    reasonable.
- **Undo** is on the page the rejection was made from, and only there. It
  deletes whole rejection actions whose subject is that character.
- **A later link can rejoin** a rejected character. Every recompute counts
  such rejoins, whatever the groups' sizes. The rejoined character shows as
  an ordinary member, and a reviewer can reject again.
- **Expiry.** An observed link stops counting 90 days after it was last
  observed (`CONNECTION_MERGE_TTL_DAYS`). Its far end stays on its
  observer's page and on no other. Re-observation renews it. Manual links,
  applicant links and rejections never expire. For an observer whose sweep
  always skips a 404 guild, expiry is the cleanup for its fingerprint links.

### Races, accepted

None of these can be prevented without moving locks that phase 2 placed
deliberately. Each is caught afterwards by the rejoin alert.

- An observation write takes no groups lock, so a publication landing while a
  cut is in progress can write a link that rejoins the cut character.
- #813's link step checks for a rejection on its own connection and writes
  the link on another, so a cut between the two can be rejoined by that link.

### Log records

- **`character_groups_rejoined`** with `stage` and `rejoins`, counts only.
  - `stage` is `publication`, `maintenance` (from the recompute cycle or the
    expiry step) or `notice`. `notice` is a rejoin a web or bot edit made,
    which the web cannot alert: it enqueues a `group-rejoin-notice` job, and
    the worker sends it.
  - Each one also goes to `MAINTAINER_ALERT_WEBHOOK_URL` when it is set.
- **`character_groups_expiry`** with `groupsRecomputed`, `mergedGroups` and
  `durationMs`. It comes from the expiry step, which runs first in the hourly
  maintenance, capped at 15 s of the 30 s groups budget. The recompute cycle
  takes what remains.
- **`character_groups_expiry_failed`**, at warn, with `errorName`,
  `errorCode` (`null` when there is no safe one), and `durationMs`. The
  recompute cycle still runs.
- **`applicant_links`** gains `skipped_rejected`.

### Rollback

1. Set `APPLICANT_LINKING_ENABLED=false` on the worker first, as for any
   groups rollback (see Rollback below).
2. Revert commits 3, 4 and 6 only: the reviewer controls, expiry and the
   end-to-end test of the controls. On main they are one squashed commit,
   so `git revert` cannot pick them out. Reverse-apply them from the PR's
   own head, which GitHub keeps after the merge:

   ```bash
   git fetch origin refs/pull/931/head:refs/remotes/origin/pr-931
   migration=$(git log --format=%H -n1 --grep='^feat(database): migration 0077' origin/pr-931)
   e2e=$(git log --format=%H -n1 --grep='^test(e2e): Not the same person' origin/pr-931)
   # Commits 3 to 6 sit between them; docs (commit 5) stay.
   git diff "$migration" "$e2e" -- . ':!docs' ':!CONTEXT.md' | git apply -R --3way
   ```

   Then run the full gate, including e2e, and open the revert as its own
   PR.
   - **Commit 1 stays.** It holds both rejection filters: the manual-half
     filter and the fold-in's skip. With them in place, rejections stay in
     force and no rejected character silently rejoins. Reverting it as well
     would let every rejected pair count again.
   - **Commit 1's bot change cannot be undone by reverting phase 3.** The
     bot API's `rejected` create outcome and `addCharacter` 409, and its
     reads filtered to page members, ship in commit 1, so they stay. Bot
     clients keep seeing `rejected` for a rejected pair.
   - **Expired links count again** after the revert, so groups they had
     split can rejoin until phase 3 is re-applied.
   - **Migration 0077 stays applied**, with `when` 1792357200000. Its
     columns are additive and harmless to the reverted code. A later
     migration on the reverted tree must take a `when` strictly greater
     than 1792357200000, or Drizzle skips it silently.

3. Switch `APPLICANT_LINKING_ENABLED` back on once the revert is deployed.

## What phase 1 is

The worker writes character groups best effort, alongside its existing
publications. Nothing reads them yet: no dossier page, no search result and no
API response is affected by what this phase writes. The replay
(`ops:replay-groups`) is the gate that decides whether phase 2 can begin
reading them. It reconciles the stored ledger and groups against a fresh,
independent read of today's dossiers, and fails loudly rather than silently
passing bad data forward.

## Reaching the live database

`ops:rebuild-groups` and `ops:replay-groups` are repository commands that run
on the maintainer's machine, so, exactly as
[Connecting the maintainer shell](removals.md#connecting-the-maintainer-shell)
describes for `ops:removals`, they need a `DATABASE_URL` that resolves from outside Railway's network:

```bash
railway link
pg_vars="$(railway variables list --service Postgres --environment test --kv)"
pg_var() { printf '%s\n' "$pg_vars" | sed -n "s/^$1=//p"; }
DATABASE_URL="$(pg_var DATABASE_PUBLIC_URL)"
if [ -z "$DATABASE_URL" ]; then
  DATABASE_URL="$(PGU="$(pg_var PGUSER)" PGP="$(pg_var PGPASSWORD)" PGD="$(pg_var PGDATABASE)" \
    PH="$(pg_var RAILWAY_TCP_PROXY_DOMAIN)" PP="$(pg_var RAILWAY_TCP_PROXY_PORT)" node -e '
      const e = process.env;
      if (e.PGU && e.PGP && e.PGD && e.PH && e.PP)
        process.stdout.write(`postgresql://${encodeURIComponent(e.PGU)}:${encodeURIComponent(e.PGP)}@${e.PH}:${e.PP}/${encodeURIComponent(e.PGD)}`);
    ')"
fi
export DATABASE_URL
unset pg_vars
test -n "$DATABASE_URL" || echo "enable the Postgres TCP proxy for this environment first"
node -e 'const u = new URL(process.env.DATABASE_URL); console.log(`${u.host}${u.pathname}`)'
```

Not every environment's Postgres service defines `DATABASE_PUBLIC_URL`
(`test` does not), so the block falls back to building the same URL from
`PGUSER`, `PGPASSWORD`, `PGDATABASE` and the TCP proxy's
`RAILWAY_TCP_PROXY_DOMAIN` and `RAILWAY_TCP_PROXY_PORT`, URL-encoding the
user, password and database. It never echoes the URL or the password: its
last line prints only `host:port/database`.

Railway's proxy hosts are shared across environments and differ only by
port, so check both the host and the port against the intended environment
before running anything:

```bash
railway variables list --service Postgres --environment test --kv | grep -E '^(RAILWAY_ENVIRONMENT_NAME|RAILWAY_TCP_PROXY_DOMAIN|RAILWAY_TCP_PROXY_PORT|PGDATABASE)='
```

Run `unset DATABASE_URL` when the operation is finished, and never paste the
value into a file, an issue, or the operations log.

**Never run a worker against test's or production's database from outside
Railway.** Use this `DATABASE_URL` only for the `ops:` commands. A worker
started with it joins the same pg-boss queues as the Railway worker and takes
its jobs. Between 10-06
19:00 and 10-09 00:00 UTC, about 25 hourly maintenance jobs on test were taken
by an unknown consumer outside Railway: they completed in `pgboss.job` but
left no record in the Railway worker's logs. Phase 2 does not ship until such
a consumer is confirmed gone.

Before any replay, export the web's `DOSSIER_CHARACTER_CEILING` too. The
replay checks pages against the ceiling the web applies, and without the
variable it uses the default, 50, whatever the web is set to:

```bash
ceiling="$(railway variables list --service web --environment test --kv | sed -n 's/^DOSSIER_CHARACTER_CEILING=//p')"
if [ -n "$ceiling" ]; then export DOSSIER_CHARACTER_CEILING="$ceiling"; else unset DOSSIER_CHARACTER_CEILING; fi
```

When the web does not set it, it uses the same default, so leaving it unset
is then correct.

The replay's pool opens every session with
`default_transaction_read_only=on`, so its audit read cannot write.

## Before the deploy

Check the number of groups on test. Every character has a group of its own,
and each maintenance step recomputes one group in about 15 round trips, so a
cycle that needs more than one hourly pass lengthens the drift bound (see
[`drift_pending` versus `drift_stale_pending`](#drift_pending-versus-drift_stale_pending)).
Once the migration has run, `SELECT count(*) FROM character_groups` gives the
number; before it, `SELECT count(*) FROM characters` is the same. Note it
beside the first replay, so a later cycle length can be read against it.

## After the deploy

1. Confirm the worker and web are both on the phase 1 commit
   (`railway deployment list -s worker -e test`), with no older worker still
   running.
2. Run `corepack pnpm ops:rebuild-groups --confirm <host:port/database>`
   once, when test is quiet, where the target is the live (`test`) database's host,
   port and database name. Run without `--confirm` first: the script names
   the `host:port/database` that `DATABASE_URL` points at, never the URL or
   its password, and refuses to run. Railway's proxy hosts are shared across
   environments and differ only by port, so check the port as well as the
   host against the `test` values that the connection check above prints,
   then run it again with `--confirm` and that exact target. This step
   is load-bearing, not a convenience: the replay's ledger checks only cover
   the window starting at the newest `backfill`/`rebuild` ledger row. The
   migration's backfill runs at deploy, but an older worker can still finish
   a run or a sweep cycle after it. That publication writes no ledger row and
   no observations, so the replay reports it as a lost write under check (a),
   and its new members fail check (b). The rebuild re-derives every observer
   from its latest snapshot and moves the window start past those
   publications. Skip this step and the first replays fail on writes the
   phase 1 worker never saw. The three-day window starts from this rebuild's
   `written_at`.
3. Run `corepack pnpm ops:replay-groups`, with the ceiling exported as
   above, and keep its JSON. Its `windowStart` should be the rebuild's time,
   and `publicationsChecked` counts the publications check (a) looked at: a
   replay run just after a rebuild checks almost nothing, and says so.

## Daily

Run the replay, and search the worker logs for
`character_groups_write_failed`. `railway logs` returns at most 5,000 lines
per call, so read each worker deployment's logs by id and page through the
day with `--since` and `--until`:

```bash
railway logs <deployment-id> -s worker -e test --json -n 5000 --since <ISO> --until <ISO>
```

in 30-minute slices, filtering the `--json` lines (one object per line, with
`event` among the fields) in a small script rather than by grepping text.

Each `character_groups_write_failed` record carries a `stage`:

- `stage: "write"` is a lost observation write, which the replay's ledger
  checks cannot explain. It restarts the three days.
- `stage: "recompute"` is a group recompute that failed after its write
  committed, or a maintenance pass that failed. No write was lost: the next
  maintenance cycle recomputes the groups it missed. It does not restart the
  three days on its own. A recompute that never heals shows up in the replay
  as `drift_stale_pending`, which does.

A replay failure, a `stage: "write"` record, or an `a_completeness` finding
means: fix the cause, rebuild, and restart the three days.

Treat a lone `drift` the same way. `observedEver` counts every snapshot a
root has ever had, so removing a manual link between a pair that was once
observed can fail as `drift` until the next cycle recomputes the group. Wait
until a maintenance cycle that started after the last manual removal has
completed (`lastCycleStartedAt` is later than the removal), then run the
replay again. A `drift` that survives that run is real.

## Triggering each risky path

Each path needs at least one publication in the window, and the replay's
`coverage` shows which appeared:

- **A first sweep cycle.** Search, on the test site, a character that has
  never been swept (no `fingerprint_sweep_states` row). This writes both
  families in one ledger write: a Raider.IO row and a fingerprint row.
  Coverage: `sweep_publication` and `sweep_first_cycle` (from the fingerprint
  row), plus that row's own reason, `matched` or `capped`.
- **A capped sweep, a continuation and a seal.** Search a character whose
  guild roster exceeds `BLIZZARD_SWEEP_REQUEST_CAP` (300), such as one in a
  large guild. Cycle 1 publishes reason `capped` (coverage: `capped`,
  `sweep_publication`, `sweep_first_cycle`). The admission worker then runs
  continuation cycles, each also reason `capped` (coverage: `capped`,
  `sweep_publication`, `sweep_continuation`), until a cycle reads to the end
  of the roster: the seal. Coverage adds `sweep_seal` alongside
  `sweep_continuation`. A seal is recognised by its reservation, which
  published without the `fingerprint_sweep_capped` limitation, not by its
  ledger reason: a seal is usually `matched` or `unread`, but it is
  `skipped_guild` when its chain skipped a guild, and `blocked_by_newer` when
  a newer run holds the observer, while a capped cycle that skipped a guild
  is also `skipped_guild`. Watch the admission logs for
  `fingerprint_admission` records.
- **A live-sweep completion.** This cannot be triggered on test. The path is
  a search made more than `FRESHNESS_HOURS` (24 h) after a capped search,
  while that search's chain is still continuing: the run completes against
  the live snapshot, writing a Raider.IO-only, no-reservation row. A healthy
  chain on test seals within about 15 minutes, so the path arises only after
  a fault such as a stranded chain. It is covered by tests instead (see
  [Exit criteria](#exit-criteria)). If it does occur, coverage shows
  `live_sweep_completion` only — the row carries no `sweepReservationId`, so
  it never counts towards `sweep_publication`.
- **A `not_due` refresh.** Search a character swept within the last 7 days
  whose dossier is over 24 hours old; for example, repeat a first-cycle
  search the next day. Coverage: `not_due_refresh`, alongside the row's own
  reason, `raiderio_complete`, `raiderio_limited` or `privacy_hidden`.
  `not_due_refresh` counts a Raider.IO row, other than a baseline or a
  live-sweep completion, from a run with no fingerprint row, whose observer
  has an earlier fingerprint row. It can therefore also count another
  Raider.IO-only run of a root that was swept before, not only a `not_due`
  refresh, so confirm the path from the `fingerprint_admission` records in
  the admission logs.
- **A privacy-hidden run.** Search a character with no public Raider.IO
  claim, such as one whose dossier today reads "Raider.IO shows no public
  account claim". Coverage: `privacy_hidden`.
- **Manual connection add and remove.** On any dossier page, add a connected
  character, and later remove one. The add shows in coverage as
  `manual_added`; the remove leaves no ledger trace and instead must be
  checked by hand, in the replay's `drift_manual` report rather than in
  `coverage`. `drift_manual` is a stored group coarser than the links now
  justify, across characters no published snapshot ever showed one of them
  observing the other. A coarser group across a pair some snapshot did
  show is a missed split, and fails as `drift`. A live-sweep completion
  never publishes a snapshot of its own, so a pair only it observed sits
  outside snapshot history, and a missed split between such a pair reports
  as `drift_manual`; closing that gap needs pair ids on the ledger, which is
  deferred. Check that the next
  maintenance cycle's `character_groups_recompute` record appears for both
  changes, and that the replay shows no failing drift.

## Exit criteria

From the spec:

- three consecutive days of passing replays;
- no failing drift (`drift` or `drift_stale_pending`) after each completed
  cursor cycle, and no `maintenance_stale` — `drift_pending` and
  `drift_manual` are reports, not failures, and do not block on their own;
- no `character_groups_write_failed` with `stage: "write"`, and no
  `a_completeness` finding — a `stage: "recompute"` record heals through the
  maintenance cycle and blocks only if the replay then reports
  `drift_stale_pending`;
- every path above appears in `coverage`, except the live-sweep completion,
  which chains on test never reach because they seal within minutes. That
  path is covered by the handler test "only adds Raider.IO observations on a
  live-sweep completion" in
  `packages/application/src/discovery-job-handler.test.ts` and the
  integration test "7. accounts for a live-sweep completion that finds a new
  alt" in `tests/integration/character-groups-replay.test.ts`. The replay
  still counts `live_sweep_completion`, so the first replay after the path
  occurs naturally checks it for real;
- the integration suite passing.

### `drift_pending` versus `drift_stale_pending`

`drift_pending` is expected and reported, not failed: a stored group can
lag its trigger while the recompute catches up. The trigger is a member's
earliest write that no completed cycle covers, an ungrouped character's
creation, or the earliest manual change no completed cycle covers. Taking
the earliest uncovered write, not the newest, means a group written every
hour still goes stale.

The bound is `max(2 h, 1 h + 2 × (lastCycleCompletedAt − lastCycleStartedAt))`,
or 2 h before any cycle has completed. The measured cycle length is clamped
to 6 h, so the bound is at most 13 h: a cycle that straddled a worker outage
measures the outage too, and must not mask the next stall. A maintenance pass completes at most
two cycles: it stops at the first completed cycle that began during it. So
a trigger that lands just after a cycle starts can wait up to an hour for the
next pass, then for the current cycle and a covering one. Once a pending
arm's trigger is older than the bound, the replay reports it instead as the
failure `drift_stale_pending`, naming the bound in minutes. That means the
maintenance recompute is not completing its cycles. Check the worker's
`character_groups_recompute` records for whether cycles are starting,
finishing, and finishing inside their budget.

### `maintenance_stale`

The replay fails `maintenance_stale` when no maintenance cycle has completed
within the same bound, measured from the later of `windowStart` and
`lastCycleCompletedAt`. Both times, and `lastCycleStartedAt`, are in the
replay's JSON. With no cycle completed, drift is never judged, so without
this check a maintenance pass that throws every time would pass the replay.
Check the worker's `character_groups_write_failed` records with
`stage: "recompute"`, and the `character_groups_recompute` records, for why
cycles stopped completing.

### The replay's page checks

Since #932 the replay no longer compares each page with the old
snapshot-only read, which is gone. It resolves every root's page over the
recomputed groups, from the same consistent read as the rest of the audit,
and fails:

- `page_missing`: a root with a latest snapshot has no page;
- `snapshot_member_missing`: a member of the root's own latest snapshot is
  not on its page. A suppressed member, and one with a rejected pair against
  a page member ("Not the same person"), are meant to be absent;
- `over_ceiling`: a page has characters past the ceiling.

A page any of whose characters published under 10 minutes ago is counted in
`pendingPages`, not `pages`, and checked by the next replay.

## Bot reads from the group (#932)

The bot API's stored reads resolve from the group read. A group member with
no completed evidence and no active evidence or discovery run is left out of
the bot's response, unless it is the root, in the root's own snapshot, the
root's own manual target or pending (a user decision, 2026-12-01). So group
growth never holds the bot at `collecting`; such a member appears once
someone opens the page or its own discovery runs.

## Log records

- `character_groups_recompute` with `groupsRecomputed`, `cycleCompleted`,
  `cyclesCompleted`, `mergedGroups` and `durationMs`. `cyclesCompleted` is
  0, 1 or 2: a pass finishes the cycle already in progress, and stops at the
  first completed cycle that began during it;
- `character_groups_merged` with `mergedGroups` and `stage` (`publication`
  from the handler's recompute, or `maintenance` from the pass), when a
  recompute joins two or more groups that each had more than one member.
  `mergedGroups` counts the recomputed groups that did. It is logged only,
  with no webhook, and counts merges through manual links as well as
  observed ones;
- `character_groups_write` with `unknownCharacters`;
- `character_groups_write_failed`, at warn, with `stage` (`write` or
  `recompute`), `errorName`, and `errorCode` (`null` when there is no safe
  one): the PostgreSQL
  SQLSTATE (`55P03` is a lock timeout), or the repository's own error code.
  The maintenance pass adds `durationMs`.

## Rollback

Set `APPLICANT_LINKING_ENABLED=false` on the worker first, before reverting
phase 1 or emptying `character_connections`. #813's link step reads those
links for its cross-group check, so against frozen or missing links it would
allow or refuse merges wrongly. Switch it back on only after the roll-forward
and rebuild.

Then revert the code. The tables go stale, and nothing reads them. After a
roll-forward, rebuild and restart the three days.

Reverting the code does not revert the migration. 0069, with `when`
1792011600020, stays applied, and Drizzle skips any migration whose `when` is
not strictly greater than the newest applied one. So a later migration added
on the reverted tree must take a `when` strictly greater than 1792011600020.
Following the usual +1 convention from the reverted tree's newest migration
(0068_raiderio_vantus_null, `when` 1792011600019) would give it 1792011600020
exactly, and Drizzle would skip it silently.
