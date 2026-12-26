export const supportedRegions = ["us", "eu", "kr", "tw"] as const;

export type Region = (typeof supportedRegions)[number];

export type CharacterKey = Readonly<{
  region: Region;
  realm: string;
  name: string;
}>;

/**
 * A guild as named by an upstream character payload. It carries its own realm
 * and region because a character's guild need not sit on the character's realm.
 */
export type CharacterGuild = Readonly<{
  name: string;
  region: Region;
  realm: string;
}>;

const realmSlugPattern = /^[a-z0-9-]+$/;
const characterNamePattern = /^[\p{L}\p{M}'-]+$/u;

/**
 * Whether a key is in the canonical form every lookup uses: a supported
 * region, and a realm slug and name already lower-cased. Provider clients
 * check this before putting a key into a request.
 */
export function isValidCharacterKey(key: CharacterKey): boolean {
  return (
    supportedRegions.includes(key.region) &&
    realmSlugPattern.test(key.realm) &&
    characterNamePattern.test(key.name) &&
    key.realm === key.realm.toLocaleLowerCase("en-US") &&
    key.name === key.name.toLocaleLowerCase("en-US")
  );
}

/**
 * A realm slug as every key and Blizzard request spells it. Raider.IO and
 * Warcraft Logs slugs keep a realm's accents ("aggra-português"); Blizzard's
 * drop them ("aggra-portugues").
 */
export function foldRealm(realm: string): string {
  return realm
    .toLocaleLowerCase("en-US")
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

/** Whether a guild is named well enough to ask Blizzard for it. */
export function isValidGuild(guild: CharacterGuild): boolean {
  return (
    supportedRegions.includes(guild.region) &&
    realmSlugPattern.test(guild.realm) &&
    guild.name.trim().length > 0
  );
}

function invalidCharacterUrl(): never {
  throw new Error("invalid_character_url");
}

function parseAbsoluteHttpsUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return invalidCharacterUrl();
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return invalidCharacterUrl();
  }

  return url;
}

function parseCharacterPath(url: URL, expectedPrefix: string): CharacterKey {
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return invalidCharacterUrl();
  }
  const [prefix, ...rest] = parts;
  if (parts.length !== 4 || prefix?.toLowerCase() !== expectedPrefix) {
    return invalidCharacterUrl();
  }
  const [region, accentedRealm, name] = rest.map((part) =>
    part.toLocaleLowerCase("en-US")
  ) as [string, string, string];
  const realm = foldRealm(accentedRealm);
  if (
    !supportedRegions.includes(region as Region) ||
    !realmSlugPattern.test(realm) ||
    !characterNamePattern.test(name)
  ) {
    return invalidCharacterUrl();
  }
  return { region: region as Region, realm, name };
}

export function parseRaiderIoCharacterUrl(input: string): CharacterKey {
  const url = parseAbsoluteHttpsUrl(input);
  if (url.hostname !== "raider.io") return invalidCharacterUrl();
  return parseCharacterPath(url, "characters");
}

function parseWarcraftLogsCharacterUrl(url: URL): CharacterKey {
  return parseCharacterPath(url, "character");
}

/**
 * Hosts an applicant's Raider.IO link may use. Raider.IO also serves character
 * pages on `raiderio.com`, and either host with `www.`; the path is the same.
 */
export const applicantRaiderIoHosts: readonly string[] = [
  "raider.io",
  "www.raider.io",
  "raiderio.com",
  "www.raiderio.com"
];

/** Hosts an applicant's Warcraft Logs link may use; the bare host redirects. */
export const applicantWarcraftLogsHosts: readonly string[] = [
  "www.warcraftlogs.com",
  "warcraftlogs.com"
];

/**
 * Reads an applicant's character link on any accepted host. A link on an
 * alternative host names the same character as its canonical equivalent.
 */
export function parseApplicantCharacterUrl(input: string): CharacterKey {
  const url = parseAbsoluteHttpsUrl(input);
  if (applicantRaiderIoHosts.includes(url.hostname))
    return parseCharacterPath(url, "characters");
  if (applicantWarcraftLogsHosts.includes(url.hostname))
    return parseWarcraftLogsCharacterUrl(url);
  return invalidCharacterUrl();
}

/**
 * Reads the stable character ID from a Warcraft Logs `/character/id/<n>` URL,
 * or `undefined` for anything else. The ID names a character across renames
 * and realm transfers, but carries no name, realm or region: those have to be
 * resolved through Warcraft Logs before the character can be looked up
 * anywhere else, so it is deliberately not an applicant character URL.
 */
export function parseWarcraftLogsCharacterIdUrl(
  input: string
): number | undefined {
  let url: URL;
  try {
    url = parseAbsoluteHttpsUrl(input);
  } catch {
    return undefined;
  }
  if (!applicantWarcraftLogsHosts.includes(url.hostname)) return undefined;
  const parts = url.pathname.split("/").filter(Boolean);
  const [kind, idSegment, idText] = parts;
  if (
    parts.length !== 3 ||
    kind?.toLowerCase() !== "character" ||
    idSegment?.toLowerCase() !== "id" ||
    idText === undefined ||
    !/^[1-9][0-9]*$/.test(idText)
  ) {
    return undefined;
  }
  const id = Number(idText);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function toCharacterPath(key: CharacterKey): string {
  return `/characters/${key.region}/${key.realm}/${key.name}`;
}

export function toRaiderIoUrl(key: CharacterKey): string {
  return `https://raider.io${toCharacterPath(key)}`;
}
