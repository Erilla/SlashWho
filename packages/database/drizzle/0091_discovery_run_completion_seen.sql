-- Whether the visitor who started a search ever saw it end (#886), and what
-- started the run. `completion_seen_at` is when a page following the run was
-- first told it had finished, complete or failed. Null means no page was
-- recorded as seeing that, never that nobody did. `started_from` is a closed
-- set; null is a run the bot or the applicant watcher started, which
-- `caller_class` already says, or one stored before this. Neither is ever
-- filled in from anything else.
ALTER TABLE discovery_runs
  ADD COLUMN completion_seen_at timestamptz,
  ADD COLUMN started_from text,
  ADD CONSTRAINT discovery_runs_started_from_check CHECK (
    started_from IN ('search', 'page', 'connection', 'sweep')
  );
