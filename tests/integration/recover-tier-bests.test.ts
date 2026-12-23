import type { Pool } from "pg";
import { createApplicantEvidenceJobHandler } from "@slashwho/application";
import { staleReadNeedsOnlyNewestPage } from "../../packages/application/src/settled-collection";
import type { WarcraftLogsGateway } from "../../packages/warcraftlogs/src";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestRepositories } from "./test-repositories";
import {
  mythicKill,
  resetRepositoryTables,
  rootKey,
  seedCompleteSnapshot,
  startRepositoryDatabase
} from "./repository-fixtures";

const day = 24 * 60 * 60 * 1_000;

describe("recovering the best parses of finished raids (#978)", () => {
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

  it("asks once, changes no kill, and leaves the character light", async () => {
    await seedCompleteSnapshot(repositories);
    const { evidence } = repositories;
    let at = new Date("2026-12-20T12:00:00.000Z");
    const reserve = () =>
      evidence.reserve({
        key: rootKey,
        origin: "dossier_read",
        at,
        freshnessCutoff: at
      });

    // Two finished raids under in-game ids, marked done for best parses under
    // those ids with nothing stored, as #975 left them.
    const palace = mythicKill({
      raidId: "2657",
      killedAt: "2024-10-01T20:00:00.000Z"
    });
    const manaforge = mythicKill({
      raidId: "2810",
      raidName: "Manaforge Omega",
      bossId: "3129",
      bossName: "Plexus Sentinel",
      journalBossId: null,
      killedAt: "2025-10-01T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/other",
      fightUrl: "https://www.warcraftlogs.com/reports/other#fight=2"
    });
    // After Manaforge Omega closed, so its parses are never asked for.
    const late = {
      ...manaforge,
      killedAt: "2026-07-01T20:00:00.000Z",
      fightUrl: "https://www.warcraftlogs.com/reports/other#fight=3"
    };
    const seed = await reserve();
    await evidence.publish(seed.run.id, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [palace, manaforge, late],
      wipes: [],
      tierBests: [],
      parsedFightUrls: [palace.fightUrl, manaforge.fightUrl],
      completedAt: at
    });
    await evidence.markTerminalTiers(
      rootKey,
      ["2657", "2810"].flatMap((raidId) =>
        (["kills", "parses", "tier_bests"] as const).map((domain) => ({
          raidId,
          domain
        }))
      ),
      at
    );
    const kills = async () => (await evidence.getCompleted(rootKey))!.kills;
    const withoutIds = async () =>
      (await kills()).map((k) => ({ ...k, id: 0 }));
    const before = await withoutIds();
    expect(before).toHaveLength(3);

    const asked: number[][] = [];
    const getFirstKillReports: WarcraftLogsGateway["getFirstKillReports"] =
      async (_key, options) => {
        const { zones } = options.plan.tierZones([], options.parseRequestCap);
        const ids = zones.map(({ zoneId }) => zoneId);
        asked.push(ids);
        return {
          kind: "evidence",
          kills: [],
          wipes: [],
          // Zone 38 ranks the character nowhere.
          tierBests: ids.includes(44)
            ? [
                {
                  raidId: "44",
                  raidName: "Manaforge Omega",
                  bossId: "3129",
                  bossName: "Plexus Sentinel",
                  rankingsUrl:
                    "https://www.warcraftlogs.com/character/eu/silvermoon/x",
                  performance: {
                    spec: null,
                    damage: { state: "available", percentile: 0 },
                    healing: { state: "unavailable" },
                    bossDamage: { state: "unavailable" }
                  }
                }
              ]
            : [],
          answeredTierZones: ids.map(String),
          parsedFightUrls: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        };
      };
    const handler = createApplicantEvidenceJobHandler({
      evidence,
      warcraftLogs: {
        getFirstKillReports,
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
    const collect = async () => {
      at = new Date(at.getTime() + day);
      const { run } = await reserve();
      await handler.execute(run.id);
      expect((await evidence.find(run.id))?.status).toBe("complete");
    };
    const light = async () => {
      const completed = await evidence.getCompleted(rootKey);
      return staleReadNeedsOnlyNewestPage({
        key: rootKey,
        at,
        completed,
        completedVersionCurrent: true,
        // No run here asks Raider.IO, so its weekly recheck is held as done.
        evidence: { ...evidence, lastRaiderIoRecoveryAt: async () => at }
      });
    };

    await expect(light()).resolves.toBe(false);
    await collect();
    await collect();

    expect(asked).toEqual([[44, 38], []]);
    await expect(withoutIds()).resolves.toEqual(before);
    expect((await evidence.getCompleted(rootKey))!.tierBests).toEqual([
      expect.objectContaining({
        raidId: "44",
        performance: expect.objectContaining({
          damage: { state: "available", percentile: 0 },
          healing: { state: "unavailable" }
        })
      })
    ]);
    await expect(light()).resolves.toBe(true);
  });
});
