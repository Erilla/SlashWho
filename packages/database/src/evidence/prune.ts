import type { Pool } from "pg";
import type { SupersededEvidencePrune } from "../repositories";
import { withTransaction } from "../sql";

/**
 * Removing evidence copies a newer publication fully replaces (#898, #976).
 *
 * Every publish writes the character's whole merged history under its own run,
 * so a superseded run is mostly copies. A copy is deleted only when a strictly
 * newer published run of the same character holds the same fight and has
 * everything the older copy has. That one rule leaves every loader's answer
 * unchanged by any single delete, so batches, crashes, two prunes at once and
 * a publish reading at the same time all need no further care:
 *
 * - the newest copy of a fight, which `loadPositiveEvidenceForPartial`,
 *   `loadStoredPerformanceByFightUrl` and `loadStoredTierBestParses` pick, has
 *   nothing newer, so it is never deleted;
 * - Raider.IO first kills are read from the newest publication alone;
 * - the greatest `collected_at` and `parses_read_at` stay on some kept copy;
 * - the runs loaded whole are not pruned at all.
 *
 * It holds because those loaders filter runs by status alone, the test used
 * here. A loader that comes to read these rows by mode, scope or evidence
 * version, or to read older copies, has to be matched here first.
 *
 * `docs/operations/evidence-prune-dry-run.sql` states the same rule for an
 * operator to count before deleting; an integration test keeps them equal.
 */

const PUBLISHED = "('complete', 'partial')";

/**
 * The published runs a pass may prune: superseded since before `$1`, and not
 * one of the runs kept whole. Those are the character's newest publication,
 * its newest `full` one, and its newest search of each tier. The order is the
 * loaders' own, and the newest one is left out by having no successor to be
 * superseded by. A run outside that set can never enter it, as
 * only a newer run takes a place in it, so the list stays right for the pass.
 *
 * The grace period runs from the successor's completion, not the run's own: a
 * dossier read picks a run and loads its rows in separate statements, and may
 * have picked this one until the moment it was replaced.
 */
const SUPERSEDED_RUNS = `
  SELECT *
    FROM (
      SELECT id, region, realm_slug, normalized_name, completed_at,
             superseded_evidence_pruned_at,
             lag(completed_at) OVER newest_first AS superseded_at,
             publication_scope = 'full' AND row_number() OVER (
               PARTITION BY region, realm_slug, normalized_name, publication_scope
               ORDER BY completed_at DESC, id DESC
             ) = 1 AS newest_full,
             mode = 'tier_search' AND row_number() OVER (
               PARTITION BY region, realm_slug, normalized_name, mode, tier_search_raid_id
               ORDER BY completed_at DESC, id DESC
             ) = 1 AS newest_tier_search
        FROM character_evidence_runs
       WHERE status IN ${PUBLISHED}
      WINDOW newest_first AS (
        PARTITION BY region, realm_slug, normalized_name
        ORDER BY completed_at DESC, id DESC
      )
    ) published
   WHERE NOT newest_full AND NOT newest_tier_search
     AND superseded_at < $1`;

const UNPRUNED_RUNS = `
  SELECT id FROM (${SUPERSEDED_RUNS}) run
   WHERE superseded_evidence_pruned_at IS NULL
   ORDER BY completed_at, id`;

/** The newer copy has every parse, and the spec, that the older one has. */
const KEEPS_PERFORMANCE = `
  AND (old.damage_parse_state <> 'available' OR newer.damage_parse_state = 'available')
  AND (old.healing_parse_state <> 'available' OR newer.healing_parse_state = 'available')
  AND (old.boss_damage_parse_state <> 'available' OR newer.boss_damage_parse_state = 'available')
  AND (old.spec_name IS NULL OR newer.spec_name IS NOT NULL)
  AND (old.spec_icon_url IS NULL OR newer.spec_icon_url IS NOT NULL)
  AND newer.collected_at >= old.collected_at`;

/**
 * Whether a newer publication replaces `old`, a row of `run`. The scalar
 * subquery with its LIMIT is deliberate: PostgreSQL turns an EXISTS into a
 * join it may hash or sort to disk, and keeps this one as an index lookup per
 * row.
 */
const replaced = (table: string, sameEvidence: string) => `(
       SELECT true
         FROM character_evidence_runs later
         JOIN ${table} newer ON newer.evidence_run_id = later.id
        WHERE later.region = run.region
          AND later.realm_slug = run.realm_slug
          AND later.normalized_name = run.normalized_name
          AND later.status IN ${PUBLISHED}
          AND (later.completed_at, later.id) > (run.completed_at, run.id)
          AND ${sameEvidence}
        LIMIT 1
     )`;

/** Deletes one run's replaced copies. */
const deleteReplaced = (table: string, sameEvidence: string) => `
  DELETE FROM ${table} old
   USING character_evidence_runs run
   WHERE run.id = $1 AND run.status IN ${PUBLISHED}
     AND old.evidence_run_id = run.id
     AND ${replaced(table, sameEvidence)}`;

// `source_fight_key` has always been written as the fight URL, and is what the
// kills' unique index leads to; both must match, so a row where they ever
// differed is kept rather than guessed at.
const DELETE_KILLS = deleteReplaced(
  "character_mythic_kills",
  `newer.source_fight_key = old.source_fight_key
          AND newer.fight_url = old.fight_url
          ${KEEPS_PERFORMANCE}
          AND (old.parses_read_at IS NULL OR newer.parses_read_at >= old.parses_read_at)
          AND (old.historic_world_rank IS NULL OR newer.historic_world_rank IS NOT NULL)
          AND (old.historic_rank_checked_at IS NULL OR newer.historic_rank_checked_at IS NOT NULL)`
);
const DELETE_WIPES = deleteReplaced(
  "character_mythic_wipes",
  "newer.fight_url = old.fight_url"
);
const DELETE_TIER_BESTS = deleteReplaced(
  "character_tier_best_parses",
  `newer.raid_id = old.raid_id
          AND newer.boss_id = old.boss_id
          ${KEEPS_PERFORMANCE}`
);

// Only the newest publication's first kills are ever read (#976). A copy goes
// under the same rule as the rest all the same, so one a complete run dropped
// keeps its last copy.
const FIRST_KILLS = "character_raiderio_first_kills";
const SAME_FIRST_KILL = `newer.raid_slug = old.raid_slug
          AND newer.boss_slug = old.boss_slug
          AND newer.killed_at = old.killed_at
          AND (old.encounter_state <> 'read' OR newer.encounter_state = 'read')
          AND (old.logged_encounter_id IS NULL OR newer.logged_encounter_id IS NOT NULL)
          AND (old.guild_name IS NULL OR newer.guild_name IS NOT NULL)
          AND (old.historic_world_rank IS NULL OR newer.historic_world_rank IS NOT NULL)
          AND (old.historic_rank_checked_at IS NULL OR newer.historic_rank_checked_at IS NOT NULL)
          AND (NOT old.presence_checked OR newer.presence_checked)`;
const DELETE_FIRST_KILLS = deleteReplaced(FIRST_KILLS, SAME_FIRST_KILL);

/**
 * Runs marked pruned that still hold a replaced first kill: those pruned
 * before first kills were (#976), and any whose kept first kill has been
 * replaced since. The rows themselves say what is left, so a run whose every
 * row must stay is not chosen again. The LIMIT stops at a run's first one.
 */
const PRUNED_RUNS_WITH_FIRST_KILLS = `
  SELECT id FROM (${SUPERSEDED_RUNS}) run
   WHERE superseded_evidence_pruned_at IS NOT NULL
     AND (
       SELECT true
         FROM ${FIRST_KILLS} old
        WHERE old.evidence_run_id = run.id
          AND ${replaced(FIRST_KILLS, SAME_FIRST_KILL)}
        LIMIT 1
     )
   ORDER BY completed_at, id`;

/**
 * The most that search may take. It probes every pruned run, and the time
 * budget is only checked between runs, so it needs an end of its own.
 */
const FIRST_KILL_SEARCH_TIMEOUT_MS = 60_000;

/**
 * Prunes one run and marks it, or returns null while another prune runs. A
 * run marked already gives up its first kills alone.
 */
function pruneRun(pool: Pool, runId: string, alreadyPruned: boolean) {
  return withTransaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('evidence-prune', 0)) AS locked"
    );
    if (lock.rows[0]?.locked !== true) return null;
    const remove = async (statement: string) =>
      (await client.query(statement, [runId])).rowCount ?? 0;
    if (alreadyPruned)
      return {
        kills: 0,
        wipes: 0,
        tierBests: 0,
        firstKills: await remove(DELETE_FIRST_KILLS)
      };
    const removed = {
      kills: await remove(DELETE_KILLS),
      wipes: await remove(DELETE_WIPES),
      tierBests: await remove(DELETE_TIER_BESTS),
      firstKills: await remove(DELETE_FIRST_KILLS)
    };
    await client.query(
      `UPDATE character_evidence_runs
          SET superseded_evidence_pruned_at = now()
        WHERE id = $1`,
      [runId]
    );
    return removed;
  });
}

/**
 * One pass: oldest superseded run first, one short transaction each, then the
 * first kills of runs pruned before, until nothing is left or a limit is
 * reached. Limits are checked between runs, so a pass goes over by at most one
 * run. It never throws: a failure rolls back the run it hit and ends the pass,
 * and what earlier runs removed is reported with it.
 */
export async function pruneSupersededEvidence(
  pool: Pool,
  options: Parameters<SupersededEvidencePrune>[0]
): ReturnType<SupersededEvidencePrune> {
  const startedAt = performance.now();
  const total = {
    runs: 0,
    kills: 0,
    wipes: 0,
    tierBests: 0,
    firstKills: 0,
    walBytes: 0
  };
  const limitReached = () => {
    if (options.shouldStop()) return "stopped" as const;
    if (performance.now() - startedAt >= options.timeBudgetMs)
      return "time_budget" as const;
    if (total.walBytes >= options.walBudgetBytes) return "wal_budget" as const;
    return null;
  };
  try {
    const start = await pool.query<{ lsn: string }>(
      "SELECT pg_current_wal_insert_lsn()::text AS lsn"
    );
    /** Prunes these runs in order, and returns the limit that ended it, if any. */
    const pruneRuns = async (
      runs: readonly { id: string }[],
      alreadyPruned: boolean
    ) => {
      for (const { id } of runs) {
        const limit = limitReached();
        if (limit) return limit;
        const removed = await pruneRun(pool, id, alreadyPruned);
        if (removed === null) return "locked" as const;
        total.runs += 1;
        total.kills += removed.kills;
        total.wipes += removed.wipes;
        total.tierBests += removed.tierBests;
        total.firstKills += removed.firstKills;
        // The whole server's WAL, not only this pass's: other writers fill the
        // same disk.
        const wal = await pool.query<{ bytes: string }>(
          "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1::pg_lsn)::text AS bytes",
          [start.rows[0]?.lsn]
        );
        total.walBytes = Number(wal.rows[0]?.bytes ?? 0);
      }
      return null;
    };

    const unpruned = await pool.query<{ id: string }>(UNPRUNED_RUNS, [
      options.supersededBefore
    ]);
    const stopped = (await pruneRuns(unpruned.rows, false)) ?? limitReached();
    if (stopped) return { ...total, stopReason: stopped };
    const pruned = await withTransaction(pool, async (client) => {
      await client.query(
        `SET LOCAL statement_timeout = ${FIRST_KILL_SEARCH_TIMEOUT_MS}`
      );
      // Compiling this query took six times as long as running it on test.
      await client.query("SET LOCAL jit = off");
      return client.query<{ id: string }>(PRUNED_RUNS_WITH_FIRST_KILLS, [
        options.supersededBefore
      ]);
    });
    const stoppedAgain = await pruneRuns(pruned.rows, true);
    if (stoppedAgain) return { ...total, stopReason: stoppedAgain };
    return { ...total, stopReason: "complete" };
  } catch (error) {
    return { ...total, stopReason: "failed", error };
  }
}
