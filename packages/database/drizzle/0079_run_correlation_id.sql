-- The web request that created the run (#866): the server-minted
-- `x-request-id` of its `http_request` line, so a slow or failed dossier read,
-- refresh or tier search can be joined to the run it queued, and back, after
-- the logs have rotated. A random id with no identity in it. Null for a run a
-- worker created on its own schedule, and for every run before this column.
ALTER TABLE character_evidence_runs ADD COLUMN correlation_id uuid;--> statement-breakpoint
ALTER TABLE discovery_runs ADD COLUMN correlation_id uuid;
