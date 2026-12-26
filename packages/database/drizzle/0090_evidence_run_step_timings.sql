-- Where an evidence attempt's time went, beyond the totals already kept
-- (#887): each Warcraft Logs query kind, the allowance reads, the Raider.IO
-- and Blizzard steps, publishing, and the longest repository call. Durations
-- only. Null means not measured, as on every row already stored, never zero.
ALTER TABLE character_evidence_run_costs
  ADD COLUMN warcraft_logs_history_scan_ms integer,
  ADD COLUMN warcraft_logs_history_actors_ms integer,
  ADD COLUMN warcraft_logs_character_guilds_ms integer,
  ADD COLUMN warcraft_logs_guild_attendance_ms integer,
  ADD COLUMN warcraft_logs_guild_reports_ms integer,
  ADD COLUMN warcraft_logs_report_hydration_ms integer,
  ADD COLUMN warcraft_logs_zone_rankings_ms integer,
  ADD COLUMN warcraft_logs_fight_parses_ms integer,
  ADD COLUMN warcraft_logs_ranking_identities_ms integer,
  ADD COLUMN warcraft_logs_allowance_ms integer,
  ADD COLUMN raiderio_rankings_ms integer,
  ADD COLUMN raiderio_logged_encounters_ms integer,
  ADD COLUMN blizzard_ms integer,
  ADD COLUMN publish_ms integer,
  ADD COLUMN db_max_call_ms integer;
