import type { CharacterGuild, CharacterKey } from "./character-key";
import { canonicalCharacterId } from "./deduplicate";
import { guildIdentity } from "./guild-history";
import { isRosterShown } from "./logged-encounter";
import {
  lookupRaidEncounterByRaiderIoSlugs,
  type RaidCatalogueEncounter
} from "./raid-catalogue";
import { lookupRaiderIoBoss } from "./raiderio-boss";

/** A Raider.IO Mythic first kill, as far as guild history reads it (#921). */
export type KilledWithRaiderIoKill = Readonly<{
  character: CharacterKey;
  raidSlug: string;
  bossSlug: string;
  killedAt: string;
  guild: CharacterGuild | null;
  encounter:
    | Readonly<{
        state: "read";
        /** Raider.IO's id for the log; without it the kill gets no link. */
        loggedEncounterId?: number;
        /**
         * Whether the character's own Raider.IO id was found on the shown
         * roster. Unless it was, the kill gets no link (#926).
         */
        presenceChecked?: boolean;
        encounter: Readonly<{
          guild: CharacterGuild | null;
          /** Without a roster to judge, the kill gets no link. */
          roster?:
            | Readonly<{ state: "available"; members: readonly unknown[] }>
            | Readonly<{ state: "private" }>
            | Readonly<{ state: "not_loaded"; shown: boolean }>;
        }>;
      }>
    | Readonly<{ state: "not_read" }>
    | Readonly<{ state: "none" }>;
}>;

/** A Warcraft Logs kill, as far as matching it to Raider.IO needs. */
export type KilledWithWarcraftLogsKill = Readonly<{
  character: CharacterKey;
  killedAt: string;
  raidName: string;
  bossName: string;
  guild: CharacterGuild | null;
}>;

/**
 * A dossier character whose Warcraft Logs kill of the same boss on the same
 * UTC day names a guild, so the night is one of that guild's raid nights.
 */
export type DossierKilledWithLoggedNight = Readonly<{
  character: CharacterKey;
  guild: CharacterGuild;
}>;

/**
 * One boss a mark's night records: which dossier characters Raider.IO says
 * killed it, and the guild it credits. `log` says whether Raider.IO's own log
 * of the kill was read (`read`), is still to be read (`not_read`), or does
 * not exist (`none`).
 */
export type DossierKilledWithKill = Readonly<{
  raidName: string;
  bossName: string;
  /** The earliest of the characters' kill times. */
  killedAt: string;
  /** Null where Raider.IO names no guild; never read as guildless. */
  guild: CharacterGuild | null;
  /** Every dossier character Raider.IO puts on the kill. */
  characters: readonly CharacterKey[];
  /**
   * The characters whose night a Warcraft Logs kill already places in a
   * guild. Whether that guild's bar is drawn is the timeline's call: a guild
   * seen on one night, or one whose other nights are hidden, has none.
   */
  loggedNights: readonly DossierKilledWithLoggedNight[];
  log: "read" | "not_read" | "none";
  /**
   * Raider.IO's public page for its log of the kill (#926). Present only
   * where that log was read, its roster can be shown, and the character's
   * own Raider.IO id was found on it. A private roster, one left with
   * nobody to name, and a kill taken on Raider.IO's attribution alone are
   * never linked: the log is the boss's first kill, which can be another
   * team's.
   */
  logUrl?: string;
}>;

/**
 * One UTC night of Raider.IO-logged kills (#921). It records who the
 * characters killed with, never membership: it extends, splits or creates no
 * guild's history.
 */
export type DossierKilledWithMark = Readonly<{
  /** `YYYY-MM-DD`, in UTC. */
  date: string;
  kills: readonly DossierKilledWithKill[];
}>;

const RAID_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Raider.IO's permalink for a logged encounter (#926), as its guild boss
 * pages link each pull: `/raid-logged-encounters/{raid}/{id}`. Checked in a
 * browser on 2026-11-28; see docs/research/2026-11-28-issue-926-raiderio-logged-encounter-page.md.
 * Null for a slug or id that could not have come from Raider.IO.
 */
export function raiderIoLoggedEncounterUrl(
  raidSlug: string,
  loggedEncounterId: number
): string | null {
  if (
    !RAID_SLUG.test(raidSlug) ||
    !Number.isSafeInteger(loggedEncounterId) ||
    loggedEncounterId <= 0
  )
    return null;
  return `https://raider.io/raid-logged-encounters/${raidSlug}/${String(loggedEncounterId)}`;
}

type LogLink = Readonly<{ at: number; id: number; url: string }>;

/**
 * The link a kill lends its mark: only a read log whose roster is shown and
 * holds the character.
 */
function logLink(kill: KilledWithRaiderIoKill, at: number): LogLink | null {
  if (kill.encounter.state !== "read") return null;
  const { loggedEncounterId: id, presenceChecked, encounter } = kill.encounter;
  if (
    id === undefined ||
    presenceChecked !== true ||
    !encounter.roster ||
    encounter.roster.state === "private" ||
    !(encounter.roster.state === "not_loaded"
      ? encounter.roster.shown
      : isRosterShown(true, encounter.roster.members))
  )
    return null;
  const url = raiderIoLoggedEncounterUrl(kill.raidSlug, id);
  return url === null ? null : { at, id, url };
}

function utcDay(timestamp: string): string | null {
  const at = Date.parse(timestamp);
  return Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10);
}

function text(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byCharacter(a: CharacterKey, b: CharacterKey): number {
  return text(canonicalCharacterId(a), canonicalCharacterId(b));
}

function copyGuild(guild: CharacterGuild): CharacterGuild {
  return { name: guild.name, region: guild.region, realm: guild.realm };
}

// A kill two characters share is one event: the most complete log state wins.
const LOG_RANK = { none: 0, not_read: 1, read: 2 } as const;

type Entry = {
  encounter: RaidCatalogueEncounter;
  killedAt: string;
  at: number;
  guild: CharacterGuild | null;
  characters: Map<string, CharacterKey>;
  loggedNights: Map<string, DossierKilledWithLoggedNight>;
  log: DossierKilledWithKill["log"];
  link: LogLink | null;
};

function encounterKey(encounter: RaidCatalogueEncounter): string {
  return JSON.stringify([encounter.raidId, encounter.bossId]);
}

/**
 * The "killed with" marks a dossier's Raider.IO first kills draw beside its
 * guild history.
 *
 * Kills are grouped by UTC night, and within a night by boss and credited
 * guild. Each records which of its characters a Warcraft Logs kill of the
 * same character (by canonical id, so a fight logged under a former name
 * still counts, being attributed to the character it belongs to), the same
 * catalogue boss and the same UTC day places in a guild. A Warcraft Logs
 * kill naming no guild places the night in none. Both sides meet in the
 * catalogue, so a boss either side cannot place matches nothing, and a
 * Raider.IO boss the catalogue cannot place is left out, as it is from the
 * boss cards.
 */
export function collectKilledWithMarks(
  warcraftLogsKills: readonly KilledWithWarcraftLogsKill[],
  raiderIoKills: readonly KilledWithRaiderIoKill[]
): DossierKilledWithMark[] {
  if (raiderIoKills.length === 0) return [];
  const matchKey = (
    character: CharacterKey,
    encounter: RaidCatalogueEncounter,
    day: string
  ) =>
    JSON.stringify([
      canonicalCharacterId(character),
      encounterKey(encounter),
      day
    ]);
  const logged = new Map<string, Map<string, CharacterGuild>>();
  for (const kill of warcraftLogsKills) {
    if (!kill.guild) continue;
    const slugs = lookupRaiderIoBoss(kill.raidName, kill.bossName);
    const encounter = slugs
      ? lookupRaidEncounterByRaiderIoSlugs(slugs.raidSlug, slugs.bossSlug)
      : null;
    const day = utcDay(kill.killedAt);
    if (!encounter || !day) continue;
    const key = matchKey(kill.character, encounter, day);
    const guilds = logged.get(key) ?? new Map<string, CharacterGuild>();
    const id = guildIdentity(kill.guild);
    if (!guilds.has(id)) guilds.set(id, copyGuild(kill.guild));
    logged.set(key, guilds);
  }
  const nights = new Map<string, Map<string, Entry>>();
  for (const kill of raiderIoKills) {
    const day = utcDay(kill.killedAt);
    if (!day) continue;
    const encounter = lookupRaidEncounterByRaiderIoSlugs(
      kill.raidSlug,
      kill.bossSlug
    );
    if (!encounter) continue;
    // Credited as the boss card credits it: the guild on Raider.IO's log
    // when that was read, otherwise the guild on its kill list.
    const guild =
      kill.encounter.state === "read"
        ? kill.encounter.encounter.guild
        : kill.guild;
    const key = JSON.stringify([
      encounterKey(encounter),
      guild ? guildIdentity(guild) : null
    ]);
    const night = nights.get(day) ?? new Map<string, Entry>();
    const at = Date.parse(kill.killedAt);
    const entry: Entry = night.get(key) ?? {
      encounter,
      killedAt: kill.killedAt,
      at,
      guild: guild ? copyGuild(guild) : null,
      characters: new Map(),
      loggedNights: new Map(),
      log: kill.encounter.state,
      link: null
    };
    if (at < entry.at) {
      entry.at = at;
      entry.killedAt = kill.killedAt;
    }
    if (LOG_RANK[kill.encounter.state] > LOG_RANK[entry.log])
      entry.log = kill.encounter.state;
    // Characters sharing a kill may carry different logs of it; the
    // earliest shown one is linked, so the order they arrive in never shows.
    const link = logLink(kill, at);
    if (
      link &&
      (!entry.link ||
        link.at < entry.link.at ||
        (link.at === entry.link.at && link.id < entry.link.id))
    )
      entry.link = link;
    const characterId = canonicalCharacterId(kill.character);
    // The first spelling seen is kept, so the output never depends on order
    // beyond which spelling arrived first.
    if (!entry.characters.has(characterId))
      entry.characters.set(characterId, kill.character);
    for (const [id, loggedGuild] of logged.get(
      matchKey(kill.character, encounter, day)
    ) ?? []) {
      const nightKey = JSON.stringify([characterId, id]);
      if (!entry.loggedNights.has(nightKey))
        entry.loggedNights.set(nightKey, {
          character: entry.characters.get(characterId)!,
          guild: loggedGuild
        });
    }
    night.set(key, entry);
    nights.set(day, night);
  }
  return [...nights.entries()]
    .sort(([a], [b]) => text(a, b))
    .map(([date, kills]) => ({
      date,
      kills: [...kills.values()]
        .sort(
          (a, b) =>
            a.at - b.at ||
            a.encounter.bossOrder - b.encounter.bossOrder ||
            text(a.encounter.raidId, b.encounter.raidId) ||
            (a.guild === null || b.guild === null
              ? a.guild === b.guild
                ? 0
                : a.guild === null
                  ? 1
                  : -1
              : text(guildIdentity(a.guild), guildIdentity(b.guild)))
        )
        .map((kill) => ({
          raidName: kill.encounter.raidName,
          bossName: kill.encounter.bossName,
          killedAt: new Date(kill.at).toISOString(),
          guild: kill.guild,
          characters: [...kill.characters.values()].sort(byCharacter),
          loggedNights: [...kill.loggedNights.values()].sort(
            (a, b) =>
              byCharacter(a.character, b.character) ||
              text(guildIdentity(a.guild), guildIdentity(b.guild))
          ),
          log: kill.log,
          ...(kill.link ? { logUrl: kill.link.url } : {})
        }))
    }));
}
