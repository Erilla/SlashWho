# Provider link filters for raid sections (#925)

Checked on 2026-11-28 against the public pages, signed out, using the repo
owner's character `eu/silvermoon/Ryii` and the public guild
`eu/silvermoon/SeriouslyCasual`. Each format below was confirmed by loading the
URL and reading which raid, boss and difficulty the page then showed selected.
Nothing here was taken from memory.

## Warcraft Logs

### Character pages: zone, boss, difficulty and metric

`https://www.warcraftlogs.com/character/{region}/{realm}/{name}` honours these
query parameters, and the page's own selectors write them:

| Parameter    | Values seen                                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `zone`       | Warcraft Logs zone id: `38` Nerub-ar Palace, `42` Liberation of Undermine, `44` Manaforge Omega, `46` VS / DR / MQD, `50` Sporefall |
| `boss`       | Warcraft Logs encounter id: `3176` Imperator Averzian, `3177` Vorasius, `3129` Plexus Sentinel                                      |
| `difficulty` | `5` Mythic, `4` Heroic, `3` Normal, `1` LFR                                                                                         |
| `metric`     | `dps` (default), `hps`, `bossdps`, `playerspeed`                                                                                    |

Examples:

- `https://www.warcraftlogs.com/character/eu/silvermoon/ryii?zone=46&boss=3176&difficulty=4`
  opens VS / DR / MQD, Imperator Averzian, Heroic.
- `https://www.warcraftlogs.com/character/eu/silvermoon/ryii#zone=46&boss=3177&difficulty=5`
  is rewritten to the same query form and opens Vorasius, Mythic. This is the
  form `packages/warcraftlogs/src/decode/rankings.ts` already emits for
  ranking links.

Some findings that affect the mapping:

- **Zones do not split per raid.** The opening Midnight raids share one zone,
  `46` "VS / DR / MQD". A raid-only filter there would show all three raids,
  so a raid-level link into a shared zone has no faithful filter. A
  boss-level link does, because the encounter id picks one boss.
- **Encounter ids are not Journal ids.** Warcraft Logs ids (`3176`) are game
  encounter ids, and `journalID` is served as 0. The only join to the
  catalogue is the boss name, the same join kill evidence uses.
- Zones also list "Complete Raids" pseudo-encounters (`3175` "The Voidspire",
  `2996`). These are speed rankings, not a raid filter, and must not be
  mistaken for a boss.
- `metric` is left at the page default. It depends on the character's role, and
  the issue does not ask for it.

### Guild pages: no filter

`https://www.warcraftlogs.com/guild/{region}/{realm}/{name}` is a profile
landing page. `?zone=46&boss=3176&difficulty=5` is accepted and ignored. The
filtered guild views (`/guild/rankings/{guildId}/latest`, `/guild/progress/{guildId}`)
are addressed by a numeric guild id, which the dossier does not hold. **Guild
links stay bare.**

## Raider.IO

The built-in browser could not get past Raider.IO's Cloudflare check, so these
were read in a regular Chrome session, signed out.

### Character pages: tier only

`https://raider.io/characters/{region}/{realm}/{name}?tier={n}` selects the Raid
Progression tier. Typing `?tier=32` directly opens "Tier 32 (Nerub-ar Palace,
Blackrock Depths)", and choosing a tier in the menu writes `?tier=35` for "Tier
35 (The Voidspire, The Dreamrift, March on Quel'Danas)". The menu numbers tiers
32 (Nerub-ar Palace), 33 (Undermine), 34 (Manaforge Omega), 35 (MN tier 1),
35.5 (Sporefall) and 36 (the current tier).

- **There is no boss or difficulty filter.** Expanding Mythic, Heroic or a boss
  row happens in place and leaves the URL unchanged. `?raid=tier-mn-1` does not
  select anything.
- **The tier number has no public, generated source.** Raider.IO's public
  raiding static data (`/api/v1/raiding/static-data`, which the content-window
  snapshot is generated from) carries raid `id`, `slug`, `name` and encounter
  slugs, but no tier number. The page fetches the tier-to-raid link from an
  internal endpoint (`/api/characters/.../raid-progress?tier=35` answers
  `raid: "tier-mn-1"`), which is not a documented API.

Because the issue requires mappings carried by generated data rather than
hand-written constants, **Raider.IO character links stay bare**. Adding a
reviewed tier-number list would be a separate decision.

### Guild pages: no filter

`https://raider.io/guilds/{region}/{realm}/{name}` has no raid selector in its
URL, and `?raid=tier-mn-1&difficulty=mythic` is ignored. The "Raid
Achievements" menu links to Glory meta-achievement pages per tier, not to a
filtered profile. **Guild links stay bare.**

## Result

| Link                    | Raid-section context                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| Warcraft Logs character | `?zone={zone}&boss={encounter}&difficulty={5\|4\|3\|1}`, from the generated zone snapshot |
| Warcraft Logs guild     | bare                                                                                      |
| Raider.IO character     | bare (tier-only filter exists, but the tier number has no generated source)               |
| Raider.IO guild         | bare                                                                                      |

Every raid-section link on the dossier sits on a boss: the boss heading's
first-kill names and each kill evidence row. The dossier's raid evidence is
Mythic only ("Historic Mythic boss evidence"), so those links carry
`difficulty=5`.
