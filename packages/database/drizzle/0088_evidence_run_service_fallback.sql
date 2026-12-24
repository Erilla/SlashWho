-- A run reserved with a visitor's key can find none when a worker claims it, and
-- then spends the service's allowance (#856). Clearing a queued key leaves no
-- trace of it, so the run now keeps whether it had one: a yes or no, never whose.
-- Null is a run from before this column, or one the web being replaced reserved.
ALTER TABLE character_evidence_runs
  ADD COLUMN reserved_with_visitor_key boolean;--> statement-breakpoint
-- Such an attempt is costed as its own class instead of as `own`.
ALTER TABLE character_evidence_run_costs
  DROP CONSTRAINT character_evidence_run_costs_credentials_check,
  ADD CONSTRAINT character_evidence_run_costs_credentials_check CHECK (
    credentials IN ('own', 'visitor', 'service_fallback')
  );
