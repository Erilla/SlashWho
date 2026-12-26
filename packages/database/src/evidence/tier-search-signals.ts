import type { CharacterKey } from "@slashwho/domain";

import type { EvidenceRunStatus, TierSearchSignals } from "../repositories";
import type { Queryable } from "../sql";
import { CURRENT_EVIDENCE_VERSION } from "./freshness";

type SignalsRow = {
  region: CharacterKey["region"];
  realm_slug: string;
  normalized_name: string;
  active: boolean;
  alias_added_at: Date | null;
  known_guilds: number;
  encounters: [string, string, string | null][] | null;
  search_status: EvidenceRunStatus | null;
  search_created_at: Date | null;
  search_current_version: boolean | null;
  search_whole_ranked_walk: boolean | null;
  search_outcome: string | null;
  search_requests: number | null;
  attendance_skipped: boolean;
  last_requests: number | null;
  last_attendance_requests: number | null;
};

/**
 * What is stored about each character that says what searching the tier again
 * would cost, or that it would find nothing (#851). One statement, so every
 * fact about a character is from the same moment: a collection that publishes
 * meanwhile is seen either as in flight or by what it stored. No lock is
 * taken, and no provider is asked.
 *
 * `attendance_skipped` is the worker's own rule for not walking guilds again,
 * from the rows `storedEvidenceTiers` reads.
 */
export async function loadTierSearchSignals(
  client: Queryable,
  keys: readonly CharacterKey[],
  raidId: string
): Promise<TierSearchSignals[]> {
  if (keys.length === 0) return [];
  const { rows } = await client.query<SignalsRow>(
    `SELECT keys.region, keys.realm_slug, keys.normalized_name,
            EXISTS (
              SELECT 1 FROM character_evidence_runs run
               WHERE run.region = keys.region
                 AND run.realm_slug = keys.realm_slug
                 AND run.normalized_name = keys.normalized_name
                 AND run.status IN ('queued', 'running', 'retrying')
            ) AS active,
            (
              SELECT max(alias.created_at)
                FROM characters
                JOIN character_historic_aliases alias
                  ON alias.character_id = characters.id
               WHERE characters.region = keys.region
                 AND characters.realm_slug = keys.realm_slug
                 AND characters.normalized_name = keys.normalized_name
            ) AS alias_added_at,
            (
              SELECT count(DISTINCT (kill.guild_name, kill.guild_realm))::int
                FROM character_mythic_kills kill
               WHERE kill.evidence_run_id = snapshot.id
                 AND kill.guild_name IS NOT NULL
            ) AS known_guilds,
            (
              SELECT json_agg(json_build_array(
                       seen.raid_name, seen.boss_name, seen.journal_boss_id))
                FROM (
                  SELECT raid_name, boss_name, journal_boss_id
                    FROM character_mythic_kills
                   WHERE evidence_run_id = snapshot.id
                   UNION
                  SELECT raid_name, boss_name, journal_boss_id
                    FROM character_mythic_wipes
                   WHERE evidence_run_id = snapshot.id
                ) seen
            ) AS encounters,
            search.status AS search_status,
            search.created_at AS search_created_at,
            search.evidence_version >= $5 AS search_current_version,
            -- Finished, and begun at the start: a walk resumed from a saved
            -- cursor vouches only for what it read itself.
            search.ranked_backfill_attempted
              AND search.ranked_backfill_cursor IS NULL
              AND (
                SELECT earlier.ranked_backfill_cursor IS NULL
                  FROM character_evidence_runs earlier
                 WHERE earlier.region = keys.region
                   AND earlier.realm_slug = keys.realm_slug
                   AND earlier.normalized_name = keys.normalized_name
                   AND earlier.mode = 'tier_search'
                   AND earlier.tier_search_raid_id = $4
                   AND earlier.status IN ('complete', 'partial')
                   AND earlier.ranked_backfill_attempted
                   AND earlier.id <> search.id
                 ORDER BY earlier.completed_at DESC, earlier.id DESC
                 LIMIT 1
              ) IS NOT FALSE AS search_whole_ranked_walk,
            published.tier_search_outcome AS search_outcome,
            published.tier_search_requests AS search_requests,
            COALESCE((
              SELECT run.ranked_backfill_cursor IS NOT NULL
                FROM character_evidence_runs run
               WHERE run.region = keys.region
                 AND run.realm_slug = keys.realm_slug
                 AND run.normalized_name = keys.normalized_name
                 AND run.mode = 'tier_search'
                 AND run.tier_search_raid_id = $4
                 AND run.status IN ('complete', 'partial')
                 AND run.ranked_backfill_attempted
               ORDER BY run.completed_at DESC, run.id DESC
               LIMIT 1
            ), false)
            AND COALESCE((
              SELECT cost.tier_search_outcome = 'complete'
                FROM character_evidence_runs run
                JOIN character_evidence_run_costs cost ON cost.run_id = run.id
               WHERE run.region = keys.region
                 AND run.realm_slug = keys.realm_slug
                 AND run.normalized_name = keys.normalized_name
                 AND run.mode = 'tier_search'
                 AND run.tier_search_raid_id = $4
                 AND run.status IN ('complete', 'partial')
                 AND cost.tier_search_outcome IS NOT NULL
               ORDER BY run.completed_at DESC, cost.attempt DESC
               LIMIT 1
            ), false) AS attendance_skipped,
            spent.requests AS last_requests,
            spent.attendance_requests AS last_attendance_requests
       FROM unnest($1::text[], $2::text[], $3::text[])
              WITH ORDINALITY AS keys(region, realm_slug, normalized_name, ordinal)
       LEFT JOIN LATERAL (
         SELECT run.id
           FROM character_evidence_runs run
          WHERE run.region = keys.region
            AND run.realm_slug = keys.realm_slug
            AND run.normalized_name = keys.normalized_name
            AND run.status IN ('complete', 'partial')
          ORDER BY run.completed_at DESC, run.id DESC
          LIMIT 1
       ) snapshot ON true
       LEFT JOIN LATERAL (
         SELECT run.id, run.status, run.attempt, run.created_at,
                run.evidence_version, run.ranked_backfill_attempted,
                run.ranked_backfill_cursor
           FROM character_evidence_runs run
          WHERE run.region = keys.region
            AND run.realm_slug = keys.realm_slug
            AND run.normalized_name = keys.normalized_name
            AND run.mode = 'tier_search'
            AND run.tier_search_raid_id = $4
          ORDER BY run.created_at DESC, run.id DESC
          LIMIT 1
       ) search ON true
       -- The attempt that published, not an earlier one of the same run.
       LEFT JOIN character_evidence_run_costs published
         ON published.run_id = search.id AND published.attempt = search.attempt
       LEFT JOIN LATERAL (
         SELECT cost.zone_rankings_requests + cost.fight_parses_requests
                  + cost.ranking_identities_requests
                  + cost.guild_attendance_requests + cost.guild_report_requests
                  + cost.report_hydration_requests
                  + cost.character_guilds_requests AS requests,
                COALESCE(cost.tier_search_requests, 0) AS attendance_requests
           FROM character_evidence_runs run
           JOIN character_evidence_run_costs cost ON cost.run_id = run.id
          WHERE run.region = keys.region
            AND run.realm_slug = keys.realm_slug
            AND run.normalized_name = keys.normalized_name
            AND run.mode = 'tier_search'
            AND run.tier_search_raid_id = $4
            AND run.status IN ('complete', 'partial')
            AND cost.outcome IN ('complete', 'partial')
          ORDER BY run.created_at DESC, run.id DESC, cost.attempt DESC
          LIMIT 1
       ) spent ON true
      ORDER BY keys.ordinal`,
    [
      keys.map((key) => key.region),
      keys.map((key) => key.realm),
      keys.map((key) => key.name),
      raidId,
      CURRENT_EVIDENCE_VERSION
    ]
  );
  return rows.map((row) => ({
    key: {
      region: row.region,
      realm: row.realm_slug,
      name: row.normalized_name
    },
    active: row.active,
    formerNameAddedAt: row.alias_added_at,
    knownGuilds: row.known_guilds,
    storedEncounters: (row.encounters ?? []).map(
      ([raidName, bossName, journalBossId]) => ({
        raidName,
        bossName,
        journalBossId
      })
    ),
    newestSearch:
      row.search_status === null || row.search_created_at === null
        ? null
        : {
            status: row.search_status,
            createdAt: row.search_created_at,
            currentVersion: row.search_current_version === true,
            wholeRankedWalk: row.search_whole_ranked_walk === true,
            attendanceOutcome: row.search_outcome,
            attendanceRequests: row.search_requests
          },
    attendanceSkipped: row.attendance_skipped,
    lastRequests: row.last_requests,
    lastAttendanceRequests: row.last_attendance_requests
  }));
}
