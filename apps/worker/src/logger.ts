import { createAllowlistLogger, throttleFields } from "@slashwho/application";
import pino, { type DestinationStream, type Logger } from "pino";

// The fields a worker record may carry. Like the web service's, this is the
// primary control: a field not named here, or admitted by the measurement
// pattern below, is dropped before serialization, and its name is logged in
// `droppedFields` so a record that outgrows the list says so. The denylist
// further down is the backstop for a kept field that holds an object.
const allowlist = new Set([
  "event",
  "runId",
  "correlationId",
  "attempt",
  "outcome",
  "state",
  "phase",
  "reason",
  "status",
  "failure",
  "errorName",
  "errorCode",
  "durationMs",
  "queueWaitMs",
  // evidence_job: the part of that wait spent ready to run (#889).
  "slotWaitMs",
  // evidence_job: staging and publishing the collection (#887).
  "publishMs",
  "publishCalls",
  "publishMaxCallMs",
  // Process lifecycle: worker_exit's code and uptime (#874).
  "signal",
  "port",
  "exitCode",
  "uptimeMs",
  // db_pool_error, queue_error and queue_warning: which pool or pg-boss
  // (its configured application_name, a static label) and, for a warning,
  // its closed type (#868).
  "applicationName",
  "warningType",
  // database_connect_retry: the wait before the next attempt (#874).
  "delayMs",
  // worker_startup: each startup phase's time and the attempts it took to
  // reach the database (#874), and the searches it re-enqueued (#873).
  "connectAttempts",
  "connectMs",
  "migrationMs",
  "queueStartMs",
  "backlogDrainMs",
  "recoveredSearches",
  // upstream_throttle: a closed provider set and the upstream's Retry-After.
  "provider",
  "retryAfterMs",
  // upstream_failure (#895): closed sets authored in source, beside the
  // `status`, `suppressed` and `provider` above. `keySource` says whether the
  // key was ours or a visitor's, and nothing about it. Its per-run counts,
  // `...FailedCalls` and the rest, are kept by the measurement pattern.
  "keySource",
  "callKind",
  "failureKind",
  "graphqlCode",
  // fingerprint_parser_thread_died: how many parses the thread held;
  // worker_process: how many the pool's threads still owe.
  "pendingParses",
  // fingerprint_parser_thread_died and fingerprint_parser_fallback (#871):
  // the threads the pool still has and the parses they owe, beside the
  // closed `reason`, `errorName`, `errorCode`, `exitCode` and `suppressed`.
  "poolThreads",
  "poolPendingParses",
  // worker_process, on the five-minute tick and once per discovery cycle
  // (#877): event-loop delay and utilisation, CPU time and memory since the
  // last record. Numbers only; pinned to `PROCESS_STATS_FIELDS` by the
  // logger test, as the measurement pattern below admits none of them.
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
  // discovery_run: the process's CPU time and the main loop's busy time and
  // longest hold-up over the delivery, beside the three above (#878), and
  // the peak of other jobs in flight meanwhile, which says whether those
  // process-wide figures are the delivery's alone. Pinned to
  // `WORK_USAGE_FIELDS` by the logger test.
  "eventLoopActiveMs",
  "overlappingJobs",
  // discovery_run: the parser threads' busy time and share over the delivery,
  // absent when it used none (#959). Pinned to `PARSER_USAGE_FIELDS` likewise.
  "parserEventLoopActiveMs",
  "parserEventLoopUtilization",
  // discovery_run names the root it researched, as it always has.
  "region",
  "realm",
  "name",
  // discovery_run: what started the run, a closed class (#881).
  "startedFrom",
  "characterCount",
  "guildReadsDropped",
  "limitationCode",
  "fingerprintQueueWaitMs",
  "fingerprintReservedRequests",
  "fingerprintUsedRequests",
  "fingerprintChargedRequests",
  "fingerprintSetupMs",
  "fingerprintSetupRequests",
  "fingerprintDurationMs",
  // discovery_run: which cycle of its chain it was, and how much of the roster
  // it had and left (#883). Counts, a flag and the reservation's random id.
  "fingerprintReservationId",
  "fingerprintContinuation",
  "fingerprintCycleIndex",
  "fingerprintHistoricalGuilds",
  "fingerprintEligibleCandidates",
  "fingerprintRemainingCandidates",
  "fingerprintSweepMs",
  // discovery_run: the bodies its fingerprint reads parsed and the deepest
  // parser queue one joined (#718). Counts; the reads' times and requests are
  // kept by the measurement pattern.
  "blizzardFingerprintParses",
  "blizzardFingerprintMaxPendingParses",
  // discovery_run: the backoff a failed continuation cycle waits before the
  // next, beside its closed `failure` and `status` (#882).
  "continuationDelayMs",
  // Fingerprint admission and reservation pressure.
  "blockedForMs",
  "committedRequests",
  "hourlyBudget",
  // evidence_job, whose shape is fixed up front so every field is present on
  // every record. `origin` is a closed class of reserving path (#708).
  "origin",
  "parseLimitationCode",
  // A closed Raider.IO code: why a run can be partial with both codes above
  // null (#891).
  "raiderIoLimitationCode",
  "killCount",
  "raiderIoHistoricOutcome",
  "verifiedKillsSearched",
  "verifiedKillsSkippedEmpty",
  "attendanceRecoveredKills",
  "tierSearchRaidId",
  "tierSearchOutcome",
  "tierSearchRecoveredKills",
  "tierSearchRecoveredWipes",
  "terminalTierCount",
  "requestCapUsed",
  "parseRequestCapUsed",
  "pointsLimitPerHour",
  "pointsRemainingBefore",
  "pointsResetInSecondsBefore",
  "pointsSpentByRun",
  "pointsRemainingAfter",
  "retryDecision",
  "retryReason",
  "stopDisposition",
  "limitationQuery",
  // evidence_job: swallowed best-effort failures by closed stage, and their
  // sum (#872). The first is an object of counts whose keys this list does
  // not check, so the logger test pins them by name.
  "bestEffortFailures",
  "bestEffortFailureTotal",
  // The five-minute sweep: queue depths by queue name, and its counts.
  "queues",
  "resumed",
  "released",
  "republished",
  // Staged collections whose publish failed (#872).
  "republishFailed",
  // Cost rows of attempts that ended without recording one (#890).
  "cancelledRunCosts",
  // The applicant watcher's poll and drain counts.
  "baseline",
  "rebaselined",
  "created",
  "backlog",
  "invalid",
  "truncated",
  // applicant_sheet_poll: new responses with no recognised link, links an
  // additive parser change recovered, and application counts (#933).
  "unrecognised",
  "recovered",
  "applications",
  "failures",
  "admitted",
  "suppressed",
  "deferred",
  // applicant_sheet_poll and applicant_sheet_drain: counts by closed reason
  // (#872), nested and pinned by the logger test like bestEffortFailures.
  "deferredReasons",
  // applicant_sheet_drain: whether the Warcraft Logs allowance paused it,
  // and the closed code of the gate that ended it (#873).
  "pointsBlocked",
  "stopReason",
  // applicant_links: one count per link outcome (#914, #931), never which
  // application or character it was. `expired` and `deleted` are also
  // applicant_applications_cleanup's counts of closed applications.
  "linked",
  "waiting",
  "same_character",
  "skipped_region",
  "skipped_excluded",
  "skipped_cross_group",
  "skipped_rejected",
  "needed_link_pairs",
  "expired",
  "failed",
  "deleted",
  // Maintenance cleanup counts, including cleanupExpired's four (#873).
  // The first two count runs whose encrypted key was cleared, never deleted
  // runs; an active one can fall back to the service's allowance (#856).
  // Not named for credentials: the redaction below would hide the counts.
  "settledRunKeysCleared",
  "activeRunKeysCleared",
  "removedRateLimits",
  "removedNegativeCache",
  "removedSuppressions",
  "removedFingerprintRequests",
  "removedCollectionStages",
  "removedRunCosts",
  "removedDiscoveryCycleCosts",
  "removedWebRequestTimings",
  // evidence_prune: superseded runs pruned, the copies removed by table, and
  // the write-ahead log seen meanwhile (#898). Counts only.
  "prunedRuns",
  "prunedKills",
  "prunedWipes",
  "prunedTierBests",
  "prunedFirstKills",
  "walBytes",
  // Character groups recompute and write (#738).
  "groupsRecomputed",
  "cycleCompleted",
  "cyclesCompleted",
  // character_groups_merged: a count of multi-member groups joined.
  "mergedGroups",
  // character_groups_rejoined: rejected pairs a merge put back together (#903).
  "rejoins",
  "ungroupedAssigned",
  "unknownCharacters",
  // `write` or `recompute`: which part of a character groups write failed;
  // `publication` or `maintenance`: which recompute merged groups.
  "stage",
  // Webhook delivery failures name the alert, never the webhook.
  "alertEvent",
  // webhook_announcements_dropped: announcements a full queue or a shutdown
  // gave up (#875). A count only.
  "dropped",
  // webhook_announcements_summary: the queue's hourly counts, with its
  // slowest delivery and longest wait (#875). `failed` and `dropped` above.
  "delivered",
  "maxDurationMs",
  "maxQueueWaitMs",
  // Measurement totals outside the provider-prefixed families below.
  "limiterWaitMs",
  "retryAfterMaxMs",
  "rateLimitHits",
  "runJoined",
  // evidence_job: why Raider.IO rankings lookups failed, a total and closed
  // classes that partition it (#892). Counts only. Named here rather than
  // spread from the application's list, so a new class is logged only once
  // it has been reviewed into this list.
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
  ...throttleFields
]);

/**
 * A measurement scope's totals: numbers, flags and the static label of the
 * slowest call, under a provider prefix authored in source. Named by shape
 * because the prefixes multiply -- one per timed call site and request class
 * -- and a list would always be one behind. A name ending in `Name` is kept
 * only as the slowest call's label, so a future `...CharacterName` is not.
 */
const measurementField =
  /^(blizzard|db|raiderIo|warcraftLogs)[A-Za-z]*(Ms|Calls|Requests|Limited|Throttles|Keys|MaxCallName|MaxRequestName)$/;

/** Exported so the logger test can pin the list rather than a copy of it. */
export const allowedFields: ReadonlySet<string> = allowlist;

const sensitiveKeys = new Set([
  "authorization",
  "cookie",
  "body",
  "owner",
  "ownerid",
  "profile",
  "profileguess",
  "validationguess",
  "validationname",
  "rawurl",
  "rawpayload",
  "rawupstreampayload",
  "achievementid",
  "achievementids",
  "achievements",
  "achievementtimestamp",
  "completiontimestamp",
  "timestamps",
  "accesstoken",
  "refreshtoken",
  "token",
  // Visitor-supplied upstream credentials. No record is supposed to carry
  // one -- the evidence handler decrypts into a local and never spreads the
  // run -- and the allowlist would drop the field anyway, so this is the
  // backstop for one nested inside a field that is kept.
  "clientid",
  "clientsecret",
  "accesskey",
  "apikey",
  "secret",
  "credential",
  "credentials",
  // Matching is exact on the normalized key, so the provider-prefixed names
  // the evidence run actually uses need naming in their own right.
  "wclclientid",
  "wclclientsecret",
  "wclclientidencrypted",
  "wclclientsecretencrypted",
  "fingerprint",
  "fingerprintscore",
  "matchscore",
  "identicalpercent",
  "score",
  "databaseurl"
]);

// Exact matching alone can never be robust against a provider-prefixed
// credential name (blizzardClientId, warcraftLogsClientSecret, a future
// raiderIoAccessKey, ...): the normalized key changes with every prefix, so
// each one would need its own entry above, forever one step behind whatever
// name gets added next. These substrings catch the credential-shaped
// concern generally, wherever it appears in a normalized key, while staying
// narrow enough not to catch unrelated fields such as providerName or
// correlationId.
const sensitiveKeySubstrings = [
  "clientid",
  "clientsecret",
  "accesskey",
  "apikey",
  "credential",
  "encryptionkey",
  "decryptionkey",
  // A webhook URL carries its secret in the path, so the whole value is a
  // credential however it is named.
  "webhook"
];

/**
 * The denylist backstop: every key above, at any depth, censored. Exported so
 * its coverage is tested directly; in the logger it runs over the fields the
 * allowlist kept, which is where a nested object can still carry one.
 */
export function redactSensitive(
  value: unknown,
  visited = new WeakSet<object>()
): unknown {
  if (typeof value !== "object" || value === null || value instanceof Date) {
    return value;
  }
  if (visited.has(value)) return "[Circular]";
  visited.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, visited));
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const normalized = key.toLowerCase().replaceAll(/[^a-z]/g, "");
      const isSensitive =
        sensitiveKeys.has(normalized) ||
        sensitiveKeySubstrings.some((substring) =>
          normalized.includes(substring)
        );
      return [key, isSensitive ? "[Redacted]" : redactSensitive(item, visited)];
    })
  );
}

/**
 * Writes whatever the logger's stream still buffers, synchronously. The
 * default stdout stream stays asynchronous; this is for a record written from
 * an `exit` listener -- `worker_exit` (#874) -- which would otherwise sit in
 * the buffer after pino's own exit flush and be lost on `process.exit`. It
 * never throws, because an exit listener must not: a logger with no such
 * stream, a stream with no `flushSync`, or a failing flush is skipped.
 */
export function flushLoggerSync(logger: unknown): void {
  try {
    if (typeof logger !== "object" || logger === null) return;
    const stream = (logger as Record<symbol, unknown>)[pino.symbols.streamSym];
    if (typeof stream !== "object" || stream === null) return;
    const { flushSync } = stream as { flushSync?: unknown };
    if (typeof flushSync === "function") flushSync.call(stream);
  } catch {
    // Nothing is left to report it to.
  }
}

export function createWorkerLogger(destination?: DestinationStream): Logger {
  return createAllowlistLogger(allowlist, destination, {
    patterns: [measurementField],
    sanitize: (record) => redactSensitive(record) as Record<string, unknown>,
    reportDropped: true
  });
}
