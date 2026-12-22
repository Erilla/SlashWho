-- Commits a public read's slot without waiting for the disk (#790). On test the
-- reservation spent most of its time in that wait while the worker wrote
-- evidence. The body is 0082's plus the `set_config` line, and 0082's notes on
-- the lock, the snapshot and p_at still hold.
--
-- A database crash can forget the last moments of slots, which live 60 s
-- anyway. It changes nothing for running callers: a committed slot is visible
-- to them at once, flushed or not, so the limit stays exact.
--
-- The setting is local to the calling transaction, so it covers that commit and
-- then ends, leaving the pooled client as it was. A `SET synchronous_commit`
-- clause on the function would do nothing: it is undone when the function
-- returns, which is before the commit.
CREATE OR REPLACE FUNCTION reserve_read_slot(
  p_bucket_hash text,
  p_limit integer,
  p_expires_at timestamptz,
  p_at timestamptz
) RETURNS TABLE (slot_allowed boolean, slot_retry_at timestamptz) AS $$
DECLARE
  v_live bigint;
  v_oldest_expiry timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bucket:' || p_bucket_hash, 0));

  SELECT count(*), min(event.expires_at)
    INTO v_live, v_oldest_expiry
    FROM rate_limit_events AS event
   WHERE event.caller_bucket_hash = p_bucket_hash
     AND event.expires_at > p_at;

  IF v_live >= p_limit THEN
    RETURN QUERY SELECT false, v_oldest_expiry;
    RETURN;
  END IF;

  PERFORM set_config('synchronous_commit', 'off', true);
  INSERT INTO rate_limit_events (caller_bucket_hash, expires_at)
  VALUES (p_bucket_hash, p_expires_at);
  RETURN QUERY SELECT true, NULL::timestamptz;
END;
$$ LANGUAGE plpgsql VOLATILE;
