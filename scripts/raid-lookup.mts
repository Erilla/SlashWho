import { raidTiers, warcraftLogsRaidFilter } from "@slashwho/domain";

import catalogue from "../packages/domain/src/raid-catalogue.generated.json" with { type: "json" };

/**
 * What `packages/domain/src/raid-lookup.ts` answers from, taken from the
 * catalogues' own functions. The ids are the Journal's, faction copies
 * included. A boss with no filter is left out, as the lookup reads it.
 */
export function buildRaidLookup() {
  return {
    tiers: raidTiers().map(({ raidNames, startsOn }) => ({
      raidNames,
      startsOn
    })),
    raids: catalogue.raids.map((raid) => ({
      raidId: raid.journalRaidId,
      zoneId: warcraftLogsRaidFilter(raid.journalRaidId)?.zoneId ?? null,
      bosses: raid.encounters.flatMap(({ journalBossId: bossId }) => {
        const filter = warcraftLogsRaidFilter(raid.journalRaidId, bossId);
        return filter ? [{ bossId, ...filter }] : [];
      })
    }))
  };
}
