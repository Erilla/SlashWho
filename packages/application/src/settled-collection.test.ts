import { describe, expect, it } from "vitest";

import { killTiersAreSettled } from "./settled-collection";

const kill = {
  raidId: "2810",
  raidName: "Manaforge Omega",
  bossName: "Plexus Sentinel",
  journalBossId: null,
  killedAt: "2025-10-01T20:00:00.000Z",
  fightUrl: "https://www.warcraftlogs.com/reports/a#fight=1"
};
/** After the raid closed on 2026-03-17: its parses are never asked for. */
const late = {
  ...kill,
  killedAt: "2026-07-01T20:00:00.000Z",
  fightUrl: "https://www.warcraftlogs.com/reports/b#fight=1"
};
const unknown = {
  ...kill,
  raidId: "9001",
  raidName: "A Raid Nobody Knows",
  bossName: "Nobody"
};

function settled(
  kills: readonly (typeof kill)[],
  options: Readonly<{
    hydrated?: readonly string[];
    collected?: readonly (readonly [string, string])[];
    marks?: readonly string[];
    stored?: Parameters<typeof killTiersAreSettled>[0]["stored"];
  }> = {}
) {
  const zones = options.marks ?? ["44"];
  return killTiersAreSettled({
    key: { region: "eu", realm: "silvermoon", name: "sentinel" },
    completed: {
      kills: kills.map(({ raidId, killedAt, fightUrl }) => ({
        raidId,
        killedAt,
        fightUrl
      }))
    },
    stored: options.stored ?? kills,
    terminal: [
      ...[...new Set(kills.map(({ raidId }) => raidId))].flatMap((raidId) => [
        { raidId, domain: "kills" as const },
        { raidId, domain: "parses" as const }
      ]),
      ...zones.map((raidId) => ({ raidId, domain: "tier_bests" as const }))
    ],
    settledBefore: new Date("2026-12-23T00:00:00.000Z"),
    evidence: {
      hydratedFightUrls: async () => options.hydrated ?? [kill.fightUrl],
      collectedTierZones: async () => options.collected ?? []
    }
  });
}

describe("killTiersAreSettled", () => {
  it("settles a marked zone that answered with nothing", async () => {
    await expect(settled([kill])).resolves.toBe(true);
  });

  it("settles a marked zone never asked for, its kills outside the window", async () => {
    await expect(settled([late], { hydrated: [] })).resolves.toBe(true);
  });

  it("settles a marked raid with no rankings zone", async () => {
    await expect(settled([unknown], { marks: ["9001"] })).resolves.toBe(true);
  });

  it("needs the mark under the rankings zone, not the in-game id", async () => {
    await expect(settled([kill], { marks: ["2810"] })).resolves.toBe(false);
  });

  it("needs stored bests to be newer than the newest kill they cover", async () => {
    const collected = (time: string) =>
      settled([kill, late], { collected: [["44", time]] });
    // The late kill does not count: its zone is not asked for on its account.
    await expect(collected("2025-10-02T00:00:00.000Z")).resolves.toBe(true);
    await expect(collected("2025-09-30T00:00:00.000Z")).resolves.toBe(false);
  });

  it("still waits for the parses of a kill inside its window", async () => {
    await expect(settled([kill], { hydrated: [] })).resolves.toBe(false);
  });

  it("still waits when the window is unknown", async () => {
    await expect(
      settled([unknown], { marks: ["9001"], hydrated: [] })
    ).resolves.toBe(false);
    // Nothing names the raid behind the late kill.
    await expect(
      settled([late], { marks: ["2810"], hydrated: [], stored: [] })
    ).resolves.toBe(false);
  });

  it("still waits when one of a raid id's names would be asked for", async () => {
    await expect(
      settled([late], {
        hydrated: [],
        stored: [late, { ...late, raidName: "VS / DR / MQD" }]
      })
    ).resolves.toBe(false);
  });
});
