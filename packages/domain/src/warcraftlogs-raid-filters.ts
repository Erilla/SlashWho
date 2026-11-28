import {
  lookupJournalEncounter,
  lookupRaidByName,
  lookupRaidEncounterForEvidence
} from "./raid-catalogue";
import snapshot from "./warcraftlogs-zones.generated.json";

/**
 * A Warcraft Logs character page filter for one catalogued raid: the zone, and
 * the encounter when the filter is for a boss.
 */
export type WarcraftLogsRaidFilter = Readonly<{
  zoneId: number;
  encounterId: number | null;
}>;

type Candidate = Readonly<{
  zoneId: number;
  encounterId: number;
  /** The zone is named after the encounter's own raid, not a shared tier. */
  zoneNamesRaid: boolean;
}>;

/**
 * Every Warcraft Logs (zone, encounter) pair, placed in the catalogue exactly
 * as a kill logged under it would be (`lookupRaidEncounterForEvidence`).
 *
 * Warcraft Logs serves `journalID` as 0, so the names are the only join, and
 * reusing the evidence join means a link opens the boss the kill was shown
 * under. Dungeon, Torghast and Delve zones place nothing.
 */
const candidatesByBoss = (() => {
  const byBoss = new Map<string, Candidate[]>();
  for (const zone of snapshot.zones) {
    const zoneRaid = lookupRaidByName(zone.name);
    for (const encounter of zone.encounters) {
      const placed = lookupRaidEncounterForEvidence({
        raidName: zone.name,
        bossName: encounter.name,
        journalBossId: null
      });
      if (!placed) continue;
      const candidates = byBoss.get(placed.bossId) ?? [];
      candidates.push({
        zoneId: zone.id,
        encounterId: encounter.id,
        zoneNamesRaid: zoneRaid?.raidId === placed.raidId
      });
      byBoss.set(placed.bossId, candidates);
    }
  }
  return byBoss;
})();

/**
 * Zones that hold one catalogued raid and nothing else, keyed by that raid.
 *
 * Named after the raid is not enough: Warcraft Logs files The Tidebound Grotto
 * and The Unbinding of Kith'ix under "The Venomous Abyss", so that zone filter
 * shows three raids. A raid owns a zone only when every boss the zone places
 * is the raid's own.
 */
const zoneByRaid = (() => {
  const zones = new Map<string, number | null>();
  for (const zone of snapshot.zones) {
    const raid = lookupRaidByName(zone.name);
    if (!raid) continue;
    const ownOnly = zone.encounters.every((encounter) => {
      const placed = lookupRaidEncounterForEvidence({
        raidName: zone.name,
        bossName: encounter.name,
        journalBossId: null
      });
      return placed === null || placed.raidId === raid.raidId;
    });
    if (!ownOnly) continue;
    zones.set(raid.raidId, zones.has(raid.raidId) ? null : zone.id);
  }
  return zones;
})();

function uniqueCandidate(candidates: readonly Candidate[]): Candidate | null {
  const distinct = new Map(
    candidates.map((candidate) => [
      `${candidate.zoneId}:${candidate.encounterId}`,
      candidate
    ])
  );
  return distinct.size === 1 ? [...distinct.values()][0]! : null;
}

/**
 * The Warcraft Logs filter for a catalogued raid, or for one of its bosses.
 *
 * A boss filter needs its encounter; a boss Warcraft Logs lists under two
 * zones prefers the zone named after its own raid, and stays unresolved when
 * that still leaves more than one. A raid-only filter needs a zone of the
 * raid's own: the opening Midnight raids share "VS / DR / MQD", where a zone
 * filter would show all three, so they have none. `null` whenever any part is
 * missing -- a link carries a whole filter or none.
 */
export function warcraftLogsRaidFilter(
  raidId: string,
  bossId?: string | null
): WarcraftLogsRaidFilter | null {
  if (bossId === undefined || bossId === null) {
    const zoneId = zoneByRaid.get(raidId);
    return zoneId ? { zoneId, encounterId: null } : null;
  }
  const encounter = lookupJournalEncounter(bossId);
  if (!encounter || encounter.raidId !== raidId) return null;
  const candidates = candidatesByBoss.get(encounter.bossId) ?? [];
  const named = candidates.filter((candidate) => candidate.zoneNamesRaid);
  const chosen = uniqueCandidate(named.length > 0 ? named : candidates);
  return chosen
    ? { zoneId: chosen.zoneId, encounterId: chosen.encounterId }
    : null;
}
