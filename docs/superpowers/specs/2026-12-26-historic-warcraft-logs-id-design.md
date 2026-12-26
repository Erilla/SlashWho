# Collect a former character's logs by Warcraft Logs ID (#784)

Status: **Draft. Plan only: no code until this is approved.**

Checked against `main` at `5c91915`. Every name, realm and ID here is invented:
the character is now `Nowen` on `testwood` (ID 2002), and was `Прежний` on
`testovy-les` (ID 1001).

Labels: **[code]** read in the code, **[tested]** run locally on made-up data,
**[issue]** recorded from Warcraft Logs in #784, **[inferred]**, and
**[live check]** for what nobody has confirmed.

## Summary

Two separate faults hide a renamed character's old kills. Fix them separately.

1. **Realm spelling. A self-contained bug that should go first.** Warcraft Logs
   spells one realm three ways: a slug (`testovy-les`), a name (`Тестовый Лес`)
   and, in a log, a name with no spaces (`ТестовыйЛес`). Our decoders compare
   one spelling with another and reject the right person. This is not only about
   aliases: it affects any character whose log names a localised or accented
   realm, and the tier search's ranked walk on any realm with a space in its
   name.
2. **The ID is lost.** A historic alias stores a name and realm only. When
   Warcraft Logs no longer answers for that name, nothing can be collected, even
   for a visitor who holds the ID that works.

**Recommendation:** approve the realm fix now. Then let a visitor paste a
Warcraft Logs ID link as a historic alias, but accept it only when **Warcraft
Logs itself links the two profiles**: its `canonicalID` for the pasted profile
must match the current character's. Today's name-based alias is a reviewer's
word. This is stricter, and leaves name-based aliases as they are.

Storage is one nullable column on the alias table. Collection reuses the alias
scan, with its budget, turns and retries, and asks by ID instead of name. There
is no new job, provider or limitation code.

**Order matters.** Today the failed name lookup keeps the character's runs
partial, and a partial run carries every stored kill forward. Reading the alias
successfully by ID lets a run finish, and a finished run drops kills it cannot
find again. Without the realm fix it could not find the recovered ones. So the
realm fix must land before anything reads by ID.

## Decisions for the owner

| #   | Decision                                                                | Recommendation                                                                               |
| --- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | Fix the realm comparison first, as its own bug?                         | Yes. It helps characters with no alias, and the rest depends on it                           |
| 2   | Accept an ID that Warcraft Logs does not link to the current character? | No. Refuse it and store nothing. The name-based alias stays available, on today's terms      |
| 3   | Build the ID path if a tier search recovers the history after the fix?  | Yes, but look at live check 5 first. A search covers one tier at a time, and only when asked |
| 4   | Label an ID-backed alias differently on the page?                       | Not at first. The difference is stored, so a label can follow                                |
| 5   | Accept localised Warcraft Logs hosts, such as `ru.`?                    | No. The two hosts accepted today are enough, and other subdomains can be other games         |

## What happens today

**Why the ID is lost [code].** The dialog and route take a name and realm, and
refuse a URL (`historic-alias-dialog.tsx`, `historic-aliases/route.ts:17`).
`addHistoricAlias` stores a `CharacterKey` (`evidence/repository.ts:456`), and
the job calls `getFirstKillReports(alias, …)` with no `characterId`
(`applicant-evidence-job-handler.ts:2254`). The gateway can already read history
and best parses by ID (`queries.ts`, `characterLookup`), and the site already
resolves a pasted ID link elsewhere (`parseWarcraftLogsCharacterIdUrl`,
`GET /api/warcraft-logs/characters/[characterId]`). That lookup returns only a
name and realm, which leads back to the same dead end.

**Where a name that no longer resolves ends up [code].**

- Warcraft Logs answers `character: null`, which becomes `not_found`.
- The current character's kills are kept, and the run is published as partial.
- `not_found` earns no retry. The next ordinary full run asks again, and gets the
  same answer.
- While that lasts, no raid tier can be marked finished.

**The identity cache cannot help [code].** `warcraft_logs_character_ids` holds
what each name last resolved to. Two characters recorded with one ID become one
dossier row. Writing a visitor's ID there would merge characters, so this plan
never does.

**The realm fault [tested].** The same Mythic kill, with only the spelling
changed. 1 is credited, 0 is rejected:

| Realm in the log                           | History scan | Re-read of a stored kill | Ranked walk |
| ------------------------------------------ | ------------ | ------------------------ | ----------- |
| `Testwood`                                 | 1            | 1                        | 1           |
| `TestWood`, ranked as `Test Wood`          | 1            | 1                        | **0**       |
| `Тестовый`                                 | **0**        | **0**                    | 1           |
| `ТестовыйЛес`, ranked as `Тестовый Лес`    | **0**        | **0**                    | **0**       |
| `Aggra(Português)`, slug `aggra-portugues` | **0**        | **0**                    | **0**       |

The comparisons are at `decode/reports.ts:205` (log name against slug),
`decode/ranked-backfill.ts:332` (only lower-cased) and `:215` (slug again). Fight
parses compare the same way (`decode/rankings.ts:202`, `:268` and `:306`), but
which spelling a ranking row carries for a localised realm needs a **[live
check]**. Resolving a character on an accented slug also fails as
`schema_drift`.

That log names have no spaces is **[issue]** for one localised realm and
**[inferred]** for English ones.

**Later work.** Nothing since 3 October fixed either fault.

- #847, #849 and #850 changed the scan, not whom it matches. #847 is why a
  re-read that finds nothing matters more now.
- #1039 added `foldRealm`, which drops accents, for guilds in discovery only.
  The realm fix can reuse it.
- #738 made the identity cache decide which characters share a row. That is a new
  reason not to write a claimed ID there.
- #976 is unrelated.

## Design

### Part 1: compare realms by Warcraft Logs' own spellings

Treat a server as the set of spellings upstream gives for it: `slug`, `name` and
`normalizedName`. Compare after dropping accents, case, spaces and punctuation. A
log's realm matches if it equals any of them. No translation table of our own.

- History already asks for `normalizedName` and ignores its value. Use it, and
  add `slug` and `name`.
- Trust those spellings only when the returned `slug` is the realm we asked
  about. A lookup by an old name can be answered with the current profile, whose
  realm must not vouch for the old name.
- Add the server's `name` to the stored-report re-read. The ranked walk already
  has it.
- Where upstream gave no spelling, compare against the slug, as now.

A unique match by name and realm, and presence in the fight, are still required.
A kill is never credited because a report is merely listed.

No evidence version change: that would re-collect everyone. Affected characters
recover on their next full run. One with finished tiers may need the existing
`ops:rebuild` **[inferred]**.

### Part 2: accept an ID

**Input.** The alias dialog gets one more field, for a Warcraft Logs link, as an
alternative to name and realm. It uses the existing parser: `https` on
`warcraftlogs.com` or `www.warcraftlogs.com`, path `/character/id/<number>`, with
no query, fragment or credentials. The browser sends the number, never the link.
The server accepts a whole number from 1 to 2,147,483,647, puts it in a GraphQL
variable, and calls the fixed Warcraft Logs address. Nothing a visitor types is
ever fetched.

The request goes through the connection-change limiter that exclusions already
use, the visitor's own key when there is one, and the existing 15-second lookup
deadline.

**Proof.** One request asks for both profiles: the pasted one by ID, the current
one by name. Each returns `id`, `canonicalID`, name and server. Our research
records `canonicalID` as linking an older record to its latest version after a
rename or transfer (`docs/research/2026-09-23-warcraft-logs-ranked-kill-backfill.md`),
and #784 saw it do so inside a report. That `character(id:)` serves it directly
is a **[live check]**.

The two are linked when all of these hold:

- both profiles resolve;
- the current one answers with the name and realm we asked for;
- their `canonicalID`s are equal, and their `id`s differ;
- both are in the same region.

Names, achievements, class, guild and shared reports are never evidence of a
link.

**What the visitor sees.**

| Case                                              | Result                                                                                                              | Stored             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Not an accepted link                              | "Paste a link like `https://www.warcraftlogs.com/character/id/123456`." No request is sent                          | Nothing            |
| No such profile, deleted, private or hidden by us | "Warcraft Logs shows no public profile with that ID."                                                               | Nothing            |
| Warcraft Logs refuses, throttles or times out     | "Warcraft Logs could not be reached. Try again shortly."                                                            | Nothing            |
| The current character's own ID                    | The existing "A character cannot be its own historic alias."                                                        | Nothing            |
| Not linked, or the current profile cannot be read | "Warcraft Logs does not confirm that this profile belongs to Nowen. You can add the former name and realm instead." | Nothing            |
| Linked, and new                                   | The existing "Historic alias linked" message                                                                        | Alias with its ID  |
| Linked, and the name is already an alias          | The same message. The ID is added to that alias                                                                     | The same alias, ID |
| Linked, and that alias already has this ID        | The existing "already linked" message                                                                               | No change          |

How Warcraft Logs answers for a hidden or deleted profile is a **[live check]**.
Whatever it is, no readable identity means no alias.

**Claim and proof.** A name-based alias is a declaration: a character on the
opened page, a different name, in the same region. That does not change. It is
shown on the character's row wherever that character appears, for every viewer,
and can be removed from the character's menu. An alias with an ID also records
that Warcraft Logs linked the two profiles when it was added. The site never
turns the first kind into the second by itself.

**Stopping someone attaching another person's history.** Through this path the
link comes from Warcraft Logs, not the visitor. An ID that is not linked is
refused, and is not turned into a name-based alias. The link is checked again
each time the ID is read.

### Part 3: store it

Migration `0097` (placeholder: #1049 holds 0095 and the #800 plan has 0096) adds
one nullable column to `character_historic_aliases`:

```text
warcraft_logs_character_id integer NULL, CHECK (> 0)
```

- Empty means a name-based alias, so every existing row is valid unchanged.
- A value is written only after the proof above.
- The primary key does not change. An alias has at most one ID. A second ID for
  the same former name is refused until the alias is removed.
- The old worker ignores the column, so deploy order does not matter.
- Removal is the existing "Remove historic alias", which deletes the row and the
  ID with it. The link itself, the realm spelling, who added it and the
  `canonicalID` are not stored.

Adding or changing an ID clears the scan state and requests a fresh collection in
the same transaction, exactly as adding a name does now.

### Part 4: collect by it

**Query.** With an ID, the alias scan passes it as `characterId`, so history and
best parses are read by ID. Without one, nothing changes. The page query also
asks for `id`, `canonicalID` and `name`, and the run's
opening lookup of the current profile asks for `canonicalID`.

**Check before crediting.** On each run:

- the answer must have the ID we asked for and the alias's stored name and realm;
- if the current profile resolved in this run, its `canonicalID` must match.

If either fails, that alias is not read in this run and credits nothing. It
reports `schema_drift`, the code the gateway already uses for an ID answered with
another profile, and is not retried automatically. The alias and all stored kills
stay. Removing and re-adding it takes a changed name. If the current profile
cannot be read, that contradicts nothing, so the scan goes ahead.

**Attribution.** The report's actor must match the _former_ name and one of that
server's spellings, and be in the fight. Ranking rows must match that person too.
The current profile's ID is never applied to these reports, and the pasted ID is
never applied to the current character. As now, the kills are published under the
current character. Best-parse links use the ID, because the name's page no longer
works; that Warcraft Logs keeps the boss selection on an ID link is a **[live
check]**.

**Budget, fairness and retries.** Unchanged. The ID replaces a name in an existing
turn, so it gets no extra requests:

- the current name and its aliases share the page cap and the parse cap, and take
  turns;
- each has its own resume point;
- a light refresh reads no alias;
- throttling and outages retry, and a spent cap resumes later;
- at most five pages of ten reports are served, so older reports can still be out
  of reach. The existing `history_limit` says so.

The cost is new only because the scan now finds something: about 20 points a full
page, plus parses. Finding the link costs about 1 point **[live check]**.

**Partial results.** Unchanged. What was read is published, and the run is marked
partial. Every kill already stored is carried forward.

**A later full refresh.** A complete run keeps what it finds again, kills in
finished tiers, and kills an explicit tier search confirmed
(`evidence/merge.ts:117`). A recovered fight is found again in one of two ways:

1. the alias scan reads its report by ID;
2. the stored report is re-read and matched through `canonicalID`
   (`collect/attendance-recovery.ts:16`), which works only after Part 1.

If neither read could finish, the run is partial and keeps everything. After the
alias is removed, only the second applies. So a complete run then drops alias
kills that Warcraft Logs does not itself link, as it does now.

### Hidden characters and privacy

- An active removal stops this path three times: when the ID is added, when a run
  collects, and when the alias is shown. The check covers the current name, the
  former name, and any other name recorded with either ID.
- A hidden character is reported exactly like a missing one, so the form does not
  reveal a removal.
- The route records a fixed outcome word only, such as `linked`, `unlinked`,
  `not_found` or `timeout`. It never logs the ID, the link or a name.
- The ID is a public provider identifier of the kind already stored. No raw
  response, URL, visitor identity or key is kept.
- Adding an alias creates no connection, moves nobody between groups, and does
  not undo a "not the same person" decision.

## Tests

Hand-written fixtures with invented names and IDs. No live traffic.

| Case                                                                        | Expected                                                                            |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| The five spellings in the table above, in every decoder                     | All credited                                                                        |
| Two people with one name on different localised realms                      | Only the right one credited                                                         |
| An old name answered with the current profile on another realm              | That realm's spelling is not used                                                   |
| ID 1001 resolves, but the former name and realm answer null                 | Its kills are collected by ID and credited to the former actor                      |
| Current ID 2002 has an empty report list                                    | The alias's kills are published, and 2002 never appears on their reads              |
| The ID answers with another ID, name or `canonicalID`                       | At add: refused. In a run: nothing credited, stored kills kept                      |
| Private, missing, throttled, refused token and timeout, at add and in a run | At add: the messages above, nothing stored. In a run: partial, with today's retries |
| Name-based alias gains an ID                                                | One alias, one new collection                                                       |
| Name-based alias without an ID                                              | Same requests and result as before                                                  |
| Two aliases under a small cap                                               | Turns and resume points still hold                                                  |
| Full refresh after recovery, then a partial one                             | Every recovered fight is still there                                                |
| Any of the names hidden, before and after adding                            | Not added, not collected, not shown                                                 |
| Whole path against the fake Warcraft Logs server                            | The public dossier shows the fight links and parses, with `Cache-Control: no-store` |

## Pull requests

Each is safe to merge alone. Each comes from a fresh `origin/main`, passes the
full gate, and gets a review.

1. **`fix`: match realms by Warcraft Logs' spellings.** Part 1, for history,
   re-reads, the ranked walk and parses. Unit tests in `packages/warcraftlogs`,
   and one complete-publish test that keeps a localised kill.
2. **`feat`: collect a historic alias by its ID.** The proof request, the
   migration, the repository, the job, and the hidden-character rules. No row has
   an ID yet, so ordinary aliases must behave the same. Unit, integration and
   migration tests.
3. **`feat`: paste a Warcraft Logs link as a historic alias.** The route, limiter,
   dialog and messages, `CONTEXT.md` and the operations notes. Route, component
   and end-to-end tests.

## Live checks

Read-only, by someone with the credentials, one request at a time, using the
character from the issue. Record the shapes only, never the identity.

**Before PR 1:**

1. For a localised realm, which spelling does a ranking row carry, and is its ID
   the old profile's or the current one's?
2. Is an English realm with a space written without it in a log?

**Before PR 2:**

3. Does `character(id:)` return `canonicalID`, and is it the current profile's?
   What do one combined request, and the extra fields on a history page, cost?
4. What comes back for a missing, private and hidden profile? Does an ID link keep
   a boss selection?
5. With PR 1 live, does a tier search on the _current_ character recover the old
   kills without an ID? See decision 3.

**If check 3 fails,** proof has to come from a report instead: one in the pasted
profile's own history whose `rankedCharacters` pairs the pasted ID with the
current `canonicalID`, as #784 saw. Revise this plan before writing any code.

**After PR 3:** note the character's stored fight links. Add the ID through the
dialog and let the run finish. Check the new fights, their parses and the points
spent. Force one more full refresh, and confirm that every earlier fight link is
still there. #784 stays open until that passes.

## Alternatives considered

| Alternative                                             | Why not                                                                                                        |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Do nothing, and recover by hand                         | Each case needs an operator, and nothing keeps the result fresh. The realm fault affects others silently       |
| Only fix the realm spelling                             | Needed, but the former name still answers null, so the history scan has nothing to read. Check 5 may narrow it |
| Replace the current character's ID with the old one     | New logs would be read from the wrong profile                                                                  |
| Write the ID into the identity cache                    | It would claim proof we may not have, and it merges characters into one row. The next lookup overwrites it     |
| Accept any ID on the visitor's word, with a label       | An ID always resolves, so it would do more than a name can, on no better evidence                              |
| Accept an unlinked ID when names, guilds or kills match | That is guessing, which the issue rules out                                                                    |
| Find old IDs automatically from ranked reports          | It works only where a report is already found, so it cannot start an empty history. It could follow later      |
| Keep a table of realm translations                      | It would go out of date, and upstream already sends the spellings                                              |
| A separate table for IDs                                | One value per alias, with the same lifetime. A column is enough                                                |

## Not known

- How many characters the realm fault affects.
- Whether reports from before Warcraft Logs recorded `rankedCharacters` can be
  matched after an alias is removed. They cannot through `canonicalID`.
- Whether everything the issue's character ever logged is reachable. Five pages
  may not cover it.
