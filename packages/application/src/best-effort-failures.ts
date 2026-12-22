/**
 * Every step of an evidence attempt whose failure costs work but never fails
 * the run, as a closed set (#872). A stage names the step, never what it was
 * working on.
 */
export const BEST_EFFORT_STAGES = [
  "list_phases",
  "phase_ledger",
  "wcl_identity",
  "wcl_character_id",
  "tier_reads",
  "empty_searches_read",
  "empty_searches_write",
  "first_kills_read",
  "first_kills",
  "blizzard_achievements",
  "tier_marks",
  "closing_allowance"
] as const;

export type BestEffortStage = (typeof BEST_EFFORT_STAGES)[number];

export type BestEffortFailureCounts = Record<BestEffortStage, number>;

/** The two `evidence_job` fields; the total is the sum of the stages. */
export type BestEffortFailureFields = {
  bestEffortFailures: BestEffortFailureCounts;
  bestEffortFailureTotal: number;
};

/**
 * Zero for every stage. A zero means no failure was recorded, which includes
 * a stage the attempt never reached: it does not say the stage ran.
 */
export function noBestEffortFailures(): BestEffortFailureFields {
  return {
    bestEffortFailures: Object.fromEntries(
      BEST_EFFORT_STAGES.map((stage) => [stage, 0])
    ) as BestEffortFailureCounts,
    bestEffortFailureTotal: 0
  };
}

/**
 * Counts one failure at `stage` onto an attempt's record. A cancelled attempt
 * counts nothing: what fails once its signal is aborted failed because of the
 * abort, not on its own.
 */
export function countBestEffortFailure(
  record: BestEffortFailureFields,
  stage: BestEffortStage,
  signal: AbortSignal
): void {
  if (signal.aborted) return;
  record.bestEffortFailures[stage] += 1;
  record.bestEffortFailureTotal += 1;
}
