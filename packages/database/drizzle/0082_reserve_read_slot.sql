-- Takes one public-read slot for a hashed caller, or says when the next one
-- frees up, in one round trip (#790). It repeats `chargeCallerBucket` in
-- packages/database/src/caller-bucket.ts, which other charges still run inside
-- their own transactions: change the lock key, the count or the insert in both
-- places, or the two stop sharing one limit.
--
-- The lock is a statement of its own, before the count. Under READ COMMITTED
-- each statement in a VOLATILE function takes a new snapshot, so the count sees
-- every slot committed while this call waited. Combined with the lock it would
-- read from before the wait and let a caller over the limit. The lock is held
-- until the calling statement's transaction ends.
--
-- "Live" is judged against p_at alone, never now(), as `chargeCallerBucket`
-- does.
CREATE FUNCTION reserve_read_slot(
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

  INSERT INTO rate_limit_events (caller_bucket_hash, expires_at)
  VALUES (p_bucket_hash, p_expires_at);
  RETURN QUERY SELECT true, NULL::timestamptz;
END;
$$ LANGUAGE plpgsql VOLATILE;
