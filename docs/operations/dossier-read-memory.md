# Memory per dossier read

How to read what a dossier read does to the web process's memory, and what
heap limit each service runs under (#880). Everything here only reads logs.

## The fields

All are bytes, and numbers only. A figure that could not be read is left off
the record, never written as 0.

On the web's `http_request` records with `endpoint: "dossier"`:

| Field                | Meaning                                                             |
| -------------------- | ------------------------------------------------------------------- |
| `heapUsedStartBytes` | The used heap when the request started                              |
| `heapUsedPeakBytes`  | The highest used heap seen at its start, every 20 ms and at its end |
| `rssPeakGrowthBytes` | How far it raised the most RSS the process has ever held            |

On the web's `process_stats` (once a minute) and the worker's `worker_process`
(every five minutes, and once per discovery cycle):

| Field            | Meaning                                                  |
| ---------------- | -------------------------------------------------------- |
| `rssPeakBytes`   | The most RSS the process has ever held, since it started |
| `heapLimitBytes` | The main thread's heap limit                             |

Four things to know before reading them:

- **They describe the process, not the request.** `overlappingRequests` is the
  peak number of other requests in flight, of any kind. At 0 the figures belong
  to that read and any background work. Above 0 they are an upper bound: never
  add them up.
- **`heapUsedPeakBytes` is a lower bound.** Assembling a dossier blocks the 20 ms
  timer, so the true peak may be higher. It also counts garbage not yet
  collected, so it is not what the read needs.
- **`rssPeakGrowthBytes` of 0 means no new high**, not that no memory was used.
  Only the first large reads after a deploy tend to raise it.
- **`rssPeakBytes` never falls** until the process restarts. `rssBytes` beside it
  is the memory now, which is what Railway bills.

## Is the limit in effect, and how close are we?

One row per service:

```bash
for service in web worker; do
  railway logs -e test -s "$service" --json -n 5000 --since 24h | node -e '
const mb = (bytes) => Math.round(bytes / 1048576), rows = [];
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (["process_stats", "worker_process"].includes(r.event) && r.heapLimitBytes)
    rows.push(r);
}
const max = (field) => mb(Math.max(...rows.map((r) => Number(r[field] ?? 0))));
console.log(process.argv[1], rows.length === 0 ? "no records" : {
  records: rows.length, inDiscoveryCycles: rows.filter((r) => r.runId).length,
  heapLimitMB: max("heapLimitBytes"), rssPeakMB: max("rssPeakBytes"),
  highestRssMB: max("rssBytes"), highestHeapMB: max("heapUsedBytes"),
  highestExternalMB: max("externalBytes") });' "$service"
done
```

`heapLimitMB` should be about 1,072: the 1,024 set in the images plus the space
Node keeps for new objects. For the worker, run it again after a discovery run,
when `inDiscoveryCycles` is above 0: that is when it uses the most. Raise the
limit if `highestHeapMB` passes about 700.

## What did each read do?

One row per successful read, largest response first:

```bash
railway logs -e test -s web --json -n 5000 --since 24h | node -e '
const mb = (bytes) => bytes === undefined ? "-" : Math.round(bytes / 1048576);
const rows = [];
for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (r.event !== "http_request" || r.endpoint !== "dossier") continue;
  if (Number(r.status) !== 200 || r.heapUsedStartBytes === undefined) continue;
  rows.push(r);
}
rows.sort((a, b) => b.responseBytes - a.responseBytes);
for (const alone of [true, false]) {
  console.log(alone ? "Alone in the process:" : "Overlapped (upper bounds):");
  console.table(rows.filter((r) => (Number(r.overlappingRequests) === 0) === alone)
    .map((r) => ({ kind: r.readKind, overlapping: r.overlappingRequests,
      responseKB: Math.round(r.responseBytes / 1024), kills: r.assembledKills,
      wipes: r.assembledWipes, heapStartMB: mb(r.heapUsedStartBytes),
      heapPeakMB: mb(r.heapUsedPeakBytes), rssGrowthMB: mb(r.rssPeakGrowthBytes) })));
}'
```

`railway logs` reads the current deployment unless given a deployment id, and at
most 5,000 lines.

Since #827 a dossier read loads one wipe for each boss, night and report, not
every pull, so `wipes` and `responseKB` are not comparable with rows logged
before it. Kill reports, rosters and wiped nights are read when an evidence panel
opens, logged as `endpoint: "dossier_boss_evidence"`. A panel that finds its
dossier out of date reads the dossier again, logged with the read trigger
`stale-detail`.

## What was measured for #880

The live figures are from test on 2026-12-24, before 13:35 UTC and so before
PostgreSQL there was compacted and capped at 1 GB at 13:37. The rest is a local
benchmark: the real read path in `node:22.15.0-alpine`, on invented rows at the
size of the largest read logged (14 characters, 3,542 kills, 15,134 wipes). Its
response was 1.85 MB against 3.28 MB live, so real reads may use somewhat more.

- Live web, 2,265 minutes: RSS median 136 MB, highest 166 MB; used heap never
  above 79 MB in a minutely sample.
- Live worker, 408 records: RSS median 145 MB, highest 445 MB; used heap never
  above 76 MB. There is no worker benchmark, so its limit rests on these alone.
- One large read allocates about 200 MB and holds about 20 MB. The rest is
  garbage, which is why a lower limit holds RSS down.

| Heap limit      | Large reads at once | Peak RSS           |
| --------------- | ------------------- | ------------------ |
| default (4,144) | 10                  | 984 MB             |
| 1,024           | 10                  | 512 MB             |
| 512             | 10                  | 451 MB             |
| 1,024           | 40                  | 1,086 MB           |
| 512             | 40                  | crashed, heap full |

About 30 s after the load stopped, RSS was back to about 85 MB at both the
default and 1,024.
