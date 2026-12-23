import type { WarcraftLogsFirstKillEvidence } from "@slashwho/warcraftlogs";
import { describe, expect, it } from "vitest";

import {
  createWarcraftLogsCollectionPlan,
  parseGroupPlan,
  tierZonePlan
} from "./warcraftlogs-collection-plan";

function kill(
  overrides: Partial<WarcraftLogsFirstKillEvidence> &
    Pick<WarcraftLogsFirstKillEvidence, "raidId" | "raidName" | "killedAt">
): WarcraftLogsFirstKillEvidence {
  const reportCode = overrides.reportCode ?? "report";
  const fightId = overrides.fightId ?? 1;
  const reportUrl = `https://www.warcraftlogs.com/reports/${reportCode}`;
  return {
    bossId: "1",
    bossName: "Boss",
    journalBossId: null,
    bossOrder: 1,
    reportCode,
    fightId,
    difficulty: 5,
    performance: {
      spec: null,
      damage: { state: "unavailable" },
      healing: { state: "unavailable" },
      bossDamage: { state: "unavailable" }
    },
    reportUrl,
    fightUrl: `${reportUrl}#fight=${fightId}`,
    guild: null,
    uploader: null,
    ...overrides
  };
}

// Real windowed tiers, so the catalogue can place each in the Mythic era. The
// raid ids stand for in-game instances: rankings zones are 38, 42 and 44.
const nerubar = { raidId: "101", raidName: "Nerub-ar Palace" };
const undermine = { raidId: "102", raidName: "Liberation of Undermine" };
const manaforge = { raidId: "103", raidName: "Manaforge Omega" };

describe("tierZonePlan", () => {
  const kills = [
    kill({ ...nerubar, killedAt: "2024-10-01T00:00:00.000Z" }),
    kill({ ...manaforge, killedAt: "2025-09-01T00:00:00.000Z" }),
    kill({ ...undermine, killedAt: "2025-04-01T00:00:00.000Z" })
  ];
  const zoneIds = (zones: readonly { zoneId: number }[]) =>
    zones.map((zone) => zone.zoneId);

  it("reaches the newest zones first with half the budget left after identities", () => {
    // (5 - 1) / 2 = 2 zones.
    const plan = tierZonePlan(kills, { parseRequestCap: 5 });
    expect(zoneIds(plan.zones)).toEqual([44, 42]);
    expect(zoneIds(plan.unreached)).toEqual([38]);
  });

  it("buys no zones from a budget with nothing to spare", () => {
    const plan = tierZonePlan(kills, { parseRequestCap: 2 });
    expect(plan.zones).toEqual([]);
    expect(zoneIds(plan.unreached)).toEqual([44, 42, 38]);
  });

  it("drops terminal and already collected zones before measuring the budget", () => {
    const plan = tierZonePlan(kills, {
      parseRequestCap: 3,
      terminalRaidIds: { tierBests: new Set(["44"]) },
      collectedTierZones: new Map([["42", "2025-05-01T00:00:00.000Z"]])
    });
    expect(zoneIds(plan.zones)).toEqual([38]);
    expect(plan.unreached).toEqual([]);
  });

  it("spends nothing on a zone outside its raid's content window", () => {
    const plan = tierZonePlan(
      [kill({ ...nerubar, killedAt: "2026-06-01T00:00:00.000Z" })],
      { parseRequestCap: 5 }
    );
    expect(plan.zones).toEqual([]);
    expect(plan.unreached).toEqual([]);
  });
});

describe("tierZonePlan, for a zone ranking several raids (#975)", () => {
  // In-game instances as `fights.gameZone` reports them, and 53 as a fight
  // without one falls back to. All three are ranked under zone 53.
  const abyss = (killedAt: string, raidId = "3004") =>
    kill({
      raidId,
      raidName: "The Venomous Abyss",
      bossName: "Nek'zali the Soulcoiler",
      killedAt
    });
  const grotto = (killedAt: string) =>
    kill({
      raidId: "2987",
      raidName: "The Tidebound Grotto",
      bossName: "Nymrissa Wavecaller",
      killedAt
    });
  const zone53 = (latestKilledAt: string) => ({
    zoneId: 53,
    raidName: "The Venomous Abyss",
    latestKilledAt
  });

  // Break caught: zoneID 3004 and 2987 were asked for, and refused.
  it("asks the rankings zone once for kills stored under any of its ids", () => {
    const plan = tierZonePlan(
      [
        abyss("2026-09-01T00:00:00.000Z", "53"),
        abyss("2026-10-01T00:00:00.000Z"),
        grotto("2026-09-15T00:00:00.000Z")
      ],
      { parseRequestCap: 24 }
    );
    expect(plan.zones).toEqual([zone53("2026-10-01T00:00:00.000Z")]);
    expect(plan.unreached).toEqual([]);
  });

  it("names the zone itself, whichever raid's kill led to it", () => {
    expect(
      tierZonePlan([grotto("2026-09-15T00:00:00.000Z")], {
        parseRequestCap: 24
      }).zones
    ).toEqual([zone53("2026-09-15T00:00:00.000Z")]);
  });

  it.each([
    [
      "the first kill's",
      [abyss("2026-10-02T00:00:00.000Z"), grotto("2026-09-01T00:00:00.000Z")]
    ],
    [
      "the other raid's",
      [abyss("2026-09-01T00:00:00.000Z"), grotto("2026-10-02T00:00:00.000Z")]
    ]
  ])("reopens a read zone for a newer kill when it is %s", (_name, kills) => {
    const collected = (at: string) =>
      tierZonePlan(kills, {
        parseRequestCap: 24,
        collectedTierZones: new Map([["53", at]])
      }).zones;
    expect(collected("2026-10-01T00:00:00.000Z")).toHaveLength(1);
    expect(collected("2026-10-03T00:00:00.000Z")).toEqual([]);
  });

  it("judges each kill's content window before grouping", () => {
    // The Grotto opened on 2026-08-18, so its earlier kill is out of window
    // while the Abyss's is in. Neither hides nor dates the other.
    const early = grotto("2026-08-10T00:00:00.000Z");
    const inWindow = abyss("2026-08-05T00:00:00.000Z");
    const plan = (kills: Parameters<typeof tierZonePlan>[0]) =>
      tierZonePlan(kills, { parseRequestCap: 24 }).zones;
    expect(plan([early])).toEqual([]);
    expect(plan([early, inWindow])).toEqual([
      zone53("2026-08-05T00:00:00.000Z")
    ]);
    expect(plan([inWindow, early])).toEqual([
      zone53("2026-08-05T00:00:00.000Z")
    ]);
  });

  it("asks nothing for a raid with no known rankings zone", () => {
    const plan = tierZonePlan(
      [
        kill({
          raidId: "3999",
          raidName: "A Raid Nobody Has Catalogued",
          killedAt: "2026-10-01T00:00:00.000Z"
        })
      ],
      { parseRequestCap: 24 }
    );
    expect(plan).toEqual({ zones: [], unreached: [] });
  });

  it("ignores a mark or collection time kept under an in-game id", () => {
    const plan = tierZonePlan([abyss("2026-10-01T00:00:00.000Z")], {
      parseRequestCap: 24,
      terminalRaidIds: { tierBests: new Set(["3004", "2987"]) },
      collectedTierZones: new Map([["3004", "2026-12-01T00:00:00.000Z"]])
    });
    expect(plan.zones).toHaveLength(1);
  });
});

describe("tierZonePlan, recovering finished raids (#978)", () => {
  const at = new Date("2026-12-23T12:00:00.000Z");
  const recovery = (
    ...storedKills: readonly WarcraftLogsFirstKillEvidence[]
  ) => ({ storedKills, at, settleMs: 7 * 24 * 60 * 60 * 1_000 });
  const stored = kill({ ...nerubar, killedAt: "2024-10-01T00:00:00.000Z" });
  const newer = kill({ ...manaforge, killedAt: "2025-09-01T00:00:00.000Z" });

  it("puts every zone the run found before a recovered one", () => {
    // The recovered zone's kill is the newer: order is by need, not by date.
    const plan = tierZonePlan([stored], {
      parseRequestCap: 3,
      recovery: recovery(newer)
    });
    expect(plan.zones.map((zone) => zone.zoneId)).toEqual([38]);
    expect(plan.unreached.map((zone) => zone.zoneId)).toEqual([44]);
  });

  it("asks once for a zone both found and stored", () => {
    const plan = tierZonePlan([stored], {
      parseRequestCap: 24,
      recovery: recovery(stored, newer)
    });
    expect(plan.zones).toEqual([
      expect.objectContaining({ zoneId: 38 }),
      {
        zoneId: 44,
        raidName: "Manaforge Omega",
        latestKilledAt: newer.killedAt
      }
    ]);
  });

  it("recovers nothing read, marked, out of window or still open", () => {
    const plan = (
      kills: readonly WarcraftLogsFirstKillEvidence[],
      options: Partial<Parameters<typeof tierZonePlan>[1]> = {}
    ) =>
      tierZonePlan([], {
        parseRequestCap: 24,
        recovery: recovery(...kills),
        ...options
      });
    const nothing = { zones: [], unreached: [] };
    expect(plan([newer]).zones).toHaveLength(1);
    expect(
      plan([newer], {
        collectedTierZones: new Map([["44", "2025-10-01T00:00:00.000Z"]])
      })
    ).toEqual(nothing);
    expect(
      plan([newer], { terminalRaidIds: { tierBests: new Set(["44"]) } })
    ).toEqual(nothing);
    expect(
      plan([kill({ ...nerubar, killedAt: "2026-06-01T00:00:00.000Z" })])
    ).toEqual(nothing);
    expect(
      plan([
        kill({
          raidId: "3004",
          raidName: "The Venomous Abyss",
          killedAt: "2026-10-01T00:00:00.000Z"
        })
      ])
    ).toEqual(nothing);
  });
});

describe("parseGroupPlan", () => {
  it("groups by report and orders first kills before repeats, newest first", () => {
    const plan = parseGroupPlan(
      [
        kill({
          ...undermine,
          killedAt: "2025-04-08T00:00:00.000Z",
          reportCode: "repeat",
          fightId: 3
        }),
        kill({
          ...undermine,
          killedAt: "2025-04-01T00:00:00.000Z",
          reportCode: "first",
          fightId: 1
        }),
        kill({
          ...undermine,
          bossId: "2",
          killedAt: "2025-04-01T01:00:00.000Z",
          reportCode: "first",
          fightId: 2
        }),
        kill({
          ...nerubar,
          killedAt: "2024-10-01T00:00:00.000Z",
          reportCode: "older",
          fightId: 1
        })
      ],
      {}
    );
    expect(plan.groups.map((group) => group.reportCode)).toEqual([
      "first",
      "older",
      "repeat"
    ]);
    expect([...plan.groups[0]!.fights.keys()]).toEqual([1, 2]);
    expect([...(plan.raidIds.get("first") ?? [])]).toEqual(["102"]);
  });

  it("leaves out stored fights, terminal raids and other raids' kills", () => {
    const stored = kill({
      ...undermine,
      killedAt: "2025-04-01T00:00:00.000Z",
      reportCode: "stored"
    });
    const plan = parseGroupPlan(
      [
        stored,
        kill({
          ...nerubar,
          killedAt: "2024-10-01T00:00:00.000Z",
          reportCode: "terminal"
        }),
        kill({
          ...manaforge,
          killedAt: "2025-09-01T00:00:00.000Z",
          reportCode: "wanted"
        })
      ],
      {
        hydratedFightUrls: new Set([stored.fightUrl]),
        terminalRaidIds: { parses: new Set(["101"]) }
      }
    );
    expect(plan.groups.map((group) => group.reportCode)).toEqual(["wanted"]);
  });
});

describe("createWarcraftLogsCollectionPlan", () => {
  it("measures the zone budget against the cap the gateway holds", () => {
    const kills = [
      kill({ ...nerubar, killedAt: "2024-10-01T00:00:00.000Z" }),
      kill({ ...manaforge, killedAt: "2025-09-01T00:00:00.000Z" })
    ];
    const plan = createWarcraftLogsCollectionPlan({
      terminalRaidIds: { parses: new Set(), tierBests: new Set(["44"]) }
    });
    expect(plan.tierZones(kills, 5)).toEqual(
      tierZonePlan(kills, {
        parseRequestCap: 5,
        terminalRaidIds: { tierBests: new Set(["44"]) }
      })
    );
    expect(plan.tierZones(kills, 2).zones).toEqual([]);
  });

  it("groups fights with the options it was built with", () => {
    const stored = kill({
      ...undermine,
      killedAt: "2025-04-01T00:00:00.000Z",
      reportCode: "stored"
    });
    const plan = createWarcraftLogsCollectionPlan({
      hydratedFightUrls: new Set([stored.fightUrl])
    });
    expect(plan.parseGroups([stored]).groups).toEqual([]);
  });
});
