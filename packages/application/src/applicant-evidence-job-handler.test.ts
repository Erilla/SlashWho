import { levelOf, recordingLogger } from "./test-support/recording-logger";
import { readFileSync } from "node:fs";

import type {
  CharacterRaiderIoFirstKillInput,
  EvidenceRunPhase,
  EvidenceRunCost,
  EvidenceRunCostOpening,
  RaiderIoLoggedEncounterAnswers,
  StagedEvidenceCollection,
  StoredKillTier,
  StoredWipeTier,
  TerminalTier
} from "@slashwho/database";
import { mergeRaiderIoFirstKills } from "@slashwho/database";
import {
  createWarcraftLogsClient,
  type WarcraftLogsCollectionPlan,
  type WarcraftLogsFirstKillEvidence,
  type WarcraftLogsGateway
} from "@slashwho/warcraftlogs";
import type { BlizzardGateway } from "@slashwho/blizzard";
import {
  raiderIoHistoricTierOrdinals,
  type RaiderIoGateway
} from "@slashwho/raiderio";
import { supportedRaidCatalogue, type CharacterKey } from "@slashwho/domain";
import { describe, expect, it, vi } from "vitest";

import {
  COST_OPENING_WAIT_MS,
  createApplicantEvidenceJobHandler,
  type ApplicantEvidenceJobHandlerOptions,
  type ApplicantEvidenceStore
} from "./applicant-evidence-job-handler";
import { encryptCredential, parseEncryptionKey } from "./credential-encryption";
import { fullEvidencePhasePlan } from "./evidence-phase-ledger";
import {
  attributeThrottlesTo,
  upstreamThrottleRecord
} from "./throttle-attribution";

const encryptionKey = parseEncryptionKey("a".repeat(64));
const key = { region: "eu" as const, realm: "silvermoon", name: "rinn" };
const run = {
  id: "00000000-0000-4000-8000-000000000001",
  key,
  status: "queued" as const,
  createdAt: new Date("2026-09-13T12:00:00.000Z"),
  wclClientIdEncrypted: null as string | null,
  wclClientSecretEncrypted: null as string | null,
  className: null as string | null
};

/** The collection plan a run handed the gateway on one call. */
function planOf(
  getFirstKillReports: { mock: { calls: readonly (readonly unknown[])[] } },
  call = 0
): WarcraftLogsCollectionPlan {
  return (
    getFirstKillReports.mock.calls[call]![1] as {
      plan: WarcraftLogsCollectionPlan;
    }
  ).plan;
}

/**
 * A Mythic kill any plan spends on -- inside its raid's content window, in a
 * raid with Mythic rankings -- unless told the fight or its raid is settled.
 * Filed under `raidId`, so a test names the raid it is about.
 */
function plannableKill(
  raidId: string,
  code = `report${raidId}`,
  fightId = 4
): WarcraftLogsFirstKillEvidence {
  const reportUrl = `https://www.warcraftlogs.com/reports/${code}`;
  return {
    raidId,
    raidName: "The Eternal Palace",
    bossId: "2299",
    bossName: "Queen Azshara",
    journalBossId: "2361",
    bossOrder: 8,
    killedAt: "2020-01-14T20:34:49.222Z",
    reportCode: code,
    fightId,
    difficulty: 5,
    performance: {
      damage: { state: "unavailable" },
      healing: { state: "unavailable" },
      bossDamage: { state: "unavailable" }
    },
    reportUrl,
    fightUrl: `${reportUrl}#fight=${fightId}`,
    guild: null
  };
}

// Keeps the admission gate open for every test that is not about the budget:
// the handler now reads the allowance before it collects anything.
const openGate = {
  getRateLimit: async () => ({
    kind: "rate_limit" as const,
    limitPerHour: 18_000,
    pointsSpentThisHour: 0,
    pointsResetInSeconds: 949
  })
};

// The configuration every test runs under unless it says otherwise. A test
// names only what it is about, so an option added to the handler is one edit
// here rather than one in every test.
const DEFAULT_HANDLER_OPTIONS = {
  requestCap: 500,
  parseRequestCap: 24,
  capRetryMs: 1_800_000,
  transientRetryMs: 900_000,
  pointsReserve: 1_500,
  killSettleMs: 7 * 24 * 60 * 60 * 1000,
  retryCostCeiling: 250,
  failureCooldownMs: 1_800_000
} satisfies Partial<ApplicantEvidenceJobHandlerOptions>;

function handlerFor(
  overrides: Partial<ApplicantEvidenceJobHandlerOptions> &
    Pick<ApplicantEvidenceJobHandlerOptions, "evidence" | "warcraftLogs">
) {
  return createApplicantEvidenceJobHandler({
    ...DEFAULT_HANDLER_OPTIONS,
    ...overrides
  });
}

function store(
  activeRun: typeof run = run,
  hydrated: readonly string[] = []
): ApplicantEvidenceStore & {
  published: Array<{
    runId: string;
    result: Parameters<ApplicantEvidenceStore["publish"]>[1];
  }>;
  failed: Array<{ runId: string; code: string }>;
  noted: Array<{ runId: string; code: string }>;
  marked: Array<{ raidId: string; domain: string }>;
  settleCutoffs: Date[];
  stored: TerminalTier[];
  storedKills: StoredKillTier[];
  storedWipes: StoredWipeTier[];
  staged: Map<string, StagedEvidenceCollection>;
  costs: EvidenceRunCost[];
} {
  const published: Array<{
    runId: string;
    result: Parameters<ApplicantEvidenceStore["publish"]>[1];
  }> = [];
  const failed: Array<{ runId: string; code: string }> = [];
  const noted: Array<{ runId: string; code: string }> = [];
  const marked: Array<{ raidId: string; domain: string }> = [];
  const settleCutoffs: Date[] = [];
  const stored: TerminalTier[] = [];
  const storedKills: StoredKillTier[] = [];
  const storedWipes: StoredWipeTier[] = [];
  const staged = new Map<string, StagedEvidenceCollection>();
  const costs: EvidenceRunCost[] = [];
  return {
    published,
    costs,
    failed,
    noted,
    marked,
    settleCutoffs,
    stored,
    storedKills,
    storedWipes,
    async storedEvidenceTiers() {
      return { kills: storedKills, wipes: storedWipes };
    },
    async terminalTiers() {
      return stored;
    },
    async markTerminalTiers(_key, tiers) {
      marked.push(...tiers);
    },
    staged,
    async find(id) {
      return id === activeRun.id ? activeRun : null;
    },
    async claim(id) {
      return id === activeRun.id ? activeRun : null;
    },
    async publish(runId, result) {
      published.push({ runId, result });
    },
    async fail(runId, code) {
      failed.push({ runId, code });
    },
    async recordLimitation(runId, code) {
      noted.push({ runId, code });
    },
    async recordRunCost(cost) {
      costs.push(cost);
    },
    async openRunCost() {},
    async stageCollection(runId, payload) {
      staged.set(runId, payload);
    },
    async stagedCollection(runId) {
      return staged.get(runId) ?? null;
    },
    async collectedTierZones() {
      return [];
    },
    async hydratedFightUrls(_key, settledBefore) {
      settleCutoffs.push(settledBefore);
      return hydrated;
    }
  };
}

describe("applicant evidence job handler", () => {
  describe("upstream history ceiling publication", () => {
    const alias = { region: "eu", realm: "old-realm", name: "former" } as const;
    const emptyEvidence = {
      kind: "evidence" as const,
      kills: [],
      wipes: [],
      tierBests: [],
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] }
    };
    const ceiling = {
      kind: "limitation" as const,
      code: "history_limit" as const
    };
    const now = () => new Date("2026-09-13T12:01:00.000Z");

    it("records an alias ceiling after current-name history completes", async () => {
      const evidence = store();
      evidence.historicAliases = async () => [alias];
      const phases = fullEvidencePhasePlan().map(
        (id, ordinal): EvidenceRunPhase => ({
          id,
          ordinal,
          state: "pending",
          startedAt: null,
          completedAt: null,
          limitationCode: null
        })
      );
      evidence.listPhases = async () => phases;
      evidence.recordPhaseTransitions = async (_runId, updates) => {
        for (const update of updates)
          Object.assign(
            phases.find((phase) => phase.id === update.id)!,
            update
          );
      };
      await handlerFor({
        evidence,
        now,
        pointsReserve: 0,
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async (requested, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            if (requested.name === alias.name)
              options.onLimitation?.("history_scan", "history_limit");
            options.onRequest?.({
              query: "ranking_identities",
              limited: false,
              durationMs: 0
            });
            return requested.name === alias.name
              ? {
                  ...emptyEvidence,
                  limitation: ceiling,
                  historyScanLimitReached: true
                }
              : emptyEvidence;
          }
        }
      }).execute(run.id);
      expect(evidence.published[0]?.result).toMatchObject({
        state: "partial",
        limitationCode: "history_limit"
      });
      expect(
        phases.find((phase) => phase.id === "warcraft_logs_history")
      ).toMatchObject({ state: "limited", limitationCode: "history_limit" });
      expect(
        phases.find((phase) => phase.id === "warcraft_logs_ranking_identities")
      ).toMatchObject({ state: "completed", limitationCode: null });
    });

    it.each([
      undefined,
      "parse_request_cap" as const,
      "parse_unavailable" as const
    ])(
      "clears a staged bookmark without hiding parse retries (%s)",
      async (parseCode) => {
        const evidence = store();
        evidence.storedEvidenceTiers = async () => ({
          kills: [],
          wipes: [],
          historyScanResumePage: 6,
          historyScanResumeBoundaryReportCode: "oldBoundary"
        });
        await handlerFor({
          evidence,
          now,
          pointsReserve: 0,
          warcraftLogs: {
            ...openGate,
            getFirstKillReports: async () => ({
              ...emptyEvidence,
              limitation: ceiling,
              historyScanLimitReached: true,
              ...(parseCode
                ? { parseLimitation: { kind: "limitation", code: parseCode } }
                : {})
            })
          }
        }).execute(run.id);
        expect(evidence.staged.get(run.id)).toMatchObject({
          state: "partial",
          historyScanResumePage: null,
          historyScanResumeBoundaryReportCode: null
        });
        expect(evidence.published[0]?.result).toMatchObject({
          state: "partial",
          limitationCode: "history_limit",
          historyScanResumePage: null,
          historyScanResumeBoundaryReportCode: null
        });
        expect(evidence.marked).toEqual([]);
        if (parseCode)
          expect(evidence.published[0]?.result.retryAfterAt).toBeInstanceOf(
            Date
          );
        else
          expect(evidence.published[0]?.result).not.toHaveProperty(
            "retryAfterAt"
          );
      }
    );

    it.each(["request_cap", "unavailable", "rate_limited"] as const)(
      "retains %s from an alias alongside the current ceiling",
      async (code) => {
        for (const rootOnly of [false, true])
          for (const aliasOnly of [false, true]) {
            const evidence = store();
            evidence.historicAliases = async () => [alias];
            const getFirstKillReports = vi.fn<
              WarcraftLogsGateway["getFirstKillReports"]
            >(async (requested) =>
              requested.name === alias.name
                ? aliasOnly
                  ? { kind: "limitation", code, retryAfterMs: 90000 }
                  : {
                      ...emptyEvidence,
                      limitation: {
                        kind: "limitation",
                        code,
                        retryAfterMs: 90000
                      }
                    }
                : rootOnly
                  ? ceiling
                  : {
                      ...emptyEvidence,
                      limitation: ceiling,
                      historyScanLimitReached: true
                    }
            );
            await handlerFor({
              evidence,
              now,
              pointsReserve: 0,
              warcraftLogs: { ...openGate, getFirstKillReports }
            }).execute(run.id);
            expect(getFirstKillReports).toHaveBeenCalledTimes(2);
            expect(evidence.published[0]?.result).toMatchObject({
              state: "partial",
              limitationCode: code,
              retryAfterAt: new Date("2026-09-13T12:02:30.000Z")
            });
          }
      }
    );

    it("keeps a current transient failure when the alias reaches its ceiling", async () => {
      const evidence = store();
      evidence.historicAliases = async () => [alias];
      await handlerFor({
        evidence,
        now,
        pointsReserve: 0,
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async (requested) =>
            requested.name === alias.name
              ? ceiling
              : {
                  ...emptyEvidence,
                  limitation: { kind: "limitation", code: "unavailable" }
                }
        }
      }).execute(run.id);
      expect(evidence.published[0]?.result).toMatchObject({
        limitationCode: "unavailable",
        retryAfterAt: expect.any(Date)
      });
    });

    it("clears an alias bookmark at the ceiling and leaves its history partial", async () => {
      const evidence = store();
      evidence.historicAliases = async () => [alias];
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        historicAliasProgress: [
          {
            key: alias,
            historyScanResumePage: 19,
            historyScanResumeBoundaryReportCode: "oldBoundary",
            historyComplete: false,
            parseWorkOutstanding: false,
            pendingParseFightUrls: []
          }
        ]
      });
      await handlerFor({
        evidence,
        now,
        pointsReserve: 0,
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async (requested) =>
            requested.name === alias.name
              ? {
                  ...emptyEvidence,
                  limitation: ceiling,
                  historyScanLimitReached: true
                }
              : emptyEvidence
        }
      }).execute(run.id);
      const progress = evidence.published[0]?.result.historicAliasProgress?.[0];
      expect(progress).toMatchObject({ key: alias, historyComplete: false });
      expect(progress).not.toHaveProperty("historyScanResumePage");
      expect(progress).not.toHaveProperty(
        "historyScanResumeBoundaryReportCode"
      );
    });

    it("schedules deferred alias work despite the current history ceiling", async () => {
      const evidence = store();
      evidence.historicAliases = async () => [alias];
      await handlerFor({
        evidence,
        now,
        pointsReserve: 0,
        requestCap: 1,
        parseRequestCap: 0,
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async () => ({
            ...emptyEvidence,
            limitation: ceiling,
            historyScanLimitReached: true
          })
        }
      }).execute(run.id);
      expect(evidence.published[0]?.result).toMatchObject({
        state: "partial",
        limitationCode: "request_cap",
        retryAfterAt: expect.any(Date)
      });
    });
  });
  it.each([
    {
      name: "scans after a fresh run that left no parse work",
      lastCleanKillScanAt: "2026-09-19T11:30:00.000Z",
      parseWorkOutstanding: false,
      expectedRequestCap: 300,
      expectedParseRequestCap: 8
    },
    {
      name: "skips a fresh scan when the prior run left parse work",
      lastCleanKillScanAt: "2026-09-19T11:30:00.000Z",
      parseWorkOutstanding: true,
      expectedRequestCap: 0,
      expectedParseRequestCap: 107
    },
    {
      name: "rescans parse work when the clean scan is a day old",
      lastCleanKillScanAt: "2026-09-18T12:00:00.000Z",
      parseWorkOutstanding: true,
      expectedRequestCap: 300,
      expectedParseRequestCap: 8
    }
  ])(
    "$name",
    async ({
      lastCleanKillScanAt,
      parseWorkOutstanding,
      expectedRequestCap,
      expectedParseRequestCap
    }) => {
      // Break caught: freshness alone cannot identify a parse-only resume. A
      // clean, complete run followed by a manual refresh still needs to look
      // for new kills; only the prior run's parse shortfall licenses no scan.
      // Even that licence expires so a long hydration chain periodically
      // checks for new raid nights.
      const evidence = store();
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        lastCleanKillScanAt,
        parseWorkOutstanding
      });
      const getFirstKillReports = vi.fn(
        async (
          _key: Parameters<WarcraftLogsGateway["getFirstKillReports"]>[0],
          collection: Parameters<WarcraftLogsGateway["getFirstKillReports"]>[1]
        ) => ({
          kind: "evidence" as const,
          ...(collection.requestCap === 0 ? { scanSkipped: true } : {}),
          parsedFightUrls: [],
          troubledRaidIds: { parses: [], tierBests: [] },
          tierBests: [],
          kills: [],
          wipes: []
        })
      );
      const handler = handlerFor({
        evidence,
        warcraftLogs: { ...openGate, getFirstKillReports },
        parseRequestCap: 8,
        now: () => new Date("2026-09-19T12:00:00.000Z")
      });

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({
          requestCap: expectedRequestCap,
          parseRequestCap: expectedParseRequestCap
        })
      );
    }
  );

  it("publishes the complete high-volume scan using the worker request cap", async () => {
    // Break caught: evidence collection could retain the short web timeout cap
    // and never reach current-tier reports for a prolific character.
    //
    // The expected cap is 300, not the configured 500, since #320 scales the
    // scan to the reported allowance -- 18000 here. The point this test makes
    // is unchanged: 300 is still far past the web path's 80, and past the
    // deepest scan yet observed at 190.
    const evidence = store();
    const getFirstKillReports = vi.fn(async () => ({
      kind: "evidence" as const,
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] },
      tierBests: [],
      kills: [
        {
          raidId: "42",
          raidName: "Current Tier",
          bossId: "7",
          bossName: "Final Boss",
          journalBossId: "7",
          bossOrder: 7,
          killedAt: "2026-09-12T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/report",
          fightUrl: "https://www.warcraftlogs.com/reports/report#fight=7",
          guild: { name: "Guild", region: "eu", realm: "Silvermoon" },
          reportCode: "report",
          fightId: 7,
          difficulty: 5,
          performance: {
            damage: { state: "unavailable" as const },
            healing: { state: "unavailable" as const },
            bossDamage: { state: "unavailable" as const }
          }
        }
      ],
      wipes: [
        {
          raidId: "42",
          raidName: "Current Tier",
          bossId: "6",
          bossName: "Wiped Boss",
          journalBossId: "6",
          bossOrder: 6,
          attemptedAt: "2026-09-12T19:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/wipe",
          fightUrl: "https://www.warcraftlogs.com/reports/wipe#fight=6"
        }
      ]
    }));
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports } as Pick<
        WarcraftLogsGateway,
        "getFirstKillReports" | "getRateLimit"
      >,
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(getFirstKillReports).toHaveBeenCalledWith(key, {
      requestCap: 300,
      parseRequestCap: 8,
      plan: expect.any(Object),
      // Nothing stored yet, so nothing to re-read.
      storedKillReportCodes: [],
      onLimitation: expect.any(Function),
      onRequest: expect.any(Function),
      signal: expect.any(AbortSignal)
    });
    // Nothing stored, so nothing the plan may skip.
    const plan = planOf(getFirstKillReports);
    expect(plan.tierZones([plannableKill("23")], 8).zones).toHaveLength(1);
    expect(plan.parseGroups([plannableKill("23")]).groups).toHaveLength(1);
    expect(evidence.published).toEqual([
      {
        runId: run.id,
        result: {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          parseLimitationCodesSeen: [],
          cuttingEdges: [],
          parsedFightUrls: [],
          tierBests: [],
          kills: [
            expect.objectContaining({
              bossName: "Final Boss",
              raidName: "Current Tier"
            })
          ],
          wipes: [
            expect.objectContaining({
              bossName: "Wiped Boss",
              raidName: "Current Tier"
            })
          ],
          completedAt: new Date("2026-09-13T12:01:00.000Z")
        }
      }
    ]);
  });

  it("collects a former name without applying the terminal kill scan floor", async () => {
    const evidence = store();
    const alias = { region: "eu", realm: "neptulon", name: "former" } as const;
    evidence.historicAliases = vi.fn().mockResolvedValue([alias]);
    const getFirstKillReports = vi.fn(async (requested: CharacterKey) => ({
      kind: "evidence" as const,
      ...(requested.name === "former"
        ? { omittedInvalidTimestamp: true as const }
        : {}),
      kills:
        requested.name === "former"
          ? [
              {
                raidId: "42",
                raidName: "Old Tier",
                bossId: "7",
                bossName: "Old Boss",
                journalBossId: "7",
                bossOrder: 7,
                killedAt: "2024-01-01T20:00:00.000Z",
                reportUrl: "https://www.warcraftlogs.com/reports/oldreport",
                fightUrl:
                  "https://www.warcraftlogs.com/reports/oldreport#fight=7",
                reportCode: "oldreport",
                fightId: 7,
                difficulty: 5,
                guild: null,
                performance: {
                  damage: { state: "unavailable" as const },
                  healing: { state: "unavailable" as const },
                  bossDamage: { state: "unavailable" as const }
                }
              }
            ]
          : [],
      wipes: [],
      tierBests: [],
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] }
    }));
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });
    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });
    expect(getFirstKillReports).toHaveBeenCalledWith(
      alias,
      expect.not.objectContaining({ killScanFloor: expect.anything() })
    );
    expect(evidence.published[0]?.result.kills).toEqual([
      expect.objectContaining({ bossName: "Old Boss" })
    ]);
    expect(evidence.published[0]?.result).toMatchObject({
      state: "complete",
      omittedInvalidTimestamp: true
    });
  });

  it("does not admit more identity scans or parses than the light-run budget", async () => {
    const evidence = store();
    let turn = 0;
    evidence.storedEvidenceTiers = async () => ({
      kills: [],
      wipes: [],
      identityScanTurn: turn
    });
    evidence.historicAliases = async () => [
      { region: "eu", realm: "one", name: "former-one" },
      { region: "eu", realm: "two", name: "former-two" }
    ];
    const getFirstKillReports = vi.fn<
      WarcraftLogsGateway["getFirstKillReports"]
    >(async () => ({
      kind: "evidence" as const,
      kills: [],
      wipes: [],
      tierBests: [],
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] }
    }));
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      requestCap: 1,
      parseRequestCap: 0,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });
    await handler.execute(run.id);
    expect(getFirstKillReports).toHaveBeenCalledTimes(1);
    expect(getFirstKillReports.mock.calls[0]?.[1]).toMatchObject({
      requestCap: 1,
      parseRequestCap: 0
    });
    expect(evidence.published[0]?.result).toMatchObject({
      state: "partial",
      limitationCode: "request_cap"
    });
    turn = 1;
    evidence.staged.clear();
    await handler.execute(run.id);
    expect(getFirstKillReports.mock.calls[1]?.[0]).toEqual({
      region: "eu",
      realm: "one",
      name: "former-one"
    });
  });

  it("resumes a capped alias scan from its own boundary on the next run", async () => {
    const evidence = store();
    const alias = { region: "eu", realm: "old-realm", name: "former" } as const;
    evidence.historicAliases = async () => [alias];
    let storedProgress: NonNullable<
      Awaited<
        ReturnType<ApplicantEvidenceStore["storedEvidenceTiers"]>
      >["historicAliasProgress"]
    > = [];
    evidence.storedEvidenceTiers = async () => ({
      kills: [],
      wipes: [],
      historicAliasProgress: storedProgress,
      parseOnlyKills: evidence.published[0]?.result.kills ?? []
    });
    const oldKill = {
      raidId: "42",
      raidName: "Old Tier",
      bossId: "7",
      bossName: "Old Boss",
      journalBossId: "7",
      bossOrder: 7,
      killedAt: "2024-01-01T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/oldreport",
      fightUrl: "https://www.warcraftlogs.com/reports/oldreport#fight=7",
      reportCode: "oldreport",
      fightId: 7,
      difficulty: 5,
      guild: null,
      performance: {
        damage: { state: "unavailable" as const },
        healing: { state: "unavailable" as const },
        bossDamage: { state: "unavailable" as const }
      }
    };
    const olderKill = {
      ...oldKill,
      bossName: "Older Boss",
      reportUrl: "https://www.warcraftlogs.com/reports/olderreport",
      fightUrl: "https://www.warcraftlogs.com/reports/olderreport#fight=7",
      reportCode: "olderreport"
    };
    const getFirstKillReports = vi.fn(
      async (
        requested: CharacterKey,
        collection: Parameters<WarcraftLogsGateway["getFirstKillReports"]>[1]
      ) => ({
        kind: "evidence" as const,
        kills:
          requested.name === "former"
            ? collection.historyScanStartPage === 2
              ? [oldKill, olderKill]
              : [oldKill]
            : [],
        wipes: [],
        tierBests: [],
        parsedFightUrls: [],
        troubledRaidIds: { parses: [], tierBests: [] },
        ...(requested.name === "former"
          ? {
              limitation: {
                kind: "limitation" as const,
                code: "request_cap" as const
              },
              parseLimitation: {
                kind: "limitation" as const,
                code: "parse_request_cap" as const
              },
              historyScanResumePage: 2,
              historyScanResumeBoundaryReportCode: "old-page-boundary"
            }
          : {})
      })
    );
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      requestCap: 4,
      parseRequestCap: 2,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });
    await handler.execute(run.id);
    storedProgress = evidence.published[0]?.result.historicAliasProgress ?? [];
    expect(storedProgress).toEqual([
      expect.objectContaining({
        historyScanResumePage: 2,
        historyScanResumeBoundaryReportCode: "old-page-boundary",
        pendingParseFightUrls: [oldKill.fightUrl]
      })
    ]);
    evidence.staged.clear();
    await handler.execute(run.id);
    expect(getFirstKillReports).toHaveBeenLastCalledWith(
      alias,
      expect.objectContaining({
        historyScanStartPage: 2,
        historyScanResumeBoundaryReportCode: "old-page-boundary",
        storedKills: [expect.objectContaining({ fightUrl: oldKill.fightUrl })]
      })
    );
    expect(evidence.published[1]?.result.kills).toEqual([
      expect.objectContaining({ bossName: "Old Boss" }),
      expect.objectContaining({ bossName: "Older Boss" })
    ]);
  });

  it("spends two requests so a resumed alias advances beyond the real gateway boundary probe", async () => {
    const evidence = store();
    const alias = {
      region: "eu",
      realm: "silvermoon",
      name: "sentinel"
    } as const;
    let turn = 0;
    let storedProgress: NonNullable<
      Awaited<
        ReturnType<ApplicantEvidenceStore["storedEvidenceTiers"]>
      >["historicAliasProgress"]
    > = [];
    evidence.historicAliases = async () => [alias];
    evidence.storedEvidenceTiers = async () => ({
      kills: [],
      wipes: [],
      identityScanTurn: turn,
      historicAliasProgress: storedProgress
    });
    const pages = (
      JSON.parse(
        readFileSync(
          new URL(
            "../../../tests/fixtures/warcraftlogs/character-report-valid.json",
            import.meta.url
          ),
          "utf8"
        )
      ) as { pages: unknown[] }
    ).pages;
    const historyPages: number[] = [];
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" || input instanceof URL ? input : input.url
        );
        if (url.pathname === "/oauth/token") {
          return new Response(
            JSON.stringify({
              access_token: "test-token",
              expires_in: 3600
            })
          );
        }
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: { page?: number };
        };
        if (body.query.includes("RecentReports")) {
          const page = body.variables.page ?? 1;
          historyPages.push(page);
          return new Response(JSON.stringify(pages[page === 2 ? 1 : 0]));
        }
        return new Response(
          JSON.stringify({
            data: {
              characterData: {
                character: {
                  damage: { rankings: [] },
                  healing: { rankings: [] },
                  bossDamage: { rankings: [] }
                }
              }
            }
          })
        );
      }
    );
    const client = createWarcraftLogsClient({
      fetch: fetch,
      clientId: "test-id",
      clientSecret: "test-secret"
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        getRateLimit: openGate.getRateLimit,
        getFirstKillReports: client.getFirstKillReports
      },
      requestCap: 2,
      parseRequestCap: 4,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });
    await handler.execute(run.id);
    expect(evidence.failed).toEqual([]);
    expect(evidence.published).toHaveLength(1);
    storedProgress = evidence.published[0]?.result.historicAliasProgress ?? [];
    expect(storedProgress[0]).toMatchObject({ historyScanResumePage: 2 });
    evidence.staged.clear();
    turn = 1;
    await handler.execute(run.id);
    expect(historyPages.slice(-2)).toEqual([1, 2]);
    expect(evidence.published[1]?.result.kills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reportUrl: expect.stringContaining("earlyReport")
        })
      ])
    );
  });

  it("keeps a run partial and retryable when a history request hits its deadline (#893)", async () => {
    // Break caught: a deadline read as an empty page would end the scan as
    // "searched, nothing found", and the complete publish would then drop the
    // stored kill the scan never re-read. Real client, local fake fetch only.
    const evidence = store();
    evidence.storedKills.push({
      raidId: "23",
      raidName: "The Eternal Palace",
      killedAt: "2020-01-21T20:34:49.222Z",
      reportUrl: "https://www.warcraftlogs.com/reports/zCFtRjmLgvHxynh7"
    });
    const onTimeout = vi.fn();
    const client = createWarcraftLogsClient({
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/oauth/token") {
          return new Response(
            JSON.stringify({ access_token: "test-token", expires_in: 3600 })
          );
        }
        // Every GraphQL request hangs: connected, but never answered.
        return new Promise<Response>(() => undefined);
      },
      clientId: "test-id",
      clientSecret: "test-secret",
      requestDeadlineMs: 20,
      onTimeout
    });

    await handlerFor({
      evidence,
      warcraftLogs: {
        getRateLimit: openGate.getRateLimit,
        getFirstKillReports: client.getFirstKillReports
      },
      now: () => new Date("2026-09-13T12:01:00.000Z")
    }).execute(run.id);

    expect(onTimeout).toHaveBeenCalled();
    expect(evidence.published).toHaveLength(1);
    const result = evidence.published[0]!.result;
    expect(result.state).not.toBe("complete");
    expect(result).toMatchObject({
      state: "partial",
      limitationCode: "unavailable",
      retryAfterAt: expect.any(Date)
    });
    expect(result.limitationCode).not.toBe("not_found");
  });

  it("collects a declared alias when the current name is not found", async () => {
    const evidence = store();
    const alias = { region: "eu", realm: "old-realm", name: "former" } as const;
    evidence.historicAliases = async () => [alias];
    const aliasKill = {
      raidId: "42",
      raidName: "Old Tier",
      bossId: "7",
      bossName: "Alias Boss",
      journalBossId: "7",
      bossOrder: 7,
      killedAt: "2024-01-01T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/aliasreport",
      fightUrl: "https://www.warcraftlogs.com/reports/aliasreport#fight=7",
      reportCode: "aliasreport",
      fightId: 7,
      difficulty: 5,
      guild: null,
      performance: {
        damage: { state: "unavailable" as const },
        healing: { state: "unavailable" as const },
        bossDamage: { state: "unavailable" as const }
      }
    };
    const getFirstKillReports = vi.fn(async (requested: CharacterKey) =>
      requested.name === "former"
        ? {
            kind: "evidence" as const,
            kills: [aliasKill],
            wipes: [],
            tierBests: [],
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] }
          }
        : { kind: "limitation" as const, code: "not_found" as const }
    );
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      requestCap: 4,
      parseRequestCap: 2,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });
    await handler.execute(run.id);
    expect(getFirstKillReports).toHaveBeenCalledTimes(2);
    expect(evidence.published[0]?.result).toMatchObject({
      state: "partial",
      limitationCode: "not_found",
      kills: [expect.objectContaining({ bossName: "Alias Boss" })]
    });
  });

  it("publishes gathered kills as partial rather than deleting a prior result", async () => {
    // Break caught: a rate-limit response could erase the last complete scan
    // instead of retaining its evidence and honestly marking the new run partial.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "limitation",
            code: "rate_limited",
            retryAfterMs: 90_000
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published).toEqual([
      {
        runId: run.id,
        result: {
          state: "partial",
          limitationCode: "rate_limited",
          parseLimitationCode: null,
          parseLimitationCodesSeen: [],
          cuttingEdges: [],
          parsedFightUrls: [],
          retryAfterAt: new Date("2026-09-13T12:02:30.000Z"),
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: new Date("2026-09-13T12:01:00.000Z")
        }
      }
    ]);
  });

  it("passes normalized parses and parse limitations unchanged to publication", async () => {
    // Break caught: gateway-only ranking data could leak into persistence, or
    // a parse-specific partial limitation could be replaced by scan metadata.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            parseLimitation: {
              kind: "limitation" as const,
              code: "parse_request_cap" as const
            },
            kills: [
              {
                raidId: "42",
                raidName: "Current Tier",
                bossId: "7",
                bossName: "Final Boss",
                journalBossId: "7",
                bossOrder: 7,
                killedAt: "2026-09-12T20:00:00.000Z",
                reportCode: "report",
                fightId: 7,
                difficulty: 5,
                reportUrl: "https://www.warcraftlogs.com/reports/report",
                fightUrl: "https://www.warcraftlogs.com/reports/report#fight=7",
                guild: { name: "Guild", region: "eu", realm: "Silvermoon" },
                performance: {
                  damage: { state: "available" as const, percentile: 0 },
                  healing: { state: "not_applicable" as const },
                  bossDamage: { state: "unavailable" as const }
                }
              }
            ],
            wipes: []
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published).toEqual([
      {
        runId: run.id,
        result: {
          // A run that spent its whole parse budget did not finish, and says
          // so -- and carries the retry that brings it back, because a cap is
          // our own budget rather than an upstream 429 and has no retry hint
          // of its own to pass on.
          state: "partial",
          limitationCode: null,
          parseLimitationCode: "parse_request_cap",
          parseLimitationCodesSeen: ["parse_request_cap"],
          cuttingEdges: [],
          parsedFightUrls: [],
          retryAfterAt: new Date("2026-09-13T12:31:00.000Z"),
          tierBests: [],
          kills: [
            {
              raidId: "42",
              raidName: "Current Tier",
              bossId: "7",
              bossName: "Final Boss",
              journalBossId: "7",
              bossOrder: 7,
              killedAt: "2026-09-12T20:00:00.000Z",
              reportUrl: "https://www.warcraftlogs.com/reports/report",
              fightUrl: "https://www.warcraftlogs.com/reports/report#fight=7",
              guild: { name: "Guild", region: "eu", realm: "Silvermoon" },
              performance: {
                damage: { state: "available", percentile: 0 },
                healing: { state: "not_applicable" },
                bossDamage: { state: "unavailable" }
              }
            }
          ],
          wipes: [],
          completedAt: new Date("2026-09-13T12:01:00.000Z")
        }
      }
    ]);
  });

  it("publishes the fights the gateway asked about, answered or not", async () => {
    // What separates "asked and told there is no ranking" from "never asked".
    // Lost here, the fight is re-requested on every later run -- and since
    // #350 raises a retryable limitation each time, it never settles (#297).
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "evidence" as const,
            parsedFightUrls: [
              "https://www.warcraftlogs.com/reports/report#fight=7"
            ],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            wipes: [],
            kills: [
              {
                raidId: "42",
                raidName: "Current Tier",
                bossId: "7",
                bossName: "Final Boss",
                journalBossId: "7",
                bossOrder: 7,
                killedAt: "2026-09-12T20:00:00.000Z",
                reportCode: "report",
                fightId: 7,
                difficulty: 5,
                reportUrl: "https://www.warcraftlogs.com/reports/report",
                fightUrl: "https://www.warcraftlogs.com/reports/report#fight=7",
                guild: null,
                performance: {
                  // Asked, and answered with nothing. The states alone cannot
                  // say that, which is the whole point of the list above.
                  damage: { state: "unavailable" as const },
                  healing: { state: "unavailable" as const },
                  bossDamage: { state: "unavailable" as const }
                }
              }
            ]
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    const asked = ["https://www.warcraftlogs.com/reports/report#fight=7"];
    expect(evidence.published[0]?.result.parsedFightUrls).toEqual(asked);
    // And onto the stage, so a retry that republishes rather than re-collects
    // does not forget what the original attempt paid to learn.
    expect(evidence.staged.get(run.id)?.parsedFightUrls).toEqual(asked);
  });

  it("gives a transport failure a retry, so nothing waits on a reader forever", async () => {
    // Break caught: `unavailable` published with no retry time, which
    // `isEvidenceFresh` reads as "never" -- an upstream blip stranded the
    // character until an evidence version bump or a manual refresh.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return { kind: "limitation" as const, code: "unavailable" as const };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published[0]?.result.retryAfterAt).toEqual(
      new Date("2026-09-13T12:16:00.000Z")
    );
  });

  it("leaves drift with no retry, because waiting does not fix a decoding bug", async () => {
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return { kind: "limitation" as const, code: "schema_drift" as const };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published[0]?.result).not.toHaveProperty("retryAfterAt");
  });

  it("lets the parse cap drive the retry when a drift was raised too", async () => {
    // Break caught: the two defects #349 had to fix together. The gateway used
    // to report whichever parse limitation was assigned last, so a drift
    // raised early was overwritten by the budget running out -- and the
    // obvious repair, keeping the first, would have let drift's null retry
    // suppress the cap's and stall the character for a day. Neither order is
    // the rule: the limitation that earns a retry drives, and the rest are
    // recorded rather than discarded.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: [],
            parseLimitation: {
              kind: "limitation" as const,
              code: "parse_schema_drift" as const
            },
            parseLimitations: [
              {
                kind: "limitation" as const,
                code: "parse_schema_drift" as const
              },
              {
                kind: "limitation" as const,
                code: "parse_request_cap" as const
              }
            ]
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published[0]?.result).toMatchObject({
      state: "partial",
      parseLimitationCode: "parse_request_cap",
      parseLimitationCodesSeen: ["parse_schema_drift", "parse_request_cap"],
      retryAfterAt: new Date("2026-09-13T12:31:00.000Z")
    });
  });

  it("retries an unmatched ranking identity rather than stalling the character", async () => {
    // The case that surfaced on 7 of 10 characters the moment #346 stopped the
    // parse budget masking it. Usually a character who was in the fight and
    // simply unranked, so a day-long stall is the wrong answer.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: [],
            parseLimitation: {
              kind: "limitation" as const,
              code: "parse_identity_unmatched" as const
            },
            parseLimitations: [
              {
                kind: "limitation" as const,
                code: "parse_identity_unmatched" as const
              }
            ]
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published[0]?.result).toMatchObject({
      parseLimitationCode: "parse_identity_unmatched",
      retryAfterAt: new Date("2026-09-13T12:16:00.000Z")
    });
  });

  it("keeps an upstream retry hint rather than replacing it with the default", async () => {
    // Break caught: folding the default in with Math.max would overrule a
    // 90-second Retry-After with a 15-minute guess. Upstream knows better than
    // we do about when upstream will be ready.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "limitation" as const,
            code: "rate_limited" as const,
            retryAfterMs: 90_000
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published[0]?.result.retryAfterAt).toEqual(
      new Date("2026-09-13T12:02:30.000Z")
    );
  });

  it("gives a partial scan's transient limitation a retry", async () => {
    // A scan that collected what it could and then lost the upstream still has
    // work outstanding, so the partial path needs the same default as the
    // limitation-only one.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        async getFirstKillReports() {
          return {
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: [],
            parseLimitation: {
              kind: "limitation" as const,
              code: "parse_unavailable" as const
            }
          };
        }
      },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(evidence.published[0]?.result.retryAfterAt).toEqual(
      new Date("2026-09-13T12:16:00.000Z")
    );
  });

  it("builds a per-run gateway from encrypted run credentials when present", async () => {
    // Break caught: a visitor-supplied WCL credential could be ignored in
    // favor of the worker's own shared client, or leaked unencrypted.
    const perRunGateway = {
      ...openGate,
      getFirstKillReports: vi.fn().mockResolvedValue({
        kind: "evidence",
        kills: [],
        wipes: [],
        tierBests: [],
        limitation: null,
        parseLimitation: null
      })
    };
    const createWarcraftLogsGateway = vi.fn().mockReturnValue(perRunGateway);
    const evidence = {
      claim: vi.fn().mockResolvedValue({
        id: "run-1",
        key: { region: "eu", realm: "silvermoon", name: "Testcharacter" },
        status: "running",
        createdAt: new Date(),
        wclClientIdEncrypted: encryptCredential("user-id", encryptionKey),
        wclClientSecretEncrypted: encryptCredential(
          "user-secret",
          encryptionKey
        )
      }),
      publish: vi.fn().mockResolvedValue(undefined),
      find: vi.fn(),
      fail: vi.fn(),
      recordLimitation: vi.fn(),
      stageCollection: vi.fn().mockResolvedValue(undefined),
      stagedCollection: vi.fn().mockResolvedValue(null),
      hydratedFightUrls: vi.fn().mockResolvedValue([]),
      collectedTierZones: vi.fn().mockResolvedValue([]),
      recordRunCost: vi.fn().mockResolvedValue(undefined),
      openRunCost: vi.fn().mockResolvedValue(undefined),
      storedEvidenceTiers: vi.fn().mockResolvedValue({ kills: [], wipes: [] }),
      terminalTiers: vi.fn().mockResolvedValue([]),
      markTerminalTiers: vi.fn().mockResolvedValue(undefined)
    };
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports: vi.fn() }, // must NOT be called
      createWarcraftLogsGateway,
      decryptionKey: encryptionKey,
      requestCap: 80,
      parseRequestCap: 8
    });

    await handler.execute("run-1", {
      attempt: 1,
      maxAttempts: 1,
      signal: new AbortController().signal
    });

    expect(createWarcraftLogsGateway).toHaveBeenCalledWith({
      clientId: "user-id",
      clientSecret: "user-secret"
    });
    expect(perRunGateway.getFirstKillReports).toHaveBeenCalled();
  });

  it.each([
    { resolvedVersion: 4, useAccount: true },
    { resolvedVersion: 5, useAccount: false },
    { resolvedVersion: null, useAccount: false }
  ])(
    "uses the reserved account key only at its current version: %j",
    async ({ resolvedVersion, useAccount }) => {
      const accountRun = {
        ...run,
        accountCredentialOwnerId: "alice",
        accountCredentialVersion: 4
      };
      const evidence = store(accountRun);
      const shared = vi.fn().mockResolvedValue({
        kind: "evidence",
        kills: [],
        wipes: [],
        tierBests: [],
        limitation: null,
        parseLimitation: null
      });
      const personal = vi.fn().mockResolvedValue({
        kind: "evidence",
        kills: [],
        wipes: [],
        tierBests: [],
        limitation: null,
        parseLimitation: null
      });
      const createWarcraftLogsGateway = vi
        .fn()
        .mockReturnValue({ ...openGate, getFirstKillReports: personal });
      const resolveAccountWarcraftLogs = vi.fn().mockResolvedValue(
        resolvedVersion === null
          ? null
          : {
              values: { clientId: "alice-id", clientSecret: "alice-key" },
              version: resolvedVersion
            }
      );
      const handler = handlerFor({
        evidence,
        warcraftLogs: { ...openGate, getFirstKillReports: shared },
        createWarcraftLogsGateway,
        resolveAccountWarcraftLogs,
        requestCap: 80,
        parseRequestCap: 8
      });
      await handler.execute(run.id);
      expect(resolveAccountWarcraftLogs).toHaveBeenCalledWith("alice", 4);
      expect(createWarcraftLogsGateway).toHaveBeenCalledTimes(
        useAccount ? 1 : 0
      );
      expect(personal).toHaveBeenCalledTimes(useAccount ? 1 : 0);
      expect(shared).toHaveBeenCalledTimes(useAccount ? 0 : 1);
    }
  );

  it("tells the gateway which fights are already hydrated", async () => {
    // Break caught: without this the parse budget redid the same reports every
    // run, so coverage never advanced past whatever the first run reached.
    const evidence = store(run, [
      "https://www.warcraftlogs.com/reports/example#fight=1"
    ]);
    const getFirstKillReports = vi.fn(async () => ({
      kind: "evidence" as const,
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] },
      tierBests: [],
      kills: [],
      wipes: []
    }));
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    const plan = planOf(getFirstKillReports);
    expect(
      plan.parseGroups([plannableKill("23", "example", 1)]).groups
    ).toEqual([]);
    expect(
      plan.parseGroups([plannableKill("23", "example", 2)]).groups
    ).toHaveLength(1);
  });

  it("reads only the most recent reports for a light refresh", async () => {
    // Break caught: a manual refresh inside its cooldown must still look for a
    // new raid night, but re-scanning a whole history would spend the same
    // rate-limited budget as a full collection.
    const evidence = store();
    const getFirstKillReports = vi.fn(async () => ({
      kind: "evidence" as const,
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] },
      tierBests: [],
      kills: [],
      wipes: []
    }));
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(
      { runId: run.id, mode: "light" },
      { attempt: 1, maxAttempts: 5, signal: new AbortController().signal }
    );

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ requestCap: 1 })
    );
  });

  it("passes the character's known class to the gateway", async () => {
    // Break caught: Warcraft Logs omits a class on its ranks, so without this
    // the four specialisation names shared by two classes resolve to no icon.
    const evidence = store({ ...run, className: "Death Knight" });
    const getFirstKillReports = vi.fn(async () => ({
      kind: "evidence" as const,
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] },
      tierBests: [],
      kills: [],
      wipes: []
    }));
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports },
      parseRequestCap: 8,
      now: () => new Date("2026-09-13T12:01:00.000Z")
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ className: "Death Knight" })
    );
  });

  function budgetGateway(
    rateLimit: Awaited<ReturnType<WarcraftLogsGateway["getRateLimit"]>>,
    getFirstKillReports = vi.fn(async () => ({
      kind: "evidence" as const,
      parsedFightUrls: [],
      troubledRaidIds: { parses: [], tierBests: [] },
      kills: [],
      wipes: [],
      tierBests: []
    }))
  ) {
    return {
      getRateLimit: vi.fn(async () => rateLimit),
      getFirstKillReports
    } as unknown as Pick<
      WarcraftLogsGateway,
      "getFirstKillReports" | "getRateLimit"
    > & { getRateLimit: ReturnType<typeof vi.fn> };
  }

  it("refuses to start when too little of the hourly allowance remains", async () => {
    // Break caught: ten runs started against an exhausted allowance on
    // 2026-09-17, were all rate limited within six minutes, and gained nothing.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 18_000,
      pointsSpentThisHour: 17_500.5,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs
    });

    await expect(
      handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      retryable: true,
      retryAfterMs: 949_000
    });
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
    // Nothing published: a zero-kill publish risks the destructive merge of #250.
    expect(evidence.published).toEqual([]);
  });

  it("clamps a refusal's retry past the queue's maximum delay", async () => {
    // Break caught: requestedRetryDelaySeconds returns null above 1800, the job
    // falls back to retryDelay 1 with backoff, and retries straight into another
    // refusal. pointsResetIn reaches 3600.
    const handler = handlerFor({
      evidence: store(),
      warcraftLogs: budgetGateway({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 17_999,
        pointsResetInSeconds: 3_600
      })
    });

    await expect(
      handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      retryable: true,
      retryAfterMs: 1_800_000
    });
  });

  it("records the refusal on the run so a reader can be told why", async () => {
    // Break caught: the refusal publishes nothing, so the dossier read only the
    // completed run and the deferral copy was unreachable. A reader saw an
    // unexplained "collecting" state for as long as the allowance stayed spent.
    const evidence = store();
    const handler = handlerFor({
      evidence,
      warcraftLogs: budgetGateway({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 17_500.5,
        pointsResetInSeconds: 949
      })
    });

    await expect(
      handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
    ).rejects.toThrow("evidence_points_budget_low");

    expect(evidence.noted).toEqual([
      { runId: run.id, code: "points_budget_low" }
    ]);
  });

  it("fails a run whose refusal exhausts the last attempt", async () => {
    // Break caught: nothing called the evidence store's fail, so a run that
    // refused on every attempt stayed `running` once pg-boss gave up. `reserve`
    // counts ('queued','running','retrying') as active with no staleness
    // cutoff, so that character could never be collected again.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 18_000,
      pointsSpentThisHour: 17_500.5,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs
    });

    await expect(
      handler.execute(run.id, {
        attempt: 5,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
    ).rejects.toThrow("evidence_points_budget_low");

    expect(evidence.failed).toEqual([
      { runId: run.id, code: "points_budget_low" }
    ]);
    expect(evidence.published).toEqual([]);
  });

  it("asks for no retry it cannot have on the last attempt", async () => {
    // Break caught: a retryable error on the final attempt sends the queue to
    // updateActiveRetryDelay, whose `AND state = 'active'` matches no row once
    // the job is failing. It throws, replacing the refusal, and the real cause
    // is lost from the logs.
    const handler = handlerFor({
      evidence: store(),
      warcraftLogs: budgetGateway({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 17_500.5,
        pointsResetInSeconds: 949
      })
    });

    const error = await handler
      .execute(run.id, {
        attempt: 5,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
      .catch((thrown: unknown) => thrown);

    expect(error).not.toHaveProperty("retryable");
    expect(error).not.toHaveProperty("retryAfterMs");
  });

  it("collects when the allowance is healthy", async () => {
    // Break caught: an off-by-one or inverted comparison would refuse every run
    // and stop collection entirely.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 18_000,
      pointsSpentThisHour: 1_000.25,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledOnce();
    expect(evidence.published).toHaveLength(1);
  });

  it("lets the worker's own allowance carry the whole measured reserve", async () => {
    // Break caught: the share cap, not the configured value, was deciding the
    // threshold. At 0.1 of the worker's 18000 it clipped anything above 1800,
    // so the 5000 #295 first set would have gone silently inert and 4500
    // remaining -- less than the 4775 an expensive collection costs -- would
    // have been admitted to start a run it could not finish.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 18_000,
      pointsSpentThisHour: 13_500,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs,
      pointsReserve: 5_000
    });

    await expect(
      handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
    ).rejects.toThrow("evidence_points_budget_low");
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
  });

  it("spends only a modest slice of a visitor's own allowance", async () => {
    // A visitor's allowance is theirs, not ours. They supplied credentials to
    // see one dossier, not to have their Warcraft Logs quota drained to the
    // reserve floor every hour until the character converges. Consuming the
    // worker's quota is a throughput choice; consuming theirs is spending
    // someone else's resource, so the share is smaller on purpose: 3600 * 0.15
    // / 30 is 18 pages, against the 60 the same allowance would get on our own
    // credentials. Above the cap this does not converge -- a truncated scan
    // settles nothing, so the floor never advances and the next run re-reads
    // the same pages -- which is #334, not a property of this cap.
    //
    // Keyed off whose credentials the run carries, not off how big the
    // allowance is. A small allowance only correlates with a visitor -- the
    // worker's own tier moved 9000 to 18000 inside a day, and a visitor may
    // hold a large account.
    const perRunGateway = {
      getRateLimit: vi.fn(async () => ({
        kind: "rate_limit" as const,
        limitPerHour: 3_600,
        pointsSpentThisHour: 0,
        pointsResetInSeconds: 949
      })),
      getFirstKillReports: vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        troubledRaidIds: { parses: [], tierBests: [] },
        kills: [],
        wipes: [],
        tierBests: []
      }))
    };
    const evidence = store({
      ...run,
      wclClientIdEncrypted: encryptCredential("user-id", encryptionKey),
      wclClientSecretEncrypted: encryptCredential("user-secret", encryptionKey)
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs: { ...openGate, getFirstKillReports: vi.fn() },
      createWarcraftLogsGateway: () => perRunGateway,
      decryptionKey: encryptionKey,
      parseRequestCap: 48,
      pointsReserve: 5_000
    });

    await handler.execute(run.id);

    expect(perRunGateway.getFirstKillReports).toHaveBeenCalledWith(
      run.key,
      expect.objectContaining({ requestCap: 18 })
    );
  });

  it("scales the history scan down to a smaller account's allowance", async () => {
    // Break caught: the request cap is a flat page count applied to whichever
    // account the run carries. The history scan buys most of a run's points --
    // a matched pair on 2026-09-18 solved it at about 20 a page -- so a flat
    // 500 lets one run plan a scan several times a visitor's whole 3600
    // allowance. 3600 * 0.5 / 30 is 60 pages.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 3_600,
      pointsSpentThisHour: 0,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs,
      parseRequestCap: 48,
      pointsReserve: 5_000
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledWith(
      run.key,
      expect.objectContaining({ requestCap: 60 })
    );
  });

  it("logs the cap the run was actually given, not the configured one", async () => {
    // Break caught: `requestCapUsed` reported the configured 500 on every
    // record all day while the effective cap was something else. A measurement
    // is worth nothing if the record names a number that was not applied --
    // the same trap as EVIDENCE_PARSE_REQUEST_CAP's comment reasoning about 24
    // while Railway ran 48.
    const records: unknown[] = [];
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 3_600,
      pointsSpentThisHour: 0,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence: store(),
      warcraftLogs,
      parseRequestCap: 48,
      pointsReserve: 5_000,
      logger: recordingLogger((record) => records.push(record))
    });

    await handler.execute(run.id);

    expect(records.at(-1)).toMatchObject({ requestCapUsed: 60 });
  });

  it("leaves the worker's own allowance a scan deeper than any yet seen", async () => {
    // Break caught: a share tight enough to guarantee a run fits its allowance
    // would cap the worker at 145 pages, below the 190-page scan already
    // observed, and truncate collections that currently finish. This cap is a
    // backstop on one run's share of a small allowance, not a promise that the
    // run finishes; 18000 * 0.5 / 30 is 300.
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 18_000,
      pointsSpentThisHour: 0,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence: store(),
      warcraftLogs,
      parseRequestCap: 48,
      pointsReserve: 5_000
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledWith(
      run.key,
      expect.objectContaining({ requestCap: 300 })
    );
  });

  it("falls back to the configured cap when the allowance cannot be read", async () => {
    // Break caught: the budget read is allowed to fail without refusing the
    // run -- a gate that fails closed on its own transport errors could stop
    // all collection permanently. Scaling must inherit that, not scale off a
    // limit it never read.
    const warcraftLogs = budgetGateway({
      kind: "limitation",
      code: "unavailable"
    });
    const handler = handlerFor({
      evidence: store(),
      warcraftLogs,
      parseRequestCap: 48,
      pointsReserve: 5_000
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledWith(
      run.key,
      expect.objectContaining({ requestCap: 500 })
    );
  });

  it("scales the reserve down to a smaller account's allowance", async () => {
    // Break caught: the reserve is an absolute count applied to whichever
    // account the run carries. A visitor's default allowance is 3600 against
    // the worker's 18000, so the flat 5000 #295 first set fences off a
    // visitor's entire budget and refuses every run the account could make.
    // 2100 remaining is above the 1080 this account's reserve scales to, and
    // above the 862 that measurement puts at the floor of a real collection.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 3_600,
      pointsSpentThisHour: 1_500,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs,
      pointsReserve: 5_000
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledOnce();
    expect(evidence.published).toHaveLength(1);
  });

  it("still refuses a small account with almost nothing left", async () => {
    // Break caught: scaling the reserve to the allowance must not amount to
    // removing the gate for accounts that need it most.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 3_600,
      pointsSpentThisHour: 3_400,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs
    });

    await expect(
      handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      })
    ).rejects.toThrow("evidence_points_budget_low");
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
  });

  it("collects with the gate switched off, even past the allowance", async () => {
    // Break caught: a reserve of 0 is the operator's off switch for a policy
    // the code itself calls a guess. Reading it as "refuse whenever nothing
    // remains" would keep gating exactly when it was asked to stop -- spend
    // overruns the limit, 9058.65 against 9000 was observed.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "rate_limit",
      limitPerHour: 18_000,
      pointsSpentThisHour: 18_058.65,
      pointsResetInSeconds: 949
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs,
      pointsReserve: 0
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledOnce();
    expect(evidence.published).toHaveLength(1);
  });

  it("publishes what it collected when the closing measurement fails", async () => {
    // Break caught: the closing sample is an extra round trip between a
    // finished collection and its publish. The gateway rethrows the abort
    // reason, so a graceful shutdown landing in that window discarded a run
    // that had already spent its whole request and parse budget.
    const evidence = store();
    const getRateLimit = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 1_000.25,
        pointsResetInSeconds: 949
      })
      .mockRejectedValueOnce(new Error("aborted"));
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        getRateLimit,
        getFirstKillReports: vi.fn(async () => ({
          kind: "evidence" as const,
          parsedFightUrls: [],
          troubledRaidIds: { parses: [], tierBests: [] },
          kills: [],
          wipes: [],
          tierBests: []
        }))
      }
    });

    await handler.execute(run.id);

    expect(evidence.published).toHaveLength(1);
  });

  it("collects when the allowance itself cannot be read", async () => {
    // Break caught: a gate that fails closed on its own transport errors can
    // stop all evidence collection permanently.
    const evidence = store();
    const warcraftLogs = budgetGateway({
      kind: "limitation",
      code: "unavailable"
    });
    const handler = handlerFor({
      evidence,
      warcraftLogs
    });

    await handler.execute(run.id);

    expect(warcraftLogs.getFirstKillReports).toHaveBeenCalledOnce();
    expect(evidence.published).toHaveLength(1);
  });

  it("logs what the run spent against the allowance", async () => {
    // Break caught: the 1500 reserve is an admitted guess, and without a measured
    // per-run spend there is nothing to replace it with.
    const infos: Array<Record<string, unknown>> = [];
    const getRateLimit = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 1_000.25,
        pointsResetInSeconds: 949
      })
      .mockResolvedValueOnce({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 1_950.75,
        pointsResetInSeconds: 900
      });
    const handler = handlerFor({
      evidence: store(),
      warcraftLogs: {
        getRateLimit,
        getFirstKillReports: vi.fn(async () => ({
          kind: "evidence" as const,
          parsedFightUrls: [],
          troubledRaidIds: { parses: [], tierBests: [] },
          kills: [],
          wipes: [],
          tierBests: []
        }))
      },
      logger: recordingLogger((value) => infos.push(value))
    });

    await handler.execute(run.id);

    expect(infos.at(-1)).toMatchObject({
      pointsLimitPerHour: 18_000,
      pointsRemainingBefore: 16_999.75,
      pointsSpentByRun: 950.5,
      pointsRemainingAfter: 16_049.25
    });
  });

  describe("spend across the hourly reset (#888)", () => {
    // `pointsSpentThisHour` drops to the new hour's spend at the reset, so a
    // delta taken across it is the new hour's spend minus the old one's: a
    // negative number, or a positive one smaller than what the run spent.
    // Remaining is `limitPerHour - pointsSpentThisHour`, so the old
    // remaining-before/after residual moves with it and never flagged either.
    function resetGateway(
      opening: Readonly<{
        limitPerHour?: number;
        spent: number;
        resetIn: number;
      }>,
      closing: Readonly<{ limitPerHour?: number; spent: number }>,
      clock: { now: number },
      elapsedMs: number,
      // Time the opening read itself takes, so a clock started after it
      // instead of before shows up as a shorter elapsed time.
      openingReadMs = 0
    ) {
      return {
        getRateLimit: vi
          .fn()
          .mockImplementationOnce(async () => {
            clock.now += openingReadMs;
            return {
              kind: "rate_limit",
              limitPerHour: opening.limitPerHour ?? 18_000,
              pointsSpentThisHour: opening.spent,
              pointsResetInSeconds: opening.resetIn
            };
          })
          .mockImplementationOnce(async () => {
            clock.now += elapsedMs;
            return {
              kind: "rate_limit",
              limitPerHour: closing.limitPerHour ?? 18_000,
              pointsSpentThisHour: closing.spent,
              pointsResetInSeconds: 3_600
            };
          }),
        getFirstKillReports: vi.fn(async () => ({
          kind: "evidence" as const,
          parsedFightUrls: [],
          troubledRaidIds: { parses: [], tierBests: [] },
          kills: [],
          wipes: [],
          tierBests: []
        }))
      } as unknown as Pick<
        WarcraftLogsGateway,
        "getFirstKillReports" | "getRateLimit"
      >;
    }

    async function runWith(
      warcraftLogs: ReturnType<typeof resetGateway>,
      clock: { now: number }
    ) {
      const evidence = store();
      const infos: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        evidence,
        warcraftLogs,
        monotonic: () => clock.now,
        logger: recordingLogger((value) => infos.push(value))
      });
      await handler.execute(run.id);
      return { record: infos.at(-1), cost: evidence.costs.at(-1) };
    }

    it("records a run that crossed the reset as unavailable, not negative", async () => {
      // Break caught: 7 rows on prod totalled -52,047 points in a week, and
      // fed the reserve, cap and retry-ceiling decisions as clean spend.
      const clock = { now: 0 };
      const { record, cost } = await runWith(
        resetGateway(
          { spent: 15_000, resetIn: 600 },
          { spent: 200 },
          clock,
          601_000
        ),
        clock
      );

      expect(record).toMatchObject({
        pointsSpentByRun: null,
        pointsResetInSecondsBefore: 600,
        pointsRemainingBefore: 3_000,
        pointsRemainingAfter: 17_800
      });
      expect(cost).toMatchObject({
        pointsSpent: null,
        pointsResetInSecondsBefore: 600
      });
    });

    it("records an understated positive spend across the reset as unavailable", async () => {
      // Break caught: a positive delta across the reset looks clean, and is
      // only the part of the run's spend that fell after the reset.
      const clock = { now: 0 };
      const { record, cost } = await runWith(
        resetGateway(
          { spent: 100, resetIn: 600 },
          { spent: 500 },
          clock,
          700_000
        ),
        clock
      );

      expect(record).toMatchObject({ pointsSpentByRun: null });
      expect(cost).toMatchObject({ pointsSpent: null });
    });

    it("keeps the spend of a run that finished just inside the window", async () => {
      // Break caught: nulling every long run would throw away the expensive
      // samples the reserve is set from.
      const clock = { now: 0 };
      const { record, cost } = await runWith(
        resetGateway(
          { spent: 1_000, resetIn: 600 },
          { spent: 3_500.5 },
          clock,
          598_000
        ),
        clock
      );

      expect(record).toMatchObject({
        pointsSpentByRun: 2_500.5,
        pointsResetInSecondsBefore: 600
      });
      expect(cost).toMatchObject({ pointsSpent: 2_500.5 });
    });

    // The margin's band: with R = 600 the window closes at 599 s, not 600 s.
    // Break caught: a margin of 0, or -1 (a corrupt row a second late), keeps
    // the delta at 599.5 s; `>` in place of `>=` keeps it at exactly 599 s.
    it.each([
      ["inside the margin", 599_500],
      ["at exactly the window's end", 599_000]
    ])(
      "records a run that ended %s as unavailable",
      async (_label, elapsedMs) => {
        const clock = { now: 0 };
        const { record, cost } = await runWith(
          resetGateway(
            { spent: 1_000, resetIn: 600 },
            { spent: 3_500.5 },
            clock,
            elapsedMs
          ),
          clock
        );

        expect(record).toMatchObject({ pointsSpentByRun: null });
        expect(cost).toMatchObject({ pointsSpent: null });
      }
    );

    it("records a negative delta well inside the window as unavailable", async () => {
      // Break caught: the elapsed check alone lets a negative spend through
      // whenever it fires inside the window -- #888's own symptom.
      const clock = { now: 0 };
      const { record, cost } = await runWith(
        resetGateway(
          { spent: 1_000, resetIn: 3_000 },
          { spent: 900 },
          clock,
          60_000
        ),
        clock
      );

      expect(record).toMatchObject({ pointsSpentByRun: null });
      expect(cost).toMatchObject({ pointsSpent: null });
    });

    it("starts the clock before the opening read, not after it", async () => {
      // Break caught: started after the opening response, the clock misses
      // the 2 s the read took, sees 597.5 s against a 599 s window, and keeps
      // a delta from an attempt that had run 599.5 s since it asked.
      const clock = { now: 0 };
      const { record } = await runWith(
        resetGateway(
          { spent: 1_000, resetIn: 600 },
          { spent: 3_500.5 },
          clock,
          597_500,
          2_000
        ),
        clock
      );

      expect(record).toMatchObject({ pointsSpentByRun: null });
    });

    it("keeps the spend of a run whose limit changed within the window", async () => {
      // A limit change moves `points_remaining_*` but not the spent counter,
      // so the delta is still the run's spend; `window_moved` is what flags
      // the row for the reserve query.
      const clock = { now: 0 };
      const { record, cost } = await runWith(
        resetGateway(
          { limitPerHour: 18_000, spent: 1_000, resetIn: 3_000 },
          { limitPerHour: 3_600, spent: 1_400 },
          clock,
          60_000
        ),
        clock
      );

      expect(record).toMatchObject({
        pointsSpentByRun: 400,
        pointsRemainingBefore: 17_000,
        pointsRemainingAfter: 2_200
      });
      expect(cost).toMatchObject({ pointsSpent: 400 });
    });
  });

  describe("retry policy", () => {
    // #292: one run, five attempts, the same throw each time, ~8,600 Warcraft
    // Logs points spent and nothing published. These are the tests that keep
    // an attempt from being repeated at full price.
    const context = {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    };

    function scanningGateway(
      spentBefore = 0,
      spentAfter = 0,
      getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: {
          parses: [] as string[],
          tierBests: [] as string[]
        }
      }))
    ) {
      let calls = 0;
      return {
        getFirstKillReports,
        getRateLimit: vi.fn(async () => ({
          kind: "rate_limit" as const,
          limitPerHour: 18_000,
          pointsSpentThisHour: calls++ === 0 ? spentBefore : spentAfter,
          pointsResetInSeconds: 949
        }))
      } as unknown as Pick<
        WarcraftLogsGateway,
        "getFirstKillReports" | "getRateLimit"
      > & { getFirstKillReports: ReturnType<typeof vi.fn> };
    }

    it("publishes a partial under a cooldown instead of repeating a failed collection", async () => {
      // Break caught: `failed` is invisible to `reserve` -- neither active nor
      // completed -- so a run that stops without a cooldown is re-reserved by
      // the very next page read and the retry storm becomes a reservation one.
      const evidence = store();
      let published = 0;
      const publishing = evidence.publish.bind(evidence);
      evidence.publish = async (runId, result) => {
        if (published++ === 0) throw new RangeError("collection_broke");
        await publishing(runId, result);
      };
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway(),
        now: () => new Date("2026-09-18T09:43:26.000Z")
      });

      await expect(handler.execute(run.id, context)).resolves.toBeUndefined();

      expect(evidence.failed).toEqual([]);
      const stop = evidence.published.at(-1);
      expect(stop?.result).toMatchObject({
        state: "partial",
        limitationCode: "collection_failed",
        retryAfterAt: new Date("2026-09-18T10:13:26.000Z")
      });
    });

    it("does not retry an attempt that already spent the points", async () => {
      // Break caught: a retry that repeats a 2,500-point collection is not
      // comparable to one that repeats a cheap request. All five attempts in
      // #292 re-fetched the same 135 kills before failing the same way.
      const evidence = store();
      evidence.publish = async () => {
        // Not a code-authored identifier, so classification alone would give
        // this one more attempt. Cost is what refuses it.
        throw new Error("the database went away");
      };
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway(0, 2_523.24),
        logger: recordingLogger((record) => records.push(record))
      });

      await expect(handler.execute(run.id, context)).resolves.toBeUndefined();

      expect(records[0]).toMatchObject({
        retryDecision: "stop",
        retryReason: "cost_veto",
        pointsSpentByRun: 2_523.24
      });
    });

    it("retries a cheap failure rather than stopping the run", async () => {
      // Break caught: stopping on every fault would trade a retry storm for a
      // character that gives up on its first transient blip.
      const evidence = store();
      const failure = Object.assign(new Error("connection terminated"), {
        code: "57P01"
      });
      evidence.publish = async () => {
        throw failure;
      };
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway(0, 12)
      });

      await expect(handler.execute(run.id, context)).rejects.toBe(failure);
    });

    it("republishes a staged collection without asking Warcraft Logs again", async () => {
      // Break caught: the whole point of the stage. A publication that failed
      // transiently must not cost a second full collection.
      const evidence = store();
      evidence.staged.set(run.id, {
        state: "partial",
        limitationCode: null,
        parseLimitationCode: "parse_request_cap",
        retryAfterAt: "2026-09-18T10:13:26.000Z",
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: "2026-09-18T09:43:26.000Z"
      });
      const warcraftLogs = scanningGateway();
      const handler = handlerFor({
        evidence,
        warcraftLogs
      });

      await expect(handler.execute(run.id, context)).resolves.toBeUndefined();

      expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
      expect(evidence.published).toEqual([
        {
          runId: run.id,
          result: expect.objectContaining({
            state: "partial",
            parseLimitationCode: "parse_request_cap",
            retryAfterAt: new Date("2026-09-18T10:13:26.000Z"),
            completedAt: new Date("2026-09-18T09:43:26.000Z")
          })
        }
      ]);
    });

    it("settles the tiers a republished stage had already earned", async () => {
      // Break caught, and older than #312: the republish branch returns before
      // the marking below it, so a re-claimed retry stored the evidence and
      // settled nothing -- making the character re-pay for zones and scan
      // pages the original run had earned the right to stop re-querying.
      const evidence = store();
      evidence.staged.set(run.id, {
        unreadStoredReports: { reportCodes: [], raidIds: [] },
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        kills: [
          {
            raidId: "42",
            // Closed 2026-08-19, so concluded when the stage was collected.
            raidName: "The Dreamrift",
            bossId: "7",
            bossName: "Final Boss",
            journalBossId: "7",
            bossOrder: 7,
            killedAt: "2026-06-01T20:00:00.000Z",
            reportUrl: "https://www.warcraftlogs.com/reports/abc",
            fightUrl: "https://www.warcraftlogs.com/reports/abc#fight=1",
            guild: null,
            performance: {
              damage: { state: "unavailable" as const },
              healing: { state: "unavailable" as const },
              bossDamage: { state: "unavailable" as const }
            }
          }
        ],
        wipes: [],
        tierBests: [],
        completedAt: "2026-09-18T09:43:26.000Z",
        troubledRaidIds: { parses: ["42"], tierBests: [] }
      });
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway()
      });

      await handler.execute(run.id, context);

      // Parses stay re-queryable: the run attributed a limitation to that raid
      // in that domain, and the stage is what carried the fact through.
      expect(evidence.marked).toEqual([
        { raidId: "42", domain: "kills" },
        { raidId: "46", domain: "tier_bests" }
      ]);
    });

    it("settles nothing for a stage written before trouble sets were carried", async () => {
      // Absent is not empty. A stage that cannot say which raids it had
      // trouble with must not have that read as "none", which would mark a
      // troubled raid terminal and freeze the parse gaps it exists to hold.
      const evidence = store();
      evidence.staged.set(run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        retryAfterAt: null,
        kills: [
          {
            raidId: "42",
            raidName: "The Dreamrift",
            bossId: "7",
            bossName: "Final Boss",
            journalBossId: "7",
            bossOrder: 7,
            killedAt: "2026-06-01T20:00:00.000Z",
            reportUrl: "https://www.warcraftlogs.com/reports/abc",
            fightUrl: "https://www.warcraftlogs.com/reports/abc#fight=1",
            guild: null,
            performance: {
              damage: { state: "unavailable" as const },
              healing: { state: "unavailable" as const },
              bossDamage: { state: "unavailable" as const }
            }
          }
        ],
        wipes: [],
        tierBests: [],
        completedAt: "2026-09-18T09:43:26.000Z"
      });
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway()
      });

      await handler.execute(run.id, context);

      expect(evidence.published).toHaveLength(1);
      expect(evidence.marked).toEqual([]);
    });

    it("stages the raids it had trouble with, so a later publication can settle them", async () => {
      // The trouble sets are the one terminal-marking input no settled column
      // records, so the stage is the only place they can survive the death of
      // the process that collected them.
      const evidence = store();
      const troubledRaidIds = { parses: ["42"], tierBests: ["43"] };
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway(
          0,
          0,
          vi.fn(async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            kills: [],
            wipes: [],
            tierBests: [],
            troubledRaidIds
          }))
        )
      });

      await handler.execute(run.id, context);

      expect(evidence.staged.get(run.id)?.troubledRaidIds).toEqual(
        troubledRaidIds
      );
    });

    it("stages a finished scan before publishing it", async () => {
      // Break caught: staging after the publication would leave exactly the
      // window this is for -- a scan paid for and a publication that failed --
      // with nothing to resume from.
      const evidence = store();
      const handler = handlerFor({
        evidence,
        warcraftLogs: scanningGateway(),
        now: () => new Date("2026-09-18T09:43:26.000Z")
      });

      await handler.execute(run.id, context);

      expect(evidence.staged.get(run.id)).toMatchObject({
        state: "complete",
        completedAt: "2026-09-18T09:43:26.000Z"
      });
    });
  });

  describe("evidence_job record", () => {
    // Fixtures local to this describe block: the brief's tests exercise
    // runIds ("run-1".."run-4") that the module-level `run`/`store()` fixture
    // above does not recognize, so claim() here accepts any runId.
    function evidenceStore(
      overrides: Partial<ApplicantEvidenceStore> = {}
    ): ApplicantEvidenceStore {
      return {
        async find(id) {
          return id === run.id ? run : null;
        },
        async claim(id) {
          return { ...run, id };
        },
        async publish() {},
        async fail() {},
        async recordLimitation() {},
        async recordRunCost() {},
        async openRunCost() {},
        async storedEvidenceTiers() {
          return { kills: [], wipes: [] };
        },
        async terminalTiers() {
          return [];
        },
        async markTerminalTiers() {},
        async stageCollection() {},
        async stagedCollection() {
          return null;
        },
        async collectedTierZones() {
          return [];
        },
        async hydratedFightUrls() {
          return [];
        },
        ...overrides
      };
    }

    function baseOptions() {
      return {
        evidence: evidenceStore(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: []
          })
        },
        parseRequestCap: 8
      };
    }

    it("emits one evidence_job record per run", async () => {
      // Break caught: the evidence job could run without ever recording its
      // duration, outcome, or queue wait, leaving it invisible in production.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        logger: recordingLogger((record) => records.push(record)),
        monotonic: (() => {
          let index = 0;
          const steps = [0, 50, 50, 50];
          return () => steps[Math.min(index++, steps.length - 1)]!;
        })()
      });

      await handler.execute(
        {
          runId: "run-1",
          correlationId: "c1",
          enqueuedAt: new Date(Date.now() - 2_000).toISOString()
        },
        {
          attempt: 1,
          maxAttempts: 3,
          slotWaitMs: 0,
          signal: new AbortController().signal
        }
      );

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        event: "evidence_job",
        runId: "run-1",
        correlationId: "c1",
        outcome: "complete",
        // A measured wait of nothing, kept apart from the total (#889).
        slotWaitMs: 0,
        warcraftLogsCalls: 1
      });
      expect(records[0]!.queueWaitMs).toBeGreaterThanOrEqual(1_900);
    });

    it("counts a Warcraft Logs throttle on the run that hit it", async () => {
      // Break caught: the client's onThrottle hook runs with no scope in hand,
      // so if the handler did not bind its scope to the unit the worker opens
      // for it, a throttle would reach only the standalone line and never
      // this record (#508).
      const records: Array<Record<string, unknown>> = [];
      const options = baseOptions();
      const collect = options.warcraftLogs.getFirstKillReports;
      let throttleLine: Record<string, unknown> | undefined;
      const handler = handlerFor({
        ...options,
        warcraftLogs: {
          ...options.warcraftLogs,
          getFirstKillReports: async () => {
            throttleLine = upstreamThrottleRecord("warcraftlogs", {
              retryAfterMs: 30_000
            });
            return collect();
          }
        },
        logger: recordingLogger((record) => records.push(record))
      });

      await attributeThrottlesTo({ runId: "run-1" }, () =>
        handler.execute(
          { runId: "run-1" },
          { attempt: 1, maxAttempts: 3, signal: new AbortController().signal }
        )
      );

      expect(records[0]).toMatchObject({
        event: "evidence_job",
        warcraftLogsThrottles: 1,
        warcraftLogsRetryAfterMaxMs: 30_000
      });
      expect(throttleLine).toMatchObject({ runId: "run-1" });
    });

    it.each([
      ["answers", async () => []],
      [
        "fails",
        async () => {
          throw new Error("Blizzard unavailable");
        }
      ]
    ])(
      "times the Blizzard achievements read when it %s",
      async (_outcome, answer) => {
        // Break caught: the achievements read ran untimed, so evidence_job
        // carried no blizzardMs and a slow or timed-out Blizzard call left no
        // trace beyond the phase ledger's timestamps.
        const records: Array<Record<string, unknown>> = [];
        let now = 0;
        const handler = handlerFor({
          ...baseOptions(),
          logger: recordingLogger((record) => records.push(record)),
          monotonic: () => now,
          blizzard: {
            getCompletedAchievements: async () => {
              now += 40;
              return answer();
            }
          }
        });

        await handler.execute(
          {
            runId: "run-1",
            correlationId: "c1",
            enqueuedAt: new Date().toISOString()
          },
          { attempt: 1, maxAttempts: 3, signal: new AbortController().signal }
        );

        expect(records[0]).toMatchObject({
          event: "evidence_job",
          blizzardMs: 40,
          blizzardCalls: 1,
          blizzardMaxCallMs: 40
        });
      }
    );

    it("records the requests the collection issued, by query type", async () => {
      // Break caught: `warcraftLogsCalls=1` counts gateway invocations, not
      // upstream requests, so there was no way to tell whether a run's points
      // went on re-scanning history or on ranking requests.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "zone_rankings",
              limited: true,
              durationMs: 0
            });
            options.onRequest?.({
              query: "fight_parses",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "ranking_identities",
              limited: false,
              durationMs: 0
            });
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              troubledRaidIds: { parses: [], tierBests: [] },
              tierBests: [],
              kills: [],
              wipes: []
            };
          }
        },
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-2");

      expect(records[0]).toMatchObject({
        warcraftLogsHistoryScanRequests: 2,
        warcraftLogsZoneRankingsRequests: 1,
        warcraftLogsZoneRankingsLimited: 1,
        warcraftLogsFightParsesRequests: 1,
        warcraftLogsRankingIdentitiesRequests: 1
      });
    });

    it("records request time by query type and names the slowest request", async () => {
      // Break caught: `warcraftLogsMs` was one bucket, so a slow run showed
      // what it asked for but not which part of the collection was slow.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async (_key, options) => {
            for (const [query, durationMs] of [
              ["history_scan", 120],
              ["history_scan", 80],
              ["guild_attendance", 900],
              ["report_hydration", 300],
              ["fight_parses", 900]
            ] as const) {
              options.onRequest?.({ query, limited: false, durationMs });
            }
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              troubledRaidIds: { parses: [], tierBests: [] },
              tierBests: [],
              kills: [],
              wipes: []
            };
          }
        },
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-timed");

      expect(records[0]).toMatchObject({
        warcraftLogsHistoryScanMs: 200,
        warcraftLogsGuildAttendanceMs: 900,
        warcraftLogsReportHydrationMs: 300,
        warcraftLogsFightParsesMs: 900,
        warcraftLogsMaxRequestMs: 900,
        // The first to reach the maximum keeps the name, as `dbMaxCallName`.
        warcraftLogsMaxRequestName: "guild_attendance"
      });
      // A kind the run never asked for leaves no field, as its count does not.
      expect(records[0]).not.toHaveProperty("warcraftLogsZoneRankingsMs");
    });

    it("records a limitation outcome", async () => {
      // Break caught: a rate-limited run could be recorded with no way to
      // tell it apart from a successful one.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async () => ({
            kind: "limitation" as const,
            code: "rate_limited" as const
          })
        },
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-2");

      expect(records[0]).toMatchObject({
        outcome: "limitation",
        limitationCode: "rate_limited"
      });
    });

    it("records a run that was never claimed", async () => {
      // Break caught: a run another worker already claimed could disappear
      // from observability instead of being recorded as skipped.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({ claim: async () => null }),
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-3");

      // An attempt that never owned the run has no run to read an origin
      // from, and does not guess one.
      expect(records[0]).toMatchObject({
        outcome: "not_claimed",
        origin: null
      });
    });

    it("records why the run was queued on the log line and the cost row", async () => {
      // Break caught: nothing said which path queued a run, so explaining a
      // backed-up queue meant inferring each run's origin from indirect
      // clues (#708). The origin is read off the claimed run, so a re-claimed
      // attempt reports what the first one did.
      const records: Array<Record<string, unknown>> = [];
      const costs: EvidenceRunCost[] = [];
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({
          claim: async (id) => ({ ...run, id, origin: "resume_sweep" }),
          async recordRunCost(cost) {
            costs.push(cost);
          }
        }),
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-origin", {
        attempt: 2,
        maxAttempts: 3,
        signal: new AbortController().signal
      });

      expect(records[0]).toMatchObject({
        event: "evidence_job",
        origin: "resume_sweep"
      });
      expect(costs).toEqual([
        expect.objectContaining({ attempt: 2, origin: "resume_sweep" })
      ]);
    });

    it("emits nothing when no logger is supplied", async () => {
      // Break caught: adding the record could accidentally require a logger,
      // breaking existing callers that construct the handler without one.
      const handler = handlerFor(baseOptions());
      await expect(handler.execute("run-4")).resolves.toBeUndefined();
    });

    it("records a partial outcome exactly once", async () => {
      // Break caught: evidence gathered alongside a partial limitation could
      // be recorded with a stale "unknown" outcome, or emitted twice, if an
      // added early return or a duplicated logger call crept into this path.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            limitation: {
              kind: "limitation" as const,
              code: "rate_limited" as const
            },
            parseLimitation: {
              kind: "limitation" as const,
              code: "parse_request_cap" as const
            },
            kills: [],
            wipes: []
          })
        },
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-5");

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        outcome: "partial",
        limitationCode: "rate_limited",
        parseLimitationCode: "parse_request_cap",
        killCount: 0
      });
    });

    it("records a cancelled outcome exactly once and still propagates the abort", async () => {
      // Break caught: an aborted run could be recorded with the wrong
      // outcome, emitted more than once, or have its abort silently
      // swallowed by the finally block, hiding cancellation from the queue.
      const records: Array<Record<string, unknown>> = [];
      const controller = new AbortController();
      controller.abort(new Error("aborted"));
      const handler = handlerFor({
        ...baseOptions(),
        logger: recordingLogger((record) => records.push(record))
      });

      await expect(
        handler.execute("run-6", {
          attempt: 1,
          maxAttempts: 3,
          signal: controller.signal
        })
      ).rejects.toThrow("aborted");

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ outcome: "cancelled" });
      // A cancelled run ended as designed: not a failure (#869).
      expect(levelOf(records[0])).toBe("info");
    });

    it("records an unexpected_error outcome exactly once and stops rather than rethrowing", async () => {
      // Break caught: a failure while publishing could be recorded with the
      // wrong outcome or emitted more than once. Rethrowing is what schedules
      // a retry, and `publish_failed` is a code-authored identifier -- a fault
      // that recurs -- so this attempt stops instead (#292).
      const records: Array<Record<string, unknown>> = [];
      const failure = new Error("publish_failed");
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({
          publish: async () => {
            throw failure;
          }
        }),
        logger: recordingLogger((record) => records.push(record))
      });

      // A real queue context, so the stop is the classification's doing and
      // not merely the last attempt running out.
      await expect(
        handler.execute("run-7", {
          attempt: 1,
          maxAttempts: 5,
          signal: new AbortController().signal
        })
      ).resolves.toBeUndefined();

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        outcome: "unexpected_error",
        retryDecision: "stop",
        retryReason: "deterministic",
        // The publication is what threw, so the stop path's own publication
        // throws too and the run leaves the active set the only way left.
        stopDisposition: "failed"
      });
      // An unexplained error is a failure the queue carried on from (#869).
      expect(levelOf(records[0])).toBe("warn");
    });

    it("names the cause of an unexpected error on the record", async () => {
      // Break caught: `unexpected_error` on its own is not a cause. Eleven
      // runs failed after spending an hour's allowance (#290) and the reason
      // was nowhere in the logs, because the record named the outcome and
      // nothing else.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({
          publish: async () => {
            throw new RangeError("character_evidence_publication_invalid");
          }
        }),
        logger: recordingLogger((record) => records.push(record))
      });

      await expect(handler.execute("run-7a")).resolves.toBeUndefined();

      expect(records[0]).toMatchObject({
        outcome: "unexpected_error",
        errorName: "RangeError",
        errorCode: "character_evidence_publication_invalid"
      });
    });

    it("keeps a message that is not a code out of the record", async () => {
      // Break caught: an error message is unbounded text and can carry a
      // character name, a realm, a URL or an upstream payload. Only a
      // code-authored identifier -- a snake_case literal or a SQLSTATE --
      // is allowed through; anything else is reported by class alone.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({
          publish: async () => {
            throw new Error(
              'duplicate key value violates unique constraint: "Ryii-Twisting Nether"'
            );
          }
        }),
        logger: recordingLogger((record) => records.push(record))
      });

      await expect(handler.execute("run-7b")).resolves.toBeUndefined();

      expect(records[0]).toMatchObject({
        outcome: "unexpected_error",
        errorName: "Error",
        errorCode: null
      });
      expect(JSON.stringify(records[0])).not.toContain("Ryii");
    });

    it("prefers a driver's own error code to the message", async () => {
      // Break caught: a Postgres error carries its cause as a SQLSTATE and a
      // message that quotes the offending row. `23514` is the check-constraint
      // violation that would name a publication the database refused.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({
          publish: async () => {
            throw Object.assign(
              new Error('new row for relation "character_evidence_runs" ...'),
              { code: "23514" }
            );
          }
        }),
        logger: recordingLogger((record) => records.push(record))
      });

      await expect(handler.execute("run-7c")).resolves.toBeUndefined();

      expect(records[0]).toMatchObject({
        outcome: "unexpected_error",
        errorCode: "23514"
      });
    });

    it("keeps a run's decrypted credentials out of the record entirely", async () => {
      // Break caught: the record is assembled beside the claimed run, so a
      // field spread from it — or a debugging aid left behind — could put a
      // visitor's Warcraft Logs secret into the worker's log stream. This is
      // the one place where an observability record and a user credential
      // meet, so it is asserted rather than assumed.
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...baseOptions(),
        evidence: evidenceStore({
          claim: async (id) => ({
            ...run,
            id,
            wclClientIdEncrypted: encryptCredential("user-id", encryptionKey),
            wclClientSecretEncrypted: encryptCredential(
              "user-secret",
              encryptionKey
            )
          })
        }),
        createWarcraftLogsGateway: () => ({
          ...openGate,
          getFirstKillReports: async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: []
          })
        }),
        decryptionKey: encryptionKey,
        logger: recordingLogger((record) => records.push(record))
      });

      await handler.execute("run-8");

      expect(records).toHaveLength(1);
      const serialized = JSON.stringify(records[0]);
      expect(serialized).not.toContain("user-id");
      expect(serialized).not.toContain("user-secret");
      expect(serialized).not.toContain("wclClient");
    });

    describe("the persisted cost row", () => {
      // The same record the log line is built from, written where a query can
      // reach it. `railway logs` serves the current deployment alone, so every
      // re-derivation of the points budget was archaeology (#342).
      function recordingStore(overrides: Partial<ApplicantEvidenceStore> = {}) {
        const costs: EvidenceRunCost[] = [];
        return {
          costs,
          store: evidenceStore({
            async recordRunCost(cost) {
              costs.push(cost);
            },
            ...overrides
          })
        };
      }

      it("records the spend, the caps in force and the requests it issued", async () => {
        const { costs, store: evidence } = recordingStore();
        const getRateLimit = vi
          .fn()
          .mockResolvedValueOnce({
            kind: "rate_limit",
            limitPerHour: 18_000,
            pointsSpentThisHour: 1_000.25,
            pointsResetInSeconds: 949
          })
          .mockResolvedValueOnce({
            kind: "rate_limit",
            limitPerHour: 18_000,
            pointsSpentThisHour: 1_950.75,
            pointsResetInSeconds: 900
          });
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          warcraftLogs: {
            getRateLimit,
            getFirstKillReports: async (
              _key: unknown,
              options: {
                onRequest?: (event: {
                  query: string;
                  limited: boolean;
                  durationMs: number;
                }) => void;
              }
            ) => {
              options.onRequest?.({
                query: "history_scan",
                limited: false,
                durationMs: 0
              });
              options.onRequest?.({
                query: "history_scan",
                limited: false,
                durationMs: 0
              });
              options.onRequest?.({
                query: "guild_reports",
                limited: false,
                durationMs: 0
              });
              options.onRequest?.({
                query: "zone_rankings",
                limited: false,
                durationMs: 0
              });
              options.onRequest?.({
                query: "fight_parses",
                limited: false,
                durationMs: 0
              });
              options.onRequest?.({
                query: "ranking_identities",
                limited: false,
                durationMs: 0
              });
              return {
                kind: "evidence" as const,
                troubledRaidIds: { parses: [], tierBests: [] },
                tierBests: [],
                kills: [],
                wipes: []
              };
            }
          } as unknown as Pick<
            WarcraftLogsGateway,
            "getFirstKillReports" | "getRateLimit"
          >
        });

        await handler.execute("run-cost-1", {
          attempt: 2,
          maxAttempts: 3,
          signal: new AbortController().signal
        });

        expect(costs).toEqual([
          {
            runId: "run-cost-1",
            attempt: 2,
            outcome: "complete",
            credentials: "own",
            limitationCode: null,
            parseLimitationCode: null,
            raiderIoLimitationCode: null,
            limitationQuery: null,
            pointsSpent: 950.5,
            pointsLimitPerHour: 18_000,
            pointsRemainingBefore: 16_999.75,
            pointsRemainingAfter: 16_049.25,
            // The opening reading's countdown, which the reset check reads.
            pointsResetInSecondsBefore: 949,
            // The cap the run was given, not the configured 500: since #320
            // the scan scales to the reported allowance.
            requestCapUsed: 300,
            parseRequestCapUsed: 8,
            mode: "full",
            // The fixture run predates origins, so it is `unknown`, not a
            // guess at the path that reserved it.
            origin: "unknown",
            // No tier was asked for: null, not an empty search.
            tierSearch: null,
            requests: {
              historyScan: 2,
              historyActors: 0,
              characterGuilds: 0,
              guildAttendance: 0,
              guildReports: 1,
              reportHydration: 0,
              zoneRankings: 1,
              fightParses: 1,
              rankingIdentities: 1,
              raiderIoHistoric: 0,
              raiderIoRankings: 0,
              raiderIoLoggedEncounters: 0,
              blizzardAchievements: 0
            },
            // No Raider.IO client, so no rank lookup was counted (#892).
            raiderIoRankingsFailures: null,
            // No Raider.IO client, so recovery never ran: null, not zero.
            recovery: {
              raiderIoOutcome: null,
              raiderIoMs: null,
              verifiedKillsSearched: null,
              verifiedKillsSkippedEmpty: null,
              recoveredKills: null
            },
            timings: {
              durationMs: expect.any(Number),
              // Enqueued without a timestamp, so the wait was not measured.
              queueWaitMs: null,
              // No queue measured this attempt, so not a wait of nothing.
              slotWaitMs: null,
              warcraftLogsMs: expect.any(Number),
              // No historic alias, so that bucket was never timed.
              warcraftLogsHistoricAliasMs: null,
              // A kind with no request was not timed: null, not zero.
              warcraftLogsKindMs: {
                historyScan: 0,
                historyActors: null,
                characterGuilds: null,
                guildAttendance: null,
                guildReports: 0,
                reportHydration: null,
                zoneRankings: 0,
                fightParses: 0,
                rankingIdentities: 0
              },
              warcraftLogsAllowanceMs: expect.any(Number),
              // Neither provider is configured, so neither was timed.
              raiderIoRankingsMs: null,
              raiderIoLoggedEncountersMs: null,
              blizzardMs: null,
              publishMs: expect.any(Number),
              dbMs: expect.any(Number),
              dbMaxCallMs: expect.any(Number),
              dbMaxCallName: expect.any(String)
            }
          }
        ]);
      });

      it("records where the attempt's time went, as the log line reports it", async () => {
        // Break caught: only `raiderio_historic_ms` reached the table, and the
        // rest of the run's timing lived on a log line Railway rotates away,
        // so historical run latency could not be analysed (#502).
        const { costs, store: evidence } = recordingStore();
        const records: Array<Record<string, unknown>> = [];
        let clock = 0;
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          warcraftLogs: {
            ...openGate,
            getFirstKillReports: async () => {
              clock += 700;
              return {
                kind: "evidence" as const,
                parsedFightUrls: [],
                troubledRaidIds: { parses: [], tierBests: [] },
                tierBests: [],
                kills: [],
                wipes: []
              };
            }
          },
          logger: recordingLogger((record) => records.push(record)),
          monotonic: () => (clock += 5)
        });

        await handler.execute(
          {
            runId: "run-cost-timed",
            enqueuedAt: new Date(Date.now() - 3_000).toISOString()
          },
          {
            attempt: 2,
            maxAttempts: 3,
            slotWaitMs: 120,
            signal: new AbortController().signal
          }
        );

        const log = records.find((record) => record.event === "evidence_job")!;
        expect(costs[0]?.timings).toMatchObject({
          durationMs: log.durationMs,
          queueWaitMs: log.queueWaitMs,
          slotWaitMs: 120,
          warcraftLogsMs: log.warcraftLogsMs,
          warcraftLogsHistoricAliasMs: null,
          warcraftLogsAllowanceMs: log.warcraftLogsAllowanceMs,
          publishMs: log.publishMs,
          dbMs: log.dbMs,
          dbMaxCallMs: log.dbMaxCallMs,
          dbMaxCallName: log.dbMaxCallName
        });
        expect(log.slotWaitMs).toBe(120);
        expect(costs[0]?.timings?.queueWaitMs).toBeGreaterThanOrEqual(2_900);
        expect(costs[0]?.timings?.warcraftLogsMs).toBeGreaterThanOrEqual(700);
        expect(costs[0]?.timings?.durationMs).toBeGreaterThan(
          costs[0]!.timings!.warcraftLogsMs!
        );
      });

      it("records the duration even when nothing logs it", async () => {
        // The log line was the only place the duration was ever computed, so
        // a handler built without a logger would have stored a run that took
        // no time at all.
        const { costs, store: evidence } = recordingStore();
        let clock = 0;
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          monotonic: () => (clock += 10)
        });

        await handler.execute("run-cost-unlogged");

        expect(costs[0]?.timings?.durationMs).toBeGreaterThan(0);
      });

      it.each([
        "hydratedFightUrls",
        "collectedTierZones",
        "terminalTiers",
        "storedEvidenceTiers",
        "historicAliases"
      ] as const)(
        "counts the planning read %s in the run's database time",
        async (method) => {
          // Break caught: the budget-planning reads called the unwrapped store,
          // so their time never reached dbMs and every run read low (#568).
          let clock = 0;
          const defaults = evidenceStore();
          const slow = {
            ...defaults,
            async historicAliases() {
              return [];
            }
          };
          const { costs, store: evidence } = recordingStore({
            [method]: async (...args: unknown[]) => {
              clock += 60_000;
              return (slow[method] as (...inner: unknown[]) => unknown)(
                ...args
              );
            }
          });
          const handler = handlerFor({
            ...baseOptions(),
            evidence,
            monotonic: () => (clock += 5)
          });

          await handler.execute("run-cost-planning");

          expect(costs[0]?.timings?.dbMaxCallName).toBe(`evidence.${method}`);
          expect(costs[0]?.timings?.dbMs).toBeGreaterThanOrEqual(60_000);
        }
      );

      it("says why a run fell short, not merely that it did", async () => {
        // Correlating a limitation against its spend by hand was the thing
        // asked for most often while settling the budget: what a run that hit
        // drift costs is not what a clean one costs.
        const { costs, store: evidence } = recordingStore();
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          warcraftLogs: {
            ...openGate,
            getFirstKillReports: async () => ({
              kind: "limitation" as const,
              code: "rate_limited" as const
            })
          }
        });

        await handler.execute("run-cost-2");

        expect(costs).toEqual([
          expect.objectContaining({
            outcome: "limitation",
            limitationCode: "rate_limited",
            parseLimitationCode: null
          })
        ]);
      });

      it("leaves an unmeasured spend null rather than zero", async () => {
        // An allowance that could not be read is `unavailable`. A zero would
        // claim the run was free, and a reserve set from a distribution full
        // of those would be set from runs that were never measured.
        const { costs, store: evidence } = recordingStore();
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          warcraftLogs: {
            getRateLimit: async () => ({ kind: "unavailable" as const }),
            getFirstKillReports: async () => ({
              kind: "evidence" as const,
              troubledRaidIds: { parses: [], tierBests: [] },
              tierBests: [],
              kills: [],
              wipes: []
            })
          } as unknown as Pick<
            WarcraftLogsGateway,
            "getFirstKillReports" | "getRateLimit"
          >
        });

        await handler.execute("run-cost-3");

        expect(costs).toEqual([
          expect.objectContaining({
            pointsSpent: null,
            pointsLimitPerHour: null,
            pointsRemainingBefore: null,
            pointsRemainingAfter: null
          })
        ]);
      });

      it("names the allowance a visitor's run spent as theirs", async () => {
        const { costs, store: evidence } = recordingStore({
          claim: async (id) => ({
            ...run,
            id,
            reservedWithVisitorKey: true,
            wclClientIdEncrypted: encryptCredential("user-id", encryptionKey),
            wclClientSecretEncrypted: encryptCredential(
              "user-secret",
              encryptionKey
            )
          })
        });
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          createWarcraftLogsGateway: () => ({
            ...openGate,
            getFirstKillReports: async () => ({
              kind: "evidence" as const,
              troubledRaidIds: { parses: [], tierBests: [] },
              parsedFightUrls: [],
              tierBests: [],
              kills: [],
              wipes: []
            })
          }),
          decryptionKey: encryptionKey
        });

        await handler.execute("run-cost-4");

        expect(costs).toEqual([
          expect.objectContaining({ credentials: "visitor" })
        ]);
        // The class the budget branches on, never an identity: the table's
        // stated property is that it adds no identifying surface.
        const serialized = JSON.stringify(costs[0]);
        expect(serialized).not.toContain("user-id");
        expect(serialized).not.toContain("user-secret");
      });

      it.each([
        {
          why: "the hourly cleanup cleared a visitor's queued key",
          claimed: { reservedWithVisitorKey: true }
        },
        {
          why: "the account's saved key was replaced or removed",
          claimed: {
            reservedWithVisitorKey: true,
            accountCredentialOwnerId: "alice",
            accountCredentialVersion: 4
          }
        },
        {
          why: "a run from before the marker was bound to a deleted account",
          claimed: {
            accountCredentialOwnerId: null,
            accountCredentialVersion: 4
          }
        }
      ])(
        "records a fallback to the service allowance when $why (#856)",
        async ({ claimed }) => {
          // Break caught: such a run spent the service's points and was costed
          // `own`, so nothing said it had been reserved with a visitor's key.
          const openings: EvidenceRunCostOpening[] = [];
          const { costs, store: evidence } = recordingStore({
            claim: async (id) => ({ ...run, id, ...claimed }),
            openRunCost: async (opening) => {
              openings.push(opening);
            }
          });
          const createWarcraftLogsGateway = vi.fn();
          const serviceSearch = vi.fn(async () => ({
            kind: "evidence" as const,
            troubledRaidIds: { parses: [], tierBests: [] },
            parsedFightUrls: [],
            tierBests: [],
            kills: [],
            wipes: []
          }));
          const options = {
            ...baseOptions(),
            warcraftLogs: { ...openGate, getFirstKillReports: serviceSearch },
            createWarcraftLogsGateway,
            resolveAccountWarcraftLogs: async () => null,
            decryptionKey: encryptionKey
          };

          await handlerFor({ ...options, evidence }).execute("run-fallback");

          // It still runs, on the service's own allowance.
          expect(createWarcraftLogsGateway).not.toHaveBeenCalled();
          expect(serviceSearch).toHaveBeenCalledOnce();
          expect(openings).toEqual([
            expect.objectContaining({ credentials: "service_fallback" })
          ]);
          expect(costs).toEqual([
            expect.objectContaining({ credentials: "service_fallback" })
          ]);
          expect(JSON.stringify([openings, costs])).not.toContain("alice");

          // And on the caps an ordinary service run is given.
          const own = recordingStore();
          await handlerFor({ ...options, evidence: own.store }).execute(
            "run-own"
          );
          expect(own.costs[0]!.credentials).toBe("own");
          expect(costs[0]!.requestCapUsed).toBe(own.costs[0]!.requestCapUsed);
          expect(costs[0]!.parseRequestCapUsed).toBe(
            own.costs[0]!.parseRequestCapUsed
          );
        }
      );

      it("names the allowance as a visitor's when their credentials fail to decrypt", async () => {
        // Break caught: deciding whose allowance a run spends in the same
        // step that decrypts it recorded a decryption failure as the
        // worker's own spend.
        const { costs, store: evidence } = recordingStore({
          claim: async (id) => ({
            ...run,
            id,
            wclClientIdEncrypted: encryptCredential("user-id", encryptionKey),
            wclClientSecretEncrypted: encryptCredential(
              "user-secret",
              encryptionKey
            )
          })
        });
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          createWarcraftLogsGateway: () => ({
            ...openGate,
            getFirstKillReports: async () => ({
              kind: "evidence" as const,
              troubledRaidIds: { parses: [], tierBests: [] },
              parsedFightUrls: [],
              tierBests: [],
              kills: [],
              wipes: []
            })
          }),
          // Not the key the credentials were sealed with, as after a rotation.
          decryptionKey: parseEncryptionKey("b".repeat(64))
        });

        await handler.execute("run-cost-5");

        expect(costs).toEqual([
          expect.objectContaining({
            outcome: "unexpected_error",
            credentials: "visitor"
          })
        ]);
      });

      it("writes nothing for a run this attempt never claimed", async () => {
        const { costs, store: evidence } = recordingStore({
          claim: async () => null
        });
        const handler = handlerFor({
          ...baseOptions(),
          evidence
        });

        await handler.execute("run-cost-5");

        expect(costs).toEqual([]);
      });

      it("skips the write entirely on an abort, and still propagates it", async () => {
        // #309 gives a cancelled run a deliberately tight budget to record its
        // outcome before the container goes, and the catch already spends one
        // database write inside it. A lost cost row costs a sample; a lost
        // outcome costs the run.
        const { costs, store: evidence } = recordingStore();
        const controller = new AbortController();
        controller.abort(new Error("aborted"));
        const records: Array<Record<string, unknown>> = [];
        const handler = handlerFor({
          ...baseOptions(),
          evidence,
          logger: recordingLogger((record) => records.push(record))
        });

        await expect(
          handler.execute("run-cost-6", {
            attempt: 1,
            maxAttempts: 3,
            signal: controller.signal
          })
        ).rejects.toThrow("aborted");

        expect(costs).toEqual([]);
        // The outcome record, which is the one that must survive, still went.
        expect(records).toEqual([
          expect.objectContaining({ outcome: "cancelled" })
        ]);
      });

      describe("the opening row (#890)", () => {
        // An aborted attempt records no cost, so without this row a deploy's
        // spend reads as an outsider's at the next handover.
        const working = (signal = new AbortController().signal) => ({
          attempt: 2,
          maxAttempts: 3,
          signal,
          slotWaitMs: 0
        });
        const collected = {
          kind: "evidence" as const,
          parsedFightUrls: [],
          troubledRaidIds: { parses: [], tierBests: [] },
          tierBests: [],
          kills: [],
          wipes: []
        };

        it("is written before anything is collected, with what is already known", async () => {
          const order: string[] = [];
          const openings: EvidenceRunCostOpening[] = [];
          const { costs, store: evidence } = recordingStore({
            async openRunCost(opening) {
              order.push("opened");
              openings.push(opening);
            }
          });
          await handlerFor({
            ...baseOptions(),
            evidence,
            warcraftLogs: {
              ...openGate,
              getRateLimit: async () => ({
                kind: "rate_limit" as const,
                limitPerHour: 18_000,
                pointsSpentThisHour: 1_000,
                pointsResetInSeconds: 949
              }),
              getFirstKillReports: async () => {
                order.push("collected");
                return collected;
              }
            }
          }).execute("run-open-1", working());

          expect(order).toEqual(["opened", "collected"]);
          expect(openings).toEqual([
            {
              runId: "run-open-1",
              attempt: 2,
              credentials: "own",
              mode: "full",
              origin: "unknown",
              tierSearchRaidId: null,
              pointsLimitPerHour: 18_000,
              pointsRemainingBefore: 17_000,
              pointsResetInSecondsBefore: 949,
              requestCapUsed: costs[0]!.requestCapUsed,
              parseRequestCapUsed: costs[0]!.parseRequestCapUsed,
              // Not measured is null; a measured zero stays zero.
              queueWaitMs: null,
              slotWaitMs: 0
            }
          ]);
        });

        it("is not written for an attempt the points gate refuses", async () => {
          const openRunCost = vi.fn(async () => {});
          const { store: evidence } = recordingStore({ openRunCost });
          await expect(
            handlerFor({
              ...baseOptions(),
              evidence,
              pointsReserve: 500,
              warcraftLogs: {
                getFirstKillReports: async () => collected,
                getRateLimit: async () => ({
                  kind: "rate_limit" as const,
                  limitPerHour: 18_000,
                  pointsSpentThisHour: 17_900,
                  pointsResetInSeconds: 60
                })
              }
            }).execute("run-open-2", working())
          ).rejects.toThrow();
          expect(openRunCost).not.toHaveBeenCalled();
        });

        it("does not fail the run when it cannot be written", async () => {
          const records: Array<Record<string, unknown>> = [];
          const { costs, store: evidence } = recordingStore({
            async openRunCost() {
              throw new Error("insert failed");
            }
          });
          await handlerFor({
            ...baseOptions(),
            evidence,
            logger: recordingLogger((record) => records.push(record))
          }).execute("run-open-3", working());

          expect(costs).toHaveLength(1);
          expect(records).toEqual([
            {
              event: "evidence_run_cost_open_failed",
              runId: "run-open-3",
              errorName: "Error",
              errorCode: null
            },
            expect.objectContaining({ outcome: "complete" })
          ]);
        });

        it("stops waiting for a slow write and collects", async () => {
          vi.useFakeTimers();
          try {
            const records: Array<Record<string, unknown>> = [];
            const { costs, store: evidence } = recordingStore({
              openRunCost: () => new Promise<void>(() => {})
            });
            const execution = handlerFor({
              ...baseOptions(),
              evidence,
              logger: recordingLogger((record) => records.push(record))
            }).execute("run-open-4", working());
            await vi.advanceTimersByTimeAsync(COST_OPENING_WAIT_MS - 1);
            expect(costs).toEqual([]);
            await vi.advanceTimersByTimeAsync(1);
            await execution;

            expect(costs).toHaveLength(1);
            expect(records[0]).toEqual({
              event: "evidence_run_cost_open_failed",
              runId: "run-open-4",
              errorName: "Error",
              errorCode: "evidence_run_cost_open_timed_out"
            });
          } finally {
            vi.useRealTimers();
          }
        });

        it("ends at once on an abort while the write is in flight", async () => {
          // Break caught: a deploy landing on a slow insert would spend the
          // shutdown budget on a measurement and lose the outcome.
          const controller = new AbortController();
          let rejectWrite!: (error: Error) => void;
          let started!: () => void;
          const writing = new Promise<void>((resolve) => (started = resolve));
          const getFirstKillReports = vi.fn(async () => collected);
          const records: Array<Record<string, unknown>> = [];
          const { costs, store: evidence } = recordingStore({
            openRunCost: () => {
              started();
              return new Promise<void>((_, reject) => (rejectWrite = reject));
            }
          });
          const execution = handlerFor({
            ...baseOptions(),
            evidence,
            warcraftLogs: { ...openGate, getFirstKillReports },
            logger: recordingLogger((record) => records.push(record))
          }).execute("run-open-5", working(controller.signal));
          await writing;
          controller.abort(new Error("worker_shutdown"));

          // Never settled by the write: it is still pending here.
          await expect(execution).rejects.toThrow("worker_shutdown");
          expect(getFirstKillReports).not.toHaveBeenCalled();
          expect(costs).toEqual([]);
          expect(records).toEqual([
            expect.objectContaining({ outcome: "cancelled" })
          ]);
          // A late failure is logged, never an unhandled rejection.
          rejectWrite(new Error("late"));
          await vi.waitFor(() => expect(records).toHaveLength(2));
        });

        it("is all a cancelled collection writes", async () => {
          const controller = new AbortController();
          const openRunCost = vi.fn(async () => {});
          const { costs, store: evidence } = recordingStore({ openRunCost });
          await expect(
            handlerFor({
              ...baseOptions(),
              evidence,
              warcraftLogs: {
                ...openGate,
                getFirstKillReports: async () => {
                  controller.abort(new Error("worker_shutdown"));
                  throw controller.signal.reason;
                }
              }
            }).execute("run-open-6", working(controller.signal))
          ).rejects.toThrow("worker_shutdown");
          expect(openRunCost).toHaveBeenCalledOnce();
          expect(costs).toEqual([]);
        });
      });

      it("completes the run when the cost cannot be stored", async () => {
        // A measurement that could not be written is not a run that failed.
        const published: string[] = [];
        const records: Array<Record<string, unknown>> = [];
        const handler = handlerFor({
          ...baseOptions(),
          evidence: evidenceStore({
            async publish(runId) {
              published.push(runId);
            },
            async recordRunCost() {
              throw new Error("insert failed");
            }
          }),
          logger: recordingLogger((record) => records.push(record))
        });

        await expect(handler.execute("run-cost-7")).resolves.toBeUndefined();

        expect(published).toEqual(["run-cost-7"]);
        expect(records).toEqual([
          expect.objectContaining({ outcome: "complete" }),
          {
            event: "evidence_run_cost_record_failed",
            runId: "run-cost-7",
            errorName: "Error",
            errorCode: null
          }
        ]);
        // The cause is kept now that `bestEffort` hands it on (#870).
        expect(records.map(levelOf)).toEqual(["info", "warn"]);
      });

      it("records the cost after the outcome has been logged", async () => {
        // Ordering is load-bearing, not incidental: the log line is what the
        // shutdown path must not lose, so the extra write goes last on every
        // path that takes it.
        const order: string[] = [];
        const handler = handlerFor({
          ...baseOptions(),
          evidence: evidenceStore({
            async recordRunCost() {
              order.push("cost");
            }
          }),
          logger: recordingLogger((record) => {
            order.push(record.event === "evidence_job" ? "log" : "other");
          })
        });

        await handler.execute("run-cost-8");

        expect(order).toEqual(["log", "cost"]);
      });
    });
  });
  describe("evidence run announcements", () => {
    function announcingStore(
      overrides: Partial<ApplicantEvidenceStore> = {}
    ): ApplicantEvidenceStore {
      return {
        async find(id) {
          return id === run.id ? run : null;
        },
        async claim(id) {
          return { ...run, id };
        },
        async publish() {},
        async fail() {},
        async recordLimitation() {},
        async recordRunCost() {},
        async openRunCost() {},
        async storedEvidenceTiers() {
          return { kills: [], wipes: [] };
        },
        async terminalTiers() {
          return [];
        },
        async markTerminalTiers() {},
        async stageCollection() {},
        async stagedCollection() {
          return null;
        },
        async collectedTierZones() {
          return [];
        },
        async hydratedFightUrls() {
          return [];
        },
        ...overrides
      };
    }

    function announcingOptions() {
      return {
        evidence: announcingStore(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: []
          })
        },
        parseRequestCap: 8
      };
    }

    function recordingNotifier() {
      const started: Array<Record<string, unknown>> = [];
      const finished: Array<Record<string, unknown>> = [];
      return {
        started,
        finished,
        notifier: {
          started: (value: Record<string, unknown>) => {
            started.push(value);
          },
          finished: (value: Record<string, unknown>) => {
            finished.push(value);
          }
        }
      };
    }

    it("announces the run against the claimed character once it is owned", async () => {
      // Break caught: announcing before `claim` would post for a run this
      // worker does not own, and would have no character key to name.
      const notifier = recordingNotifier();
      const handler = handlerFor({
        ...announcingOptions(),
        evidenceRunNotifier: notifier.notifier
      });

      await handler.execute("run-1", {
        attempt: 1,
        maxAttempts: 3,
        signal: new AbortController().signal
      });

      expect(notifier.started).toEqual([
        {
          runId: "run-1",
          region: "eu",
          realm: "silvermoon",
          name: "rinn",
          attempt: 1
        }
      ]);
    });

    it("announces only a run's first attempt starting (#875)", async () => {
      // Break caught: every retry re-announced its start, so a burst of
      // points-budget retries became a burst of Discord posts and 429s.
      const notifier = recordingNotifier();
      const handler = handlerFor({
        ...announcingOptions(),
        evidenceRunNotifier: notifier.notifier
      });

      await handler.execute("run-1", {
        attempt: 2,
        maxAttempts: 3,
        signal: new AbortController().signal
      });

      expect(notifier.started).toEqual([]);
      // The retry that settles the run still announces how it ended.
      expect(notifier.finished).toHaveLength(1);
      expect(notifier.finished[0]).toMatchObject({
        attempt: 2,
        outcome: "complete"
      });
    });

    it("does not announce the outcome of an attempt that will be retried (#875)", async () => {
      // Break caught: a points-budget refusal announced "points_budget_low"
      // on every attempt, though only the last one ends the run.
      const lowGate = {
        getRateLimit: async () => ({
          kind: "rate_limit" as const,
          limitPerHour: 18_000,
          pointsSpentThisHour: 17_990,
          pointsResetInSeconds: 949
        })
      };
      const notifier = recordingNotifier();
      const handler = handlerFor({
        ...announcingOptions(),
        warcraftLogs: {
          ...announcingOptions().warcraftLogs,
          ...lowGate
        },
        pointsReserve: 1_500,
        evidenceRunNotifier: notifier.notifier
      });

      await expect(
        handler.execute("run-6", {
          attempt: 1,
          maxAttempts: 3,
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ code: "points_budget_low" });
      expect(notifier.started).toHaveLength(1);
      expect(notifier.finished).toEqual([]);

      await expect(
        handler.execute("run-6", {
          attempt: 3,
          maxAttempts: 3,
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ code: "points_budget_low" });
      // The last attempt is terminal, so its outcome is announced.
      expect(notifier.started).toHaveLength(1);
      expect(notifier.finished).toEqual([
        expect.objectContaining({
          runId: "run-6",
          attempt: 3,
          outcome: "points_budget_low"
        })
      ]);
    });

    it("announces the outcome the record reports", async () => {
      // Break caught: the announcement could drift from the logged outcome,
      // so a watcher sees success while the record says the run was limited.
      const notifier = recordingNotifier();
      const handler = handlerFor({
        ...announcingOptions(),
        warcraftLogs: {
          ...openGate,
          getFirstKillReports: async () => ({
            kind: "limitation" as const,
            code: "rate_limited" as const
          })
        },
        evidenceRunNotifier: notifier.notifier
      });

      await handler.execute("run-2");

      expect(notifier.finished).toHaveLength(1);
      expect(notifier.finished[0]).toMatchObject({
        runId: "run-2",
        region: "eu",
        realm: "silvermoon",
        name: "rinn",
        attempt: 1,
        outcome: "limitation",
        limitationCode: "rate_limited",
        parseLimitationCode: null
      });
    });

    it("carries the points the run spent when the allowance was readable", async () => {
      // Break caught: the whole point of #288's evening case is seeing the
      // allowance drain, so a run that spent points must say how many.
      const notifier = recordingNotifier();
      let call = 0;
      const handler = handlerFor({
        ...announcingOptions(),
        warcraftLogs: {
          getRateLimit: async () => ({
            kind: "rate_limit" as const,
            limitPerHour: 18_000,
            pointsSpentThisHour: call++ === 0 ? 1_000 : 3_400,
            pointsResetInSeconds: 949
          }),
          getFirstKillReports: async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            troubledRaidIds: { parses: [], tierBests: [] },
            tierBests: [],
            kills: [],
            wipes: []
          })
        },
        evidenceRunNotifier: notifier.notifier
      });

      await handler.execute("run-3");

      expect(notifier.finished[0]).toMatchObject({
        outcome: "complete",
        pointsSpent: 2_400
      });
    });

    it("stays silent about a run it never claimed", async () => {
      // Break caught: a run another worker owns would be announced twice —
      // once by each worker — and this one has no character key to name.
      const notifier = recordingNotifier();
      const handler = handlerFor({
        ...announcingOptions(),
        evidence: announcingStore({ claim: async () => null }),
        evidenceRunNotifier: notifier.notifier
      });

      await handler.execute("run-4");

      expect(notifier.started).toEqual([]);
      expect(notifier.finished).toEqual([]);
    });

    it("completes the run when the notifier throws", async () => {
      // Break caught: the seam is public, so a chat outage must not fail or
      // stall evidence collection. Resilience belongs at the call site.
      const published: Array<unknown> = [];
      const records: Array<Record<string, unknown>> = [];
      const handler = handlerFor({
        ...announcingOptions(),
        evidence: announcingStore({
          async publish(_runId, result) {
            published.push(result);
          }
        }),
        evidenceRunNotifier: {
          started: () => {
            throw new TypeError(
              "Fakename#1234 https://discord.com/api/webhooks/1/secret"
            );
          },
          finished: () => {
            throw new Error("webhook_delivery_failed");
          }
        },
        logger: recordingLogger((record) => records.push(record))
      });

      await expect(handler.execute("run-5")).resolves.toBeUndefined();

      expect(published).toHaveLength(1);
      const failures = records.filter(
        (entry) => entry.event === "evidence_run_announcement_failed"
      );
      expect(failures).toEqual([
        {
          event: "evidence_run_announcement_failed",
          runId: "run-5",
          phase: "started",
          errorName: "TypeError",
          errorCode: null
        },
        {
          event: "evidence_run_announcement_failed",
          runId: "run-5",
          phase: "finished",
          errorName: "Error",
          errorCode: "webhook_delivery_failed"
        }
      ]);
      expect(failures.map(levelOf)).toEqual(["warn", "warn"]);
      expect(JSON.stringify(records)).not.toMatch(/Fakename|discord\.com/);
    });
  });

  describe("terminal tiers", () => {
    const concludedKill = {
      raidId: "42",
      // Closed 2026-08-19, so concluded when read on 2026-09-18.
      raidName: "The Dreamrift",
      bossId: "7",
      bossName: "Boss",
      journalBossId: null,
      bossOrder: 1,
      killedAt: "2026-06-01T00:00:00.000Z",
      reportCode: "abc",
      fightId: 1,
      difficulty: 5,
      reportUrl: "https://www.warcraftlogs.com/reports/abc",
      fightUrl: "https://www.warcraftlogs.com/reports/abc#fight=1",
      guild: null,
      performance: {
        damage: { state: "unavailable" as const },
        healing: { state: "unavailable" as const },
        bossDamage: { state: "unavailable" as const }
      }
    };

    function terminalHandler(
      evidence: ReturnType<typeof store>,
      response: Record<string, unknown>,
      warcraftLogsOverrides: Partial<
        Pick<
          WarcraftLogsGateway,
          "getFirstKillReports" | "getRateLimit" | "resolveCharacter"
        >
      > = {},
      integrations: {
        raiderio?: Pick<RaiderIoGateway, "getMythicBossRankings"> &
          Partial<Pick<RaiderIoGateway, "getHistoricMythicKills">>;
        blizzard?: Pick<BlizzardGateway, "getCompletedAchievements">;
      } = {}
    ) {
      return handlerFor({
        evidence,
        ...integrations,
        warcraftLogs: {
          getFirstKillReports: vi.fn(async () => response),
          ...openGate,
          ...warcraftLogsOverrides
        } as unknown as Pick<
          WarcraftLogsGateway,
          "getFirstKillReports" | "getRateLimit"
        >,
        pointsReserve: 0,
        now: () => new Date("2026-09-18T12:00:00.000Z")
      });
    }

    it("marks a concluded tier terminal after a run reads it cleanly", async () => {
      const evidence = store();
      await terminalHandler(evidence, {
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [concludedKill],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }).execute(run.id);

      expect(evidence.marked).toEqual([
        { raidId: "42", domain: "kills" },
        { raidId: "42", domain: "parses" },
        { raidId: "46", domain: "tier_bests" }
      ]);
    });

    it("marks nothing when the history scan reported a limitation", async () => {
      const evidence = store();
      await terminalHandler(evidence, {
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [concludedKill],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] },
        limitation: { kind: "limitation", code: "schema_drift" }
      }).execute(run.id);

      expect(evidence.marked).toEqual([]);
    });

    it("withholds the parses mark for a raid troubled for parses", async () => {
      const evidence = store();
      await terminalHandler(evidence, {
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [concludedKill],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: ["42"], tierBests: [] }
      }).execute(run.id);

      expect(evidence.marked).toEqual([
        { raidId: "42", domain: "kills" },
        { raidId: "46", domain: "tier_bests" }
      ]);
    });

    it("withholds the tier bests mark for a raid troubled for tier bests", async () => {
      const evidence = store();
      await terminalHandler(evidence, {
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [concludedKill],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: ["46"] }
      }).execute(run.id);

      expect(evidence.marked).toEqual([
        { raidId: "42", domain: "kills" },
        { raidId: "42", domain: "parses" }
      ]);
    });

    it("hands the gateway the tiers it may skip", async () => {
      const evidence = store();
      evidence.stored.push(
        { raidId: "42", domain: "kills" },
        { raidId: "23", domain: "tier_bests" }
      );
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = handlerFor({
        evidence,
        warcraftLogs: { getFirstKillReports, ...openGate },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      const plan = planOf(getFirstKillReports);
      // Terminal for tier bests only: its fights are still hydrated.
      expect(plan.tierZones([plannableKill("42")], 24).zones).toEqual([]);
      expect(plan.parseGroups([plannableKill("42")]).groups).toHaveLength(1);
      expect(
        plan.tierZones(
          [
            {
              ...plannableKill("43"),
              raidName: "Nerub-ar Palace",
              bossName: "Queen Ansurek",
              killedAt: "2024-10-01T20:00:00.000Z"
            }
          ],
          24
        ).zones
      ).toHaveLength(1);
    });

    it("tells the gateway how far back it still needs to page", async () => {
      const evidence = store();
      evidence.stored.push({ raidId: "42", domain: "kills" });
      evidence.storedKills.push(
        {
          raidId: "42",
          raidName: "The Dreamrift",
          killedAt: "2026-06-01T00:00:00.000Z"
        },
        {
          raidId: "43",
          raidName: "The Venomous Abyss",
          killedAt: "2026-09-01T00:00:00.000Z"
        }
      );
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = handlerFor({
        evidence,
        warcraftLogs: { getFirstKillReports, ...openGate },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      // Raid 43 is not terminal, so the scan must still reach its oldest kill.
      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({
          killScanFloor: "2026-09-01T00:00:00.000Z"
        })
      );
    });

    it("asks Raider.IO only for the tiers above the scan floor", async () => {
      // Break caught: #298. Every full run asked all seventeen historic tiers,
      // and discarded everything below the floor once it arrived.
      const evidence = store();
      evidence.stored.push({ raidId: "42", domain: "kills" });
      evidence.storedKills.push(
        {
          raidId: "42",
          raidName: "The Dreamrift",
          killedAt: "2026-06-01T00:00:00.000Z"
        },
        {
          raidId: "43",
          raidName: "The Venomous Abyss",
          killedAt: "2026-09-01T00:00:00.000Z"
        }
      );
      // Every settled tier already read: only the last pinned one is asked.
      evidence.raiderIoTierReads = async () =>
        raiderIoHistoricTierOrdinals.slice(0, -1);
      const getHistoricMythicKills = vi.fn(async () => ({
        kind: "evidence" as const,
        kills: []
      }));
      const handler = createApplicantEvidenceJobHandler({
        evidence,
        warcraftLogs: {
          getFirstKillReports: vi.fn(async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            kills: [],
            wipes: [],
            tierBests: [],
            troubledRaidIds: { parses: [], tierBests: [] }
          })),
          ...openGate
        },
        raiderio: { getHistoricMythicKills } as never,
        requestCap: 500,
        parseRequestCap: 24,
        capRetryMs: 1_800_000,
        transientRetryMs: 900_000,
        pointsReserve: 0,
        retryCostCeiling: 250,
        failureCooldownMs: 1_800_000,
        killSettleMs: 7 * 24 * 60 * 60 * 1000
      });

      await handler.execute(run.id);

      // Every pinned raid closed before 2026-09-01; only the tier current
      // raids ride along on is left.
      expect(getHistoricMythicKills).toHaveBeenCalledWith(
        key,
        expect.objectContaining({ tierOrdinals: [35] })
      );
    });

    it("asks every settled tier above the scan floor until it is marked read", async () => {
      // Break caught (#732 follow-up): a settled tier was never asked, so its
      // logged kills were never collected.
      const evidence = store();
      evidence.stored.push({ raidId: "42", domain: "kills" });
      evidence.storedKills.push(
        {
          raidId: "42",
          raidName: "The Dreamrift",
          killedAt: "2026-06-01T00:00:00.000Z"
        },
        {
          raidId: "43",
          raidName: "The Venomous Abyss",
          killedAt: "2026-09-01T00:00:00.000Z"
        }
      );
      const getHistoricMythicKills = vi.fn(async () => ({
        kind: "evidence" as const,
        kills: []
      }));
      const handler = createApplicantEvidenceJobHandler({
        evidence,
        warcraftLogs: {
          getFirstKillReports: vi.fn(async () => ({
            kind: "evidence" as const,
            parsedFightUrls: [],
            kills: [],
            wipes: [],
            tierBests: [],
            troubledRaidIds: { parses: [], tierBests: [] }
          })),
          ...openGate
        },
        raiderio: { getHistoricMythicKills } as never,
        requestCap: 500,
        parseRequestCap: 24,
        capRetryMs: 1_800_000,
        transientRetryMs: 900_000,
        pointsReserve: 0,
        retryCostCeiling: 250,
        failureCooldownMs: 1_800_000,
        killSettleMs: 7 * 24 * 60 * 60 * 1000
      });

      await handler.execute(run.id);

      // Every pinned raid closed before 2026-09-01, and none is marked read.
      expect(getHistoricMythicKills).toHaveBeenCalledWith(
        key,
        expect.objectContaining({ tierOrdinals: raiderIoHistoricTierOrdinals })
      );
    });

    it("resumes a capped history scan below its last proved page", async () => {
      // Break caught: #394. Starting another capped attempt at page one pays for
      // the same newest reports forever and never reaches the older history.
      const evidence = store();
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        // This is a test fixture for the persistence shape introduced by
        // #394. The assertion below is the consumer-visible contract.
        historyScanResumePage: 19,
        historyScanResumeBoundaryReportCode: "newest-proved-report"
      });
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = handlerFor({
        evidence,
        warcraftLogs: { getFirstKillReports, ...openGate },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({ historyScanStartPage: 19 })
      );
    });

    it("publishes the newer proved boundary from a capped continuation", async () => {
      // Break caught: a continuation that always re-publishes its original
      // boundary makes only the first capped chunk reachable.
      const evidence = store();
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        historyScanResumePage: 19,
        historyScanResumeBoundaryReportCode: "newest-proved-report"
      });
      const handler = handlerFor({
        evidence,
        warcraftLogs: {
          ...openGate,
          async getFirstKillReports() {
            return {
              kind: "evidence" as const,
              limitation: {
                kind: "limitation" as const,
                code: "request_cap" as const
              },
              historyScanResumePage: 37,
              historyScanResumeBoundaryReportCode: "proved-boundary-report",
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(evidence.published[0]?.result).toMatchObject({
        state: "partial",
        limitationCode: "request_cap",
        historyScanResumePage: 37,
        historyScanResumeBoundaryReportCode: "proved-boundary-report"
      });
      expect(evidence.staged.get(run.id)).toMatchObject({
        historyScanResumePage: 37,
        historyScanResumeBoundaryReportCode: "proved-boundary-report"
      });
    });

    it("retains a proved boundary when the next history page is unavailable", async () => {
      // Break caught: a failed continuation has learned nothing new, but it
      // must not erase the page boundary an earlier clean response proved.
      const evidence = store();
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        historyScanResumePage: 19,
        historyScanResumeBoundaryReportCode: "newest-proved-report"
      });
      const handler = handlerFor({
        evidence,
        warcraftLogs: {
          ...openGate,
          async getFirstKillReports() {
            return {
              kind: "limitation" as const,
              code: "unavailable" as const
            };
          }
        },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(evidence.published[0]?.result).toMatchObject({
        state: "partial",
        limitationCode: "unavailable",
        historyScanResumePage: 19
      });
    });

    it("clears a boundary after a clean scan can observe new reports", async () => {
      // Break caught: retaining a cursor after a complete scan would skip a
      // later report inserted above the old page boundary on every refresh.
      const evidence = store();
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        historyScanResumePage: 19,
        historyScanResumeBoundaryReportCode: "newest-proved-report"
      });
      const handler = handlerFor({
        evidence,
        warcraftLogs: {
          ...openGate,
          async getFirstKillReports() {
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(evidence.published[0]?.result).toMatchObject({
        state: "complete",
        historyScanResumePage: null
      });
    });

    describe("a light refresh and the history bookmark", () => {
      const lightHandler = (
        evidence: ReturnType<typeof store>,
        getFirstKillReports: WarcraftLogsGateway["getFirstKillReports"]
      ) =>
        handlerFor({
          evidence,
          warcraftLogs: { ...openGate, getFirstKillReports },
          pointsReserve: 0
        });
      const withBookmark = (evidence: ReturnType<typeof store>) => {
        evidence.storedEvidenceTiers = async () => ({
          kills: [],
          wipes: [],
          historyScanResumePage: 19,
          historyScanResumeBoundaryReportCode: "newest-proved-report"
        });
        return evidence;
      };
      const cappedAfterPageOne = () =>
        vi.fn(async () => ({
          kind: "evidence" as const,
          limitation: {
            kind: "limitation" as const,
            code: "request_cap" as const
          },
          historyScanResumePage: 2,
          historyScanResumeBoundaryReportCode: "page-one-last-report",
          parsedFightUrls: [],
          kills: [],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        }));
      const finished = () =>
        vi.fn(async () => ({
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        }));
      const light = { runId: run.id, mode: "light" as const };
      const context = {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      };

      it("carries a stored bookmark forward when its one page is capped", async () => {
        // Break caught: a light refresh reads one page and was publishing the
        // client's "resume at page 2" over the stored bookmark. The next full
        // run resumed from page 2, read to the end, and -- a resumed scan never
        // publishes complete (#437) -- was sent back to page one, so every
        // light refresh cost an active character one whole extra history scan.
        const evidence = withBookmark(store());
        const handler = lightHandler(evidence, cappedAfterPageOne());

        await handler.execute(light, context);

        expect(evidence.published[0]?.result).toMatchObject({
          state: "partial",
          limitationCode: "request_cap"
        });
        // Carried, not omitted: the bookmark lives on each run's own row and
        // is read from the newest, so leaving it out would clear it.
        expect(evidence.published[0]?.result).toMatchObject({
          historyScanResumePage: 19,
          historyScanResumeBoundaryReportCode: "newest-proved-report"
        });
      });

      it("creates no bookmark where none was stored", async () => {
        // Break caught: the same page-2 cursor, written for a character whose
        // last full run finished, turns its next full run into a resumed one.
        const evidence = store();
        const handler = lightHandler(evidence, cappedAfterPageOne());

        await handler.execute(light, context);

        expect(evidence.published[0]?.result).not.toHaveProperty(
          "historyScanResumePage"
        );
      });

      it("does not clear a stored bookmark when its one page ends the history", async () => {
        const evidence = withBookmark(store());
        const handler = lightHandler(evidence, finished());

        await handler.execute(light, context);

        expect(evidence.published[0]?.result).toMatchObject({
          historyScanResumePage: 19,
          historyScanResumeBoundaryReportCode: "newest-proved-report"
        });
      });

      it("carries a stored bookmark forward when its one page fails", async () => {
        const evidence = withBookmark(store());
        const handler = lightHandler(
          evidence,
          vi.fn(async () => ({
            kind: "limitation" as const,
            code: "unavailable" as const
          }))
        );

        await handler.execute(light, context);

        expect(evidence.published[0]?.result).toMatchObject({
          state: "partial",
          limitationCode: "unavailable"
        });
        expect(evidence.published[0]?.result).toMatchObject({
          historyScanResumePage: 19,
          historyScanResumeBoundaryReportCode: "newest-proved-report"
        });
      });

      it("reads the newest page rather than resuming from the bookmark", async () => {
        // Break caught: resuming spent a light refresh's single request probing
        // the bookmark's boundary page. It read no new raid night, and a probe
        // that proved the boundary left nothing unread below it, so the client
        // reset the bookmark to page one.
        const evidence = withBookmark(store());
        const getFirstKillReports = finished();
        const handler = lightHandler(evidence, getFirstKillReports);

        await handler.execute(light, context);

        const options = (getFirstKillReports.mock.calls[0] as unknown[])[1];
        expect(options).toMatchObject({ requestCap: 1 });
        expect(options).not.toHaveProperty("historyScanStartPage");
        expect(options).not.toHaveProperty(
          "historyScanResumeBoundaryReportCode"
        );
      });

      describe("with a former name", () => {
        const alias = {
          region: "eu",
          realm: "old-realm",
          name: "former"
        } as const;
        const storedAliasProgress = {
          key: alias,
          pendingParseFightUrls: [
            "https://www.warcraftlogs.com/reports/oldreport#fight=7"
          ],
          historyScanResumePage: 7,
          historyScanResumeBoundaryReportCode: "alias-proved-report",
          historyComplete: false,
          parseWorkOutstanding: true
        };
        // The alias's turn: an unchanged handler gives it the light run's
        // single request.
        const withAlias = (
          evidence: ReturnType<typeof store>,
          historicAliasProgress: NonNullable<
            Awaited<
              ReturnType<ApplicantEvidenceStore["storedEvidenceTiers"]>
            >["historicAliasProgress"]
          >
        ) => {
          evidence.historicAliases = async () => [alias];
          evidence.storedEvidenceTiers = async () => ({
            kills: [],
            wipes: [],
            historicAliasProgress,
            identityScanTurn: 1
          });
          return evidence;
        };

        it("creates no bookmark for a former name that had none", async () => {
          // Break caught: the alias's turn gave it the one request, and its
          // capped page-one scan published "resume at page 2". The next full
          // run resumed it, never published complete (#437), and a third run
          // read the former name's whole history again.
          const evidence = withAlias(store(), []);
          const getFirstKillReports = cappedAfterPageOne();
          const handler = lightHandler(evidence, getFirstKillReports);

          await handler.execute(light, context);

          expect(getFirstKillReports).not.toHaveBeenCalledWith(
            alias,
            expect.anything()
          );
          expect(evidence.published[0]?.result.historicAliasProgress).toEqual(
            []
          );
        });

        it("carries a former name's stored bookmark forward unchanged", async () => {
          const evidence = withAlias(store(), [storedAliasProgress]);
          const handler = lightHandler(evidence, cappedAfterPageOne());

          await handler.execute(light, context);

          // Carried, not omitted, exactly as the main identity's bookmark is.
          expect(evidence.published[0]?.result.historicAliasProgress).toEqual([
            storedAliasProgress
          ]);
        });

        it("leaves a former name's outstanding parse work as it was", async () => {
          // No bookmark, so an unchanged handler admits the alias with one
          // request and rewrites its progress from that capped page.
          const pendingOnly = {
            key: alias,
            pendingParseFightUrls: storedAliasProgress.pendingParseFightUrls,
            historyComplete: true,
            parseWorkOutstanding: true
          };
          const evidence = withAlias(store(), [pendingOnly]);
          const handler = lightHandler(evidence, cappedAfterPageOne());

          await handler.execute(light, context);

          expect(evidence.published[0]?.result.historicAliasProgress).toEqual([
            pendingOnly
          ]);
        });

        it("carries a former name's bookmark forward when its one page fails", async () => {
          const evidence = withAlias(store(), [storedAliasProgress]);
          const handler = lightHandler(
            evidence,
            vi.fn(async () => ({
              kind: "limitation" as const,
              code: "unavailable" as const
            }))
          );

          await handler.execute(light, context);

          expect(evidence.published[0]?.result).toMatchObject({
            state: "partial",
            limitationCode: "unavailable",
            historicAliasProgress: [storedAliasProgress]
          });
        });

        it("spends its one request on the newest page of the current name", async () => {
          const evidence = withAlias(store(), []);
          const getFirstKillReports = finished();
          const handler = lightHandler(evidence, getFirstKillReports);

          await handler.execute(light, context);

          expect(getFirstKillReports).toHaveBeenCalledTimes(1);
          expect(getFirstKillReports).toHaveBeenCalledWith(
            run.key,
            expect.objectContaining({ requestCap: 1 })
          );
          // The former name went unread, so the run cannot be complete: a
          // complete publish would drop the kills only that name holds.
          expect(evidence.published[0]?.result).toMatchObject({
            state: "partial",
            limitationCode: "request_cap"
          });
        });
      });
    });

    it("publishes timestamp omissions as completed history metadata", async () => {
      const evidence = store();
      const handler = terminalHandler(evidence, {
        kind: "evidence" as const,
        omittedInvalidTimestamp: true,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      });

      await handler.execute(run.id);

      expect(evidence.published[0]?.result).toMatchObject({
        state: "complete",
        limitationCode: null,
        omittedInvalidTimestamp: true
      });
      expect(evidence.staged.get(run.id)).toMatchObject({
        state: "complete",
        omittedInvalidTimestamp: true
      });
    });

    it("pages back to a stored wipe in a raid that was never killed in", async () => {
      // Break caught: #326. A complete publish keeps a stored wipe on the same
      // condition it keeps a stored kill -- the raid being terminal for kills
      // -- and raid 43 has no kill to settle, so it can never earn that mark.
      // A floor weighing kills alone stopped the scan above the wipe, and the
      // publish then dropped it.
      const evidence = store();
      evidence.stored.push({ raidId: "42", domain: "kills" });
      evidence.storedKills.push({
        raidId: "42",
        raidName: "The Dreamrift",
        killedAt: "2026-06-01T00:00:00.000Z"
      });
      evidence.storedWipes.push({
        raidId: "43",
        raidName: "Sporefall",
        attemptedAt: "2026-03-01T00:00:00.000Z"
      });
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = handlerFor({
        evidence,
        warcraftLogs: { getFirstKillReports, ...openGate },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({
          killScanFloor: "2026-03-01T00:00:00.000Z"
        })
      );
    });

    it("settles kills for a raid whose parses ran out of budget", async () => {
      // Break caught: #304. A veteran exhausts the parse budget on every run,
      // so every raid came back troubled, so nothing settled for kills, so the
      // scan floor never engaged and the whole history was re-scanned forever.
      // Parse trouble says nothing about whether the scan found every kill.
      const evidence = store();
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [
          {
            raidId: "42",
            raidName: "The Dreamrift",
            killedAt: "2026-06-01T00:00:00.000Z"
          }
        ] as unknown as never[],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: ["42"], tierBests: ["46"] },
        parseLimitation: {
          kind: "limitation" as const,
          code: "parse_request_cap" as const
        }
      }));
      const handler = handlerFor({
        evidence,
        warcraftLogs: { getFirstKillReports, ...openGate },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(evidence.marked).toEqual([{ raidId: "42", domain: "kills" }]);
    });

    it("pages the whole history when no tier is terminal for kills", async () => {
      const evidence = store();
      evidence.storedKills.push({
        raidId: "42",
        raidName: "The Dreamrift",
        killedAt: "2026-06-01T00:00:00.000Z"
      });
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = handlerFor({
        evidence,
        warcraftLogs: { getFirstKillReports, ...openGate },
        pointsReserve: 0
      });

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.not.objectContaining({ killScanFloor: expect.anything() })
      );
    });

    it("asks for hydrated fights only as far back as the settle threshold", async () => {
      const evidence = store();
      await terminalHandler(evidence, {
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }).execute(run.id);

      // Seven days before the run's own clock, so a fight killed this week is
      // re-read rather than treated as done.
      expect(evidence.settleCutoffs).toEqual([
        new Date("2026-09-11T12:00:00.000Z")
      ]);
    });

    it("persists an active WCL phase before its gateway call completes", async () => {
      // The request observer is the gateway boundary. Waiting for the whole
      // collection promise used to make a long report scan indistinguishable
      // from a queued run to readers.
      let finish!: () => void;
      const waiting = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const transitions: Array<{ id: string; state: string }> = [];
      const evidence = store();
      evidence.listPhases = async () =>
        [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ].map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async (_runId, phases) => {
        transitions.push(...phases.map(({ id, state }) => ({ id, state })));
      };
      const handler = terminalHandler(
        evidence,
        {
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        },
        {
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            await waiting;
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        }
      );

      const collecting = handler.execute(run.id);
      await vi.waitFor(() =>
        expect(transitions).toContainEqual({
          id: "warcraft_logs_history",
          state: "active"
        })
      );
      finish();
      await collecting;
    });

    it("skips parse-only prerequisites before activating fight parsing", async () => {
      const transitions: Array<{ id: string; state: string }> = [];
      const evidence = store();
      evidence.storedEvidenceTiers = async () => ({
        kills: [],
        wipes: [],
        lastCleanKillScanAt: "2026-09-18T11:00:00.000Z",
        parseWorkOutstanding: true,
        parseOnlyKills: []
      });
      evidence.listPhases = async () =>
        [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ].map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async (_runId, phases) => {
        transitions.push(...phases.map(({ id, state }) => ({ id, state })));
      };
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "fight_parses",
              limited: false,
              durationMs: 0
            });
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        }
      );
      await handler.execute(run.id);
      expect(transitions).toEqual(
        expect.arrayContaining([
          { id: "warcraft_logs_history", state: "skipped" },
          { id: "warcraft_logs_tier_bests", state: "skipped" },
          { id: "warcraft_logs_fight_parses", state: "active" }
        ])
      );
      expect(evidence.published).toHaveLength(1);
    });

    it("publishes a normal scan followed by fight parsing without tier bests", async () => {
      const transitions: Array<{ id: string; state: string }> = [];
      const evidence = store();
      evidence.listPhases = async () =>
        [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ].map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async (_runId, phases) => {
        transitions.push(...phases.map(({ id, state }) => ({ id, state })));
      };
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "fight_parses",
              limited: false,
              durationMs: 0
            });
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        }
      );
      await handler.execute(run.id);
      expect(transitions).toEqual(
        expect.arrayContaining([
          { id: "warcraft_logs_tier_bests", state: "skipped" },
          { id: "warcraft_logs_fight_parses", state: "completed" }
        ])
      );
      expect(evidence.published).toHaveLength(1);
    });

    it("publishes collected evidence when phase persistence fails", async () => {
      const evidence = store();
      evidence.listPhases = async () =>
        [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ].map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async () => {
        throw new Error("progress unavailable");
      };
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "fight_parses",
              limited: false,
              durationMs: 0
            });
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        }
      );
      await handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 1,
        signal: new AbortController().signal
      });
      expect(evidence.published).toHaveLength(1);
      expect(evidence.published[0]?.result).toMatchObject({
        state: "complete",
        limitationCode: null
      });
    });

    it("settles a failed collection after an earlier phase write fails", async () => {
      const evidence = store();
      evidence.listPhases = async () =>
        [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ].map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async () => {
        throw new Error("progress unavailable");
      };
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "fight_parses",
              limited: false,
              durationMs: 0
            });
            throw new Error("gateway failed");
          }
        }
      );
      await handler.execute(run.id, {
        attempt: 1,
        maxAttempts: 1,
        signal: new AbortController().signal
      });
      expect(evidence.published).toHaveLength(1);
      expect(evidence.published[0]?.result).toMatchObject({
        state: "partial",
        limitationCode: "collection_failed"
      });
    });

    it("keeps a tier-best limitation on that phase after later parse requests", async () => {
      const phases = [
        "warcraft_logs_identity_resolution",
        "warcraft_logs_history",
        "warcraft_logs_tier_bests",
        "warcraft_logs_fight_parses",
        "warcraft_logs_ranking_identities",
        "raiderio_rankings",
        "raiderio_logged_encounters",
        "blizzard_achievements",
        "publication"
      ].map((id, ordinal): EvidenceRunPhase => ({
        id,
        ordinal,
        state: "pending",
        startedAt: null,
        completedAt: null,
        limitationCode: null
      }));
      const evidence = store();
      evidence.listPhases = async () => phases;
      const tierTransitions: string[] = [];
      evidence.recordPhaseTransitions = async (_runId, updates) => {
        for (const update of updates) {
          if (update.id === "warcraft_logs_tier_bests")
            tierTransitions.push(update.state);
          const phase = phases.find((item) => item.id === update.id)!;
          Object.assign(phase, update);
        }
      };
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports: async (_key, options) => {
            options.onRequest?.({
              query: "history_scan",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "zone_rankings",
              limited: false,
              durationMs: 0
            });
            options.onLimitation?.("zone_rankings", "parse_request_cap");
            options.onRequest?.({
              query: "zone_rankings",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "fight_parses",
              limited: false,
              durationMs: 0
            });
            options.onRequest?.({
              query: "ranking_identities",
              limited: false,
              durationMs: 0
            });
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              parseLimitation: {
                kind: "limitation" as const,
                code: "parse_request_cap" as const
              },
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        }
      );
      await handler.execute(run.id);
      expect(
        phases.find((phase) => phase.id === "warcraft_logs_tier_bests")
      ).toMatchObject({
        state: "limited",
        limitationCode: "parse_request_cap"
      });
      expect(
        phases.find((phase) => phase.id === "warcraft_logs_ranking_identities")
      ).toMatchObject({ state: "completed", limitationCode: null });
      expect(tierTransitions).toEqual(["active", "limited"]);
    });

    it("keeps a history page's actor follow-up in the history phase", async () => {
      // Break caught (#712): any request class the phase map did not name fell
      // through to ranking identities, so every page's `ReportActors`
      // follow-up flipped a scanning run out of its history phase.
      const phases = [
        "warcraft_logs_identity_resolution",
        "warcraft_logs_history",
        "warcraft_logs_tier_bests",
        "warcraft_logs_fight_parses",
        "warcraft_logs_ranking_identities",
        "raiderio_rankings",
        "raiderio_logged_encounters",
        "blizzard_achievements",
        "publication"
      ].map((id, ordinal): EvidenceRunPhase => ({
        id,
        ordinal,
        state: "pending",
        startedAt: null,
        completedAt: null,
        limitationCode: null
      }));
      const evidence = store();
      evidence.listPhases = async () => phases;
      const transitions: Array<{ id: string; state: string }> = [];
      evidence.recordPhaseTransitions = async (_runId, updates) => {
        for (const update of updates) {
          transitions.push({ id: update.id, state: update.state });
          Object.assign(
            phases.find((item) => item.id === update.id)!,
            update
          );
        }
      };
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports: async (_key, options) => {
            for (const query of [
              "history_scan",
              "history_actors",
              "history_scan",
              "history_actors"
            ] as const) {
              options.onRequest?.({ query, limited: false, durationMs: 0 });
            }
            return {
              kind: "evidence" as const,
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        }
      );

      await handler.execute(run.id);

      expect(
        transitions.filter(({ id }) => id === "warcraft_logs_history")
      ).toEqual([
        { id: "warcraft_logs_history", state: "active" },
        { id: "warcraft_logs_history", state: "completed" }
      ]);
      expect(transitions).not.toContainEqual({
        id: "warcraft_logs_ranking_identities",
        state: "active"
      });
    });

    it.each([
      { name: "completed", persistedIdentityState: "completed" as const },
      { name: "limited", persistedIdentityState: "limited" as const }
    ])(
      "restores persisted $name phase state across retries of the same run",
      async ({ persistedIdentityState }) => {
        const evidence = store();
        const phaseIds = [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ];
        const persistedPhases: EvidenceRunPhase[] = phaseIds.map(
          (id, ordinal) => ({
            id,
            ordinal,
            state: "pending",
            startedAt: null,
            completedAt: null,
            limitationCode: null
          })
        );
        evidence.listPhases = async () => persistedPhases;
        evidence.recordPhaseTransitions = async (_runId, phases) => {
          for (const transition of phases) {
            const persisted = persistedPhases.find(
              (phase) => phase.id === transition.id
            );
            if (!persisted)
              throw new Error("character_evidence_phase_not_found");
            const legal =
              persisted.state === transition.state ||
              (persisted.state === "pending" &&
                (transition.state === "active" ||
                  transition.state === "skipped")) ||
              (persisted.state === "limited" &&
                transition.state === "active") ||
              (persisted.state === "active" &&
                ["completed", "limited", "failed", "cancelled"].includes(
                  transition.state
                ));
            if (!legal)
              throw new Error(
                `character_evidence_phase_not_found:${transition.id}:${persisted.state}->${transition.state}`
              );
            Object.assign(persisted, transition);
          }
        };

        let collectionAttempts = 0;
        let identityAttempts = 0;
        let currentTime = new Date("2026-09-18T12:00:00.000Z");
        const handler = handlerFor({
          evidence,
          warcraftLogs: {
            ...openGate,
            async resolveCharacter() {
              identityAttempts += 1;
              if (
                identityAttempts === 1 &&
                persistedIdentityState === "limited"
              ) {
                return {
                  kind: "limitation" as const,
                  code: "not_found" as const
                };
              }
              return {
                kind: "identity" as const,
                key,
                displayName: "Rinn",
                characterId: 40989140
              };
            },
            async getFirstKillReports(_key, options) {
              collectionAttempts += 1;
              options.onRequest?.({
                query: "history_scan",
                limited: false,
                durationMs: 0
              });
              if (collectionAttempts === 1) {
                throw Object.assign(new Error("socket reset"), {
                  code: "ECONNRESET"
                });
              }
              return {
                kind: "evidence" as const,
                parsedFightUrls: [],
                kills: [],
                wipes: [],
                tierBests: [],
                troubledRaidIds: { parses: [], tierBests: [] }
              };
            }
          },
          pointsReserve: 0,
          now: () => new Date(currentTime)
        });

        const context = (attempt: number) => ({
          attempt,
          maxAttempts: 5,
          signal: new AbortController().signal
        });
        await expect(handler.execute(run.id, context(1))).rejects.toMatchObject(
          {
            code: "ECONNRESET"
          }
        );
        expect(persistedPhases).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "warcraft_logs_identity_resolution",
              state: persistedIdentityState
            }),
            expect.objectContaining({
              id: "warcraft_logs_history",
              state: "active"
            })
          ])
        );
        if (persistedIdentityState === "limited") {
          expect(
            persistedPhases.find(
              (phase) => phase.id === "warcraft_logs_identity_resolution"
            )?.limitationCode
          ).toBe("not_found");
        }
        const firstIdentityCompletion = persistedPhases.find(
          (phase) => phase.id === "warcraft_logs_identity_resolution"
        )?.completedAt;
        currentTime = new Date("2026-09-18T12:01:00.000Z");
        await handler.execute(run.id, context(2));

        expect(collectionAttempts).toBe(2);
        expect(persistedPhases).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "warcraft_logs_identity_resolution",
              state: "completed"
            }),
            expect.objectContaining({
              id: "warcraft_logs_history",
              state: "completed"
            })
          ])
        );
        if (persistedIdentityState === "limited") {
          const recoveredIdentity = persistedPhases.find(
            (phase) => phase.id === "warcraft_logs_identity_resolution"
          );
          expect(recoveredIdentity?.startedAt).toEqual(
            new Date("2026-09-18T12:00:00.000Z")
          );
          expect(recoveredIdentity?.completedAt).toEqual(currentTime);
          expect(recoveredIdentity?.limitationCode).toBeNull();
          expect(recoveredIdentity?.completedAt).not.toEqual(
            firstIdentityCompletion
          );
        }
        expect(evidence.published).toHaveLength(1);
      }
    );

    it("deduplicates Raider.IO ranking requests and persists matched historic ranks", async () => {
      const evidence = store();
      const firstKill = {
        ...concludedKill,
        raidName: "The Venomous Abyss",
        bossName: "Sszorak",
        killedAt: "2026-09-12T20:00:00.000Z",
        guild: { name: "Guild", region: "eu", realm: "Silvermoon" }
      };
      const secondKill = {
        ...firstKill,
        killedAt: "2026-09-13T20:00:00.000Z",
        fightUrl: "https://www.warcraftlogs.com/reports/abc#fight=2"
      };
      const getMythicBossRankings = vi.fn(async () => ({
        kind: "rankings" as const,
        rows: [
          {
            bossSlug: "sszorak",
            rank: 3,
            guildName: "Guild",
            guildRealm: "Silvermoon",
            guildRegion: "eu",
            firstDefeated: firstKill.killedAt
          },
          {
            bossSlug: "sszorak",
            rank: 4,
            guildName: "Guild",
            guildRealm: "Silvermoon",
            guildRegion: "eu",
            firstDefeated: secondKill.killedAt
          }
        ]
      }));
      const handler = terminalHandler(
        evidence,
        {
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [firstKill, secondKill],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        },
        {},
        { raiderio: { getMythicBossRankings } }
      );

      await handler.execute(run.id);

      expect(getMythicBossRankings).toHaveBeenCalledTimes(1);
      expect(
        evidence.published[0]?.result.kills.map(
          (kill) => kill.historicWorldRank
        )
      ).toEqual([3, 4]);
      expect(
        evidence.published[0]?.result.kills.every(
          (kill) => kill.historicRankCheckedAt !== undefined
        )
      ).toBe(true);
    });

    it("counts what Raider.IO and Blizzard cost the run on its cost row", async () => {
      // Break caught: the cost row counted Warcraft Logs alone, so whether
      // retaining Raider.IO or Blizzard evidence would save anything could
      // not be measured (#298). Each provider reports its own physical
      // requests, which a cache hit or a guild query's second call would
      // otherwise hide.
      const evidence = store();
      const handler = terminalHandler(
        evidence,
        {
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [
            {
              ...concludedKill,
              raidName: "The Venomous Abyss",
              bossName: "Sszorak",
              guild: { name: "Guild", region: "eu", realm: "Silvermoon" }
            }
          ],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        },
        {},
        {
          raiderio: {
            getHistoricMythicKills: vi.fn(async (_key, options) => {
              options.onPhysicalRequest?.();
              options.onPhysicalRequest?.();
              options.onPhysicalRequest?.();
              return { kind: "evidence" as const, kills: [] };
            }),
            getMythicBossRankings: vi.fn(
              async (_request, _signal, onPhysicalRequest) => {
                onPhysicalRequest?.();
                onPhysicalRequest?.();
                return { kind: "rankings" as const, rows: [] };
              }
            )
          },
          blizzard: {
            getCompletedAchievements: vi.fn(
              async (_key, _signal, onProfileRequest) => {
                await onProfileRequest?.();
                return [];
              }
            )
          }
        }
      );

      await handler.execute(run.id);

      expect(evidence.costs).toEqual([
        expect.objectContaining({
          requests: expect.objectContaining({
            raiderIoHistoric: 3,
            raiderIoRankings: 2,
            blizzardAchievements: 1
          })
        })
      ]);
    });

    it("records a successful Raider.IO no-match answer without inventing a rank", async () => {
      const evidence = store();
      const handler = terminalHandler(
        evidence,
        {
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [
            {
              ...concludedKill,
              raidName: "The Venomous Abyss",
              bossName: "Sszorak",
              guild: { name: "Guild", region: "eu", realm: "Silvermoon" }
            }
          ],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        },
        {},
        {
          raiderio: {
            getMythicBossRankings: vi.fn(async () => ({
              kind: "rankings" as const,
              rows: []
            }))
          }
        }
      );
      await handler.execute(run.id);
      expect(evidence.published[0]?.result.kills[0]).toMatchObject({
        historicWorldRank: null,
        historicRankCheckedAt: expect.any(String)
      });
    });

    describe("Raider.IO rank lookups", () => {
      const rankedKill = (guildName: string, fight: number) => ({
        ...concludedKill,
        raidName: "The Venomous Abyss",
        bossName: "Sszorak",
        killedAt: "2026-09-12T20:00:00.000Z",
        fightUrl: `https://www.warcraftlogs.com/reports/abc#fight=${fight}`,
        guild: { name: guildName, region: "eu", realm: "Silvermoon" }
      });
      const response = (
        kills: ReadonlyArray<ReturnType<typeof rankedKill>>
      ) => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills,
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      });

      function trackRankPhase(evidence: ReturnType<typeof store>) {
        const phases = fullEvidencePhasePlan().map(
          (id, ordinal): EvidenceRunPhase => ({
            id,
            ordinal,
            state: "pending",
            startedAt: null,
            completedAt: null,
            limitationCode: null
          })
        );
        evidence.listPhases = async () => phases;
        evidence.recordPhaseTransitions = async (_id, updates) => {
          for (const update of updates)
            Object.assign(
              phases.find((phase) => phase.id === update.id)!,
              update
            );
        };
        return phases;
      }

      it.each([
        {
          name: "confirmed guild",
          result: {
            kind: "limitation",
            code: "not_found",
            guildNotFound: true
          },
          state: "completed",
          checked: true
        },
        {
          name: "bare404",
          result: {
            kind: "limitation",
            code: "unavailable",
            failureCode: "http_4xx"
          },
          state: "limited",
          checked: false
        },
        {
          name: "unmarked not_found",
          result: { kind: "limitation", code: "not_found" },
          state: "limited",
          checked: false
        }
      ] as const)(
        "settles only the $name answer",
        async ({ result, state, checked }) => {
          const evidence = store();
          const phases = trackRankPhase(evidence);
          const getMythicBossRankings = vi.fn(async () => result);
          const kill = rankedKill("Unknown", 1);
          await terminalHandler(
            evidence,
            response([kill]),
            {},
            { raiderio: { getMythicBossRankings } }
          ).execute(run.id);
          const published = evidence.published[0]?.result.kills[0];
          expect(
            phases.find((phase) => phase.id === "raiderio_rankings")?.state
          ).toBe(state);
          if (checked)
            expect(published).toMatchObject({
              historicWorldRank: null,
              historicRankCheckedAt: "2026-09-18T12:00:00.000Z"
            });
          else {
            expect(published?.historicRankCheckedAt).toBeUndefined();
            await terminalHandler(
              store(),
              response([kill]),
              {},
              { raiderio: { getMythicBossRankings } }
            ).execute(run.id);
            expect(getMythicBossRankings).toHaveBeenCalledTimes(2);
          }
        }
      );

      it("counts each failed rank lookup by class on the run cost (#892)", async () => {
        const evidence = store();
        trackRankPhase(evidence);
        const getMythicBossRankings = vi.fn(
          async (request: { guild?: { name: string } }) =>
            request.guild?.name === "Gone"
              ? {
                  kind: "limitation" as const,
                  code: "not_found" as const,
                  guildNotFound: true as const,
                  failureCode: "not_found" as const
                }
              : request.guild?.name === "Down"
                ? {
                    kind: "limitation" as const,
                    code: "unavailable" as const,
                    failureCode: "http_5xx" as const
                  }
                : { kind: "rankings" as const, rows: [] }
        );
        await terminalHandler(
          evidence,
          response([
            rankedKill("Gone", 1),
            rankedKill("Down", 2),
            rankedKill("Fine", 3)
          ]),
          {},
          { raiderio: { getMythicBossRankings } }
        ).execute(run.id);
        expect(getMythicBossRankings).toHaveBeenCalledTimes(3);
        expect(evidence.costs.at(-1)?.raiderIoRankingsFailures).toEqual({
          total: 2,
          notFound: 1,
          http4xx: 0,
          http5xx: 1,
          timeout: 0,
          network: 0,
          schema: 0,
          throttled: 0,
          private: 0,
          thrown: 0
        });
      });

      it("counts a thrown rank lookup as thrown, and a clean run as zero (#892)", async () => {
        const thrown = store();
        trackRankPhase(thrown);
        await terminalHandler(
          thrown,
          response([rankedKill("Broken", 1)]),
          {},
          {
            raiderio: {
              getMythicBossRankings: vi.fn(async () => {
                throw new Error("https://raider.io/PRIVATE_GUILD PRIVATE_BODY");
              })
            }
          }
        ).execute(run.id);
        expect(thrown.costs.at(-1)?.raiderIoRankingsFailures).toMatchObject({
          total: 1,
          thrown: 1,
          network: 0
        });
        expect(JSON.stringify(thrown.costs)).not.toMatch(/PRIVATE_/);

        // A run that reached the phase with nothing to look up measured zero
        // failures; one with no Raider.IO client counted nothing (null).
        const clean = store();
        await terminalHandler(
          clean,
          response([]),
          {},
          { raiderio: { getMythicBossRankings: vi.fn() } }
        ).execute(run.id);
        expect(clean.costs.at(-1)?.raiderIoRankingsFailures).toMatchObject({
          total: 0
        });
      });

      it("publishes complete evidence when the Raider.IO ranking cap limits its phase", async () => {
        // Accepted exception for #846: ranking coverage is a bounded
        // enrichment phase. Its cap stays on the phase ledger and does not
        // make the evidence publication partial, so fingerprint admission
        // treats this complete full run as reusable.
        const evidence = store();
        const phases = trackRankPhase(evidence);
        const kills = Array.from({ length: 51 }, (_, index) =>
          rankedKill(`Guild ${index}`, index + 1)
        );
        const getMythicBossRankings = vi.fn(async () => ({
          kind: "rankings" as const,
          rows: []
        }));

        await terminalHandler(
          evidence,
          response(kills),
          {},
          { raiderio: { getMythicBossRankings } }
        ).execute(run.id);

        expect(getMythicBossRankings).toHaveBeenCalledTimes(50);
        expect(
          phases.find((phase) => phase.id === "raiderio_rankings")
        ).toMatchObject({ state: "limited", limitationCode: "request_cap" });
        expect(evidence.published[0]?.result.state).toBe("complete");
      });

      it.each([
        ["2026-09-18T12:00:00.000Z", false],
        ["2026-09-11T12:00:00.001Z", false],
        ["2026-09-11T12:00:00.000Z", true],
        ["invalid", true],
        [null, true],
        ["2026-09-18T12:00:00.001Z", true]
      ] as const)(
        "rechecks stored null timestamp %s only when due",
        async (checkedAt, due) => {
          const evidence = store();
          const phases = trackRankPhase(evidence);
          const kill = rankedKill("Unknown", 1);
          evidence.storedEvidenceTiers = async () => ({
            kills: [],
            wipes: [],
            parseOnlyKills: [
              {
                ...kill,
                historicWorldRank: null,
                historicRankCheckedAt: checkedAt
              }
            ] as never
          });
          const getMythicBossRankings = vi.fn(async () => ({
            kind: "rankings" as const,
            rows: [
              {
                rank: 7,
                guildName: "Unknown",
                guildRealm: "silvermoon",
                guildRegion: "eu",
                firstDefeated: "2026-09-12T20:00:00.000Z"
              }
            ]
          }));
          await terminalHandler(
            evidence,
            response([kill]),
            {},
            { raiderio: { getMythicBossRankings } }
          ).execute(run.id);
          expect(getMythicBossRankings).toHaveBeenCalledTimes(due ? 1 : 0);
          const published = evidence.published[0]?.result.kills[0];
          if (due)
            expect(published).toMatchObject({
              historicWorldRank: 7,
              historicRankCheckedAt: "2026-09-18T12:00:00.000Z"
            });
          else {
            expect(published?.historicRankCheckedAt).toBeUndefined();
            expect(
              phases.find((phase) => phase.id === "raiderio_rankings")?.state
            ).toBe("skipped");
          }
        }
      );

      it("does not ask again for a rank a published run already holds", async () => {
        // Break caught: every full run re-asked Raider.IO for up to 50 ranks,
        // although publishing keeps a stored rank whatever the lookup says.
        const evidence = store();
        const ranked = rankedKill("Ranked", 1);
        const unranked = rankedKill("Unranked", 2);
        evidence.storedEvidenceTiers = async () => ({
          kills: [],
          wipes: [],
          // A stored no-match is null, and is worth asking about again.
          parseOnlyKills: [
            { ...ranked, historicWorldRank: 7 },
            { ...unranked, historicWorldRank: null }
          ] as never
        });
        const getMythicBossRankings = vi.fn(async () => ({
          kind: "rankings" as const,
          rows: []
        }));
        const handler = terminalHandler(
          evidence,
          response([ranked, unranked]),
          {},
          { raiderio: { getMythicBossRankings } }
        );

        await handler.execute(run.id);

        expect(getMythicBossRankings).toHaveBeenCalledTimes(1);
        expect(getMythicBossRankings).toHaveBeenCalledWith(
          expect.objectContaining({
            guild: expect.objectContaining({ name: "Unranked" })
          }),
          expect.anything(),
          expect.any(Function)
        );
        const published = evidence.published[0]?.result.kills ?? [];
        // Left unset, so publishing carries the stored rank forward.
        expect(published[0]?.historicWorldRank).toBeUndefined();
        expect(published[1]).toMatchObject({ historicWorldRank: null });
      });

      it("starts the next lookup as soon as any lookup finishes", async () => {
        // Break caught: lookups ran in batches of four, each waiting for its
        // slowest call before the next batch could start.
        const evidence = store();
        const guilds = ["A", "B", "C", "D", "E"];
        const answers = new Map<string, () => void>();
        const started: string[] = [];
        const getMythicBossRankings = vi.fn(
          async (request: { guild?: { name: string } }) => {
            const name = request.guild!.name;
            started.push(name);
            await new Promise<void>((resolve) => answers.set(name, resolve));
            return { kind: "rankings" as const, rows: [] };
          }
        );
        const handler = terminalHandler(
          evidence,
          response(guilds.map((guild, index) => rankedKill(guild, index + 1))),
          {},
          { raiderio: { getMythicBossRankings } }
        );

        const execution = handler.execute(run.id);
        await vi.waitFor(() => expect(started).toEqual(["A", "B", "C", "D"]));
        answers.get("A")!();
        await vi.waitFor(() => expect(started).toContain("E"));
        for (const guild of ["B", "C", "D", "E"]) answers.get(guild)!();
        await execution;

        expect(evidence.published).toHaveLength(1);
      });

      it("sends no queued lookup once a lookup has thrown", async () => {
        // Break caught: the pool kept working through its queue after the
        // phase had already been marked unavailable.
        const evidence = store();
        const getMythicBossRankings = vi.fn(async () => {
          throw new Error("raiderio_down");
        });
        const handler = terminalHandler(
          evidence,
          response(
            ["A", "B", "C", "D", "E", "F"].map((guild, index) =>
              rankedKill(guild, index + 1)
            )
          ),
          {},
          { raiderio: { getMythicBossRankings } }
        );

        await handler.execute(run.id);

        expect(getMythicBossRankings).toHaveBeenCalledTimes(4);
        expect(evidence.published).toHaveLength(1);
      });
    });

    it("remembers the resolved Warcraft Logs ID and reads the character by it", async () => {
      // Break caught: the stable ID was resolved every run and thrown away, so
      // nothing downstream could tell a renamed character from a new one.
      const evidence = store();
      const recorded: Array<{ key: unknown; characterId: number; at: Date }> =
        [];
      evidence.recordWarcraftLogsCharacterId = async (
        recordedKey,
        characterId,
        at
      ) => {
        recorded.push({ key: recordedKey, characterId, at });
      };
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports,
          resolveCharacter: vi.fn(async () => ({
            kind: "identity" as const,
            key,
            displayName: "Rinn",
            characterId: 40989140
          }))
        }
      );

      await handler.execute(run.id);

      expect(recorded).toEqual([
        { key, characterId: 40989140, at: expect.any(Date) }
      ]);
      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({ characterId: 40989140 })
      );
    });

    it("reads by name, but remembers both keys, when Warcraft Logs answers a key with another", async () => {
      // Break caught: the ID of whatever the name now resolves to would be
      // read while report actors are still matched against the run's key.
      // It is still recorded under both keys: a former name that Warcraft Logs
      // answers with the current one is exactly the rename that makes the two
      // one dossier identity (#423), and skipping the write left that link
      // unrecorded.
      const evidence = store();
      const recordWarcraftLogsCharacterId = vi.fn(async () => undefined);
      evidence.recordWarcraftLogsCharacterId = recordWarcraftLogsCharacterId;
      const answered = { ...key, realm: "argent-dawn" };
      const getFirstKillReports = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));
      const handler = terminalHandler(
        evidence,
        {},
        {
          getFirstKillReports,
          resolveCharacter: vi.fn(async () => ({
            kind: "identity" as const,
            key: answered,
            displayName: "Rinn",
            characterId: 40989140
          }))
        }
      );

      await handler.execute(run.id);

      expect(recordWarcraftLogsCharacterId.mock.calls).toEqual([
        [key, 40989140, expect.any(Date)],
        [answered, 40989140, expect.any(Date)]
      ]);
      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.not.objectContaining({ characterId: expect.anything() })
      );
    });

    it("still collects evidence when the ID cannot be remembered", async () => {
      // Break caught: a failed bookkeeping write would cost the whole run.
      const evidence = store();
      evidence.recordWarcraftLogsCharacterId = async () => {
        throw new Error("database_unavailable");
      };
      const handler = terminalHandler(
        evidence,
        {
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        },
        {
          resolveCharacter: vi.fn(async () => ({
            kind: "identity" as const,
            key,
            displayName: "Rinn",
            characterId: 40989140
          }))
        }
      );

      await handler.execute(run.id);

      expect(evidence.published).toHaveLength(1);
    });

    it("resolves the Warcraft Logs identity as its own persisted phase", async () => {
      const evidence = store();
      const transitions: Array<{ id: string; state: string }> = [];
      evidence.listPhases = async () =>
        [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ].map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async (_runId, phases) => {
        transitions.push(...phases.map(({ id, state }) => ({ id, state })));
      };
      const resolveCharacter = vi.fn(async () => ({
        kind: "identity" as const,
        key,
        displayName: "Rinn-Silvermoon",
        characterId: 40989140
      }));
      const handler = terminalHandler(
        evidence,
        {
          kind: "evidence" as const,
          parsedFightUrls: [],
          kills: [],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] }
        },
        { resolveCharacter }
      );

      await handler.execute(run.id);

      expect(resolveCharacter).toHaveBeenCalledWith(key, expect.anything());
      expect(transitions).toEqual(
        expect.arrayContaining([
          { id: "warcraft_logs_identity_resolution", state: "active" },
          { id: "warcraft_logs_identity_resolution", state: "completed" }
        ])
      );
    });

    describe("taking the identity from the admission read (#712)", () => {
      const identity = {
        kind: "identity" as const,
        key,
        displayName: "Rinn",
        characterId: 40989140
      };
      const opening = {
        kind: "rate_limit" as const,
        limitPerHour: 18_000,
        pointsSpentThisHour: 1_000.25,
        pointsResetInSeconds: 949
      };
      const emptyEvidence = vi.fn(async () => ({
        kind: "evidence" as const,
        parsedFightUrls: [],
        kills: [],
        wipes: [],
        tierBests: [],
        troubledRaidIds: { parses: [], tierBests: [] }
      }));

      it("asks for the character once, in the read that admits the run", async () => {
        // Break caught: resolving again after admission spends the point the
        // combined read exists to save, on every run.
        const infos: Array<Record<string, unknown>> = [];
        const getRateLimitWithIdentity = vi.fn(async () => ({
          rateLimit: opening,
          identity
        }));
        const getRateLimit = vi.fn(async () => ({
          ...opening,
          pointsSpentThisHour: 1_950.75
        }));
        const resolveCharacter = vi.fn(async () => identity);
        const getFirstKillReports = emptyEvidence;
        const handler = handlerFor({
          evidence: store(),
          warcraftLogs: {
            getFirstKillReports,
            getRateLimit,
            getRateLimitWithIdentity,
            resolveCharacter
          },
          pointsReserve: 0,
          logger: recordingLogger((value) => infos.push(value))
        });

        await handler.execute(run.id);

        expect(getRateLimitWithIdentity).toHaveBeenCalledOnce();
        expect(getRateLimitWithIdentity).toHaveBeenCalledWith(
          key,
          expect.anything()
        );
        expect(resolveCharacter).not.toHaveBeenCalled();
        // Only the closing sample reads the allowance on its own.
        expect(getRateLimit).toHaveBeenCalledOnce();
        expect(getFirstKillReports).toHaveBeenCalledWith(
          key,
          expect.objectContaining({ characterId: 40989140 })
        );
        expect(infos.at(-1)).toMatchObject({
          pointsRemainingBefore: 16_999.75,
          pointsSpentByRun: 950.5
        });
      });

      it("resolves the character itself when the admission read left it unasked", async () => {
        // Break caught: a refused combined document leaves the identity
        // unanswered, and taking that for "no identity" would read the run
        // by name for good, never recording its stable ID.
        const resolveCharacter = vi.fn(async () => identity);
        const getFirstKillReports = emptyEvidence;
        const handler = handlerFor({
          evidence: store(),
          warcraftLogs: {
            getFirstKillReports,
            ...openGate,
            getRateLimitWithIdentity: vi.fn(async () => ({
              rateLimit: opening,
              identity: null
            })),
            resolveCharacter
          },
          pointsReserve: 0
        });

        await handler.execute(run.id);

        expect(resolveCharacter).toHaveBeenCalledOnce();
        expect(getFirstKillReports).toHaveBeenCalledWith(
          key,
          expect.objectContaining({ characterId: 40989140 })
        );
      });

      it("takes a private answer from the admission read as the identity's answer", async () => {
        // Break caught: asking again for a character the admission read
        // already found private spends a third point to hear the same thing.
        const resolveCharacter = vi.fn(async () => identity);
        const getFirstKillReports = emptyEvidence;
        const handler = handlerFor({
          evidence: store(),
          warcraftLogs: {
            getFirstKillReports,
            ...openGate,
            getRateLimitWithIdentity: vi.fn(async () => ({
              rateLimit: opening,
              identity: {
                kind: "limitation" as const,
                code: "private" as const
              }
            })),
            resolveCharacter
          },
          pointsReserve: 0
        });

        await handler.execute(run.id);

        expect(resolveCharacter).not.toHaveBeenCalled();
        expect(getFirstKillReports).toHaveBeenCalledWith(
          key,
          expect.not.objectContaining({ characterId: expect.anything() })
        );
      });

      it.each([
        [
          "the limitation it met",
          async () => ({
            kind: "limitation" as const,
            code: "rate_limited" as const,
            retryAfterMs: 5_000
          }),
          {
            kind: "limitation",
            code: "rate_limited",
            retryAfterMs: 5_000
          }
        ],
        [
          "a thrown failure as an outage",
          async () => {
            throw new Error("network");
          },
          { kind: "limitation", code: "unavailable" }
        ]
      ])(
        "says why there is no ID: %s",
        async (_label, resolveCharacter, characterIdLimitation) => {
          // Break caught: without the reason, a kill credited through a
          // former name is recorded as read on a run that could not pair its
          // parses, and is never asked about again (#784).
          const getFirstKillReports = emptyEvidence;
          const handler = handlerFor({
            evidence: store(),
            warcraftLogs: {
              getFirstKillReports,
              ...openGate,
              resolveCharacter
            },
            pointsReserve: 0
          });

          await handler.execute(run.id);

          expect(getFirstKillReports).toHaveBeenLastCalledWith(
            key,
            expect.objectContaining({ characterIdLimitation })
          );
        }
      );

      it("still refuses a run the combined read finds over budget", async () => {
        // Break caught: reading the allowance through the combined document
        // must not bypass the admission gate it feeds.
        const getFirstKillReports = emptyEvidence;
        getFirstKillReports.mockClear();
        const handler = handlerFor({
          evidence: store(),
          warcraftLogs: {
            getFirstKillReports,
            ...openGate,
            getRateLimitWithIdentity: vi.fn(async () => ({
              rateLimit: { ...opening, pointsSpentThisHour: 17_500.5 },
              identity
            }))
          }
        });

        await expect(
          handler.execute(run.id, {
            attempt: 1,
            maxAttempts: 5,
            signal: new AbortController().signal
          })
        ).rejects.toMatchObject({ retryable: true, retryAfterMs: 949_000 });
        expect(getFirstKillReports).not.toHaveBeenCalled();
      });
    });
  });

  describe("Raider.IO-logged first kills (#732)", () => {
    // Synthetic identities throughout: this repository is public.
    const killGuild = {
      name: "Fixture Guild Alfa",
      realm: "twisting-nether",
      region: "eu"
    };
    const midnightFalls = {
      raidSlug: "tier-mn-1",
      bossSlug: "midnight-falls",
      firstDefeated: "2026-07-20T17:25:57.000Z",
      guild: killGuild,
      loggedEncounterId: 700_001
    };
    const encounter = {
      kind: "encounter" as const,
      raidSlug: "tier-mn-1",
      bossSlug: "midnight-falls",
      pulledAt: "2026-07-20T17:17:29.977Z",
      defeatedAt: "2026-07-20T17:25:57.301Z",
      durationMs: 507_324,
      itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
      guild: killGuild,
      deathCount: 2,
      vantusCount: 16,
      shareRaidUntil: null,
      roster: {
        state: "available" as const,
        members: [
          {
            raiderIoCharacterId: 424_242,
            name: "Alfa",
            realm: "silvermoon",
            region: "eu",
            className: "Demon Hunter",
            specName: "Havoc",
            role: "dps" as const,
            itemLevel: 290.5
          }
        ]
      }
    };
    const storedFirstKill: CharacterRaiderIoFirstKillInput = {
      raidSlug: "tier-mn-1",
      bossSlug: "midnight-falls",
      killedAt: encounter.defeatedAt,
      guild: killGuild,
      loggedEncounterId: 700_001,
      encounterState: "read",
      encounterLimitationCode: null,
      historicWorldRank: null,
      historicRankCheckedAt: null,
      presenceChecked: true
    };
    const noKills = {
      kind: "evidence" as const,
      parsedFightUrls: [],
      kills: [],
      wipes: [],
      tierBests: [],
      troubledRaidIds: { parses: [], tierBests: [] }
    };

    function raiderIo(
      overrides: Partial<
        Pick<
          RaiderIoGateway,
          | "getHistoricMythicKills"
          | "getLoggedEncounter"
          | "getCharacter"
          | "resolveRosterProfile"
        >
      > = {}
    ) {
      return {
        getMythicBossRankings: vi.fn(async () => ({
          kind: "rankings" as const,
          rows: []
        })),
        getHistoricMythicKills: vi.fn(async () => ({
          kind: "evidence" as const,
          kills: [midnightFalls]
        })),
        getLoggedEncounter: vi.fn(
          async (
            _raidSlug: string,
            _id: number,
            _signal?: AbortSignal,
            onPhysicalRequest?: () => void
          ) => {
            onPhysicalRequest?.();
            return encounter;
          }
        ),
        getCharacter: vi.fn(async () => ({
          key,
          displayName: "Alfa",
          className: "Demon Hunter",
          level: 90,
          guild: null,
          ownerId: null,
          profileGuess: null,
          declaredMain: null,
          raiderIoCharacterId: 424_242
        })),
        ...overrides
      };
    }

    function loggedStore(activeRun: typeof run = run) {
      const evidence = store(activeRun);
      const saved: RaiderIoLoggedEncounterAnswers[] = [];
      const transitions: Array<{ id: string; state: string }> = [];
      evidence.saveRaiderIoLoggedEncounters = async (answers) => {
        saved.push(answers);
      };
      evidence.raiderIoLoggedEncounters = async () => ({
        encounters: [],
        unavailable: []
      });
      evidence.storedRaiderIoFirstKills = async () => [];
      evidence.listPhases = async () =>
        fullEvidencePhasePlan().map((id, ordinal) => ({
          id,
          ordinal,
          state: "pending" as const,
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }));
      evidence.recordPhaseTransitions = async (_runId, phases) => {
        transitions.push(...phases.map(({ id, state }) => ({ id, state })));
      };
      return Object.assign(evidence, { saved, transitions });
    }

    function loggedHandler(
      evidence: ReturnType<typeof loggedStore>,
      raiderio: ReturnType<typeof raiderIo>,
      overrides: Partial<ApplicantEvidenceJobHandlerOptions> = {}
    ) {
      return handlerFor({
        ...overrides,
        evidence,
        warcraftLogs: overrides.warcraftLogs ?? {
          getFirstKillReports: vi.fn(async () => noKills),
          ...openGate
        },
        raiderio,
        pointsReserve: 0,
        now: () => new Date("2026-09-28T12:00:00.000Z")
      });
    }

    describe("where the attempt's time goes (#887)", () => {
      /** A clock that only the named steps move. */
      function steppedClock() {
        let clock = 0;
        return {
          monotonic: () => clock,
          taking:
            <A extends unknown[], R>(ms: number, work: (...args: A) => R) =>
            async (...args: A): Promise<Awaited<R>> => {
              clock += ms;
              return await work(...args);
            }
        };
      }
      const rankedKill = {
        raidId: "42",
        raidName: "The Venomous Abyss",
        bossId: "7",
        bossName: "Sszorak",
        journalBossId: null,
        bossOrder: 1,
        killedAt: "2026-09-12T20:00:00.000Z",
        reportCode: "abc",
        fightId: 1,
        difficulty: 5 as const,
        reportUrl: "https://www.warcraftlogs.com/reports/abc",
        fightUrl: "https://www.warcraftlogs.com/reports/abc#fight=1",
        guild: { name: "Guild", region: "eu" as const, realm: "Silvermoon" },
        performance: {
          damage: { state: "unavailable" as const },
          healing: { state: "unavailable" as const },
          bossDamage: { state: "unavailable" as const }
        }
      };

      it("times both rankings steps, the allowance reads and publishing", async () => {
        const { monotonic, taking } = steppedClock();
        const evidence = loggedStore();
        evidence.stageCollection = taking(30, evidence.stageCollection);
        evidence.publish = taking(400, evidence.publish);
        const provider = raiderIo();
        const rankings = vi.fn(
          taking(1_000, async () => ({ kind: "rankings" as const, rows: [] }))
        );
        await loggedHandler(
          evidence,
          { ...provider, getMythicBossRankings: rankings },
          {
            monotonic,
            warcraftLogs: {
              getRateLimit: taking(70, openGate.getRateLimit),
              getFirstKillReports: taking(5_000, async () => ({
                ...noKills,
                kills: [rankedKill]
              }))
            }
          }
        ).execute(run.id);

        // One lookup for the Warcraft Logs kill, one for the first kill.
        expect(rankings).toHaveBeenCalledTimes(2);
        expect(evidence.costs[0]?.timings).toMatchObject({
          durationMs: 7_570,
          // The allowance reads are not part of the collection.
          warcraftLogsMs: 5_000,
          warcraftLogsAllowanceMs: 140,
          raiderIoRankingsMs: 2_000,
          publishMs: 430,
          // Publishing is repository time, so this holds it too.
          dbMs: 430,
          dbMaxCallMs: 400,
          dbMaxCallName: "evidence.publish"
        });
      });

      it("keeps the time of a rankings lookup that throws", async () => {
        const { monotonic, taking } = steppedClock();
        const evidence = loggedStore();
        const provider = raiderIo({
          getHistoricMythicKills: vi.fn(async () => ({
            kind: "evidence" as const,
            kills: []
          }))
        });
        await loggedHandler(
          evidence,
          {
            ...provider,
            getMythicBossRankings: vi.fn(
              taking(900, async () => {
                throw new Error("lookup_failed");
              })
            )
          },
          {
            monotonic,
            warcraftLogs: {
              ...openGate,
              getFirstKillReports: async () => ({
                ...noKills,
                kills: [rankedKill]
              })
            }
          }
        ).execute(run.id);

        expect(evidence.costs[0]?.timings?.raiderIoRankingsMs).toBe(900);
      });

      it("times a republished stage, which stages nothing", async () => {
        const { monotonic, taking } = steppedClock();
        const evidence = loggedStore();
        evidence.staged.set(run.id, {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          kills: [],
          wipes: [],
          tierBests: [],
          parsedFightUrls: [],
          completedAt: "2026-09-28T11:00:00.000Z"
        } as unknown as StagedEvidenceCollection);
        evidence.publish = taking(250, evidence.publish);

        await loggedHandler(evidence, raiderIo(), { monotonic }).execute(
          run.id
        );

        expect(evidence.costs[0]).toMatchObject({
          outcome: "republished",
          timings: {
            publishMs: 250,
            // Never reached, so not measured.
            warcraftLogsAllowanceMs: null,
            raiderIoRankingsMs: null,
            blizzardMs: null
          }
        });
      });

      it("times the publication of a stopped run, and one that throws", async () => {
        const { monotonic, taking } = steppedClock();
        const evidence = loggedStore();
        evidence.publish = taking(300, async () => {
          throw new Error("publish_failed");
        });
        await loggedHandler(evidence, raiderIo(), {
          monotonic,
          warcraftLogs: {
            ...openGate,
            getFirstKillReports: async () => {
              throw new Error("scan_failed");
            }
          }
        }).execute(run.id);

        expect(evidence.failed).toEqual([
          { runId: run.id, code: "collection_failed" }
        ]);
        expect(evidence.costs[0]?.timings?.publishMs).toBe(300);
      });
    });

    it("publishes each first kill with its logged encounter read and stored", async () => {
      const evidence = loggedStore();

      await loggedHandler(evidence, raiderIo()).execute(run.id);

      expect(evidence.saved).toEqual([
        {
          encounters: [expect.objectContaining({ loggedEncounterId: 700_001 })],
          unavailable: []
        }
      ]);
      const published = evidence.published[0]!.result;
      expect(published.state).toBe("complete");
      expect(published.raiderIoFirstKills).toMatchObject({
        limitationCode: null,
        kills: [
          {
            raidSlug: "tier-mn-1",
            bossSlug: "midnight-falls",
            killedAt: "2026-07-20T17:25:57.301Z",
            loggedEncounterId: 700_001,
            encounterState: "read",
            historicWorldRank: null
          }
        ]
      });
      expect(published.raiderIoFirstKills?.askedRaidSlugs).toContain(
        "tier-mn-1"
      );
      expect(evidence.transitions).toContainEqual({
        id: "raiderio_logged_encounters",
        state: "completed"
      });
    });

    it.each(["resolved", "private", "rate_limited", "save_failed"] as const)(
      "publishes historic identity %s without a Raider.IO-only evidence retry",
      async (outcome) => {
        const evidence = loggedStore();
        evidence.rosterProfileResolutions = {
          load: async () => [],
          reserve: async () => "fixture-token",
          answer: async () => {
            if (outcome === "save_failed") throw new Error("database_down");
            return true;
          }
        };
        const provider = raiderIo({
          getLoggedEncounter: vi.fn(async () => ({
            ...encounter,
            roster: {
              state: "available" as const,
              members: [
                {
                  ...encounter.roster.members[0]!,
                  raiderIoCharacterId: 12345,
                  name: "Alfa-12345",
                  realm: "nemesis"
                }
              ]
            }
          })),
          resolveRosterProfile: vi.fn(
            async (_locator, _signal, onPhysicalRequest) => {
              onPhysicalRequest?.();
              return outcome === "resolved" || outcome === "save_failed"
                ? { kind: "resolved" as const, characterId: 424242 }
                : {
                    kind: "limitation" as const,
                    code: outcome,
                    retryAfterMs: 30000
                  };
            }
          )
        });
        await loggedHandler(evidence, provider).execute(run.id);
        const published = evidence.published[0]!.result;
        expect(published.state).toBe(
          outcome === "resolved" ? "complete" : "partial"
        );
        expect(published).not.toHaveProperty("retryAfterAt");
        expect(published.raiderIoFirstKills?.kills).toEqual(
          outcome === "resolved"
            ? [
                expect.objectContaining({
                  presenceChecked: true,
                  encounterState: "read"
                })
              ]
            : []
        );
        expect(published.raiderIoFirstKills?.limitationCode).toBe(
          outcome === "resolved"
            ? null
            : outcome === "save_failed"
              ? "unavailable"
              : outcome
        );
      }
    );

    it.each([
      [
        "a read throws",
        "unavailable",
        async () => {
          throw new Error("raiderio_down");
        }
      ],
      [
        "Raider.IO rate-limits a read",
        "rate_limited",
        async () => ({
          kind: "limitation" as const,
          code: "rate_limited" as const,
          retryAfterMs: 30_000
        })
      ]
    ] as const)(
      "makes the run partial, but schedules no retry, when %s",
      async (_name, code, getLoggedEncounter) => {
        // Controller ruling (#734): a retry would be a whole evidence run,
        // spending Warcraft Logs points to read Raider.IO. The next ordinary
        // run reads the encounter again.
        const evidence = loggedStore();
        const raiderio = raiderIo({
          getLoggedEncounter: vi.fn(getLoggedEncounter)
        });

        await loggedHandler(evidence, raiderio).execute(run.id);

        const published = evidence.published[0]!.result;
        expect(published.state).toBe("partial");
        expect(published.raiderIoFirstKills).toMatchObject({
          limitationCode: code,
          kills: [
            {
              encounterState: "unavailable",
              encounterLimitationCode: code
            }
          ]
        });
        expect(published).not.toHaveProperty("retryAfterAt");
        expect(evidence.transitions).toContainEqual({
          id: "raiderio_logged_encounters",
          state: "limited"
        });
      }
    );

    describe("the shortfall on the log line and the cost row (#891)", () => {
      const limited = (code: "rate_limited" | "unavailable") =>
        raiderIo({
          getLoggedEncounter: vi.fn(async () => ({
            kind: "limitation" as const,
            code
          }))
        });
      const reasons = (value: object | undefined) => {
        const { outcome, raiderIoLimitationCode, limitationQuery } =
          value as Record<string, unknown>;
        return { outcome, raiderIoLimitationCode, limitationQuery };
      };

      async function recorded(
        evidence: ReturnType<typeof loggedStore>,
        raiderio: ReturnType<typeof raiderIo>,
        overrides: Partial<ApplicantEvidenceJobHandlerOptions> = {},
        context = {
          attempt: 1,
          maxAttempts: 3,
          signal: new AbortController().signal
        }
      ) {
        const lines: Array<Record<string, unknown>> = [];
        await loggedHandler(evidence, raiderio, {
          ...overrides,
          logger: recordingLogger((line) => lines.push(line))
        })
          .execute(run.id, context)
          .catch(() => undefined);
        return reasons(lines.find((line) => line.event === "evidence_job"));
      }

      it.each(["rate_limited", "unavailable"] as const)(
        "names %s where it alone made the run partial",
        async (code) => {
          // Break caught: such a run read as partial for no reason, because
          // both Warcraft Logs codes are rightly null.
          const evidence = loggedStore();

          const line = await recorded(evidence, limited(code));

          expect(line).toEqual({
            outcome: "partial",
            raiderIoLimitationCode: code,
            limitationQuery: null
          });
          expect(evidence.costs.map(reasons)).toEqual([line]);
          expect(evidence.costs[0]).toMatchObject({
            limitationCode: null,
            parseLimitationCode: null
          });
          expect(
            evidence.published[0]!.result.raiderIoFirstKills?.limitationCode
          ).toBe(code);
        }
      );

      it("names nothing on a complete run", async () => {
        const evidence = loggedStore();

        const line = await recorded(evidence, raiderIo());

        expect(line).toEqual({
          outcome: "complete",
          raiderIoLimitationCode: null,
          limitationQuery: null
        });
        expect(evidence.costs.map(reasons)).toEqual([line]);
      });

      it("keeps both through a failed publication and its republication", async () => {
        // Break caught: the retry collects nothing, so without the stage its
        // row would claim the run it published had no shortfall.
        const evidence = loggedStore();
        const publish = evidence.publish;
        evidence.publish = async () => {
          throw Object.assign(new Error("connection terminated"), {
            code: "57P01"
          });
        };
        const drifted: Partial<ApplicantEvidenceJobHandlerOptions> = {
          warcraftLogs: {
            ...openGate,
            getFirstKillReports: async (_key, options) => {
              options.onLimitation?.("history_scan", "schema_drift");
              return {
                ...noKills,
                limitation: {
                  kind: "limitation" as const,
                  code: "schema_drift" as const
                }
              };
            }
          }
        };
        const both = {
          raiderIoLimitationCode: "rate_limited",
          limitationQuery: "history_scan"
        };

        const failed = await recorded(
          evidence,
          limited("rate_limited"),
          drifted
        );
        evidence.publish = publish;
        const republished = await recorded(evidence, raiderIo(), drifted, {
          attempt: 2,
          maxAttempts: 3,
          signal: new AbortController().signal
        });

        expect(failed).toEqual({ outcome: "unexpected_error", ...both });
        expect(republished).toEqual({ outcome: "republished", ...both });
        expect(evidence.costs.map(reasons)).toEqual([failed, republished]);
      });

      it("republishes a stage written before the query was kept", async () => {
        const evidence = loggedStore();
        evidence.staged.set(run.id, {
          state: "partial",
          limitationCode: "schema_drift",
          parseLimitationCode: null,
          retryAfterAt: null,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: "2026-09-18T09:43:26.000Z"
        });

        await expect(recorded(evidence, raiderIo())).resolves.toEqual({
          outcome: "republished",
          raiderIoLimitationCode: null,
          limitationQuery: null
        });
      });

      it("writes no reason for a cancelled attempt", async () => {
        const evidence = loggedStore();
        const abort = new AbortController();
        const opened: object[] = [];
        evidence.openRunCost = async (opening) => {
          opened.push(opening);
        };

        const line = await recorded(
          evidence,
          raiderIo({
            getLoggedEncounter: vi.fn(async () => {
              abort.abort();
              throw new Error("aborted");
            })
          }),
          {},
          { attempt: 1, maxAttempts: 3, signal: abort.signal }
        );

        expect(line).toMatchObject({
          outcome: "cancelled",
          raiderIoLimitationCode: null
        });
        expect(evidence.costs).toEqual([]);
        expect(opened).toHaveLength(1);
        expect(opened[0]).not.toHaveProperty("raiderIoLimitationCode");
        expect(opened[0]).not.toHaveProperty("limitationQuery");
      });
    });

    it("drains a capped backlog on ordinary runs, never on a cap retry", async () => {
      // Break caught (#734 review): at rollout every long-time Mythic raider has
      // more than 50 unread logs. A cap retry would be a whole evidence run,
      // spending Warcraft Logs points to read Raider.IO.
      const evidence = loggedStore();
      const raiderio = raiderIo({
        getHistoricMythicKills: vi.fn(async () => ({
          kind: "evidence" as const,
          kills: Array.from({ length: 51 }, (_, index) => ({
            ...midnightFalls,
            bossSlug: `boss-${String(index + 1)}`,
            loggedEncounterId: index + 1
          }))
        })),
        getLoggedEncounter: vi.fn(async (_raidSlug: string, id: number) => ({
          ...encounter,
          bossSlug: `boss-${String(id)}`,
          roster: { state: "unavailable" as const, reason: "private" as const }
        }))
      });

      await loggedHandler(evidence, raiderio).execute(run.id);

      expect(raiderio.getLoggedEncounter).toHaveBeenCalledTimes(50);
      const published = evidence.published[0]!.result;
      expect(published.state).toBe("partial");
      expect(published.raiderIoFirstKills?.limitationCode).toBe("request_cap");
      expect(evidence.costs[0]?.raiderIoLimitationCode).toBe("request_cap");
      expect(published).not.toHaveProperty("retryAfterAt");
    });

    it("carries stored first kills forward when Raider.IO cannot answer", async () => {
      // Break caught: a complete publish with an empty Raider.IO section would
      // drop every first kill a private profile once had.
      const evidence = loggedStore();
      const stored = [storedFirstKill];
      evidence.storedRaiderIoFirstKills = async () => stored;
      const raiderio = raiderIo({
        getHistoricMythicKills: vi.fn(async () => ({
          kind: "limitation" as const,
          code: "private" as const
        }))
      });

      await loggedHandler(evidence, raiderio).execute(run.id);

      expect(raiderio.getLoggedEncounter).not.toHaveBeenCalled();
      const published = evidence.published[0]!.result;
      expect(published).not.toHaveProperty("raiderIoFirstKills");
      expect(published.state).toBe("complete");
      // What storage writes from this publication, by the rule storage applies.
      expect(
        mergeRaiderIoFirstKills(
          stored,
          published.raiderIoFirstKills,
          published.state,
          false
        )
      ).toEqual([storedFirstKill]);
    });

    it("reads nothing already stored and asks no id it already holds", async () => {
      const evidence = loggedStore();
      evidence.raiderIoLoggedEncounters = async () => ({
        encounters: [
          {
            loggedEncounterId: 700_001,
            raidSlug: "tier-mn-1",
            bossSlug: "midnight-falls",
            pulledAt: encounter.pulledAt,
            defeatedAt: encounter.defeatedAt,
            durationMs: encounter.durationMs,
            guild: encounter.guild,
            itemLevel: encounter.itemLevel,
            deathCount: 2,
            vantusCount: 16,
            shareRaidUntil: null,
            rosterState: "available",
            members: encounter.roster.members,
            readAt: "2026-09-01T00:00:00.000Z"
          }
        ],
        unavailable: []
      });
      evidence.storedRaiderIoFirstKills = async () => [storedFirstKill];
      const raiderio = raiderIo();

      await loggedHandler(evidence, raiderio).execute(run.id);

      expect(raiderio.getLoggedEncounter).not.toHaveBeenCalled();
      expect(raiderio.getCharacter).not.toHaveBeenCalled();
      expect(evidence.saved).toEqual([]);
      expect(
        evidence.published[0]!.result.raiderIoFirstKills?.kills
      ).toHaveLength(1);
    });

    it("counts each logged-encounter read on the cost row, and the character read with the kill list's", async () => {
      const evidence = loggedStore();

      await loggedHandler(evidence, raiderIo()).execute(run.id);

      expect(evidence.costs).toEqual([
        expect.objectContaining({
          requests: expect.objectContaining({
            raiderIoLoggedEncounters: 1,
            // The profile read that learned the character's Raider.IO id.
            raiderIoHistoric: 1
          })
        })
      ]);
    });

    describe("settled tiers (#732 follow-up)", () => {
      // A floor above every pinned raid's close: every tier but 35 is settled.
      function settledStore(
        marked: readonly number[] = [],
        activeRun: typeof run = run
      ) {
        const evidence = loggedStore(activeRun);
        evidence.stored.push({ raidId: "42", domain: "kills" });
        evidence.storedKills.push(
          {
            raidId: "42",
            raidName: "The Dreamrift",
            killedAt: "2026-06-01T00:00:00.000Z"
          },
          {
            raidId: "43",
            raidName: "The Venomous Abyss",
            killedAt: "2026-09-01T00:00:00.000Z"
          }
        );
        const marks: number[][] = [];
        evidence.raiderIoTierReads = async () => marked;
        evidence.markRaiderIoTierReads = async (_key, ordinals) => {
          marks.push([...ordinals]);
        };
        return Object.assign(evidence, { marks });
      }
      const settledOrdinals = raiderIoHistoricTierOrdinals.slice(0, -1);
      const queenAnsurek = {
        raidSlug: "nerubar-palace",
        bossSlug: "queen-ansurek",
        firstDefeated: "2024-10-01T20:00:00.000Z",
        guild: killGuild,
        loggedEncounterId: 700_002
      };
      const storedQueen: CharacterRaiderIoFirstKillInput = {
        raidSlug: "nerubar-palace",
        bossSlug: "queen-ansurek",
        killedAt: "2024-10-01T20:00:00.000Z",
        guild: killGuild,
        loggedEncounterId: 700_002,
        encounterState: "read",
        encounterLimitationCode: null,
        historicWorldRank: null,
        historicRankCheckedAt: "2026-09-01T00:00:00.000Z",
        presenceChecked: true
      };

      it("asks a settled tier once, publishes its logged kill, and marks it", async () => {
        const evidence = settledStore();
        const raiderio = raiderIo({
          getHistoricMythicKills: vi.fn(async () => ({
            kind: "evidence" as const,
            kills: [midnightFalls, queenAnsurek]
          })),
          getLoggedEncounter: vi.fn(async (_raidSlug: string, id: number) =>
            id === 700_002
              ? {
                  ...encounter,
                  raidSlug: "nerubar-palace",
                  bossSlug: "queen-ansurek"
                }
              : encounter
          )
        });

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(raiderio.getHistoricMythicKills).toHaveBeenCalledWith(
          key,
          expect.objectContaining({
            tierOrdinals: raiderIoHistoricTierOrdinals
          })
        );
        const published = evidence.published[0]!.result;
        expect(published.state).toBe("complete");
        expect(published.raiderIoFirstKills?.kills).toContainEqual(
          expect.objectContaining({
            bossSlug: "queen-ansurek",
            encounterState: "read"
          })
        );
        expect(evidence.marks).toEqual([settledOrdinals]);
      });

      it("keeps every rebuilt kill, due or not, logged or not, and re-reads a due roster without the kill list", async () => {
        // Break caught (#734 follow-up review): rebuilding only the due kills
        // while their raids joined askedRaidSlugs deleted the rest on a
        // complete publish, the failure that cost 9 characters on 2026-09-23.
        const evidence = settledStore(settledOrdinals);
        const noLog: CharacterRaiderIoFirstKillInput = {
          ...storedQueen,
          bossSlug: "ulgrax",
          loggedEncounterId: null,
          encounterState: "unavailable",
          presenceChecked: false
        };
        const dueRoster: CharacterRaiderIoFirstKillInput = {
          ...storedQueen,
          bossSlug: "the-bloodbound-horror",
          loggedEncounterId: 700_003
        };
        evidence.storedRaiderIoFirstKills = async () => [
          storedQueen,
          noLog,
          dueRoster
        ];
        const storedEncounter = (
          id: number,
          bossSlug: string,
          readAt: string
        ) => ({
          loggedEncounterId: id,
          raidSlug: "nerubar-palace",
          bossSlug,
          pulledAt: encounter.pulledAt,
          defeatedAt: "2024-10-01T20:00:00.000Z",
          durationMs: encounter.durationMs,
          guild: encounter.guild,
          itemLevel: encounter.itemLevel,
          deathCount: 2,
          vantusCount: 16,
          shareRaidUntil: null,
          rosterState: "available" as const,
          members: encounter.roster.members,
          readAt
        });
        evidence.raiderIoLoggedEncounters = async () => ({
          encounters: [
            // Read last week: not due.
            storedEncounter(
              700_002,
              "queen-ansurek",
              "2026-09-21T00:00:00.000Z"
            ),
            // Read 40 days ago with no end named: due.
            storedEncounter(
              700_003,
              "the-bloodbound-horror",
              "2026-08-19T00:00:00.000Z"
            )
          ],
          unavailable: []
        });
        const raiderio = raiderIo({
          // The asked tier lists nothing: every logged kill is a rebuilt one.
          getHistoricMythicKills: vi.fn(async () => ({
            kind: "evidence" as const,
            kills: []
          })),
          getLoggedEncounter: vi.fn(async () => ({
            ...encounter,
            raidSlug: "nerubar-palace",
            bossSlug: "the-bloodbound-horror",
            roster: {
              state: "unavailable" as const,
              reason: "private" as const
            }
          }))
        });

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(raiderio.getHistoricMythicKills).toHaveBeenCalledWith(
          key,
          expect.objectContaining({ tierOrdinals: [35] })
        );
        expect(raiderio.getLoggedEncounter).toHaveBeenCalledTimes(1);
        expect(evidence.saved[0]!.encounters).toEqual([
          expect.objectContaining({
            loggedEncounterId: 700_003,
            rosterState: "private"
          })
        ]);
        const published = evidence.published[0]!.result;
        expect(published.state).toBe("complete");
        // Asked, so a complete publish is free to drop what it lacks.
        expect(published.raiderIoFirstKills?.askedRaidSlugs).toContain(
          "nerubar-palace"
        );
        const kept = mergeRaiderIoFirstKills(
          [storedQueen, noLog, dueRoster],
          published.raiderIoFirstKills,
          published.state,
          false
        ).map((kill) => kill.bossSlug);
        expect(kept).toEqual(
          expect.arrayContaining([
            "queen-ansurek",
            "ulgrax",
            "the-bloodbound-horror"
          ])
        );
        expect(evidence.transitions).toContainEqual({
          id: "raiderio_logged_encounters",
          state: "completed"
        });
      });

      it("drops a stored settled kill the kill list no longer returns, on a complete re-ask", async () => {
        // Marks expired (none current): the tier is asked again and has
        // withdrawn the kill.
        const evidence = settledStore();
        evidence.storedRaiderIoFirstKills = async () => [storedQueen];
        const raiderio = raiderIo();

        await loggedHandler(evidence, raiderio).execute(run.id);

        const published = evidence.published[0]!.result;
        expect(published.state).toBe("complete");
        expect(published.raiderIoFirstKills?.askedRaidSlugs).toContain(
          "nerubar-palace"
        );
        expect(
          mergeRaiderIoFirstKills(
            [storedQueen],
            published.raiderIoFirstKills,
            published.state,
            false
          ).map((kill) => kill.bossSlug)
        ).not.toContain("queen-ansurek");
      });

      it.each([
        [
          "the phase is capped",
          (evidence: ReturnType<typeof settledStore>) => evidence,
          () =>
            raiderIo({
              getHistoricMythicKills: vi.fn(async () => ({
                kind: "evidence" as const,
                kills: Array.from({ length: 51 }, (_, index) => ({
                  ...midnightFalls,
                  bossSlug: `boss-${String(index + 1)}`,
                  loggedEncounterId: index + 1
                }))
              })),
              getLoggedEncounter: vi.fn(
                async (_raidSlug: string, id: number) => ({
                  ...encounter,
                  bossSlug: `boss-${String(id)}`,
                  roster: {
                    state: "unavailable" as const,
                    reason: "private" as const
                  }
                })
              )
            }),
          (
            published: ReturnType<
              typeof settledStore
            >["published"][number]["result"]
          ) => published
        ],
        [
          "the kill list fails",
          (evidence: ReturnType<typeof settledStore>) => evidence,
          () =>
            raiderIo({
              getHistoricMythicKills: vi.fn(async () => ({
                kind: "limitation" as const,
                code: "unavailable" as const
              }))
            }),
          (
            published: ReturnType<
              typeof settledStore
            >["published"][number]["result"]
          ) => {
            // Spec §7: the kill list failing carries every stored first kill
            // forward, unmodified -- so a complete publish must not name a
            // `raiderIoFirstKills` publication at all.
            expect(published).not.toHaveProperty("raiderIoFirstKills");
          }
        ],
        [
          "the stored first kills cannot be read",
          (evidence: ReturnType<typeof settledStore>) => {
            evidence.storedRaiderIoFirstKills = async () => {
              throw new Error("database_down");
            };
            return evidence;
          },
          () => raiderIo(),
          (
            published: ReturnType<
              typeof settledStore
            >["published"][number]["result"]
          ) => published
        ],
        [
          "the phase never runs",
          (evidence: ReturnType<typeof settledStore>) => evidence,
          () => {
            const raiderio = raiderIo();
            return { ...raiderio, getLoggedEncounter: undefined } as never;
          },
          (
            published: ReturnType<
              typeof settledStore
            >["published"][number]["result"]
          ) => published
        ]
      ] as const)(
        "marks nothing when %s",
        async (_name, prepare, gatewayFor, assertExtra) => {
          const evidence = prepare(settledStore());
          const raiderio = gatewayFor();

          await loggedHandler(evidence, raiderio).execute(run.id);

          expect(evidence.marks).toEqual([]);
          const published = evidence.published[0]!.result;
          expect(published).not.toHaveProperty("retryAfterAt");
          assertExtra(published);
        }
      );

      it("asks the same settled tiers again after a capped run, because no mark was written", async () => {
        // Spec §7: a capped phase must leave every settled tier due for the
        // next run, exactly as if nothing had been asked. `settledStore`'s
        // fake does not itself gate reads on writes, so this feeds `marks`
        // back through `raiderIoTierReads` to prove the second run truly
        // sees nothing marked.
        const evidence = settledStore();
        evidence.raiderIoTierReads = async () => evidence.marks.flat();
        const raiderio = raiderIo({
          getHistoricMythicKills: vi.fn(async () => ({
            kind: "evidence" as const,
            kills: Array.from({ length: 51 }, (_, index) => ({
              ...midnightFalls,
              bossSlug: `boss-${String(index + 1)}`,
              loggedEncounterId: index + 1
            }))
          })),
          getLoggedEncounter: vi.fn(async (_raidSlug: string, id: number) => ({
            ...encounter,
            bossSlug: `boss-${String(id)}`,
            roster: {
              state: "unavailable" as const,
              reason: "private" as const
            }
          }))
        });

        await loggedHandler(evidence, raiderio).execute(run.id);
        expect(evidence.marks).toEqual([]);

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(evidence.marks).toEqual([]);
        expect(raiderio.getHistoricMythicKills).toHaveBeenLastCalledWith(
          key,
          expect.objectContaining({
            tierOrdinals: raiderIoHistoricTierOrdinals
          })
        );
      });

      it("marks nothing on a targeted run, which never asks the kill list, so it has no back catalogue to mark", async () => {
        // A targeted run never asks the kill list, so it has no back
        // catalogue to mark: `verified` is never built, and the guard this
        // pins is `if (targeted) return`.
        const eternalPalace = supportedRaidCatalogue().find(
          (raid) => raid.raidName === "The Eternal Palace"
        )!;
        const tierRun = {
          ...run,
          mode: "tier_search" as const,
          tierSearchRaidId: eternalPalace.raidId
        };
        const evidence = settledStore([], tierRun);
        const raiderio = raiderIo();

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(evidence.published).toHaveLength(1);
        expect(raiderio.getHistoricMythicKills).not.toHaveBeenCalled();
        expect(evidence.marks).toEqual([]);
      });

      it("marks nothing when the publish is partial for Warcraft Logs reasons", async () => {
        const evidence = settledStore();
        const handler = handlerFor({
          evidence,
          warcraftLogs: {
            getFirstKillReports: vi.fn(async () => ({
              ...noKills,
              limitation: {
                kind: "limitation" as const,
                code: "request_cap" as const
              }
            })),
            ...openGate
          },
          raiderio: raiderIo(),
          pointsReserve: 0,
          now: () => new Date("2026-09-28T12:00:00.000Z")
        });

        await handler.execute(run.id);

        expect(evidence.published[0]!.result.state).toBe("partial");
        // The phase itself ran whole: only the publish holds the mark back.
        expect(evidence.published[0]!.result.raiderIoFirstKills).toMatchObject({
          limitationCode: null
        });
        expect(evidence.marks).toEqual([]);
      });

      it("marks nothing when the publish fails, and a failed mark write does not fail the run", async () => {
        const failing = settledStore();
        failing.publish = async () => {
          throw new Error("publish_failed");
        };
        // A failed publish settles the run through the handler's own failure
        // path rather than rejecting, so what it leaves behind is the proof.
        await loggedHandler(failing, raiderIo()).execute(run.id);
        expect(failing.published).toEqual([]);
        expect(failing.marks).toEqual([]);

        const throwing = settledStore();
        throwing.markRaiderIoTierReads = async () => {
          throw new Error("mark_failed");
        };
        await expect(
          loggedHandler(throwing, raiderIo()).execute(run.id)
        ).resolves.toBeUndefined();
        expect(throwing.published[0]!.result.state).toBe("complete");
        expect(throwing.failed).toEqual([]);
        // The handler settles its own errors, so the run's recorded outcome
        // is what shows the mark write did not fail it.
        expect(throwing.costs.at(-1)?.outcome).toBe("complete");
      });

      it("no id: completes the run and marks its tiers when Raider.IO gives the profile no id", async () => {
        const evidence = settledStore();
        const raiderio = raiderIo({
          getCharacter: vi.fn(async () => ({
            key,
            displayName: "Alfa",
            className: "Demon Hunter",
            level: 90,
            guild: null,
            ownerId: null,
            profileGuess: null,
            declaredMain: null
          }))
        });

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(raiderio.getCharacter).toHaveBeenCalled();
        expect(evidence.published[0]!.result.state).toBe("complete");
        expect(evidence.marks).toHaveLength(1);
      });

      it("records the phase as run when its only logged kills are rebuilt", async () => {
        const evidence = settledStore(settledOrdinals);
        evidence.storedRaiderIoFirstKills = async () => [storedQueen];
        const raiderio = raiderIo({
          getHistoricMythicKills: vi.fn(async () => ({
            kind: "evidence" as const,
            kills: []
          }))
        });

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(evidence.transitions).toContainEqual({
          id: "raiderio_logged_encounters",
          state: "completed"
        });
        expect(evidence.transitions).not.toContainEqual({
          id: "raiderio_logged_encounters",
          state: "skipped"
        });
      });

      it.each<
        [
          string,
          Record<string, number>,
          (evidence: ReturnType<typeof settledStore>) => void,
          Parameters<typeof raiderIo>[0]
        ]
      >([
        ["nothing", {}, () => undefined, {}],
        [
          "the read tiers",
          { tier_reads: 1 },
          (evidence) => {
            evidence.raiderIoTierReads = async () => {
              throw new Error("PRIVATE");
            };
          },
          {}
        ],
        [
          "the tier marks",
          { tier_marks: 1 },
          (evidence) => {
            evidence.markRaiderIoTierReads = async () => {
              throw new Error("PRIVATE");
            };
          },
          {}
        ],
        // The unread store also fails the phase that needed it: one failure.
        [
          "the stored first kills",
          { first_kills_read: 1 },
          (evidence) => {
            evidence.storedRaiderIoFirstKills = async () => {
              throw new Error("PRIVATE");
            };
          },
          {}
        ],
        [
          "the first-kills phase itself",
          { first_kills: 1 },
          (evidence) => {
            evidence.raiderIoLoggedEncounters = async () => {
              throw new Error("PRIVATE");
            };
          },
          {}
        ]
      ])(
        "counts one failure at one stage when it is %s (#872)",
        async (_name, counted, fail, overrides) => {
          const evidence = settledStore();
          fail(evidence);
          const logged: Record<string, unknown>[] = [];

          await loggedHandler(evidence, raiderIo(overrides), {
            logger: recordingLogger((record) => logged.push(record))
          }).execute(run.id);

          expect(evidence.published).toHaveLength(1);
          expectBestEffort(logged, counted);
        }
      );

      it("records the phase as limited when the stored first kills cannot be read", async () => {
        const evidence = settledStore();
        evidence.storedRaiderIoFirstKills = async () => {
          throw new Error("database_down");
        };
        // A kill list with no logged kill: only the failed load keeps the
        // phase from being skipped.
        const raiderio = raiderIo({
          getHistoricMythicKills: vi.fn(async () => ({
            kind: "evidence" as const,
            kills: []
          }))
        });

        await loggedHandler(evidence, raiderio).execute(run.id);

        expect(evidence.published[0]!.result.state).toBe("partial");
        expect(evidence.transitions).toContainEqual({
          id: "raiderio_logged_encounters",
          state: "limited"
        });
        expect(evidence.transitions).not.toContainEqual({
          id: "raiderio_logged_encounters",
          state: "skipped"
        });
      });
    });
  });
});

describe("searching attendance only for Raider.IO-verified kills", () => {
  const verifiedAzshara = {
    raidSlug: "the-eternal-palace",
    bossSlug: "queen-azshara",
    firstDefeated: "2020-01-21T19:34:00.000Z",
    guild: { name: "SeriouslyCasual", realm: "silvermoon", region: "eu" }
  };
  const emptyEvidence = async () => ({
    kind: "evidence" as const,
    parsedFightUrls: [],
    kills: [],
    wipes: [],
    tierBests: [],
    troubledRaidIds: { parses: [], tierBests: [] }
  });
  const handlerWith = (
    evidence: ReturnType<typeof store>,
    getFirstKillReports: ReturnType<typeof vi.fn>,
    getHistoricMythicKills: ReturnType<typeof vi.fn>
  ) =>
    handlerFor({
      evidence,
      warcraftLogs: { getFirstKillReports, ...openGate } as unknown as Pick<
        WarcraftLogsGateway,
        "getFirstKillReports" | "getRateLimit"
      >,
      raiderio: {
        getMythicBossRankings: vi.fn(),
        getHistoricMythicKills
      } as never,
      pointsReserve: 0
    });

  it("hands the scan the verified kills stored evidence does not hold", async () => {
    const evidence = store();
    const getFirstKillReports = vi.fn(async () => ({
      ...(await emptyEvidence()),
      attendanceRecoveredKills: 1
    }));
    const handler = handlerWith(
      evidence,
      getFirstKillReports,
      vi.fn(async () => ({ kind: "evidence", kills: [verifiedAzshara] }))
    );

    await handler.execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({
        verifiedKills: [
          {
            at: "2020-01-21T19:34:00.000Z",
            guild: {
              name: "SeriouslyCasual",
              realm: "silvermoon",
              region: "eu"
            }
          }
        ]
      })
    );
    // What recovery was asked for and what it returned reach the durable
    // cost row, so its yield can be weighed against its cost later.
    expect(evidence.costs.at(-1)?.recovery).toEqual({
      raiderIoOutcome: "evidence",
      raiderIoMs: expect.any(Number),
      verifiedKillsSearched: 1,
      verifiedKillsSkippedEmpty: 0,
      recoveredKills: 1
    });
  });

  it("skips recovery and stays complete when Raider.IO cannot answer", async () => {
    // A private profile would retry forever if it made the run partial --
    // the same loop that pinned Ryii at the request cap.
    const evidence = store();
    const getFirstKillReports = vi.fn(emptyEvidence);
    const handler = handlerWith(
      evidence,
      getFirstKillReports,
      vi.fn(async () => ({ kind: "limitation", code: "private" }))
    );

    await handler.execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.not.objectContaining({ verifiedKills: expect.anything() })
    );
    expect(evidence.published.at(-1)?.result).toMatchObject({
      state: "complete"
    });
    // Asked and refused, and nothing searched: a measured zero, with no
    // recovery count because no search ran.
    expect(evidence.costs.at(-1)?.recovery).toMatchObject({
      raiderIoOutcome: "private",
      verifiedKillsSearched: 0,
      recoveredKills: null
    });
  });

  it("re-reads a recovered kill's report even when Raider.IO cannot answer", async () => {
    // Break caught (review on #436): the re-read list came from Raider.IO's
    // answer. A Raider.IO failure left the run complete with nothing re-read,
    // and the complete publish dropped every kill attendance had recovered --
    // permanently, for a profile gone private. The list is stored evidence's,
    // and a terminal raid's kills need none, because the publish keeps them.
    for (const terminal of [false, true]) {
      const evidence = store();
      evidence.storedKills.push({
        raidId: "23",
        raidName: "The Eternal Palace",
        killedAt: "2020-01-21T20:34:49.222Z",
        reportUrl: "https://www.warcraftlogs.com/reports/zCFtRjmLgvHxynh7"
      });
      if (terminal) evidence.stored.push({ raidId: "23", domain: "kills" });
      const getFirstKillReports = vi.fn(emptyEvidence);
      const handler = handlerWith(
        evidence,
        getFirstKillReports,
        vi.fn(async () => ({ kind: "limitation", code: "unavailable" }))
      );

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({
          storedKillReportCodes: terminal ? [] : ["zCFtRjmLgvHxynh7"]
        })
      );
    }
  });

  describe("remembering a night searched to the end and found empty (#434)", () => {
    const azsharaSearch = {
      at: "2020-01-21T19:34:00.000Z",
      guild: { name: "SeriouslyCasual", realm: "silvermoon", region: "eu" }
    };

    it("does not search again for a night searched empty this week", async () => {
      // Break caught: a kill whose first defeat was never logged has nothing
      // to hold it, so every full run walked its guild's attendance again.
      // Yawnersw spent 39 pages, about 1,090 of its 1,168 points, on it.
      const evidence = Object.assign(store(), {
        emptyAttendanceSearches: vi.fn<
          (key: unknown, since: Date) => Promise<(typeof azsharaSearch)[]>
        >(async () => [azsharaSearch]),
        recordEmptyAttendanceSearches: vi.fn(async () => undefined)
      });
      const getFirstKillReports = vi.fn(emptyEvidence);
      const handler = handlerWith(
        evidence,
        getFirstKillReports,
        vi.fn(async () => ({ kind: "evidence", kills: [verifiedAzshara] }))
      );

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.not.objectContaining({ verifiedKills: expect.anything() })
      );
      // Asked a week back, not further: an older empty search is retried.
      const [, since] = evidence.emptyAttendanceSearches.mock.calls[0]!;
      expect(Date.now() - since.getTime()).toBeGreaterThanOrEqual(
        7 * 24 * 60 * 60 * 1_000 - 60_000
      );
      expect(evidence.costs.at(-1)?.recovery).toMatchObject({
        verifiedKillsSearched: 0,
        verifiedKillsSkippedEmpty: 1
      });
    });

    it("remembers the nights the scan searched to the end and found empty", async () => {
      const evidence = Object.assign(store(), {
        emptyAttendanceSearches: vi.fn(async () => []),
        recordEmptyAttendanceSearches: vi.fn(async () => undefined)
      });
      const handler = handlerWith(
        evidence,
        vi.fn(async () => ({
          ...(await emptyEvidence()),
          attendanceRecoveredKills: 0,
          attendanceSearchedEmpty: [azsharaSearch]
        })),
        vi.fn(async () => ({ kind: "evidence", kills: [verifiedAzshara] }))
      );

      await handler.execute(run.id);

      expect(evidence.recordEmptyAttendanceSearches).toHaveBeenCalledWith(
        key,
        [azsharaSearch],
        expect.any(Date)
      );
    });

    it("searches anyway when that memory cannot be read or written", async () => {
      // A cache of where not to look: losing it costs a search, never a kill,
      // and never the run.
      const evidence = Object.assign(store(), {
        emptyAttendanceSearches: vi.fn(async () => {
          throw new Error("connection reset");
        }),
        recordEmptyAttendanceSearches: vi.fn(async () => {
          throw new Error("connection reset");
        })
      });
      const getFirstKillReports = vi.fn(async () => ({
        ...(await emptyEvidence()),
        attendanceSearchedEmpty: [azsharaSearch]
      }));
      const handler = handlerWith(
        evidence,
        getFirstKillReports,
        vi.fn(async () => ({ kind: "evidence", kills: [verifiedAzshara] }))
      );

      await handler.execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({ verifiedKills: [azsharaSearch] })
      );
      expect(evidence.published.at(-1)?.result).toMatchObject({
        state: "complete"
      });
    });
  });

  it("does not ask Raider.IO on a light run, which cannot search attendance", async () => {
    const evidence = store();
    const getHistoricMythicKills = vi.fn();
    const handler = handlerWith(
      evidence,
      vi.fn(emptyEvidence),
      getHistoricMythicKills
    );

    await handler.execute(
      { runId: run.id, mode: "light" },
      { attempt: 1, maxAttempts: 5, signal: new AbortController().signal }
    );

    expect(getHistoricMythicKills).not.toHaveBeenCalled();
    // Not asked is recorded as null throughout, never as a zero.
    expect(evidence.costs.at(-1)?.recovery).toEqual({
      raiderIoOutcome: null,
      raiderIoMs: null,
      verifiedKillsSearched: null,
      verifiedKillsSkippedEmpty: null,
      recoveredKills: null
    });
  });
});

describe("searching one tier from the dossier", () => {
  const eternalPalace = supportedRaidCatalogue().find(
    (raid) => raid.raidName === "The Eternal Palace"
  )!;
  const tierRun = {
    ...run,
    mode: "tier_search" as const,
    tierSearchRaidId: eternalPalace.raidId
  };
  const verifiedAzshara = {
    raidSlug: "the-eternal-palace",
    bossSlug: "queen-azshara",
    firstDefeated: "2020-01-21T19:34:00.000Z",
    guild: { name: "SeriouslyCasual", realm: "silvermoon", region: "eu" }
  };
  const searched = {
    outcome: "complete" as const,
    requests: 14,
    guildsSearched: 2,
    reportsHydrated: 9,
    recoveredKills: 2,
    recoveredWipes: 5
  };
  const evidenceFound = async () => ({
    kind: "evidence" as const,
    parsedFightUrls: [],
    kills: [],
    wipes: [],
    tierBests: [],
    troubledRaidIds: { parses: [], tierBests: [] },
    tierSearch: searched
  });
  const handlerWith = (
    evidence: ReturnType<typeof store>,
    getFirstKillReports: ReturnType<typeof vi.fn>
  ) =>
    handlerFor({
      evidence,
      warcraftLogs: { getFirstKillReports, ...openGate } as unknown as Pick<
        WarcraftLogsGateway,
        "getFirstKillReports" | "getRateLimit"
      >,
      raiderio: {
        getMythicBossRankings: vi.fn(),
        getHistoricMythicKills: vi.fn(async () => ({
          kind: "evidence",
          kills: [verifiedAzshara]
        }))
      } as never,
      tierSearchRequestCap: 60,
      pointsReserve: 0
    });
  const withStoredTier = (evidence: ReturnType<typeof store>) => {
    evidence.storedKills.push({
      raidId: "23",
      raidName: "The Eternal Palace",
      killedAt: "2020-01-21T20:34:49.222Z",
      reportUrl: "https://www.warcraftlogs.com/reports/zCFtRjmLgvHxynh7"
    });
    evidence.stored.push(
      { raidId: "23", domain: "kills" },
      { raidId: "23", domain: "parses" },
      { raidId: "23", domain: "tier_bests" }
    );
    const tiers = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await tiers(characterKey)),
      guilds: [{ name: "Stored Guild", realm: "silvermoon", region: "eu" }]
    });
    return evidence;
  };

  it("walks only the tier's attendance and ranked kills, reading no history", async () => {
    // Break caught (#450): a tier search also ran the ordinary history scan
    // and Raider.IO recovery, so a targeted click cost a whole collection.
    const evidence = withStoredTier(store(tierRun));
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledTimes(1);
    const options = (
      getFirstKillReports.mock.calls[0] as unknown[]
    )[1] as Record<string, unknown>;
    // 18,000 points at half the allowance is 300 requests: 60 attendance and
    // 30 ranked discovery. The 210 set aside for history go unspent.
    expect(options.requestCap).toBe(0);
    expect(options.targetedOnly).toBe(true);
    expect(options).not.toHaveProperty("killScanFloor");
    expect(options).not.toHaveProperty("verifiedKills");
    expect(options).not.toHaveProperty("storedKillReportCodes");
    expect(options).not.toHaveProperty("historyScanStartPage");
    expect(options).not.toHaveProperty("storedKills");
    expect(options.tierSearch).toMatchObject({
      requestCap: 60,
      // Raider.IO is not asked, so the guilds are the stored ones; Warcraft
      // Logs adds the character's own list inside the search.
      guilds: [{ name: "Stored Guild", realm: "silvermoon", region: "eu" }],
      // The stored kill's report is already decoded.
      skipReportCodes: ["zCFtRjmLgvHxynh7"],
      // And that kill places the character in the tier, so its guilds are
      // walked whatever the ranked walk finds (#733).
      raidedTier: true
    });
    expect(options.rankedBackfill).toEqual({
      journalRaidId: eternalPalace.raidId,
      requestCap: 30
    });
    const window = options.tierSearch as { from: string; to: string };
    expect(window.from.startsWith("2019-")).toBe(true);
    expect(window.to.startsWith("2020-")).toBe(true);
  });

  it("leaves the attendance walk to the ranked walk when nothing stored is in the tier", async () => {
    const evidence = store(tierRun);
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const options = (
      getFirstKillReports.mock.calls[0] as unknown[]
    )[1] as Record<string, unknown>;
    expect(options.tierSearch).toBeDefined();
    expect(options.tierSearch).not.toHaveProperty("raidedTier");
  });

  it("gives the tier's attendance walk the character's former names", async () => {
    // Attendance lists the name of the night, so a night from before a
    // rename is recognised only by the former name (#733).
    const evidence = store(tierRun);
    evidence.historicAliases = async () => [
      { region: "eu", realm: "neptulon", name: "erilla" }
    ];
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const options = (
      getFirstKillReports.mock.calls[0] as unknown[]
    )[1] as Record<string, unknown>;
    expect(options.tierSearch).toMatchObject({
      formerNames: [{ name: "erilla", realm: "neptulon" }]
    });
    // And the ranked walk: a report that ranks nobody is proved by the name
    // on its ranked fight (#742).
    expect(options.rankedBackfill).toMatchObject({
      formerNames: [{ name: "erilla", realm: "neptulon" }]
    });
  });

  it("ignores the tier's parse marks for the one run", async () => {
    // A kill recovered in a settled tier would otherwise never be parsed.
    // Its kill marks are the publish's and never reach the gateway.
    const evidence = withStoredTier(store(tierRun));
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const plan = planOf(getFirstKillReports);
    expect(plan.parseGroups([plannableKill("23")]).groups).toHaveLength(1);
    expect(plan.tierZones([plannableKill("23")], 24).zones).toHaveLength(1);
  });

  it("records the search on the run's cost row", async () => {
    const evidence = withStoredTier(store(tierRun));

    await handlerWith(evidence, vi.fn(evidenceFound)).execute(run.id);

    expect(evidence.costs.at(-1)).toMatchObject({
      mode: "tier_search",
      tierSearch: {
        raidId: eternalPalace.raidId,
        outcome: "complete",
        requests: 14,
        guilds: 2,
        reportsHydrated: 9,
        recoveredKills: 2,
        recoveredWipes: 5
      }
    });
  });

  it("spends a visitor's own allowance on a search reserved with their key (#855)", async () => {
    // Break caught: a tier search reserved with a visitor's key could still
    // be run on the service's gateway, spending its allowance as 'own'.
    const evidence = withStoredTier(
      store({
        ...tierRun,
        wclClientIdEncrypted: encryptCredential("visitor-id", encryptionKey),
        wclClientSecretEncrypted: encryptCredential(
          "visitor-secret",
          encryptionKey
        )
      })
    );
    const serviceSearch = vi.fn(evidenceFound);
    const visitorSearch = vi.fn(evidenceFound);
    const createWarcraftLogsGateway = vi.fn(() => ({
      ...openGate,
      getFirstKillReports: visitorSearch
    }));

    await handlerFor({
      evidence,
      warcraftLogs: {
        getFirstKillReports: serviceSearch,
        ...openGate
      },
      createWarcraftLogsGateway: createWarcraftLogsGateway,
      decryptionKey: encryptionKey,
      raiderio: {
        getMythicBossRankings: vi.fn(),
        getHistoricMythicKills: vi.fn(async () => ({
          kind: "evidence",
          kills: [verifiedAzshara]
        }))
      } as never,
      tierSearchRequestCap: 60,
      pointsReserve: 0
    }).execute(run.id);

    expect(createWarcraftLogsGateway).toHaveBeenCalledWith({
      clientId: "visitor-id",
      clientSecret: "visitor-secret"
    });
    expect(serviceSearch).not.toHaveBeenCalled();
    expect(visitorSearch).toHaveBeenCalled();
    expect(evidence.costs.at(-1)).toMatchObject({
      mode: "tier_search",
      credentials: "visitor"
    });
  });

  it("passes a saved ranked cursor into the tier search and publishes its successor", async () => {
    const evidence = withStoredTier(store(tierRun));
    const cursor = {
      journalRaidId: eternalPalace.raidId,
      characterId: 40989140,
      zoneIds: [23],
      partitionIds: [1],
      acceptedFightKeys: [],
      zonesLoaded: true,
      zoneIndex: 0,
      encounterIds: [2299],
      encountersLoaded: true,
      encounterIndex: 0,
      metricIndex: 0,
      reportIndex: 1
    };
    const stored = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await stored(characterKey)),
      rankedBackfillCursor: cursor
    });
    const successor = { ...cursor, reportIndex: 2 };
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      rankedBackfillCursor: successor,
      limitation: { kind: "limitation" as const, code: "request_cap" as const }
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({
        rankedBackfill: expect.objectContaining({ cursor, requestCap: 30 }),
        tierSearch: expect.anything()
      })
    );
    // The cursor alone cannot establish that guild attendance finished.
    expect(evidence.costs.at(-1)?.tierSearch?.raidId).toBe(
      eternalPalace.raidId
    );
    expect(evidence.published.at(-1)?.result).toMatchObject({
      rankedBackfillCursor: successor
    });
  });

  it("spends completed attendance's share on a ranked continuation", async () => {
    const evidence = withStoredTier(store(tierRun));
    const cursor = {
      journalRaidId: eternalPalace.raidId,
      zoneIds: [23],
      partitionIds: [1],
      acceptedFightKeys: [],
      zonesLoaded: true,
      zoneIndex: 0,
      encounterIds: [2299],
      encountersLoaded: true,
      encounterIndex: 0,
      metricIndex: 0,
      reportIndex: 1
    };
    const stored = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await stored(characterKey)),
      rankedBackfillCursor: cursor,
      tierSearchAttendanceComplete: true
    });
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({
        rankedBackfill: expect.objectContaining({ cursor, requestCap: 90 })
      })
    );
    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.not.objectContaining({ tierSearch: expect.anything() })
    );
    expect(evidence.costs.at(-1)?.tierSearch).toMatchObject({
      raidId: eternalPalace.raidId,
      outcome: null,
      requests: null
    });
  });

  // Break caught (#975): a kill stored under the in-game instance never matched
  // the cursor's rankings zones, so the cursor was dropped and discovery paid
  // for again.
  it.each([
    ["the rankings zone", "23"],
    ["the in-game instance", "2164"]
  ])(
    "resumes the ranked walk over an accepted kill stored under %s",
    async (_name, raidId) => {
      const evidence = withStoredTier(store(tierRun));
      const historicKill = {
        // The cursor's journalRaidId is 1179.
        raidId,
        raidName: "The Eternal Palace",
        bossId: "2299",
        bossName: "Queen Azshara",
        journalBossId: "2364",
        bossOrder: 8,
        killedAt: "2020-01-21T20:34:49.222Z",
        reportUrl: "https://www.warcraftlogs.com/reports/publicReport",
        fightUrl: "https://www.warcraftlogs.com/reports/publicReport#fight=10",
        guild: null,
        uploader: null,
        performance: {
          damage: { state: "unavailable" as const },
          healing: { state: "unavailable" as const },
          bossDamage: { state: "unavailable" as const }
        }
      };
      const cursor = {
        journalRaidId: eternalPalace.raidId,
        characterId: 40989140,
        zoneIds: [23],
        partitionIds: [1],
        acceptedFightKeys: ["publicReport:10"],
        zonesLoaded: true,
        zoneIndex: 0,
        encounterIds: [2299],
        encountersLoaded: true,
        encounterIndex: 0,
        metricIndex: 1,
        reportIndex: 0
      };
      const stored = evidence.storedEvidenceTiers.bind(evidence);
      evidence.storedEvidenceTiers = async (characterKey) => ({
        ...(await stored(characterKey)),
        parseOnlyKills: [historicKill],
        rankedBackfillCursor: cursor
      });
      const getFirstKillReports = vi.fn(evidenceFound);

      await handlerWith(evidence, getFirstKillReports).execute(run.id);

      expect(getFirstKillReports).toHaveBeenCalledWith(
        key,
        expect.objectContaining({
          rankedBackfill: expect.objectContaining({ cursor })
        })
      );
      expect(evidence.published.at(-1)?.result).toMatchObject({
        state: "complete",
        kills: [expect.objectContaining({ fightUrl: historicKill.fightUrl })]
      });
    }
  );

  it("restarts ranked discovery if an accepted fight is absent from stored evidence", async () => {
    const evidence = withStoredTier(store(tierRun));
    const stored = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await stored(characterKey)),
      rankedBackfillCursor: {
        journalRaidId: eternalPalace.raidId,
        zoneIds: [23],
        partitionIds: [1],
        acceptedFightKeys: ["missingReport:10"],
        zonesLoaded: true,
        zoneIndex: 0,
        encounterIds: [2299],
        encountersLoaded: true,
        encounterIndex: 0,
        metricIndex: 1,
        reportIndex: 0
      }
    });
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const collection = (getFirstKillReports.mock.calls[0] as unknown[])[1] as {
      rankedBackfill: { cursor?: unknown };
    };
    expect(collection.rankedBackfill.cursor).toBeUndefined();
  });

  it("keeps what the walk learnt of a failing report when discovery restarts (#1063)", async () => {
    // Break caught: a walk that starts again each run would count a broken
    // report's first failure for ever.
    const evidence = withStoredTier(store(tierRun));
    const stored = evidence.storedEvidenceTiers.bind(evidence);
    const learnt = {
      failingReport: { code: "broken", attempts: 2, unanswered: 1 },
      skippedReportCodes: ["given-up"],
      answeredReportCode: "good"
    };
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await stored(characterKey)),
      rankedBackfillCursor: {
        journalRaidId: eternalPalace.raidId,
        zoneIds: [23],
        partitionIds: [1],
        acceptedFightKeys: ["missingReport:10"],
        zonesLoaded: true,
        zoneIndex: 0,
        encounterIds: [2299],
        encountersLoaded: true,
        encounterIndex: 0,
        metricIndex: 1,
        reportIndex: 0,
        ...learnt
      }
    });
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({
        rankedBackfill: expect.objectContaining({
          cursor: {
            journalRaidId: eternalPalace.raidId,
            zoneIds: [],
            zonesLoaded: false,
            zoneIndex: 0,
            encounterIds: [],
            encountersLoaded: false,
            encounterIndex: 0,
            metricIndex: 0,
            reportIndex: 0,
            ...learnt
          }
        })
      })
    );
  });

  it("publishes a search that skipped a report as partial, with no retry (#1063)", async () => {
    const evidence = withStoredTier(store(tierRun));
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      rankedBackfillCursor: null,
      limitation: {
        kind: "limitation" as const,
        code: "unavailable" as const,
        retryable: false as const
      }
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const result = evidence.published.at(-1)?.result;
    expect(result).toMatchObject({
      state: "partial",
      limitationCode: "unavailable",
      rankedBackfillCursor: null
    });
    expect(result?.retryAfterAt ?? null).toBeNull();
  });

  it("searches nothing on an ordinary run", async () => {
    const evidence = withStoredTier(store());
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.not.objectContaining({ tierSearch: expect.anything() })
    );
    const options = (getFirstKillReports.mock.calls[0] as unknown[])[1] as {
      requestCap: number;
    };
    expect(options.requestCap).toBe(300);
    expect(
      planOf(getFirstKillReports).parseGroups([plannableKill("23")]).groups
    ).toEqual([]);
    expect(evidence.costs.at(-1)).toMatchObject({
      mode: "full",
      tierSearch: null
    });
  });

  it("searches the tier rather than resuming the ordinary parse work", async () => {
    // A parse-only resume re-reads every stored kill's parses; a targeted
    // search parses only what it finds.
    const evidence = withStoredTier(store(tierRun));
    const tiers = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await tiers(characterKey)),
      lastCleanKillScanAt: new Date().toISOString(),
      parseWorkOutstanding: true
    });
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({
        requestCap: 0,
        parseRequestCap: 24,
        tierSearch: expect.anything()
      })
    );
    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.not.objectContaining({ storedKills: expect.anything() })
    );
  });

  it("re-reads a stored wipe's report, so a wipe-only night it found survives", async () => {
    // Break caught (review): only kill reports were re-read after a fresh
    // scan, so a wipe-only night a search recovered from attendance was
    // dropped by the next ordinary complete publish.
    const evidence = store();
    evidence.storedWipes.push({
      raidId: "23",
      raidName: "The Eternal Palace",
      attemptedAt: "2019-08-01T19:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/wipeOnlyNight"
    });
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ storedKillReportCodes: ["wipeOnlyNight"] })
    );
  });

  it("records a search its budget could not afford as capped, not as never asked", async () => {
    const evidence = withStoredTier(store(tierRun));
    const getFirstKillReports = vi.fn(evidenceFound);
    const handler = handlerFor({
      evidence,
      warcraftLogs: {
        getFirstKillReports,
        getRateLimit: async () => ({
          kind: "rate_limit" as const,
          limitPerHour: 150,
          pointsSpentThisHour: 0,
          pointsResetInSeconds: 949
        })
      },
      tierSearchRequestCap: 60,
      pointsReserve: 0
    });

    await handler.execute(run.id);

    // Nothing to spend means nothing worth asking, not an ordinary scan.
    expect(getFirstKillReports).not.toHaveBeenCalled();
    expect(evidence.costs.at(-1)?.tierSearch).toMatchObject({
      outcome: "request_cap",
      requests: 0,
      recoveredKills: null
    });
    expect(evidence.published.at(-1)?.result).toMatchObject({
      state: "partial",
      scanSkipped: true,
      limitationCode: "request_cap",
      kills: [],
      wipes: []
    });
  });

  const unparsed = {
    damage: { state: "unavailable" as const },
    healing: { state: "unavailable" as const },
    bossDamage: { state: "unavailable" as const }
  };
  const foundKill = (raidId: string, raidName: string, code: string) => ({
    raidId,
    raidName,
    bossId: "2299",
    bossName: "Queen Azshara",
    journalBossId: "2361",
    bossOrder: 8,
    killedAt: "2020-01-14T20:34:49.222Z",
    reportUrl: `https://www.warcraftlogs.com/reports/${code}`,
    fightUrl: `https://www.warcraftlogs.com/reports/${code}#fight=4`,
    guild: { name: "Stored Guild", realm: "silvermoon", region: "eu" as const },
    reportCode: code,
    fightId: 4,
    difficulty: 5,
    performance: unparsed
  });
  const foundWipe = (raidId: string, raidName: string, code: string) => ({
    raidId,
    raidName,
    bossId: "2299",
    bossName: "Queen Azshara",
    journalBossId: "2361",
    bossOrder: 8,
    attemptedAt: "2020-01-14T19:34:49.222Z",
    reportUrl: `https://www.warcraftlogs.com/reports/${code}`,
    fightUrl: `https://www.warcraftlogs.com/reports/${code}#fight=2`,
    guild: { name: "Stored Guild", realm: "silvermoon" }
  });
  const foundTierBest = (raidId: string, raidName: string) => ({
    raidId,
    raidName,
    bossId: "2299",
    bossName: "Queen Azshara",
    rankingsUrl: `https://www.warcraftlogs.com/character/eu/silvermoon/ryii?zone=${raidId}`,
    performance: unparsed
  });

  it("asks no other provider, and records their phases as skipped", async () => {
    // Break caught (#450): a tier search refreshed Raider.IO rankings and
    // Blizzard achievements for the whole character on every click.
    const evidence = withStoredTier(store(tierRun));
    const transitions: Array<{ id: string; state: string }> = [];
    evidence.listPhases = async () =>
      [
        "warcraft_logs_identity_resolution",
        "warcraft_logs_history",
        "warcraft_logs_tier_bests",
        "warcraft_logs_fight_parses",
        "warcraft_logs_ranking_identities",
        "raiderio_rankings",
        "raiderio_logged_encounters",
        "blizzard_achievements",
        "publication"
      ].map((id, ordinal) => ({
        id,
        ordinal,
        state: "pending" as const,
        startedAt: null,
        completedAt: null,
        limitationCode: null
      }));
    evidence.recordPhaseTransitions = async (_runId, phases) => {
      transitions.push(...phases.map(({ id, state }) => ({ id, state })));
    };
    const getHistoricMythicKills = vi.fn();
    const getMythicBossRankings = vi.fn();
    const getCompletedAchievements = vi.fn();
    const getFirstKillReports = vi.fn(
      async (
        _key: unknown,
        collection: Parameters<WarcraftLogsGateway["getFirstKillReports"]>[1]
      ) => {
        collection.onRequest?.({
          query: "guild_attendance",
          limited: false,
          durationMs: 0
        });
        return {
          ...(await evidenceFound()),
          kills: [foundKill("23", "The Eternal Palace", "foundReport")]
        };
      }
    );
    const handler = handlerFor({
      evidence,
      warcraftLogs: { getFirstKillReports, ...openGate },
      raiderio: { getMythicBossRankings, getHistoricMythicKills },
      blizzard: { getCompletedAchievements },
      tierSearchRequestCap: 60,
      pointsReserve: 0
    });

    await handler.execute(run.id);

    expect(getHistoricMythicKills).not.toHaveBeenCalled();
    expect(getMythicBossRankings).not.toHaveBeenCalled();
    expect(getCompletedAchievements).not.toHaveBeenCalled();
    expect(evidence.published.at(-1)?.result).toMatchObject({
      cuttingEdges: []
    });
    expect(transitions).toContainEqual({
      id: "raiderio_rankings",
      state: "skipped"
    });
    expect(transitions).toContainEqual({
      id: "blizzard_achievements",
      state: "skipped"
    });
    expect(transitions).not.toContainEqual({
      id: "raiderio_rankings",
      state: "active"
    });
    expect(transitions).not.toContainEqual({
      id: "blizzard_achievements",
      state: "active"
    });
  });

  it("publishes only the searched raid's kills, wipes and parses", async () => {
    // A report found on the tier's nights can hold another raid's fights, and
    // those belong to the ordinary collection.
    const evidence = withStoredTier(store(tierRun));
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      kills: [
        foundKill("23", "The Eternal Palace", "palaceReport"),
        foundKill("21", "Crucible of Storms", "crucibleReport")
      ],
      wipes: [
        foundWipe("23", "The Eternal Palace", "palaceReport"),
        foundWipe("21", "Crucible of Storms", "crucibleReport")
      ],
      tierBests: [
        foundTierBest("23", "The Eternal Palace"),
        foundTierBest("21", "Crucible of Storms")
      ]
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const result = evidence.published.at(-1)!.result;
    expect(result.kills.map((kill) => kill.raidId)).toEqual(["23"]);
    expect(result.wipes.map((wipe) => wipe.raidId)).toEqual(["23"]);
    expect(result.tierBests.map((parse) => parse.raidId)).toEqual(["23"]);
  });

  it("places a combined zone's fights in their raid by boss", async () => {
    // Break caught (#492 review): Warcraft Logs files the opening Midnight
    // raids under one zone, `VS / DR / MQD`, which names no raid. Scoping by
    // zone name alone published nothing a Voidspire search found.
    const voidspire = supportedRaidCatalogue().find(
      (raid) => raid.raidName === "The Voidspire"
    )!;
    const evidence = store({
      ...run,
      mode: "tier_search",
      tierSearchRaidId: voidspire.raidId
    } as typeof run);
    const combined = (
      code: string,
      bossName: string,
      overrides: Record<string, unknown> = {}
    ) => ({
      ...foundKill("46", "VS / DR / MQD", code),
      bossName,
      journalBossId: null,
      killedAt: "2026-04-01T20:00:00.000Z",
      ...overrides
    });
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      kills: [
        combined("voidReport", "Imperator Averzian"),
        combined("dreamReport", "Chimaerus the Undreamt God")
      ],
      wipes: [
        {
          ...foundWipe("46", "VS / DR / MQD", "voidReport"),
          bossName: "Vorasius",
          journalBossId: null
        },
        {
          ...foundWipe("46", "VS / DR / MQD", "dreamReport"),
          bossName: "Chimaerus the Undreamt God",
          journalBossId: null
        }
      ],
      tierBests: [
        {
          ...foundTierBest("46", "VS / DR / MQD"),
          bossName: "Imperator Averzian"
        },
        {
          ...foundTierBest("46", "VS / DR / MQD"),
          bossName: "Chimaerus the Undreamt God"
        }
      ]
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const result = evidence.published.at(-1)!.result;
    expect(result.kills.map((kill) => kill.bossName)).toEqual([
      "Imperator Averzian"
    ]);
    expect(result.wipes.map((wipe) => wipe.bossName)).toEqual(["Vorasius"]);
    // The zone was read whole and counts as collected, so its other raids'
    // bests are kept too: dropped, no ordinary run would ask for them (#975).
    expect(result.tierBests.map((parse) => parse.bossName)).toEqual([
      "Imperator Averzian",
      "Chimaerus the Undreamt God"
    ]);
  });

  it("claims parses only for the fights it publishes", async () => {
    // Break caught (#492 review): an out-of-scope fight dropped from the kills
    // kept its URL in `parsedFightUrls`, so publishing restamped a stored,
    // unparsed kill of another raid as read and no later run parsed it.
    const evidence = withStoredTier(store(tierRun));
    const palace = foundKill("23", "The Eternal Palace", "palaceReport");
    const crucible = foundKill("21", "Crucible of Storms", "crucibleReport");
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      kills: [palace, crucible],
      parsedFightUrls: [palace.fightUrl, crucible.fightUrl]
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    // The gateway is told which raid's kills are this search's to parse.
    expect(
      planOf(getFirstKillReports)
        .parseGroups([palace, crucible])
        .groups.map((group) => group.reportCode)
    ).toEqual(["palaceReport"]);
    const result = evidence.published.at(-1)!.result;
    expect(result.parsedFightUrls).toEqual([palace.fightUrl]);
  });

  it("publishes an empty search as complete, carrying no history state, and settles nothing", async () => {
    const evidence = withStoredTier(store(tierRun));
    evidence.historicAliases = async () => [
      { region: "eu", realm: "silvermoon", name: "oldname" }
    ];
    const tiers = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await tiers(characterKey)),
      historyScanResumePage: 12,
      historyScanResumeBoundaryReportCode: "ordinaryBoundary",
      historicAliasProgress: []
    });
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      scanSkipped: true,
      tierSearch: { ...searched, recoveredKills: 0, recoveredWipes: 0 }
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    // A former name is the ordinary collection's to scan.
    expect(getFirstKillReports).toHaveBeenCalledTimes(1);
    expect(getFirstKillReports).toHaveBeenCalledWith(key, expect.anything());
    const result = evidence.published.at(-1)!.result as Record<string, unknown>;
    expect(result).toMatchObject({
      state: "complete",
      scanSkipped: true,
      limitationCode: null,
      parseLimitationCode: null,
      kills: [],
      wipes: []
    });
    expect(result).not.toHaveProperty("historyScanResumePage");
    expect(result).not.toHaveProperty("historicAliasProgress");
    expect(evidence.marked).toEqual([]);
    // The stage cannot settle a tier on republication either.
    expect(evidence.staged.get(run.id)).not.toHaveProperty("troubledRaidIds");
  });

  it("publishes a parse-capped search as partial, and marks no tier it parsed only in part", async () => {
    const evidence = withStoredTier(store(tierRun));
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      kills: [foundKill("23", "The Eternal Palace", "foundReport")],
      parseLimitation: {
        kind: "limitation" as const,
        code: "parse_request_cap" as const
      }
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(evidence.published.at(-1)?.result).toMatchObject({
      state: "partial",
      scanSkipped: true,
      limitationCode: null,
      parseLimitationCode: "parse_request_cap",
      kills: [expect.objectContaining({ raidId: "23" })]
    });
    expect(evidence.marked).toEqual([]);
  });

  it("publishes a capped ranked walk as a partial with a retry, leaving the history cursor alone", async () => {
    const evidence = withStoredTier(store(tierRun));
    const tiers = evidence.storedEvidenceTiers.bind(evidence);
    evidence.storedEvidenceTiers = async (characterKey) => ({
      ...(await tiers(characterKey)),
      historyScanResumePage: 12,
      historyScanResumeBoundaryReportCode: "ordinaryBoundary"
    });
    const successor = {
      journalRaidId: eternalPalace.raidId,
      zoneIds: [23],
      partitionIds: [1],
      acceptedFightKeys: ["foundReport:4"],
      zonesLoaded: true,
      zoneIndex: 0,
      encounterIds: [2299],
      encountersLoaded: true,
      encounterIndex: 0,
      metricIndex: 0,
      reportIndex: 2
    };
    const getFirstKillReports = vi.fn(async () => ({
      ...(await evidenceFound()),
      kills: [foundKill("23", "The Eternal Palace", "foundReport")],
      rankedBackfillCursor: successor,
      limitation: { kind: "limitation" as const, code: "request_cap" as const }
    }));

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    const result = evidence.published.at(-1)!.result as Record<string, unknown>;
    expect(result).toMatchObject({
      state: "partial",
      scanSkipped: true,
      limitationCode: "request_cap",
      rankedBackfillCursor: successor,
      kills: [expect.objectContaining({ raidId: "23" })]
    });
    expect(result.retryAfterAt).toBeInstanceOf(Date);
    expect(result).not.toHaveProperty("historyScanResumePage");
  });

  it("publishes a raid with no window to search as unsearchable, collecting nothing", async () => {
    const evidence = withStoredTier(
      store({ ...tierRun, tierSearchRaidId: "not-a-raid" } as typeof run)
    );
    const getFirstKillReports = vi.fn(evidenceFound);

    await handlerWith(evidence, getFirstKillReports).execute(run.id);

    expect(getFirstKillReports).not.toHaveBeenCalled();
    expect(evidence.published.at(-1)?.result).toMatchObject({
      state: "partial",
      scanSkipped: true,
      limitationCode: "unavailable",
      kills: []
    });
    // Asked for and not run: the tier is named, and what it found is null.
    expect(evidence.costs.at(-1)?.tierSearch).toEqual({
      raidId: "not-a-raid",
      outcome: null,
      requests: null,
      guilds: null,
      reportsHydrated: null,
      recoveredKills: null,
      recoveredWipes: null
    });
  });
});

/** The one `evidence_job` record's non-zero stages, and the sum of them. */
function expectBestEffort(
  logged: readonly Record<string, unknown>[],
  counted: Record<string, number>
) {
  const record = evidenceJobs(logged).at(-1)!;
  const failures = record.bestEffortFailures as Record<string, number>;
  expect(
    Object.fromEntries(Object.entries(failures).filter(([, count]) => count))
  ).toEqual(counted);
  expect(record.bestEffortFailureTotal).toBe(
    Object.values(counted).reduce((sum, count) => sum + count, 0)
  );
  expect(JSON.stringify(record)).not.toContain("PRIVATE");
}

function evidenceJobs(logged: readonly Record<string, unknown>[]) {
  return logged.filter((record) => record.event === "evidence_job");
}

describe("counting swallowed best-effort failures (#872)", () => {
  const azsharaKill = {
    raidSlug: "the-eternal-palace",
    bossSlug: "queen-azshara",
    firstDefeated: "2020-01-21T19:34:00.000Z",
    guild: { name: "SeriouslyCasual", realm: "silvermoon", region: "eu" }
  };
  const boom = async (): Promise<never> => {
    throw new Error("PRIVATE");
  };
  const identity = {
    kind: "identity" as const,
    key,
    displayName: "Rinn",
    characterId: 40989140
  };

  function phasedStore() {
    const evidence = store();
    evidence.listPhases = async () =>
      fullEvidencePhasePlan().map((id, ordinal) => ({
        id,
        ordinal,
        state: "pending" as const,
        startedAt: null,
        completedAt: null,
        limitationCode: null
      }));
    evidence.recordPhaseTransitions = async () => undefined;
    evidence.recordWarcraftLogsCharacterId = async () => undefined;
    evidence.emptyAttendanceSearches = async () => [];
    evidence.recordEmptyAttendanceSearches = async () => undefined;
    return evidence;
  }

  function build(
    evidence: ReturnType<typeof store>,
    overrides: Record<string, unknown> = {},
    warcraftLogs: Record<string, unknown> = {}
  ) {
    const logged: Record<string, unknown>[] = [];
    const handler = handlerFor({
      evidence,
      logger: recordingLogger((record) => logged.push(record)),
      pointsReserve: 0,
      raiderio: {
        getMythicBossRankings: vi.fn(),
        getHistoricMythicKills: vi.fn(async () => ({
          kind: "evidence",
          kills: [azsharaKill]
        }))
      },
      blizzard: { getCompletedAchievements: vi.fn(async () => []) },
      warcraftLogs: {
        ...openGate,
        resolveCharacter: vi.fn(async () => identity),
        getFirstKillReports: vi.fn(async () => ({
          kind: "evidence",
          parsedFightUrls: [],
          kills: [],
          wipes: [],
          tierBests: [],
          troubledRaidIds: { parses: [], tierBests: [] },
          attendanceSearchedEmpty: [
            { at: azsharaKill.firstDefeated, guild: azsharaKill.guild }
          ]
        })),
        ...warcraftLogs
      },
      ...overrides
    } as unknown as Parameters<typeof handlerFor>[0]);
    return { handler, logged };
  }

  it.each<
    [
      string,
      Record<string, number>,
      (evidence: ReturnType<typeof store>) => void,
      Record<string, unknown>?,
      Record<string, unknown>?
    ]
  >([
    // Also shows a healthy run's own phase moves are never refused.
    ["nothing", {}, () => undefined],
    [
      "the phase list",
      { list_phases: 1 },
      (evidence) => void (evidence.listPhases = boom)
    ],
    [
      "a corrupt phase projection",
      { phase_ledger: 1 },
      (evidence) => {
        const list = evidence.listPhases!;
        evidence.listPhases = async (id) => {
          const phases = await list(id);
          return [...phases, phases[0]!];
        };
      }
    ],
    [
      "the character id write",
      { wcl_character_id: 1 },
      (evidence) => void (evidence.recordWarcraftLogsCharacterId = boom)
    ],
    [
      "the empty search read",
      { empty_searches_read: 1 },
      (evidence) => void (evidence.emptyAttendanceSearches = boom)
    ],
    [
      "the empty search write",
      { empty_searches_write: 1 },
      (evidence) => void (evidence.recordEmptyAttendanceSearches = boom)
    ],
    [
      "the identity lookup",
      { wcl_identity: 1 },
      () => undefined,
      {},
      { resolveCharacter: boom }
    ],
    [
      "the achievements read",
      { blizzard_achievements: 1 },
      () => undefined,
      { blizzard: { getCompletedAchievements: boom } }
    ]
  ])(
    "counts one failure at one stage when it is %s",
    async (_name, counted, fail, overrides, warcraftLogs) => {
      const evidence = phasedStore();
      fail(evidence);
      const { handler, logged } = build(evidence, overrides, warcraftLogs);

      await handler.execute(run.id);

      expect(evidence.published[0]?.result.state).toBe("complete");
      expect(evidence.failed).toEqual([]);
      expectBestEffort(logged, counted);
    }
  );

  it("counts a failed closing allowance read", async () => {
    const evidence = phasedStore();
    let reads = 0;
    const { handler, logged } = build(
      evidence,
      {},
      {
        getRateLimit: async () =>
          ++reads === 1 ? openGate.getRateLimit() : boom()
      }
    );

    await handler.execute(run.id);

    expect(evidence.published).toHaveLength(1);
    expectBestEffort(logged, { closing_allowance: 1 });
  });

  it("counts one lost phase write once, and the next one carries it", async () => {
    // Break caught: a lost write that left the phase where it was would have
    // the ledger refuse later moves, and the step would never read as done.
    const evidence = phasedStore();
    let writes = 0;
    let lost: readonly { id: string; state: string }[] = [];
    let next: readonly { id: string; state: string }[] = [];
    evidence.recordPhaseTransitions = async (_runId, phases) => {
      writes += 1;
      if (writes === 3) next = phases;
      if (writes !== 2) return;
      lost = phases;
      throw new Error("PRIVATE");
    };
    const { handler, logged } = build(evidence);

    await handler.execute(run.id);

    expect(lost).not.toHaveLength(0);
    expect(next).toEqual(expect.arrayContaining([...lost]));
    expect(evidence.published[0]?.result.state).toBe("complete");
    expectBestEffort(logged, { phase_ledger: 1 });
  });

  it("does not count moves refused because of an earlier attempt's state", async () => {
    // Break caught: a deploy leaves the active phase `cancelled`, which the
    // ledger never reopens, so every retry after a deploy would read as a
    // failure. A write lost during such a retry is still one.
    const cancelledStore = () => {
      const evidence = phasedStore();
      const list = evidence.listPhases!;
      evidence.listPhases = async (id) =>
        (await list(id)).map((phase) =>
          phase.id === "warcraft_logs_history"
            ? { ...phase, state: "cancelled" as const }
            : phase
        );
      return evidence;
    };
    const healthy = build(cancelledStore());
    await healthy.handler.execute(run.id);
    expectBestEffort(healthy.logged, {});

    const failing = cancelledStore();
    let writes = 0;
    failing.recordPhaseTransitions = async () => {
      if (++writes === 1) throw new Error("PRIVATE");
    };
    const lost = build(failing);
    await lost.handler.execute(run.id);
    expectBestEffort(lost.logged, { phase_ledger: 1 });
  });

  it("does not count a skipped phase that a former name's scan revisits", async () => {
    // Break caught: the ledger never reopens a phase it skipped, so a healthy
    // run over two names would read as a failure though every write landed.
    const evidence = phasedStore();
    const former = {
      region: "eu",
      realm: "old-realm",
      name: "former"
    } as const;
    evidence.historicAliases = async () => [former];
    const { handler, logged } = build(
      evidence,
      {},
      {
        getFirstKillReports: vi.fn(
          async (
            requested: { name: string },
            options: { onRequest?: (request: unknown) => void }
          ) => {
            for (const query of requested.name === former.name
              ? ["zone_rankings"]
              : ["history_scan", "ranking_identities"])
              options.onRequest?.({ query, limited: false, durationMs: 0 });
            return {
              kind: "evidence",
              parsedFightUrls: [],
              kills: [],
              wipes: [],
              tierBests: [],
              troubledRaidIds: { parses: [], tierBests: [] }
            };
          }
        )
      }
    );

    await handler.execute(run.id);

    expect(evidence.published).toHaveLength(1);
    expectBestEffort(logged, {});
  });

  it("counts nothing for a run that was cancelled", async () => {
    // Break caught: a deploy aborts the run, every step then fails because of
    // it, and each deploy would read as a burst of lost cache writes.
    const evidence = phasedStore();
    const controller = new AbortController();
    const abortThenFail = async (): Promise<never> => {
      controller.abort();
      throw new Error("PRIVATE");
    };
    evidence.recordWarcraftLogsCharacterId = abortThenFail;
    evidence.recordPhaseTransitions = async () => {
      if (controller.signal.aborted) throw new Error("PRIVATE");
    };
    const { handler, logged } = build(evidence);

    await handler
      .execute(
        { runId: run.id },
        { attempt: 1, maxAttempts: 5, signal: controller.signal }
      )
      .catch(() => undefined);

    expect(evidenceJobs(logged).at(-1)?.outcome).toBe("cancelled");
    expectBestEffort(logged, {});
  });

  it("starts every attempt from zero", async () => {
    const evidence = phasedStore();
    evidence.listPhases = boom;
    const { handler, logged } = build(evidence);
    const context = (attempt: number) => ({
      attempt,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    await handler.execute({ runId: run.id }, context(1));
    expectBestEffort(logged, { list_phases: 1 });
    evidence.staged.clear();
    evidence.listPhases = phasedStore().listPhases!;
    await handler.execute({ runId: run.id }, context(2));

    expect(evidenceJobs(logged)).toHaveLength(2);
    expectBestEffort(logged, {});
  });
});

describe("a report that can never be read (#850)", () => {
  // The real client over a local fake, so what the gateway marks and what the
  // policy reads are tested as one. A whole scan that finishes, so the parse
  // side alone decides whether the run asks to be collected again.
  const at = "2026-09-13T12:01:00.000Z";
  const refusal = (message: string) => async () =>
    Response.json({ errors: [{ message }] });
  const missing = refusal("This report does not exist.");
  const unrankedZone = refusal("Unable to load rankings data for this zone.");
  const throttle = async () => new Response("", { status: 429 });
  const hang = () => new Promise<Response>(() => undefined);
  const actors = [
    { id: 7, name: "Rinn", server: "Silvermoon", type: "Player" }
  ];

  async function collect(
    answers: Readonly<Record<string, () => Promise<Response>>>
  ) {
    const codes = Object.keys(answers);
    const asked: string[] = [];
    const client = createWarcraftLogsClient({
      clientId: "id",
      clientSecret: "secret",
      requestDeadlineMs: 50,
      fetch: async (input, init) => {
        if (String(input).endsWith("/oauth/token")) {
          return Response.json({ access_token: "t", expires_in: 3_600 });
        }
        const { query, variables } = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, string>;
        };
        if (query.includes("ReportFightParses")) {
          asked.push(variables.code!);
          return answers[variables.code!]!();
        }
        if (query.includes("ReportActors")) {
          return Response.json({
            data: {
              reportData: Object.fromEntries(
                Object.entries(variables).map(([name, code]) => [
                  name.replace("code", "report"),
                  { code, masterData: { actors } }
                ])
              )
            }
          });
        }
        return Response.json({
          data: {
            characterData: {
              character: {
                server: { normalizedName: "Silvermoon" },
                recentReports: {
                  data: codes.map((code) => ({
                    code,
                    startTime: Date.parse("2024-10-01T20:00:00.000Z"),
                    guild: null,
                    zone: { id: 38, name: "Nerub-ar Palace", encounters: [] },
                    fights: [
                      {
                        id: 1,
                        encounterID: 2922,
                        name: "Queen Ansurek",
                        startTime: 0,
                        endTime: 1_000,
                        kill: true,
                        difficulty: 5,
                        friendlyPlayers: [7],
                        gameZone: { id: 2657, name: "Nerub-ar Palace" }
                      }
                    ]
                  })),
                  has_more_pages: false
                }
              }
            }
          }
        });
      }
    });
    const evidence = store();
    evidence.collectedTierZones = async () => [["38", at]];
    await handlerFor({
      evidence,
      warcraftLogs: {
        ...openGate,
        getFirstKillReports: client.getFirstKillReports
      },
      now: () => new Date(at)
    }).execute(run.id);
    expect(asked.sort()).toEqual(codes.sort());
    const published = evidence.published[0]!.result;
    expect(published).toMatchObject({ state: "partial", limitationCode: null });
    expect(published.kills).toHaveLength(codes.length);
    expect(published.parsedFightUrls).toEqual([]);
    // The tier must not settle on a report nobody read.
    expect(evidence.marked).not.toContainEqual({
      raidId: "2657",
      domain: "parses"
    });
    return published;
  }

  it.each([
    ["missing", missing],
    ["in a zone nobody is ranked in", unrankedZone]
  ])("schedules no run for a report that is %s", async (_name, answer) => {
    // Break caught: `parse_unavailable` retries in 15 minutes and the resume
    // sweep has no attempt limit, so a report the scan kept finding kept the
    // character collecting without end.
    const published = await collect({ gone: answer });

    expect(published).not.toHaveProperty("retryAfterAt");
    expect(published.parseLimitationCode).toBe("parse_unavailable");
  });

  it("still retries an HTTP 404, which is the API's and not the report's", async () => {
    const published = await collect({
      only: async () => new Response("", { status: 404 })
    });

    expect(published.parseLimitationCode).toBe("parse_unavailable");
    expect(published.retryAfterAt).toEqual(
      new Date("2026-09-13T12:16:00.000Z")
    );
  });

  it.each([
    ["a rate limit", throttle, "a", "b"],
    ["a rate limit first", throttle, "b", "a"],
    ["a timeout", hang, "a", "b"],
    ["a timeout first", hang, "b", "a"]
  ])(
    "still retries a missing report beside %s",
    async (_name, answer, gone, failed) => {
      const published = await collect({ [gone]: missing, [failed]: answer });

      expect(published.retryAfterAt).toEqual(
        new Date("2026-09-13T12:16:00.000Z")
      );
    }
  );
});
