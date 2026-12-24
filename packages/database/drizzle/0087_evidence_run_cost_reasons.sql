-- Why an evidence attempt fell short, where the two limitation codes do not say
-- (#891): the Raider.IO shortfall that alone can make a run partial, and the
-- Warcraft Logs query behind a schema drift. Both are closed sets. Null on a
-- row already stored means not recorded, never that nothing fell short.
ALTER TABLE character_evidence_run_costs
  ADD COLUMN raiderio_limitation_code text,
  ADD COLUMN limitation_query text,
  ADD CONSTRAINT character_evidence_run_costs_raiderio_limitation_check CHECK (
    raiderio_limitation_code IN (
      'not_found', 'private', 'rate_limited', 'request_cap', 'unavailable',
      'schema_drift'
    )
  ),
  ADD CONSTRAINT character_evidence_run_costs_limitation_query_check CHECK (
    limitation_query IN (
      'history_scan', 'history_actors', 'character_guilds',
      'guild_attendance', 'guild_reports', 'report_hydration',
      'zone_rankings', 'fight_parses', 'ranking_identities'
    )
  );
