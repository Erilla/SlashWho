import { retryAfterMs } from "./response";

/**
 * Why one upstream request failed (#895). A closed set, because it is logged:
 *
 * - `network`: no answer, or a body that broke off before it was complete.
 * - `timeout`: the request's own deadline ended it, never the caller's.
 * - `auth_rejected`: our credentials or token were refused.
 * - `http_status`: any other answer that was not `ok`; `status` says which.
 * - `malformed_body`: a complete body that was not JSON.
 * - `unexpected_shape`: JSON, but not the shape this client reads.
 * - `graphql_error`: a GraphQL error envelope; `graphqlCode` says which.
 */
export type UpstreamFailureCause =
  | "network"
  | "timeout"
  | "auth_rejected"
  | "http_status"
  | "malformed_body"
  | "unexpected_shape"
  | "graphql_error";

/** What kind of request failed. Closed, so no URL ever stands in for one. */
export type UpstreamCallKind =
  | "token"
  // Blizzard
  | "character_profile"
  | "guild_roster"
  | "playable_classes"
  | "achievements"
  // Raider.IO
  | "character"
  | "user_profile"
  | "raid_progress"
  | "guild_rankings"
  | "guild_profile"
  | "boss_rankings"
  | "logged_encounter"
  // Warcraft Logs, one per GraphQL operation
  | "resolve_character"
  | "resolve_character_by_id"
  | "recent_reports"
  | "report_actors"
  | "guild_attendance"
  | "guild_reports"
  | "character_guilds"
  | "report_by_code"
  | "historic_raid_zones"
  | "historic_zone_rankings"
  | "historic_encounter_rankings"
  | "historic_ranked_report"
  | "report_fight_parses"
  | "report_ranked_characters"
  | "character_zone_parses"
  | "rate_limit"
  | "ranking_character_identities"
  | "other";

/** A GraphQL error's cause. An unrecognised one is always `other`. */
export type UpstreamGraphqlCode =
  "complexity" | "validation" | "internal" | "unauthorized" | "other";

/**
 * One failed physical request. A token request is shared by its callers, and
 * each is handed the same object, so an observer can tell one failure seen
 * twice from two failures.
 */
export type UpstreamFailureEvent = Readonly<{
  callKind: UpstreamCallKind;
  failureKind: UpstreamFailureCause;
  status?: number;
  graphqlCode?: UpstreamGraphqlCode;
}>;

export type UpstreamFailureObserver = (event: UpstreamFailureEvent) => void;

/**
 * Like `reportThrottle`: a reporting callback must never change what a client
 * returns, so an observer that throws is swallowed.
 */
export function reportFailure(
  onFailure: UpstreamFailureObserver | undefined,
  event: UpstreamFailureEvent | null | undefined
): void {
  if (!event) return;
  try {
    onFailure?.(event);
  } catch {
    // Intentionally ignored; see above.
  }
}

/**
 * The failure a response that was not `ok` stands for, or null when it is
 * none: a 404 answers the question asked, and a throttle is `onThrottle`'s to
 * report, by the same rule `classifyResponse` calls it.
 */
export function responseFailureEvent(
  callKind: UpstreamCallKind,
  response: Response
): UpstreamFailureEvent | null {
  const { status } = response;
  if (status === 404) return null;
  if (status === 403) return { callKind, failureKind: "http_status", status };
  if (status === 429 || retryAfterMs(response) !== undefined) return null;
  return {
    callKind,
    failureKind: status === 401 ? "auth_rejected" : "http_status",
    status
  };
}

/**
 * Why reading a body as JSON failed. Parsing throws a `SyntaxError`; anything
 * else is the stream breaking off.
 */
export function bodyFailureCause(error: unknown): "malformed_body" | "network" {
  return error instanceof SyntaxError ? "malformed_body" : "network";
}
