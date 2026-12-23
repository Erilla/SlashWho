-- What the superseded evidence prune (#898, #976) would delete. Read-only.
-- See evidence-prune.md. Prints counts only, never a character.
--
-- The rule here is the one in packages/database/src/evidence/prune.ts, and
-- tests/integration/evidence-prune.test.ts runs this file and requires its
-- `deletable_rows` to equal what the prune then deletes. Change them together.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30min';
SET LOCAL max_parallel_workers_per_gather = 0;

-- 1. Runs by what the prune makes of them.
WITH published AS (
  SELECT *,
         lag(completed_at) OVER newest_first AS superseded_at,
         row_number() OVER newest_first AS place,
         publication_scope = 'full' AND row_number() OVER (
           PARTITION BY region, realm_slug, normalized_name, publication_scope
           ORDER BY completed_at DESC, id DESC) = 1 AS newest_full,
         mode = 'tier_search' AND row_number() OVER (
           PARTITION BY region, realm_slug, normalized_name, mode, tier_search_raid_id
           ORDER BY completed_at DESC, id DESC) = 1 AS newest_tier_search
    FROM character_evidence_runs
   WHERE status IN ('complete', 'partial')
  WINDOW newest_first AS (PARTITION BY region, realm_slug, normalized_name
                          ORDER BY completed_at DESC, id DESC)
)
SELECT CASE
         WHEN run.status NOT IN ('complete', 'partial') THEN 'not_published'
         WHEN published.place = 1 THEN 'newest'
         WHEN published.newest_full THEN 'newest_full'
         WHEN published.newest_tier_search THEN 'newest_tier_search'
         WHEN published.superseded_at < now() - interval '24 hours'
           THEN CASE WHEN run.superseded_evidence_pruned_at IS NULL
                     THEN 'prunable' ELSE 'pruned' END
         ELSE 'grace_period'
       END AS run_state,
       count(*) AS runs
  FROM character_evidence_runs run
  LEFT JOIN published ON published.id = run.id
 GROUP BY 1 ORDER BY 1;

-- 2. Evidence rows by table and by the state of their run. Only rows of a
-- `prunable` run can be deletable, and first kills of a `pruned` one, which are
-- looked at again; the rest of its rows are copies nothing newer replaces, and
-- stay. `not_published` should be 0 rows: the prune leaves
-- any there alone.
WITH published AS (
  SELECT *,
         lag(completed_at) OVER newest_first AS superseded_at,
         row_number() OVER newest_first AS place,
         publication_scope = 'full' AND row_number() OVER (
           PARTITION BY region, realm_slug, normalized_name, publication_scope
           ORDER BY completed_at DESC, id DESC) = 1 AS newest_full,
         mode = 'tier_search' AND row_number() OVER (
           PARTITION BY region, realm_slug, normalized_name, mode, tier_search_raid_id
           ORDER BY completed_at DESC, id DESC) = 1 AS newest_tier_search
    FROM character_evidence_runs
   WHERE status IN ('complete', 'partial')
  WINDOW newest_first AS (PARTITION BY region, realm_slug, normalized_name
                          ORDER BY completed_at DESC, id DESC)
), run AS MATERIALIZED (
  SELECT evidence_run.id, evidence_run.region, evidence_run.realm_slug,
         evidence_run.normalized_name, evidence_run.completed_at,
         CASE
           WHEN evidence_run.status NOT IN ('complete', 'partial') THEN 'not_published'
           WHEN published.place = 1 THEN 'newest'
           WHEN published.newest_full THEN 'newest_full'
           WHEN published.newest_tier_search THEN 'newest_tier_search'
           WHEN published.superseded_at < now() - interval '24 hours'
             THEN CASE WHEN evidence_run.superseded_evidence_pruned_at IS NULL
                       THEN 'prunable' ELSE 'pruned' END
           ELSE 'grace_period'
         END AS state
    FROM character_evidence_runs evidence_run
    LEFT JOIN published ON published.id = evidence_run.id
)
SELECT 'character_mythic_wipes' AS table_name, run.state AS run_state,
       count(*) AS evidence_rows,
       count(*) FILTER (WHERE CASE WHEN run.state = 'prunable' THEN (
         SELECT true
           FROM character_evidence_runs later
           JOIN character_mythic_wipes newer ON newer.evidence_run_id = later.id
          WHERE later.region = run.region
            AND later.realm_slug = run.realm_slug
            AND later.normalized_name = run.normalized_name
            AND later.status IN ('complete', 'partial')
            AND (later.completed_at, later.id) > (run.completed_at, run.id)
            AND newer.fight_url = old.fight_url
          LIMIT 1) END) AS deletable_rows
  FROM character_mythic_wipes old JOIN run ON run.id = old.evidence_run_id
 GROUP BY run.state
UNION ALL
SELECT 'character_mythic_kills', run.state, count(*),
       count(*) FILTER (WHERE CASE WHEN run.state = 'prunable' THEN (
         SELECT true
           FROM character_evidence_runs later
           JOIN character_mythic_kills newer ON newer.evidence_run_id = later.id
          WHERE later.region = run.region
            AND later.realm_slug = run.realm_slug
            AND later.normalized_name = run.normalized_name
            AND later.status IN ('complete', 'partial')
            AND (later.completed_at, later.id) > (run.completed_at, run.id)
            AND newer.source_fight_key = old.source_fight_key
            AND newer.fight_url = old.fight_url
            AND (old.damage_parse_state <> 'available' OR newer.damage_parse_state = 'available')
            AND (old.healing_parse_state <> 'available' OR newer.healing_parse_state = 'available')
            AND (old.boss_damage_parse_state <> 'available' OR newer.boss_damage_parse_state = 'available')
            AND (old.spec_name IS NULL OR newer.spec_name IS NOT NULL)
            AND (old.spec_icon_url IS NULL OR newer.spec_icon_url IS NOT NULL)
            AND newer.collected_at >= old.collected_at
            AND (old.parses_read_at IS NULL OR newer.parses_read_at >= old.parses_read_at)
            AND (old.historic_world_rank IS NULL OR newer.historic_world_rank IS NOT NULL)
            AND (old.historic_rank_checked_at IS NULL OR newer.historic_rank_checked_at IS NOT NULL)
          LIMIT 1) END)
  FROM character_mythic_kills old JOIN run ON run.id = old.evidence_run_id
 GROUP BY run.state
UNION ALL
SELECT 'character_tier_best_parses', run.state, count(*),
       count(*) FILTER (WHERE CASE WHEN run.state = 'prunable' THEN (
         SELECT true
           FROM character_evidence_runs later
           JOIN character_tier_best_parses newer ON newer.evidence_run_id = later.id
          WHERE later.region = run.region
            AND later.realm_slug = run.realm_slug
            AND later.normalized_name = run.normalized_name
            AND later.status IN ('complete', 'partial')
            AND (later.completed_at, later.id) > (run.completed_at, run.id)
            AND newer.raid_id = old.raid_id
            AND newer.boss_id = old.boss_id
            AND (old.damage_parse_state <> 'available' OR newer.damage_parse_state = 'available')
            AND (old.healing_parse_state <> 'available' OR newer.healing_parse_state = 'available')
            AND (old.boss_damage_parse_state <> 'available' OR newer.boss_damage_parse_state = 'available')
            AND (old.spec_name IS NULL OR newer.spec_name IS NOT NULL)
            AND (old.spec_icon_url IS NULL OR newer.spec_icon_url IS NOT NULL)
            AND newer.collected_at >= old.collected_at
          LIMIT 1) END)
  FROM character_tier_best_parses old JOIN run ON run.id = old.evidence_run_id
 GROUP BY run.state
UNION ALL
SELECT 'character_raiderio_first_kills', run.state, count(*),
       count(*) FILTER (WHERE CASE WHEN run.state IN ('prunable', 'pruned') THEN (
         SELECT true
           FROM character_evidence_runs later
           JOIN character_raiderio_first_kills newer ON newer.evidence_run_id = later.id
          WHERE later.region = run.region
            AND later.realm_slug = run.realm_slug
            AND later.normalized_name = run.normalized_name
            AND later.status IN ('complete', 'partial')
            AND (later.completed_at, later.id) > (run.completed_at, run.id)
            AND newer.raid_slug = old.raid_slug
            AND newer.boss_slug = old.boss_slug
            AND newer.killed_at = old.killed_at
            AND (old.encounter_state <> 'read' OR newer.encounter_state = 'read')
            AND (old.logged_encounter_id IS NULL OR newer.logged_encounter_id IS NOT NULL)
            AND (old.guild_name IS NULL OR newer.guild_name IS NOT NULL)
            AND (old.historic_world_rank IS NULL OR newer.historic_world_rank IS NOT NULL)
            AND (old.historic_rank_checked_at IS NULL OR newer.historic_rank_checked_at IS NOT NULL)
            AND (NOT old.presence_checked OR newer.presence_checked)
          LIMIT 1) END)
  FROM character_raiderio_first_kills old JOIN run ON run.id = old.evidence_run_id
 GROUP BY run.state
ORDER BY 1, 2;

-- 3. The largest run. One run is one transaction, and the most a pass can go
-- over its write-ahead log budget by: about 400 bytes a row.
SELECT max(evidence.rows) AS largest_run_rows
  FROM (
    SELECT sum(rows) AS rows
      FROM (
        SELECT evidence_run_id, count(*) AS rows FROM character_mythic_wipes GROUP BY 1
        UNION ALL
        SELECT evidence_run_id, count(*) FROM character_mythic_kills GROUP BY 1
        UNION ALL
        SELECT evidence_run_id, count(*) FROM character_tier_best_parses GROUP BY 1
        UNION ALL
        SELECT evidence_run_id, count(*) FROM character_raiderio_first_kills GROUP BY 1
      ) per_table
     GROUP BY evidence_run_id
  ) evidence;

-- 4. Sizes. Free disk is not visible from SQL: read it from the volume. It
-- should exceed max_wal_size plus a margin before the prune is switched on.
SELECT pg_size_pretty(pg_database_size(current_database())) AS database_size,
       pg_size_pretty(pg_total_relation_size('character_mythic_wipes')) AS wipes_size,
       pg_size_pretty(pg_total_relation_size('character_mythic_kills')) AS kills_size,
       pg_size_pretty(pg_total_relation_size('character_tier_best_parses')) AS tier_bests_size,
       pg_size_pretty(pg_total_relation_size('character_raiderio_first_kills')) AS first_kills_size,
       current_setting('max_wal_size') AS max_wal_size;

COMMIT;
