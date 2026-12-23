-- What the evidence loaders pick, as order-independent hashes. Read-only.
-- Run before and after a prune pass: every line must be identical. See
-- evidence-prune.md for the one legitimate reason a line can change.
--
-- "As of" fixes the publications considered, so one that lands between the two
-- runs of this file does not change the answer. It defaults to now; set it to
-- the same time in both runs with:
--   SET slashwho.as_of = '2026-12-24T09:00:00Z';
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30min';
SET LOCAL max_parallel_workers_per_gather = 0;

-- 1. The snapshot a dossier shows: every row of each newest publication, and
-- of each newest search of a tier.
WITH published AS (
  SELECT id,
         row_number() OVER (PARTITION BY region, realm_slug, normalized_name
                            ORDER BY completed_at DESC, id DESC) = 1 AS newest,
         mode = 'tier_search' AND row_number() OVER (
           PARTITION BY region, realm_slug, normalized_name, mode, tier_search_raid_id
           ORDER BY completed_at DESC, id DESC) = 1 AS newest_tier_search
    FROM character_evidence_runs
   WHERE status IN ('complete', 'partial')
     AND completed_at <= COALESCE(NULLIF(current_setting('slashwho.as_of', true), '')::timestamptz, now())
), shown AS MATERIALIZED (
  SELECT id FROM published WHERE newest OR newest_tier_search
)
SELECT 'shown_kills' AS loaded, count(*) AS row_count,
       COALESCE(sum(hashtextextended(kill::text, 0)), 0) AS hash
  FROM character_mythic_kills kill JOIN shown ON shown.id = kill.evidence_run_id
UNION ALL
SELECT 'shown_wipes', count(*), COALESCE(sum(hashtextextended(wipe::text, 0)), 0)
  FROM character_mythic_wipes wipe JOIN shown ON shown.id = wipe.evidence_run_id
UNION ALL
SELECT 'shown_tier_bests', count(*), COALESCE(sum(hashtextextended(best::text, 0)), 0)
  FROM character_tier_best_parses best JOIN shown ON shown.id = best.evidence_run_id
UNION ALL
-- A publish carries these forward from the newest publication too.
SELECT 'shown_first_kills', count(*), COALESCE(sum(hashtextextended(kill::text, 0)), 0)
  FROM character_raiderio_first_kills kill JOIN shown ON shown.id = kill.evidence_run_id
ORDER BY 1;

-- 2. What a publish carries forward: the newest copy of every fight and tier
-- best on any publication, and the greatest times recorded for each.
WITH run AS MATERIALIZED (
  SELECT id, region, realm_slug, normalized_name, completed_at
    FROM character_evidence_runs
   WHERE status IN ('complete', 'partial')
     AND completed_at <= COALESCE(NULLIF(current_setting('slashwho.as_of', true), '')::timestamptz, now())
), kills AS (
  SELECT DISTINCT ON (run.region, run.realm_slug, run.normalized_name, kill.fight_url)
         kill::text AS copy
    FROM character_mythic_kills kill JOIN run ON run.id = kill.evidence_run_id
   ORDER BY run.region, run.realm_slug, run.normalized_name, kill.fight_url,
            run.completed_at DESC, run.id DESC
), kill_times AS (
  SELECT concat_ws('|', run.region, run.realm_slug, run.normalized_name, kill.fight_url,
                   max(kill.collected_at), max(kill.parses_read_at)) AS copy
    FROM character_mythic_kills kill JOIN run ON run.id = kill.evidence_run_id
   GROUP BY run.region, run.realm_slug, run.normalized_name, kill.fight_url
), wipes AS (
  SELECT DISTINCT ON (run.region, run.realm_slug, run.normalized_name, wipe.fight_url)
         wipe::text AS copy
    FROM character_mythic_wipes wipe JOIN run ON run.id = wipe.evidence_run_id
   ORDER BY run.region, run.realm_slug, run.normalized_name, wipe.fight_url,
            run.completed_at DESC, run.id DESC
), tier_bests AS (
  SELECT DISTINCT ON (run.region, run.realm_slug, run.normalized_name, best.raid_id, best.boss_id)
         best::text AS copy
    FROM character_tier_best_parses best JOIN run ON run.id = best.evidence_run_id
   ORDER BY run.region, run.realm_slug, run.normalized_name, best.raid_id, best.boss_id,
            run.completed_at DESC, run.id DESC
), tier_zones AS (
  SELECT concat_ws('|', run.region, run.realm_slug, run.normalized_name, best.raid_id,
                   max(best.collected_at)) AS copy
    FROM character_tier_best_parses best JOIN run ON run.id = best.evidence_run_id
   GROUP BY run.region, run.realm_slug, run.normalized_name, best.raid_id
)
SELECT 'carried_kills' AS loaded, count(*) AS row_count,
       COALESCE(sum(hashtextextended(copy, 0)), 0) AS hash FROM kills
UNION ALL
SELECT 'carried_kill_times', count(*), COALESCE(sum(hashtextextended(copy, 0)), 0) FROM kill_times
UNION ALL
SELECT 'carried_wipes', count(*), COALESCE(sum(hashtextextended(copy, 0)), 0) FROM wipes
UNION ALL
SELECT 'carried_tier_bests', count(*), COALESCE(sum(hashtextextended(copy, 0)), 0) FROM tier_bests
UNION ALL
SELECT 'collected_tier_zones', count(*), COALESCE(sum(hashtextextended(copy, 0)), 0) FROM tier_zones
ORDER BY 1;

COMMIT;
