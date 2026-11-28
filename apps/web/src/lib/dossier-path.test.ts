import { supportedRaidCatalogue } from "@slashwho/domain";
import { describe, expect, it } from "vitest";

import {
  dossierPath,
  raiderIoCharacterUrl,
  raiderIoGuildUrl,
  warcraftLogsCharacterUrl,
  warcraftLogsGuildUrl
} from "./dossier-path";

it("builds the canonical dossier path for a character key", () => {
  expect(
    dossierPath({ region: "eu", realm: "tarren-mill", name: "ryii" })
  ).toBe("/dossiers/eu/tarren-mill/ryii");
});

it("encodes a name outside ASCII", () => {
  expect(dossierPath({ region: "eu", realm: "silvermoon", name: "rÿii" })).toBe(
    "/dossiers/eu/silvermoon/r%C3%BFii"
  );
});

it("builds encoded upstream profile URLs from the same segments", () => {
  const key = { region: "eu", realm: "silvermoon", name: "rÿii" } as const;
  expect(warcraftLogsCharacterUrl(key)).toBe(
    "https://www.warcraftlogs.com/character/eu/silvermoon/r%C3%BFii"
  );
  expect(raiderIoCharacterUrl(key)).toBe(
    "https://raider.io/characters/eu/silvermoon/r%C3%BFii"
  );
});

it("builds encoded upstream guild URLs from the same segments", () => {
  const guild = { region: "eu", realm: "silvermoon", name: "Pure Chaos" };
  expect(raiderIoGuildUrl(guild)).toBe(
    "https://raider.io/guilds/eu/silvermoon/Pure%20Chaos"
  );
  expect(warcraftLogsGuildUrl(guild)).toBe(
    "https://www.warcraftlogs.com/guild/eu/silvermoon/Pure%20Chaos"
  );
});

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
  const guild = { region: "eu", realm: "silvermoon", name: "SeriouslyCasual" };
  // Catalogue ids, pinned by name: The Voidspire / Imperator Averzian, and
  // Nerub-ar Palace / Ulgrax the Devourer.
  const voidspire = catalogueBoss("The Voidspire", "Imperator Averzian");
  const nerubar = catalogueBoss("Nerub-ar Palace", "Ulgrax the Devourer");

  it("opens a Warcraft Logs character on the boss's zone, encounter and difficulty", () => {
    expect(
      warcraftLogsCharacterUrl(ryii, {
        raidId: voidspire.raidId,
        bossId: voidspire.bossId,
        difficulty: "mythic"
      })
    ).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii?zone=46&boss=3176&difficulty=5"
    );
    expect(
      warcraftLogsCharacterUrl(ryii, {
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
      warcraftLogsCharacterUrl(ryii, {
        raidId: voidspire.raidId,
        bossId: voidspire.bossId
      })
    ).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii?zone=46&boss=3176"
    );
  });

  it("filters a raid of its own zone without a boss", () => {
    expect(
      warcraftLogsCharacterUrl(ryii, {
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
    expect(warcraftLogsCharacterUrl(ryii, context)).toBe(
      "https://www.warcraftlogs.com/character/eu/silvermoon/Ryii"
    );
  });

  it("keeps every link the providers cannot filter bare", () => {
    expect(raiderIoCharacterUrl(ryii)).toBe(
      "https://raider.io/characters/eu/silvermoon/Ryii"
    );
    expect(raiderIoGuildUrl(guild)).toBe(
      "https://raider.io/guilds/eu/silvermoon/SeriouslyCasual"
    );
    expect(warcraftLogsGuildUrl(guild)).toBe(
      "https://www.warcraftlogs.com/guild/eu/silvermoon/SeriouslyCasual"
    );
  });
});
