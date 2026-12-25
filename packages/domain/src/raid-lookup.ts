import type { RaidTier } from "./raid-catalogue";
import lookup from "./raid-lookup.generated.json";
import type { WarcraftLogsRaidFilter } from "./warcraftlogs-raid-filters";

/**
 * The two answers a dossier page needs from the raid catalogues, written out
 * by `corepack pnpm generate:raid-lookup` so the browser does not download the
 * catalogues and work them out again on every load (#1030).
 *
 * Browser code imports these. Everything else keeps the functions of the same
 * name in `raid-catalogue` and `warcraftlogs-raid-filters`, which stay the
 * source: a test compares the two for every raid and boss.
 */
const tiers: readonly RaidTier[] = Object.freeze(
  lookup.tiers.map(({ raidNames, startsOn }) =>
    Object.freeze({
      name: raidNames.join(" / "),
      raidNames: Object.freeze(raidNames),
      startsOn
    })
  )
);

const filters = new Map(
  lookup.raids.map(({ raidId, zoneId, bosses }) => [
    raidId,
    {
      zoneId,
      bosses: new Map(bosses.map((boss) => [boss.bossId, boss]))
    }
  ])
);

/** Every catalogued raid tier, oldest first. */
export function raidTiers(): readonly RaidTier[] {
  return tiers;
}

/**
 * The Warcraft Logs filter for a catalogued raid, or for one of its bosses.
 * `null` whenever any part is unknown: a link carries a whole filter or none.
 */
export function warcraftLogsRaidFilter(
  raidId: string,
  bossId?: string | null
): WarcraftLogsRaidFilter | null {
  const raid = filters.get(raidId);
  if (!raid) return null;
  if (bossId === undefined || bossId === null)
    return raid.zoneId === null
      ? null
      : { zoneId: raid.zoneId, encounterId: null };
  const boss = raid.bosses.get(bossId);
  return boss ? { zoneId: boss.zoneId, encounterId: boss.encounterId } : null;
}
