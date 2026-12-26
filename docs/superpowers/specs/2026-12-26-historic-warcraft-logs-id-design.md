# Collect a former character's logs by Warcraft Logs ID (#784)

Status: **Draft. Plan only: no code until this is approved.** Part 1 is done
(#1055). Revised on 2026-12-26 with its findings.

Checked against `main` at `ab348a4`. Every name, realm and ID here is invented:
the character is now `Nowen` on `testwood` (ID 2002), and was `Прежний` on
`testovy-les` (ID 1001).

Labels: **[code]** read in the code, **[tested]** run locally on made-up data,
**[measured]** checked on Warcraft Logs by the Manager in #1055, **[issue]**
recorded in #784, **[inferred]**, and **[live check]** for what nobody has
confirmed.

## Summary

**Do not build the pasted ID yet.** Fix one small gap, run two checks, and build
it only if they show something is still missing.

- **Part 1 is live.** Realms are now matched by Warcraft Logs' own spellings. An
  old report that ranks the character is now credited to the current one, and is
  still found on the next full read. A recovery done by hand should therefore
  last, so the pasted ID is worth less than when this plan was first written.
- **A gap remains, and needs no ID from anyone.** A kill credited through a
  former name gets no parses. Ranking rows for a renamed player carry the _old_
  ID and name, and we look for the current name. The report that proves the kill
  already gives us the old ID, so this is a small fix of its own.
- **What only a pasted ID can add** is the old profile's own report list. It
  matters only if that list holds kills that ordinary runs and tier searches
  cannot reach. Nobody has measured that.

**Recommendation**

1. Fix the missing parses now (Part 2).
2. Run checks 1 and 2 on the reported character. **Either can stop the work:** if
   Warcraft Logs does not link the two profiles, or nothing is missing, build
   nothing more and close the issue after Part 2.
3. If kills are missing, but only for this one character, recover them by hand
   once more. Build the ID path (Parts 3 and 4) when a second character needs it.

If it is built, the main rule stands: a pasted ID is accepted only when
**Warcraft Logs itself links the two profiles**.

## Decisions for the owner

| #   | Decision                                                       | Recommendation                                                                    |
| --- | -------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1   | Fix the missing parses now, as their own pull request?         | Yes. It helps every renamed character and does not depend on the rest             |
| 2   | What would justify building the pasted ID?                     | Checks 1 and 2 both pass, and more than one character needs it. Otherwise, do not |
| 3   | If it is built, accept an ID that Warcraft Logs does not link? | No. Refuse it and store nothing. Adding a former name by hand stays as it is      |

Settled: realm matching went first, and is done. Two smaller choices are now
simply part of the design: no special label on the page, and no localised
Warcraft Logs hosts.

## What is known now

**After Part 1 [code] [measured].**

- A report is credited to the current character when its `rankedCharacters` has
  one entry whose `canonicalID` is the current ID. The entry's own name and realm
  then pick the player. Stored reports are re-read this way on every full run.
- Log names drop the spaces, in English too, and match `normalizedName` exactly.
  Parse rows carry the realm's full name.
- The extra fields cost about 0.2 points for each report read with
  `rankedCharacters`.

**Still true [code].** A former name is stored as a name and realm only. If
Warcraft Logs answers null for it, its history cannot be read, and the
character's runs stay partial as `not_found`.

**Now existing behaviour (#1054) [code].** A removed name is not accepted as a
former name, collected or shown. Adding and removing former names uses the
connection-change allowance.

## The old ID on parse rows

**The observation [measured].** Four parse rows of renamed players each carried
the old `id`, not the `canonicalID`.

| It shows                                                        | It does not show                                                                                      |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A parse row can name a player by an ID that is no longer theirs | That every rename or transfer makes a new ID. #423 found two names that answer with one ID            |
| Requiring the current ID on a parse row would reject such rows  | That two IDs are one person. A row gives an old ID and says nothing about who holds it now            |
| The old ID is still in use inside Warcraft Logs                 | That `character(id:)` links it to the current profile, or that its report list holds anything we lack |

**What follows for matching**

| Where                       | What it names a player by             | Match on                                                         |
| --------------------------- | ------------------------------------- | ---------------------------------------------------------------- |
| Report's `rankedCharacters` | Old ID, `canonicalID`, name and realm | `canonicalID` for the current character. No change               |
| Players in the log          | Name and realm, no ID at all          | The name and realm of that night. No change                      |
| Parse rows                  | Old ID, name and realm of that night  | The pair the same report gives, not the current name. **Part 2** |

So the finding does not change which ID a _kill_ is matched on. It does not make
the pasted ID more useful either: the report already pairs both IDs, and that
pairing is better proof than a visitor's link.

**The gap [tested].** One report ranks ID 1001 with `canonicalID` 2002. The kill
is credited to `Nowen`. Its parses are then looked for under `Nowen`: 0 rows
found, no error, and the fight is recorded as read. Under the old name the same
answer gives all 3 rows.

## Part 2: parses for kills credited through a former name

**Ask the report for the pairing, once, when the parse answer shows it is
needed.** That answer already lists the report's players. If it has ranking rows
for the fights we asked about, but the current name is not among the players,
send one more request for the same report:
`rankedCharacters { id canonicalID name server }`.

A parse row is the character's if the report has exactly one entry whose
`canonicalID` is the current ID, and the row's ID, name and realm all match that
entry.

This works the same in the run that finds the kill and in a parse-only run. No
run has to remember which kills came through a former name.

- **Cost.** One request, about 1 point **[inferred]**, only for such a report. An
  unrenamed character is always among the players, so nothing changes for it. The
  request counts against the parse cap.
- **What stops a repeat.** Once the second request is answered, the fight is
  recorded as read, whether or not a pairing was found. A settled fight is then
  not asked again. A kill that has not settled is asked again on every run, as
  now.
- **If the second request is not answered,** the existing rules decide. An outage
  or throttle leaves the fight unread and retries later. A private or missing
  report is not retried.
- **If the parse cap runs out between the two requests,** the fight stays unread
  under `parse_request_cap`. That cannot loop: each report's two requests run one
  after the other, so with the shipped cap of 24, and four reports read at once,
  every such run finishes some reports and the next has fewer.
- **If the current profile did not resolve in this run,** nothing can be paired. A
  temporary failure leaves the fight unread and retries. A profile Warcraft Logs
  does not have settles it as read, as today.
- The row needs no further check against `character(id:)`: the report has already
  tied its ID to the current profile. Other rows keep that check.
- No migration, no setting, and nothing about a name is stored. Fights already
  recorded as read are not asked again without `ops:rebuild`, as in Part 1.

**Considered instead:**

- **Keep the pairing from the run that found the kill.** A parse-only run reads no
  such report, so it could only leave the fight unread, and would meet it again
  each time.
- **Ask for `rankedCharacters` in the parse request itself.** About 0.25 points
  and no second request, but only if we know beforehand which reports need it. A
  parse-only run does not, without storing a mark on each kill.

Tests:

- the case above gains its 3 rows, in a full run and in a parse-only run;
- **a second parse-only run does not ask for the same settled report again,**
  whether or not the first found a pairing;
- an outage on the second request leaves the fight unread, and the next run gets
  the parses;
- a cap too small for every report still finishes some in each run, until none are
  left;
- a namesake on another realm, a row with the right name and another ID, and a
  report with two matching entries all gain nothing;
- an unrenamed character makes exactly the same requests as before.

## Is the pasted ID still worth building?

Without it, an old kill can now be found in these ways:

| Way                                             | Needs                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| Full run: search the guild's reports that night | Raider.IO lists the kill, and the report ranks the character       |
| Tier search: ranked walk                        | The current profile carries the old ranks **[live check]**         |
| Tier search: the guild's attendance             | The guild is known, and the former name is on the character        |
| A recovery by hand                              | An operator. It should now last, if the report ranks the character |

Only the old profile's own list needs none of these. It has limits too: five pages
of ten reports, newest first, whatever they hold.

**Build it if** the old list holds at least one boss kill, in current content,
that the dossier lacks after a full run and the tier searches; Warcraft Logs links
the profiles; and more than one character is affected.

**Do not build it if** any of those is false. Doing nothing after Part 2 is a real
option, and the likely one if check 2 finds nothing. It costs an operator's time
in a rare case. Building costs two pull requests, a migration, a form and a rule
about identity to maintain.

## Live checks before any more ID work

For the Manager, on `test`, with the worker's Warcraft Logs credentials. Checks 1
to 3 only read. Record counts and yes or no, never a name, ID or link. Part 2 does
not wait for them.

**First,** let the character finish a full run with Part 1 live, and press the
tier search for each older raid the dossier offers. These use the normal controls
and do store evidence. Without them, check 2 counts what simply has not been
looked for yet.

### Checks 1 and 2: are they linked, and is anything missing?

Both come from one script. It prints only counts and yes or no, and stores
nothing. It was run here against made-up answers. It costs about 1 point for check
1 and at most about 110 for check 2 **[inferred]**, so use a quiet hour.

1. Save the dossier's fight links to `stored.txt`:

   ```bash
   psql "$DATABASE_URL" -At -v region=… -v realm=… -v name=… -f stored.sql > stored.txt
   ```

   ```sql
   SELECT DISTINCT kill.fight_url
   FROM character_mythic_kills kill
   WHERE kill.evidence_run_id = (
     SELECT id
     FROM character_evidence_runs
     WHERE region = :'region' AND realm_slug = :'realm'
       AND normalized_name = :'name'
       AND status IN ('complete', 'partial')
     ORDER BY completed_at DESC, id DESC
     LIMIT 1
   );
   ```

2. Save this as `check-784.mts` in the root of a checkout of `main`. Do not commit
   it.

   ```ts
   import { readFileSync } from "node:fs";
   import {
     currentContentEligibilityByRaidId,
     lookupRaidForEvidence
   } from "./packages/domain/src/index";
   import { createWarcraftLogsClient } from "./packages/warcraftlogs/src/index";

   const { ID, REGION, REALM, NAME, STORED } = process.env;
   const clientId = process.env.WARCRAFT_LOGS_CLIENT_ID!;
   const clientSecret = process.env.WARCRAFT_LOGS_CLIENT_SECRET!;
   const site = "https://www.warcraftlogs.com";
   const post = async (
     path: string,
     auth: string,
     type: string,
     body: string
   ) =>
     (
       await fetch(site + path, {
         method: "POST",
         headers: { authorization: auth, "content-type": type },
         body
       })
     ).json();
   const token = await post(
     "/oauth/token",
     `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
     "application/x-www-form-urlencoded",
     "grant_type=client_credentials"
   );
   const fields = "id canonicalID name server { slug region { slug } }";
   const link = await post(
     "/api/v2/client",
     `Bearer ${token.access_token}`,
     "application/json",
     JSON.stringify({
       query: `query ($id: Int!, $name: String!, $realm: String!, $region: String!) {
         characterData {
           old: character(id: $id) { ${fields} }
           now: character(name: $name, serverSlug: $realm, serverRegion: $region) { ${fields} }
         }
       }`,
       variables: { id: Number(ID), name: NAME, realm: REALM, region: REGION }
     })
   );
   const { old, now } = link.data?.characterData ?? {};
   console.log("1. link", {
     errors: link.errors?.length ?? 0,
     bothResolve: Boolean(old && now),
     idsDiffer: old?.id !== now?.id,
     oldPointsAtItself: old?.canonicalID === old?.id,
     sameCanonical: Boolean(old) && old?.canonicalID === now?.canonicalID
   });

   const requests: Record<string, number> = {};
   const wcl = createWarcraftLogsClient({ fetch, clientId, clientSecret });
   const former = await wcl.resolveCharacterById(Number(ID));
   if (former.kind !== "identity") throw new Error(former.code);
   const before = await wcl.getRateLimit();
   const read = await wcl.getFirstKillReports(former.key, {
     characterId: Number(ID),
     requestCap: 6,
     parseRequestCap: 1,
     plan: {
       tierZones: () => ({ zones: [], unreached: [] }),
       parseGroups: () => ({
         groups: [],
         raidIds: new Map(),
         fightUrls: new Map()
       })
     },
     onRequest: ({ query }) => {
       requests[query] = (requests[query] ?? 0) + 1;
     }
   });
   const after = await wcl.getRateLimit();
   const kills = read.kind === "evidence" ? read.kills : [];
   const stored = new Set(readFileSync(STORED!, "utf8").split(/\s+/));
   const missing = kills.filter((kill) => !stored.has(kill.fightUrl));
   const shown = missing.filter((kill) => {
     const raid = lookupRaidForEvidence(kill);
     return (
       raid && currentContentEligibilityByRaidId(kill.killedAt, raid.raidId)
     );
   });
   console.log("2. history", {
     limitation: read.kind === "evidence" ? read.limitation?.code : read.code,
     kills: kills.length,
     missing: missing.length,
     missingInCurrentContent: shown.length,
     missingBosses: new Set(
       shown.map((kill) => `${kill.raidId}/${kill.bossId}`)
     ).size,
     points:
       before.kind === "rate_limit" && after.kind === "rate_limit"
         ? after.pointsSpentThisHour - before.pointsSpentThisHour
         : null,
     requests
   });
   ```

3. Run it, then delete both files:

   ```bash
   ID=<old id> REGION=… REALM=… NAME=… STORED=stored.txt corepack pnpm exec tsx check-784.mts
   ```

| Check 1 prints                                       | Meaning                                                                                                                 |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `sameCanonical: true` and `idsDiffer: true`          | The proof works. Go on to check 2                                                                                       |
| `oldPointsAtItself: true` and `sameCanonical: false` | Warcraft Logs does not link them here. **Stop:** a pasted ID could not be proved                                        |
| `idsDiffer: false`                                   | It is the current profile. **Stop:** there is no separate history                                                       |
| `errors` above 0                                     | The field is not served this way. **Stop:** proof would have to come from a report's pairing, which Part 2 already uses |
| `bothResolve: false`                                 | One profile cannot be read, so nothing is proved. **Stop** unless it is temporary                                       |

| Check 2 prints                                    | Meaning                                                                          |
| ------------------------------------------------- | -------------------------------------------------------------------------------- |
| `missingInCurrentContent: 0`, and no `limitation` | **Stop.** The pasted ID adds nothing here                                        |
| `missingInCurrentContent: 0`, and `history_limit` | **Stop.** Older reports may exist, but reading by ID cannot reach them either    |
| `missingInCurrentContent` above 0                 | A real gap. `missingBosses` says how many boss kills it covers. Go on to check 3 |
| Any other `limitation`                            | The read did not finish. Run it again later                                      |

### Check 3: how many characters need it?

```sql
SELECT count(*) AS former_names,
       count(DISTINCT alias.character_id) AS characters,
       count(latest.id) AS since_read,
       count(latest.id) FILTER (WHERE NOT latest.answered) AS never_answered,
       count(latest.id) FILTER (
         WHERE NOT latest.answered AND latest.limitation_code = 'not_found'
       ) AS not_found
FROM character_historic_aliases alias
JOIN characters owner ON owner.id = alias.character_id
LEFT JOIN LATERAL (
  SELECT run.id,
         run.limitation_code,
         EXISTS (
           SELECT 1
           FROM jsonb_array_elements(run.historic_alias_progress) item
           WHERE item #>> '{key,region}' = alias.region
             AND item #>> '{key,realm}' = alias.realm_slug
             AND item #>> '{key,name}' = alias.normalized_name
         ) AS answered
  FROM character_evidence_runs run
  WHERE run.region = owner.region
    AND run.realm_slug = owner.realm_slug
    AND run.normalized_name = owner.normalized_name
    AND run.status IN ('complete', 'partial')
    AND run.mode = 'full'
    AND NOT run.light_refresh
    AND jsonb_typeof(run.historic_alias_progress) = 'array'
    AND run.created_at >= alias.created_at
  ORDER BY run.completed_at DESC, run.id DESC
  LIMIT 1
) latest ON true;
```

Tested on a freshly migrated database with made-up rows.

- `not_found` of 0 or 1: only the reported case. Recover it by hand, and wait.
- 2 or more: more people are stuck, which supports building. Repeat check 1 for
  one of them, if its old ID is known.
- `never_answered` can include a name still waiting for its turn, so judge by
  `not_found`. Nobody who gave up without adding a name is counted.

### Check 4: only before Part 4

Open `/api/warcraft-logs/characters/<id>` on `test` for an ID that does not exist
and, if one is known, for a private profile. A 404 means the planned message is
right. Anything else changes a message, not the design.

## Parts 3 and 4: the pasted ID, if it is built

### Proof

One request asks for both profiles, the pasted one by ID and the current one by
name, with `id`, `canonicalID`, name and server. They are linked when:

- both resolve, and the current one answers with the name and realm we asked for;
- their `canonicalID`s are equal, and their `id`s differ;
- both are in the same region.

Names, achievements, class, guild and shared reports never prove a link. A
former name added by hand stays what it is today, a reviewer's declaration. An
alias with an ID also records that Warcraft Logs linked the two when it was
added. The first kind never turns into the second by itself. An unlinked ID is
refused, and is not turned into a name.

### Input and messages

The former-name dialog gets one more field, for a link. It uses the existing
parser: `https` on `warcraftlogs.com` or `www.warcraftlogs.com`, path
`/character/id/<number>`, with no query, fragment or credentials. The browser
sends the number, never the link. The server accepts 1 to 2,147,483,647, passes it
as a GraphQL variable, and calls only the fixed Warcraft Logs address. It uses the
existing connection-change allowance, the visitor's own key when there is one, and
the existing 15-second lookup deadline.

| Case                                              | Result                                                                                                              | Stored            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Not an accepted link                              | "Paste a link like `https://www.warcraftlogs.com/character/id/123456`." No request is sent                          | Nothing           |
| No such profile, deleted, private or removed here | "Warcraft Logs shows no public profile with that ID."                                                               | Nothing           |
| Warcraft Logs refuses, throttles or times out     | "Warcraft Logs could not be reached. Try again shortly."                                                            | Nothing           |
| The current character's own ID                    | The existing "A character cannot be its own historic alias."                                                        | Nothing           |
| Not linked, or the current profile cannot be read | "Warcraft Logs does not confirm that this profile belongs to Nowen. You can add the former name and realm instead." | Nothing           |
| Linked                                            | The existing "Historic alias linked" message. If that name is already there, the ID is added to it                  | Alias with its ID |
| Linked, and that alias already has this ID        | The existing "already linked" message                                                                               | No change         |

### Storage

Migration `0097` (a placeholder: 0096 is pencilled in for #800) adds one nullable
column to `character_historic_aliases`:

```text
warcraft_logs_character_id integer NULL, CHECK (> 0)
```

Empty means added by name, so existing rows stay valid. A value is written only
after the proof. The key does not change, so an alias has at most one ID. An older
worker ignores the column. Removing the alias removes the ID. Setting an ID clears
the scan state and queues a collection in one transaction, as adding a name does.

The ID is never written to `warcraft_logs_character_ids`: two characters recorded
with one ID there become one dossier row.

### Collection

- **Reading.** The alias scan passes the ID to the gateway, which can already read
  history by ID.
- **Check first.** The answer must have that ID and the alias's name and realm. If
  the current profile resolved in this run, the `canonicalID`s must still match.
  Otherwise the alias is not read, nothing is credited, and stored kills stay. It
  reports `schema_drift`, as the gateway already does for an ID answered by
  someone else, and is not retried automatically.
- **Attribution.** The player must match the _former_ name and realm and be in the
  fight. A parse row must also carry the pasted ID. The current ID is never
  applied to these reports, nor the pasted ID to the current character.
- **Best parses are left out at first.** Their link would be the former name's
  page, which no longer works. An ID link would not name the character, and the
  removal rule reads the name from the link. The dossier falls back to the best of
  the kills it shows.
- **Budget, turns and retries** are unchanged. The ID takes the name's existing
  turn. A light refresh reads no alias. The new cost is what the scan now finds:
  about 20 points a full page, plus parses.
- **Partial and full runs** are unchanged. A partial run keeps every stored kill.
  A complete one finds recovered fights again through the alias scan or the
  re-read by `canonicalID`. A fight in a report that ranks nobody depends on the
  alias scan alone, so removing the alias can drop it, as with a name today.

### Removed characters and privacy

The rules in #1054 already cover this path, because the alias still has its former
name: refused when added, not collected, not shown. A removed character gets the
same answer as a missing one. The route records one fixed word, such as `linked`,
`unlinked` or `not_found`, and never the ID, link or name. Nothing personal is
stored: the ID is a public provider identifier of a kind already kept. An alias
adds no connection and changes no group.

### Tests

Hand-written fixtures with invented names and IDs. No live traffic.

| Case                                                                     | Expected                                                                            |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| ID 1001 resolves, but the former name and realm answer null              | Its kills are collected by ID and credited to the former player                     |
| Current ID 2002 has an empty report list                                 | The alias's kills are published, and 2002 is never used to read them                |
| The ID answers with another ID, name or `canonicalID`                    | At add: refused. In a run: nothing credited, stored kills kept                      |
| Private, missing, throttled, refused token, timeout, at add and in a run | At add: the messages above, nothing stored. In a run: partial, with today's retries |
| A former name gains an ID, and a former name without one                 | One alias and one new collection; the second behaves exactly as before              |
| Two aliases under a small cap                                            | Turns and resume points still hold                                                  |
| Full refresh after recovery, then a partial one                          | Every recovered fight is still there                                                |
| The former name removed, before and after adding                         | Not added, not collected, not shown                                                 |
| Whole path against the fake Warcraft Logs server                         | The public dossier shows the fights and parses, with `Cache-Control: no-store`      |

## Pull requests

Each is safe to merge alone, comes from a fresh `origin/main`, passes the full
gate and gets a review.

| Part | Change                                                                                           | State                                  |
| ---- | ------------------------------------------------------------------------------------------------ | -------------------------------------- |
| 1    | `fix`: match realms by Warcraft Logs' own spellings                                              | Done, #1055                            |
| 2    | `fix`: parses for kills credited through a former name                                           | Can start once approved                |
| 3    | `feat`: collect a former name by its ID: proof, migration, repository, job. No row has an ID yet | Only after checks 1 to 3, and approval |
| 4    | `feat`: paste a link: route, dialog, messages, `CONTEXT.md` and operations notes                 | After Part 3 and check 4               |

**After Part 2,** on `test`: rebuild the reported character, and check that its old
kills gain parses and that every earlier fight link is still there.

**After Part 4:** add the ID through the dialog. Check the new fights, parses and
points. Force one more full refresh, and check that nothing was lost.

## Alternatives considered

| Alternative                                                    | Why not, or not yet                                                                                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Do nothing after Part 1                                        | Close, but renamed characters would keep losing parses without a sign. Part 2 is small                                                                    |
| Stop after Part 2, and recover rare cases by hand              | **The default,** unless the checks say otherwise                                                                                                          |
| Read the old history automatically once a report pairs the IDs | No form and strong proof, but it cannot start from an empty dossier, and spends points on every renamed character. Compare it again if check 3 finds many |
| Replace the current character's ID with the old one            | New logs would be read from the wrong profile                                                                                                             |
| Write the ID into the identity cache                           | It merges characters, and the next lookup overwrites it                                                                                                   |
| Accept any ID on the visitor's word                            | It would do more than a name can, on no better evidence                                                                                                   |
| Accept an unlinked ID when names, guilds or kills match        | That is guessing, which the issue rules out                                                                                                               |
| Match parse rows by the current ID                             | The measured rows carry the old one                                                                                                                       |

## Not known

- Whether old ranks are reachable from the current profile in a tier search. The
  steps before check 2 will show it for one character.
- How many renamed characters have kills without parses because of the gap.
- Whether every rename or transfer creates a new ID.
