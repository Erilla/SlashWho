import { createAllowlistLogger } from "@slashwho/application";
import pino, { type DestinationStream, type Logger } from "pino";

import { dossierLoadFields } from "../lib/dossier-load-fields";

// This Set, with the one event's fields below it, is the sole control keeping
// character names, realms, URLs, request bodies, and upstream payloads out of
// the logs. It is kept
// module-private and mutable; only a read-only view of it (below) is ever
// exported, so no consumer -- present or future -- can `.add`/`.delete` its
// way into changing what this service is willing to log.
const allowlist = new Set([
  "event",
  "correlationId",
  "endpoint",
  "status",
  "durationMs",
  "count",
  // character_groups_rejoined: rejected pairs a web edit put back together,
  // counts only (#903).
  "stage",
  "rejoins",
  // character_groups_merged: how many groups a web edit merged, and their
  // sizes. Integers only, never a member.
  "mergedGroups",
  "groupSizes",
  // Bounded error name and closed code. Messages, bodies, URLs and payloads stay out by
  // construction: any field not named here is dropped before serialization.
  "errorName",
  "errorCode",
  // db_pool_error, queue_error and queue_warning: which pool or pg-boss
  // (its configured application_name, a static label) and, for a warning,
  // its closed type (#868).
  "applicationName",
  "warningType",
  // web_container_ready: the build's migration run and pg-boss start inside
  // its `durationMs`; web_started: the process's age when Next registered
  // its instrumentation (#865). Integers only.
  "migrationsMs",
  "queueStartMs",
  "uptimeMs",
  // fingerprint_sweep_scheduled (#862): whether a dossier read found its
  // connected-character sweep due and queued one. Booleans, beside its
  // `dbCalls` and `dbMs`; nothing on it names the character or the request.
  "due",
  "enqueued",
  // process_stats, once a minute (#877): event-loop delay and utilisation,
  // CPU time and memory over the interval. Numbers only; pinned to
  // `PROCESS_STATS_FIELDS` by the process-stats test.
  "intervalMs",
  "eventLoopDelayP50Ms",
  "eventLoopDelayP99Ms",
  "eventLoopDelayMaxMs",
  "eventLoopUtilization",
  "cpuUserMs",
  "cpuSystemMs",
  "rssBytes",
  "heapUsedBytes",
  "externalBytes",
  // The most RSS the process has ever held and its heap limit (#880).
  "rssPeakBytes",
  "heapLimitBytes",
  // The web pool's open, idle and queued counts on the same record (#823);
  // absent until the container has built the pool.
  "dbPoolTotal",
  "dbPoolIdle",
  "dbPoolWaiting",
  // http_request (#878): the process's CPU time and the main loop's busy
  // time and longest hold-up over the request, beside the three above, and
  // the peak of other requests in flight meanwhile, which says whether those
  // process-wide figures are the request's alone. Integers and a ratio only;
  // pinned to `WORK_USAGE_FIELDS` by the logger test.
  "eventLoopActiveMs",
  "overlappingRequests",
  // A dossier read's http_request (#880): the used heap at its start, the
  // highest reading during it, and how far it raised the process's RSS peak.
  // Bytes only; pinned to `WORK_MEMORY_FIELDS` by the logger test.
  "heapUsedStartBytes",
  "heapUsedPeakBytes",
  "rssPeakGrowthBytes",
  // Performance totals. Integers and booleans only -- never identity.
  "raiderIoMs",
  "raiderIoCalls",
  "raiderIoMaxCallMs",
  "raiderIoRankingsMs",
  "raiderIoRankingsCalls",
  "raiderIoRankingsMaxCallMs",
  "raiderIoRankingsFailures",
  "raiderIoRankingsFailureNotFound",
  "raiderIoRankingsFailureHttp4xx",
  "raiderIoRankingsFailureHttp5xx",
  "raiderIoRankingsFailureTimeout",
  "raiderIoRankingsFailureNetwork",
  "raiderIoRankingsFailureSchema",
  "raiderIoRankingsFailureThrottled",
  "raiderIoRankingsFailurePrivate",
  "raiderIoRankingsFailureThrown",
  "raiderIoRankingPhysicalCalls",
  "raiderIoCharacterMs",
  "raiderIoCharacterCalls",
  "raiderIoCharacterMaxCallMs",
  "blizzardMs",
  "blizzardCalls",
  "blizzardMaxCallMs",
  "blizzardLimiterWaitMs",
  "blizzardMinCallMs",
  "blizzardFastCalls",
  "blizzardFastCallThresholdMs",
  "warcraftLogsMs",
  "warcraftLogsCalls",
  "warcraftLogsMaxCallMs",
  "dbMs",
  "dbCalls",
  "dbMaxCallMs",
  // The `group.method` of the call that produced `dbMaxCallMs`. A string,
  // unlike every other performance field, but a static identifier built from
  // the repository property keys in `measuredRepositories` -- never from a
  // query argument -- so no character name, realm, or URL can arrive here.
  "dbMaxCallName",
  // The Raider.IO roster read step, kept as its own family so its cost is
  // reportable even when a larger call owns dbMaxCallName. Static label only.
  "dbRosterMs",
  "dbRosterCalls",
  "dbRosterMaxCallMs",
  "dbRosterMaxCallName",
  // The dossier's group read, on its own for the same reason (#821).
  "dbGroupReadMs",
  "dbGroupReadCalls",
  "dbGroupReadMaxCallMs",
  "limiterWaitMs",
  // The request's own CPU work (#687): dossier assembly once the evidence is
  // in hand, and compaction, validation, serialisation and counting.
  "assembleMs",
  "assembleCalls",
  "assembleMaxCallMs",
  "respondMs",
  "respondCalls",
  "respondMaxCallMs",
  // Dossier reads (#863): the response body's UTF-8 byte length, the closed
  // read kind the server chose, the closed trigger the client named, the
  // assembly stages and the evidence volume assembled. Integers and closed
  // literals only.
  "responseBytes",
  "readKind",
  "readTrigger",
  // Why a request was refused (#859): its public error code, the caller
  // allowance behind a 429 (the limiter's name, never the caller's bucket),
  // the summary state a tier-search press was answered with, and how the Raider.IO check
  // behind a not-ready initial read failed. Closed literals only.
  "code",
  "limiter",
  "tierSearchState",
  // How many of a tier-search press's characters met each outcome (#854).
  // Counts; pinned to `TIER_SEARCH_COUNT_FIELDS` by the logger test.
  "tierSearchQueued",
  "tierSearchAlreadyQueued",
  "tierSearchRunning",
  "tierSearchRecent",
  "tierSearchBusy",
  "tierSearchNoEvidence",
  "tierSearchOverLimit",
  "tierSearchFailed",
  "tierSearchSettled",
  "raiderIoCharacterFailure",
  "assembleBuildMs",
  "assembleBuildCalls",
  "assembleBuildMaxCallMs",
  "assembleTierSearchMs",
  "assembleTierSearchCalls",
  "assembleTierSearchMaxCallMs",
  "assembleGuildHistoryMs",
  "assembleGuildHistoryCalls",
  "assembleGuildHistoryMaxCallMs",
  "assembleValidateMs",
  "assembleValidateCalls",
  "assembleValidateMaxCallMs",
  // Time a dossier read let other requests run between its stages (#788), left
  // out of every assembly field above.
  "loopYieldMs",
  "loopYieldCalls",
  "loopYieldMaxCallMs",
  "assembledKills",
  "assembledWipes",
  "assembledFirstKills",
  "runJoined",
  // Which discovery run a search started or joined and its polls saw (#885):
  // our own stored run's id, never the one in the URL, what the press came to
  // and the run's status. The last two are closed literals.
  "runId",
  "startResult",
  "jobStatus",
  // upstream_throttle: a fixed literal from a closed provider set, and the
  // upstream's own Retry-After -- never user data. On a refused http_request
  // `retryAfterMs` is the wait the visitor was given (#859).
  "provider",
  "retryAfterMs",
  // Throttles counted on the request that hit them: counts and the largest
  // Retry-After per provider. Pinned to `throttleFields` by the logger test.
  "raiderIoThrottles",
  "raiderIoRetryAfterMaxMs",
  "blizzardThrottles",
  "blizzardRetryAfterMaxMs",
  "warcraftLogsThrottles",
  "warcraftLogsRetryAfterMaxMs",
  // Requests their own deadline ended (#893). Counts; pinned to
  // `timeoutFields` by the logger test.
  "blizzardTimeoutCalls",
  "warcraftLogsTimeoutCalls",
  // How the request came by the OAuth tokens of a visitor's own key (#857):
  // exchanges started, and tokens reused. Counts; pinned to
  // `VISITOR_TOKEN_FIELDS` by the logger test.
  "visitorTokenExchanges",
  "visitorTokenReuses",
  // Upstream requests that failed, in total and by closed kind (#895).
  // Counts; pinned to `failureFields` by the logger test.
  "raiderIoFailedCalls",
  "raiderIoFailedNetworkCalls",
  "raiderIoFailedAuthCalls",
  "raiderIoFailedHttpCalls",
  "raiderIoFailedMalformedCalls",
  "raiderIoFailedShapeCalls",
  "raiderIoTimeoutCalls",
  "blizzardFailedCalls",
  "blizzardFailedNetworkCalls",
  "blizzardFailedAuthCalls",
  "blizzardFailedHttpCalls",
  "blizzardFailedMalformedCalls",
  "blizzardFailedShapeCalls",
  "warcraftLogsFailedCalls",
  "warcraftLogsFailedNetworkCalls",
  "warcraftLogsFailedAuthCalls",
  "warcraftLogsFailedHttpCalls",
  "warcraftLogsFailedMalformedCalls",
  "warcraftLogsFailedShapeCalls",
  "warcraftLogsFailedGraphqlCalls",
  // upstream_failure (#895): closed sets authored in source. `keySource`
  // says whether the key was ours or a visitor's, and nothing about it;
  // `suppressed` counts repeats not logged.
  "keySource",
  "callKind",
  "failureKind",
  "graphqlCode",
  "suppressed",
  "cacheHits",
  "cacheMisses",
  "cacheShared",
  "cacheFailures",
  // The provider cache each failure came from (#861). Counts; pinned to
  // `CACHE_FAILURE_FIELDS` by the logger test.
  "blizzardAchievementsCacheFailures",
  "raiderIoRankingsCacheFailures",
  "cacheCapacity",
  // Database checkouts that timed out with every client in use (#819). A
  // count; pinned to `DB_POOL_EXHAUSTED_FIELD` by the logger test.
  "dbPoolExhausted",
  // The wait to check out a database client (#879): summed, longest and
  // count, then the most checkouts found queued and clients found open.
  // Integers only; pinned to `DB_POOL_WAIT_FIELDS` by the logger test.
  // `dbMs` still times each repository call whole, so it includes this wait,
  // and so does `dbMaxCallMs`: `dbMs - dbPoolWaitMs` is the time spent with
  // a client in hand. The subtraction holds only because web request scopes
  // are not `overlapping: "shared"`; in a shared scope `dbMs` is a share of
  // wall time while `dbPoolWaitMs` sums each checkout's own wait.
  "dbPoolWaitMs",
  "dbPoolWaitMaxMs",
  "dbPoolWaitCalls",
  "dbPoolWaitingPeak",
  "dbPoolTotalPeak",
  // Static collection-gate outcome; never a character identifier or query.
  "reason",
  // A Warcraft Logs character-ID lookup's outcome (#894): a member of the
  // closed `WclLookupOutcome` set, never the ID or the upstream's answer.
  "wclLookupOutcome",
  // web_request_error (#860): Next's digest (its identifier head only), the
  // router and route type as closed literals, and the route template --
  // never the requested path. Pinned by the request-errors test.
  "digest",
  "routerKind",
  "routeType",
  "routePath",
  // http_request for endpoint page_view (#860): the closed page literal the
  // page mounted its beacon with, and the navigation's whole-millisecond
  // timings as the browser reported them.
  "pageType",
  "navTtfbMs",
  "navDomContentLoadedMs",
  "navLoadMs"
]);

// `connected_character_sweep_queued` is the one web record that names a
// character (#881): the canonical key the worker's `discovery_run` logs for the
// same `runId`, and whether the run was already active. Kept on that event
// alone, so no `http_request` can carry them.
export const eventFields: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "connected_character_sweep_queued",
    new Set(["region", "realm", "name", "reused"])
  ],
  // How one dossier page view loaded, as its own browser measured it (#795).
  // Rounded numbers, booleans and closed literals only.
  ["client_dossier_load", new Set(dossierLoadFields)]
]);

// Exported so the logger test can assert every listed field actually
// survives serialization, without the test's own list drifting from this
// allowlist (a typo here or there would otherwise pass silently). Typed as
// `ReadonlySet` -- not just a runtime freeze -- so an attempted mutation
// from outside this module is a compile error; the logger below reads from
// the same underlying `allowlist` instance, so there is only ever one source
// of truth.
export const allowedFields: ReadonlySet<string> = allowlist;

export function createWebLogger(destination?: DestinationStream): Logger {
  // No redaction paths: every one named a field outside the allowlist, which
  // is already dropped before a path could apply. A dropped field is named in
  // `droppedFields`, as the worker's are, so a field missing from the list
  // shows up instead of vanishing (#864). Names only: every web record is
  // built from fixed keys, and the value never leaves the formatter.
  return createAllowlistLogger(allowlist, destination, {
    reportDropped: true,
    eventFields
  });
}

export const webLogger =
  process.env.NODE_ENV === "test"
    ? pino({ enabled: false })
    : createWebLogger();
