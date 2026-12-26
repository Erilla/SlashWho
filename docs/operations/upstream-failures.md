# Upstream failures

Why a request to Blizzard, Warcraft Logs or Raider.IO failed, from the logs
alone (#895). Every value here is from a closed set authored in source. No
URL, message, body, token or character name is ever on one of these records.

## The `upstream_failure` line

Written at `warn` by the worker and the web service:

| Field                      | Meaning                                                                |
| -------------------------- | ---------------------------------------------------------------------- |
| `provider`                 | `blizzard`, `warcraftlogs` or `raiderio`                               |
| `callKind`                 | The kind of request: `token`, `achievements`, `recent_reports`, ...    |
| `failureKind`              | See below                                                              |
| `status`                   | The HTTP status, where the answer's status was the failure             |
| `graphqlCode`              | `complexity`, `validation`, `internal`, `unauthorized` or `other`      |
| `keySource`                | `own` for the service's credentials, `visitor` for a visitor's         |
| `runId` or `correlationId` | The run or request it happened in, to join to its own record           |
| `suppressed`               | Outside any run or request only: repeats not logged since the last one |

| `failureKind`      | What happened                                                        |
| ------------------ | -------------------------------------------------------------------- |
| `network`          | No answer, or a body that broke off part-way                         |
| `timeout`          | The request's own deadline ended it                                  |
| `auth_rejected`    | Our key or token was refused. Look at `callKind`: `token` is the key |
| `http_status`      | Any other failing status                                             |
| `malformed_body`   | A complete answer that was not JSON, such as a truncated body        |
| `unexpected_shape` | JSON, but not the shape we read                                      |
| `graphql_error`    | A Warcraft Logs error envelope                                       |

A visitor's own key being refused is written at `info`: it is theirs to fix.

Not reported, because it is not a failure or is reported elsewhere:

- a request its caller gave up on, including one ended by the caller's own
  deadline;
- a 404, a missing or private Warcraft Logs report or character, a private
  Raider.IO profile, and Raider.IO's "Could not find requested guild". A 404
  from a Raider.IO guild endpoint is reported: those say "not found" with a
  400;
- throttling: a 429, or an answer with `Retry-After`, is an
  `upstream_throttle` and counts as `...Throttles`;
- the first refusal of a kept token by Warcraft Logs or Blizzard, which is
  retried with a fresh one. A second refusal is reported;
- a Warcraft Logs answer that is valid JSON but that our decoders cannot read.
  `limitationCode` and `limitationQuery` on `evidence_job` cover it.

An outage can fail hundreds of requests in one run, so a run or request writes
each distinct combination of the fields above once, and at most 20 lines.
Outside any run or request each combination is written once a minute. **Count
failures from the totals below, never from the lines.**

## The totals

`evidence_job`, `discovery_run` and `http_request` carry, per provider
(`blizzard`, `warcraftLogs`, `raiderIo`), only when not zero:

- `...FailedCalls`: failed requests, every kind;
- `...FailedNetworkCalls`, `...FailedAuthCalls`, `...FailedHttpCalls`,
  `...FailedMalformedCalls`, `...FailedShapeCalls` and
  `warcraftLogsFailedGraphqlCalls`: the same by kind;
- `raiderIoTimeoutCalls`: Raider.IO's timeouts.

They count physical requests, so:

- A failed count is not a failed run. A sweep retries a transient Blizzard
  read once (#798); both attempts count, and the run can still complete.
- One failed token request counts once in each run or request that was waiting
  on it, however many of its reads were.
- `blizzardTimeoutCalls` and `warcraftLogsTimeoutCalls` are older (#893) and
  count differently: once for **each read** waiting on a token request that
  timed out, and once for a character-ID lookup that ran out of its own time.
  Either can therefore exceed `...FailedCalls`. For timed-out requests alone,
  take `...FailedCalls` less the kinds above.
- `raiderIoRankingsFailures` counts failed **lookups**, two requests each, so
  it does not equal `raiderIoFailedCalls`. See
  [evidence run cost](evidence-run-cost.md).

## Reading them

`railway logs` serves one deployment at a time and at most 5,000 lines:

```bash
railway logs <deployment-id> -s worker -e test --json -n 5000 --filter "upstream_failure"
railway logs <deployment-id> -s web -e test --json -n 5000 --filter "upstream_failure"
```

For the totals, filter on `FailedCalls` instead. No line means no failure of
the kinds above, so check that the deployment also has `evidence_job` or
`http_request` records in the window before reading silence as health.

## Visitors' OAuth tokens

A request that uses a visitor's own Blizzard or Warcraft Logs key (#857) adds
two counts to its `http_request` record, each absent when zero:

- `visitorTokenExchanges`: token exchanges this request started;
- `visitorTokenReuses`: times it was given a token without starting an
  exchange, from the cache or from an exchange already in flight.

A dossier read asks Blizzard only about characters with no stored Cutting Edge
result, and is given a token for each. With none to ask about, both counts are
absent, which says nothing about the cache. Otherwise the first request shows
one exchange, and a reuse for each further read. The cache is working when a later request
within the hour, on the same process, shows reuses and no exchange. Dossier
reads use only Blizzard's token and `warcraft_logs_character` only Warcraft
Logs', so the endpoint tells them apart.

When requests share one exchange and it fails, each request still waiting
reports its own `upstream_failure`. A throttled exchange is one response, so it
is one `upstream_throttle`, counted on the request that started the exchange.

## A refused Blizzard token

When Blizzard answers a read with a 401, the client drops that token, gets a
new one and sends the read once more (#1023). The retry waits for the request
limiter, and a sweep's retry is charged to its reservation. This holds for the
service's own clients and for a visitor's.

Each client replaces a refused token at most once a minute, and calls refused
together share the replacement. So while a key stays refused, each process
makes at most one token request a minute for it:

- `auth_rejected` with `callKind: token` means the key itself was refused, as
  after a secret was rotated. Reads fail without being sent until the next
  attempt.
- `auth_rejected` with any other `callKind` means Blizzard issued a token and
  then refused it.

Either way the client recovers by itself within a minute of the key working
again. A key refused with a 401 before the client has any token, or once its
token has expired, is held to the same minute; Warcraft Logs' token requests
share that rule.
