# Load kill rosters, reports and wipes on demand (#827)

Approved on #1003. Base: `35b0cad2`.

A dossier read keeps what the page shows before a panel is opened, plus what the
character filter needs. Opening a boss's evidence panel fetches the rest for that
boss, from the same published evidence.

Applied by script to the `/demo` capture (ryii, 762 kills, 799 folded wipes, no
rosters), the new shape is 0.78 MB against 1.70 MB, or 54 KB against 119 KB
gzipped. The largest boss's reports and wipes would be 18 KB, the median 4.5 KB.
ryun also has rosters, so its saving should be larger; that is not measured.

## 1. What leaves the dossier read

| Field                                   | Main read                               | Boss detail read |
| --------------------------------------- | --------------------------------------- | ---------------- |
| `firstKill` (kill boss)                 | removed; it repeats the last first kill | -                |
| `firstKills[]`                          | kept, now required                      | -                |
| kill time, guild, rank, `reportUrl`     | kept                                    | -                |
| kill `characters`, `parses`             | kept                                    | -                |
| kill `reportUrls`                       | removed; it repeats `reports`           | -                |
| kill `reports`                          | removed                                 | yes              |
| kill `roster`                           | becomes `hasRoster: true` where one was | yes              |
| `wipe` (wipe boss headline)             | kept                                    | -                |
| `wipes`                                 | becomes `latestWipes`                   | yes, folded      |
| `publishedVersion`, new, on the dossier | added                                   | echoed           |

This includes #826: both of its duplicates sit in the schema this changes, so
doing it separately would change the same contract and fixtures twice. It is its
own commit.

`latestWipes` holds, for each character on the boss, the newest folded wipe they
were in, with only its time, `reportUrl` and characters. For any set of visible
characters, the newest wipe that includes one of them is always in that list, so
the filter leads with the same wipe as today.

Every consumer:

- **Character filter** (`character-visibility.ts`): needs kill times, characters,
  parses and `latestWipes`. All stay. A property test compares old and new results
  for every visible subset of random dossiers.
- **Headline first kill** (`dossier-raid-list.tsx`): the earliest of `firstKills`,
  through one shared helper.
- **Section navigation**: asks whether any kill has a report. `reportUrl` is null
  only when the kill has no report at all, so it already is the has-report flag. A
  test pins that.
- **Wipes**: the collapsed card uses `wipe` or `latestWipes`. Everything else is
  inside the panel.
- **Killed-with marks**: use a roster only to ask whether it can be shown. The
  server keeps that answer without loading the raiders.
- **`/demo`**: must work without the API. The capture file becomes the dossier plus
  its details, and the page reads details from there. The existing file is
  converted by script, with no live read. The capture script then fetches each
  boss's detail and starts again if the version moves.
- **Bot API**: uses `firstKill` and `wipe` only. It moves to the helper; its
  response and ETag inputs do not change. A test compares them.
- **Stored-only read**: gets the same smaller load as the page.

The schema is strict, so a tab left open across the deploy shows "unexpected
response" on its next full read until it is reloaded.

## 2. Naming a published version

`publishedVersion` is opaque to the client. The server builds it from a hash of the
characters shown, in order, each with its aliases and its `snapshotRunId`, plus a
format constant. That is the run the kills, wipes and first kills are loaded from.
It is not `run.id`: a tier search publishes a new snapshot and leaves `run` alone. It also says whether the view was
the root-only one. It contains no readable name or run ID.

`GET /api/dossiers/{region}/{realm}/{name}/raids/{raidId}/bosses/{bossId}?version=V`

1. Resolve the characters exactly as the main read does. Where that read would
   refuse, so does this one.
2. Select each character's newest published run and compute the version.
3. If it is not `V`, or `V` is missing or malformed, answer 409
   `dossier_version_stale` with no evidence in it.
4. Otherwise load that boss's rows **by those `snapshotRunId`s**, and build the boss with the
   same `buildApplicantDossier` code as the main read.

Kill, wipe and first-kill rows are committed with their run and are not changed
afterwards, except for world ranks, which only the main read sends. So a
publication that lands between steps 2 and 4 cannot mix in, and a partial snapshot
is never selected. The prune leaves a replaced run alone for 24 hours.

Rosters are the one exception. They are stored per Raider.IO encounter, not per
run, and are read with today's suppressions and guild privacy. A roster hidden
since the page loaded must come back hidden, so the version does not cover it.

The detail lists its kills in the summary's order with each kill's time and
`reportUrl`. The client attaches them only if they all match, and treats a mismatch
as stale. A raid or boss that is not in the dossier gets a 404.

The read makes no provider call, reserves no collection, and gets no credentials.

## 3. What the page shows

Kill rows (date, guild, rank, characters, parses) come from the summary, so they
appear at once. Reports, wipes and rosters follow.

- **Loading**: "Loading reports…" in the Reports cell, and the same for wipes and
  inside "View roster". Never "No public logs found", which is only shown once a
  loaded detail has no reports.
- **Failed**: "Reports, wipes and roster could not be loaded." with a "Try again"
  button. The kill's own `reportUrl` link still shows, marked as possibly not the
  only report. A 429 says when to try again.
- **Evidence updates while a panel is open**: the panel stays open and moves to the
  new version whole. Old detail is dropped, never drawn beside new rows, and the
  new detail is fetched. An open "View roster" stays open.
- **Stale answer (409)**: "This evidence has been updated. Loading the latest…",
  and the page re-reads the dossier. All open panels share one re-read. If the next
  detail is also stale, or the re-read fails, it stops and shows the failed state,
  so it cannot loop.

Details are kept by boss for the dossier read they were loaded beside, so closing
and reopening a panel, or changing the filter, fetches nothing. The next full read
drops them, even at the same version, because the version does not cover rosters: a
raider suppressed since must leave the page. Open panels fetch again at once. At the
same version their reports and wipes stay on screen meanwhile; their rosters do not.
Requests in flight for an older read are cancelled.

The state is passed so that only the affected boss renders again (#831).

## 4. Rate limit, logs and caching

- Uses the existing public-read limit (`PUBLIC_READS_PER_MINUTE`, 300 a minute per
  caller, shared with the other public reads). One panel is one request.
- `http_request` with `endpoint: "dossier_boss_evidence"` and only fields already
  allowed: status, refusal `code`, `limiter`, timings, `responseBytes` and the
  `assembled*` counts. No raid, boss, version, name or URL.
- The re-read after a stale answer sends a new read trigger, `stale-detail`, so its
  cost can be counted.
- `Cache-Control: no-store` on every answer, refusals included.

## 5. What the server stops loading

Leaving the fields out of the response alone would save validation and
serialising, but not the rows. So the main read's queries change too:

- **Rosters**: no raider rows. One query asks, per encounter, whether anyone can be
  shown.
- **Wipes**: PostgreSQL returns each character's newest pull per boss, UTC night and
  report, instead of every pull. This is the largest part: #880 measured that
  with no wipes at all, a read's allocation fell from about 200 MB to 98 MB.
- **Kills**: still loaded. Guild history, parses and event grouping need them all.
  Only the uploader column goes.

Collection, publication and other callers of the full load keep it unchanged.
`assembledWipes` in the logs will drop, because it counts loaded rows.

The detail read first lists the runs' distinct raid and boss names, places them with
the same catalogue code as the main read, then loads only the matching rows.
Filtering on stored boss IDs in SQL could miss a kill the catalogue would place.

No migration is planned: every query filters by run ID, which is indexed.

**One known difference.** It needs a kill boss whose killers are all hidden by the
filter, and a kill from another report landing between two pulls of the same report
on the same night. The collapsed card could then list slightly different characters
if a second report of that night overlaps. The boss's state and the night shown do
not change, which a test pins. The opened panel is exact.

## 6. Tests

- Version: changes with any shown character's publication, membership or order; not
  with ranks or a failed run. A tier search that publishes between the two reads makes
  the detail stale. A publication between selection and load does not mix.
- Route: current, stale, missing and malformed version, unknown boss, rate limited,
  `no-store`, and logged fields.
- PostgreSQL: the smaller load gives the same summary as the full one, and summary
  plus detail equals today's boss, including `0`, `unavailable` and `not_applicable`
  parses, a kill with no report, and private and suppressed rosters.
- Page: loading, failure and retry, 429, stale then recovered, stale twice, an
  update with the panel and roster open, and a roster hidden between two reads of the
  same version.
- Before and after on a large invented dossier: body size, heap, and time for the
  server and for client parsing and validation. Also the detail read's own time,
  query count and size.

Commits: #826's duplicates; the version; the smaller load; the detail read; the page;
`/demo` and docs.

## Decided on #1003

1. #826 is included, as its own commit.
2. Any version that is not current is refused.
3. On an update, an open panel shows "loading" rather than old evidence.
   One exception since #1058: a kill's report menu that is open keeps its links
   until the new ones are read, or the read fails.
4. The known difference in section 5 is accepted.
