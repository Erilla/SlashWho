-- The opening allowance reading's countdown to the hourly reset (#888).
--
-- `points_spent` is the delta of `pointsSpentThisHour`, which restarts at the
-- reset, so an attempt that crosses it records a negative or understated spend
-- that the remaining-before/after residual cannot detect. The handler now
-- records null for such an attempt; this column is what lets a query tell that
-- null from an allowance that could not be read, and re-check the rule from
-- `duration_ms`. Null on every row recorded before it.
ALTER TABLE "character_evidence_run_costs"
  ADD COLUMN "points_reset_in_seconds_before" integer;
