import type { CharacterKey } from "@slashwho/domain";
import { describe, expect, it } from "vitest";

import { createWarcraftLogsClient } from "./client";
import type { WarcraftLogsCollectionPlan } from "./types";

/**
 * One realm reaches us in several spellings: a slug, a name in the realm's own
 * language, and in a log that name with its spaces dropped (#784). Every
 * character here is invented; the realms are real.
 */
type Server = Readonly<{
  slug: string;
  name?: string;
  normalizedName?: string;
  region?: Readonly<{ slug: string }>;
}>;
const eu = { slug: "EU" };
const howlingFjord: Server = {
  slug: "howling-fjord",
  name: "Ревущий фьорд",
  normalizedName: "Ревущийфьорд",
  region: eu
};
const gordunni: Server = {
  slug: "gordunni",
  name: "Гордунни",
  normalizedName: "Гордунни",
  region: eu
};
const twistingNether: Server = {
  slug: "twisting-nether",
  name: "Twisting Nether",
  normalizedName: "TwistingNether",
  region: eu
};
const aggra: Server = {
  slug: "aggra-português",
  name: "Aggra (Português)",
  normalizedName: "Aggra(Português)",
  region: eu
};
const pozzo: Server = {
  slug: "pozzo-delleternità",
  name: "Pozzo dell'Eternità",
  normalizedName: "Pozzodell'Eternità",
  region: eu
};

const CHARACTER_ID = 2002;
const NIGHT = Date.UTC(2018, 0, 10, 20);

const spellings: readonly (readonly [string, string, Server])[] = [
  ["localised", "howling-fjord", howlingFjord],
  ["spaced", "twisting-nether", twistingNether],
  ["accented and bracketed", "aggra-portugues", aggra],
  ["accented with an apostrophe", "pozzo-delleternita", pozzo]
];

type Actor = Readonly<{ id: number; name: string; server: string }>;
type Ranked = Readonly<{
  id: number;
  canonicalID: number;
  name: string;
  server: Server;
}>;

const noParses: WarcraftLogsCollectionPlan = {
  tierZones: () => ({ zones: [], unreached: [] }),
  parseGroups: () => ({
    groups: [],
    raidIds: new Map(),
    fightUrls: new Map()
  })
};
/** Reads the parses of every kill found. */
const allParses: WarcraftLogsCollectionPlan = {
  tierZones: () => ({ zones: [], unreached: [] }),
  parseGroups: (kills) => ({
    groups: kills.map((kill) => ({
      reportCode: kill.reportCode,
      fights: new Map([
        [
          kill.fightId,
          { encounterId: Number(kill.bossId), difficulty: kill.difficulty }
        ]
      ]),
      earliestKilledAt: kill.killedAt,
      latestKilledAt: kill.killedAt,
      hasFirstKill: true
    })),
    raidIds: new Map(
      kills.map((kill) => [kill.reportCode, new Set([kill.raidId])])
    ),
    fightUrls: new Map(
      kills.map((kill) => [kill.reportCode, new Set([kill.fightUrl])])
    )
  })
};

function harness(
  world: Readonly<{
    /** The server of the profile Warcraft Logs answers with. */
    server: Server;
    /** Reports the profile lists, by code, and each one's actors. */
    listed?: Readonly<Record<string, readonly Actor[]>>;
    /** Reports only a read by code reaches. */
    byCode?: Readonly<
      Record<
        string,
        Readonly<{ actors: readonly Actor[]; ranked: readonly Ranked[] | null }>
      >
    >;
    /** Codes the character's rankings name, in order. */
    rankings?: readonly string[];
    /** The one ranked row of a report's parses. */
    row?: Readonly<{ name: string; realm: string; region?: string }>;
  }>
) {
  const sent: { name: string; query: string }[] = [];
  const reportOf = (code: string) => ({
    code,
    startTime: NIGHT,
    owner: null,
    guild: null,
    zone: { id: 17, name: "Antorus, The Burning Throne", encounters: [] },
    fights: [
      {
        id: 10,
        encounterID: 2092,
        name: "Argus the Unmaker",
        startTime: 0,
        endTime: 60_000,
        kill: true,
        difficulty: 5,
        friendlyPlayers: [7],
        friendlySpecs: ["Holy"],
        gameZone: { id: 1712, name: "Antorus, The Burning Throne" }
      }
    ]
  });
  const masterData = (actors: readonly Actor[]) => ({
    actors: actors.map((actor) => ({ ...actor, type: "Player" }))
  });
  const answer = (
    name: string,
    variables: Record<string, string>
  ): Record<string, unknown> => {
    const character = (value: unknown) => ({
      characterData: { character: value }
    });
    switch (name) {
      case "ResolveCharacter":
        return character({
          id: CHARACTER_ID,
          name: "Прежний",
          server: world.server
        });
      case "RecentReports":
        return character({
          server: world.server,
          recentReports: {
            data: Object.keys(world.listed ?? {}).map(reportOf),
            has_more_pages: false
          }
        });
      case "ReportActors":
        return {
          reportData: Object.fromEntries(
            Object.entries(variables).map(([variable, code]) => [
              variable.replace("code", "report"),
              { code, masterData: masterData(world.listed![code]!) }
            ])
          )
        };
      case "ReportByCode":
      case "HistoricRankedReport": {
        const report = world.byCode![variables.code!]!;
        return {
          reportData: {
            report: {
              ...reportOf(variables.code!),
              rankedCharacters: report.ranked,
              masterData: masterData(report.actors)
            }
          }
        };
      }
      case "CharacterGuilds":
        return character({ guilds: [] });
      case "GuildAttendance":
        return {
          guildData: {
            guild: {
              attendance: {
                data: Object.keys(world.byCode ?? {}).map((code) => ({
                  code,
                  startTime: NIGHT,
                  players: []
                })),
                has_more_pages: false
              }
            }
          }
        };
      case "HistoricRaidZones":
        return {
          worldData: {
            zones: [
              {
                id: 17,
                name: "Antorus, The Burning Throne",
                partitions: [{ id: 1 }],
                encounters: [{ id: 2092, name: "Argus the Unmaker" }]
              }
            ]
          }
        };
      case "HistoricZoneRankings":
        return character({
          id: CHARACTER_ID,
          damage: {
            rankings: [{ encounter: { id: 2092 }, totalKills: 1 }]
          },
          healing: { rankings: [] }
        });
      case "HistoricEncounterRankings":
        return character({
          encounterRankings: {
            ranks: (world.rankings ?? []).map((code) => ({
              report: { code, fightID: 10 },
              spec: "Holy"
            }))
          }
        });
      case "ReportFightParses": {
        const row = world.row!;
        const metric = {
          data: [
            {
              fightID: 10,
              encounter: { id: 2092 },
              difficulty: 5,
              roles: {
                tanks: { characters: [] },
                dps: { characters: [] },
                healers: {
                  characters: [
                    {
                      id: CHARACTER_ID,
                      name: row.name,
                      server: { name: row.realm, region: row.region ?? "EU" },
                      rankPercent: 50
                    }
                  ]
                }
              }
            }
          ]
        };
        const actors =
          world.listed?.[variables.code!] ??
          world.byCode![variables.code!]!.actors;
        return {
          reportData: {
            report: {
              code: variables.code,
              masterData: masterData(actors),
              damage: metric,
              healing: metric,
              bossDamage: metric
            }
          }
        };
      }
      case "RankingCharacterIdentities":
        return {
          characterData: {
            character0: {
              id: CHARACTER_ID,
              name: world.row!.name,
              server: world.server
            }
          }
        };
      default:
        throw new Error(`unexpected request: ${name}`);
    }
  };
  const client = createWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    fetch: async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        return Response.json({ access_token: "t", expires_in: 3_600 });
      }
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, string>;
      };
      const name = /query (\w+)/.exec(query)![1]!;
      sent.push({ name, query });
      return Response.json({ data: answer(name, variables) });
    }
  });
  return { client, sent };
}

const keyOn = (realm: string, name = "прежний"): CharacterKey => ({
  region: "eu",
  realm,
  name
});
const actorOn = (server: string, name = "Прежний"): Actor => ({
  id: 7,
  name,
  server
});
const rankedOn = (server: Server, name = "Прежний", id = CHARACTER_ID) => ({
  id: 1001,
  canonicalID: id,
  name,
  server
});

function evidence<T extends Readonly<{ kind: string }>>(
  result: T
): Extract<T, { kind: "evidence" }> {
  if (result.kind !== "evidence") throw new Error(JSON.stringify(result));
  return result as Extract<T, { kind: "evidence" }>;
}

const scan = { requestCap: 5, parseRequestCap: 5, plan: noParses };
const tierSearch = {
  requestCap: 0,
  targetedOnly: true as const,
  parseRequestCap: 5,
  plan: noParses,
  tierSearch: {
    from: new Date(NIGHT - 86_400_000).toISOString(),
    to: new Date(NIGHT + 86_400_000).toISOString(),
    guilds: [{ name: "Guild", realm: "silvermoon", region: "eu" as const }],
    requestCap: 10,
    raidedTier: true as const
  }
};
const walk = { journalRaidId: "946", requestCap: 20 };

describe("a realm Warcraft Logs spells several ways (#784)", () => {
  describe.each(spellings)("%s", (_label, slug, server) => {
    const logged = server.normalizedName!;

    it("is matched in the character's own history", async () => {
      const { client } = harness({
        server,
        listed: { own: [actorOn(logged)] }
      });

      const result = evidence(
        await client.getFirstKillReports(keyOn(slug), scan)
      );

      expect(result.kills.map((kill) => kill.reportCode)).toEqual(["own"]);
    });

    it("is matched when a stored report is read again", async () => {
      // Nothing in the report spells the realm: the history just read does.
      const { client } = harness({
        server,
        byCode: { stored: { actors: [actorOn(logged)], ranked: null } }
      });

      const result = evidence(
        await client.getFirstKillReports(keyOn(slug), {
          ...scan,
          storedKillReportCodes: ["stored"]
        })
      );

      expect(result.kills.map((kill) => kill.reportCode)).toEqual(["stored"]);
      expect(result.limitation).toBeUndefined();
    });

    it("is matched under a former name a stored report ranks", async () => {
      const { client } = harness({
        server: gordunni,
        byCode: {
          stored: { actors: [actorOn(logged)], ranked: [rankedOn(server)] }
        }
      });

      const result = evidence(
        await client.getFirstKillReports(keyOn("gordunni", "нынешний"), {
          ...scan,
          characterId: CHARACTER_ID,
          storedKillReportCodes: ["stored"]
        })
      );

      expect(result.kills).toHaveLength(1);
    });

    it("is matched by a tier search of a guild's attendance", async () => {
      const { client } = harness({
        server,
        byCode: {
          night: { actors: [actorOn(logged)], ranked: [rankedOn(server)] }
        }
      });

      const result = evidence(
        await client.getFirstKillReports(keyOn(slug), tierSearch)
      );

      expect(result.kills).toHaveLength(1);
    });

    it("is matched by the ranked walk", async () => {
      const { client } = harness({
        server,
        rankings: ["ranked"],
        byCode: {
          ranked: { actors: [actorOn(logged)], ranked: [rankedOn(server)] }
        }
      });

      const result = evidence(
        await client.getRankedKillReports(keyOn(slug), walk)
      );

      expect(result.kills).toHaveLength(1);
    });

    it("is matched by the ranked walk in a report that ranks nobody", async () => {
      const { client } = harness({
        server,
        rankings: ["old"],
        byCode: { old: { actors: [actorOn(logged)], ranked: null } }
      });
      // Every run opens by resolving its character.
      await client.resolveCharacter(keyOn(slug));

      const result = evidence(
        await client.getRankedKillReports(keyOn(slug), walk)
      );

      expect(result.kills).toHaveLength(1);
    });

    it.each([
      ["name", server.name!],
      ["log spelling", logged]
    ])("carries the parses of a row giving its %s", async (_which, realm) => {
      const { client } = harness({
        server,
        listed: { own: [actorOn(logged)] },
        row: { name: "Прежний", realm }
      });

      const result = evidence(
        await client.getFirstKillReports(keyOn(slug), {
          ...scan,
          plan: allParses
        })
      );

      expect(result.kills[0]?.performance.healing).toEqual({
        state: "available",
        percentile: 50
      });
      expect(result.parseLimitation).toBeUndefined();
    });

    it("resolves to the realm's canonical slug", async () => {
      const { client } = harness({ server });

      expect(await client.resolveCharacter(keyOn(slug))).toMatchObject({
        kind: "identity",
        key: { realm: slug }
      });
    });
  });

  it("proves an earlier report once a later one spells a former realm", async () => {
    // What the walk credits must not depend on the order it met reports in.
    // The later report ranks a stranger, so only the realm is learnt from it.
    const { client } = harness({
      server: gordunni,
      rankings: ["old", "later"],
      byCode: {
        old: { actors: [actorOn("Ревущийфьорд")], ranked: null },
        later: {
          actors: [actorOn("Ревущийфьорд", "Чужой")],
          ranked: [rankedOn(howlingFjord, "Чужой", 9)]
        }
      }
    });

    const result = evidence(
      await client.getRankedKillReports(keyOn("gordunni", "нынешний"), {
        ...walk,
        formerNames: [{ name: "прежний", realm: "howling-fjord" }]
      })
    );

    expect(result.kills.map((kill) => kill.reportCode)).toEqual(["old"]);
  });
});

describe("realms that must stay apart (#784)", () => {
  const slug = "howling-fjord";

  it("credits nothing to a namesake on another localised realm", async () => {
    const stranger = actorOn("Гордунни");
    const { client } = harness({
      server: howlingFjord,
      listed: { own: [stranger] },
      rankings: ["night"],
      byCode: {
        night: {
          actors: [stranger],
          ranked: [rankedOn(gordunni, "Прежний", 9)]
        }
      }
    });
    const key = keyOn(slug);

    const history = evidence(
      await client.getFirstKillReports(key, {
        ...scan,
        characterId: CHARACTER_ID,
        storedKillReportCodes: ["night"]
      })
    );
    const search = evidence(await client.getFirstKillReports(key, tierSearch));
    const ranked = evidence(await client.getRankedKillReports(key, walk));

    expect([history.kills, search.kills, ranked.kills]).toEqual([[], [], []]);
  });

  it("credits the right one of two namesakes in one report", async () => {
    // The stranger is the only one in the fight.
    const { client } = harness({
      server: howlingFjord,
      listed: {
        own: [actorOn("Гордунни"), { ...actorOn("Ревущийфьорд"), id: 8 }]
      }
    });

    const result = evidence(
      await client.getFirstKillReports(keyOn(slug), scan)
    );

    expect(result.kills).toEqual([]);
  });

  it("gives a namesake's parses to nobody", async () => {
    const { client } = harness({
      server: howlingFjord,
      listed: { own: [actorOn("Ревущийфьорд")] },
      row: { name: "Прежний", realm: "Гордунни" }
    });

    const result = evidence(
      await client.getFirstKillReports(keyOn(slug), {
        ...scan,
        plan: allParses
      })
    );

    expect(result.kills[0]?.performance.healing).toEqual({
      state: "unavailable"
    });
  });

  it("does not let a profile on another realm vouch for the one asked about", async () => {
    // An old name can be answered with the current profile.
    const { client } = harness({
      server: gordunni,
      listed: { own: [actorOn("Гордунни")] }
    });

    const result = evidence(
      await client.getFirstKillReports(keyOn(slug), scan)
    );

    expect(result.kills).toEqual([]);
  });

  it.each([
    ["another region's", { ...howlingFjord, region: { slug: "US" } }],
    ["no stated region's", { slug, normalizedName: "Ревущийфьорд" }]
  ])("does not use %s spelling", async (_label, server) => {
    const { client } = harness({
      server,
      listed: { own: [actorOn("Ревущийфьорд")] }
    });

    const result = evidence(
      await client.getFirstKillReports(keyOn(slug), scan)
    );

    expect(result.kills).toEqual([]);
  });

  it("still matches the slug when upstream gives no spelling", async () => {
    const { client } = harness({
      server: { slug, normalizedName: "Ревущийфьорд" },
      listed: { own: [actorOn("Howling Fjord")] }
    });

    const result = evidence(
      await client.getFirstKillReports(keyOn(slug), scan)
    );

    expect(result.kills).toHaveLength(1);
  });
});

it("asks for the spellings within requests it already made (#784)", async () => {
  const { client, sent } = harness({
    server: howlingFjord,
    byCode: { stored: { actors: [actorOn("Ревущийфьорд")], ranked: [] } }
  });

  await client.getFirstKillReports(keyOn("howling-fjord"), {
    ...scan,
    storedKillReportCodes: ["stored"]
  });

  expect(sent.map(({ name }) => name)).toEqual([
    "RecentReports",
    "ReportByCode"
  ]);
  for (const { query } of sent) {
    expect(query).toContain(
      "server { slug name normalizedName region { slug } }"
    );
  }
});
