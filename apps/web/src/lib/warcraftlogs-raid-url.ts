import { warcraftLogsRaidFilter } from "@slashwho/domain/warcraftlogs-raid-filters";

import {
  type RaidDifficulty,
  type RaidLinkContext,
  warcraftLogsCharacterUrl
} from "./dossier-path";

// The values the Warcraft Logs character page's own difficulty selector
// writes, read on 2026-11-28.
const warcraftLogsDifficulty: Readonly<Record<RaidDifficulty, number>> = {
  mythic: 5,
  heroic: 4,
  normal: 3,
  lfr: 1
};

/**
 * A character's Warcraft Logs profile, filtered to a raid when given one: that
 * raid's zone, the boss's encounter and the difficulty. A raid or boss the
 * generated zone snapshot cannot place gets the bare profile: a half-filled
 * filter would open some other view and pass for this one. See
 * docs/research/2026-11-28-issue-925-provider-link-filters.md.
 *
 * Apart from `dossier-path` because placing a raid takes the raid catalogue
 * and the zone snapshot, and every page's header builds plain profile links
 * (#835). Import it only where raids are shown.
 */
export function warcraftLogsRaidUrl(
  key: Parameters<typeof warcraftLogsCharacterUrl>[0],
  context?: RaidLinkContext
): string {
  const profile = warcraftLogsCharacterUrl(key);
  if (!context) return profile;
  const filter = warcraftLogsRaidFilter(context.raidId, context.bossId);
  if (!filter) return profile;
  const query = new URLSearchParams({ zone: String(filter.zoneId) });
  if (filter.encounterId !== null) {
    query.set("boss", String(filter.encounterId));
  }
  if (context.difficulty) {
    query.set("difficulty", String(warcraftLogsDifficulty[context.difficulty]));
  }
  return `${profile}?${query.toString()}`;
}
