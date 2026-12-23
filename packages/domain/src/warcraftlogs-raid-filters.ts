import {
  lookupJournalEncounter,
  lookupRaidByName,
  lookupRaidCurrentContentWindow,
  lookupRaidEncounterForEvidence,
  lookupRaidForEvidence,
  supportedRaidCatalogue,
  type RaidEvidenceIdentity
} from "./raid-catalogue";
import generatedSnapshot from "./warcraftlogs-zones.generated.json";

/**
 * A Warcraft Logs character page filter for one catalogued raid: the zone, and
 * the encounter when the filter is for a boss.
 */
export type WarcraftLogsRaidFilter = Readonly<{
  zoneId: number;
  encounterId: number | null;
}>;

/** The shape of `warcraftlogs-zones.generated.json`: ids and names only. */
export type WarcraftLogsZoneSnapshot = Readonly<{
  zones: readonly Readonly<{
    id: number;
    name: string;
    encounters: readonly Readonly<{ id: number; name: string }>[];
  }>[];
}>;

type Candidate = Readonly<{
  zoneId: number;
  encounterId: number;
  /** The zone is named after the encounter's own raid, not a shared tier. */
  zoneNamesRaid: boolean;
}>;

function placeEncounter(zoneName: string, encounterName: string) {
  return lookupRaidEncounterForEvidence({
    raidName: zoneName,
    bossName: encounterName,
    journalBossId: null
  });
}

/**
 * Every Warcraft Logs (zone, encounter) pair, placed in the catalogue exactly
 * as a kill logged under it would be (`lookupRaidEncounterForEvidence`).
 *
 * Warcraft Logs serves `journalID` as 0, so the names are the only join, and
 * reusing the evidence join means a link opens the boss the kill was shown
 * under. Dungeon, Torghast and Delve zones place nothing.
 */
function candidatesByBoss(snapshot: WarcraftLogsZoneSnapshot) {
  const byBoss = new Map<string, Candidate[]>();
  for (const zone of snapshot.zones) {
    const zoneRaid = lookupRaidByName(zone.name);
    for (const encounter of zone.encounters) {
      const placed = placeEncounter(zone.name, encounter.name);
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
}

/**
 * Zones that hold one catalogued raid and nothing else, keyed by that raid.
 *
 * Named after the raid is not enough: Warcraft Logs files The Tidebound Grotto
 * and The Unbinding of Kith'ix under "The Venomous Abyss", so that zone filter
 * shows three raids. A raid owns a zone only when every boss the zone places
 * is the raid's own.
 */
function zoneByRaid(snapshot: WarcraftLogsZoneSnapshot) {
  const zones = new Map<string, number | null>();
  for (const zone of snapshot.zones) {
    const raid = lookupRaidByName(zone.name);
    if (!raid) continue;
    const ownOnly = zone.encounters.every((encounter) => {
      const placed = placeEncounter(zone.name, encounter.name);
      return placed === null || placed.raidId === raid.raidId;
    });
    if (!ownOnly) continue;
    zones.set(raid.raidId, zones.has(raid.raidId) ? null : zone.id);
  }
  return zones;
}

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
 * Builds the resolver for one zone snapshot. Production uses the generated
 * file through `warcraftLogsRaidFilter`; tests pass fixtures to reach cases
 * the real snapshot does not hold, such as a boss that stays ambiguous.
 *
 * A boss filter needs its encounter; a boss Warcraft Logs lists under two
 * zones prefers the zone named after its own raid, and stays unresolved when
 * that still leaves more than one. A raid-only filter needs a zone of the
 * raid's own: the opening Midnight raids share "VS / DR / MQD", where a zone
 * filter would show all three, so they have none. `null` whenever any part is
 * missing -- a link carries a whole filter or none.
 */
export function createWarcraftLogsRaidFilter(
  snapshot: WarcraftLogsZoneSnapshot
) {
  const bossCandidates = candidatesByBoss(snapshot);
  const raidZones = zoneByRaid(snapshot);
  return function resolve(
    raidId: string,
    bossId?: string | null
  ): WarcraftLogsRaidFilter | null {
    if (bossId === undefined || bossId === null) {
      const zoneId = raidZones.get(raidId);
      return zoneId ? { zoneId, encounterId: null } : null;
    }
    const encounter = lookupJournalEncounter(bossId);
    if (!encounter || encounter.raidId !== raidId) return null;
    const candidates = bossCandidates.get(encounter.bossId) ?? [];
    const named = candidates.filter((candidate) => candidate.zoneNamesRaid);
    const chosen = uniqueCandidate(named.length > 0 ? named : candidates);
    return chosen
      ? { zoneId: chosen.zoneId, encounterId: chosen.encounterId }
      : null;
  };
}

/**
 * The Warcraft Logs filter for a catalogued raid, or for one of its bosses,
 * from the generated zone snapshot. See `createWarcraftLogsRaidFilter`.
 */
export const warcraftLogsRaidFilter =
  createWarcraftLogsRaidFilter(generatedSnapshot);

/**
 * The zone Warcraft Logs ranks a raid under, and that zone's own name. One
 * zone can rank several raids: 53, "The Venomous Abyss", also holds The
 * Tidebound Grotto's boss, and 46 holds the three opening Midnight raids.
 */
export type WarcraftLogsRankingsZone = Readonly<{
  zoneId: number;
  zoneName: string;
}>;

/**
 * Builds the rankings-zone lookups for one zone snapshot. A boss answers with
 * the zone its own filter opens. A boss without one falls back to its raid's
 * zone, and only when every mapped boss of the raid agrees on it.
 */
export function createWarcraftLogsRankingsZones(
  snapshot: WarcraftLogsZoneSnapshot
) {
  const filter = createWarcraftLogsRaidFilter(snapshot);
  const zones = new Map(
    snapshot.zones.map((zone) => [
      zone.id,
      Object.freeze({ zoneId: zone.id, zoneName: zone.name })
    ])
  );
  const byRaid = new Map<string, WarcraftLogsRankingsZone>();
  const raidsByZone = new Map<number, string[]>();
  for (const raid of supportedRaidCatalogue()) {
    const zoneIds = new Set(
      raid.encounters.flatMap((encounter) => {
        const placed = filter(raid.raidId, encounter.bossId);
        return placed ? [placed.zoneId] : [];
      })
    );
    for (const zoneId of zoneIds)
      raidsByZone.set(zoneId, [
        ...(raidsByZone.get(zoneId) ?? []),
        raid.raidId
      ]);
    const zone = zoneIds.size === 1 ? zones.get([...zoneIds][0]!) : undefined;
    if (zone) byRaid.set(raid.raidId, zone);
  }
  return {
    forRaid: (raidId: string): WarcraftLogsRankingsZone | null =>
      byRaid.get(raidId) ?? null,
    raidsIn: (zoneId: number): readonly string[] =>
      raidsByZone.get(zoneId) ?? [],
    forEvidence: (
      evidence: RaidEvidenceIdentity
    ): WarcraftLogsRankingsZone | null => {
      const encounter = lookupRaidEncounterForEvidence(evidence);
      const placed = encounter && filter(encounter.raidId, encounter.bossId);
      if (placed) return zones.get(placed.zoneId) ?? null;
      const raid = lookupRaidForEvidence(evidence);
      return raid ? (byRaid.get(raid.raidId) ?? null) : null;
    }
  };
}

const rankingsZones = createWarcraftLogsRankingsZones(generatedSnapshot);

/** The rankings zone holding a Journal raid, or null when none is known. */
export const warcraftLogsRankingsZoneForRaid = rankingsZones.forRaid;

/**
 * The rankings zone holding a kill's boss, or null when none is known.
 *
 * Never read it off the kill's `raidId`. That is the fight's in-game instance
 * (3004 for The Venomous Abyss), falling back to the report's zone, and
 * Warcraft Logs refuses rankings for an instance id (#975).
 */
export const warcraftLogsRankingsZoneForEvidence = rankingsZones.forEvidence;

/**
 * Whether every catalogued raid a rankings zone holds had closed by `at`. A
 * raid with no known window, or a zone holding no catalogued raid, is not.
 */
export function warcraftLogsRankingsZoneConcluded(
  zoneId: number,
  at: Date
): boolean {
  const raidIds = rankingsZones.raidsIn(zoneId);
  return (
    raidIds.length > 0 &&
    raidIds.every((raidId) => {
      const endsAt = lookupRaidCurrentContentWindow(raidId)?.endsAt;
      return endsAt != null && Date.parse(endsAt) <= at.getTime();
    })
  );
}

/**
 * The key a kill's tier bests are stored and settled under: its rankings
 * zone. A kill with none keeps its own `raidId`, which nothing asks rankings
 * for. The two never collide: see the test on the lowest raid instance id.
 */
export function tierBestRaidId(
  kill: Readonly<{
    raidId: string;
    raidName: string;
    bossName?: string | undefined;
    journalBossId?: string | null | undefined;
  }>
): string {
  const zone = warcraftLogsRankingsZoneForEvidence({
    raidName: kill.raidName,
    bossName: kill.bossName ?? "",
    journalBossId: kill.journalBossId ?? null
  });
  return zone ? String(zone.zoneId) : kill.raidId;
}
