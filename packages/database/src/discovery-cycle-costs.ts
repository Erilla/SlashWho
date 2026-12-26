import type { SweepFailureKind, UpstreamStatusClass } from "@slashwho/domain";
import type { Pool } from "pg";

import { commitWithoutWaiting } from "./sql";

/**
 * How a discovery attempt or sweep cycle ended: the `outcome` of its
 * `discovery_run` record. A closed set, repeated in the column's CHECK, so a
 * new one needs a migration.
 */
export const discoveryCycleOutcomes = [
  "snapshot",
  "retrying",
  "cancelled",
  "unexpected_error",
  "search_failed",
  "lifetime_exceeded",
  "character_not_found",
  "upstream_unavailable",
  "upstream_schema_changed",
  "fingerprint_admission_waiting",
  "fingerprint_continuation_pending",
  "continuation_retrying",
  "continuation_abandoned",
  "continuation_superseded",
  "continuation_sweep_unavailable",
  "continuation_without_cursor",
  // Another delivery took the work over part-way, so this one decided nothing.
  "unknown"
] as const;

export type DiscoveryCycleOutcome = (typeof discoveryCycleOutcomes)[number];

/**
 * What one execution of a discovery run cost (#883): the figures its
 * `discovery_run` record carries, under the same names less their prefix.
 * Counts, times and closed sets only. Null is not measured, never zero.
 */
export type DiscoveryCycleCost = Readonly<{
  runId: string;
  /** Null for an execution that ended without holding a reservation. */
  reservationId: string | null;
  attempt: number;
  continuation: boolean;
  /**
   * One more than the cycles the run had published, so a failed cycle and the
   * one that retries it share a number. Null when a continuation ended without
   * finding its chain.
   */
  cycleIndex: number | null;
  outcome: DiscoveryCycleOutcome;
  failure: SweepFailureKind | null;
  failureStatus: UpstreamStatusClass | null;
  /** Sweep requests handed to the Blizzard client, retries included. */
  requestsUsed: number;
  historicalGuilds: number | null;
  eligibleCandidates: number | null;
  /** Those past the cursor the sweep ended with. */
  remainingCandidates: number | null;
  durationMs: number;
  queueWaitMs: number | null;
  setupMs: number | null;
  /** Reading the candidates, from the end of setup. */
  sweepMs: number | null;
  blizzardCalls: number | null;
  /** Every call's own time added together, so more than elapsed time. */
  blizzardCallMs: number | null;
  blizzardMaxCallMs: number | null;
  blizzardLimiterWaitMs: number | null;
  /** Fingerprint requests sent: a part of `blizzardCallMs`, split below (#718). */
  blizzardFingerprintRequests: number | null;
  /** From sending each to its headers, or to its failure without a body. */
  blizzardFingerprintResponseMs: number | null;
  blizzardFingerprintBodyMs: number | null;
  /** Bodies that arrived whole and were parsed. */
  blizzardFingerprintParses: number | null;
  /** Each parse, its wait for a parser thread included. */
  blizzardFingerprintParseMs: number | null;
  /** The most parses the threads owed as one of these was handed over. */
  blizzardFingerprintMaxPendingParses: number | null;
  dbCalls: number | null;
  dbMs: number | null;
}>;

export interface DiscoveryCycleCostRepository {
  /** Keeps the first cost recorded for a reservation's attempt. */
  record(cost: DiscoveryCycleCost): Promise<void>;
  clearExpired(cutoff: Date): Promise<number>;
}

/**
 * A store of its own rather than part of `fingerprintSweeps`, whose writes a
 * delivery fences: under the sweep lock, and refused once another delivery has
 * taken over. A cost must do neither.
 */
export function createDiscoveryCycleCostRepository(
  pool: Pool
): DiscoveryCycleCostRepository {
  return {
    async record(cost) {
      // Lost in a database crash, the last moments' costs are missing here and
      // still in the log; nothing but a person reads them (#1029).
      await pool.query(
        `INSERT INTO discovery_cycle_costs (
           discovery_run_id, reservation_id, attempt, continuation, cycle_index,
           outcome, failure, failure_status, requests_used, historical_guilds,
           eligible_candidates, remaining_candidates, duration_ms,
           queue_wait_ms, setup_ms, sweep_ms, blizzard_calls, blizzard_call_ms,
           blizzard_max_call_ms, blizzard_limiter_wait_ms, db_calls, db_ms,
           blizzard_fingerprint_requests, blizzard_fingerprint_response_ms,
           blizzard_fingerprint_body_ms, blizzard_fingerprint_parses,
           blizzard_fingerprint_parse_ms,
           blizzard_fingerprint_max_pending_parses
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                 $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
                 $27, $28)
         ON CONFLICT (reservation_id, attempt) DO NOTHING
         RETURNING ${commitWithoutWaiting}`,
        [
          cost.runId,
          cost.reservationId,
          cost.attempt,
          cost.continuation,
          cost.cycleIndex,
          cost.outcome,
          cost.failure,
          cost.failureStatus,
          cost.requestsUsed,
          cost.historicalGuilds,
          cost.eligibleCandidates,
          cost.remainingCandidates,
          cost.durationMs,
          cost.queueWaitMs,
          cost.setupMs,
          cost.sweepMs,
          cost.blizzardCalls,
          cost.blizzardCallMs,
          cost.blizzardMaxCallMs,
          cost.blizzardLimiterWaitMs,
          cost.dbCalls,
          cost.dbMs,
          cost.blizzardFingerprintRequests,
          cost.blizzardFingerprintResponseMs,
          cost.blizzardFingerprintBodyMs,
          cost.blizzardFingerprintParses,
          cost.blizzardFingerprintParseMs,
          cost.blizzardFingerprintMaxPendingParses
        ]
      );
    },

    async clearExpired(cutoff) {
      if (Number.isNaN(cutoff.valueOf())) {
        throw new RangeError("discovery_cycle_cost_cutoff_invalid");
      }
      const result = await pool.query(
        "DELETE FROM discovery_cycle_costs WHERE recorded_at < $1",
        [cutoff]
      );
      return result.rowCount ?? 0;
    }
  };
}
