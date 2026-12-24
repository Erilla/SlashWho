import { isNonRaidZone } from "./dungeon-catalogue";
import {
  combinedMidnightZone,
  encounterRaiderIoBossSlug,
  lookupRaidByName,
  lookupRaidEncounterForEvidence,
  raiderIoBossSlug,
  raiderIoRaidSlugs
} from "./raid-catalogue";
import { boundedMemo, normalizedZoneName } from "./zone-names";

// Apart from the raid catalogue because it alone asks whether a zone is a
// dungeon. The dossier page loads the raid catalogue in the browser, and must
// not load the dungeon catalogue with it (#835).

/**
 * The Raider.IO raid and boss slugs a Warcraft Logs kill is ranked under.
 *
 * Placed exactly as the dossier places the kill, so the rank is asked about
 * the boss, and the raid, the kill is shown under. Warcraft Logs files kills
 * under zones no raid is named for (`Isle of Quel'Danas`, `Ny'alotha`,
 * `Zuldazar`) and under a sibling raid's name, so the slug is the placed
 * raid's, never the label's (#848).
 */
export function lookupRaiderIoBoss(
  raidName: string,
  bossName: string
): Readonly<{ raidSlug: string; bossSlug: string }> | null {
  return raiderIoBossByNames(JSON.stringify([raidName, bossName]));
}

const raiderIoBossByNames = boundedMemo(
  (key: string): Readonly<{ raidSlug: string; bossSlug: string }> | null => {
    const [raidName, bossName] = JSON.parse(key) as [string, string];
    // The dossier never shows a dungeon-zone kill, whatever its boss is called.
    if (isNonRaidZone(raidName, bossName)) return null;
    const encounter = lookupRaidEncounterForEvidence({
      raidName,
      bossName,
      journalBossId: null
    });
    // A zone naming no raid needs a placed boss. Inside a named raid, a boss
    // the catalogue cannot place falls back to that raid and the name as given.
    const raidSlug = encounter
      ? raiderIoRaidSlugs.get(encounter.raidId)
      : lookupRaidByName(raidName)?.raiderIoRaidSlug;
    if (!raidSlug) return null;
    // WCL stores the opening Midnight raids as a combined zone. Resolve only
    // bosses belonging to that tier, never one borrowed from another raid.
    if (
      normalizedZoneName(raidName) === combinedMidnightZone &&
      raidSlug !== "tier-mn-1"
    )
      return null;
    const bossSlug = encounter
      ? encounterRaiderIoBossSlug(encounter)
      : raiderIoBossSlug(bossName);
    return bossSlug ? Object.freeze({ raidSlug, bossSlug }) : null;
  }
);
