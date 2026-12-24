import type { Pool } from "pg";
import {
  createApplicantEvidenceJobHandler,
  resumeWaitingEvidence
} from "@slashwho/application";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createWarcraftLogsClient } from "../../packages/warcraftlogs/src";
import type { TestRepositories } from "./test-repositories";
import {
  mythicKill,
  mythicWipe,
  resetRepositoryTables,
  rootKey,
  seedCompleteSnapshot,
  startRepositoryDatabase
} from "./repository-fixtures";

const day = 24 * 60 * 60 * 1_000;
const reportUrl = (code: string) =>
  `https://www.warcraftlogs.com/reports/${code}`;
const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" }
  });

describe("a light refresh and evidence outside the character's own reports (#847)", () => {
  let pool: Pool;
  let repositories: TestRepositories;
  let stop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, repositories, stop } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
  });
  afterAll(async () => {
    await stop();
  });

  /** Raids still open, so nothing here is protected by a terminal mark. */
  const raid = { raidId: "3004", raidName: "The Venomous Abyss" };
  const own = mythicKill({
    ...raid,
    bossId: "3301",
    bossName: "Vashnik the Malignant",
    journalBossId: null,
    killedAt: "2026-12-10T20:01:00.000Z",
    reportUrl: reportUrl("ownReport"),
    fightUrl: `${reportUrl("ownReport")}#fight=1`
  });
  // In the character's own report when stored, no longer in it now.
  const gone = {
    ...own,
    fightUrl: `${reportUrl("ownReport")}#fight=9`
  };
  // Recovered from a guild's reports, so page one never lists it.
  const recovered = {
    ...own,
    killedAt: "2026-12-03T20:00:00.000Z",
    reportUrl: reportUrl("guildReport"),
    fightUrl: `${reportUrl("guildReport")}#fight=4`
  };
  const recoveredWipe = mythicWipe({
    ...raid,
    bossId: "3302",
    bossName: "The Coiled Altar",
    journalBossId: null,
    attemptedAt: "2026-12-04T20:00:00.000Z",
    reportUrl: reportUrl("guildWipes"),
    fightUrl: `${reportUrl("guildWipes")}#fight=5`
  });

  it("keeps it, drops what it re-read and found gone, and queues nothing", async () => {
    await seedCompleteSnapshot(repositories);
    const { evidence } = repositories;
    let at = new Date("2026-12-20T12:00:00.000Z");
    const reserve = (lightRefresh: boolean) =>
      evidence.reserve({
        key: rootKey,
        origin: "refresh",
        at,
        freshnessCutoff: at,
        lightRefresh
      });
    const seed = await reserve(false);
    await evidence.publish(seed.run.id, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [own, gone, recovered],
      wipes: [recoveredWipe],
      tierBests: [],
      parsedFightUrls: [own.fightUrl, gone.fightUrl, recovered.fightUrl],
      completedAt: at
    });

    const queries: string[] = [];
    const warcraftLogs = createWarcraftLogsClient({
      clientId: "id",
      clientSecret: "secret",
      fetch: async (input, init) => {
        if (String(input).includes("/oauth/token"))
          return json({ access_token: "token", expires_in: 3_600 });
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        const name = query.match(/query (\w+)/)?.[1] ?? "";
        queries.push(name);
        if (name === "RecentReports")
          return json({
            data: {
              characterData: {
                character: {
                  server: { normalizedName: rootKey.realm },
                  recentReports: {
                    has_more_pages: false,
                    data: [
                      {
                        code: "ownReport",
                        startTime: Date.parse("2026-12-10T20:00:00.000Z"),
                        zone: { id: 53, name: raid.raidName, encounters: [] },
                        guild: null,
                        fights: [
                          {
                            id: 1,
                            encounterID: 3301,
                            name: own.bossName,
                            startTime: 0,
                            endTime: 60_000,
                            kill: true,
                            difficulty: 5,
                            friendlyPlayers: [7],
                            gameZone: { id: 3004, name: raid.raidName }
                          }
                        ]
                      }
                    ]
                  }
                }
              }
            }
          });
        if (name === "ReportActors")
          return json({
            data: {
              reportData: {
                report0: {
                  code: "ownReport",
                  masterData: {
                    actors: [
                      {
                        id: 7,
                        name: rootKey.name,
                        server: rootKey.realm,
                        type: "Player"
                      }
                    ]
                  }
                }
              }
            }
          });
        if (name === "ZoneRankings" || query.includes("zoneRankings"))
          return json({
            data: {
              characterData: {
                character: {
                  damage: { rankings: [] },
                  healing: { rankings: [] },
                  bossDamage: { rankings: [] }
                }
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
      pointsReserve: 0,
      capRetryMs: 1_800_000,
      transientRetryMs: 900_000,
      killSettleMs: 7 * day,
      retryCostCeiling: 250,
      failureCooldownMs: 1_800_000
    });

    for (let refresh = 0; refresh < 2; refresh += 1) {
      at = new Date(at.getTime() + 10 * 60_000);
      queries.length = 0;
      const { run } = await reserve(true);
      await handler.execute({ runId: run.id, mode: "light" });

      const held = (await evidence.getCompleted(rootKey))!;
      expect(held.kills.map((kill) => kill.fightUrl).sort()).toEqual(
        [own.fightUrl, recovered.fightUrl].sort()
      );
      expect(held.wipes.map((wipe) => wipe.fightUrl)).toEqual([
        recoveredWipe.fightUrl
      ]);
      expect(await evidence.find(run.id)).toMatchObject({
        status: "complete",
        limitationCode: null,
        retryAfterAt: null
      });
      expect(queries).not.toContain("ReportByCode");
      expect(queries.filter((name) => name === "RecentReports")).toHaveLength(
        1
      );
    }

    const queued: string[] = [];
    const resumed = await resumeWaitingEvidence(
      evidence,
      {
        enqueueCharacterEvidence: async (runId) => {
          queued.push(runId);
          return runId;
        }
      },
      {
        freshnessCutoff: at,
        limit: 10,
        at: new Date(at.getTime() + 30 * day)
      }
    );
    expect({ resumed, queued }).toEqual({ resumed: 0, queued: [] });
  });
});
