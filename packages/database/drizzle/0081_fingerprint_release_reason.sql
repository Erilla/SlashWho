-- Why a fingerprint reservation was released without finishing (#882), so a
-- released row says whether its sweep failed, outlived the job lifetime, was
-- superseded, made no progress, hit an error, was cancelled, or was cleared by the database's
-- own delivery bookkeeping. A closed code, never a message. Null for a
-- reservation that finished, and for every reservation released before this
-- column.
ALTER TABLE fingerprint_sweep_reservations ADD COLUMN release_reason text;--> statement-breakpoint
ALTER TABLE fingerprint_sweep_reservations ADD CONSTRAINT fingerprint_sweep_reservations_release_reason_check CHECK (release_reason IS NULL OR release_reason IN ('sweep_failed', 'lifetime_exceeded', 'superseded', 'no_progress', 'error', 'cancelled', 'cycle_ended', 'delivery_consumed', 'delivery_abandoned'));
