# Applicant research performance

Issue #187 baseline and follow-up measurement procedure.

## Existing measurement surface

Four record types now exist: `http_request`, `discovery_run`, `evidence_job`, and `upstream_throttle`.

The web service emits an `http_request` record for each dossier start/read/status request. It carries the endpoint, status, and total duration, plus per-operation provider buckets (`raiderIoRankingsMs`/`Calls`/`MaxCallMs`, `raiderIoCharacterMs`/`Calls`/`MaxCallMs`, `blizzardMs`/`Calls`/`MaxCallMs`) built from the same measurement scope used on the read path, database totals (`dbMs`/`dbCalls`/`dbMaxCallMs`), the concurrency limiter's cumulative wait (`limiterWaitMs`), the request's own CPU work (`assembleMs`/`Calls`/`MaxCallMs` for the dossier service's assembly once the evidence is in hand, less its database reads, and `respondMs`/`Calls`/`MaxCallMs` for the route's serialisation plus the body count every request makes; #687; since #828 the dossier's wipe compaction and its one validation are in `assemble`, and its body is not read back for the count; since #788 the time a read lets other requests run between its assembly stages is `loopYieldMs`/`Calls`/`MaxCallMs`, and is not in `assemble`), and cache tallies for the Blizzard achievement and Raider.IO ranking caches (`cacheHits`, `cacheMisses`, `cacheShared`, `cacheFailures`, `cacheCapacity`). A request that joined an already-in-flight discovery run instead of starting a new one is marked `runJoined: true`.

The worker emits a `discovery_run` record per attempt, containing the run id, the canonical character key, attempt number, outcome, character count, total duration, discovery queue wait, and — when a fingerprint sweep ran — fingerprint queue wait, reserved/used request counts, and fingerprint duration, alongside the same provider (`raiderIoMs`/`Calls`, `blizzardMs`/`Calls`) and database buckets. The provider buckets are taken around the Raider.IO and Blizzard gateways rather than around the domain functions that call them, so the suppression checks and fingerprint budget writes those functions make land only in `dbMs`: on every record type, `raiderIoMs + blizzardMs + dbMs` stays within `durationMs`. The fingerprint sweep reads several candidates at once, so `discovery_run` splits each instant evenly between the calls in progress at that instant rather than letting every overlapping call count all of it. The buckets therefore stay within `durationMs` under concurrency too, and each call's own duration is summed separately as `raiderIoCallMs`, `blizzardCallMs` and `dbCallMs`, so `blizzardCallMs / blizzardCalls` remains the mean Blizzard latency. Time a Blizzard read spends queued in the worker client's request limiter is excluded from both and reported as `blizzardLimiterWaitMs`. The fast end of Blizzard latency is kept beside the maximum, from the same per-call times: `blizzardMinCallMs` is the shortest successful call, and `blizzardFastCalls` counts the successful calls under `blizzardFastCallThresholdMs` (100 ms, the response time the per-second budget assumes), because one cached response can set a minimum on its own. Failed calls are left out of both, since a 404, a 429 or an abort comes back fast without saying how fast Blizzard answers. It also emits an `evidence_job` record per Warcraft Logs evidence attempt, with queue wait, outcome, limitation codes, kill count, and the `warcraftLogsMs`/`Calls` buckets.

A `correlationId` links an `http_request` record to the `discovery_run` and `evidence_job` records it triggered, when one was emitted for that request.

The API clients (Raider.IO, Blizzard, Warcraft Logs) are constructed once per process and never receive a scope, so a throttle is attributed through async context instead: the web request wrapper and the worker's job dispatch open an attributed unit of work around every `http_request`, `discovery_run` and `evidence_job`, the unit binds its own scope to it, and a throttle it encounters is counted on its own record as `<provider>Throttles` together with the largest `<provider>RetryAfterMaxMs` (`raiderIo`, `blizzard`, `warcraftLogs`). Each throttle also still emits its own `upstream_throttle` record: `provider` (a fixed literal from a closed set), the upstream's own `retryAfterMs`, and the enclosing unit's `runId` (worker) or `correlationId` (web). A throttle outside any unit of work carries neither id, and is otherwise visible nowhere. Work shared through single-flight (a joined dossier run, Blizzard's shared token request) is charged only to the unit that started it, and a throttle in detached work that outlives its unit's record reaches only the standalone line.

These records carry the canonical public character key. They never carry an owner identifier, a profile guess, an upstream payload, a URL, a request body, or an IP address.

**Two things the numbers do not tell you:**

- A bounded-cache "shared" outcome — a request that joins an in-flight load already under way rather than starting its own — increments `cacheShared` but records no provider time for that call, even though the request genuinely waited on the load. Provider duration buckets therefore under-attribute time for requests that share a load; do not read a low `raiderIoRankingsMs` as evidence that ranking lookups are cheap when `cacheShared` is nonzero.
- A `*Calls` count counts measurement spans, not HTTP requests. Every span is now taken around a single gateway method, which is closer to one upstream call than it used to be but is still not the same thing: a gateway method may issue several HTTP requests internally — `getGuildRoster` makes up to three — and a span that ends in a cache hit counts as one span with no HTTP request behind it at all. Read `*Calls` as "times we asked a provider for something", never as a request count.

Capture at least 20 representative dossier requests for each scenario:

- cold search with no current snapshot;
- stale snapshot refresh;
- warm dossier read with cached provider data; and
- dossier read while Warcraft Logs evidence is gathering.

Record:

- submission to first HTTP 200 dossier response;
- submission to a settled evidence response;
- p50, p95, and maximum values;
- cache hit, miss, shared, failure, and capacity outcomes;
- discovery queue wait and total worker duration; and
- provider limitation or throttle counts.

Do not add character names, URLs, request bodies, or provider payloads to the capture.

Once a log window is captured, run each record type through the analysis script:

    cat capture.log | pnpm analyze:performance http_request
    cat capture.log | pnpm analyze:performance discovery_run
    cat capture.log | pnpm analyze:performance evidence_job
    cat capture.log | pnpm analyze:performance upstream_throttle

The script reads captured log lines from stdin, keeps only records whose `event` matches the argument, and reports the count together with p50, p95, and maximum for every numeric field on those records, a tally of records by `outcome`, a `byOutcome` breakdown repeating that count and those percentiles for each outcome separately, and a tally by `provider` (populated for `upstream_throttle`). Read the `byOutcome` figures before the overall ones: an overall p95 mixes fast and slow outcomes and can report a number no single outcome exhibits.

## Improvement

Historic Raider.IO rank enrichment now uses bounded application concurrency (DOSSIER_PROVIDER_CONCURRENCY, default 4, maximum 12). This prevents a large dossier from opening one upstream request per unique guild/boss lookup simultaneously while preserving all lookup results and existing limitation behavior.

The concurrency limiter has a focused regression test. Existing dossier tests continue to cover cached evidence, gathering states, provider limitations, and rank enrichment.

## Remaining constraints

Warcraft Logs evidence remains durable and PostgreSQL-coordinated by design. Dossiers remain assembled per read and responses remain no-store. Blizzard achievement reads retain their existing account-aware ordering because later fingerprint-derived subjects may be skipped after account-wide evidence is established. Upstream timeout, request-cap, cache TTL, and rate-limit semantics are unchanged.

After deployment, compare the capture metrics above against the same scenarios and record the before/after values in the issue discussion.
