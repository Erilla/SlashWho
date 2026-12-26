/**
 * How the client reaches Warcraft Logs: the client-credentials token, the
 * GraphQL request, and how an HTTP status or error envelope becomes a
 * limitation. It knows nothing about characters, reports or rankings.
 */
import {
  bodyFailureCause,
  classifyResponse,
  createClientCredentialsTokenSource,
  isUpstreamFailure,
  nonEmptyString,
  record,
  reportFailure,
  reportTimeout,
  requestDeadline,
  responseFailureEvent,
  type ThrottleObserver,
  type TimeoutObserver,
  type TokenCache,
  type TokenUse,
  type UpstreamCallKind,
  type UpstreamFailure,
  type UpstreamFailureEvent,
  type UpstreamFailureObserver,
  type UpstreamGraphqlCode
} from "@slashwho/upstream-http";

import { isZoneRefusal } from "./decode/primitives";
import type { WarcraftLogsLimitation } from "./types";

export type GraphqlSuccess = Readonly<{ kind: "success"; value: unknown }>;
export type GraphqlResult = GraphqlSuccess | WarcraftLogsLimitation;

/**
 * Reads an upstream failure as the limitation this client reports. A
 * `Retry-After` rides along whatever the status, so a 503 that says when to
 * come back is waited out as long as upstream asked, like a 429.
 */
function failureLimitation(failure: UpstreamFailure): WarcraftLogsLimitation {
  switch (failure.kind) {
    case "not_found":
      return { kind: "limitation", code: "not_found", fromHttpStatus: true };
    case "forbidden":
      return { kind: "limitation", code: "private", fromHttpStatus: true };
    case "schema_drift":
      return { kind: "limitation", code: "schema_drift" };
    case "transient":
      return {
        kind: "limitation",
        code: failure.status === 429 ? "rate_limited" : "unavailable",
        ...(failure.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: failure.retryAfterMs }),
        ...(failure.failureCode === undefined
          ? {}
          : { failureCode: failure.failureCode })
      };
  }
}

/**
 * One GraphQL request's own deadline (#893). Measured on test across 512 runs
 * (2026-09-30), the slowest single request per run was p99 33.0 s and at most
 * 51.2 s, nearly all of them history scans. 60 s clears every request seen,
 * so it ends only a hung one, which would otherwise hold the evidence queue's
 * single slot until its 1,800 s job expiry. With the 15 s token deadline and
 * the one auth retry, which always fetches a fresh token, a request takes at
 * most 150 s; a gateway call stops asking after its first timeout
 * (`stopAfterFirstTimeout`), so a hang costs a call one such request.
 */
export const WARCRAFT_LOGS_REQUEST_DEADLINE_MS = 60_000;

const timeoutLimitation: WarcraftLogsLimitation = {
  kind: "limitation",
  code: "unavailable",
  failureCode: "timeout"
};

const authLimitation: WarcraftLogsLimitation = {
  kind: "limitation",
  code: "unavailable",
  failureCode: "auth"
};

// Only 403 speaks for the thing asked about. A 401 is our token being
// refused, which says nothing about the character, and reads as
// `unavailable` (#563).
function responseLimitation(
  response: Response,
  onThrottle?: ThrottleObserver
): WarcraftLogsLimitation {
  return failureLimitation(classifyResponse(response, onThrottle));
}

function firstGraphQlError(
  value: unknown
): { message: string | null; code: string | null } | null {
  const envelope = record(value);
  const errors = envelope && envelope.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;

  const error = record(errors[0]);
  const extensions = error && record(error.extensions);
  return {
    message:
      (error && nonEmptyString(error.message)?.toLocaleLowerCase("en-US")) ??
      null,
    code:
      (extensions &&
        nonEmptyString(extensions.code)?.toLocaleUpperCase("en-US")) ??
      null
  };
}

/**
 * Whether an error message says the thing asked about is closed to us. Shared
 * by both readers below so that an envelope `graphQlErrorLimitation` would
 * call private is never first taken for a refused token.
 */
function messageSaysPrivate(message: string | null): boolean {
  return (
    message !== null &&
    (message.includes("private") ||
      message.includes("forbidden") ||
      message.includes("not authorized"))
  );
}

/**
 * Whether a GraphQL envelope refuses our token rather than the thing asked
 * for. `UNAUTHORIZED` was read as a private character until #563, which made
 * a revoked token look like every player it touched choosing privacy. One
 * whose message says the thing is private is still private: taking it for a
 * refused token would drop the shared token and hold a gone report's kill.
 */
function graphQlAuthRejected(value: unknown): boolean {
  const error = firstGraphQlError(value);
  return (
    (error?.code === "UNAUTHORIZED" || error?.code === "UNAUTHENTICATED") &&
    !messageSaysPrivate(error.message)
  );
}

/**
 * Whether every error in an envelope says the zone has no rankings. One that
 * also reports anything else is not only about the zone, so it is not this.
 */
function envelopeRefusesZone(value: unknown): boolean {
  const errors = record(value)?.errors;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((error) => isZoneRefusal(record(error)?.message))
  );
}

function graphQlErrorLimitation(value: unknown): WarcraftLogsLimitation | null {
  const error = firstGraphQlError(value);
  if (!error) return null;
  const { message, code } = error;
  // "This report does not exist." is what Warcraft Logs answers for a missing
  // report code (recorded 2026-09-23), with `report: null` beside it. Read as
  // `unavailable`, a deleted report looked transient and held a run partial
  // on every retry. An unknown guild in a report listing is "No guild exists
  // for this name/server/region." (recorded 2026-09-28).
  if (
    code === "NOT_FOUND" ||
    message?.includes("not found") ||
    message?.includes("does not exist") ||
    message?.startsWith("no guild exists")
  ) {
    return { kind: "limitation", code: "not_found" };
  }
  if (code === "FORBIDDEN" || messageSaysPrivate(message)) {
    return { kind: "limitation", code: "private" };
  }
  return envelopeRefusesZone(value)
    ? { kind: "limitation", code: "unavailable", failureCode: "unranked_zone" }
    : { kind: "limitation", code: "unavailable" };
}

/**
 * An error envelope's cause, for the log. Only a member of the closed set
 * ever leaves here: the code and message are matched, never passed on. A
 * query over the complexity ceiling is told by its message, whose wording is
 * the GraphQL library's own.
 */
function graphqlCode(value: unknown): UpstreamGraphqlCode {
  const error = firstGraphQlError(value);
  if (/\bquery complexity\b/.test(error?.message ?? "")) return "complexity";
  switch (error?.code ?? "") {
    case "UNAUTHORIZED":
    case "UNAUTHENTICATED":
      return "unauthorized";
    case "BAD_USER_INPUT":
    case "GRAPHQL_PARSE_FAILED":
    case "GRAPHQL_VALIDATION_FAILED":
      return "validation";
    case "INTERNAL_SERVER_ERROR":
      return "internal";
    default:
      return error?.message === "internal server error" ? "internal" : "other";
  }
}

const callKinds: ReadonlyMap<string, UpstreamCallKind> = new Map([
  ["ResolveCharacter", "resolve_character"],
  ["ResolveCharacterById", "resolve_character_by_id"],
  ["RecentReports", "recent_reports"],
  ["ReportActors", "report_actors"],
  ["GuildAttendance", "guild_attendance"],
  ["GuildReports", "guild_reports"],
  ["CharacterGuilds", "character_guilds"],
  ["ReportByCode", "report_by_code"],
  ["HistoricRaidZones", "historic_raid_zones"],
  ["HistoricZoneRankings", "historic_zone_rankings"],
  ["HistoricEncounterRankings", "historic_encounter_rankings"],
  ["HistoricRankedReport", "historic_ranked_report"],
  ["ReportFightParses", "report_fight_parses"],
  ["ReportRankedCharacters", "report_ranked_characters"],
  ["CharacterZoneParses", "character_zone_parses"],
  ["RateLimit", "rate_limit"],
  ["RankingCharacterIdentities", "ranking_character_identities"]
]);

/** The kind of request a query is, by the operation name `queries.ts` gave it. */
export function queryCallKind(query: string): UpstreamCallKind {
  const operation = /^\s*query\s+(\w+)/.exec(query)?.[1];
  return (operation && callKinds.get(operation)) || "other";
}

export type GraphqlVariables = Record<
  string,
  string | number | readonly number[]
>;

/** A refused token, and what to report if it is refused again. */
type AuthRejected = Readonly<{
  kind: "auth_rejected";
  event: UpstreamFailureEvent;
}>;

export type WarcraftLogsTransport = Readonly<{
  graphql(
    query: string,
    variables: GraphqlVariables,
    signal?: AbortSignal
  ): Promise<GraphqlResult>;
}>;

export function createTransport(
  options: Readonly<{
    fetch: typeof globalThis.fetch;
    clientId: string;
    clientSecret: string;
    baseUrl?: URL;
    onThrottle?: ThrottleObserver;
    /** Defaults to {@link WARCRAFT_LOGS_REQUEST_DEADLINE_MS}. */
    requestDeadlineMs?: number;
    /** Called for each request its own deadline ended, token included. */
    onTimeout?: TimeoutObserver;
    /** Called for each request that failed, token included (#895). */
    onFailure?: UpstreamFailureObserver;
    /** Shares the token across clients; for a visitor's credentials only. */
    tokenCache?: TokenCache;
    onTokenUse?: (use: TokenUse) => void;
  }>
): WarcraftLogsTransport {
  const baseUrl = options.baseUrl;
  const deadlineMs =
    options.requestDeadlineMs ?? WARCRAFT_LOGS_REQUEST_DEADLINE_MS;
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new Error("invalid_request_deadline");
  }
  const tokens = createClientCredentialsTokenSource({
    provider: "warcraftlogs",
    fetch: options.fetch,
    url: new URL("/oauth/token", baseUrl ?? "https://www.warcraftlogs.com"),
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    onThrottle: options.onThrottle,
    onFailure: options.onFailure,
    tokenCache: options.tokenCache,
    onTokenUse: options.onTokenUse
  });

  function graphqlUrl(): URL {
    return new URL("/api/v2/client", baseUrl ?? "https://www.warcraftlogs.com");
  }

  // The token endpoint answers for our credentials, never for a character, so
  // the source never reports `not_found` or `forbidden` (#563). A caller's
  // own abort is not an upstream failure, and still throws.
  async function accessToken(
    signal?: AbortSignal
  ): Promise<string | WarcraftLogsLimitation> {
    try {
      return await tokens.token(signal);
    } catch (error) {
      if (!isUpstreamFailure(error)) throw error;
      const limitation = failureLimitation(error);
      if (limitation.failureCode === "timeout") {
        reportTimeout(options.onTimeout);
        return limitation;
      }
      // The endpoint refusing our credentials, as against failing.
      return error.kind === "transient" &&
        (error.status === 400 || error.status === 401 || error.status === 403)
        ? authLimitation
        : limitation;
    }
  }

  /**
   * A token refused before its cached expiry -- revoked or rotated upstream
   * -- would otherwise fail every request until the expiry passed. So a
   * refusal drops the cached token and asks once more with a fresh one. A
   * refusal that survives that is ours to fix, not the character's: it reads
   * as `unavailable`, which retries, never as `private`, which does not and
   * which lets a stored kill go (#563). Only that second refusal is reported
   * as a failure: the first is recovered from.
   */
  async function graphql(
    query: string,
    variables: GraphqlVariables,
    signal?: AbortSignal
  ): Promise<GraphqlResult> {
    const first = await graphqlOnce(query, variables, signal);
    if (first.kind !== "auth_rejected") return first;
    const second = await graphqlOnce(query, variables, signal);
    if (second.kind !== "auth_rejected") return second;
    reportFailure(options.onFailure, second.event);
    return authLimitation;
  }

  async function graphqlOnce(
    query: string,
    variables: GraphqlVariables,
    signal?: AbortSignal
  ): Promise<GraphqlResult | AuthRejected> {
    const token = await accessToken(signal);
    if (typeof token !== "string") return token;
    signal?.throwIfAborted();
    const callKind = queryCallKind(query);
    const report = (event: Omit<UpstreamFailureEvent, "callKind">) =>
      reportFailure(options.onFailure, { callKind, ...event });
    const rejected = (
      cause: Pick<UpstreamFailureEvent, "status" | "graphqlCode">
    ): AuthRejected => {
      // Only the token this request carried. A concurrent request may
      // already have replaced it with a fresh one.
      tokens.invalidate(token);
      return {
        kind: "auth_rejected",
        event: { callKind, failureKind: "auth_rejected", ...cause }
      };
    };

    // Each attempt, the auth retry included, has a deadline of its own, so
    // one request costs at most two of them, plus a token deadline each. It covers the body read, which
    // is read once and never through a clone: in undici a collected clone
    // cancels the unread original. A request that timed out may still have
    // been charged by Warcraft Logs; a run's spend is read from the
    // allowance, not counted from requests, so it stays right.
    const deadline = requestDeadline(deadlineMs, signal);
    const timedOut = () => {
      reportTimeout(options.onTimeout);
      report({ failureKind: "timeout" });
      return timeoutLimitation;
    };
    let response: Response;
    try {
      response = await deadline.race(
        options.fetch(graphqlUrl().toString(), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ query, variables }),
          signal: deadline.signal
        })
      );
    } catch {
      if (signal?.aborted) throw signal.reason;
      if (deadline.expired()) return timedOut();
      report({ failureKind: "network" });
      return { kind: "limitation", code: "unavailable" };
    }

    signal?.throwIfAborted();
    if (response.status === 401) return rejected({ status: 401 });
    if (!response.ok) {
      reportFailure(
        options.onFailure,
        responseFailureEvent(callKind, response)
      );
      return responseLimitation(response, options.onThrottle);
    }
    let body: unknown;
    try {
      body = await deadline.race(response.json());
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (deadline.expired()) return timedOut();
      report({ failureKind: bodyFailureCause(error) });
      return { kind: "limitation", code: "schema_drift" };
    }
    signal?.throwIfAborted();
    if (graphQlAuthRejected(body)) {
      return rejected({ graphqlCode: graphqlCode(body) });
    }
    const limitation = graphQlErrorLimitation(body);
    if (!limitation) return { kind: "success", value: body };
    // A missing or private thing is an answer about it, not a failure.
    if (limitation.code === "unavailable") {
      report({ failureKind: "graphql_error", graphqlCode: graphqlCode(body) });
    }
    return limitation;
  }

  return { graphql };
}
