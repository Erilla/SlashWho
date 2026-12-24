import { describe, expect, it } from "vitest";

import {
  buildApplicantDossier,
  type DossierKillEvidence,
  type DossierRaiderIoFirstKill
} from "./applicant-dossier";
import type { CharacterKey } from "./character-key";

// Synthetic identities throughout: this repository is public.
const alfa: CharacterKey = { region: "eu", realm: "draenor", name: "alfa" };
const guild = {
  name: "Fixture Guild Alfa",
  region: "eu" as const,
  realm: "twisting-nether"
};

/** Midnight Falls as Warcraft Logs reports it from its in-game zone. */
function logged(
  killedAt: string,
  overrides: Partial<DossierKillEvidence> = {}
): DossierKillEvidence {
  return {
    raidId: "2913",
    raidName: "Isle of Quel'Danas",
    bossId: "3183",
    bossName: "Midnight Falls",
    journalBossId: null,
    bossOrder: 3183,
    character: alfa,
    killedAt,
    guild,
    historicWorldRank: 147,
    reportUrl: `https://www.warcraftlogs.com/reports/fixture#fight=${Date.parse(killedAt)}`,
    performance: {
      damage: { state: "unavailable" },
      healing: { state: "unavailable" },
      bossDamage: { state: "unavailable" }
    },
    ...overrides
  };
}

const raiderIo: DossierRaiderIoFirstKill = {
  character: alfa,
  raidSlug: "tier-mn-1",
  bossSlug: "midnight-falls",
  killedAt: "2026-07-20T17:25:57.301Z",
  guild,
  historicWorldRank: null,
  encounter: {
    state: "read",
    loggedEncounterId: 700_001,
    presenceChecked: true,
    encounter: {
      pulledAt: "2026-07-20T17:17:29.977Z",
      defeatedAt: "2026-07-20T17:25:57.301Z",
      durationMs: 507_324,
      guild,
      itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
      deathCount: 2,
      vantusCount: 16,
      roster: {
        state: "available",
        roleCounts: { tank: 0, healer: 0, dps: 1 },
        members: [
          {
            name: "Alfa",
            realm: "draenor",
            region: "eu",
            className: "Demon Hunter",
            specName: "Havoc",
            role: "dps",
            itemLevel: null
          }
        ]
      }
    }
  }
};

function midnightFalls(kills: readonly DossierKillEvidence[]) {
  const dossier = buildApplicantDossier({
    root: alfa,
    characters: [{ key: alfa, displayName: "Alfa" }],
    kills,
    raiderIoFirstKills: [raiderIo],
    limitations: []
  });
  expect(dossier.limitations).toEqual([]);
  const shown = dossier.raids.flatMap((raid) =>
    raid.bosses.flatMap((boss) =>
      boss.state === "kill" ? [{ raidName: raid.raidName, boss }] : []
    )
  );
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({
    raidName: "March on Quel'Danas",
    boss: { bossName: "Midnight Falls" }
  });
  return shown[0]!.boss;
}

describe("a kill Warcraft Logs files under a zone no raid is named for (#848)", () => {
  it("is one kill with its Raider.IO copy, keeping its log, rank and guild", () => {
    const kill = logged("2026-07-20T17:26:10.000Z");
    const boss = midnightFalls([kill]);
    expect(boss.firstKill).toMatchObject({
      killedAt: kill.killedAt,
      guild,
      historicWorldRank: 147,
      reportUrl: kill.reportUrl,
      roster: { state: "available", playerCount: 1 }
    });
  });

  it("stays apart from a Raider.IO kill of another night", () => {
    const boss = midnightFalls([logged("2026-07-13T17:26:10.000Z")]);
    expect(boss.firstKill).toMatchObject({
      killedAt: "2026-07-13T17:26:10.000Z",
      historicWorldRank: 147
    });
    expect(boss.firstKill.roster?.state).not.toBe("available");
  });
});
