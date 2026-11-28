# Raider.IO's public page for a logged encounter

Issue #926. Checked 2026-11-28 in a browser on Raider.IO's public site,
signed out.

## Question

Does Raider.IO publish a stable public page for one logged encounter (a
single kill log), and what is its exact URL? If it does not, the guild-history
skull gets no link and #926 closes as `wontfix`.

## Answer

**Yes.** Raider.IO publishes a permalink for each logged encounter:

```text
https://raider.io/raid-logged-encounters/{raidSlug}/{loggedEncounterId}
```

- `raidSlug` is the raid's Raider.IO slug, for example `tier-mn-1` or
  `sanctum-of-domination`. This is the same slug our client already sends to
  `/api/raid/logged-encounters/{raidSlug}/{loggedEncounterId}`
  (`packages/raiderio/src/client.ts`).
- `loggedEncounterId` is the same id as `encountersDefeated.mythic[].loggedEncounterId`
  in a character's `raid-progress` read, which we store on each Raider.IO
  first kill.

## How it was found

1. Open a guild's boss page, which has the form
   `https://raider.io/guilds/{region}/{realm}/{guild}/raid-encounters/{difficulty}/{raidSlug}/{bossSlug}`.
   The page checked was a well-known guild's Mythic Sylvanas Windrunner page
   in Sanctum of Domination.
2. Open **Recent Pulls**. Each pull's item level links to
   `/raid-logged-encounters/{raidSlug}/{id}` (`title="Link to Encounter"`),
   and an expanded pull has a **Permalink** link to the same path
   (`title="Permalink"`).
3. Expanding a pull fetches `/api/raid/logged-encounters/{raidSlug}/{id}`,
   the endpoint our client reads, with the same id as the permalink.
4. Opening a permalink directly, signed out, loads a page of its own: the
   guild against the boss, the kill time and duration, item level, deaths,
   and the raid roster.

Raider.IO calls the link a permalink, and its guild pages link every pull
by it, so we treat the format as stable.

## Notes

- **Domain.** The site banner says Raider.IO is moving to `raiderio.com`, and
  that `raider.io` links keep working and redirect there. The repository
  builds every other Raider.IO link on `raider.io`, so this one does too.
- **Private rosters.** Following the triage decision on #926, a log whose
  roster Raider.IO hides is not linked. Raider.IO refuses such a log with a
  403 (`private`), which the collection phase stores as permanently unread
  (`none`), and a read response with its composition hidden is stored as
  `rosterState: "private"`. Neither gets a link. A roster left with nobody to
  name once suppressed raiders are taken off reads as private in the dossier
  (`isRosterShown`), so it gets no link either.
- **Link only on confirmed presence (user decision, 2026-11-28).**
  Raider.IO's `loggedEncounterId` points at the log of the boss's first
  kill, which can be another team's log, and the character may not be on
  it. So a kill is linked only where its stored `presenceChecked` is true:
  a shown roster held the character's own Raider.IO id. A kill accepted on
  Raider.IO's attribution alone (no Raider.IO id for the character, or a
  check that never ran) is still shown, but gets no link. The id is still
  checked as present too.
- **What the page shows.** The permalink page shows Raider.IO's full roster.
  A character suppressed in SlashWho is never named by the dossier, but
  Raider.IO's own page is outside our control, as a Warcraft Logs report
  link already is.
- No live Raider.IO traffic is used in tests; they use sanitised ids such as
  `700001`.
