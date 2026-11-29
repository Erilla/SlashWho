-- Character groups phase 3 (#903): "Not the same person" and link expiry.
--
-- Additive only. Each column is outside P2's protected tables, a carve-out
-- the groups spec records: `character_connections` and `character_groups`
-- are phase 1's own tables, and `applicant_source_applications` is #813's.
-- No existing row is rewritten; every new column is NULL or defaults to 0.

-- Which character a rejection cut, so undo and the rejected list name the
-- character the reviewer chose, never a far end it was cut from. NULL on
-- every observed row; required on a rejected row, as one of the pair's ends.
-- No rejected row exists before this phase, so the stricter check holds.
ALTER TABLE "character_connections"
  ADD COLUMN "rejected_character_id" uuid;
--> statement-breakpoint
ALTER TABLE "character_connections"
  DROP CONSTRAINT "character_connections_kind_check",
  ADD CONSTRAINT "character_connections_kind_check" CHECK (("kind" = 'observed' AND "source" IN ('claimed', 'declared_main', 'profile_guess', 'fingerprint') AND "observed_from_character_id" IN ("character_low_id", "character_high_id") AND "discovery_run_id" IS NOT NULL AND "rejection_id" IS NULL AND "rejected_from_character_id" IS NULL AND "rejected_character_id" IS NULL) OR ("kind" = 'rejected' AND "source" IS NULL AND "observed_from_character_id" IS NULL AND "discovery_run_id" IS NULL AND "rejection_id" IS NOT NULL AND "rejected_from_character_id" IS NOT NULL AND "rejected_character_id" IS NOT NULL AND "rejected_character_id" IN ("character_low_id", "character_high_id")));
--> statement-breakpoint
-- A page's rejection actions, for its rejected list and its undo.
CREATE INDEX "character_connections_rejected_from_idx"
  ON "character_connections" ("rejected_from_character_id", "rejected_character_id")
  WHERE "kind" = 'rejected';
--> statement-breakpoint
-- When the group's oldest counting observed link stops counting: its
-- observed_at plus CONNECTION_MERGE_TTL_DAYS. NULL for a group with no
-- observed link, and on every group until its next recompute; NULL is never
-- due. The maintenance pass recomputes groups whose time has passed.
ALTER TABLE "character_groups"
  ADD COLUMN "links_valid_until" timestamptz;
--> statement-breakpoint
CREATE INDEX "character_groups_links_valid_until_idx"
  ON "character_groups" ("links_valid_until", "id")
  WHERE "links_valid_until" IS NOT NULL;
--> statement-breakpoint
-- #813's link step: a member whose group holds a rejected pair with the
-- root's is decided `skipped_rejected` and never linked.
ALTER TABLE "applicant_source_applications"
  ADD COLUMN "skipped_rejected_count" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "applicant_source_application_members"
  DROP CONSTRAINT "applicant_source_application_members_outcome_check",
  ADD CONSTRAINT "applicant_source_application_members_outcome_check"
    CHECK ("outcome" IN ('linked', 'suppressed', 'same_character', 'skipped_region', 'skipped_excluded', 'skipped_cross_group', 'skipped_rejected', 'expired'));
