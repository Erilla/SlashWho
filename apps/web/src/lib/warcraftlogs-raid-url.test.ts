import { supportedRaidCatalogue } from "@slashwho/domain";
import { describe, expect, it } from "vitest";

import { warcraftLogsRaidUrl } from "./warcraftlogs-raid-url";

function catalogueBoss(raidName: string, bossName: string) {
  const raid = supportedRaidCatalogue().find(
    (item) => item.raidName === raidName
  );
  const boss = raid?.encounters.find((item) => item.bossName === bossName);
  if (!boss) throw new Error(`${raidName} / ${bossName} not catalogued`);
  return boss;
}

describe("raid link context", () => {
  const ryii = { region: "eu", realm: "silvermoon", name: "Ryii" } as const;
  // Catalogue ids, pinned by name: The Voidspire / Imperator Averzian, and
  // Nerub-ar Palace / Ulgrax the Devourer.
  const voidspire = catalogueBoss("The Voidspire", "Imperator Averzian");
  const nerubar = catalogueBoss("Nerub-ar Palace", "Ulgrax the Devourer");

  it("opens the bare profile outside a raid", () => {
    expect(warcraftLogsRaidUrl(ryii)).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii"
    );
  });

  it("opens a Warcraft Logs character on the boss's zone, encounter and difficulty", () => {
    expect(
      warcraftLogsRaidUrl(ryii, {
        raidId: voidspire.raidId,
        bossId: voidspire.bossId,
        difficulty: "mythic"
      })
    ).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii?zone=46&boss=3176&difficulty=5"
    );
    expect(
      warcraftLogsRaidUrl(ryii, {
        raidId: nerubar.raidId,
        bossId: nerubar.bossId,
        difficulty: "heroic"
      })
    ).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii?zone=38&boss=2902&difficulty=4"
    );
  });

  it("leaves the difficulty to Warcraft Logs when the context has none", () => {
    expect(
      warcraftLogsRaidUrl(ryii, {
        raidId: voidspire.raidId,
        bossId: voidspire.bossId
      })
    ).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii?zone=46&boss=3176"
    );
  });

  it("filters a raid of its own zone without a boss", () => {
    expect(
      warcraftLogsRaidUrl(ryii, {
        raidId: nerubar.raidId,
        difficulty: "mythic"
      })
    ).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii?zone=38&difficulty=5"
    );
  });

  // Break caught: a half-filled filter opens some other view and passes for
  // this one, so anything the snapshot cannot place keeps the bare profile.
  it.each([
    ["an unmapped raid", { raidId: "not-a-raid", difficulty: "mythic" }],
    [
      "a boss outside the raid",
      { raidId: nerubar.raidId, bossId: voidspire.bossId, difficulty: "mythic" }
    ],
    [
      "an unknown boss",
      { raidId: nerubar.raidId, bossId: "999999", difficulty: "mythic" }
    ],
    // Zone 46 shows three raids, so it is no raid-only view of one.
    [
      "a raid in a shared zone",
      { raidId: voidspire.raidId, difficulty: "mythic" }
    ]
  ] as const)("keeps the bare Warcraft Logs profile for %s", (_, context) => {
    expect(warcraftLogsRaidUrl(ryii, context)).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii"
    );
  });
});
