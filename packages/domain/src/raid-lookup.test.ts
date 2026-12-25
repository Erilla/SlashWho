import { describe, expect, it } from "vitest";

import { guildTimelineSpans } from "./guild-history";
import catalogue from "./raid-catalogue.generated.json";
import { raidTiers as catalogueRaidTiers } from "./raid-catalogue";
import { raidTiers, warcraftLogsRaidFilter } from "./raid-lookup";
import { warcraftLogsRaidFilter as catalogueRaidFilter } from "./warcraftlogs-raid-filters";

// The lookup is generated from the catalogues these compare it with. A failure
// here usually means a catalogue changed after the lookup was last written.
const regenerate = "run `corepack pnpm generate:raid-lookup`";

// The Journal's own list, so it also holds the faction copies that the
// supported catalogue merges into one boss.
const raids = catalogue.raids.map((raid) => ({
  raidId: raid.journalRaidId,
  raidName: raid.raidName,
  bosses: raid.encounters.map((encounter) => ({
    bossId: encounter.journalBossId,
    bossName: encounter.bossName
  }))
}));

function tierOf(tiers: ReturnType<typeof raidTiers>, raidName: string) {
  return tiers.filter((tier) => tier.raidNames.includes(raidName));
}

describe("the browser's raid lookup", () => {
  it.each(raids)(
    "gives $raidName the tier, name and opening day the catalogue does",
    ({ raidName }) => {
      const expected = tierOf(catalogueRaidTiers(), raidName);
      expect(expected, raidName).toHaveLength(1);
      expect(
        tierOf(raidTiers(), raidName),
        `${raidName}: ${regenerate}`
      ).toEqual(expected);
    }
  );

  it("lists the catalogue's tiers in its order, and no others", () => {
    expect(raidTiers(), regenerate).toEqual(catalogueRaidTiers());
  });

  it.each(raids)(
    "opens $raidName and each of its bosses where the catalogue does",
    ({ raidId, raidName, bosses }) => {
      expect(
        warcraftLogsRaidFilter(raidId),
        `${raidName}: ${regenerate}`
      ).toEqual(catalogueRaidFilter(raidId));
      for (const { bossId, bossName } of bosses)
        expect(
          warcraftLogsRaidFilter(raidId, bossId),
          `${raidName} / ${bossName}: ${regenerate}`
        ).toEqual(catalogueRaidFilter(raidId, bossId));
    }
  );

  // Every pairing, so a boss filed under the wrong raid cannot pass by being
  // looked up only under the raid that holds it.
  it("refuses a boss asked for under any raid but its own", () => {
    for (const raid of raids)
      for (const other of raids) {
        if (other.raidId === raid.raidId) continue;
        for (const { bossId, bossName } of other.bosses)
          expect(
            warcraftLogsRaidFilter(raid.raidId, bossId),
            `${bossName} under ${raid.raidName}`
          ).toEqual(catalogueRaidFilter(raid.raidId, bossId));
      }
  });

  it.each(["", "999999", "constructor", "__proto__"])(
    "answers null for the unknown id %j",
    (id) => {
      const raid = raids[0]!;
      expect(warcraftLogsRaidFilter(id)).toBeNull();
      expect(warcraftLogsRaidFilter(id, raid.bosses[0]!.bossId)).toBeNull();
      expect(warcraftLogsRaidFilter(raid.raidId, id)).toBeNull();
    }
  );

  // Pinned by name, apart from the catalogue: transposed values agree with
  // themselves. The first four opened before Raider.IO's schedule starts, so
  // their dates are curated.
  it.each([
    ["Siege of Orgrimmar", "2013-09-10"],
    ["Highmaul", "2014-12-02"],
    ["Blackrock Foundry", "2015-02-03"],
    ["Hellfire Citadel", "2015-06-23"],
    ["The Emerald Nightmare", "2016-09-20"],
    ["Nerub-ar Palace", "2024-09-10"]
  ])("dates %s from %s", (raidName, startsOn) => {
    expect(tierOf(raidTiers(), raidName)).toMatchObject([{ startsOn }]);
  });

  it.each([
    ["The Voidspire", "Imperator Averzian", 46, 3176],
    ["The Venomous Abyss", "Nek'zali the Soulcoiler", 53, 3470],
    ["The Tidebound Grotto", "Nymrissa Wavecaller", 53, 3379],
    ["Nerub-ar Palace", "Ulgrax the Devourer", 38, 2902]
  ])(
    "places %s / %s in zone %i as encounter %i",
    (raidName, bossName, zoneId, encounterId) => {
      const raid = raids.find((item) => item.raidName === raidName);
      const boss = raid?.bosses.find((item) => item.bossName === bossName);
      expect(warcraftLogsRaidFilter(raid!.raidId, boss!.bossId)).toEqual({
        zoneId,
        encounterId
      });
    }
  );

  // What the guild timeline names: two nights from a raid's opening day.
  it.each(raids)(
    "names the same tier for a guild first seen in $raidName",
    ({ raidName }) => {
      const [tier] = tierOf(catalogueRaidTiers(), raidName);
      const character = { region: "eu", realm: "silvermoon", name: "ryii" };
      const next = new Date(Date.parse(tier!.startsOn) + 86_400_000);
      const history = [
        {
          guild: { name: "Rancour", region: "eu", realm: "draenor" },
          nights: [
            { date: tier!.startsOn, characters: [character] },
            { date: next.toISOString().slice(0, 10), characters: [character] }
          ]
        }
      ] as Parameters<typeof guildTimelineSpans>[0];
      const spans = guildTimelineSpans(history, { tiers: raidTiers() });
      expect(spans[0]?.tiers, raidName).toEqual([tier!.name]);
      expect(spans).toEqual(
        guildTimelineSpans(history, { tiers: catalogueRaidTiers() })
      );
    }
  );
});
