import {
  currentContentEligibility,
  raidOffersMythicRankings,
  warcraftLogsRankingsZoneForEvidence,
  type WarcraftLogsRankingsZone
} from "@slashwho/domain";

/**
 * Whether collection ever asks for a kill's parses. A kill outside its raid's
 * current-content window is never shown, so it is never worth a request. An
 * unknown window is asked for: missing catalogue data must not silently
 * disable collection.
 *
 * The one answer for the plan that spends the requests and the check that
 * decides a character has none left, so neither can wait for the other.
 */
export function killParsesAreAsked(
  kill: Readonly<{ killedAt: string; raidName: string }>
): boolean {
  return currentContentEligibility(kill.killedAt, kill.raidName) !== false;
}

/** The rankings zone a kill makes worth a best-parse request, if any. */
export function askedRankingsZone(
  kill: Readonly<{
    killedAt: string;
    raidName: string;
    bossName?: string;
    journalBossId?: string | null;
  }>
): WarcraftLogsRankingsZone | null {
  if (!killParsesAreAsked(kill)) return null;
  const evidence = {
    raidName: kill.raidName,
    bossName: kill.bossName ?? "",
    journalBossId: kill.journalBossId ?? null
  };
  // A zone that cannot be placed as a raid from after Mythic difficulty
  // existed can never answer a Mythic rankings request. Warcraft Logs
  // refuses it with an error envelope, which carries no rankings array and
  // so read as schema drift -- and a troubled raid never goes terminal, so
  // the wasted request was re-paid on every run, forever (#351).
  if (!raidOffersMythicRankings(evidence)) return null;
  // `kill.raidId` is the in-game instance, or the report's zone when the
  // fight names none, so one raid arrives under two ids and Warcraft Logs
  // ranks neither reliably (#975). A raid with no known rankings zone costs
  // no request, and its best parse stays unavailable.
  return warcraftLogsRankingsZoneForEvidence(evidence);
}
