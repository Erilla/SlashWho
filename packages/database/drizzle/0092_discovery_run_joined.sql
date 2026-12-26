-- Names the starts 0091 left null, and keeps whether a visitor's page joined a
-- run something else started (#881, #886). Opening a character whose group is
-- stale queues its sweep before the page's own request is sent, so the page
-- follows a run whose start is rightly `sweep`. `joined_from` is the
-- first such page, `search` or `page`, and `joined_at` when it asked. Null means
-- none was recorded. No stored row is filled in: a null start stays "not
-- recorded". The app being replaced writes only values this still accepts.
ALTER TABLE discovery_runs
  ADD COLUMN joined_from text,
  ADD COLUMN joined_at timestamptz,
  DROP CONSTRAINT discovery_runs_started_from_check,
  ADD CONSTRAINT discovery_runs_started_from_check CHECK (
    started_from IN (
      'search', 'page', 'connection', 'sweep', 'applicant_sheet', 'bot'
    )
  ),
  ADD CONSTRAINT discovery_runs_joined_check CHECK (
    (joined_from IS NULL AND joined_at IS NULL)
    OR (
      joined_from IS NOT NULL
      AND joined_from IN ('search', 'page')
      AND joined_at IS NOT NULL
    )
  );
