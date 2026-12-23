-- When the maintenance cleanup removed this superseded run's replaced evidence
-- copies (#898). Null for a run no prune has finished: every run before this
-- column, every published run still kept whole, and every run never published.
-- The run row itself is always kept; its costs and phases cascade from it.
ALTER TABLE character_evidence_runs ADD COLUMN superseded_evidence_pruned_at timestamptz;
