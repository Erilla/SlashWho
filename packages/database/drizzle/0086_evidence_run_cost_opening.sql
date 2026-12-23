-- An evidence attempt's cost row is now opened before it collects and
-- replaced when it ends (#890), so an attempt a deploy cancels still leaves
-- one. Such a row never learnt its request counts. They become nullable, and
-- null means unknown, never zero. Every other outcome must still carry all ten,
-- as each row recorded so far does.
ALTER TABLE character_evidence_run_costs
  ALTER COLUMN history_scan_requests DROP NOT NULL,
  ALTER COLUMN history_actor_requests DROP NOT NULL,
  ALTER COLUMN zone_rankings_requests DROP NOT NULL,
  ALTER COLUMN fight_parses_requests DROP NOT NULL,
  ALTER COLUMN ranking_identities_requests DROP NOT NULL,
  ALTER COLUMN guild_attendance_requests DROP NOT NULL,
  ALTER COLUMN guild_report_requests DROP NOT NULL,
  ALTER COLUMN report_hydration_requests DROP NOT NULL,
  ALTER COLUMN raiderio_logged_encounter_requests DROP NOT NULL,
  ALTER COLUMN character_guilds_requests DROP NOT NULL,
  ADD CONSTRAINT character_evidence_run_costs_requests_check CHECK (
    outcome IN ('running', 'cancelled')
    OR num_nulls(
         history_scan_requests, history_actor_requests,
         zone_rankings_requests, fight_parses_requests,
         ranking_identities_requests, guild_attendance_requests,
         guild_report_requests, report_hydration_requests,
         raiderio_logged_encounter_requests, character_guilds_requests
       ) = 0
  );
