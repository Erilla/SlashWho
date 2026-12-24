import { describe, expect, expectTypeOf, it } from "vitest";
import type { CharacterKey } from "./character-key";
import {
  buildApplicantDossier,
  type ApplicantDossier,
  type ApplicantDossierBoss,
  type DossierKillEvidence,
  type DossierLoggedEncounter,
  type DossierRaiderIoFirstKill,
  type DossierTierBestParse,
  type DossierWipeEvidence
} from "./applicant-dossier";
import { lookupRaiderIoBoss } from "./raid-catalogue";

const root: CharacterKey = { region: "eu", realm: "silvermoon", name: "ryii" };
const altKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "ryalts"
};
const rootCharacter = { key: root, displayName: "Ryii" };
const altCharacter = { key: altKey, displayName: "Ryalts" };
const usAltKey: CharacterKey = {
  region: "us",
  realm: "illidan",
  name: "ryalts"
};
const usAltCharacter = { key: usAltKey, displayName: "Ryalts-US" };

function verifiedKill(
  boss: ApplicantDossierBoss
): Extract<ApplicantDossierBoss, { state: "kill" }> {
  if (boss.state !== "kill") throw new Error("expected_verified_kill");
  return boss;
}

function kill(
  character: CharacterKey,
  overrides: Partial<DossierKillEvidence> = {}
): DossierKillEvidence {
  return {
    raidId: "nerubar-palace",
    raidName: "Nerubar's Palace",
    bossId: "queen-ansurek",
    bossName: "Queen Ansurek",
    journalBossId: null,
    bossOrder: 8,
    character,
    killedAt: "2024-10-01T20:00:00.000Z",
    guild: { name: "Example Guild", region: "eu", realm: "silvermoon" },
    historicWorldRank: 147,
    reportUrl: "https://www.warcraftlogs.com/reports/shared#fight=8",
    performance: {
      damage: { state: "unavailable" },
      healing: { state: "unavailable" },
      bossDamage: { state: "unavailable" }
    },
    ...overrides
  };
}

const rankingsUrl =
  "https://www.warcraftlogs.com/character/eu/silvermoon/ryii#zone=1273&boss=2902&difficulty=5";

function tierBest(
  character: CharacterKey,
  overrides: Partial<DossierTierBestParse> = {}
): DossierTierBestParse {
  return {
    raidName: "Nerubar's Palace",
    bossName: "Queen Ansurek",
    character,
    rankingsUrl,
    performance: {
      spec: {
        name: "Destruction",
        iconUrl:
          "https://wow.zamimg.com/images/wow/icons/medium/spell_shadow_rainoffire.jpg"
      },
      damage: { state: "available", percentile: 96.2 },
      healing: { state: "unavailable" },
      bossDamage: { state: "available", percentile: 91 }
    },
    ...overrides
  };
}

function wipe(
  character: CharacterKey,
  overrides: Partial<DossierWipeEvidence> = {}
): DossierWipeEvidence {
  return {
    raidId: "nerubar-palace",
    raidName: "Nerub-ar Palace",
    bossId: "sikran",
    bossName: "Sikran",
    journalBossId: "2599",
    bossOrder: 5,
    character,
    attemptedAt: "2024-09-01T20:00:00.000Z",
    reportUrl: "https://www.warcraftlogs.com/reports/wipe#fight=5",
    ...overrides
  };
}

describe("applicant dossier", () => {
  it("derives final-boss status from the raid catalogue", () => {
    expectTypeOf<"isFinalBoss">().not.toMatchTypeOf<
      keyof DossierKillEvidence
    >();
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [kill(root)],
      limitations: []
    });

    expect(dossier.raids[0]!.bosses[0]!.bossName).toBe("Queen Ansurek");
  });

  it("reports a limitation when a raid kill cannot be matched to the catalogue", () => {
    // Break caught: an unmatched raid zone used to drop the kill with no trace,
    // so a whole tier could read as unkilled and nothing in the dossier said
    // why. Dungeon fights are expected noise; a raid-shaped zone is not.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "9999",
          raidName: "Some Unreleased Raid",
          bossId: "8888",
          bossName: "Nobody In The Catalogue",
          journalBossId: null,
          killedAt: "2026-08-26T12:00:00.000Z"
        })
      ],
      wipes: [],
      completeWarcraftLogsCharacters: [root],
      limitations: []
    });

    expect(dossier.limitations).toContainEqual(
      expect.objectContaining({
        source: "warcraft_logs",
        character: root,
        code: "unmatched_encounter"
      })
    );
  });

  it("backfills a legacy Warcraft Logs Za'qul kill without a Journal ID", () => {
    // WCL's The Eternal Palace metadata maps encounter 2293 to journalID 0,
    // and calls the boss Za'qul rather than the Journal's longer name. Stored
    // evidence must become visible once the catalogue learns that alias.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "23",
          raidName: "The Eternal Palace",
          bossId: "2293",
          bossName: "Za'qul",
          journalBossId: null,
          killedAt: "2019-12-04T19:45:00.000Z",
          reportUrl:
            "https://www.warcraftlogs.com/reports/8Fgrh2QVX7v9CNdG#fight=2"
        })
      ],
      limitations: []
    });

    const zaqul = dossier.raids
      .find((raid) => raid.raidId === "1179")
      ?.bosses.find((boss) => boss.bossId === "2349");

    expect(zaqul).toMatchObject({
      state: "kill",
      bossName: "Za'qul, Harbinger of Ny'alotha",
      firstKill: {
        reportUrl:
          "https://www.warcraftlogs.com/reports/8Fgrh2QVX7v9CNdG#fight=2"
      }
    });
    expect(dossier.limitations).not.toContainEqual(
      expect.objectContaining({ code: "unmatched_encounter" })
    );
  });

  it("backfills a legacy Warcraft Logs Za'qul kill with an unusable Journal ID", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "23",
          raidName: "The Eternal Palace",
          bossId: "2293",
          bossName: "Za'qul",
          journalBossId: "2602",
          killedAt: "2019-12-04T19:45:00.000Z"
        })
      ],
      limitations: []
    });

    expect(
      dossier.raids
        .find((raid) => raid.raidId === "1179")
        ?.bosses.find((boss) => boss.bossId === "2349")
    ).toMatchObject({ state: "kill" });
  });

  it("backfills a raid-scoped legacy boss name without a special-case mapping", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "24",
          raidName: "Ny'alotha, the Waking City",
          bossId: "2329",
          bossName: "Wrathion",
          journalBossId: null,
          killedAt: "2020-02-04T19:45:00.000Z"
        })
      ],
      limitations: []
    });

    expect(
      dossier.raids
        .find((raid) => raid.raidId === "1180")
        ?.bosses.find((boss) => boss.bossId === "2368")
    ).toMatchObject({
      state: "kill",
      bossName: "Wrathion, the Black Emperor"
    });
  });

  it("files One-Armed Bandit evidence under Journal boss 2644 whichever way it is spelled", () => {
    // Break caught: Warcraft Logs drops the Journal's leading "The" and serves
    // journalID 0, so all 3,741 stored kills and every wipe on test were
    // withheld as unmatched, and the boss read as incomplete (#634).
    const undermine = (bossName: string, fight: number) =>
      kill(root, {
        raidId: "42",
        raidName: "Liberation of Undermine",
        bossId: "3014",
        bossName,
        journalBossId: null,
        killedAt: `2025-04-0${fight}T20:00:00.000Z`,
        reportUrl: `https://www.warcraftlogs.com/reports/bandit${fight}#fight=${fight}`
      });
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        undermine("One-Armed Bandit", 1),
        undermine("The One-Armed Bandit", 2)
      ],
      wipes: [
        wipe(root, {
          raidId: "42",
          raidName: "Liberation of Undermine",
          bossId: "3014",
          bossName: "One-Armed Bandit",
          journalBossId: null,
          attemptedAt: "2025-03-30T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/banditwipe#fight=4"
        })
      ],
      tierBests: [
        tierBest(root, {
          raidName: "Liberation of Undermine",
          bossName: "One-Armed Bandit"
        })
      ],
      completeWarcraftLogsCharacters: [root],
      limitations: []
    });

    const bandit = verifiedKill(
      dossier.raids
        .find((raid) => raid.raidId === "1296")!
        .bosses.find((boss) => boss.bossId === "2644")!
    );
    expect(bandit.bossName).toBe("The One-Armed Bandit");
    expect(bandit.firstKills.map((entry) => entry.reportUrl)).toEqual(
      expect.arrayContaining([
        "https://www.warcraftlogs.com/reports/bandit1#fight=1",
        "https://www.warcraftlogs.com/reports/bandit2#fight=2"
      ])
    );
    expect((bandit.wipes ?? []).map((entry) => entry.reportUrl)).toEqual([
      "https://www.warcraftlogs.com/reports/banditwipe#fight=4"
    ]);
    expect(bandit.bestParses).not.toEqual([]);
    expect(dossier.limitations).not.toContainEqual(
      expect.objectContaining({ code: "unmatched_encounter" })
    );
  });

  it("shows a Jadefire Masters kill on the one Jadefire Masters card", () => {
    // Break caught: the Journal's Horde and Alliance copies share the name, so
    // the kill matched neither; the dossier showed two empty cards and listed
    // the kill as an unmatched encounter.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "21",
          raidName: "Battle of Dazar'alor",
          bossId: "2266",
          bossName: "Jadefire Masters",
          journalBossId: null,
          killedAt: "2019-02-20T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/jadefire#fight=3"
        })
      ],
      wipes: [],
      completeWarcraftLogsCharacters: [root],
      limitations: []
    });

    const jadefire = dossier.raids
      .find((raid) => raid.raidId === "1176")!
      .bosses.filter((boss) => boss.bossName === "Jadefire Masters");
    expect(jadefire).toHaveLength(1);
    expect(jadefire[0]).toMatchObject({
      state: "kill",
      bossId: "2323",
      firstKill: {
        reportUrl: "https://www.warcraftlogs.com/reports/jadefire#fight=3"
      }
    });
    expect(dossier.limitations).not.toContainEqual(
      expect.objectContaining({ code: "unmatched_encounter" })
    );
  });

  it("places kills from Warcraft Logs' Ny'alotha zone by boss, whichever raid they belong to", () => {
    // Warcraft Logs' `Ny'alotha` names no Journal raid and carries other
    // raids' kills too. Wrathion and Prophet Skitra, 3,373 kills on test, were
    // withheld because neither WCL name is the Journal's; Sivara must stay in
    // The Eternal Palace.
    const nyalotha = (bossName: string, fight: number) =>
      kill(root, {
        raidId: "24",
        raidName: "Ny'alotha",
        bossId: `wcl-${fight}`,
        bossName,
        journalBossId: null,
        killedAt: `2020-02-0${fight}T20:00:00.000Z`,
        reportUrl: `https://www.warcraftlogs.com/reports/nyalotha${fight}#fight=${fight}`
      });
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        nyalotha("Wrathion", 1),
        nyalotha("Prophet Skitra", 2),
        {
          ...nyalotha("Abyssal Commander Sivara", 3),
          killedAt: "2019-08-01T20:00:00.000Z"
        }
      ],
      limitations: []
    });

    const placed = dossier.raids.flatMap((raid) =>
      raid.bosses.map((boss) => [raid.raidId, boss.bossId, boss.state])
    );
    expect(placed).toEqual(
      expect.arrayContaining([
        ["1180", "2368", "kill"],
        ["1180", "2369", "kill"],
        ["1179", "2352", "kill"]
      ])
    );
    expect(dossier.limitations).not.toContainEqual(
      expect.objectContaining({ code: "unmatched_encounter" })
    );
  });

  it("stays silent about a Mythic dungeon it already knows is not a raid", () => {
    // Break caught: `unmatched_encounter` was live on all eight collected
    // characters, and it was Mythic dungeons raising it -- a dungeon boss
    // shares a difficulty with a raid boss, so the scan stored them. The
    // limitation is for evidence going missing, and a dungeon is not missing
    // raid evidence (#346).
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "2290",
          raidName: "Mists of Tirna Scithe",
          bossId: "2419",
          bossName: "Ingra Maloch",
          journalBossId: null,
          killedAt: "2024-10-18T21:18:31.270Z"
        })
      ],
      wipes: [],
      completeWarcraftLogsCharacters: [root],
      limitations: []
    });

    expect(dossier.limitations).not.toContainEqual(
      expect.objectContaining({ code: "unmatched_encounter" })
    );
  });

  it("retains Mythic Tidebound Grotto kills inside its reviewed content window", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      // Shaped from the real Warcraft Logs payloads for these two reports. Both
      // are filed under the Mythic+ season zone, so the raid name arrives from
      // the fight's own game zone and no journal id is available at all — the
      // catalogue has to place the boss by name.
      kills: [
        kill(root, {
          raidId: "2987",
          raidName: "The Tidebound Grotto",
          bossId: "3379",
          bossName: "Nymrissa Wavecaller",
          journalBossId: null,
          bossOrder: 3379,
          killedAt: "2026-08-19T00:00:00.000Z",
          reportUrl:
            "https://www.warcraftlogs.com/reports/V8LFB9HjR4pZYrb6#fight=27"
        }),
        kill(root, {
          raidId: "2987",
          raidName: "The Tidebound Grotto",
          bossId: "3379",
          bossName: "Nymrissa Wavecaller",
          journalBossId: null,
          bossOrder: 3379,
          killedAt: "2026-08-26T12:00:00.000Z",
          reportUrl:
            "https://www.warcraftlogs.com/reports/Aqc9zw1dg7jpmLkZ#fight=23"
        })
      ],
      wipes: [],
      completeWarcraftLogsCharacters: [root],
      limitations: []
    });

    const boss = dossier.raids.find((raid) => raid.raidId === "1317")
      ?.bosses[0];
    expect(boss).toMatchObject({
      state: "kill",
      firstKill: {
        reportUrl:
          "https://www.warcraftlogs.com/reports/V8LFB9HjR4pZYrb6#fight=27"
      }
    });
    if (boss?.state !== "kill") throw new Error("expected_kill");
    expect(boss.firstKills.map((entry) => entry.reportUrl)).toEqual(
      expect.arrayContaining([
        "https://www.warcraftlogs.com/reports/V8LFB9HjR4pZYrb6#fight=27",
        "https://www.warcraftlogs.com/reports/Aqc9zw1dg7jpmLkZ#fight=23"
      ])
    );
  });

  it("shows a Tidebound Grotto kill Warcraft Logs filed under The Venomous Abyss", () => {
    // Break caught: ranking zone 53 is named for The Venomous Abyss but also
    // holds Nymrissa Wavecaller. The known raid name stopped the lookup before
    // the boss's unique name was tried, so the kill was withheld as unmatched
    // and the reviewer saw "could not match to a known raid boss" (#729).
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "53",
          raidName: "The Venomous Abyss",
          bossId: "3379",
          bossName: "Nymrissa Wavecaller",
          journalBossId: null,
          bossOrder: 3379,
          killedAt: "2026-08-26T12:00:00.000Z",
          reportUrl:
            "https://www.warcraftlogs.com/reports/Aqc9zw1dg7jpmLkZ#fight=23"
        })
      ],
      wipes: [],
      completeWarcraftLogsCharacters: [root],
      limitations: []
    });

    expect(dossier.limitations).not.toContainEqual(
      expect.objectContaining({ code: "unmatched_encounter" })
    );
    const raid = dossier.raids.find((entry) => entry.raidId === "1317");
    expect(raid?.raidName).toBe("The Tidebound Grotto");
    expect(raid?.bosses[0]).toMatchObject({
      state: "kill",
      bossId: "2849",
      bossName: "Nymrissa Wavecaller"
    });
    expect(
      dossier.raids
        .find((entry) => entry.raidId === "1320")
        ?.bosses.some((boss) => boss.bossName === "Nymrissa Wavecaller")
    ).toBe(false);
  });

  it("aggregates the full catalogue with kill, wipe, no-log, and incomplete precedence", () => {
    // Break caught: missing kills must neither erase concrete wipes nor turn a
    // partial linked-character scan into negative evidence.
    const complete = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(altKey, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      wipes: [
        wipe(root),
        wipe(altKey),
        wipe(root, {
          bossName: "Queen Ansurek",
          journalBossId: "2602",
          bossOrder: 8
        })
      ],
      completeWarcraftLogsCharacters: [root, altKey],
      limitations: []
    });
    const nerubar = complete.raids.find(
      (raid) => raid.raidName === "Nerub-ar Palace"
    )!;
    expect(nerubar.bosses.map((boss) => boss.bossOrder)).toEqual(
      [...nerubar.bosses].map((boss) => boss.bossOrder).sort((a, b) => a - b)
    );
    expect(
      nerubar.bosses.find((boss) => boss.bossName === "Queen Ansurek")
    ).toMatchObject({ state: "kill" });
    expect(
      nerubar.bosses.find(
        (boss) => boss.bossName === "Sikran, Captain of the Sureki"
      )
    ).toMatchObject({
      state: "wipe",
      wipe: { characters: [root, altKey] }
    });
    expect(nerubar.bosses.find((boss) => boss.bossOrder === 1)).toMatchObject({
      state: "no_logs"
    });

    const partial = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [],
      wipes: [],
      completeWarcraftLogsCharacters: [root],
      limitations: [
        { source: "warcraft_logs", character: altKey, code: "private" }
      ]
    });
    expect(partial.raids[0]?.bosses[0]).toMatchObject({ state: "incomplete" });
  });

  it("aggregates fight parses by displayed event and boss", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, {
          reportUrl: "https://www.warcraftlogs.com/reports/b#fight=8",
          performance: {
            damage: { state: "available", percentile: 90 },
            healing: { state: "unavailable" },
            bossDamage: { state: "not_applicable" }
          }
        }),
        kill(root, {
          killedAt: "2024-10-01T20:00:01.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/a#fight=8",
          performance: {
            damage: { state: "available", percentile: 90 },
            healing: { state: "not_applicable" },
            bossDamage: { state: "unavailable" }
          }
        }),
        kill(altKey, {
          killedAt: "2024-10-01T20:00:02.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/c#fight=8",
          performance: {
            damage: { state: "available", percentile: 73 },
            healing: { state: "available", percentile: 88 },
            bossDamage: { state: "available", percentile: 66 }
          }
        }),
        kill(root, {
          killedAt: "2024-10-02T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/d#fight=8",
          performance: {
            damage: { state: "available", percentile: 95 },
            healing: { state: "available", percentile: 70 },
            bossDamage: { state: "available", percentile: 92 }
          }
        }),
        kill(altKey, {
          killedAt: "2024-10-02T20:00:01.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/e#fight=8",
          performance: {
            damage: { state: "available", percentile: 72 },
            healing: { state: "available", percentile: 99 },
            bossDamage: { state: "available", percentile: 67 }
          }
        })
      ],
      limitations: []
    });

    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    expect(boss.firstKill.parses).toEqual([
      {
        character: "Ryii",
        damage: {
          state: "available",
          percentile: 90,
          reportUrl: "https://www.warcraftlogs.com/reports/a#fight=8"
        },
        healing: { state: "not_applicable" },
        bossDamage: { state: "not_applicable" }
      },
      {
        character: "Ryalts",
        damage: {
          state: "available",
          percentile: 73,
          reportUrl: "https://www.warcraftlogs.com/reports/c#fight=8"
        },
        healing: {
          state: "available",
          percentile: 88,
          reportUrl: "https://www.warcraftlogs.com/reports/c#fight=8"
        },
        bossDamage: {
          state: "available",
          percentile: 66,
          reportUrl: "https://www.warcraftlogs.com/reports/c#fight=8"
        }
      }
    ]);
    expect(boss.bestParses).toEqual([
      {
        character: "Ryii",
        damage: {
          state: "available",
          percentile: 95,
          reportUrl: "https://www.warcraftlogs.com/reports/d#fight=8"
        },
        healing: {
          state: "available",
          percentile: 70,
          reportUrl: "https://www.warcraftlogs.com/reports/d#fight=8"
        },
        bossDamage: {
          state: "available",
          percentile: 92,
          reportUrl: "https://www.warcraftlogs.com/reports/d#fight=8"
        }
      },
      {
        character: "Ryalts",
        damage: {
          state: "available",
          percentile: 73,
          reportUrl: "https://www.warcraftlogs.com/reports/c#fight=8"
        },
        healing: {
          state: "available",
          percentile: 99,
          reportUrl: "https://www.warcraftlogs.com/reports/e#fight=8"
        },
        bossDamage: {
          state: "available",
          percentile: 67,
          reportUrl: "https://www.warcraftlogs.com/reports/e#fight=8"
        }
      }
    ]);
  });

  it("keeps the chronological first kill's metadata and parses as one event", () => {
    // Break caught: latest-first display ordering could combine a later event's
    // provenance with the oldest event's parses in the top first-kill summary.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, {
          killedAt: "2024-10-01T20:00:00.000Z",
          guild: { name: "Earliest", region: "eu", realm: "silvermoon" },
          historicWorldRank: 47,
          reportUrl: "https://www.warcraftlogs.com/reports/earliest#fight=8",
          performance: {
            damage: { state: "available", percentile: 77 },
            healing: { state: "not_applicable" },
            bossDamage: { state: "unavailable" }
          }
        }),
        kill(altKey, {
          killedAt: "2024-10-02T20:00:00.000Z",
          guild: { name: "Later", region: "eu", realm: "draenor" },
          historicWorldRank: 12,
          reportUrl: "https://www.warcraftlogs.com/reports/later#fight=9",
          performance: {
            damage: { state: "available", percentile: 99 },
            healing: { state: "not_applicable" },
            bossDamage: { state: "unavailable" }
          }
        })
      ],
      limitations: []
    });

    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    expect(boss.firstKills.map((event) => event.reportUrl)).toEqual([
      "https://www.warcraftlogs.com/reports/later#fight=9",
      "https://www.warcraftlogs.com/reports/earliest#fight=8"
    ]);
    expect(boss.firstKill).toMatchObject({
      killedAt: "2024-10-01T20:00:00.000Z",
      guild: { name: "Earliest", region: "eu", realm: "silvermoon" },
      historicWorldRank: 47,
      reportUrl: "https://www.warcraftlogs.com/reports/earliest#fight=8",
      characters: [root],
      parses: [
        {
          character: "Ryii",
          damage: {
            state: "available",
            percentile: 77,
            reportUrl: "https://www.warcraftlogs.com/reports/earliest#fight=8"
          }
        }
      ]
    });
    expect(boss.bestParses[1]).toMatchObject({
      character: "Ryalts",
      damage: {
        state: "available",
        percentile: 99,
        reportUrl: "https://www.warcraftlogs.com/reports/later#fight=9"
      }
    });
  });

  it("formats parse character labels without changing canonical attribution", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [{ key: root, displayName: "rYII" }],
      kills: [kill(root)],
      limitations: []
    });

    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    expect(boss.bestParses[0]?.character).toBe("Ryii");
    expect(boss.firstKill.characters).toEqual([root]);
  });

  it("keeps same-named characters' boss parses independent", () => {
    const sameNamedAlt: CharacterKey = {
      region: "us",
      realm: "illidan",
      name: "ryii"
    };
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, { key: sameNamedAlt, displayName: "Ryii" }],
      kills: [
        kill(root, {
          reportUrl: "https://www.warcraftlogs.com/reports/root#fight=8",
          performance: {
            damage: { state: "available", percentile: 90 },
            healing: { state: "unavailable" },
            bossDamage: { state: "unavailable" }
          }
        }),
        kill(sameNamedAlt, {
          killedAt: "2024-10-02T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/alt#fight=8",
          performance: {
            damage: { state: "available", percentile: 70 },
            healing: { state: "unavailable" },
            bossDamage: { state: "unavailable" }
          }
        })
      ],
      limitations: []
    });

    expect(
      verifiedKill(dossier.raids[0]!.bosses[0]!).bestParses.map(
        (parse) => parse.damage
      )
    ).toEqual([
      {
        state: "available",
        percentile: 90,
        reportUrl: "https://www.warcraftlogs.com/reports/root#fight=8"
      },
      {
        state: "available",
        percentile: 70,
        reportUrl: "https://www.warcraftlogs.com/reports/alt#fight=8"
      }
    ]);
  });

  it("credits shared earliest evidence and propagates limitations", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, { killedAt: "2024-10-01T21:00:00.000Z" }),
        kill(altKey),
        kill(altKey, { killedAt: "2024-10-02T20:00:00.000Z" })
      ],
      limitations: [
        { source: "warcraft_logs", character: altKey, code: "private" }
      ]
    });
    expect(dossier.raids[0]?.cuttingEdge).toBeNull();
    expect(
      verifiedKill(dossier.raids[0]!.bosses[0]!).firstKill.characters
    ).toEqual([root, altKey]);
    expect(dossier.limitations[0]?.code).toBe("private");
  });

  it("attaches all boss wipes after kill evidence from newest to oldest", () => {
    // Break caught: a confirmed kill could discard its wipes or leave them in
    // source order, hiding the most recent progression attempt.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      wipes: [
        wipe(root, {
          bossName: "Queen Ansurek",
          journalBossId: "2602",
          bossOrder: 8,
          attemptedAt: "2024-10-02T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/older#fight=2"
        }),
        wipe(root, {
          bossName: "Queen Ansurek",
          journalBossId: "2602",
          bossOrder: 8,
          attemptedAt: "2024-10-04T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/latest#fight=4"
        })
      ],
      limitations: []
    });

    const raid = dossier.raids.find(
      (candidate) => candidate.raidName === "Nerub-ar Palace"
    )!;
    const boss = raid.bosses.find(
      (candidate) => candidate.bossName === "Queen Ansurek"
    )!;
    expect(verifiedKill(boss).wipes).toMatchObject([
      { attemptedAt: "2024-10-04T20:00:00.000Z" },
      { attemptedAt: "2024-10-02T20:00:00.000Z" }
    ]);
  });

  it("hides wipes from the same report when building a kill boss", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Nerub-ar Palace",
          bossName: "Queen Ansurek",
          journalBossId: "2602",
          bossOrder: 8,
          reportUrl: "https://www.warcraftlogs.com/reports/shared#fight=2"
        })
      ],
      wipes: [
        wipe(root, {
          bossName: "Queen Ansurek",
          journalBossId: "2602",
          bossOrder: 8,
          attemptedAt: "2024-10-02T21:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/shared#fight=1"
        }),
        wipe(root, {
          bossName: "Sikran",
          journalBossId: "2599",
          bossOrder: 5,
          attemptedAt: "2024-10-02T22:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/other#fight=3"
        })
      ],
      limitations: []
    });

    const raid = dossier.raids.find(
      (candidate) => candidate.raidName === "Nerub-ar Palace"
    )!;
    const queen = verifiedKill(
      raid.bosses.find((candidate) => candidate.bossName === "Queen Ansurek")!
    );
    expect(queen.wipes).toEqual([]);
    expect(
      raid.bosses.find(
        (candidate) => candidate.bossName === "Sikran, Captain of the Sureki"
      )
    ).toMatchObject({ state: "wipe" });
  });

  it("fixes which wipes each branch gives a killed boss (#828)", () => {
    // The two branches filter differently today: the catalogue branch leaves
    // out the kill's own report, the plain raid branch leaves out nothing.
    // Each builds its own list, so neither may be fed the other's.
    const characters = [rootCharacter];
    const kills = [
      kill(root, {
        raidName: "Nerub-ar Palace",
        bossName: "Queen Ansurek",
        journalBossId: "2602",
        bossOrder: 8,
        reportUrl: "https://www.warcraftlogs.com/reports/shared#fight=2"
      })
    ];
    const wipes = [
      wipe(root, {
        bossName: "Queen Ansurek",
        journalBossId: "2602",
        bossOrder: 8,
        attemptedAt: "2024-10-02T21:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/shared#fight=1"
      }),
      wipe(root, {
        bossName: "Queen Ansurek",
        journalBossId: "2602",
        bossOrder: 8,
        attemptedAt: "2024-10-01T21:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/earlier#fight=9"
      })
    ];
    const wipesOf = (dossier: ReturnType<typeof buildApplicantDossier>) =>
      verifiedKill(
        dossier.raids
          .find((candidate) => candidate.raidName === "Nerub-ar Palace")!
          .bosses.find((candidate) => candidate.bossName === "Queen Ansurek")!
      ).wipes;

    expect(
      wipesOf(
        buildApplicantDossier({
          root,
          characters,
          kills,
          wipes,
          limitations: []
        })
      )
    ).toEqual([
      {
        attemptedAt: "2024-10-01T21:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/earlier#fight=9",
        source: "personal_log",
        uploader: null,
        guild: null,
        characters: [root]
      }
    ]);
    // Without wipe input there are no catalogue gaps, so this is the plain
    // raid branch, which has no wipes to give: an empty list, not an absence.
    expect(
      wipesOf(
        buildApplicantDossier({ root, characters, kills, limitations: [] })
      )
    ).toEqual([]);
  });

  it("keeps each character's distinct first kill for the same boss", () => {
    // Break caught: selecting only the dossier-wide earliest kill hid an alt's
    // later, distinct report instead of retaining its own first-kill evidence.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, {
          killedAt: "2024-10-01T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/root#fight=8"
        }),
        kill(altKey, {
          killedAt: "2024-10-02T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/alt#fight=8"
        })
      ],
      limitations: []
    });

    expect(dossier.raids[0]?.bosses[0]).toMatchObject({
      firstKills: [
        {
          killedAt: "2024-10-02T20:00:00.000Z",
          characters: [altKey]
        },
        {
          killedAt: "2024-10-01T20:00:00.000Z",
          characters: [root]
        }
      ]
    });
  });

  it("preserves canonical identities for same-named kill participants", () => {
    // Break caught: display-name attribution loses the class-bearing identity
    // when two connected characters share the same visible name.
    const sameNamedAlt: CharacterKey = {
      region: "us",
      realm: "illidan",
      name: "ryii"
    };
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, { key: sameNamedAlt, displayName: "Ryii" }],
      kills: [kill(sameNamedAlt)],
      limitations: []
    });

    expect(
      verifiedKill(dossier.raids[0]!.bosses[0]!).firstKill.characters
    ).toEqual([sameNamedAlt]);
  });

  it("coalesces duplicate reports of the same guild kill", () => {
    // Break caught: two Warcraft Logs uploads of one guild kill rendered as
    // separate evidence rows and made an applicant's history look inflated.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, {
          killedAt: "2024-10-01T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/first#fight=8"
        }),
        kill(altKey, {
          killedAt: "2024-10-01T20:00:01.500Z",
          reportUrl: "https://www.warcraftlogs.com/reports/second#fight=8"
        })
      ],
      limitations: []
    });

    expect(verifiedKill(dossier.raids[0]!.bosses[0]!).firstKills).toEqual([
      expect.objectContaining({
        killedAt: "2024-10-01T20:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/first#fight=8",
        characters: [root, altKey]
      })
    ]);
  });

  it("merges same-date reports despite conflicting guild attribution", () => {
    // Break caught: guild disagreement or uploader clock differences split one
    // same-date boss event and hid its complete report and participant evidence.
    const forward = [
      kill(root, {
        killedAt: "2024-10-01T23:59:00.000Z",
        guild: { name: "Zeta Guild", region: "eu", realm: "silvermoon" },
        historicWorldRank: 5,
        reportUrl: "https://www.warcraftlogs.com/reports/a-report#fight=8"
      }),
      kill(altKey, {
        killedAt: "2024-10-01T00:01:00.000Z",
        guild: { name: "Alpha Guild", region: "eu", realm: "draenor" },
        historicWorldRank: null,
        reportUrl: "https://www.warcraftlogs.com/reports/z-report#fight=9"
      })
    ];
    const make = (kills: readonly DossierKillEvidence[]) =>
      buildApplicantDossier({
        root,
        characters: [rootCharacter, altCharacter],
        kills,
        limitations: []
      });

    expect(make([...forward].reverse())).toEqual(make(forward));
    expect(verifiedKill(make(forward).raids[0]!.bosses[0]!).firstKills).toEqual(
      [
        expect.objectContaining({
          guild: { name: "Alpha Guild", region: "eu", realm: "draenor" },
          historicWorldRank: null,
          reportUrls: [
            "https://www.warcraftlogs.com/reports/a-report#fight=8",
            "https://www.warcraftlogs.com/reports/z-report#fight=9"
          ],
          characters: [root, altKey]
        })
      ]
    );
  });

  it("uses the available guild when same-date attribution is absent", () => {
    // Break caught: a null guild prevented same-date reports from being merged
    // even when another report supplied the display attribution.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, {
          killedAt: "2024-10-01T01:00:00.000Z",
          guild: null,
          reportUrl: "https://www.warcraftlogs.com/reports/unguilded#fight=8"
        }),
        kill(altKey, {
          killedAt: "2024-10-01T22:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/attributed#fight=8"
        })
      ],
      limitations: []
    });

    expect(verifiedKill(dossier.raids[0]!.bosses[0]!).firstKills).toEqual([
      expect.objectContaining({
        guild: { name: "Example Guild", region: "eu", realm: "silvermoon" },
        characters: [root, altKey]
      })
    ]);
  });

  it("keeps different UTC dates and regions as distinct kill events", () => {
    // Break caught: broad same-boss grouping could merge events across either
    // the UTC calendar boundary or the Warcraft Logs region boundary.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter, usAltCharacter],
      kills: [
        kill(root, {
          killedAt: "2024-10-01T23:59:59.999Z",
          reportUrl: "https://www.warcraftlogs.com/reports/eu-first#fight=8"
        }),
        kill(altKey, {
          killedAt: "2024-10-02T00:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/eu-second#fight=8"
        }),
        kill(usAltKey, {
          killedAt: "2024-10-01T12:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/us#fight=8"
        })
      ],
      limitations: []
    });

    expect(verifiedKill(dossier.raids[0]!.bosses[0]!).firstKills).toHaveLength(
      3
    );
  });

  it("orders tied distinct events deterministically regardless of input order", () => {
    // Break caught: cross-region events at the same timestamp could inherit
    // Warcraft Logs input order instead of applying the secondary comparator.
    const forward = [
      kill(root, {
        reportUrl: "https://www.warcraftlogs.com/reports/a#fight=8"
      }),
      kill(usAltKey, {
        reportUrl: "https://www.warcraftlogs.com/reports/z#fight=8"
      })
    ];
    const make = (kills: DossierKillEvidence[]) =>
      buildApplicantDossier({
        root,
        characters: [rootCharacter, usAltCharacter],
        kills,
        limitations: []
      });

    expect(
      verifiedKill(make(forward).raids[0]!.bosses[0]!).firstKills.map(
        (evidence) => evidence.reportUrl
      )
    ).toEqual([
      "https://www.warcraftlogs.com/reports/z#fight=8",
      "https://www.warcraftlogs.com/reports/a#fight=8"
    ]);
    expect(make([...forward].reverse())).toEqual(make(forward));
  });

  it("keeps different bosses as distinct kill events", () => {
    // Break caught: date-based grouping must remain scoped by the normalized
    // raid and boss identity established before evidence aggregation.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, { journalBossId: "2602" }),
        kill(altKey, {
          bossName: "Sikran",
          journalBossId: "2599",
          reportUrl: "https://www.warcraftlogs.com/reports/sikran#fight=2"
        })
      ],
      limitations: []
    });

    expect(dossier.raids[0]!.bosses).toHaveLength(2);
  });

  it("uses the same result when tied evidence input is reversed", () => {
    const forward = [
      kill(root, { killedAt: "2024-10-01T20:00:00.000Z" }),
      kill(altKey, { killedAt: "2024-10-01T20:00:00.000Z" })
    ];
    const reverse = [...forward].reverse();
    const make = (kills: DossierKillEvidence[]) =>
      buildApplicantDossier({
        root,
        characters: [rootCharacter, altCharacter],
        kills,
        limitations: []
      });
    expect(make(reverse)).toEqual(make(forward));
    expect(make(forward).raids[0]?.cuttingEdge).toBeNull();
  });

  it("distinguishes nullable evidence values when tied input is reversed", () => {
    const forward = [
      kill(root, { reportUrl: null, guild: null, historicWorldRank: null }),
      kill(root, {
        reportUrl: "",
        guild: { name: "", region: "eu", realm: "" },
        historicWorldRank: Number.MAX_SAFE_INTEGER
      })
    ];
    const make = (kills: DossierKillEvidence[]) =>
      buildApplicantDossier({
        root,
        characters: [rootCharacter],
        kills,
        limitations: []
      });

    expect(make([...forward].reverse())).toEqual(make(forward));
  });

  it("keeps unavailable historic ranks unknown", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [kill(root, { historicWorldRank: null, reportUrl: null })],
      limitations: []
    });
    expect(
      verifiedKill(dossier.raids[0]!.bosses[0]!).firstKill.historicWorldRank
    ).toBeNull();
  });

  it("uses generated Journal metadata when Warcraft Logs supplies a Journal encounter", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          journalBossId: "2602",
          raidId: "wcl-zone",
          raidName: "WCL zone name",
          bossId: "wcl-encounter",
          bossName: "WCL boss name",
          bossOrder: 99
        })
      ],
      limitations: []
    });

    expect(dossier.raids[0]).toMatchObject({
      raidId: "1273",
      raidName: "Nerub-ar Palace",
      imageUrl: expect.stringMatching(/^https:\/\//),
      bosses: [
        {
          bossId: "2602",
          bossName: "Queen Ansurek",
          bossOrder: 8,
          imageUrl: expect.stringMatching(/^https:\/\//)
        }
      ]
    });
  });

  it("keeps mapped and unmapped bosses in the same generated raid section", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" }),
        kill(root, {
          raidName: "Nerub-ar Palace",
          bossId: "unmapped",
          bossName: "Unmapped boss",
          journalBossId: null
        })
      ],
      limitations: []
    });

    expect(dossier.raids).toHaveLength(1);
    expect(dossier.raids[0]?.raidId).toBe("1273");
  });

  it("uses the earliest Cutting Edge completion without character attribution", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [],
      cuttingEdges: [
        {
          achievementId: "40254",
          completedAt: "2025-01-14T20:30:00.000Z"
        },
        {
          achievementId: "40254",
          completedAt: "2025-02-14T20:30:00.000Z"
        },
        {
          achievementId: "1",
          completedAt: "2025-01-14T20:30:00.000Z"
        }
      ],
      limitations: []
    });

    expect(dossier.cuttingEdges).toEqual([
      expect.objectContaining({
        achievementId: "40254",
        achievementName: "Cutting Edge: Queen Ansurek",
        completedAt: "2025-01-14T20:30:00.000Z",
        iconUrl: "https://render.worldofwarcraft.com/eu/icons/56/5779391.jpg"
      })
    ]);
  });

  it("groups same-date timestamp fallbacks, retains reports, and sorts latest first", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [
        kill(root, { killedAt: "2024-10-04T20:00:00.000Z", reportUrl: null }),
        kill(root, { killedAt: "2024-10-03T20:00:00.000Z", reportUrl: null }),
        kill(altKey, { killedAt: "2024-10-03T20:00:00.000Z", reportUrl: null }),
        kill(root, {
          killedAt: "2024-10-02T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/later#fight=8"
        }),
        kill(root),
        kill(root),
        kill(altKey)
      ],
      limitations: []
    });
    expect(verifiedKill(dossier.raids[0]!.bosses[0]!).firstKills).toEqual([
      expect.objectContaining({
        killedAt: "2024-10-04T20:00:00.000Z",
        characters: [root]
      }),
      expect.objectContaining({
        killedAt: "2024-10-03T20:00:00.000Z",
        characters: [root, altKey]
      }),
      expect.objectContaining({
        killedAt: "2024-10-02T20:00:00.000Z",
        characters: [root]
      }),
      expect.objectContaining({
        killedAt: "2024-10-01T20:00:00.000Z",
        characters: [root, altKey]
      })
    ]);
  });

  it("orders tiers by release and bosses final-first then descending encounter order", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Nerub-ar Palace",
          bossName: "Sikran",
          journalBossId: "2599"
        }),
        kill(root, {
          raidName: "Nerub-ar Palace",
          journalBossId: "2602"
        }),
        kill(root, {
          raidName: "Amirdrassil, the Dream's Hope",
          bossName: "Fyrakk the Blazing",
          journalBossId: "2519"
        }),
        kill(root, {
          raidName: "Aberrus, the Shadowed Crucible",
          bossName: "Scalecommander Sarkareth",
          journalBossId: "2520"
        }),
        // An unclassified zone must not be presented as a raid: it could be a
        // dungeon or another non-raid instance.
        kill(root, {
          raidId: "unknown",
          raidName: "Unknown instance",
          bossId: "unknown",
          bossName: "Unknown Boss",
          bossOrder: 1
        })
      ],
      limitations: []
    });
    expect(dossier.raids.map((raid) => raid.raidName)).toEqual([
      "Nerub-ar Palace"
    ]);
    expect(dossier.raids[0]!.bosses.map((boss) => boss.bossName)).toEqual([
      "Queen Ansurek",
      "Sikran, Captain of the Sureki"
    ]);
  });

  it("orders merged Cutting Edge achievements newest completion first", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [],
      limitations: [],
      cuttingEdges: [
        {
          achievementId: "40254",
          completedAt: "2025-01-14T20:30:00.000Z"
        },
        {
          achievementId: "41297",
          completedAt: "2025-05-14T20:30:00.000Z"
        }
      ]
    });
    expect(dossier.cuttingEdges.map((entry) => entry.achievementId)).toEqual([
      "41297",
      "40254"
    ]);
  });

  it("does not retain character identity on Cutting Edge evidence", () => {
    const sameNamedAlt: CharacterKey = {
      region: "us",
      realm: "illidan",
      name: "ryii"
    };
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, { key: sameNamedAlt, displayName: "Ryii" }],
      kills: [],
      cuttingEdges: [
        {
          achievementId: "40254",
          completedAt: "2025-01-14T20:30:00.000Z"
        }
      ],
      limitations: []
    });

    expect(dossier.cuttingEdges[0]).not.toHaveProperty("characters");
  });

  it("keeps the full verified Raider.IO boss slug when a name includes a subtitle", () => {
    expect(
      lookupRaiderIoBoss("Crucible of Storms", "Uu'nat, Harbinger of the Void")
    ).toEqual({
      raidSlug: "crucible-of-storms",
      bossSlug: "uunat-harbinger-of-the-void"
    });
    expect(
      lookupRaiderIoBoss("Nerub-ar Palace", "Sikran, Captain of the Sureki")
    ).toEqual({ raidSlug: "nerubar-palace", bossSlug: "sikran" });
  });

  it("excludes Mythic+ season zones from raid boss evidence", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Mythic+ Season 1",
          bossName: "Lightblinded Vanguard"
        }),
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      limitations: []
    });

    expect(dossier.raids).toEqual([
      expect.objectContaining({ raidName: "Nerub-ar Palace" })
    ]);
  });

  it("excludes plural Mythic+ season zones when their boss cannot identify a raid", () => {
    // Break caught: an ambiguous reused boss name could be presented beneath a
    // Mythic+ seasonal zone as if it were raid evidence.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Mythic+ Seasons 1 - 3",
          bossName: "Artificer Xy'mox",
          journalBossId: null
        }),
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      limitations: []
    });

    expect(dossier.raids).toEqual([
      expect.objectContaining({ raidName: "Nerub-ar Palace" })
    ]);
  });

  it("excludes generic dungeon zones from historic raid evidence", () => {
    // Break caught: dungeon encounters such as Brewmaster Aldryr could appear
    // in the applicant's raid history when Warcraft Logs uses a generic zone.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Heroic Dungeons",
          bossName: "Brewmaster Aldryr",
          journalBossId: null
        }),
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      limitations: []
    });

    expect(dossier.raids).toEqual([
      expect.objectContaining({ raidName: "Nerub-ar Palace" })
    ]);
  });

  it("excludes Dragon Isles world-boss evidence from historic raids", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "1205",
          raidName: "Dragon Isles",
          bossId: "2515",
          bossName: "Strunraan, The Sky's Misery",
          journalBossId: "2515"
        }),
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      limitations: []
    });

    expect(dossier.raids).toEqual([
      expect.objectContaining({ raidName: "Nerub-ar Palace" })
    ]);
  });

  it("excludes named dungeon zones from historic raid evidence", () => {
    // Break caught: a named dungeon zone could bypass the generic-zone filter
    // and present its boss as raid evidence.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Cinderbrew Meadery",
          bossName: "Brewmaster Aldryr",
          journalBossId: null
        }),
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      limitations: []
    });

    expect(dossier.raids).toEqual([
      expect.objectContaining({ raidName: "Nerub-ar Palace" })
    ]);
  });

  it("excludes a dungeon boss reported under a raid zone", () => {
    // Break caught: a WCL report listed Brewmaster Aldryr under Liberation of
    // Undermine. A recognised zone alone must not turn an unknown boss into
    // raid evidence.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidName: "Liberation of Undermine",
          bossName: "Brewmaster Aldryr",
          journalBossId: null
        }),
        kill(root, { raidName: "Nerub-ar Palace", journalBossId: "2602" })
      ],
      limitations: []
    });

    expect(dossier.raids).toEqual([
      expect.objectContaining({ raidName: "Nerub-ar Palace" })
    ]);
  });

  it("uses unique boss metadata when Warcraft Logs groups Midnight raids under one zone", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "combined-midnight-zone",
          raidName: "VS / DR / MQD",
          bossId: "wcl-chimaerus",
          bossName: "Chimaerus the Undreamt God",
          journalBossId: null,
          killedAt: "2026-04-01T20:00:00.000Z"
        }),
        kill(root, {
          raidId: "combined-midnight-zone",
          raidName: "VS / DR / MQD",
          bossId: "wcl-midnight-falls",
          bossName: "Midnight Falls",
          journalBossId: null,
          killedAt: "2026-04-01T20:00:00.000Z"
        })
      ],
      limitations: []
    });

    expect(dossier.raids.map((raid) => raid.raidName)).toEqual([
      "The Dreamrift",
      "March on Quel'Danas"
    ]);
  });
});

describe("historic tier current-content windows", () => {
  // Break caught: Sepulcher of the First Ones had no generated current-content
  // window, so currentness() could not judge a 2022 kill and every Mythic kill
  // in the tier was discarded while its wipes from the same reports stayed. A
  // reviewer saw a raider who only ever wiped.
  it("shows a Sepulcher kill earned while the tier was current", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "1195",
          raidName: "Sepulcher of the First Ones",
          bossId: "2458",
          bossName: "Vigilant Guardian",
          journalBossId: "2458",
          bossOrder: 1,
          killedAt: "2022-04-13T20:00:00.000Z"
        })
      ],
      wipes: [],
      limitations: []
    });
    const sepulcher = dossier.raids.find(
      (raid) => raid.raidName === "Sepulcher of the First Ones"
    );
    expect(
      sepulcher?.bosses
        .filter((boss) => boss.state === "kill")
        .map((boss) => boss.bossName)
    ).toEqual(["Vigilant Guardian"]);
    expect(
      dossier.limitations.filter((limitation) =>
        limitation.code.startsWith("current_content_")
      )
    ).toEqual([]);
  });

  it("still withholds a legacy clear earned after the tier closed", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          raidId: "1195",
          raidName: "Sepulcher of the First Ones",
          bossId: "2458",
          bossName: "Vigilant Guardian",
          journalBossId: "2458",
          bossOrder: 1,
          killedAt: "2025-01-01T20:00:00.000Z"
        })
      ],
      wipes: [],
      limitations: []
    });
    const sepulcher = dossier.raids.find(
      (raid) => raid.raidName === "Sepulcher of the First Ones"
    );
    expect(sepulcher?.bosses.some((boss) => boss.state === "kill")).toBe(false);
    expect(dossier.limitations.map((limitation) => limitation.code)).toEqual([
      "current_content_evidence_withheld"
    ]);
  });

  it("reports the character's tier best above the best of the displayed kills", () => {
    // Break caught: a best parse assembled from displayed evidence alone can be
    // worse than the character's actual best, because the better kill sits in a
    // report the parse budget never reached or outside the shown window.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          reportUrl: "https://www.warcraftlogs.com/reports/shown#fight=8",
          performance: {
            damage: { state: "available", percentile: 80 },
            healing: { state: "unavailable" },
            bossDamage: { state: "unavailable" }
          }
        })
      ],
      tierBests: [tierBest(root)],
      limitations: []
    });

    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    // The first-kill row still answers for its own fight.
    expect(boss.firstKill.parses[0]).toMatchObject({
      damage: {
        state: "available",
        percentile: 80,
        reportUrl: "https://www.warcraftlogs.com/reports/shown#fight=8"
      }
    });
    expect(boss.bestParses).toEqual([
      {
        character: "Ryii",
        spec: {
          name: "Destruction",
          iconUrl:
            "https://wow.zamimg.com/images/wow/icons/medium/spell_shadow_rainoffire.jpg"
        },
        damage: {
          state: "available",
          percentile: 96.2,
          reportUrl: rankingsUrl
        },
        healing: { state: "unavailable" },
        bossDamage: {
          state: "available",
          percentile: 91,
          reportUrl: rankingsUrl
        }
      }
    ]);
  });

  it("shows each raid of a shared rankings zone once, with its own bests", () => {
    // Break caught (#975): one raid's kills are stored under its in-game
    // instance and its report's zone, and one rankings answer covers several
    // raids. Each boss must still land in its own raid, and each raid once.
    const zone53 = { raidName: "The Venomous Abyss" };
    const zone46 = { raidName: "VS / DR / MQD" };
    const bestOf = (percentile: number) => ({
      damage: { state: "available" as const, percentile },
      healing: { state: "unavailable" as const },
      bossDamage: { state: "unavailable" as const }
    });
    const killOf = (
      raidId: string,
      raidName: string,
      bossName: string,
      killedAt: string
    ) =>
      kill(root, {
        raidId,
        raidName,
        bossId: bossName,
        bossName,
        killedAt,
        reportUrl: `https://www.warcraftlogs.com/reports/r${raidId}#fight=1`
      });
    const abyss = "The Venomous Abyss";
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        killOf("53", abyss, "Sszorak", "2026-09-01T00:00:00.000Z"),
        killOf("3004", abyss, "Sszorak", "2026-09-08T00:00:00.000Z"),
        killOf(
          "3004",
          abyss,
          "Nek'zali the Soulcoiler",
          "2026-09-09T00:00:00.000Z"
        ),
        killOf(
          "2987",
          "The Tidebound Grotto",
          "Nymrissa Wavecaller",
          "2026-09-10T00:00:00.000Z"
        ),
        killOf(
          "2912",
          "The Voidspire",
          "Imperator Averzian",
          "2026-05-01T00:00:00.000Z"
        ),
        killOf(
          "2939",
          "The Dreamrift",
          "Chimaerus, the Undreamt God",
          "2026-05-02T00:00:00.000Z"
        ),
        killOf(
          "2913",
          "Isle of Quel'Danas",
          "Belo'ren, Child of Al'ar",
          "2026-05-03T00:00:00.000Z"
        )
      ],
      tierBests: [
        ["Sszorak", zone53, 51],
        ["Nek'zali the Soulcoiler", zone53, 52],
        ["Nymrissa Wavecaller", zone53, 53],
        ["Imperator Averzian", zone46, 61],
        ["Chimaerus, the Undreamt God", zone46, 62],
        ["Belo'ren, Child of Al'ar", zone46, 63]
      ].map(([bossName, zone, percentile]) =>
        tierBest(root, {
          ...(zone as { raidName: string }),
          bossName: bossName as string,
          performance: bestOf(percentile as number)
        })
      ),
      limitations: []
    });

    const shown = Object.fromEntries(
      dossier.raids.map((raid) => [
        raid.raidName,
        Object.fromEntries(
          raid.bosses.flatMap((boss) =>
            boss.state === "kill"
              ? [[boss.bossName, boss.bestParses[0]?.damage]]
              : []
          )
        )
      ])
    );
    const best = (percentile: number) =>
      expect.objectContaining({ state: "available", percentile });
    expect(shown).toMatchObject({
      "The Venomous Abyss": {
        Sszorak: best(51),
        "Nek'zali the Soulcoiler": best(52)
      },
      "The Tidebound Grotto": { "Nymrissa Wavecaller": best(53) },
      "The Voidspire": { "Imperator Averzian": best(61) },
      "The Dreamrift": { "Chimaerus the Undreamt God": best(62) },
      "March on Quel'Danas": { "Belo'ren, Child of Al'ar": best(63) }
    });
    const names = dossier.raids.map((raid) => raid.raidName);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps a displayed parse that beats the tier best read for it", () => {
    // Break caught: zone rankings are read per tier and per run, so one that is
    // stale or partial must never pull a shown value down.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [
        kill(root, {
          reportUrl: "https://www.warcraftlogs.com/reports/shown#fight=8",
          performance: {
            damage: { state: "available", percentile: 99 },
            healing: { state: "unavailable" },
            bossDamage: { state: "unavailable" }
          }
        })
      ],
      tierBests: [
        tierBest(root, {
          performance: {
            damage: { state: "available", percentile: 40 },
            healing: { state: "unavailable" },
            bossDamage: { state: "unavailable" }
          }
        })
      ],
      limitations: []
    });

    expect(
      verifiedKill(dossier.raids[0]!.bosses[0]!).bestParses[0]
    ).toMatchObject({
      damage: {
        state: "available",
        percentile: 99,
        reportUrl: "https://www.warcraftlogs.com/reports/shown#fight=8"
      }
    });
  });

  it("offers no tier best to a character with no displayed kill on the boss", () => {
    // Break caught: zone rankings cover every encounter in the zone, so a
    // character ranked on a boss they have no shown kill for would otherwise
    // gain a parse row on evidence the dossier never listed.
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, altCharacter],
      kills: [kill(root)],
      tierBests: [tierBest(altKey)],
      limitations: []
    });

    expect(
      verifiedKill(dossier.raids[0]!.bosses[0]!).bestParses.map(
        (parse) => parse.character
      )
    ).toEqual(["Ryii"]);
  });
});

// Break caught: the gate pushed one limitation per discarded kill, so a farming
// alt produced hundreds of identical rows that buried every other limitation.
it("reports one withheld-evidence limitation per character and reason", () => {
  const legacy = (killedAt: string, bossId: string) =>
    kill(root, {
      raidId: "1195",
      raidName: "Sepulcher of the First Ones",
      bossId,
      bossName: "Vigilant Guardian",
      journalBossId: bossId,
      bossOrder: 1,
      killedAt
    });
  const dossier = buildApplicantDossier({
    root,
    characters: [rootCharacter, altCharacter],
    kills: [
      legacy("2025-01-01T20:00:00.000Z", "2458"),
      legacy("2025-01-02T20:00:00.000Z", "2465"),
      legacy("2025-01-03T20:00:00.000Z", "2470"),
      { ...legacy("2025-01-04T20:00:00.000Z", "2458"), character: altKey }
    ],
    wipes: [],
    limitations: []
  });
  expect(
    dossier.limitations.map((limitation) => [
      limitation.character?.name,
      limitation.code
    ])
  ).toEqual([
    ["ryii", "current_content_evidence_withheld"],
    ["ryalts", "current_content_evidence_withheld"]
  ]);
  // Break caught (#526): the one row said evidence was withheld without
  // saying which raid, boss or how much, so it could not be weighed.
  expect(dossier.limitations.map((item) => item.encounters)).toEqual([
    [
      {
        raidName: "Sepulcher of the First Ones",
        bossName: "Vigilant Guardian",
        kills: 3
      }
    ],
    [
      {
        raidName: "Sepulcher of the First Ones",
        bossName: "Vigilant Guardian",
        kills: 1
      }
    ]
  ]);
});

describe("Raider.IO-logged first kills (#732)", () => {
  // Synthetic identities throughout: this repository is public.
  const alfaKey: CharacterKey = {
    region: "eu",
    realm: "draenor",
    name: "alfa"
  };
  const alfa = { key: alfaKey, displayName: "Alfa" };
  const killGuild = {
    name: "Fixture Guild Alfa",
    region: "eu" as const,
    realm: "twisting-nether"
  };
  const members = [
    {
      name: "Charlie",
      realm: "twisting-nether",
      region: "eu",
      className: "Priest",
      specName: "Holy",
      role: "healer" as const,
      itemLevel: 291.4
    },
    {
      name: "Alfa",
      realm: "draenor",
      region: "eu",
      className: "Demon Hunter",
      specName: "Havoc",
      role: "dps" as const,
      itemLevel: null
    },
    {
      name: "Bravo",
      realm: "twisting-nether",
      region: "eu",
      className: "Warrior",
      specName: "Protection",
      role: "tank" as const,
      itemLevel: 292.1
    }
  ];
  const loggedEncounter: DossierLoggedEncounter = {
    pulledAt: "2026-07-20T17:17:29.977Z",
    defeatedAt: "2026-07-20T17:25:57.301Z",
    durationMs: 507_324,
    guild: killGuild,
    itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
    deathCount: 2,
    vantusCount: 16,
    roster: {
      state: "available",
      roleCounts: { tank: 1, healer: 1, dps: 1 },
      members
    }
  };
  function raiderIoKill(
    overrides: Partial<DossierRaiderIoFirstKill> = {}
  ): DossierRaiderIoFirstKill {
    return {
      character: alfaKey,
      raidSlug: "tier-mn-1",
      bossSlug: "midnight-falls",
      killedAt: "2026-07-20T17:25:57.301Z",
      guild: killGuild,
      historicWorldRank: null,
      encounter: {
        state: "read",
        loggedEncounterId: 700_001,
        presenceChecked: true,
        encounter: loggedEncounter
      },
      ...overrides
    };
  }
  const damageParse = {
    damage: { state: "available" as const, percentile: 88 },
    healing: { state: "not_applicable" as const },
    bossDamage: { state: "unavailable" as const }
  };
  function midnightFallsKill(
    character: CharacterKey,
    overrides: Partial<DossierKillEvidence> = {}
  ): DossierKillEvidence {
    return kill(character, {
      raidId: "1308",
      raidName: "March on Quel'Danas",
      bossId: "2740",
      bossName: "Midnight Falls",
      journalBossId: "2740",
      bossOrder: 2,
      killedAt: "2026-07-20T18:25:00.000Z",
      guild: killGuild,
      historicWorldRank: null,
      reportUrl: "https://www.warcraftlogs.com/reports/fixturealfa#fight=9",
      performance: damageParse,
      ...overrides
    });
  }
  function boss(dossier: ApplicantDossier, bossName = "Midnight Falls") {
    const found = dossier.raids
      .flatMap((raid) => raid.bosses)
      .find((item) => item.bossName === bossName);
    if (!found) throw new Error("boss_not_found");
    return found;
  }
  const availableRoster = {
    state: "available",
    playerCount: 3,
    roleCounts: { tank: 1, healer: 1, dps: 1 },
    itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
    pulledAt: "2026-07-20T17:17:29.977Z",
    durationMs: 507_324,
    deathCount: 2,
    vantusCount: 16,
    members: [
      { ...members[2], isDossierCharacter: false },
      { ...members[0], isDossierCharacter: false },
      { ...members[1], isDossierCharacter: true }
    ]
  };

  it("shows a logged kill with no public logs as a kill of its own, with its guild and roster", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [raiderIoKill()],
      limitations: []
    });

    const midnightFalls = verifiedKill(boss(dossier));
    expect(midnightFalls.firstKill).toEqual({
      killedAt: "2026-07-20T17:25:57.301Z",
      guild: killGuild,
      historicWorldRank: null,
      reportUrl: null,
      reportUrls: [],
      reports: [],
      characters: [alfaKey],
      parses: [],
      roster: availableRoster
    });
    expect(midnightFalls.bestParses).toEqual([]);
  });

  it("carries a kill Raider.IO gives no Vantus data for as null, never zero", () => {
    // #747: `log.vantus` is null for some bosses. The roster still stands.
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [
        raiderIoKill({
          encounter: {
            state: "read",
            loggedEncounterId: 700_001,
            presenceChecked: true,
            encounter: { ...loggedEncounter, vantusCount: null }
          }
        })
      ],
      limitations: []
    });

    expect(verifiedKill(boss(dossier)).firstKill.roster).toEqual({
      ...availableRoster,
      vantusCount: null
    });
  });

  it("counts every raider Raider.IO listed, shown or not", () => {
    // A raider removed from SlashWho is left off the list before it gets
    // here (#734 review), but the raid still had twenty players.
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [
        raiderIoKill({
          encounter: {
            state: "read",
            loggedEncounterId: 700_001,
            presenceChecked: true,
            encounter: {
              ...loggedEncounter,
              roster: {
                state: "available",
                roleCounts: { tank: 2, healer: 4, dps: 14 },
                members
              }
            }
          }
        })
      ],
      limitations: []
    });

    expect(verifiedKill(boss(dossier)).firstKill.roster).toMatchObject({
      state: "available",
      playerCount: 20,
      roleCounts: { tank: 2, healer: 4, dps: 14 },
      members: availableRoster.members
    });
  });

  it("shows a roster left with nobody to name as hidden, never as an empty table", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [
        raiderIoKill({
          encounter: {
            state: "read",
            loggedEncounterId: 700_001,
            presenceChecked: true,
            encounter: {
              ...loggedEncounter,
              roster: {
                state: "available",
                roleCounts: { tank: 1, healer: 0, dps: 0 },
                members: []
              }
            }
          }
        })
      ],
      limitations: []
    });

    expect(verifiedKill(boss(dossier)).firstKill.roster).toEqual({
      state: "unavailable",
      reason: "private"
    });
  });

  it("makes the boss a kill, not a boss with no logs", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      wipes: [],
      completeWarcraftLogsCharacters: [alfaKey],
      raiderIoFirstKills: [raiderIoKill()],
      limitations: []
    });

    expect(boss(dossier).state).toBe("kill");
    expect(boss(dossier, "Belo'ren, Child of Al'ar").state).toBe("no_logs");
  });

  it("lends a matching Warcraft Logs kill the roster and changes nothing else about it", () => {
    const warcraftLogs = midnightFallsKill(alfaKey);
    const without = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [warcraftLogs],
      limitations: []
    });
    const withRoster = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [warcraftLogs],
      raiderIoFirstKills: [raiderIoKill()],
      limitations: []
    });

    const before = verifiedKill(boss(without));
    const after = verifiedKill(boss(withRoster));
    expect(after.firstKills).toHaveLength(1);
    expect(after.firstKill).toEqual({
      ...before.firstKill,
      roster: availableRoster
    });
    expect(after.bestParses).toEqual(before.bestParses);
  });

  it.each([
    ["nearest", "2026-07-21T00:15:00.000Z", "2026-07-21T00:15:00.000Z"],
    [
      "equal-distance evidence tie",
      "2026-07-21T00:30:00.000Z",
      "2026-07-20T23:30:00.000Z"
    ]
  ])(
    "lends the roster only to the selected %s kill across midnight",
    (_name, later, expected) => {
      const dossier = buildApplicantDossier({
        root: alfaKey,
        characters: [alfa],
        limitations: [],
        kills: [
          midnightFallsKill(alfaKey, { killedAt: later }),
          midnightFallsKill(alfaKey, { killedAt: "2026-07-20T23:30:00.000Z" })
        ],
        raiderIoFirstKills: [
          raiderIoKill({ killedAt: "2026-07-21T00:00:00.000Z" })
        ]
      });
      const events = verifiedKill(boss(dossier)).firstKills;
      expect(events).toHaveLength(2);
      expect(
        events.filter((event) => event.roster).map((event) => event.killedAt)
      ).toEqual([expected]);
    }
  );

  it.each([
    ["2026-07-20T22:00:00.000Z", true],
    ["2026-07-20T21:59:59.999Z", false]
  ])("matches the inclusive two-hour bound at %s", (killedAt, matched) => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      limitations: [],
      kills: [midnightFallsKill(alfaKey, { killedAt })],
      raiderIoFirstKills: [
        raiderIoKill({
          killedAt: "2026-07-21T00:00:00.000Z",
          encounter: { state: "none" }
        })
      ]
    });
    expect(verifiedKill(boss(dossier)).firstKill.roster !== undefined).toBe(
      matched
    );
  });

  it("does not reuse a replaced kill when repeated first kills consume the same bucket", () => {
    const first = raiderIoKill({ killedAt: "2026-07-21T00:00:00.000Z" });
    const second = raiderIoKill({
      killedAt: first.killedAt,
      encounter: { state: "not_read" }
    });
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      limitations: [],
      kills: [
        midnightFallsKill(alfaKey, { killedAt: "2026-07-20T23:30:00.000Z" }),
        midnightFallsKill(alfaKey, { killedAt: "2026-07-21T00:30:00.000Z" })
      ],
      raiderIoFirstKills: [first, second]
    });
    expect(
      verifiedKill(boss(dossier)).firstKills.map((event) => [
        event.killedAt,
        event.roster?.state
      ])
    ).toEqual([
      ["2026-07-21T00:30:00.000Z", "unavailable"],
      ["2026-07-20T23:30:00.000Z", "available"]
    ]);
  });

  it("preserves verbatim dossier-key membership against lowercased roster members", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [
        { ...alfa, key: { ...alfaKey, name: alfaKey.name.toUpperCase() } }
      ],
      limitations: [],
      kills: [],
      raiderIoFirstKills: [raiderIoKill()]
    });
    const roster = verifiedKill(boss(dossier)).firstKill.roster;
    expect(roster?.state).toBe("available");
    if (roster?.state === "available")
      expect(roster.members.every((member) => !member.isDossierCharacter)).toBe(
        true
      );
  });

  it("keeps a kill just outside the tolerance in the same-date event, dated by the earlier", () => {
    // 2 h 1 min after Raider.IO's time: not the same kill, but the dossier's
    // same-region, same-date grouping still shows one event for the night.
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [
        midnightFallsKill(alfaKey, {
          killedAt: "2026-07-20T19:26:58.000Z"
        })
      ],
      raiderIoFirstKills: [raiderIoKill()],
      limitations: []
    });

    const midnightFalls = verifiedKill(boss(dossier));
    expect(midnightFalls.firstKills).toHaveLength(1);
    expect(midnightFalls.firstKill).toMatchObject({
      killedAt: "2026-07-20T17:25:57.301Z",
      reportUrl: "https://www.warcraftlogs.com/reports/fixturealfa#fight=9",
      roster: availableRoster
    });
    expect(midnightFalls.firstKill.parses).toEqual([
      expect.objectContaining({ character: "Alfa" })
    ]);
  });

  it("makes an earlier Raider.IO kill the boss's first kill", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [
        midnightFallsKill(alfaKey, {
          killedAt: "2026-07-27T20:00:00.000Z"
        })
      ],
      raiderIoFirstKills: [raiderIoKill()],
      limitations: []
    });

    const midnightFalls = verifiedKill(boss(dossier));
    expect(midnightFalls.firstKills.map((item) => item.killedAt)).toEqual([
      "2026-07-27T20:00:00.000Z",
      "2026-07-20T17:25:57.301Z"
    ]);
    expect(midnightFalls.firstKill).toMatchObject({
      killedAt: "2026-07-20T17:25:57.301Z",
      reportUrl: null,
      parses: []
    });
    // The Warcraft Logs kill's parses still reach the best-parse row.
    expect(midnightFalls.bestParses).toEqual([
      expect.objectContaining({ character: "Alfa" })
    ]);
  });

  it("still shows another character's Warcraft Logs parses as the best", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter, alfa],
      kills: [
        midnightFallsKill(root, { killedAt: "2026-07-27T20:00:00.000Z" })
      ],
      raiderIoFirstKills: [raiderIoKill()],
      limitations: []
    });

    const midnightFalls = verifiedKill(boss(dossier));
    expect(midnightFalls.firstKill.parses).toEqual([]);
    expect(midnightFalls.bestParses.map((parse) => parse.character)).toEqual([
      "Ryii"
    ]);
  });

  it("carries the rank collection gave the kill from its encounter guild", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [raiderIoKill({ historicWorldRank: 3 })],
      limitations: []
    });
    expect(verifiedKill(boss(dossier)).firstKill.historicWorldRank).toBe(3);
  });

  it("shows a pug's kill with no guild", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [
        raiderIoKill({
          guild: null,
          encounter: {
            state: "read",
            loggedEncounterId: 700_001,
            presenceChecked: true,
            encounter: { ...loggedEncounter, guild: null }
          }
        })
      ],
      limitations: []
    });
    expect(verifiedKill(boss(dossier)).firstKill.guild).toBeNull();
  });

  it.each([
    [
      "hidden by the guild",
      raiderIoKill({
        encounter: {
          state: "read",
          loggedEncounterId: 700_001,
          presenceChecked: true,
          encounter: { ...loggedEncounter, roster: { state: "private" } }
        }
      }),
      "private"
    ],
    [
      "not read yet",
      raiderIoKill({ encounter: { state: "not_read" } }),
      "not_read"
    ]
  ])("says why a roster is unavailable: %s", (_name, first, reason) => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [first],
      limitations: []
    });
    expect(verifiedKill(boss(dossier)).firstKill.roster).toEqual({
      state: "unavailable",
      reason
    });
  });

  it("names a matched kill Raider.IO holds no log of, and never counts an unlogged one as evidence", () => {
    const unlogged = raiderIoKill({ encounter: { state: "none" } });
    const matched = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [midnightFallsKill(alfaKey)],
      raiderIoFirstKills: [unlogged],
      limitations: []
    });
    expect(verifiedKill(boss(matched)).firstKill.roster).toEqual({
      state: "unavailable",
      reason: "no_logged_encounter"
    });

    const alone = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [unlogged],
      limitations: []
    });
    expect(alone.raids).toEqual([]);
  });

  it("leaves a kill no Raider.IO kill matched with no roster at all", () => {
    const dossier = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [midnightFallsKill(alfaKey)],
      limitations: []
    });
    expect(verifiedKill(boss(dossier)).firstKill).not.toHaveProperty("roster");
  });

  it("withholds an out-of-window Raider.IO kill under Raider.IO, and counts a kill both sources withheld once", () => {
    // Break caught (#734 pre-flight): the withheld Raider.IO kill was
    // labelled Warcraft Logs, and tallied a second time beside its own
    // Warcraft Logs copy.
    const late = raiderIoKill({
      raidSlug: "nerubar-palace",
      bossSlug: "queen-ansurek",
      killedAt: "2025-06-01T20:00:00.000Z"
    });
    const withheld = (dossier: ApplicantDossier) =>
      dossier.limitations.filter((limitation) =>
        limitation.code.startsWith("current_content_")
      );
    const queenAnsurek = [
      { raidName: "Nerub-ar Palace", bossName: "Queen Ansurek", kills: 1 }
    ];

    const alone = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [],
      raiderIoFirstKills: [late],
      limitations: []
    });
    expect(withheld(alone)).toEqual([
      expect.objectContaining({
        source: "raiderio",
        character: alfaKey,
        code: "current_content_evidence_withheld",
        encounters: queenAnsurek
      })
    ]);

    const both = buildApplicantDossier({
      root: alfaKey,
      characters: [alfa],
      kills: [
        kill(alfaKey, {
          raidId: "1273",
          raidName: "Nerub-ar Palace",
          bossId: "2602",
          bossName: "Queen Ansurek",
          journalBossId: "2602",
          bossOrder: 8,
          killedAt: "2025-06-01T20:30:00.000Z"
        })
      ],
      raiderIoFirstKills: [late],
      limitations: []
    });
    expect(withheld(both)).toEqual([
      expect.objectContaining({
        source: "warcraft_logs",
        code: "current_content_evidence_withheld",
        encounters: queenAnsurek
      })
    ]);
  });
});

describe("parse rows logged under a former identity (#721)", () => {
  const former: CharacterKey = {
    region: "eu",
    realm: "neptulon",
    name: "erilla"
  };
  const parseOf = (percentile: number) => ({
    damage: { state: "available" as const, percentile },
    healing: { state: "unavailable" as const },
    bossDamage: { state: "unavailable" as const }
  });

  function parsesFor(kills: DossierKillEvidence[]) {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills,
      limitations: []
    });
    return verifiedKill(dossier.raids[0]!.bosses[0]!).bestParses;
  }

  it("carries no loggedAs for a kill logged under the current name", () => {
    const [row] = parsesFor([kill(root, { performance: parseOf(90) })]);
    expect(row).not.toHaveProperty("loggedAs");
  });

  it("names the former identity when the displayed kill came from it", () => {
    const [row] = parsesFor([
      kill(root, {
        reportUrl: "https://www.warcraftlogs.com/reports/old#fight=8",
        loggedAs: former,
        performance: parseOf(90)
      })
    ]);
    expect(row).toMatchObject({ character: "Ryii", loggedAs: former });
  });

  it("follows the kill whose parse is displayed when a row combines both", () => {
    const rows = (oldPercentile: number, newPercentile: number) =>
      parsesFor([
        kill(root, {
          killedAt: "2024-10-01T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/old#fight=8",
          loggedAs: former,
          performance: parseOf(oldPercentile)
        }),
        kill(root, {
          killedAt: "2024-10-02T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/new#fight=8",
          performance: parseOf(newPercentile)
        })
      ]);

    expect(rows(97, 80)[0]).toMatchObject({ loggedAs: former });
    expect(rows(80, 97)[0]).not.toHaveProperty("loggedAs");
  });

  it("follows a tier best read under the former identity", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [kill(root, { performance: parseOf(70) })],
      tierBests: [tierBest(root, { loggedAs: former })],
      limitations: []
    });
    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    expect(boss.bestParses[0]).toMatchObject({ loggedAs: former });
  });

  it("prefers the current name when a former name ties the parse", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [kill(root, { performance: parseOf(50) })],
      tierBests: [
        tierBest(root, {
          loggedAs: former,
          rankingsUrl:
            "https://www.warcraftlogs.com/character/eu/neptulon/erilla",
          performance: parseOf(90)
        }),
        tierBest(root, {
          rankingsUrl:
            "https://www.warcraftlogs.com/character/eu/silvermoon/ryii",
          performance: parseOf(90)
        })
      ],
      limitations: []
    });
    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    expect(boss.bestParses[0]).not.toHaveProperty("loggedAs");
  });

  it("never drops the kill evidence it annotates", () => {
    const dossier = buildApplicantDossier({
      root,
      characters: [rootCharacter],
      kills: [kill(root, { loggedAs: former, performance: parseOf(90) })],
      limitations: []
    });
    const boss = verifiedKill(dossier.raids[0]!.bosses[0]!);
    expect(boss.firstKill.characters).toEqual([root]);
    expect(boss.firstKill.reportUrl).toBe(
      "https://www.warcraftlogs.com/reports/shared#fight=8"
    );
  });
});
