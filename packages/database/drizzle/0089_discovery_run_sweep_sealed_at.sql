-- When the run's sweep chain sealed (#884): its last cycle published and the
-- cursor cleared, in one transaction. `completed_at` is when cycle 1 published,
-- often minutes earlier. Null is a run whose chain has not sealed, or one that
-- sealed before this column; it is never filled in from another time.
ALTER TABLE discovery_runs ADD COLUMN sweep_sealed_at timestamptz;
