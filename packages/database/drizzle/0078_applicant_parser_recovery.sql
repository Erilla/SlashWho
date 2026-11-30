-- The parser version whose additive recovery has run (#933). A rollback to an
-- older worker rewrites parser_version but not this column, so a redeploy
-- never recovers the same responses twice.
ALTER TABLE applicant_source_state ADD COLUMN parser_recovered_version integer;
