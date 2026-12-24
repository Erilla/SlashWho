import type { CharacterKey } from "@slashwho/domain/character-key";

/**
 * Anything addressed as region, realm and name: a character key, a guild, or
 * what a visitor typed before it has been validated as either.
 */
type RealmScopedName = Readonly<{
  region: string;
  realm: string;
  name: string;
}>;

/**
 * `region/realm/name`, each segment encoded so a name outside ASCII survives
 * as its canonical key rather than bouncing through a route's redirect.
 */
export function characterPathSegments(key: RealmScopedName): string {
  return `${encodeURIComponent(key.region)}/${encodeURIComponent(key.realm)}/${encodeURIComponent(key.name)}`;
}

/** The dossier page for a character. */
export function dossierPath(key: CharacterKey): string {
  return `/dossiers/${characterPathSegments(key)}`;
}

/**
 * Where a link sits on the dossier: inside a catalogued raid's section, and on
 * one of its bosses when the row is a boss. `difficulty` is the evidence's own.
 */
export type RaidLinkContext = Readonly<{
  raidId: string;
  bossId?: string | undefined;
  difficulty?: RaidDifficulty | undefined;
}>;

export type RaidDifficulty = "mythic" | "heroic" | "normal" | "lfr";

/** A character's Warcraft Logs profile, which is also a valid research URL. */
export function warcraftLogsCharacterUrl(key: RealmScopedName): string {
  return `https://www.warcraftlogs.com/character/${characterPathSegments(key)}`;
}

/**
 * A character's Raider.IO profile, which is also a valid research URL.
 *
 * Never filtered to a raid: the page filters only by a Raider.IO tier number,
 * which no generated source carries (#925).
 */
export function raiderIoCharacterUrl(key: RealmScopedName): string {
  return `https://raider.io/characters/${characterPathSegments(key)}`;
}

/**
 * A guild's Raider.IO profile. A guild's path has a character's shape:
 * region, realm, then its name. The page takes no raid filter (#925).
 */
export function raiderIoGuildUrl(guild: RealmScopedName): string {
  return `https://raider.io/guilds/${characterPathSegments(guild)}`;
}

/**
 * A guild's Warcraft Logs profile. The page ignores raid filters; its filtered
 * views need a numeric guild id the dossier does not hold (#925).
 */
export function warcraftLogsGuildUrl(guild: RealmScopedName): string {
  return `https://www.warcraftlogs.com/guild/${characterPathSegments(guild)}`;
}
