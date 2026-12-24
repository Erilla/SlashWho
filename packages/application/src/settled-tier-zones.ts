import {
  isNonRaidZone,
  raidTierConclusionForEvidence,
  tierBestRaidId,
  warcraftLogsRankingsZoneConcluded,
  warcraftLogsRankingsZoneForEvidence,
  type WarcraftLogsRankingsZone
} from "@slashwho/domain";

import { askedRankingsZone } from "./asked-parses";

type ZoneKill = Readonly<{
  raidId: string;
  raidName: string;
  killedAt: string;
  bossName?: string;
  journalBossId?: string | null;
}>;

export type FinishedTierZone = Readonly<{
  /** Set when a kill in the zone makes it worth a request. */
  asked?: Readonly<{ zone: WarcraftLogsRankingsZone; latestKilledAt: string }>;
}>;

/**
 * The zones among these kills whose rankings can no longer change, keyed as
 * tier bests are: every raid the catalogue places in the zone closed at least
 * the settle period ago, and every kill held in it is that old too.
 *
 * Judged on the whole zone rather than the raids seen in it, because the kills
 * may not be all there are. A scan that stopped short can hide a kill in a
 * newer raid of the same zone (#978).
 */
export function finishedTierZones(
  kills: Iterable<ZoneKill>,
  at: Date,
  settleMs: number
): ReadonlyMap<string, FinishedTierZone> {
  const settledBefore = new Date(at.getTime() - settleMs);
  const zones = new Map<string, FinishedTierZone>();
  const unfinished = new Set<string>();
  for (const kill of kills) {
    if (isNonRaidZone(kill.raidName, kill.bossName)) continue;
    const key = tierBestRaidId(kill);
    if (unfinished.has(key)) continue;
    const evidence = {
      raidName: kill.raidName,
      bossName: kill.bossName ?? "",
      journalBossId: kill.journalBossId ?? null
    };
    const zone = warcraftLogsRankingsZoneForEvidence(evidence);
    const concluded = zone
      ? warcraftLogsRankingsZoneConcluded(zone.zoneId, settledBefore)
      : raidTierConclusionForEvidence(evidence, settledBefore) === "concluded";
    // False for a kill that cannot be dated, which holds its zone open.
    if (!concluded || !(Date.parse(kill.killedAt) < settledBefore.getTime())) {
      unfinished.add(key);
      zones.delete(key);
      continue;
    }
    const seen = zones.get(key)?.asked;
    const asked = askedRankingsZone(kill);
    const latest =
      asked && (!seen || kill.killedAt > seen.latestKilledAt)
        ? { zone: asked, latestKilledAt: kill.killedAt }
        : seen;
    zones.set(key, latest ? { asked: latest } : {});
  }
  return zones;
}

/**
 * The finished zones a run leaves nothing to ask for, so they can be marked
 * for tier bests: read cleanly by this run, or already stored since the newest
 * kill it was asked for.
 *
 * Unlike every other mark this does not need a finished history scan. A zone's
 * answer covers all its bosses, whichever kills the scan reached, and most
 * characters whose scan stops at Warcraft Logs' page ceiling would otherwise
 * be asked for the same empty zone on every run (#978).
 */
export function settledTierZonesFrom(
  input: Readonly<{
    at: Date;
    settleMs: number;
    /** Everything held: this run's kills and the stored ones it did not read. */
    kills: Iterable<ZoneKill>;
    scanLimited: boolean;
    /** Zones this run asked for and got a clean answer from. */
    answered: readonly string[];
    troubled: readonly string[];
    collectedTierZones: ReadonlyMap<string, string>;
  }>
): readonly string[] {
  const answered = new Set(input.answered);
  const troubled = new Set(input.troubled);
  return [...finishedTierZones(input.kills, input.at, input.settleMs)]
    .filter(([key, { asked }]) => {
      if (troubled.has(key)) return false;
      if (answered.has(key)) return true;
      // Nothing held is worth a request. Only a finished scan can say so.
      if (!asked) return !input.scanLimited;
      const collectedAt = input.collectedTierZones.get(key);
      return collectedAt !== undefined && collectedAt > asked.latestKilledAt;
    })
    .map(([key]) => key)
    .sort((a, b) => a.localeCompare(b));
}
