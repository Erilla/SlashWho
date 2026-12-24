# Following a search

How to follow one search from the button press, through its discovery run, to
the poll that told the page it had finished (#885). Everything here only reads
logs.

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
