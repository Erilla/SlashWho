-- What each execution of a discovery run cost (#883), kept after its log line
-- has rotated away: one row per `discovery_run` record, so a failed or retried
-- attempt has its own. `reservation_id` is the sweep cycle it ran, and null for
-- one that ended without holding a reservation. What the reservation already
-- stores (its cap, requests charged, times and release reason) is not repeated.
-- Counts, times and closed sets only. Null means not measured, never zero.
CREATE TABLE discovery_cycle_costs (
  id bigserial PRIMARY KEY,
  discovery_run_id uuid NOT NULL
    REFERENCES discovery_runs(id) ON DELETE CASCADE,
  reservation_id uuid
    REFERENCES fingerprint_sweep_reservations(id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  continuation boolean NOT NULL,
  cycle_index integer,
  outcome text NOT NULL,
  failure text,
  failure_status text,
  requests_used integer NOT NULL,
  historical_guilds integer,
  eligible_candidates integer,
  remaining_candidates integer,
  duration_ms integer NOT NULL,
  queue_wait_ms integer,
  setup_ms integer,
  sweep_ms integer,
  blizzard_calls integer,
  blizzard_call_ms integer,
  blizzard_max_call_ms integer,
  blizzard_limiter_wait_ms integer,
  db_calls integer,
  db_ms integer,
  CONSTRAINT discovery_cycle_costs_reservation_attempt_key
    UNIQUE (reservation_id, attempt),
  CONSTRAINT discovery_cycle_costs_outcome_check CHECK (outcome IN (
    'snapshot', 'retrying', 'cancelled', 'unexpected_error', 'search_failed',
    'lifetime_exceeded', 'character_not_found', 'upstream_unavailable',
    'upstream_schema_changed', 'fingerprint_admission_waiting',
    'fingerprint_continuation_pending', 'continuation_retrying',
    'continuation_abandoned', 'continuation_superseded',
    'continuation_sweep_unavailable', 'continuation_without_cursor', 'unknown'
  )),
  CONSTRAINT discovery_cycle_costs_failure_check CHECK (failure IN (
    'transient', 'timeout', 'not_found', 'forbidden', 'schema_drift',
    'non_upstream'
  )),
  CONSTRAINT discovery_cycle_costs_failure_status_check CHECK (
    failure_status IN ('4xx', '5xx', 'none')
  )
);--> statement-breakpoint
CREATE INDEX discovery_cycle_costs_run_idx
  ON discovery_cycle_costs (discovery_run_id);--> statement-breakpoint
CREATE INDEX discovery_cycle_costs_recorded_idx
  ON discovery_cycle_costs (recorded_at);
