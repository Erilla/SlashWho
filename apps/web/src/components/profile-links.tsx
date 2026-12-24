import type { CharacterKey } from "@slashwho/contracts";

import {
  type RaidLinkContext,
  raiderIoCharacterUrl,
  raiderIoGuildUrl,
  warcraftLogsGuildUrl
} from "../lib/dossier-path";
import { warcraftLogsRaidUrl } from "../lib/warcraftlogs-raid-url";
import { UpstreamIconLink } from "./upstream-icon-link";

type ProfileCharacter = Readonly<{
  key: CharacterKey;
  displayName: string;
}>;

type ProfileGuild = Readonly<{
  name: string;
  region: CharacterKey["region"];
  realm: string;
}>;

/**
 * A character's provider profiles. Inside a raid section, `context` opens each
 * provider already filtered to that raid and boss where the provider supports
 * it; everywhere else it is left out and the links are the bare profiles.
 */
export function CharacterProfileLinks({
  character,
  context
}: Readonly<{
  character: ProfileCharacter;
  context?: RaidLinkContext | undefined;
}>) {
  const { key, displayName } = character;
  return (
    <span className="profile-links">
      <UpstreamIconLink
        href={raiderIoCharacterUrl(key)}
        label={`View ${displayName} on Raider.IO`}
        source="raiderio"
      />
      <UpstreamIconLink
        href={warcraftLogsRaidUrl(key, context)}
        label={`View ${displayName} on Warcraft Logs`}
        source="warcraft_logs"
      />
    </span>
  );
}

/**
 * A guild's provider profiles. These take no raid context: neither provider's
 * guild page honours a raid filter (#925), so a raid section's guild links are
 * the bare profiles too.
 */
export function GuildProfileLinks({
  guild
}: Readonly<{ guild: ProfileGuild }>) {
  return (
    <span className="profile-links">
      <UpstreamIconLink
        href={raiderIoGuildUrl(guild)}
        label={`View ${guild.name} on Raider.IO`}
        source="raiderio"
      />
      <UpstreamIconLink
        href={warcraftLogsGuildUrl(guild)}
        label={`View ${guild.name} on Warcraft Logs`}
        source="warcraft_logs"
      />
    </span>
  );
}
