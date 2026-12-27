# Railway deployment

**The environment named `prod` is production.** It serves <https://slashwho.com>, deploys `main`, and is the only environment: there is no staging. It was named `test` until 2026-12-27, so older issues, comments and records that say "on test" mean this one, and its `*.up.railway.app` addresses still contain `test`.

SlashWho runs as three services in a fresh Railway project: PostgreSQL, an unlisted web dossier service, and a worker whose public surface is limited to operational health endpoints. The web and worker images both run the advisory-locked Drizzle migrations before application startup. The web service is not a public API or searchable directory, and the worker never exposes application or character routes.

The checked-in settings follow Railway's current [config-as-code reference](https://docs.railway.com/config-as-code/reference), [Dockerfile guidance](https://docs.railway.com/builds/dockerfiles), and [public networking header contract](https://docs.railway.com/networking/public-networking/specs-and-limits). Recheck those pages when changing the deployment boundary.

## Create a fresh project

The prior Railway project has been retired. These instructions assume no existing Railway project, database, service, environment, migration, or deployment.

1. Create one new Railway project with one environment, named `prod`.
2. In it, add a Railway PostgreSQL service, a web service from this repository, and a worker service from this repository.
3. Set the web service's config-as-code path to `/railway.web.toml`; set the worker's to `/railway.worker.toml`.
4. Confirm the web build uses `Dockerfile.web` and the worker build uses `Dockerfile.worker`.
5. Add `DATABASE_URL` to both app services as a private reference to the environment's PostgreSQL `DATABASE_URL`. Do not paste the public TCP proxy URL into any service variable. Maintainer commands that must reach the database from outside Railway read `DATABASE_PUBLIC_URL` from the PostgreSQL service transiently instead; see [`docs/operations/removals.md`](../operations/removals.md).
6. Generate public domains for web and worker, both on port 8080. The worker domain serves only `/health`, `/ready`, and the aggregate `/probe`, and exists so the scheduled live smoke can read `/probe`; do not add application routes to it. Do not expose PostgreSQL publicly.
7. Configure both services to deploy `main`. Disable deploys from feature branches. Do not migrate or reuse resources from the retired project.

The checked-in service configs use Railway watch patterns to avoid deploying an
unaffected service. An application-source edit confined to `apps/web/` deploys
only the web service; one confined to `apps/worker/` deploys only the worker.
Changes to a shared runtime package, migrations, workspace dependency inputs
(including either app's package manifest), or a service's Dockerfile/config
deploy every service that consumes that input.

Steps 3 and 4 have no Railway CLI flag. Set the config-as-code path from each service's settings page, or through the public API:

```bash
# serviceInstanceUpdate(environmentId, serviceId, input: { railwayConfigFile })
# web -> /railway.web.toml, worker -> /railway.worker.toml
```

Neither Dockerfile uses a BuildKit cache mount. Railway's Metal builder accepts one only when its id is literally `s/<service id>-<target path>`, and [its Dockerfile guide](https://docs.railway.com/builds/dockerfiles) notes that environment variables are invalid inside a cache mount id — so keeping the mount would mean hardcoding this project's Railway service UUIDs, differently per service, into files that CI and local builds also use. Docker layer caching already covers the install step unless the lockfile changes, so the mount was dropped instead. Do not reintroduce one without that literal id; local Docker accepts ids Railway rejects, so the failure appears only on deploy.

## Fingerprint delivery transition (0072)

Drain and stop every old worker before starting a worker with migration 0072
and admission-bound fingerprint deliveries. The migration adds metadata; new
workers initialise actionable legacy admissions and cancel their old queue
jobs before registering discovery work. An old binary does not enforce these
admission fences, so cancelling its active job cannot stop its in-flight
publication. This transition requires a stop-old/start-new worker deployment;
keep old workers stopped after the new worker starts. Mixed-version rolling
workers are unsupported. Existing dossiers remain readable during the drain.

## Variables

Use values that no other project or local setup shares. Secrets must be Railway secret variables, never checked into the repository.

Web variables:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
BOT_API_KEY=<at least 32 random characters>
RATE_LIMIT_HASH_SECRET=<different value, at least 32 random characters>
OPERATOR_SESSION_HASH_SECRET=<distinct value, at least 32 random characters>
OPERATOR_ORIGIN=https://<exact public web hostname>
ANONYMOUS_SEARCHES_PER_HOUR=10
BOT_SEARCHES_PER_HOUR=60
PUBLIC_READS_PER_MINUTE=300
# Optional, off by default: the server renders the top of a finished dossier.
# See docs/operations/server-rendered-dossier.md.
# SERVER_RENDERED_DOSSIER_ENABLED=true
# "Search this tier" presses a caller may make an hour, on top of the
# once-a-day limit on each character's tier. One press searches the tier for
# every included dossier character, each as its own run.
TIER_SEARCHES_PER_HOUR=6
FRESHNESS_HOURS=24
# Replaces DOSSIER_CHARACTER_CAP (#555), which no longer has any effect and can
# be deleted from the service. A backstop, not a display cap.
DOSSIER_CHARACTER_CEILING=50
# Shared with the worker: how long after a sweep a search schedules another
# fingerprint sweep. Keep the two values identical.
FINGERPRINT_SWEEP_CADENCE_HOURS=168
# Required: the web service will not load without them. The dossier read path
# builds its Blizzard gateway from these server credentials.
BLIZZARD_CLIENT_ID=<Blizzard OAuth client ID secret>
BLIZZARD_CLIENT_SECRET=<Blizzard OAuth client secret>
# Shared between web and worker: how long a failed upstream lookup is
# remembered. One operational limit with one definition, so it must be
# identical in both services. Defaults to 300000 milliseconds (5 minutes).
NEGATIVE_CACHE_TTL_MS=300000
# Optional secret, shared in purpose with the worker but set per service:
# raises our Raider.IO rate limit above the anonymous allowance. Omit it to
# call Raider.IO anonymously.
RAIDER_IO_ACCESS_KEY=<Raider.IO API key>
# Shared between web and worker: encrypts a visitor-supplied WarcraftLogs key
# while its evidence job is queued. Must be identical in both services.
# 64 hex characters (32 bytes). Generate with: openssl rand -hex 32
EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY=<64 hex characters, identical to the worker's value>
# Optional secrets, the same pair the worker holds: resolve a pasted Warcraft
# Logs character-ID URL (/character/id/<n>) to its current name and realm,
# one request per paste. Set both or neither. Without them every other route
# still works, and an ID URL reports Warcraft Logs as unavailable.
WARCRAFT_LOGS_CLIENT_ID=<Warcraft Logs OAuth client ID secret>
WARCRAFT_LOGS_CLIENT_SECRET=<Warcraft Logs OAuth client secret>
```

The web service uses the server's own Warcraft Logs credentials for one thing
only: resolving a pasted character-ID URL, throttled as a public read. Evidence
collection stays in the worker. The web service also receives a visitor's own
WCL client ID and secret, as request headers. It prefers them for an ID
resolution, and on a dossier read it encrypts the pair immediately and never
persists it in plaintext; only the ciphertext is written to a queued evidence
run for the worker to decrypt.

`OPERATOR_ORIGIN` is the exact public HTTPS origin for browser operator
authentication, with no trailing slash, path, query, or user information.
Sign-in and sign-out require JSON POST, an exactly matching `Origin`, and
`Sec-Fetch-Site: same-origin`. Local browser testing must also use HTTPS;
cookies retain `__Host-`, `Secure`, `HttpOnly`, `Path=/`, and `SameSite=Strict`.
The session cookie renews a 30-minute idle deadline up to an eight-hour
absolute deadline. Authentication responses must use `Cache-Control: no-store`.

If the site also answers at `www.` plus the `OPERATOR_ORIGIN` host, a page visit
there gets a 308 to the same path and query on `OPERATOR_ORIGIN`. `/api/*`,
`/health`, `/ready` and static files still answer on `www`, but account actions
from it are refused: only one origin is accepted. No other host is redirected,
and an `OPERATOR_ORIGIN` that is itself a `www.` host redirects nothing.

`OPERATOR_SESSION_HASH_SECRET` is a web-only Railway secret, separate from
`BOT_API_KEY` and `RATE_LIMIT_HASH_SECRET`. Rotating it invalidates all browser
sessions without changing operator credentials. `BOT_API_KEY` remains an
automation Bearer credential and must not be entered into the browser login.
Operator login throttling trusts only Railway's `X-Real-IP`; missing or invalid
values share a separately bounded global bucket. Forwarded-IP headers are not
accepted as substitutes.

Worker variables. `DISCOVERY_REQUEST_CAP` and the Blizzard fingerprint settings
other than `FINGERPRINT_SWEEP_CADENCE_HOURS` are read only by the worker, so set
them on the worker service alone. `BLIZZARD_CLIENT_ID` and
`BLIZZARD_CLIENT_SECRET` are required by both services and must be Railway
secret variables. Leave `BLIZZARD_BASE_URL` unset in both: it exists so the
test suite can point both services at a local fake, and an unset value keeps
Blizzard's own hosts. Leave `WARCRAFT_LOGS_BASE_URL` unset in both for the same
reason: unset, both services use warcraftlogs.com. The fingerprint budget
defaults shown below are the application defaults and can be omitted after the
required credentials and sweep cap are configured:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
DISCOVERY_REQUEST_CAP=40
# Shared with the web service above; keep the two values identical.
NEGATIVE_CACHE_TTL_MS=300000
RAIDER_IO_BASE_URL=https://raider.io
RAIDER_IO_TIMEOUT_MS=10000
# Optional secret: raises our Raider.IO rate limit above the anonymous
# allowance. The discovery sweep is the heaviest Raider.IO consumer, so this
# is the service that benefits most. Omit it to call Raider.IO anonymously.
RAIDER_IO_ACCESS_KEY=<Raider.IO API key>
# Optional secret: announces each discovery run to a Discord channel as it
# starts, once per execution, and each evidence run twice — as it starts and
# again on its outcome, carrying any limitation codes and the Warcraft Logs
# points it spent. Worker-only, because runs execute here. The URL is a
# credential in full. Omit it to announce nothing.
DISCOVERY_WEBHOOK_URL=<Discord webhook URL>
DATABASE_STARTUP_ATTEMPTS=5
DATABASE_STARTUP_RETRY_MS=1000
WORKER_DRAIN_TIMEOUT_MS=30000
# How much of the drain budget a still-running job may spend finishing before
# its signal is aborted. Observed evidence runs take 199-591 seconds, so none
# of them can finish inside the drain budget; aborting is what lets the handler
# release the run instead of dying with it left `running`. Capped at half the
# drain budget, because the release needs the remainder. 0 aborts at once.
WORKER_ABORT_GRACE_MS=5000
WORKER_HEALTH_HOST=0.0.0.0
BLIZZARD_CLIENT_ID=<Blizzard OAuth client ID secret>
BLIZZARD_CLIENT_SECRET=<Blizzard OAuth client secret>
WARCRAFT_LOGS_CLIENT_ID=<Warcraft Logs OAuth client ID secret>
WARCRAFT_LOGS_CLIENT_SECRET=<Warcraft Logs OAuth client secret>
# Shared between web and worker: decrypts a visitor-supplied WarcraftLogs key
# while its evidence job runs. Must be identical in both services.
# 64 hex characters (32 bytes). Generate with: openssl rand -hex 32
EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY=<64 hex characters, identical to the web service's value>
# A ceiling on the pages of report history one run may scan, not the value a
# run receives: the worker scales it to the allowance the run's credentials
# report, and to whose credentials they are. At 18000 the effective cap is 300;
# a visitor's 3600 account gets 18.
EVIDENCE_REQUEST_CAP=500
# Per-cycle cap, not a per-guild limit: a sweep that reaches it resumes from a
# stored cursor on a follow-up cycle until the roster is exhausted.
BLIZZARD_SWEEP_REQUEST_CAP=300
# Optional (default 50): the first cycle's cap for a character nobody has
# published yet, so its page appears sooner. Refreshes and later cycles use the
# cap above. Setting it to that cap turns the shorter first cycle off.
BLIZZARD_SWEEP_FIRST_CYCLE_CAP=50
BLIZZARD_HOURLY_REQUEST_BUDGET=28800
FINGERPRINT_MINIMUM_COMMON=200
FINGERPRINT_MINIMUM_IDENTICAL_PERCENT=20
FINGERPRINT_SWEEP_CADENCE_HOURS=168
```

`RAIDER_IO_ACCESS_KEY` is optional in both services and must be a Railway
secret variable where it is set. When present it is sent as the `access_key`
query parameter on official `/api/v1/*` requests, where it raises our
rate-limit headroom. Raider.IO's unofficial character-page endpoints reject
the parameter and are always called anonymously. When the key is absent, both
services call Raider.IO anonymously exactly as before, which is the supported
configuration for local development and for contributors without a key.
Setting it in one service and not the other is valid — each service uses its
own value. On the web service it is only the fallback: a visitor who supplies
their own key in the
`x-raiderio-access-key` header spends their own budget instead, and their key
takes precedence for that request.

`MAINTAINER_ALERT_WEBHOOK_URL` is optional and worker-only. Set it as a secret
variable to receive the internal budget and admission-pressure alerts; leave it
unset to keep those alerts in the logs alone. The applicant Sheet watcher also
sends its alerts here, and the worker will not start with the watcher enabled
and this unset; see
[`docs/operations/applicant-sheet-watcher.md`](../operations/applicant-sheet-watcher.md).
Its path and query string carry the shared secret for most providers, so
configure the complete URL — it is used exactly as given. Delivery is best
effort: a rejected or unresponsive webhook is logged as `maintainer_alert_delivery_failed` and never fails the
sweep that raised it.

Account mail (`RESEND_API_KEY`, `ACCOUNT_EMAIL_FROM`, and
`ACCOUNT_CREDENTIAL_ENCRYPTION_KEY`) is optional and set identically on both
services; see [`docs/operations/accounts.md`](../operations/accounts.md). The
worker-only `APPLICANT_*` variables are described in
[`docs/operations/applicant-sheet-watcher.md`](../operations/applicant-sheet-watcher.md).

Railway currently documents `X-Real-IP` as the single remote-client header supplied by its public proxy. SlashWho intentionally accepts only that header for anonymous rate-limit identity and fails closed when it is absent or invalid; it does not trust an arbitrary forwarded chain or a runtime-selectable header name. Verify this exact contract against Railway's public-networking documentation before first launch and after any proxy change.

## Connected-character caller admission

Connected-character PATCH (exclude/include) and DELETE (remove a manual
connection) remain available to anonymous callers. Both methods share one
caller allowance across every dossier and target, in a separate
`connection-mutation` bucket. They reuse `ANONYMOUS_SEARCHES_PER_HOUR` (10 by
default) and `BOT_SEARCHES_PER_HOUR` (60 by default), without consuming discovery
search allowances. Buckets persist only the keyed HMAC of the caller identity.
Canonical route and body-schema validation precede admission; admitted attempts
consume an allowance even if the target URL subsequently returns 400 or the
connection returns 404. A refusal returns HTTP 429 with `Retry-After` and
`Cache-Control: no-store` before any connection mutation. POST continues to use
its existing search admission. These controls edit shared dossier state;
throttling does not establish character ownership.

## Health, readiness, and restarts

- Web `/health` is process-only. Web `/ready` runs the shared migrations during container initialization and then verifies PostgreSQL connectivity.
- Worker `/health` is process-only. Worker `/ready` requires PostgreSQL and a started pg-boss queue/consumer.
- Worker `/probe` is read-only and reports only readiness, the age of the last successful discovery run, and aggregate queue depth. It contains no character, guild, run-id, credential, provenance, or fingerprint material.
- Both Railway configs gate deployment on `/ready` and restart failed processes up to ten times.
- Worker draining is 35 seconds, longer than the default 30-second job drain, so graceful shutdown gets the full settlement window.

The scheduled GitHub live smoke reads the site's address from the repository variable `SLASHWHO_PRODUCTION_URL` and the worker domain from `SLASHWHO_PRODUCTION_WORKER_URL`. It sends no API key, so it searches as an ordinary visitor does. Its checked-in 48-hour successful-run threshold tolerates one delayed daily run while still failing when the worker stops completing work. The probe is asserted before the smoke submits the configured dossier character; a fresh dossier is reported as `skipped/inconclusive` for the job path rather than as worker coverage.

After a deploy that could affect them, verify `/health`, `/ready`, one new search, one stale refresh, one immutable historical snapshot, rate limiting, a suppressed character, and a graceful worker restart. For the new cold search, confirm that submitted-character evidence and `Linked-character research is still running; this evidence covers only the submitted character.` appear before linked-character discovery finishes. Also open a character with stored evidence but no current discovery snapshot and confirm `Linked-character research is pending; stored evidence is shown only for the submitted character.` appears immediately. Release discovery and confirm `Linked-character research is complete.` replaces either pending state. In a local setup, not on the live site, use a deliberately bounded fingerprint sweep to exercise a capped run and confirm `Additional linked characters may exist; this dossier is not exhaustive.` appears, then confirm that the continuation cycles run without operator action and the message becomes `Linked-character research is complete.` once the roster is exhausted.

## Memory

Both images set `NODE_OPTIONS=--max-old-space-size=1024`, which caps the
JavaScript heap near 1 GB (#880). Without it Node takes a default from the
container's memory limit: about 4 GB at the 24 GB limit test had on 2026-12-24.

It is a ceiling for a spike or a leak, not a saving. Railway bills the memory
in use, and an idle process holds the same with or without it. What it does not
cover: buffers outside the heap (`externalBytes`), and the worker's parser
threads, which each get a heap limit of their own.

**To raise it at once**, set a Railway variable named `NODE_OPTIONS` on the
service, such as `--max-old-space-size=2048`. It replaces the image's value and
redeploys the service. Deleting the variable goes back to the image's value.
**To change it for good**, edit both Dockerfiles; reverting that commit undoes it.

A process that reaches the limit stops with `JavaScript heap out of memory` in
its deploy log, and Railway restarts it. `heapLimitBytes` on `process_stats`
and `worker_process` says which limit a running process has.
[Memory per dossier read](../operations/dossier-read-memory.md) has the query
for it, and for what a dossier read does to the process.

## Log levels

This section is about the web and worker. What the PostgreSQL service logs, and
the settings applied to it by hand, are in
[database query statistics](../operations/database-query-statistics.md).

Both services write JSON lines through pino, so Railway's level filter works
on them (#869). The rule, kept with `StructuredLogger` in
`packages/application/src/log-levels.ts`:

- `error` (50): the process cannot carry on as it was. Uncaught exceptions,
  unhandled rejections, `worker_start_failed` and `worker_stop_failed`.
- `warn` (40): something failed and the process carried on. Every `*_failed`
  and `*_blocked` record, `fingerprint_parser_thread_died` and
  `fingerprint_parser_fallback` (each reason at most once a minute, with the
  rest counted in `suppressed`, #871), and a routine
  record whose work threw: a tick, a `discovery_run` that hit an unexpected
  error, an `evidence_job` with outcome `unexpected_error`, a failed
  `http_request`.
- `info` (30): everything else, including expected outcomes such as
  `cancelled` and `points_budget_low`, throttling, and every routine tick.

A failure record names its cause with `errorName` (the error's class) and
`errorCode` (a code-authored identifier or SQLSTATE, `null` when there is
none), never the error's message (#870). The allowlist and redaction run at
every level.

A refused `http_request` says why in closed names (#859): `code` is the public
error code it answered with, and `retryAfterMs` the wait it gave. A 429 also
names the `limiter` that refused it, a tier search's 409 or 503 its
`tierSearchState` (it answers with a state, not a code; see below), and an initial
dossier read whose Raider.IO check failed `raiderIoCharacterFailure`, which an
ordinary `discovery_not_ready` never carries. To count refusals by cause:

```bash
railway logs -e prod -s web --json -n 5000 --since 24h | node -e '
const counts = {};
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "http_request" || r.status < 400) continue;
  const key = [r.endpoint, r.status, r.readKind, r.code, r.limiter,
    r.tierSearchState, r.raiderIoCharacterFailure].map((v) => v ?? "-").join(" ");
  counts[key] = (counts[key] ?? 0) + 1;
}
console.table(counts);'
```

It reads the current deployment only, and at most 5,000 lines.

A tier-search press (`endpoint` `dossier_tier_search`) records what it did
whether or not it was refused (#854). `tierSearchState` is the summary it was
answered with: `queued`, `running`, `searched`, `busy`, `failed` or
`no_evidence`. Beside it is one count of characters per outcome:

| Field                     | Characters that                                           |
| ------------------------- | --------------------------------------------------------- |
| `tierSearchQueued`        | had a search queued by this press                         |
| `tierSearchAlreadyQueued` | already had this tier's search queued                     |
| `tierSearchRunning`       | already had this tier's search running                    |
| `tierSearchRecent`        | were searched too recently to search again                |
| `tierSearchBusy`          | had another collection or another tier's search in flight |
| `tierSearchNoEvidence`    | had no stored evidence to add to                          |
| `tierSearchOverLimit`     | were past the most one press may queue                    |
| `tierSearchFailed`        | could not be reserved or queued because of an error       |
| `tierSearchSettled`       | were answered from an older search that found nothing     |

All nine are written together, zeros included, and add up to `count` when the
press was answered with a state. A press refused before it reached a character
has none of them: absent is not zero. Two presses carry counts but no state or
`count`: one that failed for every character (a 500 with `code`
`search_failed`), and one whose last slot was taken by another press (a 429),
which counts only the characters answered before it stopped. To list presses:

```bash
railway logs -e prod -s web --json -n 5000 --since 24h --filter "@endpoint:dossier_tier_search" | node -e '
const rows = [];
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "http_request" || r.endpoint !== "dossier_tier_search") continue;
  const row = { status: r.status, state: r.tierSearchState, code: r.code,
    limiter: r.limiter, count: r.count };
  for (const name of ["Queued", "AlreadyQueued", "Running", "Recent", "Busy",
    "NoEvidence", "OverLimit", "Failed", "Settled"]) row[name] = r["tierSearch" + name];
  rows.push(row);
}
console.table(rows);'
```

### Database time per request

`dbCalls` and `dbMs` on an `http_request` count the repository calls its route
made. Since #862 that includes the research-status poll, the collection
monitor's lists, operator sign-in, the admin page session check
(`admin_page_session`) and the account credential routes. What is left after
`dbMs` and `respondMs` is the route's own work, such as the password check in a
sign-in. Calls that overlap are each counted whole, as the monitor's two lists
are, so `unattributed` can fall below zero.

One row per route. Give a deployment id, as in
`railway logs <deployment-id> -e prod ...`, to read an earlier deployment and
compare the two:

```bash
railway logs -e prod -s web --json -n 5000 --since 24h --filter "@event:http_request" | node -e '
const routes = {};
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "http_request") continue;
  (routes[r.endpoint] ??= []).push(r);
}
const at = (values, p) => values.sort((a, b) => a - b)[
  Math.min(values.length - 1, Math.floor(values.length * p))];
const ms = (r, field) => Number(r[field] ?? 0);
console.table(Object.fromEntries(["dossier_research_status",
  "collection_monitor", "admin_page_session", "operator_session_login",
  "account_credentials_get", "account_credentials_put",
  "account_credentials_delete"].filter((name) => routes[name]).map((name) => {
  const rows = routes[name];
  const left = rows.map((r) =>
    ms(r, "durationMs") - ms(r, "dbMs") - ms(r, "respondMs"));
  return [name, { records: rows.length,
    withDbCalls: rows.filter((r) => r.dbCalls !== undefined).length,
    dbCallsP50: at(rows.map((r) => ms(r, "dbCalls")), 0.5),
    dbMsP50: at(rows.map((r) => ms(r, "dbMs")), 0.5),
    durationP50: at(rows.map((r) => ms(r, "durationMs")), 0.5),
    unattributedP50: at(left, 0.5), unattributedP90: at(left, 0.9) }];
})));'
```

A full dossier read also checks, in the background, whether the character's
connected-character sweep is due. Those calls are in no request's `dbCalls` or
`dbMs`; any wait for a database client while the request is still open does count
in its `dbPoolWait*` fields. Each check writes one `fingerprint_sweep_scheduled`
instead (#862), read with `--filter "@event:fingerprint_sweep_scheduled"`:

| Field             | Meaning                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `due`             | The read's own data said a sweep was due                                                                                               |
| `enqueued`        | This check queued one. Due but not queued: something else got there first, or the check failed                                         |
| `dbCalls`, `dbMs` | Its repository calls. 0 is measured: nothing was due, so none was made. Sending the job to the queue is not counted, as on any request |

It carries nothing else, on purpose: no character, `correlationId` or `runId`,
so it cannot be joined to a visitor's request. A check that failed writes it too,
beside the `fingerprint_sweep_schedule_failed` that names the cause.
A check that queued a sweep also writes `connected_character_sweep_queued`, which
names the run and its character, for counting sweeps by run (#881). See
[What started the runs](../operations/following-a-search.md#what-started-the-runs).

To follow one search from the press to its run and its completion, see
[Following a search](../operations/following-a-search.md).

A tier search refused for the points reserve is not a refused request: it waits
and is tried again (#853). To list the evidence runs waiting for the hourly
Warcraft Logs allowance, and until when, run this read-only query:

```sql
SELECT runs.id, runs.mode, runs.status, runs.attempt,
       job.state AS job_state, job.start_after,
       job.start_after > now() AS still_waiting
  FROM character_evidence_runs runs
  LEFT JOIN pgboss.job job
    ON job.name = 'collect-character-evidence'
   AND job.id::text = runs.queue_job_id
 WHERE runs.status IN ('queued', 'running', 'retrying')
   AND runs.limitation_code = 'points_budget_low';
```

## Backups

Railway's own volume backups are set by hand in the PostgreSQL service's **Backups** tab. They have been available since the project moved to a paid plan in December 2026; no file in this repository turns them on or shows whether they are on, so look at the tab.

- **Daily** is the schedule to use. A daily backup is kept for 6 days.
- **Cost:** backups are billed at the disk rate, $0.15 a GB a month, and only for data that is no longer in the live volume. The volume held about 0.6 GB on 2026-12-27, so six daily copies cost at most about $0.60 a month.
- **Take a manual backup** before anything that deletes stored data. Manual backups do not expire: delete them when they are no longer needed.
- A restore replaces the whole volume, so everything written since that backup is lost.

### What a lost volume would actually cost

| Table                                                        | Recoverability                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `suppressedCharacters`                                       | **Reconstructible.** Every suppression records its GitHub issue number as the reason, so the list can be rebuilt by re-running `ops:removals add` from the issues and the private operations log. This is what makes [`docs/operations/removals.md`](../operations/removals.md)'s "record the canonical identity, issue reason, environment, command timestamp" step load-bearing rather than merely tidy — it is the off-database copy of a privacy commitment. |
| `snapshots`, `snapshotCharacters`                            | **Irreplaceable.** A fresh search rediscovers the _current_ alt list; nothing rediscovers what it looked like last month. This is the dated history the product promises, and it is the only genuinely unrecoverable data.                                                                                                                                                                                                                                       |
| `accounts`, `accountApiCredentials`                          | **Not regenerable by the service.** Each account would have to register again and re-save its provider keys, and the admin would need provisioning again with `ops:operators provision-admin`; see [`docs/operations/accounts.md`](../operations/accounts.md).                                                                                                                                                                                                   |
| `characters`                                                 | Regenerable by searching again.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `discoveryRuns`, `rateLimitEvents`, `negativeCharacterCache` | Operational and short-lived; regenerable.                                                                                                                                                                                                                                                                                                                                                                                                                        |

The exposure therefore grows with time rather than being constant. Shortly after launch the irreplaceable set is a handful of snapshots and losing it would barely matter; after a year of accumulated history it is the product.

### Taking a manual checkpoint

`pg_dump` has to reach the database from outside Railway, so it needs the public connection string rather than the private `${{Postgres.DATABASE_URL}}` reference — the same constraint, and the same transient-export pattern, as [`docs/operations/removals.md`](../operations/removals.md). Enable the PostgreSQL service's TCP proxy for the environment first.

Running the client in Docker avoids installing a matching client locally, and the image tag must match the server's major version (the service runs `postgres-ssl:18`):

```bash
# First export DATABASE_URL with the block in docs/operations/removals.md.
docker run --rm -e DATABASE_URL postgres:18-alpine \
  pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL" > "slashwho-$(date -u +%Y%m%dT%H%M%SZ).dump"
unset DATABASE_URL
```

Restore with `pg_restore --clean --if-exists --no-owner --no-privileges -d "$DATABASE_URL" <file>`. Store dumps outside this repository: they contain the suppression list, the full character corpus, and account email addresses with encrypted saved keys, and this repository is public. A dump that has never been restored is not a verified backup — restore one into a scratch database before relying on it.

### What this does not cover

Railway's backups live in the same project as the database, so they do not help if the project itself is lost. The manual checkpoint above does. Automating it, for example with a small scheduled service that uploads the dump to object storage, is worth doing once the accumulated history is worth more than that effort.

## Local artifact validation

```bash
docker build -f Dockerfile.web -t slashwho-web:local .
docker build -f Dockerfile.worker -t slashwho-worker:local .
docker run --rm slashwho-web:local node --version
docker run --rm slashwho-worker:local node --version
railway --version
python -c "import pathlib,tomllib; [tomllib.loads(pathlib.Path(p).read_text()) for p in ('railway.web.toml','railway.worker.toml')]"
```

Railway CLI 5.20.0 no longer exposes the former standalone TOML `config validate` command; its `railway config plan` command targets linked-project `.railway/railway.ts` infrastructure instead. Before creating services, compare both TOMLs with Railway's current config-as-code schema/reference and parse them as above. Once the project is linked, deploy each config and inspect the deployment details' resolved build/deploy configuration before enabling autodeploys.
