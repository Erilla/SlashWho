import { describe, expect, it } from "vitest";

import {
  lookupRaidBossByName,
  lookupRaidByName,
  supportedRaidCatalogue
} from "./raid-catalogue";
import {
  createWarcraftLogsRaidFilter,
  createWarcraftLogsRankingsZones,
  tierBestRaidId,
  warcraftLogsRaidFilter,
  warcraftLogsRankingsZoneForEvidence,
  warcraftLogsRankingsZoneConcluded,
  warcraftLogsRankingsZoneForRaid
} from "./warcraftlogs-raid-filters";
import snapshot from "./warcraftlogs-zones.generated.json";

function boss(raidName: string, bossName: string) {
  const encounter = lookupRaidBossByName(raidName, bossName);
  if (!encounter) throw new Error(`${raidName} / ${bossName} not catalogued`);
  return encounter;
}

function raidId(raidName: string): string {
  const raid = lookupRaidByName(raidName);
  if (!raid) throw new Error(`${raidName} not catalogued`);
  return raid.raidId;
}

describe("warcraftLogsRaidFilter", () => {
  // Pinned by name, from the Warcraft Logs character page selectors read on
  // 2026-11-28: a structural check passes over transposed ids.
  it.each([
    ["The Voidspire", "Imperator Averzian", 46, 3176],
    ["The Voidspire", "Vorasius", 46, 3177],
    ["The Venomous Abyss", "Nek'zali the Soulcoiler", 53, 3470],
    ["The Tidebound Grotto", "Nymrissa Wavecaller", 53, 3379],
    ["Sporefall", "Rotmire", 50, 3159],
    ["Manaforge Omega", "Plexus Sentinel", 44, 3129],
    ["Liberation of Undermine", "Vexie and the Geargrinders", 42, 3009],
    ["Nerub-ar Palace", "Ulgrax the Devourer", 38, 2902]
  ])(
    "places %s / %s in zone %i as encounter %i",
    (raidName, bossName, zoneId, encounterId) => {
      const encounter = boss(raidName, bossName);
      expect(
        warcraftLogsRaidFilter(encounter.raidId, encounter.bossId)
      ).toEqual({ zoneId, encounterId });
    }
  );

  // Break caught: Warcraft Logs also lists Ky'veza twice under "Delves"
  // (zone 41, encounters 3325 and 3326). Without the preference for the zone
  // named after her raid the boss is ambiguous; reversed, it opens a Delve.
  it("prefers the zone named after the boss's own raid", () => {
    const kyveza = boss("Nerub-ar Palace", "Nexus-Princess Ky'veza");
    expect(warcraftLogsRaidFilter(kyveza.raidId, kyveza.bossId)).toEqual({
      zoneId: 38,
      encounterId: 2920
    });
  });

  // The curated pre-Legion raids are matched by name like any other: a boss
  // whose Warcraft Logs name the evidence join cannot place stays bare.
  it("leaves an unplaced pre-Legion boss unmapped", () => {
    const protectors = boss("Siege of Orgrimmar", "The Fallen Protectors");
    expect(
      warcraftLogsRaidFilter(protectors.raidId, protectors.bossId)
    ).toBeNull();
  });

  // Warcraft Logs names the zone "Ny'alotha", which names no catalogued raid.
  it("gives a raid with no zone of its own no raid-only filter", () => {
    expect(
      warcraftLogsRaidFilter(raidId("Ny'alotha, the Waking City"))
    ).toBeNull();
  });

  it("gives a raid of its own zone a raid-only filter", () => {
    expect(warcraftLogsRaidFilter(raidId("Nerub-ar Palace"))).toEqual({
      zoneId: 38,
      encounterId: null
    });
    expect(warcraftLogsRaidFilter(raidId("Sporefall"))).toEqual({
      zoneId: 50,
      encounterId: null
    });
  });

  // Break caught: zone 46 shows The Voidspire, The Dreamrift and March on
  // Quel'Danas together, and zone 53 is named after The Venomous Abyss but
  // also holds two other raids. Neither is any one raid's view.
  it("gives a raid in a shared zone no raid-only filter", () => {
    expect(warcraftLogsRaidFilter(raidId("The Voidspire"))).toBeNull();
    expect(warcraftLogsRaidFilter(raidId("The Venomous Abyss"))).toBeNull();
    expect(warcraftLogsRaidFilter(raidId("The Tidebound Grotto"))).toBeNull();
  });

  // Warcraft Logs reports both Journal Grongs as one encounter, which the
  // evidence join cannot place either: no filter rather than the wrong one.
  it("leaves a boss the evidence join cannot place unmapped", () => {
    const grong = boss("Battle of Dazar'alor", "Grong, the Revenant");
    expect(warcraftLogsRaidFilter(grong.raidId, grong.bossId)).toBeNull();
  });

  it("refuses a boss outside the raid it is asked for", () => {
    const averzian = boss("The Voidspire", "Imperator Averzian");
    expect(
      warcraftLogsRaidFilter(raidId("Nerub-ar Palace"), averzian.bossId)
    ).toBeNull();
  });

  it("refuses an unknown raid or boss", () => {
    expect(warcraftLogsRaidFilter("999999")).toBeNull();
    expect(
      warcraftLogsRaidFilter(raidId("Nerub-ar Palace"), "999999")
    ).toBeNull();
  });

  // Not a census: a drifted snapshot or join would silently drop links, so a
  // large fall in coverage should fail here and be looked at.
  it("places nearly every catalogued boss", () => {
    const encounters = supportedRaidCatalogue().flatMap((raid) =>
      raid.encounters.map((encounter) =>
        warcraftLogsRaidFilter(raid.raidId, encounter.bossId)
      )
    );
    const placed = encounters.filter((filter) => filter !== null).length;
    expect(placed / encounters.length).toBeGreaterThan(0.9);
  });

  it("never maps two bosses of one raid to the same encounter", () => {
    for (const raid of supportedRaidCatalogue()) {
      const ids = raid.encounters
        .map((encounter) =>
          warcraftLogsRaidFilter(raid.raidId, encounter.bossId)
        )
        .filter((filter) => filter !== null)
        .map((filter) => `${filter.zoneId}:${filter.encounterId}`);
      expect(new Set(ids).size, raid.raidName).toBe(ids.length);
    }
  });

  // Break caught: the real snapshot has no boss that stays ambiguous, so these
  // fixtures are the only cover for refusing to pick one of several pairs.
  describe("with a fixture snapshot", () => {
    const ulgrax = boss("Nerub-ar Palace", "Ulgrax the Devourer");

    it("leaves a boss in two zones that name no raid unmapped", () => {
      const resolve = createWarcraftLogsRaidFilter({
        zones: [
          {
            id: 900,
            name: "Delves",
            encounters: [{ id: 9001, name: "Ulgrax the Devourer" }]
          },
          {
            id: 901,
            name: "Mythic+ Season 1",
            encounters: [{ id: 9002, name: "Ulgrax the Devourer" }]
          }
        ]
      });
      expect(resolve(ulgrax.raidId, ulgrax.bossId)).toBeNull();
    });

    it("leaves a boss in two zones that both name its raid unmapped", () => {
      const resolve = createWarcraftLogsRaidFilter({
        zones: [
          {
            id: 900,
            name: "Nerub-ar Palace",
            encounters: [{ id: 9001, name: "Ulgrax the Devourer" }]
          },
          {
            id: 901,
            name: "Nerub-ar Palace",
            encounters: [{ id: 9002, name: "Ulgrax the Devourer" }]
          }
        ]
      });
      expect(resolve(ulgrax.raidId, ulgrax.bossId)).toBeNull();
      expect(resolve(ulgrax.raidId)).toBeNull();
    });

    it("maps a boss listed once in a zone that names no raid", () => {
      const resolve = createWarcraftLogsRaidFilter({
        zones: [
          {
            id: 900,
            name: "Delves",
            encounters: [{ id: 9001, name: "Ulgrax the Devourer" }]
          }
        ]
      });
      expect(resolve(ulgrax.raidId, ulgrax.bossId)).toEqual({
        zoneId: 900,
        encounterId: 9001
      });
    });
  });

  it("comes from the generated Warcraft Logs zone snapshot", () => {
    expect(snapshot.source).toBe("warcraftlogs-world-data-zones");
  });
});

describe("Warcraft Logs rankings zones (#975)", () => {
  it("concludes a zone only once every raid it holds has closed", () => {
    const at = (time: string) => new Date(time);
    // Zone 46 holds three raids, all closed on 2026-08-19 at 23:00.
    expect(
      warcraftLogsRankingsZoneConcluded(46, at("2026-08-19T22:59:59.000Z"))
    ).toBe(false);
    expect(
      warcraftLogsRankingsZoneConcluded(46, at("2026-08-19T23:00:00.000Z"))
    ).toBe(true);
    // Zone 53 is open, and zone 9999 holds nothing the catalogue knows.
    for (const zoneId of [53, 9999])
      expect(
        warcraftLogsRankingsZoneConcluded(zoneId, at("2030-01-01T00:00:00Z"))
      ).toBe(false);
  });

  // Pinned by name: a structural check passes over transposed ids.
  it.each([
    ["The Venomous Abyss", 53],
    ["The Tidebound Grotto", 53],
    ["The Voidspire", 46],
    ["The Dreamrift", 46],
    ["March on Quel'Danas", 46],
    ["Sporefall", 50],
    ["Manaforge Omega", 44],
    ["Liberation of Undermine", 42],
    ["Nerub-ar Palace", 38],
    ["Ny'alotha, the Waking City", 24],
    ["Hellfire Citadel", 8]
  ])("ranks %s under zone %i", (raidName, zoneId) => {
    expect(warcraftLogsRankingsZoneForRaid(raidId(raidName))?.zoneId).toBe(
      zoneId
    );
  });

  it.each([
    ["The Venomous Abyss", "Nek'zali the Soulcoiler", 53],
    ["The Tidebound Grotto", "Nymrissa Wavecaller", 53],
    // In game names only its bosses place, and a combined report zone.
    ["Isle of Quel'Danas", "Belo'ren, Child of Al'ar", 46],
    ["VS / DR / MQD", "Imperator Averzian", 46],
    // A boss the evidence join cannot place takes its raid's zone.
    ["Nerub-ar Palace", "A Boss Under Another Name", 38]
  ])("ranks a kill in %s of %s under zone %i", (raidName, bossName, zoneId) => {
    const evidence = { raidName, bossName, journalBossId: null };
    expect(warcraftLogsRankingsZoneForEvidence(evidence)?.zoneId).toBe(zoneId);
    expect(tierBestRaidId({ raidId: "3004", ...evidence })).toBe(
      String(zoneId)
    );
  });

  it("knows no zone for a raid outside the catalogue", () => {
    const unknown = {
      raidName: "A Raid Nobody Has Catalogued",
      bossName: "Nobody",
      journalBossId: null
    };
    expect(warcraftLogsRankingsZoneForEvidence(unknown)).toBeNull();
    expect(warcraftLogsRankingsZoneForRaid("999999")).toBeNull();
    expect(tierBestRaidId({ raidId: "3999", ...unknown })).toBe("3999");
  });

  it("knows no zone for a raid the snapshot splits across two", () => {
    const nerubar = boss("Nerub-ar Palace", "Ulgrax the Devourer");
    const zones = createWarcraftLogsRankingsZones({
      zones: [
        {
          id: 900,
          name: "First Half",
          encounters: [{ id: 1, name: "Ulgrax the Devourer" }]
        },
        {
          id: 901,
          name: "Second Half",
          encounters: [{ id: 2, name: "Queen Ansurek" }]
        }
      ]
    });
    expect(zones.forRaid(nerubar.raidId)).toBeNull();
    expect(
      zones.forEvidence({
        raidName: "Nerub-ar Palace",
        bossName: "Queen Ansurek",
        journalBossId: null
      })
    ).toEqual({ zoneId: 901, zoneName: "Second Half" });
  });

  // Tier-best marks written before #975 are keyed by in-game instance, and
  // share a column with rankings zones. The oldest raid instance in the game,
  // Onyxia's Lair, is 249, and the oldest that can hold a Mythic kill is over
  // a thousand, so no mark can be taken for a rankings zone while every zone
  // id stays below. If Warcraft Logs numbers a raid zone past that, this
  // fails, and those old marks have to go before the snapshot is updated.
  it("never shares an id with an in-game raid instance", () => {
    const zoneIds = supportedRaidCatalogue().map(
      (raid) => warcraftLogsRankingsZoneForRaid(raid.raidId)?.zoneId ?? 0
    );
    expect(Math.max(...zoneIds)).toBeLessThan(249);
  });
});
