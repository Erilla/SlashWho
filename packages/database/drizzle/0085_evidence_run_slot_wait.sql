-- How long an evidence attempt was ready to run before a worker claimed it
-- (#889). queue_wait_ms counts from when the job was first queued, so a
-- retry's includes earlier attempts and planned delays. Null means not
-- measured, as on every row recorded before this column.
ALTER TABLE character_evidence_run_costs ADD COLUMN slot_wait_ms integer;
