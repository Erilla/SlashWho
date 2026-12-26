-- Where a cycle's fingerprint reads spent their time (#718): waiting for
-- Blizzard's headers, reading the body, and parsing it, with the requests sent,
-- the bodies parsed and the deepest parser queue one joined. Counts and times
-- only. Null means not measured, never zero: every row from before this, and
-- every row the app being replaced still writes.
ALTER TABLE discovery_cycle_costs
  ADD COLUMN blizzard_fingerprint_requests integer,
  ADD COLUMN blizzard_fingerprint_response_ms integer,
  ADD COLUMN blizzard_fingerprint_body_ms integer,
  ADD COLUMN blizzard_fingerprint_parses integer,
  ADD COLUMN blizzard_fingerprint_parse_ms integer,
  ADD COLUMN blizzard_fingerprint_max_pending_parses integer;
