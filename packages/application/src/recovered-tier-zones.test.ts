import type {
  StagedEvidenceCollection,
  StoredKillTier,
  TerminalTier
} from "@slashwho/database";
import type { WarcraftLogsGateway } from "@slashwho/warcraftlogs";
import { describe, expect, it } from "vitest";

import {
  createApplicantEvidenceJobHandler,
  type ApplicantEvidenceStore
} from "./applicant-evidence-job-handler";
import { terminalTiersFromStage } from "./evidence-publication";

/**
 * Whole runs over one character's store, each reading what the last one left.
 * Every stored kill is in a raid finished for kills, so no run finds one: the
 * zones asked for come from stored kills alone (#978).
 */
const key = { region: "eu" as const, realm: "silvermoon", name: "sentinel" };
const settleMs = 7 * 24 * 60 * 60 * 1_000;

const raids = {
  38: ["2657", "Nerub-ar Palace", "Queen Ansurek", "2024-10-01"],
  42: ["2769", "Liberation of Undermine", "Vexie", "2025-04-01"],
  44: ["2810", "Manaforge Omega", "Plexus Sentinel", "2025-10-01"],
  46: ["2912", "The Voidspire", "Imperator Averzian", "2026-05-01"]
} as const;
type Zone = keyof typeof raids;

const storedKill = (zone: Zone): StoredKillTier => {
  const [raidId, raidName, bossName, day] = raids[zone];
  return { raidId, raidName, bossName, killedAt: `${day}T20:00:00.000Z` };
};

type Answer = "ranked" | "empty" | "failed";

function character(
  zones: readonly Zone[],
  options: Readonly<{
    answers?: Partial<Record<Zone, Answer>>;
    limitation?: "history_limit" | "request_cap";
    parseRequestCap?: number;
    marks?: readonly TerminalTier[];
    tierSearch?: string;
    failPublish?: boolean;
  }> = {}
) {
  let clock = Date.parse("2026-12-23T12:00:00.000Z");
  const marks: TerminalTier[] = [
    ...zones.flatMap((zone) => [
      { raidId: raids[zone][0], domain: "kills" as const },
      { raidId: raids[zone][0], domain: "parses" as const }
    ]),
    ...(options.marks ?? [])
  ];
  const collected = new Map<string, string>();
  const published: Parameters<ApplicantEvidenceStore["publish"]>[1][] = [];
  let staged: StagedEvidenceCollection | null = null;
  const run = {
    id: "00000000-0000-4000-8000-000000000001",
    key,
    status: "queued" as const,
    createdAt: new Date(clock),
    wclClientIdEncrypted: null,
    wclClientSecretEncrypted: null,
    className: null,
    ...(options.tierSearch
      ? { mode: "tier_search" as const, tierSearchRaidId: options.tierSearch }
      : {})
  };
  const evidence: ApplicantEvidenceStore = {
    async storedEvidenceTiers() {
      return { kills: zones.map(storedKill), wipes: [] };
    },
    async terminalTiers() {
      return marks;
    },
    async markTerminalTiers(_key, tiers) {
      marks.push(...tiers);
    },
    async find() {
      return run;
    },
    async claim() {
      return run;
    },
    async publish(_id, result) {
      if (options.failPublish) throw new Error("connection_lost");
      published.push(result);
      for (const best of result.tierBests)
        collected.set(best.raidId, result.completedAt.toISOString());
    },
    async fail() {},
    async recordLimitation() {},
    async recordRunCost() {},
    async openRunCost() {},
    async stageCollection(_id, payload) {
      staged = JSON.parse(JSON.stringify(payload)) as StagedEvidenceCollection;
    },
    async stagedCollection() {
      return null;
    },
    async collectedTierZones() {
      return [...collected];
    },
    async hydratedFightUrls() {
      return [];
    }
  };
  const asked: number[] = [];
  const getFirstKillReports: WarcraftLogsGateway["getFirstKillReports"] =
    async (_key, read) => {
      const plan = read.plan.tierZones([], read.parseRequestCap);
      const failed: string[] = [];
      const answered: string[] = [];
      const tierBests = plan.zones.flatMap(({ zoneId, raidName }) => {
        asked.push(zoneId);
        const answer = options.answers?.[zoneId as Zone] ?? "ranked";
        (answer === "failed" ? failed : answered).push(String(zoneId));
        return answer === "ranked"
          ? [
              {
                raidId: String(zoneId),
                raidName,
                bossId: "1",
                bossName: "Boss",
                rankingsUrl: "https://www.warcraftlogs.com/character/x",
                performance: {
                  spec: null,
                  damage: { state: "unavailable" as const },
                  healing: { state: "unavailable" as const },
                  bossDamage: { state: "unavailable" as const }
                }
              }
            ]
          : [];
      });
      const code =
        failed.length > 0
          ? ("parse_unavailable" as const)
          : plan.unreached.length > 0
            ? ("parse_request_cap" as const)
            : null;
      return {
        kind: "evidence",
        kills: [],
        wipes: [],
        tierBests,
        answeredTierZones: answered,
        parsedFightUrls: [],
        troubledRaidIds: {
          parses: [],
          tierBests: [
            ...failed,
            ...plan.unreached.map(({ zoneId }) => String(zoneId))
          ]
        },
        ...(options.limitation
          ? { limitation: { kind: "limitation", code: options.limitation } }
          : {}),
        ...(code ? { parseLimitation: { kind: "limitation", code } } : {})
      };
    };
  return {
    published,
    staged: () => staged!,
    zoneMarks: () =>
      marks
        .filter(({ domain }) => domain === "tier_bests")
        .map(({ raidId }) => raidId),
    marks,
    /** One run; answers with the zones it asked for. */
    async run() {
      asked.length = 0;
      clock += 60 * 60 * 1_000;
      await createApplicantEvidenceJobHandler({
        evidence,
        warcraftLogs: {
          getFirstKillReports,
          getRateLimit: async () => ({
            kind: "rate_limit",
            limitPerHour: 18_000,
            pointsSpentThisHour: 0,
            pointsResetInSeconds: 949
          })
        },
        now: () => new Date(clock),
        requestCap: 500,
        parseRequestCap: options.parseRequestCap ?? 24,
        capRetryMs: 1_800_000,
        transientRetryMs: 900_000,
        pointsReserve: 0,
        killSettleMs: settleMs,
        retryCostCeiling: 250,
        failureCooldownMs: 1_800_000
      }).execute(run.id);
      return [...asked];
    }
  };
}

describe("recovering the best parses of finished raids (#978)", () => {
  it.each([undefined, "history_limit", "request_cap"] as const)(
    "asks each missing zone once, ranked or empty (scan limitation: %s)",
    async (limitation) => {
      const c = character([42, 44], {
        answers: { 42: "empty" },
        ...(limitation ? { limitation } : {})
      });
      await expect(c.run()).resolves.toEqual([44, 42]);
      expect(c.published[0]!.tierBests.map(({ raidId }) => raidId)).toEqual([
        "44"
      ]);
      expect(c.zoneMarks()).toEqual(["42", "44"]);
      await expect(c.run()).resolves.toEqual([]);
    }
  );

  it("adds no kill or parse mark, and no kill, on a limited scan", async () => {
    const c = character([44], { limitation: "history_limit" });
    const before = c.marks.length;
    await c.run();
    expect(c.marks.slice(before)).toEqual([
      { raidId: "44", domain: "tier_bests" }
    ]);
    expect(c.published[0]).toMatchObject({ kills: [], wipes: [] });
  });

  it("asks again for a zone that failed, leaving the others settled", async () => {
    const c = character([42, 44], { answers: { 44: "failed" } });
    await expect(c.run()).resolves.toEqual([44, 42]);
    expect(c.zoneMarks()).toEqual(["42"]);
    await expect(c.run()).resolves.toEqual([44]);
  });

  it("reaches zones left over by the budget later, then completes", async () => {
    // (5 - 1) / 2 = 2 zones a run.
    const c = character([38, 42, 44], {
      parseRequestCap: 5,
      answers: { 38: "empty" }
    });
    await expect(c.run()).resolves.toEqual([44, 42]);
    expect(c.published[0]).toMatchObject({
      state: "partial",
      parseLimitationCode: "parse_request_cap",
      retryAfterAt: expect.any(Date)
    });
    expect(c.zoneMarks()).toEqual(["42", "44"]);
    await expect(c.run()).resolves.toEqual([38]);
    await expect(c.run()).resolves.toEqual([]);
    expect(c.published.slice(1).map(({ state }) => state)).toEqual([
      "complete",
      "complete"
    ]);
  });

  it("is not misled by marks under in-game ids", async () => {
    const c = character([44], {
      marks: [{ raidId: "2810", domain: "tier_bests" }]
    });
    await expect(c.run()).resolves.toEqual([44]);
  });

  it("recovers nothing on a tier search", async () => {
    const c = character([42, 44], { tierSearch: "1307" });
    await expect(c.run()).resolves.toEqual([]);
    expect(c.zoneMarks()).toEqual([]);
  });

  it("stages what it settled, for a republished run to mark", async () => {
    const c = character([44], {
      answers: { 44: "empty" },
      limitation: "history_limit",
      failPublish: true
    });
    await c.run();
    expect(terminalTiersFromStage(c.staged(), settleMs)).toEqual([
      { raidId: "44", domain: "tier_bests" }
    ]);
  });
});
