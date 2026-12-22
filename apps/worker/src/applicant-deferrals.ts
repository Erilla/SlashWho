import { errorFields, logFailure } from "@slashwho/application";
import type { StructuredLogger } from "@slashwho/application";

/**
 * Why a drain put an intent back, as a closed set (#872). The first two are
 * ordinary: Warcraft Logs could not name the character, or its search could
 * not be reserved yet. The rest are failures. They partition `deferred`.
 */
export const DRAIN_DEFERRAL_REASONS = [
  "identity_unavailable",
  "reservation_refused",
  "raiderio_failed",
  "queue_failed",
  "error"
] as const;

/**
 * Why a poll could not check a numeric Warcraft Logs ID and left it for a
 * later one. Only `error` is a failure; `points_low` includes an allowance
 * that could not be read.
 */
export const POLL_DEFERRAL_REASONS = [
  "check_limit",
  "resolver_missing",
  "points_blocked",
  "points_low",
  "identity_unavailable",
  "error"
] as const;

export type DrainDeferralReason = (typeof DRAIN_DEFERRAL_REASONS)[number];
export type PollDeferralReason = (typeof POLL_DEFERRAL_REASONS)[number];

/** Zero for every reason: none recorded, whether or not anything was tried. */
export function noDeferrals<Reason extends string>(
  reasons: readonly Reason[]
): Record<Reason, number> {
  return Object.fromEntries(reasons.map((reason) => [reason, 0])) as Record<
    Reason,
    number
  >;
}

/**
 * Logs deferrals that came from an error, for one tick. The tick runs every
 * minute and an outage defers every intent it touches, so each distinct
 * stage, reason and error code is written once and the counts carry the rest.
 */
export function deferralFailureLog(
  logger: StructuredLogger | undefined
): (
  stage: "poll" | "drain",
  reason: DrainDeferralReason | PollDeferralReason,
  error: unknown
) => void {
  const written = new Set<string>();
  return (stage, reason, error) => {
    const key = `${stage}:${reason}:${errorFields(error).errorCode}`;
    if (written.has(key)) return;
    written.add(key);
    logFailure(
      logger,
      { event: "applicant_intent_deferred", stage, reason },
      error
    );
  };
}
