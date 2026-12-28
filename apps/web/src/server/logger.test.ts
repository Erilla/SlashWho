import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  CACHE_FAILURE_FIELDS,
  DB_POOL_EXHAUSTED_FIELD,
  DB_POOL_WAIT_FIELDS,
  RANKINGS_FAILURE_FIELDS,
  failureFields,
  throttleFields,
  TIER_SEARCH_COUNT_FIELDS,
  timeoutFields,
  VISITOR_TOKEN_FIELDS,
  WORK_MEMORY_FIELDS,
  WORK_USAGE_FIELDS
} from "@slashwho/application";
import { createDossierGateways } from "../../../../packages/application/src/dossier-gateways";
import { withHttpRequest } from "./http";
import { expect, it } from "vitest";

import { dossierLoadFields } from "../lib/dossier-load-fields";
import { allowedFields, createWebLogger, eventFields } from "./logger";

// The base, non-performance fields already covered by the redaction test
// above -- excluded from the exhaustive performance-field sweep below.
const baseFields = new Set([
  "event",
  "correlationId",
  "endpoint",
  "status",
  "durationMs",
  "count",
  "stage",
  "rejoins",
  "mergedGroups",
  "groupSizes",
  "errorName",
  "errorCode",
  "applicationName",
  "warningType",
  // Web start-up timings (#865), not per-request measurements.
  "migrationsMs",
  "queueStartMs",
  "uptimeMs",
  // fingerprint_sweep_scheduled (#862): pinned, and written through this
  // logger, by request-scope-logging.test.ts.
  "due",
  "enqueued",
  // process_stats (#877): pinned to PROCESS_STATS_FIELDS, and written
  // through this logger, by process-stats.test.ts.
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
  "rssPeakBytes",
  "heapLimitBytes",
  // Beside them, the web pool's counts (#823), written by the same test.
  "dbPoolTotal",
  "dbPoolIdle",
  "dbPoolWaiting",
  "reason",
  // web_request_error (#860): pinned, and written through this logger, by
  // request-errors.test.ts.
  "digest",
  "routerKind",
  "routeType",
  "routePath"
]);

// An explicit, independent literal of every performance field the brief
// requires. Independent of `allowedFields` on purpose: if this list is
// asserted directly against the exported allowlist's *contents* it can only
// ever be trivially in sync. Instead we assert their *sizes* match below, so
// a field dropped from (or a typo introduced into) the real allowlist changes
// its size relative to this literal and fails the test, while the explicit
// per-field logging below fails independently if that field never survives
// serialization.
const expectedPerformanceFields = [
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
  "dbMaxCallName",
  "dbRosterMs",
  "dbRosterCalls",
  "dbRosterMaxCallMs",
  "dbRosterMaxCallName",
  "dbGroupReadMs",
  "dbGroupReadCalls",
  "dbGroupReadMaxCallMs",
  "limiterWaitMs",
  "assembleMs",
  "assembleCalls",
  "assembleMaxCallMs",
  "respondMs",
  "respondCalls",
  "respondMaxCallMs",
  "responseBytes",
  "readKind",
  "readTrigger",
  // Why a request was refused (#859).
  "code",
  "limiter",
  "tierSearchState",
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
  // Process usage over the request (#878); the rest are in baseFields.
  "eventLoopActiveMs",
  "overlappingRequests",
  "heapUsedStartBytes",
  "heapUsedPeakBytes",
  "rssPeakGrowthBytes",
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
  "loopYieldMs",
  "loopYieldCalls",
  "loopYieldMaxCallMs",
  "assembledKills",
  "assembledWipes",
  "assembledFirstKills",
  "runJoined",
  "provider",
  "retryAfterMs",
  "raiderIoThrottles",
  "raiderIoRetryAfterMaxMs",
  "blizzardThrottles",
  "blizzardRetryAfterMaxMs",
  "warcraftLogsThrottles",
  "warcraftLogsRetryAfterMaxMs",
  "blizzardTimeoutCalls",
  "warcraftLogsTimeoutCalls",
  "visitorTokenExchanges",
  "visitorTokenReuses",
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
  "keySource",
  "callKind",
  "failureKind",
  "graphqlCode",
  "suppressed",
  "cacheHits",
  "cacheMisses",
  "cacheShared",
  "cacheFailures",
  "blizzardAchievementsCacheFailures",
  "raiderIoRankingsCacheFailures",
  "cacheCapacity",
  "dbPoolExhausted",
  "dbPoolWaitMs",
  "dbPoolWaitMaxMs",
  "dbPoolWaitCalls",
  "dbPoolWaitingPeak",
  "dbPoolTotalPeak",
  "wclLookupOutcome",
  // Which discovery run a search started and its polls saw (#885).
  "runId",
  "startResult",
  "jobStatus",
  // page_view (#860): the closed page literal and navigation timings.
  "pageType",
  "navTtfbMs",
  "navDomContentLoadedMs",
  "navLoadMs"
];

it("allowlists the pool exhaustion counter under the name the request scope counts", () => {
  // Break caught: an unlisted field is dropped without a word, so a renamed
  // counter would leave production records reporting it as unmeasured.
  expect(allowedFields.has(DB_POOL_EXHAUSTED_FIELD)).toBe(true);
});

it("allowlists every pool checkout field under the name the request scope records (#879)", () => {
  // Break caught: these are written through a shared constant, not a
  // literal the source scan below can see, so a missing entry would drop
  // them from every http_request record without a word.
  expect(DB_POOL_WAIT_FIELDS).toEqual([
    "dbPoolWaitMs",
    "dbPoolWaitMaxMs",
    "dbPoolWaitCalls",
    "dbPoolWaitingPeak",
    "dbPoolTotalPeak"
  ]);
  expect(
    DB_POOL_WAIT_FIELDS.filter((field) => !allowedFields.has(field))
  ).toEqual([]);
});

it("allows every rankings failure field the gateway can count (#892)", () => {
  expect(
    RANKINGS_FAILURE_FIELDS.filter((field) => !allowedFields.has(field))
  ).toEqual([]);
});

it("serializes closed rankings failures on http_request without lookup or response data", async () => {
  const output = new PassThrough();
  let captured = "";
  output.on("data", (chunk) => {
    captured += chunk.toString();
  });
  const { gatewaysFor } = createDossierGateways({
    blizzard: { getCompletedAchievements: async () => [] },
    raiderio: {
      getMythicBossRankings: async () => {
        throw new Error("https://private/PRIVATE_GUILD PRIVATE_BODY");
      }
    },
    config: { NEGATIVE_CACHE_TTL_MS: 300_000, DOSSIER_PROVIDER_CONCURRENCY: 4 }
  });
  const response = await withHttpRequest(
    "dossier",
    async (scope) => {
      await gatewaysFor(undefined, scope).raiderio.getMythicBossRankings({
        raidSlug: "nerub-ar-palace",
        bossSlug: "queen-ansurek",
        guild: { name: "PRIVATE_GUILD", realm: "silvermoon", region: "eu" }
      });
      return Response.json({ ok: true });
    },
    createWebLogger(output)
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.status).toBe(200);
  const record = JSON.parse(captured) as Record<string, unknown>;
  expect(record).toMatchObject({
    event: "http_request",
    endpoint: "dossier",
    raiderIoRankingsFailures: 1,
    raiderIoRankingsFailureThrown: 1
  });
  expect(captured).not.toMatch(/PRIVATE_|https:/);
});

it("logs only operational fields and redacts request and upstream secrets", async () => {
  // Break caught: HTTP diagnostics could persist credentials or private lookup data.
  const marker = "UNIQUE_WEB_PRIVATE_MARKER_f353d8";
  const output = new PassThrough();
  let captured = "";
  output.on("data", (chunk) => {
    captured += chunk.toString();
  });
  const logger = createWebLogger(output);

  logger.info({
    endpoint: "search",
    status: 202,
    durationMs: 12,
    count: 3,
    reason: "all_domains_fresh_terminal",
    errorName: "UpstreamReadError",
    errorMessage: marker,
    authorization: marker,
    cookie: marker,
    request: { body: { characterUrl: marker } },
    battleTag: marker,
    discordProfile: marker,
    profileGuess: marker,
    rawUpstreamBody: marker
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(captured).toContain('"endpoint":"search"');
  expect(captured).toContain('"status":202');
  expect(captured).toContain('"errorName":"UpstreamReadError"');
  expect(captured).toContain('"reason":"all_domains_fresh_terminal"');
  // Dropped fields are named (#864), never carried.
  const record = JSON.parse(captured) as Record<string, unknown>;
  expect(record).not.toHaveProperty("errorMessage");
  expect(record.droppedFields).toContain("errorMessage");
  expect(captured).not.toContain(marker);
});

it("keeps every allowlisted performance field, with its exact value, through serialization", () => {
  // Break caught: the allowlist silently drops anything unnamed -- no error,
  // no warning. A typo in either the allowlist or the emitting code would
  // otherwise pass any test that only samples a few fields. This asserts the
  // allowlist has exactly the fields this test expects (catching a field
  // dropped from, or a typo introduced into, `allowedFields`), then logs
  // every one of those fields with a distinct sentinel value and asserts
  // each one survives serialization with that exact value.
  const allowlistedPerformanceFields = [...allowedFields].filter(
    (field) => !baseFields.has(field)
  );
  expect(allowlistedPerformanceFields.length).toBe(
    expectedPerformanceFields.length
  );
  for (const field of expectedPerformanceFields) {
    expect(allowedFields.has(field)).toBe(true);
  }

  const booleanFields = new Set(["runJoined"]);
  const stringFields = new Set([
    "provider",
    "dbMaxCallName",
    "dbRosterMaxCallName",
    "wclLookupOutcome",
    "readKind",
    "readTrigger",
    "code",
    "limiter",
    "tierSearchState",
    "raiderIoCharacterFailure",
    "runId",
    "startResult",
    "jobStatus",
    "pageType"
  ]);
  const record: Record<string, unknown> = {
    event: "http_request",
    correlationId: "c1",
    endpoint: "dossier",
    status: 200,
    durationMs: 100
  };
  const expected: Record<string, unknown> = {};
  expectedPerformanceFields.forEach((field, index) => {
    const value = booleanFields.has(field)
      ? true
      : stringFields.has(field)
        ? `sentinel-${index}`
        : 1_000 + index;
    record[field] = value;
    expected[field] = value;
  });

  const lines: string[] = [];
  const logger = createWebLogger({
    write: (line: string) => lines.push(line)
  });

  logger.info(record);

  const serialized = JSON.parse(lines[0]!) as Record<string, unknown>;
  for (const [field, value] of Object.entries(expected)) {
    expect(serialized).toHaveProperty(field, value);
  }
});

it("still drops a field that is not allowlisted, naming it without its value (#864)", () => {
  // Break caught: a field missing from the allowlist vanished without trace,
  // as the search-path timings did in #499. The drop is now reported, by
  // name only: the value never reaches the line.
  const lines: string[] = [];
  const logger = createWebLogger({
    write: (line: string) => lines.push(line)
  });

  logger.info({
    event: "http_request",
    characterName: "tester",
    battleTag: "Fakename#1234",
    upstreamUrl: "https://raider.io/api/v1/characters/profile?name=Fakename"
  });

  const serialized = JSON.parse(lines[0]!) as Record<string, unknown>;
  expect(serialized).not.toHaveProperty("characterName");
  expect(serialized.droppedFields).toEqual([
    "battleTag",
    "characterName",
    "upstreamUrl"
  ]);
  expect(lines[0]).not.toMatch(/tester|Fakename|https:/);
});

it("reports nothing dropped when every field is allowlisted", () => {
  const lines: string[] = [];
  createWebLogger({ write: (line: string) => lines.push(line) }).info({
    event: "http_request",
    status: 200
  });
  expect(JSON.parse(lines[0]!)).not.toHaveProperty("droppedFields");
});

it("allows the slowest-call name, which is a static method identifier", () => {
  // Break caught: the name is the one performance field that is a string, so
  // it is the only one that could carry request data if it were ever derived
  // from an argument rather than the repository method. Allowlisting it is
  // safe precisely because `measuredRepositories` builds it from `group` and
  // `method`; this asserts the allowlist lets the identifier through while a
  // neighbouring identity field is still dropped.
  const lines: string[] = [];
  const logger = createWebLogger({
    write: (line: string) => lines.push(line)
  });

  logger.info({
    event: "http_request",
    dbMaxCallMs: 156,
    dbMaxCallName: "applicantSnapshots.getByCharacterKey",
    characterName: "tester"
  });

  const serialized = JSON.parse(lines[0]!) as Record<string, unknown>;
  expect(serialized).toHaveProperty(
    "dbMaxCallName",
    "applicantSnapshots.getByCharacterKey"
  );
  expect(serialized).not.toHaveProperty("characterName");
});

it("keeps the measured roster read step as a named call on http_request", () => {
  // Break caught: the read-step label reaches dbMaxCallName, which is
  // allowlisted, but a new prefix or field around it would be dropped
  // silently. The label is a closed static identifier from
  // `measuredRepositories`, never a character, realm or query.
  const lines: string[] = [];
  const logger = createWebLogger({
    write: (line: string) => lines.push(line)
  });

  logger.info({
    event: "http_request",
    dbMaxCallMs: 312,
    dbMaxCallName: "evidence.reserveForScheduling",
    dbRosterMs: 287,
    dbRosterCalls: 1,
    dbRosterMaxCallMs: 287,
    dbRosterMaxCallName: "evidence.raiderIoRoster"
  });

  const serialized = JSON.parse(lines[0]!) as Record<string, unknown>;
  expect(serialized).toHaveProperty(
    "dbMaxCallName",
    "evidence.reserveForScheduling"
  );
  expect(serialized).toHaveProperty("dbRosterMs", 287);
  expect(serialized).toHaveProperty("dbRosterCalls", 1);
  expect(serialized).toHaveProperty("dbRosterMaxCallMs", 287);
  expect(serialized).toHaveProperty(
    "dbRosterMaxCallName",
    "evidence.raiderIoRoster"
  );
});

// Job handlers and evidence recovery run only in the worker and log through
// the worker logger, so nothing they measure can reach an `http_request`
// record. Excluded by file, not by field name, so a new worker counter never
// tempts anyone into allowlisting a field the web path does not emit.
const workerOnlySources = new Set([
  "applicant-evidence-job-handler.ts",
  "discovery-job-handler.ts",
  "fingerprint-read-parts.ts",
  "recover-abandoned-evidence-runs.ts"
]);

function measurementSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return measurementSources(path);
    }
    return /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name) &&
      !workerOnlySources.has(entry.name)
      ? [path]
      : [];
  });
}

it("allowlists every measurement field a web request can emit", () => {
  // Break caught: a new `scope.time` prefix on the web path is dropped before
  // serialization with no error, so its timings silently vanish from
  // `http_request` records (#499). This scans the sources that measure web
  // requests for literal field names and asserts each is allowlisted. Names
  // built at runtime -- template literals, `cacheField` lookups -- and the
  // `<prefix>MaxCallName` label are not caught by the scan.
  const roots = ["../../../../packages/application/src", "../../src"].map(
    (relative) => fileURLToPath(new URL(relative, import.meta.url))
  );
  const call =
    /scope\??\.(time|observe|observeMax|increment|mark|label)\(\s*"([A-Za-z]+)"/g;
  const emitted = new Set<string>();
  for (const file of roots.flatMap(measurementSources)) {
    for (const [, method, name] of readFileSync(file, "utf8").matchAll(call)) {
      if (method !== "time") {
        emitted.add(name!);
      } else {
        emitted.add(`${name}Ms`);
        emitted.add(`${name}Calls`);
        emitted.add(`${name}MaxCallMs`);
      }
    }
  }

  // Guard against a vacuous pass: a broken path or regex would find nothing.
  expect(emitted).toContain("dbMs");
  expect(emitted).toContain("limiterWaitMs");
  expect([...emitted].filter((field) => !allowedFields.has(field))).toEqual([]);
});

// The literal keys of each object a web-path record is built from:
// `logger.info({...})`, `.warn`, `.error` and `logFailure(logger, {...},
// error)`, through `logger` or `webLogger` (#865). A key counts when it opens the record or follows one of its
// commas, or does the same inside an object a top-level conditional spread
// adds (`...(ok ? { reason: code } : {})`). Values are never read as keys, at
// any nesting depth: not a ternary's middle, not a nested payload. A
// shorthand property (`{ correlationId }`) is not seen, nor a name built at
// run time; those have their own exported-constant tests above and below.
//
// A call whose record is not an object literal cannot be read, so it fails
// the scan rather than passing unchecked, unless its file is exempt below.
const loggerCall =
  /\b(?:logger|webLogger)\??\.(?:info|warn|error)\(|\blogFailure\(/g;

// Files whose records are built elsewhere and logged by name: `http.ts` logs
// its `http_request` line (fields pinned by the tests above),
// `credential-headers.ts` and `throttle-attribution.ts` log
// `upstreamThrottleRecord`, and `log-levels.ts` is `logFailure` itself.
const unreadableRecordFiles = new Set([
  "http.ts",
  "credential-headers.ts",
  "throttle-attribution.ts",
  "log-levels.ts"
]);

type ScannedRecords = { fields: Set<string>; unreadable: number };

/** The index just past the string, template or comment starting at `at`. */
function skipLiteral(source: string, at: number): number {
  const open = source[at];
  if (open === "/" && source[at + 1] === "/")
    return source.indexOf("\n", at) === -1
      ? source.length
      : source.indexOf("\n", at);
  if (open === "/" && source[at + 1] === "*")
    return source.indexOf("*/", at + 2) + 2;
  if (open === '"' || open === "'" || open === "`") {
    let index = at + 1;
    while (index < source.length && source[index] !== open)
      index += source[index] === "\\" ? 2 : 1;
    return index + 1;
  }
  return at;
}

/** Keys of the object literal whose `{` is at `start`, or null if unbalanced. */
function objectKeys(source: string, start: number): Set<string> | null {
  const keys = new Set<string>();
  // Each open bracket, and whether keys directly inside it are record keys.
  const stack: { bracket: string; keyed: boolean; spread: boolean }[] = [];
  let expectKey = false;
  let index = start;
  while (index < source.length) {
    const skipped = skipLiteral(source, index);
    if (skipped !== index) {
      expectKey = false;
      index = skipped;
      continue;
    }
    const char = source[index]!;
    const top = stack.at(-1);
    if (char === "{" || char === "(" || char === "[") {
      const spread =
        char === "(" && /\.\.\.\s*$/.test(source.slice(start, index));
      const keyed =
        stack.length === 0 ||
        (char === "{" &&
          stack.length >= 2 &&
          stack
            .slice(1)
            .every((frame) => frame.spread || frame.bracket === "{") &&
          stack.slice(1).some((frame) => frame.spread));
      stack.push({ bracket: char, keyed: char === "{" && keyed, spread });
      expectKey = char === "{" && keyed;
      index += 1;
      continue;
    }
    if (char === "}" || char === ")" || char === "]") {
      stack.pop();
      if (stack.length === 0) return keys;
      expectKey = false;
      index += 1;
      continue;
    }
    if (char === ",") {
      expectKey = top?.keyed === true;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (expectKey) {
      const key = /^([A-Za-z_$][\w$]*)\s*:(?!:)/.exec(source.slice(index));
      if (key) keys.add(key[1]!);
    }
    expectKey = false;
    index += 1;
  }
  return null;
}

function scanRecords(source: string): ScannedRecords {
  const fields = new Set<string>();
  let unreadable = 0;
  for (const match of source.matchAll(loggerCall)) {
    let index = match.index + match[0].length;
    if (match[0].startsWith("logFailure")) {
      // Past the logger argument to the record.
      const comma = source.indexOf(",", index);
      index = comma === -1 ? source.length : comma + 1;
    }
    while (/\s/.test(source[index] ?? "")) index += 1;
    const keys = source[index] === "{" ? objectKeys(source, index) : null;
    if (keys) for (const key of keys) fields.add(key);
    else unreadable += 1;
  }
  return { fields, unreadable };
}

it("allowlists every field a web-path record is written with (#864)", () => {
  // Break caught: a new field on a web record -- a failure's `stage`, a
  // merge's `mergedGroups` -- was dropped before serialization with no error.
  // The logger now reports such a drop, but only once it has happened in
  // production; this fails the build instead. It covers every non-test file
  // under packages/application and apps/web/src except `workerOnlySources`,
  // so a new worker-only file in packages/application must be added there.
  const roots = ["../../../../packages/application/src", "../../src"].map(
    (relative) => fileURLToPath(new URL(relative, import.meta.url))
  );
  const written = new Set<string>();
  const unreadable: string[] = [];
  for (const file of roots.flatMap(measurementSources)) {
    const scanned = scanRecords(readFileSync(file, "utf8"));
    for (const field of scanned.fields) written.add(field);
    if (scanned.unreadable > 0 && !unreadableRecordFiles.has(basename(file)))
      unreadable.push(basename(file));
  }

  // Guard against a vacuous pass: a broken path or pattern would find nothing.
  expect(written).toContain("event");
  expect(written).toContain("stage");
  // A record the scan cannot read would otherwise pass unchecked.
  expect(unreadable).toEqual([]);
  const ownFields = [...eventFields.values()].flatMap((own) => [...own]);
  expect(
    [...written].filter(
      (field) => !allowedFields.has(field) && !ownFields.includes(field)
    )
  ).toEqual([]);
});

it("lets one event alone name a character (#881)", () => {
  // Break caught: a second event, or the general list, gaining these would let
  // an `http_request` say whose dossier a visitor read.
  expect([...eventFields].map(([event, own]) => [event, [...own]])).toEqual([
    ["connected_character_sweep_queued", ["region", "realm", "name", "reused"]],
    ["client_dossier_load", [...dossierLoadFields]]
  ]);
  for (const field of ["region", "realm", "name"]) {
    expect(allowedFields.has(field)).toBe(false);
    expect(dossierLoadFields).not.toContain(field);
  }
});

it("lets a dossier load event hold these fields and no others (#795)", () => {
  // Break caught: a field added to what a page may report without anyone
  // deciding that the log may hold it. Written out on purpose.
  const endpoints = [
    "dossier",
    "dossier_initial",
    "dossier_start",
    "dossier_research_status",
    "dossier_evidence_runs",
    "dossier_boss_evidence",
    "dossier_tier_search",
    "dossier_refresh"
  ];
  expect(dossierLoadFields).toEqual([
    "viewStart",
    "sizeBucket",
    "characterBucket",
    "cls",
    "ttfbMs",
    "lcpMs",
    "inpMs",
    "dossierShownMs",
    "charactersShownMs",
    "firstParseMs",
    "firstValidateMs",
    "parseValidateMs",
    "earlyRead",
    "followedResearch",
    "serverRead",
    "fullReads",
    "progressReads",
    "unreachable",
    "pollUnavailable",
    "failures",
    ...endpoints.flatMap((endpoint) => [
      `${endpoint}_refused`,
      `${endpoint}_unexpected`,
      `${endpoint}_network`
    ])
  ]);
});

it("reads a record's keys, not its values or nested payloads", () => {
  const scanned = scanRecords(`
      options.logger?.info({
        event: "x: y, stage: z",
        stage: "web",
        ...(cond ? { reason: error.kind } : {}),
        outcome: ok ? code : undefined,
        sizes: groups.map((g) => {
          if (g) {
            return { nested: { deeper: 1 } };
          }
        }),
        count: items.reduce((a, b) => a + b, 0)
      });
      // logger.info is mentioned in a comment, which is not a call
      logFailure(options.logger, { event: "z_failed", detail: "it's, x: y" }, error);
    `);
  expect(scanned).toEqual({
    fields: new Set([
      "event",
      "stage",
      "reason",
      "outcome",
      "sizes",
      "count",
      "detail"
    ]),
    unreadable: 0
  });
});

it("counts a record it cannot read instead of passing it", () => {
  expect(
    scanRecords(`
      logger.info(line);
      logFailure(options.logger, record, error);
      logger.warn({ event: "x" ;
    `).unreadable
  ).toBe(3);
});

it("allowlists every provider cache failure count (#861)", () => {
  // Built from a map, so the source scans cannot see them.
  expect(CACHE_FAILURE_FIELDS.length).toBeGreaterThan(0);
  expect(
    CACHE_FAILURE_FIELDS.filter((field) => !allowedFields.has(field))
  ).toEqual([]);
});

it("allowlists every tier-search outcome count (#854)", () => {
  // Built from a map, so the source scans cannot see them.
  expect(TIER_SEARCH_COUNT_FIELDS).toHaveLength(9);
  expect(
    TIER_SEARCH_COUNT_FIELDS.filter((field) => !allowedFields.has(field))
  ).toEqual([]);
});

it("allowlists every throttle field a web request can be charged", () => {
  // Break caught: the throttle counts are built from template literals, which
  // the source scan above cannot see, so a missing allowlist entry would drop
  // them from `http_request` records without any error (#508).
  expect(throttleFields.length).toBeGreaterThan(0);
  expect(throttleFields.filter((field) => !allowedFields.has(field))).toEqual(
    []
  );
});

it("allowlists every upstream timeout count a web request can be charged", () => {
  // Break caught: like the throttle counts, these are template literals, so
  // a missing allowlist entry would drop them without any error (#893).
  expect(timeoutFields).toEqual([
    "blizzardTimeoutCalls",
    "warcraftLogsTimeoutCalls"
  ]);
  expect(timeoutFields.filter((field) => !allowedFields.has(field))).toEqual(
    []
  );
});

it("allowlists both visitor token counts (#857)", () => {
  const fields: string[] = Object.values(VISITOR_TOKEN_FIELDS);
  expect(fields).toEqual(["visitorTokenExchanges", "visitorTokenReuses"]);
  expect(fields.filter((field) => !allowedFields.has(field))).toEqual([]);
});

it("writes every upstream_failure field and failure count (#895)", () => {
  // Break caught: the counts are template literals the source scan cannot
  // see, so a missing allowlist entry would drop them from http_request.
  const lines: string[] = [];
  const logger = createWebLogger({
    write: (line: string) => void lines.push(line)
  });
  const failure = {
    event: "upstream_failure",
    provider: "warcraftlogs",
    keySource: "own",
    callKind: "recent_reports",
    failureKind: "graphql_error",
    status: 200,
    graphqlCode: "complexity",
    suppressed: 3,
    correlationId: "c-1"
  };
  const counted: Record<string, unknown> = { event: "http_request" };
  failureFields.forEach((field, index) => {
    counted[field] = index + 1;
  });

  logger.warn(failure);
  logger.warn(counted);

  // Whole records, so no `droppedFields` either.
  expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(
    [failure, counted].map((record) => ({
      level: 40,
      time: expect.any(Number),
      ...record
    }))
  );
});

it("serializes only the safe diagnostics pair on failed web requests", async () => {
  const output = new PassThrough();
  let captured = "";
  output.on("data", (chunk) => {
    captured += chunk.toString();
  });
  await withHttpRequest(
    "dossier",
    async () => {
      throw Object.assign(new Error("PRIVATE_BODY https://private"), {
        name: "StableFailure",
        code: "23505"
      });
    },
    createWebLogger(output)
  );
  expect(JSON.parse(captured)).toMatchObject({
    event: "http_request",
    errorName: "StableFailure",
    errorCode: "23505"
  });
  expect(captured).not.toContain("PRIVATE_BODY");
  expect(captured).not.toContain("https://private");
});

it("keeps the database error records' fields (#868)", () => {
  // Break caught: applicationName or warningType missing from the allowlist
  // leaves db_pool_error unable to say which pool lost its connection.
  const lines: string[] = [];
  const logger = createWebLogger({
    write: (line: string) => lines.push(line)
  });
  logger.warn({
    event: "db_pool_error",
    applicationName: "slashwho-web",
    errorName: "Error",
    errorCode: "57P01"
  });
  logger.warn({
    event: "queue_warning",
    applicationName: "slashwho-web-queue",
    warningType: "queue_backlog"
  });
  const records = lines.map(
    (line) => JSON.parse(line) as Record<string, unknown>
  );
  expect(records[0]).toMatchObject({
    event: "db_pool_error",
    applicationName: "slashwho-web",
    errorName: "Error",
    errorCode: "57P01"
  });
  expect(records[1]).toMatchObject({
    applicationName: "slashwho-web-queue",
    warningType: "queue_backlog"
  });
  for (const record of records)
    expect(record).not.toHaveProperty("droppedFields");
});

it("keeps every http_request process usage and memory field (#878, #880)", () => {
  // Break caught: the record spreads the request tracker's fields, which
  // the source scan cannot see, so a name missing from the allowlist would
  // be dropped from every request without a test failing.
  const lines: string[] = [];
  const logger = createWebLogger({ write: (line: string) => lines.push(line) });
  const record: Record<string, unknown> = {
    event: "http_request",
    endpoint: "dossier",
    overlappingRequests: 1
  };
  [...WORK_USAGE_FIELDS, ...WORK_MEMORY_FIELDS].forEach((field, index) => {
    record[field] = 1_000 + index;
  });

  logger.info(record);

  const written = JSON.parse(lines[0]!);
  expect(written).toMatchObject(record);
  expect(written).not.toHaveProperty("droppedFields");
});
