import type {
  MythicBossRankingsResult,
  RankingsFailureCode
} from "@slashwho/raiderio";

import type { MeasurementScope } from "./measurement";

type Limitation = Extract<MythicBossRankingsResult, { kind: "limitation" }>;

/**
 * Why Raider.IO rankings lookups failed, counted per scope on the web's
 * `http_request` and the worker's `evidence_job` record alike (#892).
 *
 * The class fields partition the total: every failed lookup increments the
 * total and exactly one class, so the classes always sum to it. Each is a
 * count under a name authored here, never anything from the request or the
 * response.
 */
export const RANKINGS_FAILURE_TOTAL_FIELD = "raiderIoRankingsFailures";

const failureCodeFields = {
  not_found: "raiderIoRankingsFailureNotFound",
  http_4xx: "raiderIoRankingsFailureHttp4xx",
  http_5xx: "raiderIoRankingsFailureHttp5xx",
  timeout: "raiderIoRankingsFailureTimeout",
  network: "raiderIoRankingsFailureNetwork",
  schema: "raiderIoRankingsFailureSchema",
  throttled: "raiderIoRankingsFailureThrottled",
  private: "raiderIoRankingsFailurePrivate"
} as const satisfies Record<RankingsFailureCode, string>;

/**
 * A lookup that threw something that is neither a provider limitation nor a
 * timeout: a cache at capacity, or a bug. Counted apart so it is never read
 * as a provider-reported failure.
 */
const THROWN_FIELD = "raiderIoRankingsFailureThrown";

export const RANKINGS_FAILURE_CLASS_FIELDS: readonly string[] = [
  ...Object.values(failureCodeFields),
  THROWN_FIELD
];

/** Every field this module can write, for the logger allowlists. */
export const RANKINGS_FAILURE_FIELDS: readonly string[] = [
  RANKINGS_FAILURE_TOTAL_FIELD,
  ...RANKINGS_FAILURE_CLASS_FIELDS
];

function limitationField(result: Limitation): string {
  if (result.failureCode) return failureCodeFields[result.failureCode];
  // A limitation without a closed code predates #908; map its evidence code.
  switch (result.code) {
    case "not_found":
      return failureCodeFields.not_found;
    case "private":
      return failureCodeFields.private;
    case "schema_drift":
      return failureCodeFields.schema;
    case "rate_limited":
      return failureCodeFields.throttled;
    case "unavailable":
    case "request_cap":
      return failureCodeFields.network;
  }
}

function count(scope: MeasurementScope | undefined, field: string): void {
  scope?.increment(RANKINGS_FAILURE_TOTAL_FIELD);
  scope?.increment(field);
}

/** Counts one lookup that settled as a limitation. */
export function countRankingsLimitation(
  scope: MeasurementScope | undefined,
  result: Limitation
): void {
  count(scope, limitationField(result));
}

/**
 * Counts one lookup that threw. Caller cancellation is the caller's to rule
 * out before calling this: it is not a failure of the lookup.
 */
export function countThrownRankingsLookup(
  scope: MeasurementScope | undefined,
  error: unknown
): void {
  count(scope, isTimeout(error) ? failureCodeFields.timeout : THROWN_FIELD);
}

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}
