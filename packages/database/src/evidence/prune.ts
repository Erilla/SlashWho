import type { Pool } from "pg";
import type { SupersededEvidencePrune } from "../repositories";
import { withTransaction } from "../sql";

/**
 * Removing evidence copies a newer publication fully replaces (#898).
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
 * The published runs a pass may prune: superseded since before `$1`, not yet
 * pruned, and not one of the runs kept whole. Those are the character's newest
 * publication, its newest `full` one, and its newest search of each tier. The
 * order is the loaders' own, and the newest one is left out by having no
 * successor to be superseded by. A run outside that set can never enter it, as
 * only a newer run takes a place in it, so the list stays right for the pass.
 *
 * The grace period runs from the successor's completion, not the run's own: a
 * dossier read picks a run and loads its rows in separate statements, and may
 * have picked this one until the moment it was replaced.
 */
const PRUNABLE_RUNS = `
  SELECT id
    FROM (
      SELECT id, completed_at, superseded_evidence_pruned_at,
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
     AND superseded_at < $1
     AND superseded_evidence_pruned_at IS NULL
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
 * Deletes one run's replaced copies. The scalar subquery with its LIMIT is
 * deliberate: PostgreSQL turns an EXISTS into a join it may hash or sort to
 * disk, and keeps this one as an index lookup per row.
 */
const deleteReplaced = (table: string, sameEvidence: string) => `
  DELETE FROM ${table} old
   USING character_evidence_runs run
   WHERE run.id = $1 AND run.status IN ${PUBLISHED}
     AND old.evidence_run_id = run.id
     AND (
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

/** Prunes one run and marks it, or returns null while another prune runs. */
function pruneRun(pool: Pool, runId: string) {
  return withTransaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('evidence-prune', 0)) AS locked"
    );
    if (lock.rows[0]?.locked !== true) return null;
    const remove = async (statement: string) =>
      (await client.query(statement, [runId])).rowCount ?? 0;
    const removed = {
      kills: await remove(DELETE_KILLS),
      wipes: await remove(DELETE_WIPES),
      tierBests: await remove(DELETE_TIER_BESTS)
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
 * One pass: oldest superseded run first, one short transaction each, until
 * nothing is left or a limit is reached. Limits are checked between runs, so a
 * pass goes over by at most one run. It never throws: a failure rolls back the
 * run it hit and ends the pass, and what earlier runs removed is reported with
 * it.
 */
export async function pruneSupersededEvidence(
  pool: Pool,
  options: Parameters<SupersededEvidencePrune>[0]
): ReturnType<SupersededEvidencePrune> {
  const startedAt = performance.now();
  const total = { runs: 0, kills: 0, wipes: 0, tierBests: 0, walBytes: 0 };
  try {
    const start = await pool.query<{ lsn: string }>(
      "SELECT pg_current_wal_insert_lsn()::text AS lsn"
    );
    const runs = await pool.query<{ id: string }>(PRUNABLE_RUNS, [
      options.supersededBefore
    ]);
    for (const { id } of runs.rows) {
      if (options.shouldStop()) return { ...total, stopReason: "stopped" };
      if (performance.now() - startedAt >= options.timeBudgetMs)
        return { ...total, stopReason: "time_budget" };
      if (total.walBytes >= options.walBudgetBytes)
        return { ...total, stopReason: "wal_budget" };
      const removed = await pruneRun(pool, id);
      if (removed === null) return { ...total, stopReason: "locked" };
      total.runs += 1;
      total.kills += removed.kills;
      total.wipes += removed.wipes;
      total.tierBests += removed.tierBests;
      // The whole server's WAL, not only this pass's: other writers fill the
      // same disk.
      const wal = await pool.query<{ bytes: string }>(
        "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1::pg_lsn)::text AS bytes",
        [start.rows[0]?.lsn]
      );
      total.walBytes = Number(wal.rows[0]?.bytes ?? 0);
    }
    return { ...total, stopReason: "complete" };
  } catch (error) {
    return { ...total, stopReason: "failed", error };
  }
}
