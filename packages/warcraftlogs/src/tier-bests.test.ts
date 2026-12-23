import { describe, expect, it } from "vitest";

import { terminalTiersFrom } from "../../application/src/terminal-tiers";
import { createPlannedWarcraftLogsClient } from "./planned-client.test-support";
import type { PlannedFirstKillOptions } from "./planned-client.test-support";

const key = { region: "eu", realm: "silvermoon", name: "sentinel" } as const;

type Fight = Readonly<{
  encounterID: number;
  name: string;
  /** As `fights.gameZone` reports it: the in-game instance. */
  gameZone: Readonly<{ id: number; name: string }> | null;
  killedAt: string;
}>;

const abyssZone = { id: 3004, name: "The Venomous Abyss" };
const abyss: Fight = {
  encounterID: 3470,
  name: "Nek'zali the Soulcoiler",
  gameZone: abyssZone,
  killedAt: "2026-10-01T20:00:00.000Z"
};
const grotto: Fight = {
  encounterID: 3379,
  name: "Nymrissa Wavecaller",
  gameZone: { id: 2987, name: "The Tidebound Grotto" },
  killedAt: "2026-09-20T20:00:00.000Z"
};
const voidspire: Fight = {
  encounterID: 3176,
  name: "Imperator Averzian",
  gameZone: { id: 2912, name: "The Voidspire" },
  killedAt: "2026-05-01T20:00:00.000Z"
};
const manaforge: Fight = {
  encounterID: 3129,
  name: "Plexus Sentinel",
  gameZone: { id: 2810, name: "Manaforge Omega" },
  killedAt: "2025-10-01T20:00:00.000Z"
};

/** One report a fight, filed under The Venomous Abyss's rankings zone. */
function history(fights: readonly Fight[]) {
  return {
    data: {
      characterData: {
        character: {
          server: { normalizedName: "Silvermoon" },
          recentReports: {
            data: fights.map((fight, index) => ({
              code: `report${index}`,
              startTime: Date.parse(fight.killedAt) - 1_000,
              guild: null,
              zone: { id: 53, name: "The Venomous Abyss", encounters: [] },
              masterData: {
                actors: [
                  {
                    id: 7,
                    name: "Sentinel",
                    server: "Silvermoon",
                    type: "Player"
                  }
                ]
              },
              fights: [
                {
                  id: 1,
                  encounterID: fight.encounterID,
                  name: fight.name,
                  startTime: 0,
                  endTime: 1_000,
                  kill: true,
                  difficulty: 5,
                  friendlyPlayers: [7],
                  gameZone: fight.gameZone
                }
              ]
            })),
            has_more_pages: false
          }
        }
      }
    }
  };
}

function rankings(...bosses: readonly (readonly [number, string])[]) {
  const metric = {
    rankings: bosses.map(([id, name]) => ({
      encounter: { id, name },
      rankPercent: 90,
      bestSpec: "Destruction"
    }))
  };
  return Response.json({
    data: {
      characterData: {
        character: { damage: metric, healing: metric, bossDamage: metric }
      }
    }
  });
}

const zoneRankings: Readonly<Record<number, () => Response>> = {
  53: () =>
    rankings([3470, "Nek'zali the Soulcoiler"], [3379, "Nymrissa Wavecaller"]),
  46: () => rankings([3176, "Imperator Averzian"]),
  44: () => rankings([3129, "Plexus Sentinel"])
};

// Both recorded from Warcraft Logs on 2026-12-23 (#975), names removed.
const loadRefusal = {
  message: "Unable to load rankings data for this zone.",
  path: ["characterData", "character", "damage"]
};
const refusedEnvelope = (...errors: readonly object[]) =>
  Response.json({
    errors,
    data: { characterData: { character: null } }
  });
const refusedMetrics = (
  metrics: Partial<Record<"damage" | "healing" | "bossDamage", unknown>> = {}
) => {
  const refusal = { error: "Unsupported zone specified." };
  return Response.json({
    data: {
      characterData: {
        character: {
          damage: refusal,
          healing: refusal,
          bossDamage: refusal,
          ...metrics
        }
      }
    }
  });
};

async function read(
  fights: readonly Fight[],
  answers: Readonly<Record<number, () => Response>> = {},
  options: Partial<PlannedFirstKillOptions> = {}
) {
  const zoneIds: number[] = [];
  const client = createPlannedWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    fetch: async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        return Response.json({ access_token: "t", expires_in: 3_600 });
      }
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { zoneID?: number; code?: string };
      };
      if (body.query.includes("CharacterZoneParses")) {
        const zoneId = body.variables.zoneID!;
        zoneIds.push(zoneId);
        return (answers[zoneId] ?? zoneRankings[zoneId] ?? refusedMetrics)();
      }
      if (body.query.includes("ReportFightParses")) {
        const none = { data: [] };
        return Response.json({
          data: {
            reportData: {
              report: {
                code: body.variables.code,
                masterData: { actors: [] },
                damage: none,
                healing: none,
                bossDamage: none
              }
            }
          }
        });
      }
      return Response.json(history(fights));
    }
  });
  const result = await client.getFirstKillReports(key, {
    requestCap: 1,
    parseRequestCap: 24,
    ...options
  });
  if (result.kind !== "evidence") throw new Error("expected evidence");
  return { zoneIds, result };
}

describe("best parses by rankings zone (#975)", () => {
  // Break caught: the in-game instance was asked for as a rankings zone, so
  // every raid read since `fights.gameZone` was adopted was refused.
  it("asks zone 53 once for kills in instances 3004 and 2987", async () => {
    const { zoneIds, result } = await read([
      abyss,
      grotto,
      { ...abyss, gameZone: null, killedAt: "2026-09-10T20:00:00.000Z" }
    ]);

    expect(zoneIds).toEqual([53]);
    expect(new Set(result.kills.map((kill) => kill.raidId))).toEqual(
      new Set(["3004", "2987", "53"])
    );
    expect(result.tierBests).toMatchObject([
      { raidId: "53", raidName: "The Venomous Abyss", bossId: "3379" },
      { raidId: "53", raidName: "The Venomous Abyss", bossId: "3470" }
    ]);
    expect(result).not.toHaveProperty("parseLimitation");
  });

  it.each([
    ["an error envelope", () => refusedEnvelope(loadRefusal)],
    [
      "an error envelope in another case, once a metric",
      () =>
        refusedEnvelope(
          { message: loadRefusal.message.toUpperCase() },
          loadRefusal,
          loadRefusal
        )
    ],
    ["every metric", () => refusedMetrics()]
  ])("reads the other zones past a refusal in %s", async (_name, refuse) => {
    const { zoneIds, result } = await read([abyss, voidspire, manaforge], {
      46: refuse
    });

    expect(zoneIds).toEqual([53, 46, 44]);
    expect(new Set(result.tierBests.map((best) => best.raidId))).toEqual(
      new Set(["53", "44"])
    );
    // Unavailable, and troubled so that it cannot settle on the refusal.
    expect(result.troubledRaidIds.tierBests).toEqual(["46"]);
    expect(result.parseLimitation).toMatchObject({ code: "parse_unavailable" });
    expect(result.kills).toHaveLength(3);
  });

  it.each([
    [
      "a refusal beside another error",
      () => refusedEnvelope(loadRefusal, { message: "Internal server error" })
    ],
    [
      "a message that only contains the refusal",
      () => refusedEnvelope({ message: `${loadRefusal.message} Try later.` })
    ],
    [
      "a refusal of only some metrics",
      () => refusedMetrics({ healing: { rankings: [] } })
    ],
    ["an unrecognised error", () => refusedEnvelope({ message: "Something" })],
    ["a throttle", () => new Response("", { status: 429 })],
    ["an outage", () => new Response("", { status: 503 })],
    ["a refused token", () => new Response("", { status: 401 })],
    [
      "a timeout",
      () => {
        throw new DOMException("timed out", "TimeoutError");
      }
    ]
  ])("stops at %s, leaving later zones troubled", async (_name, answer) => {
    const { zoneIds, result } = await read([abyss, voidspire, manaforge], {
      46: answer
    });

    // A refused token is asked once more with a fresh one.
    expect([...new Set(zoneIds)]).toEqual([53, 46]);
    expect(result.troubledRaidIds.tierBests).toEqual(["44", "46"]);
    expect(new Set(result.tierBests.map((best) => best.raidId))).toEqual(
      new Set(["53"])
    );
    expect(result.kills).toHaveLength(3);
  });

  it("asks for nothing on a second run once every zone is read", async () => {
    const first = await read([abyss, grotto, voidspire]);
    expect(first.zoneIds).toEqual([53, 46]);

    const second = await read(
      [abyss, grotto, voidspire],
      {},
      {
        // As `collectedTierZones` reads them back from the stored rows.
        collectedTierZones: new Map(
          first.result.tierBests.map((best) => [
            best.raidId,
            "2026-12-23T00:00:00.000Z"
          ])
        )
      }
    );
    expect(second.zoneIds).toEqual([]);
    expect(second.result).not.toHaveProperty("parseLimitation");
  });

  it("names the zones that answered, empty ones included (#978)", async () => {
    const { result } = await read([abyss, voidspire, manaforge], {
      53: () => rankings(),
      46: () => refusedMetrics()
    });
    expect(result.answeredTierZones).toEqual(["53", "44"]);
    expect(result.troubledRaidIds.tierBests).toEqual(["46"]);
  });

  // Break caught: a run that found no kill of its own answered with a bare
  // limitation, dropping the best parses it had just read.
  it("keeps what a recovered zone read when the run found no kills", async () => {
    const zone = (zoneId: number, raidName: string) => ({
      zoneId,
      raidName,
      latestKilledAt: "2025-10-01T00:00:00.000Z"
    });
    const plan = {
      tierZones: () => ({
        zones: [zone(44, "Manaforge Omega"), zone(46, "VS / DR / MQD")],
        unreached: []
      }),
      parseGroups: () => ({
        groups: [],
        raidIds: new Map(),
        fightUrls: new Map()
      })
    };
    const some = await read([], { 46: () => refusedMetrics() }, { plan });
    expect(some.result).toMatchObject({
      kills: [],
      tierBests: [{ raidId: "44" }],
      answeredTierZones: ["44"],
      parseLimitation: { code: "parse_unavailable" }
    });
    expect(some.result).not.toHaveProperty("limitation");
    const none = await read(
      [],
      { 44: () => refusedMetrics(), 46: () => refusedMetrics() },
      { plan }
    );
    expect(none.result).toMatchObject({
      tierBests: [],
      parseLimitation: { code: "parse_unavailable" }
    });
    // The history page itself is unreadable, so the scan is limited too.
    const drifted = await read(
      [{ ...abyss, killedAt: "not a date" }],
      {},
      { plan }
    );
    expect(drifted.result).toMatchObject({
      kills: [],
      tierBests: [{ raidId: "44" }, { raidId: "46" }],
      limitation: { code: "schema_drift" }
    });
  });

  it("asks a concluded zone that ranked nothing only once", async () => {
    // No row is stored for it, so only its terminal mark can settle it.
    const first = await read([voidspire], { 46: () => rankings() });
    expect(first.zoneIds).toEqual([46]);
    expect(first.result.tierBests).toEqual([]);

    const marks = terminalTiersFrom({
      at: new Date("2026-12-23T00:00:00.000Z"),
      settleMs: 7 * 24 * 60 * 60 * 1_000,
      kills: first.result.kills,
      scanSkipped: false,
      scanLimitation: null,
      troubledRaidIds: first.result.troubledRaidIds
    });
    const second = await read(
      [voidspire],
      {},
      {
        terminalRaidIds: {
          parses: new Set(),
          tierBests: new Set(
            marks
              .filter((mark) => mark.domain === "tier_bests")
              .map((mark) => mark.raidId)
          )
        }
      }
    );
    expect(second.zoneIds).toEqual([]);
  });
});
