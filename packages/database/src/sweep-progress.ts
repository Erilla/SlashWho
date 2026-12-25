import { MAX_CONTINUATION_NON_PROGRESS_CYCLES } from "@slashwho/domain";
import type {
  DiscoverySweepState,
  DiscoveryRunStatus
} from "@slashwho/contracts";
import { CAPPED_SWEEP_LIMITATION } from "./fingerprint-sweeps";

/** Where one run's sweep chain stands (#884); see `DiscoverySweepState`. */
export type SweepProgress = Readonly<{
  state: DiscoverySweepState;
  /** When the chain entered an unfinished state; null in every other. */
  since: Date | null;
  /** When a chain that is backing off may next be admitted. */
  retryAt: Date | null;
  sealedAt: Date | null;
  publishedCycles: number;
  /**
   * Requests charged to the hourly budget, failed cycles included. Null when
   * the run never held a reservation. Blocks are charged ahead of use, so this
   * can exceed the requests sent (#841).
   */
  chargedRequests: number | null;
}>;

/** The columns `runs.listRecent` reads for one run, as PostgreSQL returns them. */
export type SweepFacts = {
  status: DiscoveryRunStatus;
  read_at: Date;
  sweep_sealed_at: Date | null;
  published_cycles: number;
  charged_requests: number | null;
  last_published_limitation: string | null;
  /** The run's latest admission, and its reservation if it holds one. */
  admission_status: string | null;
  admission_consumed_at: Date | null;
  admission_requested_at: Date | null;
  reservation_admitted_at: Date | null;
  reservation_expires_at: Date | null;
  reservation_released_at: Date | null;
  /** Set only while the character's cursor belongs to this run. */
  live_cursor_failures: number | null;
  over_budget: boolean | null;
  newer_sweep_published: boolean | null;
};

type Position = Pick<SweepProgress, "state"> &
  Partial<Pick<SweepProgress, "since" | "retryAt">>;

function unfinished(facts: SweepFacts): Position {
  const requestedAt = facts.admission_requested_at;
  if (
    facts.admission_status === "waiting" &&
    facts.admission_consumed_at === null
  ) {
    if (requestedAt && requestedAt > facts.read_at)
      return { state: "retrying", retryAt: requestedAt };
    return {
      state: facts.over_budget ? "waiting_budget" : "waiting_turn",
      since: requestedAt
    };
  }
  const expiresAt = facts.reservation_expires_at;
  if (
    facts.admission_status === "admitted" &&
    facts.reservation_released_at === null &&
    expiresAt !== null &&
    expiresAt > facts.read_at
  )
    return { state: "sweeping", since: facts.reservation_admitted_at };
  return {
    state: "interrupted",
    since: facts.reservation_released_at ?? expiresAt ?? requestedAt
  };
}

function position(facts: SweepFacts): Position {
  if (facts.sweep_sealed_at !== null) return { state: "sealed" };
  if (facts.status === "failed") return { state: "failed" };
  if (facts.status !== "complete") {
    if (facts.admission_status === null) return { state: "not_started" };
    // Refused as not due: the run publishes without a sweep of its own.
    if (facts.admission_status === "not_due") return { state: "none" };
    return unfinished(facts);
  }
  if (facts.live_cursor_failures !== null)
    return facts.live_cursor_failures >= MAX_CONTINUATION_NON_PROGRESS_CYCLES
      ? { state: "abandoned" }
      : unfinished(facts);
  if (facts.published_cycles === 0) return { state: "none" };
  if (facts.last_published_limitation !== CAPPED_SWEEP_LIMITATION)
    return { state: "sealed_time_unknown" };
  return { state: facts.newer_sweep_published ? "replaced" : "ended_early" };
}

export function sweepProgress(facts: SweepFacts): SweepProgress {
  return {
    since: null,
    retryAt: null,
    ...position(facts),
    sealedAt: facts.sweep_sealed_at,
    publishedCycles: facts.published_cycles,
    chargedRequests: facts.charged_requests
  };
}
