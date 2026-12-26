# Re-reading parses for kills already recorded as read (#784)

Status: proposed, not approved. Nothing here is built.

## Problem

Since #1057 a run can read the parses of a kill credited through a former name.
Two groups of stored kills still never get them:

1. **Read before the fix.** The kill has `parses_read_at` set and no parse, so
   `killEvidenceIsHydrated` counts it as finished.
2. **Never read, in a finished raid.** The raid has a terminal `parses` mark, so
   `parseGroupPlan` skips it. A tier search reaches some of these, one raid at a
   time.

`ops:rebuild` does not help with group 1. It clears terminal marks and leaves
`parses_read_at` alone.

The owner decided on 2026-12-26 not to refill group 1 for now (#784). This plan
is what to build if that changes.

## What it would gain

The check on `test` (recorded on #784) sampled 24 reports from group 1. Six held
real parses under the old ID, and 15 were fights that rank nobody. That is about
one report in four, from one small sample. The figure for all characters is
unknown.

## Recommendation

Add an operator command that re-reads one character, in one run that does
nothing else:

```bash
corepack pnpm ops:reread-parses -- <character-url> --before 2026-12-26T20:45:00Z --dry-run
```

`--before` is when #1057 went live in that environment. Without `--dry-run` the
command queues a **parse re-read run**, which:

- takes the character's stored kills that are settled, that collection would ask
  parses for (`killParsesAreAsked`), that have no available metric, and whose
  `parses_read_at` is null or earlier than `--before`;
- asks Warcraft Logs for those reports' parses and nothing else: no history
  scan, tier bests, former-name scan, Raider.IO or Blizzard;
- publishes a new snapshot through the usual path, with everything else carried
  forward.

**It stops by itself.** Each answered fight gets a new `parses_read_at`, later
than `--before`, so it is no longer chosen. A fight cut off by an outage or the
cap keeps its old value and is still chosen when the command is run again. The
command is finished when the dry run reports 0.

**It cannot lose anything.** `mergePerformanceValues` never replaces an available
parse with an unavailable one, and stored rows are not edited.

### Why its own run

The cut-off lives on the run, so ordinary runs, light refreshes and the settled
checks behave exactly as they do now. Only the character named is affected. No
terminal mark is cleared or written, so a run already in progress cannot undo the
request.

## Cost

| Item                                                     | Points                                        |
| -------------------------------------------------------- | --------------------------------------------- |
| Each report re-read                                      | about 13.2 (fitted, `evidence-run-budget.ts`) |
| Former-name request, when the report ranks somebody else | 1.00 (measured on `test`, #784)               |
| **40 reports, upper estimate**                           | **about 570**, 3% of an 18,000-point hour     |

The run uses the existing `parseOnlyRequestCap`: 250 requests at 18,000 points an
hour and the default reserve. Most characters should finish in one run. The usual
admission gate still refuses to start one when points are low.

## Alternatives

| Option                                | Why not                                                                                                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Do nothing                            | The current decision, and a sound one until somebody needs these parses. Costs nothing; the parses stay missing                                                 |
| Make `ops:rebuild` ignore old stamps  | Rescans the whole history as well: one was measured at 2,906 points. It would also raise the cost of `ops:backfill-uploader-provenance`, which shares that path |
| Raise the `parses` collection version | Drops the marks for every character and still does not get past `parses_read_at`                                                                                |
| Apply a cut-off to everybody          | Re-asks every blank fight of every character, when about three in four have nothing to find                                                                     |
| Set `parses_read_at` to null          | Edits published snapshots, which must not change, and destroys the readings #759 relies on. The scan would still not reach kills below its floor                |

## Changes

1. **Migration.** On `character_evidence_runs`: a nullable
   `parse_reread_before timestamptz`, a `parse_reread` value for `mode` and
   `origin`, and `tier` scope allowed for that mode. It holds a time and nothing
   about a name. "No migration" was a limit on Part 2, so this needs a fresh yes.
2. **Database package.**
   - `parseRereadCandidates(key, before, settledBefore)`, used by both the dry
     run and the worker so they cannot disagree.
   - `reserveParseReread`, modelled on `reserveTierSearch`: it takes the character
     lock and reports `active` if a run is queued or running.
3. **Worker.** A branch in `applicant-evidence-job-handler.ts` that passes the
   candidates as `storedKills` with `requestCap: 0`, an empty tier-best plan and
   no hydrated or terminal exclusions. It settles no tier.
4. **Recovery.** A stage left by a worker that died must also settle no tier
   (`terminalTiersFromStage`).
5. **Script** `scripts/reread-parses.mts`. It prints counts and the points
   estimate, never fight links.
6. **Docs.** `dossier-cache-policy.md` and `evidence-run-cost.md`. The latter
   still calls the former-name request's cost inferred; it is now measured.

**Main risk: publication scope.** An ordinary parse-only run publishes as `full`
and `partial`, so its limits would replace the character's own. This run should
publish with `tier` scope, as a tier search does. Every reader of `mode` and
`publication_scope` (`load.ts`, `prune.ts`, `repository.ts`, run costs, progress)
must be checked for assuming that `tier` scope means a tier search.

## Tests

With invented identities and local fixtures only:

- A blank kill read before the cut-off gains its former-name parse. One read
  after it is not asked for.
- A never-read kill in a terminal raid is asked for, and the mark is unchanged.
- A kill with an available parse, including an available `0`, is not asked for.
- A fight that ranks nobody stays `unavailable`, is restamped, and is not chosen
  by a second run.
- A cap or an outage leaves the remaining fights to be chosen again.
- Kills, wipes, tier bests, limits, retry time and the history bookmark are the
  same before and after.
- A character with a run in progress gets `active`, and nothing is queued.
- Pruning after a re-read keeps the newest copy and the newest stamp.
- The dry run writes nothing and sends nothing.

## Rollout

1. Dry run on `test` for the reported character.
2. Real run. Compare kills, parses and points before and after, then dry run
   again and expect 0.
3. Production only for characters somebody has asked about.

There is no setting to turn off: without the command, nothing changes.

## Decisions needed

1. **Build it, or leave the decision as it is?** Recommended: leave it until a
   real dossier needs these parses. The yield is about one report in four, and it
   needs a migration.
2. **If built, one character at a time?** Recommended: yes. A list of characters
   can follow once the real yield is known.
