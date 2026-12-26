# Following a search

How to follow one search from the button press, through its discovery run, to
the poll that told the page it had finished (#885). The logs last about four
days; whether a visitor saw their search finish is kept
[on the run itself](#did-the-visitor-see-it-finish).

## The fields

`runId` is the discovery run's own id, the same value as `runId` on the
worker's `discovery_run`. It is always read back from the stored run. The id in
a poll's URL is the caller's, so a malformed or unknown one is never logged.

On the web service's `http_request` records:

| `endpoint`                | Field         | Meaning                                                 |
| ------------------------- | ------------- | ------------------------------------------------------- |
| `dossier_start`           | `startResult` | What the press came to, below. On every record          |
| `dossier_start`           | `runId`       | The run it started or joined: `job` and `joined` only   |
| `dossier_research_status` | `runId`       | The run the poll read. Absent if it read none           |
| `dossier_research_status` | `jobStatus`   | `queued`, `running`, `retrying`, `complete` or `failed` |

| `startResult` | What happened                                                             |
| ------------- | ------------------------------------------------------------------------- |
| `job`         | It created a run                                                          |
| `joined`      | It joined a run already active for the character. `runJoined` is also set |
| `ready`       | The stored research was fresh, so there is no run                         |
| `refused`     | The request was turned down: bad input, no such character, or a limit     |
| `failed`      | Our fault or a provider's, a thrown error included                        |

`code` on the same record names the refusal or failure.

`jobStatus: "failed"` is a poll that worked (`status` 200) and saw a failed
run. A poll with neither field did not read a run: `status` and `code` say why.
A 404 is a malformed, unknown or suppressed run, and is not a sign of
completion.

`correlationId` differs on every request. A run keeps the one of the press that
created it, so it joins a `job` press to its `discovery_run` but never a
`joined` press or a poll. Use `runId` for those.

## Every search in the current deployment

One row per press, with the first poll that saw the run end:

```bash
railway logs -e test -s web --json -n 5000 --since 24h | node -e '
const rows = [], polls = new Map();
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "http_request") continue;
  const at = Number(r.time);
  if (r.endpoint === "dossier_start" && r.startResult)
    rows.push({ at, result: r.startResult, code: r.code ?? "-", runId: r.runId });
  if (r.endpoint === "dossier_research_status" && r.runId)
    polls.set(r.runId, [...(polls.get(r.runId) ?? []), { at, s: r.jobStatus }]);
}
console.table(rows.sort((a, b) => a.at - b.at).map(({ at, runId, ...row }) => {
  const seen = (polls.get(runId) ?? []).filter((p) => p.at >= at)
    .sort((a, b) => a.at - b.at);
  const end = seen.find((p) => p.s === "complete" || p.s === "failed");
  return { pressed: new Date(at).toISOString(), ...row, runId: runId ?? "-",
    polls: seen.length, ended: end?.s ?? "-",
    seconds: end ? (end.at - at) / 1000 : "-" };
}));'
```

The times come from `time`, the record's own clock in epoch milliseconds, which
Railway returns as a string. Do not use Railway's `timestamp`: it is when the
line was received, and lines arrive in batches, so it can put a poll before its
press. `time` is written when the request ends, so `pressed` is when the press
was answered, and `seconds` runs from that answer to the end of the poll that
saw the run end.

`polls` counts every visitor polling that run after the press, so two visitors
on one run share it. `ended` is `-` where nobody was still polling at the end,
such as a closed page; the run itself may well have finished.

## One run, end to end

Take a `runId` from the table and read both services:

```bash
railway logs -e test -s web --json -n 5000 --since 24h | grep "<runId>"
railway logs -e test -s worker --json -n 5000 --since 24h | grep "<runId>"
```

The worker writes one `discovery_run` per attempt or continuation cycle, so a
run can have several; `outcome` says how each ended.

`railway logs` reads one deployment at a time, the current one unless given a
deployment id, and at most 5,000 lines. Records from before #885 deployed have
none of these fields.

The worker's `discovery_run` names the character it researched, as it always
has. The web records do not.

## Did the visitor see it finish

`discovery_runs` keeps this for as long as the run (#886), with no log needed.

- `completion_seen_at` is when a visitor's page was first told the run had
  finished, complete or failed. Later polls never move it. **Null means no page
  was recorded as seeing it, never that nobody did.** It is null on every run
  from before #886.
- `started_from` is what started the run. It is null on runs from before #886,
  and on runs the bot or the applicant watcher started, which `caller_class`
  reads as `bot`.

| `started_from` | What started the run                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------ |
| `search`       | A visitor's search: the search form, or opening a dossier that still needed its research         |
| `page`         | A page quietly refreshing the stale group it opened. The visitor already had a dossier on screen |
| `connection`   | A character added to a dossier. That page never polls the run, so it is never seen               |
| `sweep`        | A dossier visit that found a connected-character sweep due. Nobody is waiting for it             |

This gives the time from press to seen, and the share never seen, for the
searches of the last 28 days:

```sql
SELECT started_from,
       status::text AS status,
       count(*) AS finished,
       count(completion_seen_at) AS seen,
       count(*) - count(completion_seen_at) AS never_seen,
       round(
         100.0 * (count(*) - count(completion_seen_at)) / count(*), 1
       ) AS never_seen_percent,
       round(
         percentile_cont(0.5) WITHIN GROUP (
           ORDER BY extract(epoch FROM completed_at - created_at)
         )::numeric, 1
       ) AS run_p50_s,
       round(
         percentile_cont(0.5) WITHIN GROUP (
           ORDER BY extract(epoch FROM completion_seen_at - created_at)
         )::numeric, 1
       ) AS seen_p50_s,
       round(
         percentile_cont(0.95) WITHIN GROUP (
           ORDER BY extract(epoch FROM completion_seen_at - created_at)
         )::numeric, 1
       ) AS seen_p95_s
FROM discovery_runs
WHERE started_from IN ('search', 'page')
  AND status IN ('complete', 'failed')
  AND queue_job_id IS NOT NULL
  AND created_at >= now() - interval '28 days'
  AND completed_at < now() - interval '1 hour'
GROUP BY started_from, status
ORDER BY started_from, status;
```

`search` is the row for abandonment; `page` had something to read all along.
The `seen` times cover seen runs only. A run without a `queue_job_id` failed
before its page was given anything to follow, and one that ended in the last
hour may yet be seen from a tab in the background, so both are left out.

What the figures do not say:

- **The press is a little before `created_at`.** The run is created after the
  press has looked the character up on Raider.IO.
- **Seen is told, not drawn.** On completion the page still has to read the
  dossier, and `completion_seen_at` is stamped before that read.
- **A page can show the dossier up to one poll early.** While its run is active
  it also reads the dossier directly, and a visitor who leaves before the next
  poll (2 s, rising to 10 s after 90 s) counts as never seen.
- **A hidden tab does not poll.** It is recorded when the visitor comes back,
  so a long time can be a tab left in the background.
- **A page that did not press can be the first.** Anyone polling the run
  counts, such as a second visitor who joined it or someone sent its `?job=`
  address. A visitor who joins a run the bot or a sweep started marks it seen,
  but the query leaves it out, since `created_at` is not their press.
- **Only a browser on this site counts.** The poll must carry the browser's own
  `Sec-Fetch-Site: same-origin` and no API key. Browsers too old to send it
  (Safari before 16.4) are never recorded.
- **The write is best effort.** It is made after the poll is answered, and one
  that fails logs `search_completion_seen_failed` and is tried again only if
  that run is polled again.
