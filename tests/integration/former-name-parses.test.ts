import type { Pool } from "pg";
import { createApplicantEvidenceJobHandler } from "@slashwho/application";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWarcraftLogsClient } from "../../packages/warcraftlogs/src";
import type { TestRepositories } from "./test-repositories";
import {
  mythicKill,
  rootKey,
  seedCompleteSnapshot,
  startRepositoryDatabase
} from "./repository-fixtures";

/**
 * Parses of kills credited through a former name (#784), read by parse-only
 * and full runs through the real gateway and the real store. Every former name and ID
 * is invented.
 */

const day = 24 * 60 * 60 * 1_000;
const CURRENT_ID = 2002;
const FORMER_ID = 1001;
const currentServer = {
  slug: rootKey.realm,
  name: "Silvermoon",
  normalizedName: "Silvermoon",
  region: { slug: "EU" }
};
const formerServer = {
  slug: "testovy-les",
  name: "Тестовый лес",
  normalizedName: "Тестовыйлес",
  region: { slug: "EU" }
};
const storedKill = (code: string, killedAt = "2026-12-01T20:01:00.000Z") =>
  mythicKill({
    raidId: "3004",
    raidName: "The Venomous Abyss",
    bossId: "3301",
    bossName: "Vashnik the Malignant",
    journalBossId: null,
    killedAt,
    reportUrl: `https://www.warcraftlogs.com/reports/${code}`,
    fightUrl: `https://www.warcraftlogs.com/reports/${code}#fight=1`
  });

const actorsOf = (code: string) => [
  code === "recent"
    ? { id: 7, name: rootKey.name, server: "Silvermoon", type: "Player" }
    : { id: 7, name: "Прежний", server: "Тестовыйлес", type: "Player" }
];
/** The unpaired report's kill was stored before it came to rank a stranger. */
const rankedOf = (code: string) =>
  code === "recent"
    ? []
    : [
        {
          id: FORMER_ID,
          canonicalID: code === "paired" ? CURRENT_ID : 3003,
          name: "Прежний",
          server: formerServer
        }
      ];

describe("a former name's reports from run to run (#784)", () => {
  let pool: Pool;
  let repositories: TestRepositories;
  let stop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, repositories, stop } = await startRepositoryDatabase());
  });
  afterAll(async () => {
    await stop();
  });

  it("stores the parses, and never asks a settled report again", async () => {
    await seedCompleteSnapshot(repositories);
    const { evidence } = repositories;
    let at = new Date("2026-12-20T12:00:00.000Z");
    const reserve = () =>
      evidence.reserve({
        key: rootKey,
        origin: "refresh",
        at,
        freshnessCutoff: at
      });
    // The recent kill has not settled, and its report ranks others while the
    // current name is there. So every run asks for it again, and leaves
    // parse work outstanding: the first run after a scan is parse-only.
    const kills = [
      storedKill("paired"),
      storedKill("unpaired"),
      storedKill("recent", "2026-12-19T20:01:00.000Z")
    ];
    const seed = await reserve();
    await evidence.publish(seed.run.id, {
      state: "partial",
      limitationCode: null,
      parseLimitationCode: "parse_request_cap",
      kills,
      wipes: [],
      tierBests: [],
      parsedFightUrls: [],
      completedAt: at
    });

    const sent: string[] = [];
    const warcraftLogs = createWarcraftLogsClient({
      clientId: "id",
      clientSecret: "secret",
      fetch: async (input, init) => {
        if (String(input).includes("/oauth/token"))
          return Response.json({ access_token: "token", expires_in: 3_600 });
        const { query, variables } = JSON.parse(String(init?.body)) as {
          query: string;
          variables: { code?: string };
        };
        const { code } = variables;
        const name = query.match(/query (\w+)/)![1]!;
        sent.push(code ? `${name} ${code}` : name);
        const reply = (data: unknown) => Response.json({ data });
        if (name === "ResolveCharacter")
          return reply({
            characterData: {
              character: {
                id: CURRENT_ID,
                name: rootKey.name,
                server: currentServer
              }
            }
          });
        if (name === "CharacterZoneParses") {
          const none = { rankings: [] };
          return reply({
            characterData: {
              character: { damage: none, healing: none, bossDamage: none }
            }
          });
        }
        if (name === "RecentReports")
          return reply({
            characterData: {
              character: {
                server: currentServer,
                recentReports: { data: [], has_more_pages: false }
              }
            }
          });
        if (name === "ReportByCode") {
          const kill = kills.find((item) => item.reportUrl.endsWith(code!))!;
          return reply({
            reportData: {
              report: {
                code,
                startTime: Date.parse(kill.killedAt) - 60_000,
                owner: null,
                guild: null,
                zone: { id: 53, name: kill.raidName, encounters: [] },
                masterData: { actors: actorsOf(code!) },
                fights: [
                  {
                    id: 1,
                    encounterID: 3301,
                    name: kill.bossName,
                    startTime: 0,
                    endTime: 60_000,
                    kill: true,
                    difficulty: 5,
                    friendlyPlayers: [7],
                    gameZone: { id: 3004, name: kill.raidName }
                  }
                ],
                rankedCharacters: rankedOf(code!)
              }
            }
          });
        }
        if (name === "ReportFightParses") {
          const metric = {
            data: [
              {
                fightID: 1,
                encounter: { id: 3301 },
                difficulty: 5,
                roles: {
                  tanks: { characters: [] },
                  healers: { characters: [] },
                  dps: {
                    characters: [
                      {
                        id: FORMER_ID,
                        name: "Прежний",
                        server: { name: "Тестовый лес", region: "EU" },
                        class: 4,
                        spec: "Frost",
                        rankPercent: 61
                      }
                    ]
                  }
                }
              }
            ]
          };
          return reply({
            reportData: {
              report: {
                code,
                masterData: { actors: actorsOf(code!) },
                damage: metric,
                healing: metric,
                bossDamage: metric
              }
            }
          });
        }
        if (name === "ReportRankedCharacters")
          return reply({
            reportData: {
              report: {
                code,
                rankedCharacters: rankedOf(code!)
              }
            }
          });
        throw new Error(`unexpected request: ${name}`);
      }
    });
    const handler = createApplicantEvidenceJobHandler({
      evidence,
      warcraftLogs: {
        getFirstKillReports: warcraftLogs.getFirstKillReports,
        resolveCharacter: warcraftLogs.resolveCharacter,
        getRateLimit: async () => ({
          kind: "rate_limit",
          limitPerHour: 18_000,
          pointsSpentThisHour: 0,
          pointsResetInSeconds: 900
        })
      },
      now: () => at,
      requestCap: 500,
      parseRequestCap: 24,
      pointsReserve: 3_500,
      capRetryMs: 1_800_000,
      transientRetryMs: 900_000,
      killSettleMs: 7 * day,
      retryCostCeiling: 250,
      failureCooldownMs: 1_800_000
    });
    const nextRun = async () => {
      at = new Date(at.getTime() + 60 * 60_000);
      sent.length = 0;
      const { run } = await reserve();
      await handler.execute(run.id);
      const held = (await evidence.getCompleted(rootKey))!;
      const percentiles = Object.fromEntries(
        held.kills.map((kill) => [
          kill.reportUrl.split("/").at(-1),
          kill.performance.damage
        ])
      );
      return {
        asked: sent.filter((item) => item !== "CharacterZoneParses").sort(),
        percentiles
      };
    };
    const read = { state: "available", percentile: 61 };
    const none = { state: "unavailable" };

    const parseOnly = await nextRun();
    const full = await nextRun();
    const parseOnlyAgain = await nextRun();

    expect(parseOnly).toEqual({
      asked: [
        "ReportFightParses paired",
        "ReportFightParses recent",
        "ReportFightParses unpaired",
        "ReportRankedCharacters paired",
        "ReportRankedCharacters unpaired",
        "ResolveCharacter"
      ],
      percentiles: { paired: read, unpaired: none, recent: none }
    });
    // Reads the kills again, and only the unsettled one's parses. The report
    // that now ranks a stranger is the full run's to let go, as before.
    expect(full.asked).toEqual([
      "RecentReports",
      "ReportByCode paired",
      "ReportByCode recent",
      "ReportByCode unpaired",
      "ReportFightParses recent",
      "ResolveCharacter"
    ]);
    expect(full.percentiles.paired).toEqual(read);
    expect(parseOnlyAgain).toEqual({
      asked: ["ReportFightParses recent", "ResolveCharacter"],
      percentiles: full.percentiles
    });
  });

  it("stores nothing of the former name", async () => {
    // Reads what the runs above left behind.
    const { rows: tables } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    expect(tables.length).toBeGreaterThan(0);
    for (const { table_name: table } of tables) {
      const { rows } = await pool.query(
        `SELECT 1 FROM "${table}" AS item
          WHERE item::text ILIKE ANY ($1) LIMIT 1`,
        [["%Прежний%", "%Тестов%", "%testovy-les%"]]
      );
      expect({ table, rows }).toEqual({ table, rows: [] });
    }
  });
});
