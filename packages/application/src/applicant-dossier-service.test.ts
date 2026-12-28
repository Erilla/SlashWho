import type { StructuredLogger } from "./log-levels";
import type { SearchService } from "./search-service";
import type {
  CompletedCharacterEvidence,
  DossierCharacterEvidence,
  GroupRead,
  GroupReadRepository,
  DiscoveryRun,
  DiscoveryQueue,
  EvidenceRunPhase,
  EvidenceRunProgress,
  Repositories,
  StoredCharacterMythicKill,
  StoredCharacterMythicWipe,
  StoredCharacterRaiderIoFirstKill,
  StoredCharacterTierBestParse,
  StoredSnapshot
} from "@slashwho/database";
import type { WarcraftLogsGateway } from "@slashwho/warcraftlogs";
import type { BlizzardGateway } from "@slashwho/blizzard";
import { createRaiderIoClient, type RaiderIoGateway } from "@slashwho/raiderio";
import {
  applicantDossierSchema,
  type ApplicantDossier,
  type CharacterKey
} from "@slashwho/contracts";
import { supportedRaidCatalogue, toRaiderIoUrl } from "@slashwho/domain";
import { describe, expect, it, vi } from "vitest";

import { applicationConfigSchema } from "./config";
import { decryptCredential } from "./credential-encryption";
import { createApplicantDossierService } from "./applicant-dossier-service";
import { limitationRecovery } from "./dossier-limitations";
import { retryDelayMsFor } from "./limitation-retry-policy";
import { createMeasurementScope } from "./measurement";
import { attributeThrottlesTo } from "./throttle-attribution";
import { createSearchService } from "./search-service";
import { groupReadFromMocks } from "./test-support/group-read-from-mocks";

const encryptionKey = Buffer.alloc(32, "k");

/** A reserved run's key is the visitor's pair, encrypted, and never plain. */
function expectVisitorCiphertext(credentials: unknown): void {
  const pair = credentials as {
    wclClientIdEncrypted?: string;
    wclClientSecretEncrypted?: string;
    accountId?: string;
  } | null;
  if (!pair?.wclClientIdEncrypted || !pair.wclClientSecretEncrypted)
    throw new Error("expected encrypted visitor credentials");
  expect(pair.accountId).toBeUndefined();
  expect(JSON.stringify(pair)).not.toContain("visitor-id");
  expect(JSON.stringify(pair)).not.toContain("visitor-secret");
  expect(decryptCredential(pair.wclClientIdEncrypted, encryptionKey)).toBe(
    "visitor-id"
  );
  expect(decryptCredential(pair.wclClientSecretEncrypted, encryptionKey)).toBe(
    "visitor-secret"
  );
}
const root = { region: "eu", realm: "silvermoon", name: "ryii" } as const;
const alt = { region: "eu", realm: "silvermoon", name: "ryalts" } as const;
const third = { region: "eu", realm: "silvermoon", name: "third" } as const;
const headers = new Headers({ "x-real-ip": "203.0.113.8" });
const raiderUrl = "https://raider.io/characters/eu/silvermoon/ryii";

function storedSnapshot(
  characters: StoredSnapshot["characters"] = [
    {
      characterId: "10000000-0000-4000-8000-000000000001",
      key: root,
      displayName: "Ryii",
      className: "Mage",
      level: 80,
      guild: null,
      raiderIoUrl: raiderUrl,
      source: "input",
      displayOrder: 0
    },
    {
      characterId: "10000000-0000-4000-8000-000000000002",
      key: alt,
      displayName: "Ryalts",
      className: "Priest",
      level: 80,
      guild: null,
      raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
      source: "fingerprint",
      displayOrder: 1
    }
  ]
): StoredSnapshot {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    runId: "00000000-0000-4000-8000-000000000002",
    rootKey: root,
    state: "complete",
    limitationCode: null,
    refreshedAt: new Date("2026-09-11T12:00:00.000Z"),
    characterCount: characters.length,
    characters
  };
}

/** A stored publication as the database hands it to a dossier read. */
function dossierEvidenceOf(
  completed: CompletedCharacterEvidence
): DossierCharacterEvidence {
  return {
    ...completed,
    snapshotRunId: completed.run.id,
    raiderIoFirstKills: (completed.raiderIoFirstKills ?? []).map(
      ({ encounter, ...kill }) => {
        if (!encounter) return { ...kill, encounter };
        const { members, roleCounts, ...summary } = encounter;
        void roleCounts;
        return {
          ...kill,
          encounter: {
            ...summary,
            rosterShown:
              encounter.rosterState === "available" && members.length > 0
          }
        };
      }
    )
  };
}

function withGroupRead(repositories: Repositories): GroupRead {
  const snapshot = storedSnapshot();
  const ids = new Map(
    snapshot.characters.map((c) => [JSON.stringify(c.key), c.characterId])
  );
  const graph: GroupRead["graph"] = {
    characters: new Map(snapshot.characters.map((c) => [c.characterId, c])),
    idOf: (key) => ids.get(JSON.stringify(key)),
    groupOf: new Map(snapshot.characters.map((c) => [c.characterId, "group"])),
    links: [
      {
        a: snapshot.characters[0]!.characterId,
        b: snapshot.characters[1]!.characterId,
        strength: "fingerprint"
      }
    ],
    manual: [],
    undiscoveredManualTargets: [],
    discoveredExclusions: [],
    suppressed: new Set(),
    rejectedPairs: new Set(),
    expiredOwnLinks: new Map(),
    warcraftLogsIds: new Map(),
    sharedIdentity: (id) => new Set([id]),
    latestSnapshot: new Map([[snapshot.characters[0]!.characterId, snapshot]]),
    snapshotMembers: new Map([
      [
        snapshot.characters[0]!.characterId,
        snapshot.characters.map((c) => c.characterId)
      ]
    ]),
    snapshotSources: new Map([
      [
        snapshot.characters[0]!.characterId,
        new Map(snapshot.characters.map((c) => [c.characterId, c.source]))
      ]
    ])
  };
  const group: GroupRead = {
    groupId: "group",
    rejected: [],
    storedMemberIds: [...graph.characters.keys()],
    graph,
    ownSnapshot: snapshot,
    snapshots: [snapshot],
    runs: [],
    sweepStates: [],
    negativeUntil: null,
    activeEvidenceKeys: []
  };
  Object.assign(repositories, {
    groupReads: { read: vi.fn().mockResolvedValue(group) }
  });
  return group;
}

function fixture(
  options: {
    snapshot?: StoredSnapshot | null;
    characterCap?: number;
    warcraftLogsRequestCap?: number;
    providerConcurrency?: number;
    additionalKills?: readonly StoredCharacterMythicKill[];
    wipes?: readonly StoredCharacterMythicWipe[];
    tierBests?: readonly StoredCharacterTierBestParse[];
    includeCachedKills?: boolean;
    evidenceStatus?: "complete" | "partial";
    wipeCapable?: boolean;
    evidenceLimitationCode?: string | null;
    evidenceParseLimitationCode?: string | null;
    evidenceParseLimitationCodesSeen?: readonly string[];
    evidenceRaiderIoLimitationCode?: string | null;
    evidenceKillScanSkipped?: boolean;
    raiderIoFirstKills?: readonly StoredCharacterRaiderIoFirstKill[];
    omittedInvalidTimestamp?: boolean;
    evidenceCompletedAt?: Date;
    /** When the last run said the next read may collect again. */
    evidenceRetryAfterAt?: Date;
    /** When a capped tier search is next due to continue. */
    tierSearchResumesAt?: Date;
    storedEvidence?: boolean;
    /**
     * A discovery run for the key is queued or running, as it is straight after
     * a search. The initial read collects nothing for a character without one.
     */
    activeDiscoveryRun?: boolean;
    historicWorldRank?: number | null;
    historicRankCheckedAt?: string | null;
    storedCuttingEdges?: readonly {
      achievementId: string;
      completedAt: string;
    }[];
    cuttingEdgesCollected?: boolean;
    gatheringCharacter?: CharacterKey | null;
    /** A limitation recorded on the run that is collecting right now. */
    activeLimitationCode?: string | null;
    /** Fresh stored evidence with a refresh collecting over it right now. */
    refreshingCharacter?: CharacterKey | null;
    /** What the run collecting right now was reserved to do. */
    activeMode?: "full" | "tier_search";
    /** The run collecting right now was reserved as a light refresh. */
    activeLightRefresh?: boolean;
    /** The phase ledger `listPhases` returns for the active run. */
    activePhases?: readonly EvidenceRunPhase[];
    onCacheEvent?: (source: string, event: string) => void;
    logger?: StructuredLogger;
    tierSearches?: readonly {
      key: CharacterKey;
      raidId: string;
      status: "queued" | "running" | "complete" | "partial" | "failed";
      createdAt: Date;
      runId?: string;
    }[];
    /** What `readRunProgress` reports for the runs a page watches. */
    runProgress?: readonly EvidenceRunProgress[];
  } = {}
) {
  // One reading of the clock per fixture. The reservation mock runs once per
  // read, so reading the clock inside it let two concurrent reads of the same
  // evidence report completedAt values a millisecond apart.
  const evidenceCompletedAt = options.evidenceCompletedAt ?? new Date();
  const runsCreate = vi.fn();
  const enqueueCharacterEvidence = vi.fn().mockResolvedValue("evidence-job");
  const promoteCharacterEvidence = vi.fn().mockResolvedValue(undefined);
  const markEnqueued = vi.fn().mockResolvedValue(undefined);
  const cachedKills: readonly StoredCharacterMythicKill[] = [
    {
      id: "10000000-0000-4000-8000-000000000011",
      raidId: "42",
      raidName: "Nerub-ar Palace",
      bossId: "1234",
      bossName: "Queen Ansurek",
      journalBossId: null,
      bossOrder: 8,
      killedAt: "2024-10-01T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/example",
      fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9",
      guild: { name: "Example Guild", realm: "silvermoon" },
      historicWorldRank:
        options.historicWorldRank === undefined ? 2 : options.historicWorldRank,
      historicRankCheckedAt: options.historicRankCheckedAt ?? null,
      parsesReadAt: null,
      performance: {
        damage: { state: "unavailable" },
        healing: { state: "unavailable" },
        bossDamage: { state: "unavailable" }
      }
    }
  ];
  const repositories = {
    snapshots: {
      getCurrent: vi
        .fn()
        .mockResolvedValue(
          "snapshot" in options ? options.snapshot : storedSnapshot()
        ),
      create: vi.fn(),
      createAndFinishFingerprintSweep: vi.fn(),
      find: vi.fn(),
      listHistory: vi.fn()
    },
    manualConnections: {
      add: vi.fn().mockResolvedValue("added"),
      list: vi.fn().mockResolvedValue([]),
      listDiscoveredExclusions: vi.fn().mockResolvedValue([]),
      setDiscoveredExcluded: vi.fn().mockResolvedValue("updated"),
      setExcluded: vi.fn().mockResolvedValue("updated"),
      remove: vi.fn().mockResolvedValue("removed")
    },
    runs: {
      create: runsCreate,
      findActive: vi
        .fn()
        .mockResolvedValue(
          options.activeDiscoveryRun ? { id: "discovery-run" } : null
        )
    },
    evidence: {
      listPhases: vi
        .fn()
        .mockImplementation(async (runId: string) =>
          runId === "10000000-0000-4000-8000-000000000013"
            ? (options.activePhases ?? [])
            : []
        ),
      historicAliasesOf: vi.fn().mockResolvedValue([]),
      // Nothing settled by default: no clean scan and no terminal tier, so a
      // stale read queues the full run it always has.
      storedEvidenceTiers: vi.fn().mockResolvedValue({ kills: [], wipes: [] }),
      terminalTiers: vi.fn().mockResolvedValue([]),
      hydratedFightUrls: vi.fn().mockResolvedValue([]),
      collectedTierZones: vi.fn().mockResolvedValue([]),
      lastRaiderIoRecoveryAt: vi.fn().mockResolvedValue(null),
      markLightRefresh: vi.fn().mockResolvedValue(undefined),
      addHistoricAlias: vi.fn().mockResolvedValue("added"),
      removeHistoricAlias: vi.fn().mockResolvedValue("removed"),
      latestTierSearches: vi.fn().mockResolvedValue(options.tierSearches ?? []),
      readRunProgress: vi.fn().mockResolvedValue(options.runProgress ?? []),
      recordHistoricRankLookups: vi
        .fn()
        .mockImplementation(
          async (
            lookups: readonly { killId: string; rank: number | null }[],
            checkedAt: Date
          ) => {
            for (const { killId, rank } of lookups) {
              const kill = cachedKills.find((item) => item.id === killId);
              if (!kill) continue;
              kill.historicWorldRank = rank;
              kill.historicRankCheckedAt = checkedAt.toISOString();
            }
          }
        ),
      reserve: vi.fn().mockImplementation(async ({ key }) => ({
        kind: options.gatheringCharacter === key ? "active" : "fresh",
        tierSearchResumesAt: options.tierSearchResumesAt ?? null,
        active:
          options.gatheringCharacter === key ||
          options.refreshingCharacter === key
            ? {
                id: "10000000-0000-4000-8000-000000000013",
                key,
                queueJobId: "evidence-job",
                status: "running",
                attempt: 1,
                limitationCode: options.activeLimitationCode ?? null,
                parseLimitationCode: null,
                mode: options.activeMode ?? "full",
                ...(options.activeLightRefresh ? { lightRefresh: true } : {}),
                errorCode: null,
                createdAt: new Date("2026-09-11T12:00:00.000Z"),
                startedAt: new Date("2026-09-11T12:00:00.000Z"),
                completedAt: null
              }
            : null,
        run: {
          id: "10000000-0000-4000-8000-000000000012",
          key,
          queueJobId: "evidence-job",
          status: options.evidenceStatus ?? "complete",
          attempt: 1,
          limitationCode:
            "evidenceLimitationCode" in options
              ? (options.evidenceLimitationCode ?? null)
              : options.evidenceStatus === "partial"
                ? "request_cap"
                : null,
          parseLimitationCode: options.evidenceParseLimitationCode ?? null,
          errorCode: null,
          createdAt: new Date("2026-09-11T12:00:00.000Z"),
          startedAt: new Date("2026-09-11T12:00:00.000Z"),
          completedAt: evidenceCompletedAt
        },
        completed: {
          run: {
            id: "10000000-0000-4000-8000-000000000012",
            key,
            queueJobId: "evidence-job",
            status: options.evidenceStatus ?? "complete",
            attempt: 1,
            limitationCode:
              "evidenceLimitationCode" in options
                ? (options.evidenceLimitationCode ?? null)
                : options.evidenceStatus === "partial"
                  ? "request_cap"
                  : null,
            parseLimitationCode: options.evidenceParseLimitationCode ?? null,
            ...(options.evidenceRaiderIoLimitationCode
              ? {
                  raiderIoLimitationCode: options.evidenceRaiderIoLimitationCode
                }
              : {}),
            ...(options.evidenceKillScanSkipped
              ? { killScanSkipped: true }
              : {}),
            ...(options.evidenceParseLimitationCodesSeen
              ? {
                  parseLimitationCodesSeen:
                    options.evidenceParseLimitationCodesSeen
                }
              : {}),
            omittedInvalidTimestamp: options.omittedInvalidTimestamp ?? false,
            retryAfterAt: options.evidenceRetryAfterAt ?? null,
            errorCode: null,
            createdAt: new Date("2026-09-11T12:00:00.000Z"),
            startedAt: new Date("2026-09-11T12:00:00.000Z"),
            completedAt: evidenceCompletedAt
          },
          kills: [
            ...(options.includeCachedKills === false ? [] : cachedKills),
            ...(options.additionalKills ?? [])
          ],
          wipes: options.wipes ?? [],
          tierBests: options.tierBests ?? [],
          ...(options.raiderIoFirstKills
            ? { raiderIoFirstKills: options.raiderIoFirstKills }
            : {}),
          cuttingEdges: options.storedCuttingEdges ?? [],
          cuttingEdgesCollected: options.cuttingEdgesCollected ?? false,
          wipeCapable: options.wipeCapable ?? true
        }
      })),
      getCompleted: vi.fn().mockImplementation(async (key) =>
        options.storedEvidence === false
          ? null
          : {
              run: {
                id: "10000000-0000-4000-8000-000000000012",
                key,
                queueJobId: "evidence-job",
                status: options.evidenceStatus ?? "complete",
                attempt: 1,
                limitationCode:
                  "evidenceLimitationCode" in options
                    ? (options.evidenceLimitationCode ?? null)
                    : options.evidenceStatus === "partial"
                      ? "request_cap"
                      : null,
                parseLimitationCode:
                  options.evidenceParseLimitationCode ?? null,
                errorCode: null,
                createdAt: new Date("2026-09-11T12:00:00.000Z"),
                startedAt: new Date("2026-09-11T12:00:00.000Z"),
                completedAt: evidenceCompletedAt
              },
              kills: [
                ...(options.includeCachedKills === false ? [] : cachedKills),
                ...(options.additionalKills ?? [])
              ],
              wipes: options.wipes ?? [],
              tierBests: options.tierBests ?? [],
              cuttingEdges: options.storedCuttingEdges ?? [],
              cuttingEdgesCollected: options.cuttingEdgesCollected ?? false,
              wipeCapable: options.wipeCapable ?? true
            }
      ),
      markEnqueued
    },
    recentSearches: {
      record: vi.fn().mockResolvedValue(undefined),
      listRecent: vi.fn().mockResolvedValue([])
    },
    suppressions: { isActive: vi.fn().mockResolvedValue(false) }
  } as unknown as Repositories & { groupReads: GroupReadRepository };
  // Dossier reads resolve from the group read only (#932): the mocks answer
  // it with the group their snapshots and manual connections make.
  repositories.groupReads = groupReadFromMocks(repositories);
  // The yes/no check answers as getCompleted's implementation would, without
  // counting as a load (#820).
  repositories.evidence.hasCompleted = vi.fn(async (key: CharacterKey) => {
    const answer = vi
      .mocked(repositories.evidence.getCompleted)
      .getMockImplementation();
    return ((await answer?.(key)) ?? null) !== null;
  });
  // The set-based read answers as getCompleted's implementation would,
  // without counting as a hydration (#939).
  repositories.evidence.collectedKeys = vi.fn(
    async (keys: readonly CharacterKey[]) => {
      const answer = vi
        .mocked(repositories.evidence.getCompleted)
        .getMockImplementation();
      const found: CharacterKey[] = [];
      for (const key of keys)
        if ((await answer?.(key))?.run.completedAt) found.push(key);
      return found;
    }
  );
  // What a dossier reads of a publication is part of what is stored for it.
  repositories.evidence.getDossierEvidence = vi.fn(async (key) => {
    const completed = await repositories.evidence.getCompleted(key);
    return completed && dossierEvidenceOf(completed);
  });
  repositories.evidence.snapshotRunIds = vi.fn(
    async (keys: readonly CharacterKey[]) =>
      (
        await Promise.all(
          keys.map(async (key) => {
            // The reservation's own answer, without counting as one.
            const { completed } = await vi
              .mocked(repositories.evidence.reserve)
              .getMockImplementation()!({ key } as never);
            return completed ? [{ key, runId: completed.run.id }] : [];
          })
        )
      ).flat()
  );
  repositories.evidence.bossEvidence = vi.fn(
    async (runIds: readonly string[]) =>
      new Map(
        runIds.map((runId) => [
          runId,
          {
            kills: [
              ...(options.includeCachedKills === false ? [] : cachedKills),
              ...(options.additionalKills ?? [])
            ],
            wipes: options.wipes ?? [],
            raiderIoFirstKills: options.raiderIoFirstKills ?? []
          }
        ])
      )
  );
  const search = {
    create: vi.fn().mockResolvedValue({
      kind: "character",
      character: { character: { name: "Ryii" } }
    })
  } as unknown as Pick<SearchService, "create">;
  const warcraftLogs = {
    getFirstKillReports: vi.fn().mockResolvedValue({
      kind: "evidence",
      kills: [
        {
          raidId: "42",
          raidName: "Nerub-ar Palace",
          bossId: "1234",
          bossName: "Queen Ansurek",
          bossOrder: 8,
          killedAt: "2024-10-01T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/example",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=9",
          guild: { name: "Example Guild", realm: "silvermoon" },
          historicWorldRank: null
        }
      ]
    })
  } as unknown as Pick<WarcraftLogsGateway, "getFirstKillReports">;
  const blizzard = {
    getCompletedAchievements: vi.fn().mockResolvedValue([
      {
        achievementId: "40254",
        completedAt: "2025-01-14T20:30:00.000Z"
      }
    ])
  } as unknown as Pick<BlizzardGateway, "getCompletedAchievements">;
  const raiderio = {
    getCharacter: vi.fn().mockResolvedValue({
      key: root,
      displayName: "Ryii",
      className: "Mage",
      level: 80,
      ownerId: null,
      profileGuess: null,
      declaredMain: null,
      guild: null,
      isTournamentProfile: false
    }),
    getMythicBossRankings: vi.fn().mockResolvedValue({
      kind: "rankings",
      rows: [
        {
          rank: 2,
          guildName: "Example Guild",
          guildRealm: "silvermoon",
          guildRegion: "eu",
          firstDefeated: "2024-10-01T20:00:00.000Z"
        }
      ]
    })
  } as unknown as Pick<
    RaiderIoGateway,
    "getMythicBossRankings" | "getCharacter"
  >;
  const config = applicationConfigSchema.parse({
    BOT_API_KEY: "b".repeat(32),
    RATE_LIMIT_HASH_SECRET: "r".repeat(32),
    ...(options.characterCap === undefined
      ? {}
      : { DOSSIER_CHARACTER_CEILING: options.characterCap }),
    ...(options.warcraftLogsRequestCap === undefined
      ? {}
      : { DOSSIER_WARCRAFT_LOGS_REQUEST_CAP: options.warcraftLogsRequestCap }),
    ...(options.providerConcurrency === undefined
      ? {}
      : { DOSSIER_PROVIDER_CONCURRENCY: options.providerConcurrency })
  });
  const dossiers = createApplicantDossierService({
    repositories,
    search,
    queue: { enqueueCharacterEvidence, promoteCharacterEvidence },
    blizzard,
    raiderio,
    config,
    evidenceJobCredentialEncryptionKey: encryptionKey,
    onCacheEvent: options.onCacheEvent,
    ...(options.logger ? { logger: options.logger } : {})
  });
  return {
    dossiers,
    repositories,
    runsCreate,
    enqueueCharacterEvidence,
    promoteCharacterEvidence,
    markEnqueued,
    search,
    warcraftLogs,
    blizzard,
    raiderio
  };
}

function raidWithKill(firstKill: Record<string, unknown>) {
  return expect.objectContaining({
    raidId: "1273",
    bosses: expect.arrayContaining([
      expect.objectContaining({
        state: "kill",
        firstKills: expect.arrayContaining([expect.objectContaining(firstKill)])
      })
    ])
  });
}

describe("a stale dossier read (#540)", () => {
  const settledFight = "https://www.warcraftlogs.com/reports/example#fight=9";

  /**
   * Turns the submitted character's fresh reservation into the one a stale
   * read gets.
   */
  function staleReservation(
    repositories: Repositories,
    overrides: Record<string, unknown> = {}
  ) {
    const reserve = repositories.evidence.reserve as ReturnType<typeof vi.fn>;
    const reserveFresh = reserve.getMockImplementation() as (request: {
      key: CharacterKey;
    }) => Promise<Record<string, unknown> & { run: object }>;
    reserve.mockImplementation(async (request: { key: CharacterKey }) => {
      const fresh = await reserveFresh(request);
      // Only the submitted character's evidence has gone stale.
      if (request.key !== root) return fresh;
      const run = {
        ...fresh.run,
        id: "10000000-0000-4000-8000-000000000051",
        status: "queued",
        mode: "full",
        completedAt: null
      };
      return {
        ...fresh,
        kind: "reserved",
        run,
        active: run,
        completedVersionCurrent: true,
        ...overrides
      };
    });
  }

  /** Every tier the fixture's kills are in, finished in every domain. */
  function settle(
    repositories: Repositories,
    lastCleanKillScanAt = new Date(Date.now() - 60_000).toISOString()
  ) {
    const evidence = repositories.evidence as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    evidence.terminalTiers!.mockResolvedValue([
      { raidId: "42", domain: "kills" },
      { raidId: "42", domain: "parses" },
      { raidId: "38", domain: "tier_bests" }
    ]);
    evidence.storedEvidenceTiers!.mockResolvedValue(
      storedTiers({ lastCleanKillScanAt })
    );
    evidence.hydratedFightUrls!.mockResolvedValue([settledFight]);
    evidence.collectedTierZones!.mockResolvedValue([
      ["38", "2024-11-01T00:00:00.000Z"]
    ]);
    evidence.lastRaiderIoRecoveryAt!.mockResolvedValue(
      new Date(Date.now() - 24 * 60 * 60 * 1_000)
    );
  }

  /** The fixture's stored kill, as the scan floor sees it. */
  function storedTiers(overrides: Record<string, unknown> = {}) {
    return {
      kills: [
        {
          raidId: "42",
          raidName: "Nerub-ar Palace",
          killedAt: "2024-10-01T20:00:00.000Z"
        }
      ],
      wipes: [],
      lastCleanKillScanAt: new Date(Date.now() - 60_000).toISOString(),
      ...overrides
    };
  }

  function queuedMode(enqueueCharacterEvidence: ReturnType<typeof vi.fn>) {
    expect(enqueueCharacterEvidence).toHaveBeenCalledTimes(1);
    return (enqueueCharacterEvidence.mock.calls[0]![1] as { mode?: string })
      .mode;
  }

  it.each([false, true])(
    "queues only the newest page for settled evidence (metadata: %s)",
    async (metadataOnly) => {
      // Break caught: every stale read queued a full run, even for a character
      // whose every tier was terminal and whose parses were all read.
      const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
      staleReservation(repositories);
      settle(repositories);
      if (metadataOnly) {
        const completed = new Map<
          string,
          NonNullable<
            Awaited<ReturnType<typeof repositories.evidence.getCompleted>>
          >
        >();
        repositories.evidence.reserveForScheduling = async (input, prepare) => {
          const reserved = await repositories.evidence.reserve(input);
          if (!reserved.completed)
            throw new Error("fixture_missing_completed_evidence");
          completed.set(input.key.name, reserved.completed);
          const selection = {
            run: reserved.completed.run,
            snapshotRunId: input.key.name,
            evidenceVersion: reserved.completed.evidenceVersion ?? 1,
            wipeCapable: true
          };
          const light =
            reserved.kind === "reserved" && prepare
              ? await prepare({
                  completed: selection,
                  completedVersionCurrent:
                    reserved.completedVersionCurrent ?? false,
                  reads: {
                    ...repositories.evidence,
                    completedSettlementKills: async (chosen) =>
                      completed.get(chosen.snapshotRunId)!.kills
                  }
                })
              : false;
          const run = light
            ? { ...reserved.run, lightRefresh: true }
            : reserved.run;
          if (reserved.kind === "reserved")
            return { ...reserved, run, active: run, completed: selection };
          return { ...reserved, completed: selection };
        };
        repositories.evidence.completedSettlementKills = vi.fn(
          async (selection) =>
            completed
              .get(selection.snapshotRunId)!
              .kills.map(({ raidId, killedAt, fightUrl }) => ({
                raidId,
                killedAt,
                fightUrl
              }))
        );
        repositories.evidence.hydrateDossierEvidence = async (selection) =>
          dossierEvidenceOf(completed.get(selection.snapshotRunId)!);
      }

      await dossiers.read(root);

      expect(queuedMode(enqueueCharacterEvidence)).toBe("light");
    }
  );

  it("still queues a full run when a raid window opened after the last clean scan", async () => {
    // Break caught: a new tier has no terminal mark for anyone, so a
    // character settled before it opened would never have it collected.
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    // Before The Tidebound Grotto opened on 2026-08-18.
    settle(repositories, "2026-08-10T00:00:00.000Z");

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it("still queues a full run while any held tier is unfinished in a domain", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    settle(repositories);
    vi.mocked(repositories.evidence.terminalTiers).mockResolvedValue([
      { raidId: "42", domain: "kills" },
      { raidId: "38", domain: "tier_bests" }
    ]);

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it("still queues a full run while a held fight's parses are unread", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    settle(repositories);
    vi.mocked(repositories.evidence.hydratedFightUrls).mockResolvedValue([]);

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it("still queues a full run after a limited collection", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture({
      evidenceStatus: "partial"
    });
    staleReservation(repositories);
    settle(repositories);

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it("still queues a full run for a snapshot from an older collector", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories, { completedVersionCurrent: false });
    settle(repositories);

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it.each([
    ["a history scan still resuming", { historyScanResumePage: 3 }],
    [
      "a former name's history scan still resuming",
      {
        historicAliasProgress: [
          {
            key: { region: "eu", realm: "silvermoon", name: "ryiiold" },
            historyScanResumePage: 2
          }
        ]
      }
    ],
    // How a pending alias re-collection presents once `reserve` cleared it.
    ["no clean history scan", { lastCleanKillScanAt: undefined }],
    [
      "a wipe in a raid that is not terminal for kills",
      {
        // A wipe-only night a tier search found (#435): a light run does not
        // re-read it, so its first complete publish would drop it.
        wipes: [
          {
            raidId: "44",
            raidName: "Manaforge Omega",
            attemptedAt: "2025-09-01T20:00:00.000Z"
          }
        ]
      }
    ]
  ])("still queues a full run with %s", async (_label, overrides) => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    settle(repositories);
    vi.mocked(repositories.evidence.storedEvidenceTiers).mockResolvedValue(
      storedTiers(overrides)
    );

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it("still queues a full run when a tier's bests predate its newest kill", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    settle(repositories);
    vi.mocked(repositories.evidence.collectedTierZones).mockResolvedValue([
      ["38", "2024-09-01T00:00:00.000Z"]
    ]);

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });

  it.each([
    ["no run has asked Raider.IO", null],
    [
      "the last run that asked Raider.IO is over a week old",
      new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000)
    ]
  ])(
    "still queues a full run when %s",
    async (_label, recoveredAt: Date | null) => {
      // Break caught: a light run never asks Raider.IO, so a settled
      // character's light runs stood in for full ones until the next tier
      // opened, and a kill found only through guild attendance stayed
      // missing for months.
      const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
      staleReservation(repositories);
      settle(repositories);
      vi.mocked(repositories.evidence.lastRaiderIoRecoveryAt).mockResolvedValue(
        recoveredAt
      );

      await dossiers.read(root);

      expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
    }
  );

  it("records the light run as a light refresh before queuing it", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    settle(repositories);

    await dossiers.read(root);

    const markLightRefresh = vi.mocked(repositories.evidence.markLightRefresh);
    expect(markLightRefresh).toHaveBeenCalledExactlyOnceWith(
      "10000000-0000-4000-8000-000000000051"
    );
    expect(markLightRefresh.mock.invocationCallOrder[0]!).toBeLessThan(
      enqueueCharacterEvidence.mock.invocationCallOrder[0]!
    );
  });

  it("does not record a full run as a light refresh", async () => {
    const { dossiers, repositories } = fixture();
    staleReservation(repositories);

    await dossiers.read(root);

    expect(repositories.evidence.markLightRefresh).not.toHaveBeenCalled();
  });

  const invalidTimestampNotices = (
    limitations: readonly Readonly<{ character: unknown; code: string }>[]
  ) =>
    limitations.filter(
      (item) =>
        item.code === "invalid_fight_timestamp" &&
        JSON.stringify(item.character) === JSON.stringify(root)
    );

  it("keeps the last run's invalid-timestamp notice while a stale read's light run collects", async () => {
    // Break caught: the light run was stored as a full run, so it superseded
    // the last run and hid a notice a one-page read never replaces (#541).
    const { dossiers, repositories } = fixture({
      omittedInvalidTimestamp: true
    });
    staleReservation(repositories);
    settle(repositories);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");

    expect(invalidTimestampNotices(result.dossier.limitations)).toHaveLength(1);
  });

  it("drops the last run's invalid-timestamp notice while a full run re-reads it", async () => {
    const { dossiers, repositories } = fixture({
      omittedInvalidTimestamp: true
    });
    staleReservation(repositories);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");

    expect(invalidTimestampNotices(result.dossier.limitations)).toEqual([]);
  });

  it("leaves a ranked continuation's mode to the continuation", async () => {
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
    staleReservation(repositories);
    const reserve = vi.mocked(repositories.evidence.reserve);
    const stale = reserve.getMockImplementation()!;
    reserve.mockImplementation(async (request) => {
      const reserved = await stale(request);
      const run = { ...reserved.run, mode: "tier_search" as const };
      return { ...reserved, run, active: run };
    });
    settle(repositories);

    await dossiers.read(root);

    expect(queuedMode(enqueueCharacterEvidence)).toBeUndefined();
  });
});

describe("applicant dossier service", () => {
  it("reserves the complete collection phase plan before evidence can be queued", async () => {
    // Break caught: creating phase rows only after a worker claimed the run
    // leaves a reserved or enqueue-failed run with no truthful progress plan.
    const { dossiers, repositories } = fixture({ storedEvidence: false });

    await dossiers.read(root);

    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "dossier_read",
        phasePlan: [
          "warcraft_logs_identity_resolution",
          "warcraft_logs_history",
          "warcraft_logs_tier_bests",
          "warcraft_logs_fight_parses",
          "warcraft_logs_ranking_identities",
          "raiderio_rankings",
          "raiderio_logged_encounters",
          "blizzard_achievements",
          "publication"
        ]
      })
    );
  });

  it("validates a read once, with its wipes folded and every field in place (#828)", async () => {
    // Break caught: a dossier was validated with every stored pull still in
    // it, then again in the route once those had been folded away. The page's
    // own fields were added in between, so only the second pass saw them.
    const pull = (fight: number): StoredCharacterMythicWipe => ({
      id: `10000000-0000-4000-8000-0000000001${fight}`,
      raidId: "42",
      raidName: "Nerub-ar Palace",
      bossId: "2599",
      bossName: "Sikran",
      journalBossId: "2599",
      bossOrder: 5,
      attemptedAt: `2024-09-01T20:${fight}:00.000Z`,
      reportUrl: "https://www.warcraftlogs.com/reports/wipe",
      fightUrl: `https://www.warcraftlogs.com/reports/wipe#fight=${fight}`,
      guild: null,
      uploader: null
    });
    const { dossiers, repositories } = fixture({
      includeCachedKills: false,
      wipes: [pull(10), pull(11), pull(12)]
    });
    Object.assign(withGroupRead(repositories), {
      rejected: [{ raiderIoUrl: toRaiderIoUrl(alt), displayName: "Ryalts" }]
    });
    const parse = vi.spyOn(applicantDossierSchema, "parse");
    try {
      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("dossier_not_ready");

      expect(parse).toHaveBeenCalledTimes(1);
      const input = parse.mock.calls[0]![0] as ApplicantDossier;
      const wipesIn = (dossier: ApplicantDossier) =>
        dossier.raids.flatMap((raid) =>
          raid.bosses.flatMap((boss) =>
            "latestWipes" in boss ? boss.latestWipes : []
          )
        );
      expect(wipesIn(input)).toMatchObject([
        { attemptedAt: "2024-09-01T20:12:00.000Z", characters: [root, alt] }
      ]);
      expect(wipesIn(result.dossier)).toEqual(wipesIn(input));
      expect(result.dossier).toMatchObject({
        groupStale: true,
        rejected: [{ displayName: "Ryalts" }]
      });
      // The bytes a second validation used to produce, key order included.
      expect(JSON.stringify(result.dossier)).toBe(
        JSON.stringify(applicantDossierSchema.parse(result.dossier))
      );
    } finally {
      parse.mockRestore();
    }
  });

  it("refuses a read whose page-only fields break the contract (#828)", async () => {
    const { dossiers, repositories } = fixture();
    Object.assign(withGroupRead(repositories), {
      rejected: [
        { raiderIoUrl: "http://elsewhere.example/", displayName: "Ryalts" }
      ]
    });
    await expect(dossiers.read(root)).rejects.toMatchObject({
      name: "ZodError"
    });
  });

  it("maps fresh cached wipes and complete scans into aggregate boss states", async () => {
    // Break caught: a durable wipe could be discarded at the application
    // boundary, or a partial scan could be misrepresented as no logs.
    const wipe: StoredCharacterMythicWipe = {
      id: "10000000-0000-4000-8000-000000000030",
      raidId: "42",
      raidName: "Nerub-ar Palace",
      bossId: "2599",
      bossName: "Sikran",
      journalBossId: "2599",
      bossOrder: 5,
      attemptedAt: "2024-09-01T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/wipe",
      fightUrl: "https://www.warcraftlogs.com/reports/wipe#fight=5",
      guild: { name: "Example Guild", realm: "silvermoon" },
      uploader: "Dorian"
    };
    const complete = await fixture({
      includeCachedKills: false,
      wipes: [wipe]
    }).dossiers.read(root);
    if (complete.kind !== "ready") throw new Error("dossier_not_ready");
    const nerubar = complete.dossier.raids.find(
      (raid) => raid.raidName === "Nerub-ar Palace"
    )!;
    expect(
      nerubar.bosses.find(
        (boss) => boss.bossName === "Sikran, Captain of the Sureki"
      )
    ).toMatchObject({
      state: "wipe",
      wipe: {
        attemptedAt: "2024-09-01T20:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/wipe#fight=5",
        characters: [root, alt]
      }
    });
    expect(nerubar.bosses.find((boss) => boss.bossOrder === 1)).toMatchObject({
      state: "no_logs"
    });

    const partial = await fixture({
      includeCachedKills: false,
      evidenceStatus: "partial"
    }).dossiers.read(root);
    if (partial.kind !== "ready") throw new Error("dossier_not_ready");
    expect(partial.dossier.raids[0]?.bosses[0]).toMatchObject({
      state: "incomplete"
    });

    const legacy = await fixture({
      includeCachedKills: false,
      wipeCapable: false
    }).dossiers.read(root);
    if (legacy.kind !== "ready") throw new Error("dossier_not_ready");
    expect(legacy.dossier.raids[0]?.bosses[0]).toMatchObject({
      state: "incomplete"
    });
  });

  it("carries every guilded raid night, not only the first kills the raids lead with (#611)", async () => {
    // Break caught: deriving the history from the raids' first kills would
    // drop every later night, which is most of a guild's history.
    const farm: StoredCharacterMythicKill = {
      id: "10000000-0000-4000-8000-000000000041",
      raidId: "42",
      raidName: "Nerub-ar Palace",
      bossId: "1234",
      bossName: "Queen Ansurek",
      journalBossId: null,
      bossOrder: 8,
      killedAt: "2024-10-08T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/farm",
      fightUrl: "https://www.warcraftlogs.com/reports/farm#fight=3",
      guild: { name: "Example Guild", realm: "silvermoon" },
      historicWorldRank: null,
      historicRankCheckedAt: null,
      parsesReadAt: null,
      performance: {
        damage: { state: "unavailable" },
        healing: { state: "unavailable" },
        bossDamage: { state: "unavailable" }
      }
    };
    const unguilded: StoredCharacterMythicKill = {
      ...farm,
      id: "10000000-0000-4000-8000-000000000042",
      killedAt: "2024-10-15T20:00:00.000Z",
      reportUrl: "https://www.warcraftlogs.com/reports/personal",
      fightUrl: "https://www.warcraftlogs.com/reports/personal#fight=1",
      guild: null
    };
    const result = await fixture({
      additionalKills: [farm, unguilded]
    }).dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");
    expect(result.dossier.guildHistory).toEqual([
      {
        guild: {
          name: "Example Guild",
          region: root.region,
          realm: "silvermoon"
        },
        nights: [
          {
            date: "2024-10-01",
            characters: expect.arrayContaining([root, alt])
          },
          {
            date: "2024-10-08",
            characters: expect.arrayContaining([root, alt])
          }
        ]
      }
    ]);
  });

  it("says where each character's search of each tier stands", async () => {
    // The button's queued, running and done states come from the dossier the
    // page already polls, not from a request per tier.
    const createdAt = new Date(Date.now() - 60 * 60 * 1_000);
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    expect(plain.dossier.raids[0]).not.toHaveProperty("tierSearch");

    const searching = await fixture({
      tierSearches: [{ key: root, raidId, status: "running", createdAt }]
    }).dossiers.read(root);
    if (searching.kind !== "ready") throw new Error("dossier_not_ready");

    expect(
      searching.dossier.raids.find((raid) => raid.raidId === raidId)
    ).toMatchObject({
      tierSearch: {
        state: "running",
        characters: [
          expect.objectContaining({ key: root, state: "running" }),
          expect.objectContaining({ key: alt, state: "not_searched" })
        ],
        searchedAt: createdAt.toISOString(),
        searchableAgainAt: new Date(
          createdAt.getTime() + 24 * 60 * 60 * 1_000
        ).toISOString()
      }
    });
  });

  it("keeps parse-limited complete evidence eligible for no-log gaps", async () => {
    // Break caught: an incomplete Historical ranking query must not make a
    // complete wipe-capable encounter traversal appear incomplete.
    const result = await fixture({
      includeCachedKills: false,
      evidenceParseLimitationCode: "parse_request_cap"
    }).dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    expect(result.dossier.raids[0]?.bosses[0]).toMatchObject({
      state: "no_logs"
    });
    expect(result.dossier.limitations).toContainEqual(
      expect.objectContaining({
        source: "warcraft_logs",
        character: root,
        code: "parse_request_cap"
      })
    );
  });

  it("keeps no-log gaps for a run whose only shortfall is its parse budget", async () => {
    // A capped run now publishes `partial`, because it did not finish. Its
    // history scan did, though, and that is what a negative conclusion rests
    // on -- so requiring `complete` here would silently withdraw conclusions
    // the evidence still supports the moment the cap started being honest.
    const result = await fixture({
      includeCachedKills: false,
      evidenceStatus: "partial",
      evidenceLimitationCode: null,
      evidenceParseLimitationCode: "parse_request_cap"
    }).dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    expect(result.dossier.raids[0]?.bosses[0]).toMatchObject({
      state: "no_logs"
    });
  });

  it("keeps no-log gaps for a run whose only shortfall is Raider.IO's logs (#732)", async () => {
    const result = await fixture({
      includeCachedKills: false,
      evidenceStatus: "partial",
      evidenceLimitationCode: null,
      evidenceRaiderIoLimitationCode: "request_cap"
    }).dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    expect(result.dossier.raids[0]?.bosses[0]).toMatchObject({
      state: "no_logs"
    });
  });

  it.each([
    [
      "Raider.IO also fell short",
      { evidenceRaiderIoLimitationCode: "request_cap" }
    ],
    [
      "its parse budget ran out",
      { evidenceParseLimitationCode: "parse_request_cap" }
    ]
  ])(
    "keeps a skipped-scan run incomplete even when %s",
    async (_name, shortfall) => {
      // Break caught (#734 review): a light run publishes `partial` with its
      // scan skipped; had a Raider.IO shortfall made it read as complete, the
      // dossier would assert "No qualifying public logs found" from a history
      // scan that never ran.
      const result = await fixture({
        includeCachedKills: false,
        evidenceStatus: "partial",
        evidenceLimitationCode: null,
        evidenceKillScanSkipped: true,
        ...shortfall
      }).dossiers.read(root);
      if (result.kind !== "ready") throw new Error("dossier_not_ready");

      expect(result.dossier.raids[0]?.bosses[0]).toMatchObject({
        state: "incomplete"
      });
    }
  );

  it.each([
    [
      "links",
      "confirmed on the shown roster",
      { presenceChecked: true },
      "https://raider.io/raid-logged-encounters/tier-mn-1/700001"
    ],
    [
      "does not link",
      "taken on Raider.IO's attribution alone",
      { presenceChecked: false },
      undefined
    ],
    ["does not link", "never checked", {}, undefined]
  ])(
    "%s a Raider.IO-logged first kill's mark to its log when the character is %s (#926)",
    async (_, __, presence, logUrl) => {
      const killGuild = {
        name: "Fixture Guild Alfa",
        realm: "twisting-nether",
        region: "eu"
      };
      const result = await fixture({
        includeCachedKills: false,
        raiderIoFirstKills: [
          {
            raidSlug: "tier-mn-1",
            bossSlug: "midnight-falls",
            killedAt: "2026-07-20T17:25:57.301Z",
            guild: killGuild,
            loggedEncounterId: 700_001,
            encounterState: "read",
            encounterLimitationCode: null,
            ...presence,
            historicWorldRank: null,
            historicRankCheckedAt: null,
            encounter: {
              loggedEncounterId: 700_001,
              raidSlug: "tier-mn-1",
              bossSlug: "midnight-falls",
              pulledAt: "2026-07-20T17:17:29.977Z",
              defeatedAt: "2026-07-20T17:25:57.301Z",
              durationMs: 507_324,
              guild: killGuild,
              itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
              deathCount: 2,
              vantusCount: 16,
              shareRaidUntil: null,
              rosterState: "available",
              members: [
                {
                  raiderIoCharacterId: 424_242,
                  name: "Alfa",
                  realm: "draenor",
                  region: "eu",
                  className: "Demon Hunter",
                  specName: "Havoc",
                  role: "dps",
                  itemLevel: 290.5
                }
              ],
              roleCounts: { tank: 2, healer: 4, dps: 14 },
              readAt: "2026-09-28T12:00:00.000Z"
            }
          }
        ]
      }).dossiers.read(root);
      if (result.kind !== "ready") throw new Error("dossier_not_ready");

      const kill = result.dossier.killedWith?.[0]?.kills[0];
      // The kill is shown either way; only the link waits on presence.
      expect(kill).toMatchObject({ bossName: "Midnight Falls", log: "read" });
      expect(kill?.logUrl).toBe(logUrl);
    }
  );

  it("shows a stored Raider.IO-logged first kill as the boss's kill, with its roster", async () => {
    const killGuild = {
      name: "Fixture Guild Alfa",
      realm: "twisting-nether",
      region: "eu"
    };
    const result = await fixture({
      includeCachedKills: false,
      raiderIoFirstKills: [
        {
          raidSlug: "tier-mn-1",
          bossSlug: "midnight-falls",
          killedAt: "2026-07-20T17:25:57.301Z",
          guild: killGuild,
          loggedEncounterId: 700_001,
          encounterState: "read",
          encounterLimitationCode: null,
          historicWorldRank: null,
          historicRankCheckedAt: null,
          encounter: {
            loggedEncounterId: 700_001,
            raidSlug: "tier-mn-1",
            bossSlug: "midnight-falls",
            pulledAt: "2026-07-20T17:17:29.977Z",
            defeatedAt: "2026-07-20T17:25:57.301Z",
            durationMs: 507_324,
            guild: killGuild,
            itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
            deathCount: 2,
            vantusCount: 16,
            shareRaidUntil: null,
            rosterState: "private",
            members: [],
            roleCounts: { tank: 0, healer: 0, dps: 0 },
            readAt: "2026-09-28T12:00:00.000Z"
          }
        }
      ]
    }).dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    const midnightFalls = result.dossier.raids
      .flatMap((raid) => raid.bosses)
      .find((boss) => boss.bossName === "Midnight Falls");
    expect(midnightFalls).toMatchObject({
      state: "kill",
      firstKills: [
        {
          killedAt: "2026-07-20T17:25:57.301Z",
          guild: killGuild,
          reportUrl: null,
          parses: [],
          hasRoster: true
        }
      ]
    });
    // No Warcraft Logs kill accounts for it, so guild history marks it as a
    // "killed with" night and leaves the guild bars alone (#921).
    expect(result.dossier.guildHistory).toEqual([]);
    expect(result.dossier.killedWith).toEqual([
      {
        date: "2026-07-20",
        kills: [
          {
            raidName: "March on Quel'Danas",
            bossName: "Midnight Falls",
            killedAt: "2026-07-20T17:25:57.301Z",
            guild: killGuild,
            characters: expect.arrayContaining([root]),
            loggedNights: [],
            log: "read"
          }
        ]
      }
    ]);
    // Raider.IO hides this roster, so its log is never linked (#926).
    expect(result.dossier.killedWith?.[0]?.kills[0]).not.toHaveProperty(
      "logUrl"
    );
  });

  it("queues no collection for an initial read nobody searched for", async () => {
    // Break caught (#709): a direct `?scope=initial` call for a character with
    // no discovery run and no evidence queued a full Warcraft Logs collection
    // at public-read limits, the expensive half of a search without its limit
    // or its record. 190 such runs queued on web-test on 2026-09-27.
    const { dossiers, repositories, raiderio, enqueueCharacterEvidence } =
      fixture({ storedEvidence: false, activeDiscoveryRun: false });

    await expect(dossiers.readInitial(root)).resolves.toEqual({
      kind: "not_ready"
    });
    expect(repositories.runs.findActive).toHaveBeenCalledWith(root);
    expect(repositories.evidence.reserve).not.toHaveBeenCalled();
    expect(enqueueCharacterEvidence).not.toHaveBeenCalled();
    expect(raiderio.getCharacter).not.toHaveBeenCalled();
  });

  it("shows and collects nothing for a removed character's own page", async () => {
    // Break caught: with no group to show, a removed character's page fell back
    // to its own stored evidence, and Refresh and tier search still collected.
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture({
      snapshot: null
    });
    vi.mocked(repositories.suppressions.isActive).mockResolvedValue(true);

    await expect(dossiers.read(root)).resolves.toEqual({ kind: "not_ready" });
    await expect(dossiers.readInitial(root)).resolves.toEqual({
      kind: "not_ready"
    });
    await expect(dossiers.refreshCharacter(root)).resolves.toEqual({
      mode: "light",
      lastCollectedAt: null,
      clearedTiers: 0,
      queued: false,
      removed: true
    });
    await expect(dossiers.searchTier(root, "1179")).resolves.toEqual({
      kind: "searched",
      characters: []
    });
    expect(repositories.evidence.getCompleted).not.toHaveBeenCalled();
    expect(repositories.evidence.reserve).not.toHaveBeenCalled();
    expect(enqueueCharacterEvidence).not.toHaveBeenCalled();
  });

  it("collects initial evidence for a character whose search is running", async () => {
    // The only case the web client sends `?scope=initial` in: straight after a
    // search, while its discovery run is queued or running.
    const { dossiers, repositories } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });

    await expect(dossiers.readInitial(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: { research: { state: "initial" } }
    });
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: root })
    );
  });

  it("collects initial evidence for a first search, before the character has a row (#939)", async () => {
    // Break caught: a never-seen character gets its characters row only when
    // discovery publishes, so during its first search the group read is
    // null. Reading that as "nothing collecting" withheld the initial dossier
    // for every first search; the active discovery run is the answer.
    const { dossiers, repositories } = fixture({
      snapshot: null,
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    await expect(repositories.groupReads.read(root, new Date())).resolves.toBe(
      null
    );

    await expect(dossiers.readInitial(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: { research: { state: "initial" } }
    });
    expect(repositories.runs.findActive).toHaveBeenCalledWith(root);
  });

  it("shows stored initial evidence without asking after a discovery run", async () => {
    // Completed evidence is already public dossier material, so showing it
    // needs no search; the ordinary read serves it the same way.
    const { dossiers, repositories } = fixture({ activeDiscoveryRun: false });

    await expect(dossiers.readInitial(root)).resolves.toMatchObject({
      kind: "ready"
    });
    expect(repositories.runs.findActive).not.toHaveBeenCalled();
  });

  it("withholds initial evidence for a tournament root before discovery finishes", async () => {
    const { dossiers, raiderio, warcraftLogs, blizzard } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    vi.mocked(raiderio.getCharacter).mockResolvedValue({
      key: root,
      displayName: "Ryii",
      className: "Mage",
      level: 80,
      ownerId: null,
      profileGuess: null,
      declaredMain: null,
      guild: null,
      isTournamentProfile: true
    });
    await expect(dossiers.readInitial(root)).resolves.toEqual({
      kind: "not_ready"
    });
    expect(raiderio.getCharacter).toHaveBeenCalledTimes(1);
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
    expect(blizzard.getCompletedAchievements).not.toHaveBeenCalled();
  });

  it("withholds unchecked initial evidence when the eligibility lookup fails", async () => {
    const { dossiers, raiderio, warcraftLogs } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    vi.mocked(raiderio.getCharacter).mockRejectedValue({ kind: "transient" });
    await expect(dossiers.readInitial(root)).resolves.toEqual({
      kind: "not_ready"
    });
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
    expect(raiderio.getCharacter).toHaveBeenCalledTimes(1);
  });

  it("shows stored root evidence without rechecking an unavailable discovery provider", async () => {
    // Break caught: the discovery job can already be failing at Raider.IO while
    // durable evidence from an earlier linked-character collection is still
    // useful and already public through the dossier that collected it.
    const { dossiers, raiderio, repositories } = fixture();
    vi.mocked(raiderio.getCharacter).mockRejectedValue({ kind: "transient" });

    await expect(dossiers.readInitial(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        root,
        characters: [{ key: root, source: "submitted" }],
        research: {
          state: "initial",
          message:
            "Linked-character research is pending; stored evidence is shown only for the submitted character."
        }
      }
    });
    expect(repositories.evidence.hasCompleted).toHaveBeenCalledWith(root);
    expect(raiderio.getCharacter).not.toHaveBeenCalled();
  });

  it("preserves cancellation during initial eligibility checking", async () => {
    const { dossiers, raiderio } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    const controller = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    vi.mocked(raiderio.getCharacter).mockImplementation(async () => {
      controller.abort(reason);
      throw reason;
    });
    await expect(dossiers.readInitial(root, controller.signal)).rejects.toBe(
      reason
    );
  });

  it("lets an uncancelled reader finish a shared achievement request", async () => {
    const { dossiers, blizzard } = fixture();
    let finish!: () => void;
    vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
      async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return [
          { achievementId: "40254", completedAt: "2025-01-14T20:30:00.000Z" }
        ];
      }
    );
    const controller = new AbortController();
    const first = dossiers.readInitial(root, controller.signal);
    const rejected = expect(first).rejects.toThrow();
    const second = dossiers.readInitial(root);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    controller.abort();
    finish();
    await rejected;
    expect(await second).toMatchObject({
      dossier: { cuttingEdges: [{ achievementId: "40254" }] }
    });
    expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
  });
  it("reuses source evidence across concurrent reads but follows a replacement snapshot", async () => {
    const { dossiers, repositories, blizzard, raiderio } = fixture();
    const results = await Promise.all([
      dossiers.read(root),
      dossiers.read(root)
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();
    vi.mocked(repositories.snapshots.getCurrent).mockResolvedValue(
      storedSnapshot([storedSnapshot().characters[0]!])
    );
    const changed = await dossiers.read(root);
    expect(changed).toMatchObject({
      dossier: {
        characters: [{ key: root }],
        cuttingEdges: [{ achievementId: "40254" }]
      }
    });
    expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
  });

  it("uses persisted historic ranks without repeating Raider.IO ranking requests", async () => {
    const { dossiers, raiderio } = fixture();
    await dossiers.read(root);
    await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();
  });

  it("expires achievements and reports a failed refresh without stale Cutting Edge claims", async () => {
    // Only the clock: a read lets the real event loop turn (#788).
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { dossiers, blizzard } = fixture();
      await dossiers.read(root);
      await dossiers.read(root);
      expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(15 * 60_000);
      vi.mocked(blizzard.getCompletedAchievements).mockRejectedValue(
        new Error("offline")
      );
      const expired = await dossiers.read(root);
      expect(expired).toMatchObject({
        dossier: {
          cuttingEdges: [],
          limitations: [
            { source: "blizzard", character: root, code: "unavailable" },
            { source: "blizzard", character: alt, code: "unavailable" }
          ]
        }
      });
      expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // A root that cannot establish the account on its own, a middle subject
  // under test, and a fingerprint tail that is only read when the middle
  // subject failed to establish it. The group read always labels the opened
  // character `input` (#932), so the root fails to establish by answering
  // with no supported achievement instead of by its source.
  function rootWithoutSupportedAchievements(
    blizzard: Pick<BlizzardGateway, "getCompletedAchievements">
  ): void {
    const answer = vi
      .mocked(blizzard.getCompletedAchievements)
      .getMockImplementation();
    vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
      async (...args) =>
        args[0] === root ? [] : (answer?.(...args) ?? Promise.resolve([]))
    );
  }

  function accountEstablishingSnapshot(
    source: StoredSnapshot["characters"][number]["source"]
  ): StoredSnapshot {
    const [submitted, linked] = storedSnapshot().characters;
    return storedSnapshot([
      { ...submitted!, source: "claimed", level: 80 },
      { ...linked!, key: third, displayName: "Third", level: 50, source },
      { ...linked!, key: alt, level: 10, source: "fingerprint" }
    ]);
  }

  // `declared_main` and `profile_guess` are not here: the group read labels
  // a snapshot member by its path, and a Raider.IO path is `claimed`, so
  // neither source reaches assembly any more (#932). `manually_added` comes
  // through a real manual connection, below.
  it.each([
    "input",
    "fingerprint",
    // Not a `discovery_source` value, but a `DossierSubject["source"]` that
    // reaches this code through other read paths. The stored snapshot is
    // just the cheapest vehicle for putting it in a mixed subject list.
    "submitted"
  ] as unknown as StoredSnapshot["characters"][number]["source"][])(
    "lets a %s subject establish the account for the fingerprint tail",
    async (source) => {
      // Break caught: partitioning the subjects as "claimed vs the rest"
      // would stop every one of these sources establishing the account, and
      // the fingerprint tail would be read again for nothing.
      const { dossiers, blizzard } = fixture({
        snapshot: accountEstablishingSnapshot(source)
      });
      rootWithoutSupportedAchievements(blizzard);

      await dossiers.read(root);

      expect(
        vi
          .mocked(blizzard.getCompletedAchievements)
          .mock.calls.map(([key]) => key)
      ).toEqual([root, third]);
    }
  );

  it("lets a manually_added subject establish the account for the fingerprint tail", async () => {
    const [submitted, linked] = storedSnapshot().characters;
    const { dossiers, blizzard, repositories } = fixture({
      snapshot: storedSnapshot([
        { ...submitted!, source: "claimed", level: 80 },
        { ...linked!, key: alt, level: 10, source: "fingerprint" }
      ])
    });
    vi.mocked(repositories.manualConnections.list).mockResolvedValue([
      {
        key: third,
        displayName: "Third",
        className: "Mage",
        level: 50,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/third",
        pending: false,
        origin: "dossier",
        excluded: false
      }
    ]);
    rootWithoutSupportedAchievements(blizzard);

    await dossiers.read(root);

    expect(
      vi
        .mocked(blizzard.getCompletedAchievements)
        .mock.calls.map(([key]) => key)
    ).toEqual([root, third]);
  });

  it("still reads the fingerprint tail when only claimed subjects answered", async () => {
    // The negative control for the table above: `claimed` is the one source
    // that cannot establish the account, so the tail is not redundant.
    const { dossiers, blizzard } = fixture({
      snapshot: accountEstablishingSnapshot("claimed")
    });
    rootWithoutSupportedAchievements(blizzard);

    await dossiers.read(root);

    expect(
      vi
        .mocked(blizzard.getCompletedAchievements)
        .mock.calls.map(([key]) => key)
    ).toEqual([root, third, alt]);
  });

  it("fans non-fingerprint achievement reads out concurrently", async () => {
    // Break caught: a serial `for…await` put one full Blizzard round-trip per
    // subject on the critical path of a cold dossier read -- ten calls at
    // ~540ms against a p95 wall time of 7.7s.
    const { dossiers, blizzard } = fixture({
      snapshot: storedSnapshot(
        [80, 50, 10].map((level, index) => ({
          ...storedSnapshot().characters[1]!,
          key: [root, third, alt][index]!,
          level,
          source: "claimed" as const
        }))
      )
    });
    const release: Array<() => void> = [];
    vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
      async () => {
        await new Promise<void>((resolve) => release.push(resolve));
        return [
          { achievementId: "40254", completedAt: "2025-01-14T20:30:00.000Z" }
        ];
      }
    );

    const read = dossiers.read(root);
    // Under a serial loop only the first subject is ever dispatched while the
    // others are outstanding, so this wait is what fails without the fan-out.
    await vi.waitFor(() => expect(release).toHaveLength(3));
    for (const resolve of release) resolve();

    await expect(read).resolves.toMatchObject({ kind: "ready" });
  });

  it("orders batch limitations by subject, not by which call settled first", async () => {
    // Break caught: collecting a concurrent batch by pushing inside the async
    // callback reorders the dossier's limitations under any latency skew.
    const { dossiers, blizzard } = fixture({
      snapshot: storedSnapshot(
        [80, 50, 10].map((level, index) => ({
          ...storedSnapshot().characters[1]!,
          key: [root, third, alt][index]!,
          level,
          source: "claimed" as const
        }))
      )
    });
    const settle: Array<() => void> = [];
    vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
      async () => {
        await new Promise<void>((resolve) => settle.push(resolve));
        throw new Error("offline");
      }
    );

    const read = dossiers.read(root);
    await vi.waitFor(() => expect(settle).toHaveLength(3));
    // Exactly reverse subject order.
    for (const resolve of [...settle].reverse()) resolve();

    const result = await read;
    if (result.kind !== "ready") throw new Error("dossier_not_ready");
    expect(
      result.dossier.limitations
        .filter((entry) => entry.source === "blizzard")
        .map((entry) => entry.character)
    ).toEqual([root, third, alt]);
  });

  it("rejects once when a read is aborted mid-batch", async () => {
    // Break caught: rethrowing an abort straight out of a concurrent batch
    // abandons the siblings that are still in flight, and every one of them
    // then rejects with nothing listening.
    const { dossiers, blizzard } = fixture({
      snapshot: storedSnapshot(
        [80, 50, 10].map((level, index) => ({
          ...storedSnapshot().characters[1]!,
          key: [root, third, alt][index]!,
          level,
          source: "claimed" as const
        }))
      )
    });
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const dispatched: CharacterKey[] = [];
      const release: Array<() => void> = [];
      vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
        async (key) => {
          dispatched.push(key);
          await new Promise<void>((resolve) => release.push(resolve));
          return [
            { achievementId: "40254", completedAt: "2025-01-14T20:30:00.000Z" }
          ];
        }
      );
      const controller = new AbortController();
      const read = dossiers.read(root, controller.signal);
      await vi.waitFor(() => expect(dispatched).toHaveLength(3));

      controller.abort();
      await expect(read).rejects.toThrow();
      for (const resolve of release) resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it.each([
    raiderUrl,
    "https://www.warcraftlogs.com/character/eu/silvermoon/ryii"
  ])(
    "starts discovery with the canonical Raider.IO identity for %s",
    async (characterUrl) => {
      // Break caught: a valid Warcraft Logs identity could start a divergent or invalid discovery run.
      const { dossiers, search } = fixture();

      await expect(
        dossiers.start({ characterUrl, headers })
      ).resolves.toMatchObject({
        kind: "character"
      });
      expect(search.create).toHaveBeenCalledWith({
        characterUrl: raiderUrl,
        headers
      });
    }
  );

  it("records a search that opened a dossier, under its canonical key", async () => {
    // Break caught: the landing page's recent searches would miss a character
    // searched by its Warcraft Logs URL, or list it under a second key.
    const { dossiers, repositories } = fixture();

    await dossiers.start({
      characterUrl: "https://www.warcraftlogs.com/character/eu/silvermoon/ryii",
      headers
    });

    expect(repositories.recentSearches?.record).toHaveBeenCalledWith(root);
  });

  it.each([
    { kind: "not_found", code: "character_not_found" },
    { kind: "not_found", code: "suppressed_character" },
    { kind: "rate_limited", limiter: "public_read", retryAfterSeconds: 5 },
    { kind: "failed", code: "upstream_unavailable" }
  ] as const)(
    "does not record a search that opened no dossier ($kind)",
    async (outcome) => {
      const { dossiers, repositories, search } = fixture();
      vi.mocked(search.create).mockResolvedValue(outcome);

      await expect(
        dossiers.start({ characterUrl: raiderUrl, headers })
      ).resolves.toBe(outcome);
      expect(repositories.recentSearches?.record).not.toHaveBeenCalled();
    }
  );

  it("still starts the dossier when recording the search fails", async () => {
    // Break caught: a failed write to a convenience list turned a working
    // search into an error page.
    const { dossiers, repositories } = fixture();
    vi.mocked(repositories.recentSearches!.record).mockRejectedValue(
      new Error("database_unavailable")
    );

    await expect(
      dossiers.start({ characterUrl: raiderUrl, headers })
    ).resolves.toMatchObject({ kind: "character" });
  });

  it("lists recent searches from the repository", async () => {
    // In progress comes from the group read's active run (#932).
    const { dossiers, repositories } = fixture({ activeDiscoveryRun: true });
    const recent = [
      {
        key: root,
        displayName: "Ryii",
        searchedAt: new Date("2026-09-26T12:00:00Z"),
        inProgress: true
      }
    ];
    vi.mocked(repositories.recentSearches!.listRecent).mockResolvedValue(
      recent
    );

    await expect(dossiers.listRecentSearches(10)).resolves.toEqual(recent);
    expect(repositories.recentSearches?.listRecent).toHaveBeenCalledWith(10);
  });

  it("lists recent searches in one database call however many are listed", async () => {
    // Break caught: a group read per listed character made 12 database calls
    // of one landing-page request (#971).
    const { dossiers, repositories } = fixture();
    const read = vi.spyOn(repositories.groupReads, "read");
    vi.mocked(repositories.recentSearches!.listRecent).mockResolvedValue(
      ["ryii", "ryun", "erilla"].map((name) => ({
        key: { ...root, name },
        displayName: name,
        searchedAt: new Date("2026-09-26T12:00:00Z"),
        inProgress: false
      }))
    );
    const scope = createMeasurementScope();

    await expect(dossiers.listRecentSearches(10, scope)).resolves.toHaveLength(
      3
    );
    expect(scope.totals().dbCalls).toBe(1);
    expect(read).not.toHaveBeenCalled();
  });

  it("threads the request scope through to search.create so start's own database work is measured", async () => {
    // Break caught: start and addConnectedCharacter do real database and
    // queue work through search.create, so discarding the scope here would
    // leave dossier_start with a durationMs but no dbMs at all -- exactly
    // the endpoint the research doc measures as "submission to first response".
    const config = applicationConfigSchema.parse({
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32)
    });
    const searchRepositories = {
      groupReads: {
        async read() {
          return null;
        }
      },
      searchReservations: {
        async reserve() {
          return {
            kind: "reserved" as const,
            run: {
              id: "00000000-0000-4000-8000-000000000050",
              rootKey: root,
              rootCharacterId: null,
              queueJobId: null,
              status: "queued" as const,
              callerClass: "public" as const,
              attempt: 0,
              nextRetryAt: null,
              errorCode: null,
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
              snapshotId: null
            }
          };
        },
        async cancel() {},
        async listPending() {
          return [];
        },
        async markEnqueued() {}
      },
      snapshots: {
        async getCurrent() {
          return null;
        },
        async find() {
          return null;
        },
        async listHistory() {
          return { items: [], nextCursor: null };
        },
        async create() {
          throw new Error("not used");
        },
        async createAndFinishFingerprintSweep() {
          throw new Error("not used");
        }
      },
      manualConnections: {
        async add() {
          return "added" as const;
        },
        async list() {
          return [];
        }
      },
      runs: {
        async createOrReuse() {
          throw new Error("not used");
        },
        async claim() {
          return null;
        },
        async markRetrying() {},
        async completeWithLiveSweepSnapshot() {},
        async recordGuildReadsDropped() {},
        async markCompletionSeen() {},
        async fail() {},
        async find() {
          return null;
        },
        async findActive() {
          return null;
        },
        async listRecent() {
          return [];
        }
      },
      suppressions: {
        async suppress() {},
        async isActive() {
          return false;
        },
        async cleanupExpired() {
          return 0;
        }
      },
      rateLimits: {
        async check() {
          return { allowed: true, retryAt: null };
        },
        async reserve() {
          return { allowed: true, retryAt: null };
        },
        async reserveRead() {
          return { allowed: true, retryAt: null };
        },
        async cleanupExpired() {
          return 0;
        }
      },
      negativeCache: {
        async put() {},
        async putAndFailRun() {},
        async find() {
          return null;
        },
        async cleanupExpired() {
          return 0;
        }
      },
      evidence: {
        async reserve() {
          throw new Error("not used");
        },
        async find() {
          return null;
        },
        async claim() {
          return null;
        },
        async markEnqueued() {
          throw new Error("not used");
        },
        async publish() {
          throw new Error("not used");
        },
        async fail() {
          throw new Error("not used");
        },
        async getCompleted() {
          return null;
        },
        async listStatus() {
          return [];
        }
      },
      fingerprintSweeps: {
        async requestAdmission() {
          return { kind: "not_due" as const };
        },
        async recordRequest() {},
        async finish() {},
        async release() {},
        async listWaiting() {
          return [];
        },
        async listAdmittedUndispatched() {
          return [];
        },
        async markDispatched() {},
        async admitWaiting() {
          return { kind: "settled" as const };
        },
        async cleanupExpired() {
          return 0;
        }
      }
    } as unknown as Repositories;
    const queue: Pick<DiscoveryQueue, "enqueue"> = {
      async enqueue() {
        return "job-1";
      }
    };
    const search = createSearchService({
      repositories: searchRepositories,
      queue,
      raiderio: {
        async getCharacter() {
          return {
            key: root,
            displayName: "Ryii",
            className: "Mage",
            level: 80,
            guild: null,
            ownerId: null,
            profileGuess: null,
            declaredMain: null
          };
        }
      },
      config
    });
    const dossiers = createApplicantDossierService({
      repositories: {
        snapshots: {},
        evidence: {},
        manualConnections: {},
        runs: {},
        recentSearches: {},
        suppressions: {},
        characters: {},
        groupReads: {}
      } as unknown as Pick<
        Repositories,
        | "snapshots"
        | "evidence"
        | "manualConnections"
        | "runs"
        | "recentSearches"
        | "suppressions"
        | "characters"
      > & { groupReads: GroupReadRepository },
      search,
      queue: {
        enqueueCharacterEvidence: vi.fn(),
        promoteCharacterEvidence: vi.fn()
      },
      blizzard: {
        getCompletedAchievements: vi.fn()
      },
      raiderio: {
        getMythicBossRankings: vi.fn(),
        getCharacter: vi.fn()
      },
      config,
      evidenceJobCredentialEncryptionKey: encryptionKey
    });
    const scope = createMeasurementScope();

    const result = await dossiers.start(
      { characterUrl: raiderUrl, headers },
      scope
    );

    expect(result).toMatchObject({ kind: "job" });
    expect(scope.totals().dbCalls).toBeGreaterThan(0);
  });

  it("measures the read path's database work and keeps the buckets disjoint", async () => {
    // Break caught: read and readInitial passed options.repositories in raw, so
    // the dossier endpoint -- the heaviest database path in the system, and the
    // one the design's "database or queue?" question is about -- could never
    // report dbMs, dbCalls or dbMaxCallMs at all.
    const { dossiers } = fixture();
    // Every clock read advances, so nesting would double count and break the
    // inequality rather than silently reading as zero.
    let tick = 0;
    const monotonic = () => tick++;
    const scope = createMeasurementScope(monotonic);

    const startedAt = monotonic();
    const result = await dossiers.read(root, undefined, undefined, scope);
    const durationMs = monotonic() - startedAt;

    expect(result.kind).toBe("ready");
    const totals = scope.totals();
    expect(totals.dbCalls).toBeGreaterThan(0);
    expect(totals.dbMs).toBeGreaterThan(0);
    expect(totals.dbMaxCallMs).toBeGreaterThan(0);

    // Provider timing sits inside the bounded-cache loaders, which do no
    // database work, so every measured bucket is a disjoint slice of the call.
    // The assembly stages are `assemble`'s own breakdown (#863), so they are
    // summed against it instead of against the call.
    const isStage = (field: string) =>
      field !== "assembleMs" && /^assemble[A-Z]/.test(field);
    const sumMs = (keep: (field: string) => boolean) =>
      Object.entries(totals)
        .filter(
          ([field, value]) =>
            typeof value === "number" &&
            field.endsWith("Ms") &&
            !field.endsWith("MaxCallMs") &&
            field !== "limiterWaitMs" &&
            keep(field)
        )
        .reduce((total, [, value]) => total + (value as number), 0);
    expect(sumMs((field) => !isStage(field))).toBeLessThanOrEqual(durationMs);
    expect(sumMs(isStage)).toBeGreaterThan(0);
    expect(sumMs(isStage)).toBeLessThanOrEqual(totals.assembleMs as number);
  });

  it("measures the readInitial path's database work", async () => {
    const { dossiers } = fixture();
    const scope = createMeasurementScope();

    await dossiers.readInitial(root, undefined, undefined, scope);

    expect(scope.totals().dbCalls).toBeGreaterThan(0);
  });

  it("times assembly once the evidence is in, less its database reads", async () => {
    // Issue #687: about 370 ms of a production dossier read sat in no bucket.
    // `assemble` is the read's own work on evidence already in hand, so time
    // spent gathering that evidence, and the reads made beside the provider
    // phase (#821), must stay in `db` rather than being charged to it.
    const { dossiers, repositories } = fixture();
    let now = 0;
    const scope = createMeasurementScope(() => now);
    Object.assign(repositories.evidence, {
      historicAliasesOf: vi.fn(async () => {
        now += 1000;
        return [];
      }),
      latestTierSearches: vi.fn(async () => {
        now += 30;
        return [];
      }),
      withCompletedEvidence: vi.fn(async () => {
        now += 50;
        return [root];
      })
    });

    const result = await dossiers.read(root, undefined, undefined, scope);

    expect(result.kind).toBe("ready");
    const totals = scope.totals();
    expect(totals.assembleCalls).toBe(1);
    expect(totals.assembleMs).toBe(0);
    expect(totals.dbMs).toBeGreaterThanOrEqual(1080);
    // Nor is a stage charged for the reads made inside it (#863).
    expect(totals).toMatchObject({
      assembleBuildMs: 0,
      assembleTierSearchMs: 0,
      assembleGuildHistoryMs: 0,
      assembleValidateMs: 0
    });
  });

  it("splits assembly into named stages that account for it (#863)", async () => {
    // Break caught: assembly was one `assemble` bucket, so a regression could
    // be placed in a stage only by profiling the dossier locally.
    const { dossiers } = fixture();
    let tick = 0;
    const scope = createMeasurementScope(() => tick++);

    await dossiers.read(root, undefined, undefined, scope);

    const totals = scope.totals();
    const stages = [
      "assembleBuild",
      "assembleTierSearch",
      "assembleGuildHistory",
      "assembleValidate"
    ];
    for (const stage of stages) {
      expect(totals[`${stage}Calls`]).toBe(1);
      expect(totals[`${stage}Ms`]).toBeGreaterThan(0);
    }
    const stageMs = stages.reduce(
      (total, stage) => total + (totals[`${stage}Ms`] as number),
      0
    );
    // Every clock read is a tick, so the gap is the reads `assemble` makes
    // around its stages: their own start and end. No tier search is in
    // flight, so no stage reads the database. Giving the loop a turn costs one
    // more read each time (#788). Never a whole stage.
    expect(stageMs).toBeLessThanOrEqual(totals.assembleMs as number);
    expect((totals.assembleMs as number) - stageMs).toBeLessThanOrEqual(
      stages.length * 2 + (totals.loopYieldCalls as number)
    );
  });

  /** Kills and wipes on every catalogued boss, enough to be a large read. */
  function largeEvidence(nights: number) {
    const bosses = supportedRaidCatalogue().flatMap((raid) =>
      raid.encounters.map((encounter) => ({
        raidId: raid.raidId,
        raidName: raid.raidName,
        bossId: encounter.bossId,
        bossName: encounter.bossName,
        journalBossId: encounter.bossId,
        bossOrder: encounter.bossOrder
      }))
    );
    const pull = (kind: string, boss: number, night: number) => {
      const reportUrl = `https://www.warcraftlogs.com/reports/${kind}${boss}n${night}`;
      return {
        ...bosses[boss]!,
        id: `${kind}-${boss}-${night}`,
        reportUrl,
        fightUrl: `${reportUrl}#fight=1`,
        guild: { name: "Example Guild", realm: "silvermoon" }
      };
    };
    const at = (night: number) =>
      new Date(Date.UTC(2024, 9, 1 + night, 20)).toISOString();
    const indexes = bosses.flatMap((_, boss) =>
      Array.from({ length: nights }, (_, night) => ({ boss, night }))
    );
    return {
      additionalKills: indexes.map(({ boss, night }) => ({
        ...pull("kill", boss, night),
        killedAt: at(night),
        historicWorldRank: 1,
        historicRankCheckedAt: at(night),
        parsesReadAt: null,
        performance: {
          damage: { state: "available" as const, percentile: 0 },
          healing: { state: "not_applicable" as const },
          bossDamage: { state: "unavailable" as const }
        }
      })) satisfies StoredCharacterMythicKill[],
      wipes: indexes.map(({ boss, night }) => ({
        ...pull("wipe", boss, night),
        attemptedAt: at(night)
      })) satisfies StoredCharacterMythicWipe[]
    };
  }

  it("lets the event loop turn between the stages of a large assembly (#788)", async () => {
    // Break caught: the stages were separated only by `await`s of resolved
    // promises, which never leave the microtask queue, so the whole assembly
    // held every other request on the process. Counts turns, not time.
    const { dossiers } = fixture(largeEvidence(3));
    let turns = 0;
    let counting = true;
    const count = () => {
      turns += 1;
      if (counting) setImmediate(count);
    };
    setImmediate(count);
    const measured = createMeasurementScope();
    const spans = new Map<string, { from: number; to: number }>();
    const scope: typeof measured = {
      ...measured,
      time: (prefix, work, label) =>
        measured.time(
          prefix,
          async (excluded) => {
            const from = turns;
            try {
              return await work(excluded);
            } finally {
              spans.set(prefix, { from, to: turns });
            }
          },
          label
        )
    };

    const result = await dossiers.read(root, undefined, undefined, scope);
    const finished = turns;
    counting = false;

    expect(result.kind).toBe("ready");
    expect(measured.totals().assembledKills).toBeGreaterThan(500);
    const build = spans.get("assembleBuild")!;
    const guildHistory = spans.get("assembleGuildHistory")!;
    const validate = spans.get("assembleValidate")!;
    // Other work runs before the build, and between it and the next stages.
    expect(build.from).toBeGreaterThan(spans.get("assemble")!.from);
    expect(guildHistory.from).toBeGreaterThan(build.to);
    expect(validate.from).toBeGreaterThan(guildHistory.to);
    // Between summarising the raids and parsing the whole dossier.
    expect(validate.to).toBeGreaterThan(validate.from);
    // And before the caller serialises it.
    expect(finished).toBeGreaterThan(validate.to);
  });

  it("charges the time it gives away to its own bucket, not assembly's (#788)", async () => {
    // Break caught: other requests' work, run while a read waits its turn,
    // reading as slower assembly on a busy process.
    const { dossiers } = fixture();
    let now = 0;
    let running = true;
    const others = () => {
      now += 1_000;
      if (running) setImmediate(others);
    };
    const scope = createMeasurementScope(() => now);
    setImmediate(others);

    await dossiers.read(root, undefined, undefined, scope);
    running = false;

    const totals = scope.totals();
    expect(totals).toMatchObject({
      assembleMs: 0,
      assembleBuildMs: 0,
      assembleTierSearchMs: 0,
      assembleGuildHistoryMs: 0,
      assembleValidateMs: 0
    });
    expect(totals.loopYieldMs).toBeGreaterThanOrEqual(5_000);
    expect(totals.loopYieldCalls).toBe(5);
  });

  it("counts the evidence assembled as integers alone (#863)", async () => {
    const { dossiers } = fixture();
    const scope = createMeasurementScope();

    await dossiers.read(root, undefined, undefined, scope);

    const totals = scope.totals();
    for (const field of [
      "assembledKills",
      "assembledWipes",
      "assembledFirstKills"
    ]) {
      expect(Number.isInteger(totals[field])).toBe(true);
    }
  });

  it("times the readInitial path's assembly as well", async () => {
    const { dossiers } = fixture();
    const scope = createMeasurementScope();

    await dossiers.readInitial(root, undefined, undefined, scope);

    expect(scope.totals().assembleCalls).toBe(1);
    expect(scope.totals().assembleMs).toEqual(expect.any(Number));
  });

  it("threads the request scope through addConnectedCharacter's call to search.create", async () => {
    const { dossiers, search } = fixture();
    const scope = createMeasurementScope();

    await dossiers.addConnectedCharacter(
      root,
      {
        characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
        headers
      },
      scope
    );

    expect(search.create).toHaveBeenCalledWith(
      expect.objectContaining({
        startedFrom: "connection",
        characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts"
      }),
      scope
    );
  });

  it("returns the existing active discovery result without creating another run", async () => {
    // Break caught: an in-flight search could be replaced instead of reused by dossier start.
    const { dossiers, search, runsCreate } = fixture();
    const active = {
      kind: "job",
      jobId: "00000000-0000-4000-8000-000000000010",
      status: "running",
      statusUrl: "/api/v1/searches/00000000-0000-4000-8000-000000000010",
      characterUrl: "/characters/eu/silvermoon/ryii",
      staleCharacter: null,
      joinedExistingRun: true,
      profile: {
        key: root,
        displayName: "Ryii",
        className: "Mage",
        level: 80,
        guild: null,
        ownerId: null,
        profileGuess: null,
        declaredMain: null
      }
    } as const;
    vi.mocked(search.create).mockResolvedValue(active);

    await expect(
      dossiers.start({ characterUrl: raiderUrl, headers })
    ).resolves.toBe(active);
    expect(search.create).toHaveBeenCalledTimes(1);
    expect(runsCreate).not.toHaveBeenCalled();
  });

  it("reports when the dossier's evidence was last collected", async () => {
    // Break caught: the refresh control shows how stale a dossier is and
    // chooses its own mode from the same value, so the reader can tell why a
    // press did a light refresh rather than a full one.
    const { dossiers } = fixture({
      evidenceCompletedAt: new Date("2026-09-16T09:30:00.000Z")
    });

    const result = await dossiers.read(root);

    expect(result).toMatchObject({
      kind: "ready",
      dossier: { lastCollectedAt: "2026-09-16T09:30:00.000Z" }
    });
  });

  it("assembles current snapshot evidence from the durable cache without calling Warcraft Logs", async () => {
    // Break caught: evidence reads could persist a dossier or lose the Warcraft Logs link matching a boss and timestamp.
    const { dossiers, repositories, runsCreate, warcraftLogs } = fixture();

    const result = await dossiers.read(root);

    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        characters: [
          {
            displayName: "Ryii",
            className: "Mage",
            raiderIoUrl: raiderUrl,
            source: "raiderio_declared"
          },
          {
            displayName: "Ryalts",
            className: "Priest",
            raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
            source: "fingerprint_derived"
          }
        ],
        raids: expect.arrayContaining([
          raidWithKill({
            reportUrl: "https://www.warcraftlogs.com/reports/example#fight=9",
            historicWorldRank: 2
          })
        ]),
        cuttingEdges: [{ achievementId: "40254" }],
        research: {
          state: "complete",
          message: "Linked-character research is complete."
        }
      }
    });
    expect(repositories.snapshots.create).not.toHaveBeenCalled();
    expect(runsCreate).not.toHaveBeenCalled();
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
  });

  it("identifies each character whose evidence is still gathering", async () => {
    const result = await fixture({ gatheringCharacter: alt }).dossiers.read(
      root
    );

    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        characters: [
          { key: root, researchState: "complete" },
          { key: alt, researchState: "gathering" }
        ]
      }
    });
  });

  it("names the run a gathering dossier is waiting on, so the page can watch it", async () => {
    // #690: the page watches these runs instead of re-reading the dossier.
    const gathering = await fixture({ gatheringCharacter: alt }).dossiers.read(
      root
    );
    const settled = await fixture().dossiers.read(root);

    if (gathering.kind !== "ready" || settled.kind !== "ready")
      throw new Error("expected_ready");
    expect(gathering.dossier.evidenceRunIds).toEqual([
      "10000000-0000-4000-8000-000000000013"
    ]);
    expect(settled.dossier).not.toHaveProperty("evidenceRunIds");
  });

  it("names an in-flight tier search's run, which no character row carries", async () => {
    // A character past the display cap has no row, so its tier search is the
    // only run the page could otherwise not see.
    const createdAt = new Date(Date.now() - 60 * 1_000);
    const result = await fixture({
      tierSearches: [
        {
          key: root,
          raidId: "42",
          status: "running",
          createdAt,
          runId: "10000000-0000-4000-8000-000000000021"
        },
        {
          key: alt,
          raidId: "42",
          status: "complete",
          createdAt,
          runId: "10000000-0000-4000-8000-000000000022"
        }
      ]
    }).dossiers.read(root);

    if (result.kind !== "ready") throw new Error("expected_ready");
    expect(result.dossier.evidenceRunIds).toEqual([
      "10000000-0000-4000-8000-000000000021"
    ]);
  });

  it("reports watched runs' progress without assembling the dossier", async () => {
    const running = "10000000-0000-4000-8000-000000000013";
    const settled = "10000000-0000-4000-8000-000000000014";
    const retrying = "10000000-0000-4000-8000-000000000015";
    const deferred = "10000000-0000-4000-8000-000000000016";
    const { dossiers, repositories } = fixture({
      runProgress: [
        {
          id: running,
          status: "running",
          deferred: false,
          key: root,
          phases: [
            {
              id: "warcraft_logs_history",
              state: "completed",
              limitationCode: null
            },
            { id: "publication", state: "active", limitationCode: null }
          ]
        },
        {
          id: settled,
          status: "partial",
          deferred: false,
          key: root,
          phases: [
            { id: "publication", state: "completed", limitationCode: null }
          ]
        },
        {
          id: retrying,
          status: "retrying",
          deferred: false,
          key: root,
          phases: []
        },
        // Deferred for the points allowance: still `running`, but waiting,
        // possibly for an hour, so the page must not ask twice a second.
        {
          id: deferred,
          status: "running",
          deferred: true,
          key: root,
          phases: []
        }
      ]
    });

    await expect(
      dossiers.readEvidenceRunProgress([running, settled, retrying, deferred])
    ).resolves.toEqual([
      {
        id: running,
        key: root,
        state: "running",
        evidenceState: "scanning",
        collectionProgress: [
          { id: "warcraft_logs_history", state: "completed" },
          { id: "publication", state: "active" }
        ],
        version: "running:warcraft_logs_history:completed::publication:active:"
      },
      {
        id: settled,
        key: root,
        state: "settled",
        evidenceState: "partial",
        collectionProgress: [{ id: "publication", state: "completed" }],
        version: "partial:publication:completed:"
      },
      {
        id: retrying,
        key: root,
        state: "queued",
        evidenceState: "waiting",
        collectionProgress: [],
        version: "retrying"
      },
      {
        id: deferred,
        key: root,
        state: "queued",
        evidenceState: "scanning",
        collectionProgress: [],
        version: "running-deferred"
      }
    ]);
    expect(repositories.evidence.reserve).not.toHaveBeenCalled();
    expect(repositories.snapshots.getCurrent).not.toHaveBeenCalled();

    await expect(dossiers.readEvidenceRunProgress([])).resolves.toEqual([]);
    expect(repositories.evidence.readRunProgress).toHaveBeenCalledTimes(1);
  });

  it("shows the active run's collection steps beneath a gathering character", async () => {
    const at = new Date("2026-09-11T12:01:00.000Z");
    const result = await fixture({
      gatheringCharacter: alt,
      activePhases: [
        {
          id: "warcraft_logs_identity_resolution",
          ordinal: 0,
          state: "completed",
          startedAt: at,
          completedAt: at,
          limitationCode: null
        },
        {
          id: "warcraft_logs_history",
          ordinal: 1,
          state: "limited",
          startedAt: at,
          completedAt: at,
          limitationCode: "schema_drift"
        },
        {
          id: "warcraft_logs_tier_bests",
          ordinal: 2,
          state: "skipped",
          startedAt: null,
          completedAt: at,
          limitationCode: null
        },
        {
          id: "warcraft_logs_fight_parses",
          ordinal: 3,
          state: "active",
          startedAt: at,
          completedAt: null,
          limitationCode: null
        },
        {
          id: "publication",
          ordinal: 4,
          state: "pending",
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }
      ]
    }).dossiers.read(root);

    if (result.kind !== "ready") throw new Error("expected_ready");
    expect(result.dossier.characters[0]).not.toHaveProperty(
      "collectionProgress"
    );
    expect(result.dossier.characters[1]?.collectionProgress).toEqual([
      { id: "warcraft_logs_identity_resolution", state: "completed" },
      // The ledger stores provider codes; the contract speaks its own.
      {
        id: "warcraft_logs_history",
        state: "limited",
        limitationCode: "schema_changed"
      },
      { id: "warcraft_logs_tier_bests", state: "skipped" },
      { id: "warcraft_logs_fight_parses", state: "active" },
      { id: "publication", state: "pending" }
    ]);
  });

  it("drops a ledger step the contract does not know rather than failing the read", async () => {
    const result = await fixture({
      gatheringCharacter: alt,
      activePhases: [
        {
          id: "warcraft_logs_history",
          ordinal: 0,
          state: "active",
          startedAt: null,
          completedAt: null,
          limitationCode: "a_code_from_the_future"
        },
        {
          id: "a_phase_from_the_future",
          ordinal: 1,
          state: "pending",
          startedAt: null,
          completedAt: null,
          limitationCode: null
        }
      ]
    }).dossiers.read(root);

    if (result.kind !== "ready") throw new Error("expected_ready");
    expect(result.dossier.characters[1]?.collectionProgress).toEqual([
      { id: "warcraft_logs_history", state: "active" }
    ]);
  });

  it("omits collection steps for a run that recorded no ledger", async () => {
    const result = await fixture({ gatheringCharacter: alt }).dossiers.read(
      root
    );

    if (result.kind !== "ready") throw new Error("expected_ready");
    expect(result.dossier.characters[1]).not.toHaveProperty(
      "collectionProgress"
    );
  });

  it("reports gathering while a refresh re-collects evidence that is still fresh", async () => {
    // Break caught: the refresh button forces a run past the freshness window,
    // so the read that started it saw `fresh` and reported no gathering --
    // leaving the button enabled during exactly the run it queued.
    const result = await fixture({ refreshingCharacter: alt }).dossiers.read(
      root
    );

    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        research: { state: "gathering" },
        characters: [
          // The stored evidence is still complete -- a refresh running over it
          // does not make it incomplete -- but the row being re-collected
          // still has to show it, or the spinner appears against every parse
          // while Connected Characters sits there looking settled.
          { key: root, evidenceState: "complete", researchState: "complete" },
          { key: alt, evidenceState: "complete", researchState: "gathering" }
        ]
      }
    });
  });

  it("says when partial evidence will collect again, and only then (#663)", async () => {
    // Break caught: the page could not tell a partial run that the next read
    // after its retry time resumes from one that is final, so it re-read the
    // whole dossier every 10 s for as long as the tab stayed open.
    const resumesAt = new Date("2026-09-27T13:00:00.000Z");
    const resuming = await fixture({
      evidenceStatus: "partial",
      evidenceRetryAfterAt: resumesAt
    }).dossiers.read(root);
    if (resuming.kind !== "ready") throw new Error("dossier_not_ready");
    expect(resuming.dossier.characters).toMatchObject([
      {
        key: root,
        evidenceState: "partial",
        evidenceResumesAt: resumesAt.toISOString()
      },
      {
        key: alt,
        evidenceState: "partial",
        evidenceResumesAt: resumesAt.toISOString()
      }
    ]);

    // A capped tier search adds to the evidence too, and the sooner of the
    // two is the read that changes the row.
    const tierSearchDue = new Date("2026-09-27T12:30:00.000Z");
    const walking = await fixture({
      evidenceStatus: "partial",
      evidenceRetryAfterAt: resumesAt,
      tierSearchResumesAt: tierSearchDue
    }).dossiers.read(root);
    if (walking.kind !== "ready") throw new Error("dossier_not_ready");
    expect(walking.dossier.characters[0]).toMatchObject({
      evidenceResumesAt: tierSearchDue.toISOString()
    });
    const walkingOnly = await fixture({
      evidenceStatus: "partial",
      tierSearchResumesAt: tierSearchDue
    }).dossiers.read(root);
    if (walkingOnly.kind !== "ready") throw new Error("dossier_not_ready");
    expect(walkingOnly.dossier.characters[0]).toMatchObject({
      evidenceResumesAt: tierSearchDue.toISOString()
    });

    const final = await fixture({ evidenceStatus: "partial" }).dossiers.read(
      root
    );
    if (final.kind !== "ready") throw new Error("dossier_not_ready");
    for (const character of final.dossier.characters) {
      expect(character).toMatchObject({ evidenceState: "partial" });
      expect(character).not.toHaveProperty("evidenceResumesAt");
    }
  });

  it("discloses skipped fight times without making finished evidence partial", async () => {
    const result = await fixture({
      omittedInvalidTimestamp: true
    }).dossiers.read(root);

    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        characters: [
          { key: root, evidenceState: "complete" },
          { key: alt, evidenceState: "complete" }
        ],
        limitations: expect.arrayContaining([
          expect.objectContaining({
            source: "warcraft_logs",
            character: root,
            code: "invalid_fight_timestamp",
            message: expect.stringMatching(/timestamp.*omitted/i)
          })
        ])
      }
    });
  });

  it.each([
    "parse_private",
    "parse_rate_limited",
    "parse_request_cap",
    "parse_unavailable",
    "parse_schema_drift"
  ] as const)(
    "describes Warcraft Logs %s as missing parse availability, not kill history",
    async (code) => {
      const { dossiers } = fixture({ evidenceLimitationCode: code });

      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      const limitation = result.dossier.limitations.find(
        (item) =>
          item.source === "warcraft_logs" &&
          item.character !== null &&
          item.character.name === root.name
      );
      expect(limitation).toEqual(
        expect.objectContaining({
          code,
          message: expect.stringMatching(/parse/i)
        })
      );
      expect(limitation!.message).not.toContain("history is incomplete");
    }
  );

  it("describes the parse request cap as in progress rather than finished", async () => {
    // Break caught: the notice read as a verdict. Since #280 a capped run
    // sets a retry and resumes, so telling the reader the cap was reached and
    // stopping there described the opposite of what happens next (#297).
    const { dossiers } = fixture({
      evidenceLimitationCode: "parse_request_cap"
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");
    const limitation = result.dossier.limitations.find(
      (item) => item.code === "parse_request_cap"
    );
    expect(limitation?.message).toContain("resumes automatically");
    expect(limitation?.message).toContain("verified kill evidence");
  });

  it("describes points_budget_low as a deferral, not a parse failure", async () => {
    // Break caught: points_budget_low does not start with "parse_", so without an
    // explicit case it falls through limitationMessage's default and tells the
    // reader parse availability is partial -- when in fact nothing was collected
    // and the run is waiting for the allowance to reset.
    const { dossiers } = fixture({
      evidenceLimitationCode: "points_budget_low"
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");
    const limitation = result.dossier.limitations.find(
      (item) =>
        item.source === "warcraft_logs" &&
        item.character !== null &&
        item.character.name === root.name
    );
    expect(limitation).toEqual(
      expect.objectContaining({
        code: "points_budget_low",
        message:
          "Warcraft Logs collection was deferred because this dossier's hourly " +
          "points allowance is nearly spent. It resumes automatically once the " +
          "allowance resets; shown evidence is partial."
      })
    );
  });

  it("describes collection_failed as an interrupted collection, not a parse failure", async () => {
    // Break caught: `collection_failed` does not start with "parse_" either, so
    // without its own case it falls through to the default and tells a reader
    // that parse availability is partial -- when what actually happened is that
    // the collection was stopped before it could be stored (#292).
    const { dossiers } = fixture({
      evidenceLimitationCode: "collection_failed"
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");
    const limitation = result.dossier.limitations.find(
      (item) =>
        item.source === "warcraft_logs" &&
        item.character !== null &&
        item.character.name === root.name
    );
    expect(limitation).toEqual(
      expect.objectContaining({
        code: "collection_failed",
        message:
          "Warcraft Logs collection was interrupted by an error before it " +
          "could be stored. Shown evidence is partial and collection is " +
          "retried automatically; other kills or wipes may exist."
      })
    );
  });

  it("explains a deferral recorded on the run that is still collecting", async () => {
    // Break caught: limitations were read only from the completed run, and a
    // points-budget refusal publishes nothing -- so the copy written for a
    // deferral could never reach a reader, who saw an unexplained "collecting"
    // state instead for as long as the allowance stayed spent.
    const { dossiers } = fixture({
      gatheringCharacter: root,
      activeLimitationCode: "points_budget_low"
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");
    const limitation = result.dossier.limitations.find(
      (item) => item.code === "points_budget_low"
    );
    expect(limitation).toEqual(
      expect.objectContaining({
        source: "warcraft_logs",
        code: "points_budget_low"
      })
    );
  });

  describe("current limitations only (#526)", () => {
    const rootLimitations = <
      T extends Readonly<{ source: string; character: unknown }>
    >(
      limitations: readonly T[]
    ) =>
      limitations.filter(
        (item) =>
          item.source === "warcraft_logs" &&
          JSON.stringify(item.character) === JSON.stringify(root)
      );

    it("drops the last run's shortfalls once a newer full collection is re-reading them", async () => {
      // Break caught: a schema-drift notice from four days earlier sat beside
      // the row's own "collecting" spinner, read as today's state of a read
      // that was already being redone.
      const { dossiers } = fixture({
        evidenceStatus: "partial",
        evidenceLimitationCode: "schema_drift",
        evidenceParseLimitationCode: "parse_request_cap",
        omittedInvalidTimestamp: true,
        refreshingCharacter: root
      });

      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(rootLimitations(result.dossier.limitations)).toEqual([]);
    });

    it("keeps the collecting run's own shortfall while dropping the superseded one", async () => {
      const { dossiers } = fixture({
        evidenceStatus: "partial",
        evidenceLimitationCode: "request_cap",
        gatheringCharacter: root,
        activeLimitationCode: "points_budget_low"
      });

      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(
        rootLimitations(result.dossier.limitations).map((item) => item.code)
      ).toEqual(["points_budget_low"]);
    });

    it("keeps the last run's shortfalls while only a tier search is collecting", async () => {
      // A tier search re-reads one tier's attendance, not the history scan or
      // the parse budget, so the full run's shortfalls still stand.
      const { dossiers } = fixture({
        evidenceStatus: "partial",
        evidenceLimitationCode: "request_cap",
        refreshingCharacter: root,
        activeMode: "tier_search"
      });

      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(
        rootLimitations(result.dossier.limitations).map((item) => item.code)
      ).toEqual(["request_cap"]);
    });

    it("keeps the last run's shortfalls while only a light refresh is collecting", async () => {
      // Break caught (#541 review): a manual refresh inside the cooldown reads
      // one page and leaves the bookmark alone, yet it was treated as a full
      // collection -- so pressing refresh made a deep-history gap vanish.
      const { dossiers } = fixture({
        evidenceStatus: "partial",
        evidenceLimitationCode: "request_cap",
        omittedInvalidTimestamp: true,
        refreshingCharacter: root,
        activeLightRefresh: true
      });

      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(
        rootLimitations(result.dossier.limitations).map((item) => item.code)
      ).toEqual(["request_cap", "invalid_fight_timestamp"]);
    });

    it("keeps the last run's shortfalls when nothing newer is collecting", async () => {
      const { dossiers } = fixture({
        evidenceStatus: "partial",
        evidenceLimitationCode: "request_cap"
      });

      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(rootLimitations(result.dossier.limitations)).toEqual([
        expect.objectContaining({
          code: "request_cap",
          affects: "kill_history",
          recovery: "automatic"
        })
      ]);
    });
  });

  it("lists every parse reason the run met, naming the kills missing parses", async () => {
    // Break caught (#526): only the driving parse code reached the dossier,
    // so a private report behind a capped run was never mentioned, and no
    // entry said which kills the partial parses were on.
    const { dossiers } = fixture({
      evidenceStatus: "partial",
      evidenceLimitationCode: null,
      evidenceParseLimitationCode: "parse_request_cap",
      evidenceParseLimitationCodesSeen: ["parse_private", "parse_request_cap"],
      // A DPS kill with a good damage parse. Its healing and boss-damage
      // metrics stay unavailable because nothing ranks them, and it must not
      // be listed as missing parses (#541 review).
      additionalKills: [
        {
          id: "10000000-0000-4000-8000-000000000099",
          raidId: "42",
          raidName: "Nerub-ar Palace",
          bossId: "1233",
          bossName: "The Silken Court",
          journalBossId: null,
          bossOrder: 7,
          killedAt: "2024-09-30T20:00:00.000Z",
          reportUrl: "https://www.warcraftlogs.com/reports/example",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=8",
          guild: { name: "Example Guild", realm: "silvermoon" },
          historicWorldRank: 2,
          historicRankCheckedAt: null,
          parsesReadAt: null,
          performance: {
            damage: { state: "available", percentile: 91 },
            healing: { state: "unavailable" },
            bossDamage: { state: "unavailable" }
          }
        }
      ]
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");
    const parses = result.dossier.limitations.filter(
      (item) => item.character?.name === root.name && item.affects === "parses"
    );
    expect(parses.map((item) => item.code)).toEqual([
      "parse_request_cap",
      "parse_private"
    ]);
    for (const item of parses) {
      expect(item.encounters).toEqual([
        { raidName: "Nerub-ar Palace", bossName: "Queen Ansurek", kills: 1 }
      ]);
    }
    expect(parses.map((item) => item.recovery)).toEqual(["automatic", "none"]);
  });

  it.each([
    ["scheduled one", new Date("2099-01-01T00:00:00.000Z"), "automatic"],
    ["scheduled none", undefined, "none"]
  ] as const)(
    "promises a parse retry only when the run %s (#850)",
    async (_name, retryAfterAt, recovery) => {
      // Break caught: a report that is gone reads as `parse_unavailable`, whose
      // code alone says "retries automatically" though nothing will retry it.
      const { dossiers } = fixture({
        evidenceStatus: "partial",
        evidenceLimitationCode: null,
        evidenceParseLimitationCode: "parse_unavailable",
        ...(retryAfterAt ? { evidenceRetryAfterAt: retryAfterAt } : {})
      });
      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(
        result.dossier.limitations.find(
          (item) => item.code === "parse_unavailable"
        )?.recovery
      ).toBe(recovery);
    }
  );

  it("classifies Warcraft Logs recovery exactly as the retry policy does", () => {
    // The dossier promising "retries automatically" for a code the run never
    // reschedules, or the reverse, is the failure. `points_budget_low` and
    // `collection_failed` resume outside `retryDelayMsFor` -- the queue and
    // the failure cooldown -- so they are asserted on their own.
    const delays = { transientRetryMs: 1, capRetryMs: 1 };
    for (const [internal, contract] of [
      ["not_found", "not_found"],
      ["private", "private"],
      ["rate_limited", "rate_limited"],
      ["request_cap", "request_cap"],
      ["unavailable", "unavailable"],
      ["schema_drift", "schema_changed"],
      ["parse_private", "parse_private"],
      ["parse_rate_limited", "parse_rate_limited"],
      ["parse_request_cap", "parse_request_cap"],
      ["parse_unavailable", "parse_unavailable"],
      ["parse_schema_drift", "parse_schema_drift"],
      ["parse_identity_unmatched", "parse_identity_unmatched"]
    ] as const) {
      expect(limitationRecovery(contract), internal).toBe(
        retryDelayMsFor(internal, delays) === null ? "none" : "automatic"
      );
    }
    expect(limitationRecovery("points_budget_low")).toBe("automatic");
    expect(limitationRecovery("collection_failed")).toBe("automatic");
  });

  it("reads collected Cutting Edge rows without calling Blizzard again", async () => {
    const { dossiers, blizzard } = fixture({
      cuttingEdgesCollected: true,
      storedCuttingEdges: [
        { achievementId: "41297", completedAt: "2025-03-01T20:30:00.000Z" }
      ]
    });
    await expect(dossiers.read(root)).resolves.toMatchObject({
      dossier: { cuttingEdges: [{ achievementId: "41297" }] }
    });
    expect(blizzard.getCompletedAchievements).not.toHaveBeenCalled();
  });

  it("treats an empty completed Blizzard phase as a collected answer", async () => {
    const { dossiers, blizzard } = fixture({
      cuttingEdgesCollected: true,
      storedCuttingEdges: []
    });
    await expect(dossiers.read(root)).resolves.toMatchObject({
      dossier: { cuttingEdges: [] }
    });
    expect(blizzard.getCompletedAchievements).not.toHaveBeenCalled();
  });

  it("restores historic ranks for evidence published before ranks were stored", async () => {
    const { dossiers, raiderio, repositories } = fixture({
      historicWorldRank: null
    });
    await expect(dossiers.read(root)).resolves.toMatchObject({
      dossier: {
        raids: expect.arrayContaining([raidWithKill({ historicWorldRank: 2 })])
      }
    });
    expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(1);
    expect(
      repositories.evidence.recordHistoricRankLookups
    ).toHaveBeenCalledWith(
      expect.arrayContaining([
        { killId: "10000000-0000-4000-8000-000000000011", rank: 2 }
      ]),
      expect.any(Date)
    );
    await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(1);
  });

  it("does not re-request a successfully checked rankless kill", async () => {
    const { dossiers, raiderio } = fixture({
      historicWorldRank: null,
      historicRankCheckedAt: "2026-09-22T10:00:00.000Z"
    });
    await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();
  });

  it("stores a successful no-match lookup so later reads stop probing", async () => {
    const { dossiers, raiderio, repositories } = fixture({
      historicWorldRank: null
    });
    vi.mocked(raiderio.getMythicBossRankings).mockResolvedValue({
      kind: "rankings",
      rows: []
    });
    await dossiers.read(root);
    expect(
      repositories.evidence.recordHistoricRankLookups
    ).toHaveBeenCalledWith(
      expect.arrayContaining([
        { killId: "10000000-0000-4000-8000-000000000011", rank: null }
      ]),
      expect.any(Date)
    );
    await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(1);
  });

  it("settles a confirmed unknown guild as checked null without an outage", async () => {
    const { dossiers, raiderio, repositories } = fixture({
      historicWorldRank: null
    });
    vi.mocked(raiderio.getMythicBossRankings).mockResolvedValue({
      kind: "limitation",
      code: "not_found",
      guildNotFound: true,
      failureCode: "not_found"
    });
    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("Expected dossier");
    expect(
      result.dossier.limitations.filter((item) => item.source === "raiderio")
    ).toEqual([]);
    expect(result.dossier.raids).toEqual(
      expect.arrayContaining([raidWithKill({ historicWorldRank: null })])
    );
    expect(
      repositories.evidence.recordHistoricRankLookups
    ).toHaveBeenCalledWith(
      expect.arrayContaining([
        { killId: "10000000-0000-4000-8000-000000000011", rank: null }
      ]),
      expect.any(Date)
    );
    await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(1);
  });

  it.each(["not_found", "unavailable"] as const)(
    "attributes mixed %s failures only to unanswered bosses",
    async (code) => {
      const { dossiers, raiderio } = fixture({
        snapshot: storedSnapshot(storedSnapshot().characters.slice(0, 1)),
        historicWorldRank: null,
        additionalKills: [
          {
            id: "10000000-0000-4000-8000-000000000099",
            raidId: "42",
            raidName: "Nerub-ar Palace",
            bossId: "1233",
            bossName: "The Silken Court",
            journalBossId: null,
            bossOrder: 7,
            killedAt: "2024-09-30T20:00:00.000Z",
            reportUrl: "https://www.warcraftlogs.com/reports/example",
            fightUrl: "https://www.warcraftlogs.com/reports/example#fight=8",
            guild: { name: "Outage", realm: "silvermoon" },
            historicWorldRank: null,
            historicRankCheckedAt: null,
            parsesReadAt: null,
            performance: {
              damage: { state: "unavailable" },
              healing: { state: "unavailable" },
              bossDamage: { state: "unavailable" }
            }
          }
        ]
      });
      vi.mocked(raiderio.getMythicBossRankings).mockImplementation(
        async (request) =>
          request.guild?.name === "Outage"
            ? { kind: "limitation", code }
            : { kind: "limitation", code: "not_found", guildNotFound: true }
      );
      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      const failures = result.dossier.limitations.filter(
        (item) => item.source === "raiderio"
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]?.encounters).toEqual([
        { raidName: "Nerub-ar Palace", bossName: "The Silken Court", kills: 1 }
      ]);
    }
  );

  it.each([
    { kind: "limitation", code: "unavailable", failureCode: "http_4xx" },
    { kind: "limitation", code: "not_found" }
  ] as const)(
    "does not settle an unconfirmed $code rank failure",
    async (failure) => {
      const { dossiers, raiderio, repositories } = fixture({
        historicWorldRank: null
      });
      vi.mocked(raiderio.getMythicBossRankings).mockResolvedValue(failure);
      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("Expected dossier");
      expect(result.dossier.limitations).toContainEqual(
        expect.objectContaining({ source: "raiderio", code: failure.code })
      );
      expect(
        repositories.evidence.recordHistoricRankLookups
      ).not.toHaveBeenCalled();
      // A visitor gateway bypasses negative caching; durable evidence remains due.
      await dossiers.read(root, undefined, { raiderio });
      expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(2);
      expect(
        repositories.evidence.recordHistoricRankLookups
      ).not.toHaveBeenCalled();
    }
  );

  it("retries confirmed no-match persistence when the write fails", async () => {
    const { dossiers, raiderio, repositories } = fixture({
      historicWorldRank: null
    });
    vi.mocked(raiderio.getMythicBossRankings).mockResolvedValue({
      kind: "limitation",
      code: "not_found",
      guildNotFound: true
    });
    vi.mocked(
      repositories.evidence.recordHistoricRankLookups
    ).mockRejectedValue(new Error("write_failed"));
    const failedRead = await dossiers.read(root);
    expect(failedRead.kind).toBe("ready");
    expect(
      repositories.evidence.recordHistoricRankLookups
    ).toHaveBeenCalledTimes(1);
    await dossiers.read(root);
    expect(
      repositories.evidence.recordHistoricRankLookups
    ).toHaveBeenCalledTimes(2);
  });

  it("caps legacy rank fallback requests per dossier read", async () => {
    const additionalKills: StoredCharacterMythicKill[] = Array.from(
      { length: 50 },
      (_, index) => ({
        id: `10000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
        raidId: "42",
        raidName: "Nerub-ar Palace",
        bossId: "1234",
        bossName: "Queen Ansurek",
        journalBossId: null,
        bossOrder: 8,
        killedAt: "2024-10-01T20:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/example",
        fightUrl: `https://www.warcraftlogs.com/reports/example#fight=${index + 10}`,
        guild: { name: `Guild ${index}`, realm: "silvermoon" },
        historicWorldRank: null,
        historicRankCheckedAt: null,
        parsesReadAt: null,
        performance: {
          damage: { state: "unavailable" },
          healing: { state: "unavailable" },
          bossDamage: { state: "unavailable" }
        }
      })
    );
    const { dossiers, raiderio } = fixture({
      historicWorldRank: null,
      additionalKills
    });
    const result = await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(50);
    expect(result).toMatchObject({
      dossier: {
        limitations: expect.arrayContaining([
          expect.objectContaining({
            source: "raiderio",
            code: "request_cap",
            // The kills behind the lookups the cap turned away.
            encounters: [
              expect.objectContaining({
                raidName: "Nerub-ar Palace",
                bossName: "Queen Ansurek"
              })
            ]
          })
        ])
      }
    });
  });

  it.each(["rate_limited", "schema_drift"] as const)(
    "retries a %s rank lookup rather than caching its limitation",
    async (code) => {
      const { dossiers, raiderio } = fixture({ historicWorldRank: null });
      vi.mocked(raiderio.getMythicBossRankings).mockResolvedValueOnce({
        kind: "limitation",
        code,
        retryAfterMs: 1000
      });
      await dossiers.read(root);
      await dossiers.read(root);
      expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(2);
    }
  );

  it("keeps an unavailable lookup's observation and retry time fixed on cache replay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-22T10:00:00.000Z"));
      const { dossiers, raiderio } = fixture({ historicWorldRank: null });
      vi.mocked(raiderio.getMythicBossRankings).mockResolvedValue({
        kind: "limitation",
        code: "unavailable",
        retryAfterMs: 600_000
      });
      const first = await dossiers.read(root);
      vi.setSystemTime(new Date("2026-09-22T10:01:00.000Z"));
      const second = await dossiers.read(root);
      expect(raiderio.getMythicBossRankings).toHaveBeenCalledTimes(1);
      if (first.kind !== "ready" || second.kind !== "ready")
        throw new Error("expected_dossier");
      const firstLimitation = first.dossier.limitations.find(
        (item) => item.source === "raiderio"
      );
      const secondLimitation = second.dossier.limitations.find(
        (item) => item.source === "raiderio"
      );
      expect(secondLimitation).toEqual(firstLimitation);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps legacy kills visible when the rank fallback is unavailable", async () => {
    const { dossiers, raiderio } = fixture({ historicWorldRank: null });
    vi.mocked(raiderio.getMythicBossRankings).mockRejectedValueOnce(
      new Error("ranking unavailable")
    );
    await expect(dossiers.read(root)).resolves.toMatchObject({
      dossier: {
        raids: expect.arrayContaining([
          raidWithKill({ historicWorldRank: null })
        ]),
        limitations: expect.arrayContaining([
          expect.objectContaining({
            source: "raiderio",
            code: "unavailable",
            affects: "world_ranks",
            // Break caught (#526): the notice said "some" ranks without
            // naming the boss the reviewer would go looking for.
            encounters: [
              {
                raidName: "Nerub-ar Palace",
                bossName: "Queen Ansurek",
                kills: 2
              }
            ]
          })
        ])
      }
    });
  });

  it("retains Warcraft Logs evidence when Blizzard achievement data is unavailable", async () => {
    const { dossiers, blizzard } = fixture();
    vi.mocked(blizzard.getCompletedAchievements).mockRejectedValueOnce(
      Object.assign(new Error("blizzard_transient"), { kind: "transient" })
    );

    await expect(dossiers.read(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        raids: expect.arrayContaining([
          expect.objectContaining({ raidId: "1273" })
        ]),
        limitations: [
          { source: "blizzard", character: root, code: "unavailable" }
        ]
      }
    });
  });

  it("marks malformed Blizzard achievement data as a schema limitation", async () => {
    const { dossiers, blizzard } = fixture();
    vi.mocked(blizzard.getCompletedAchievements).mockRejectedValueOnce(
      Object.assign(new Error("blizzard_schema_drift"), {
        kind: "schema_drift"
      })
    );

    await expect(dossiers.read(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        limitations: [
          { source: "blizzard", character: root, code: "schema_changed" }
        ]
      }
    });
  });

  it("shows stored root evidence and keeps its freshness reservation when no snapshot exists", async () => {
    // Break caught: a missing discovery snapshot could hide durable evidence
    // keyed to the submitted character, even though that evidence can be read
    // independently and still pass through the ordinary freshness reservation.
    const { dossiers, repositories, raiderio } = fixture({ snapshot: null });

    await expect(dossiers.read(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        root,
        characters: [{ key: root, source: "submitted" }],
        raids: expect.arrayContaining([
          raidWithKill({
            reportUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
          })
        ]),
        research: {
          state: "initial",
          message:
            "Linked-character research is pending; stored evidence is shown only for the submitted character."
        }
      }
    });
    expect(repositories.evidence.hasCompleted).toHaveBeenCalledWith(root);
    // An ordinary read that found no snapshot is still an ordinary read, not
    // the initial one (#708).
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: root, origin: "dossier_read", root })
    );
    expect(raiderio.getCharacter).not.toHaveBeenCalled();
  });

  it("keeps linked-character uncertainty visible while stale root evidence refreshes", async () => {
    // Break caught: reserving a refresh for root-only evidence could replace
    // the linked-character disclosure with a generic evidence-gathering note,
    // making the single row look like a known-complete character list.
    const { dossiers } = fixture({
      snapshot: null,
      gatheringCharacter: root
    });

    await expect(dossiers.read(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        characters: [{ key: root, source: "submitted" }],
        research: {
          state: "gathering",
          message:
            "Linked-character research is pending, and historic mythic evidence is still gathering. Cached results for only the submitted character are shown."
        }
      }
    });
  });

  it("returns not_ready without contacting evidence sources when no snapshot or stored evidence exists", async () => {
    // Break caught: a missing discovery result could trigger unbounded third-party requests.
    const { dossiers, repositories, warcraftLogs } = fixture({
      snapshot: null,
      storedEvidence: false
    });

    await expect(dossiers.read(root)).resolves.toEqual({ kind: "not_ready" });
    expect(repositories.evidence.reserve).not.toHaveBeenCalled();
    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
  });

  it("reads cached root-only evidence without contacting snapshot repositories", async () => {
    // Break caught: initial dossier reads could bypass the durable cache and re-query Warcraft Logs.
    const { dossiers, repositories, runsCreate, warcraftLogs } = fixture();

    await expect(dossiers.readInitial(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        root,
        characters: [
          {
            key: root,
            displayName: "Ryii",
            source: "submitted"
          }
        ],
        raids: expect.arrayContaining([
          raidWithKill({
            reportUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
          })
        ]),
        research: {
          state: "initial",
          message:
            "Linked-character research is pending; stored evidence is shown only for the submitted character."
        }
      }
    });

    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: root, origin: "dossier_initial", root })
    );
    expect(repositories.snapshots.getCurrent).not.toHaveBeenCalled();
    expect(repositories.snapshots.create).not.toHaveBeenCalled();
    expect(runsCreate).not.toHaveBeenCalled();
  });

  it("marks a capped fingerprint snapshot as non-exhaustive", async () => {
    // Break caught: bounded linked-character discovery could be presented as complete.
    const snapshot = storedSnapshot();
    snapshot.state = "partial";
    snapshot.limitationCode = "fingerprint_sweep_capped";
    const { dossiers } = fixture({ snapshot });

    await expect(dossiers.read(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        research: {
          state: "partial",
          message:
            "Additional linked characters may exist; this dossier is not exhaustive."
        }
      }
    });
  });

  it("explains that an account without a public Raider.IO claim may be incomplete", async () => {
    // Break caught: `privacy_hidden` could be surfaced as if privacy hid every
    // missing character, instead of the actual uncertainty: Raider.IO exposes
    // no account claim, so the known reverse links may still be incomplete.
    const snapshot = storedSnapshot();
    snapshot.state = "partial";
    snapshot.limitationCode = "privacy_hidden";
    const { dossiers } = fixture({ snapshot });

    await expect(dossiers.read(root)).resolves.toMatchObject({
      kind: "ready",
      dossier: {
        research: {
          state: "partial",
          // The group read names the page's private roots (#932).
          message:
            "Raider.IO shows no public account claim for Ryii, so additional linked characters may exist."
        }
      }
    });
  });

  it("keeps participant-attributed Warcraft Logs evidence when Raider.IO is limited", async () => {
    // Break caught: Raider.IO does not publish historical per-character kill
    // records. A temporary Raider.IO limitation must not discard a public,
    // participant-attributed Warcraft Logs kill.
    const { dossiers } = fixture();

    const result = await dossiers.read(root);

    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        raids: expect.arrayContaining([
          raidWithKill({
            reportUrl: "https://www.warcraftlogs.com/reports/example#fight=9"
          })
        ]),
        limitations: []
      }
    });
  });

  it.each(["claimed", "fingerprint"] as const)(
    "prioritises the root and higher levels before capping %s characters",
    async (source) => {
      // Break caught: stored order or source priority could spend the cap on a low-level alt.
      const [submitted, linked] = storedSnapshot().characters;
      const low = {
        ...linked!,
        level: 10,
        source:
          source === "claimed" ? ("fingerprint" as const) : ("claimed" as const)
      };
      const high = {
        ...linked!,
        key: third,
        displayName: "Third",
        level: 100,
        source
      };
      const input = { ...submitted!, level: 1 };
      const snapshot = storedSnapshot([low, high, input]);
      const original = structuredClone(snapshot);
      const { dossiers, repositories, blizzard } = fixture({
        snapshot,
        characterCap: 2
      });

      const result = await dossiers.read(root);

      expect(result).toMatchObject({
        kind: "ready",
        dossier: {
          characters: [{ key: root }, { key: third }],
          limitations: [{ character: alt, code: "request_cap" }]
        }
      });
      expect(
        vi
          .mocked(repositories.evidence.reserve)
          .mock.calls.map(([{ key }]) => key)
      ).toEqual([root, third]);
      expect(
        vi
          .mocked(blizzard.getCompletedAchievements)
          .mock.calls.map(([key]) => key)
      ).toEqual(source === "fingerprint" ? [root] : [root, third]);
      expect(snapshot).toEqual(original);
    }
  );

  it("orders equal-level characters by region, realm, then name regardless of stored order", async () => {
    // Break caught: unstable or partial tie-breaking changes which characters get evidence under a cap.
    const [submitted, linked] = storedSnapshot().characters;
    const keys = [
      { region: "us", realm: "aegwynn", name: "aaa" },
      { region: "eu", realm: "silvermoon", name: "zzz" },
      { region: "eu", realm: "silvermoon", name: "aaa" },
      { region: "eu", realm: "aegwynn", name: "zzz" }
    ] as const;
    const characters = keys.map((key) => ({ ...linked!, key }));
    for (const ordered of [characters, [...characters].reverse()]) {
      const { dossiers } = fixture({
        snapshot: storedSnapshot([...ordered, submitted!])
      });
      const result = await dossiers.read(root);
      expect(result.kind).toBe("ready");
      if (result.kind !== "ready") throw new Error("Expected a ready dossier");
      expect(result.dossier.characters.map(({ key }) => key)).toEqual([
        root,
        keys[3],
        keys[2],
        keys[1],
        keys[0]
      ]);
    }
  });

  it("researches and lists every character of the largest real roster by default", async () => {
    // Break caught (#555): the default cap of 12 researched only the first
    // twelve characters and dropped the rest from the dossier, so six of the
    // prod environment's 35 rosters (the largest has 23) hid real characters.
    const alts = Array.from({ length: 22 }, (_, index) => {
      const name = `alt${String(index + 1).padStart(2, "0")}`;
      return {
        characterId: `10000000-0000-4000-8000-${String(index + 200).padStart(12, "0")}`,
        key: { region: "eu" as const, realm: "silvermoon", name },
        displayName: name,
        className: "Priest",
        level: 80,
        guild: null,
        raiderIoUrl: `https://raider.io/characters/eu/silvermoon/${name}`,
        source: "claimed" as const,
        displayOrder: index + 1
      };
    });
    const { dossiers, repositories } = fixture({
      snapshot: storedSnapshot([storedSnapshot().characters[0]!, ...alts])
    });

    const result = await dossiers.read(root);

    if (result.kind !== "ready") throw new Error("Expected dossier");
    expect(result.dossier.characters).toHaveLength(23);
    expect(repositories.evidence.reserve).toHaveBeenCalledTimes(23);
    expect(
      result.dossier.limitations.filter((item) => item.code === "request_cap")
    ).toEqual([]);
  });

  it("reports every evidence stream skipped by the character cap", async () => {
    // Break caught: a cap could silently omit evidence. The root is always
    // a member of its own group page (#932), so it takes the first slot.
    const { dossiers, repositories, warcraftLogs } = fixture({
      characterCap: 2,
      snapshot: storedSnapshot([
        storedSnapshot().characters[0]!,
        {
          characterId: "10000000-0000-4000-8000-000000000003",
          key: alt,
          displayName: "Ryalts",
          className: "Priest",
          level: 80,
          guild: null,
          raiderIoUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
          source: "fingerprint",
          displayOrder: 7
        },
        {
          characterId: "10000000-0000-4000-8000-000000000004",
          key: third,
          displayName: "Third",
          className: "Warrior",
          level: 80,
          guild: null,
          raiderIoUrl: "https://raider.io/characters/eu/silvermoon/third",
          source: "claimed",
          displayOrder: 0
        }
      ])
    });

    const result = await dossiers.read(root);

    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
    expect(repositories.evidence.reserve).toHaveBeenCalledTimes(2);
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: alt })
    );
    expect(repositories.evidence.reserve).not.toHaveBeenCalledWith(
      expect.objectContaining({ key: third })
    );
    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        characters: [{ displayName: "Ryii" }, { displayName: "Ryalts" }],
        limitations: [
          {
            source: "warcraft_logs",
            character: third,
            code: "request_cap",
            // Nothing was requested for it, and no retry will request it.
            recovery: "none"
          }
        ]
      }
    });
  });

  it("reads each selected character from its own durable evidence cache", async () => {
    // Break caught: a cached dossier could omit an alt's evidence stream or return to direct Warcraft Logs reads.
    const { dossiers, repositories, warcraftLogs } = fixture({
      warcraftLogsRequestCap: 6
    });

    await dossiers.read(root);

    expect(warcraftLogs.getFirstKillReports).not.toHaveBeenCalled();
    expect(repositories.evidence.reserve).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ key: root })
    );
    expect(repositories.evidence.reserve).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ key: alt })
    );
  });

  it("attributes provider time per operation on readInitial", async () => {
    let now = 0;
    const scope = createMeasurementScope(() => now);
    const { dossiers, raiderio } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    // Only the provider lookup takes any time.
    vi.mocked(raiderio.getCharacter).mockImplementation(async () => {
      now += 12;
      return {
        key: root,
        displayName: "Ryii",
        className: "Mage",
        level: 80,
        ownerId: null,
        profileGuess: null,
        declaredMain: null,
        guild: null,
        isTournamentProfile: false
      };
    });

    await dossiers.readInitial(root, undefined, undefined, scope);

    expect(scope.totals()).toMatchObject({
      raiderIoCharacterMs: 12,
      raiderIoCharacterCalls: 1
    });
  });

  it("does not perform dossier-time Raider.IO ranking requests", async () => {
    const { dossiers, raiderio } = fixture();
    await dossiers.read(root);
    await dossiers.read(root);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();
  });

  it("attributes cache outcomes to the request that actually observed them", async () => {
    // Break caught: a broadcast cache observer would credit every active
    // scope with every outcome instead of the call that actually produced it.
    const scopeA = createMeasurementScope(() => 0);
    const scopeB = createMeasurementScope(() => 0);
    const { dossiers } = fixture();

    await dossiers.readInitial(root, undefined, undefined, scopeA);
    await dossiers.readInitial(root, undefined, undefined, scopeB);

    expect(scopeA.totals().cacheMisses).toBeGreaterThan(0);
    expect(scopeA.totals().cacheHits).toBeUndefined();
    expect(scopeB.totals().cacheHits).toBeGreaterThan(0);
    expect(scopeB.totals().cacheMisses).toBeUndefined();
  });

  it("behaves identically when no scope is supplied", async () => {
    const { dossiers } = fixture();
    await expect(dossiers.read(root)).resolves.toBeDefined();
  });

  it("encrypts supplied Warcraft Logs credentials into every evidence reservation", async () => {
    // Break caught: a visitor's Warcraft Logs secret could reach the durable
    // evidence run in plain text, or never reach the worker at all.
    const { dossiers, repositories } = fixture();

    await dossiers.read(root, undefined, {
      wclCredentials: {
        clientId: "user-client-id",
        clientSecret: "user-secret"
      }
    });

    const credentials = vi
      .mocked(repositories.evidence.reserve)
      .mock.calls.map(([input]) => input.credentials!);
    expect(credentials).toHaveLength(2);
    for (const pair of credentials) {
      if (!pair?.wclClientIdEncrypted || !pair.wclClientSecretEncrypted)
        throw new Error("expected encrypted visitor credentials");
      expect(pair.wclClientIdEncrypted).not.toBe("user-client-id");
      expect(pair.wclClientSecretEncrypted).not.toBe("user-secret");
      expect(decryptCredential(pair.wclClientIdEncrypted, encryptionKey)).toBe(
        "user-client-id"
      );
      expect(
        decryptCredential(pair.wclClientSecretEncrypted, encryptionKey)
      ).toBe("user-secret");
    }
  });

  it("keeps supplied credentials out of every measured total", async () => {
    // Break caught: threading a measurement scope alongside the credential
    // overrides could fold a key into the record the boundary emits. Totals
    // are numbers, or a static method identifier, by construction; this
    // proves the construction holds on the path that carries a visitor's
    // secret.
    const scope = createMeasurementScope(() => 0);
    const { dossiers } = fixture();

    await dossiers.read(
      root,
      undefined,
      {
        wclCredentials: {
          clientId: "user-client-id",
          clientSecret: "user-secret"
        }
      },
      scope
    );

    const totals = scope.totals();
    expect(Object.keys(totals).length).toBeGreaterThan(0);
    for (const [field, value] of Object.entries(totals)) {
      // `dbMaxCallName` is the one total that is not numeric. It is asserted
      // against the `group.method` shape rather than exempted, so a value
      // built from anything a caller supplied would fail here too.
      if (field === "dbMaxCallName") {
        expect(value).toMatch(/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/);
        continue;
      }
      expect(typeof value).toBe("number");
    }
    expect(JSON.stringify(totals)).not.toContain("user-client-id");
    expect(JSON.stringify(totals)).not.toContain("user-secret");
  });

  it("reserves evidence without credentials when the visitor supplies none", async () => {
    const { dossiers, repositories } = fixture();

    await dossiers.read(root);

    expect(
      vi.mocked(repositories.evidence.reserve).mock.calls[0]![0].credentials
    ).toBeNull();
  });

  it("serves supplied gateways without reading or writing the shared caches", async () => {
    // Break caught: results fetched under one visitor's own API keys could be
    // cached and served to every other visitor, or could be answered from a
    // cache those keys never populated.
    const { dossiers, blizzard, raiderio } = fixture();
    await dossiers.read(root);
    expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();

    const overrides = {
      blizzard: {
        getCompletedAchievements: vi
          .fn()
          .mockResolvedValue([
            { achievementId: "41297", completedAt: "2025-03-01T20:30:00.000Z" }
          ])
      },
      raiderio: {
        getCharacter: vi.fn(),
        getMythicBossRankings: vi.fn().mockResolvedValue({
          kind: "rankings",
          rows: [
            {
              rank: 99,
              guildName: "Example Guild",
              guildRealm: "silvermoon",
              guildRegion: "eu",
              firstDefeated: "2024-10-01T20:00:00.000Z"
            }
          ]
        })
      }
    };

    await expect(
      dossiers.read(root, undefined, overrides)
    ).resolves.toMatchObject({
      dossier: {
        cuttingEdges: [{ achievementId: "41297" }],
        raids: expect.arrayContaining([raidWithKill({ historicWorldRank: 2 })])
      }
    });
    expect(overrides.blizzard.getCompletedAchievements).toHaveBeenCalledTimes(
      1
    );
    expect(overrides.raiderio.getMythicBossRankings).not.toHaveBeenCalled();
    expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();

    // The shared caches still hold only the constructor gateways' results.
    await expect(dossiers.read(root)).resolves.toMatchObject({
      dossier: {
        cuttingEdges: [{ achievementId: "40254" }],
        raids: expect.arrayContaining([raidWithKill({ historicWorldRank: 2 })])
      }
    });
    expect(blizzard.getCompletedAchievements).toHaveBeenCalledTimes(1);
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();
  });

  it("checks initial eligibility with a supplied Raider.IO gateway", async () => {
    const { dossiers, raiderio } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    const override = {
      getCharacter: vi.fn().mockResolvedValue({
        key: root,
        displayName: "Ryii",
        className: "Mage",
        level: 80,
        ownerId: null,
        profileGuess: null,
        declaredMain: null,
        guild: null,
        isTournamentProfile: true
      }),
      getMythicBossRankings: vi.fn()
    };

    await expect(
      dossiers.readInitial(root, undefined, { raiderio: override })
    ).resolves.toEqual({ kind: "not_ready" });
    expect(override.getCharacter).toHaveBeenCalledTimes(1);
    expect(raiderio.getCharacter).not.toHaveBeenCalled();
  });
});

describe("manually connected characters", () => {
  const manualKey = {
    region: "eu",
    realm: "silvermoon",
    name: "manual"
  } as const;
  const manualAlt = {
    region: "eu",
    realm: "silvermoon",
    name: "manualalt"
  } as const;

  it("links a queued character so no second attempt is needed", async () => {
    // Break caught: addConnectedCharacter used to return early for anything
    // that was not already a fresh snapshot, so a queued character was
    // researched and never linked. The reviewer had to add it twice.
    const { dossiers, repositories, search } = fixture();
    (search.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      kind: "job",
      jobId: "ca3ccfdf-1e8b-49b1-9729-459f42a104c0",
      status: "queued"
    });

    await expect(
      dossiers.addConnectedCharacter(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/manual",
        headers
      })
    ).resolves.toMatchObject({ kind: "job" });

    expect(repositories.manualConnections.add).toHaveBeenCalledWith(
      root,
      manualKey
    );
  });

  it("does not link a character whose search never started", async () => {
    const { dossiers, repositories, search } = fixture();
    (search.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      kind: "rate_limited",
      limiter: "public_read",
      retryAfterSeconds: 30
    });

    await expect(
      dossiers.addConnectedCharacter(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/manual",
        headers
      })
    ).resolves.toMatchObject({ kind: "rate_limited" });

    expect(repositories.manualConnections.add).not.toHaveBeenCalled();
  });

  it("lists a character linked before discovery without inventing its details", async () => {
    // Break caught: connections used to require an existing character row, so a
    // pending link could not be stored at all, and a placeholder row would have
    // fabricated a class and level for the dossier to colour and rank.
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        key: manualKey,
        displayName: "manual",
        className: null,
        level: 0,
        guild: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        pending: true,
        origin: "dossier"
      }
    ]);
    // An undiscovered character has no evidence run, so its reservation is a
    // new one rather than a fresh cached result.
    const reserve = repositories.evidence.reserve as ReturnType<typeof vi.fn>;
    const reserveFresh = reserve.getMockImplementation() as (request: {
      key: CharacterKey;
    }) => Promise<unknown>;
    reserve.mockImplementation(async (request: { key: CharacterKey }) =>
      request.key.name === "manual"
        ? {
            kind: "reserved",
            run: {
              id: "10000000-0000-4000-8000-000000000041",
              key: manualKey,
              queueJobId: null,
              status: "queued",
              attempt: 1,
              limitationCode: null,
              parseLimitationCode: null,
              errorCode: null,
              createdAt: new Date("2026-09-15T12:00:00.000Z"),
              startedAt: null,
              completedAt: null
            },
            completed: null
          }
        : reserveFresh(request)
    );

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    // The spinner in the connected list is driven by these two states, and
    // showing the character as being researched is the point of linking it
    // before discovery has run.
    expect(
      result.dossier.characters.find(
        (character) => character.key.name === "manual"
      )
    ).toMatchObject({
      className: null,
      source: "manually_added",
      evidenceState: "waiting",
      researchState: "gathering"
    });
    expect(repositories.snapshots.getCurrent).not.toHaveBeenCalledWith(
      manualKey
    );
  });

  it("labels a character linked from an application, and only that one, with its origin", async () => {
    // Break caught: the service mapped each list row's origin by hand, so a
    // dropped or misspelt mapping would have unlabelled every application
    // link, or labelled a reviewer's own add as one.
    const { dossiers, repositories } = fixture();
    const sheetKey = {
      region: "eu",
      realm: "silvermoon",
      name: "fromsheet"
    } as const;
    const pendingRow = (key: CharacterKey, origin: string) => ({
      key,
      displayName: key.name,
      className: null,
      level: 0,
      guild: null,
      raiderIoUrl: `https://raider.io/characters/eu/silvermoon/${key.name}`,
      pending: true,
      origin
    });
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      pendingRow(sheetKey, "applicant_sheet"),
      pendingRow(manualKey, "dossier")
    ]);
    const reserve = repositories.evidence.reserve as ReturnType<typeof vi.fn>;
    const reserveFresh = reserve.getMockImplementation() as (request: {
      key: CharacterKey;
    }) => Promise<unknown>;
    reserve.mockImplementation(async (request: { key: CharacterKey }) =>
      request.key.name === "manual" || request.key.name === "fromsheet"
        ? {
            kind: "reserved",
            run: {
              id:
                request.key.name === "manual"
                  ? "10000000-0000-4000-8000-000000000041"
                  : "10000000-0000-4000-8000-000000000042",
              key: request.key,
              queueJobId: null,
              status: "queued",
              attempt: 1,
              limitationCode: null,
              parseLimitationCode: null,
              errorCode: null,
              createdAt: new Date("2026-09-15T12:00:00.000Z"),
              startedAt: null,
              completedAt: null
            },
            completed: null
          }
        : reserveFresh(request)
    );

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");
    const named = (name: string) =>
      result.dossier.characters.find(
        (character) => character.key.name === name
      );
    expect(named("fromsheet")).toMatchObject({
      source: "manually_added",
      origin: "application"
    });
    expect(named("manual")).toMatchObject({ source: "manually_added" });
    expect(named("manual")).not.toHaveProperty("origin");
  });

  it("merges the characters discovered from a manually connected character", async () => {
    // Break caught: adding a character starts a discovery run rooted at it,
    // which walks its Raider.IO alts and fingerprints its Blizzard guild
    // roster. Those characters belong in this dossier, not only in that
    // character's own.
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        key: manualKey,
        displayName: "Manual",
        className: "Warrior",
        level: 80,
        guild: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        pending: false,
        origin: "dossier"
      }
    ]);
    (
      repositories.snapshots.getCurrent as ReturnType<typeof vi.fn>
    ).mockImplementation(async (key: CharacterKey) =>
      key.name === "manual"
        ? {
            ...storedSnapshot([
              {
                characterId: "10000000-0000-4000-8000-000000000031",
                key: manualKey,
                displayName: "Manual",
                className: "Warrior",
                level: 80,
                guild: null,
                raiderIoUrl:
                  "https://raider.io/characters/eu/silvermoon/manual",
                source: "input",
                displayOrder: 0
              },
              {
                characterId: "10000000-0000-4000-8000-000000000032",
                key: manualAlt,
                displayName: "Manualalt",
                className: "Rogue",
                level: 80,
                guild: null,
                raiderIoUrl:
                  "https://raider.io/characters/eu/silvermoon/manualalt",
                source: "fingerprint",
                displayOrder: 1
              }
            ]),
            rootKey: manualKey
          }
        : storedSnapshot()
    );

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    const names = result.dossier.characters.map(
      (character) => character.key.name
    );
    expect(names).toContain("manual");
    expect(names).toContain("manualalt");
    expect(
      result.dossier.characters.find(
        (character) => character.key.name === "manualalt"
      )
    ).toMatchObject({ source: "fingerprint_derived" });
  });

  it("lists an excluded connection without gathering any evidence for it", async () => {
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        key: manualKey,
        displayName: "Manual",
        className: "Warrior",
        level: 80,
        guild: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        pending: false,
        origin: "dossier",
        excluded: true
      }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    // The row stays, so the exclusion can be reversed from the same list, but
    // nothing it could contribute reaches the evidence.
    expect(
      result.dossier.characters.find(
        (character) => character.key.name === "manual"
      )
    ).toMatchObject({ source: "manually_added", excluded: true });
    expect(repositories.evidence.reserve).not.toHaveBeenCalledWith(
      expect.objectContaining({ key: manualKey })
    );
  });

  it("raises no limitation for an excluded connection", async () => {
    // An exclusion is a deliberate choice, not a gap in the research, so it
    // must not be reported alongside characters the request cap skipped.
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        key: manualKey,
        displayName: "Manual",
        className: "Warrior",
        level: 80,
        guild: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        pending: false,
        origin: "dossier",
        excluded: true
      }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    expect(
      result.dossier.limitations.filter(
        (limitation) => limitation.character?.name === "manual"
      )
    ).toEqual([]);
  });

  it("keeps the characters discovered through an excluded connection", async () => {
    // Excluding one character is not undoing the add: its discovery run found
    // characters that stand on their own evidence.
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        key: manualKey,
        displayName: "Manual",
        className: "Warrior",
        level: 80,
        guild: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        pending: false,
        origin: "dossier",
        excluded: true
      }
    ]);
    (
      repositories.snapshots.getCurrent as ReturnType<typeof vi.fn>
    ).mockImplementation(async (key: CharacterKey) =>
      key.name === "manual"
        ? {
            ...storedSnapshot([
              {
                characterId: "10000000-0000-4000-8000-000000000032",
                key: manualAlt,
                displayName: "Manualalt",
                className: "Rogue",
                level: 80,
                guild: null,
                raiderIoUrl:
                  "https://raider.io/characters/eu/silvermoon/manualalt",
                source: "fingerprint",
                displayOrder: 0
              }
            ]),
            rootKey: manualKey
          }
        : storedSnapshot()
    );

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    const manualAltCharacter = result.dossier.characters.find(
      (character) => character.key.name === "manualalt"
    );
    expect(manualAltCharacter).toMatchObject({ source: "fingerprint_derived" });
    expect(manualAltCharacter?.excluded).toBeUndefined();
  });

  it("hydrates only the members the bot shows, past the ceiling too (#939)", async () => {
    // Break caught: the bot's derive filter runs over every member, past the
    // ceiling too. Hydrating each to read its collectedAt put a suppression
    // check and about seven queries per member on the bounded web pool, for
    // a whole group rather than the members shown. Past the ceiling only the
    // set-based collectedKeys read may run.
    const { dossiers, repositories } = fixture({ characterCap: 1 });
    Object.assign(repositories, {
      suppressions: { isActive: vi.fn().mockResolvedValue(false) },
      characters: { find: vi.fn().mockResolvedValue(true) }
    });
    Object.assign(repositories.runs, {
      findActiveMany: vi.fn().mockResolvedValue([])
    });
    Object.assign(repositories.evidence, {
      activeRuns: vi.fn().mockResolvedValue([])
    });

    const status = await dossiers.readStatus(root);

    if (status.kind !== "ok") throw new Error("expected a dossier");
    const shown = status.evidence.map((item) => item.key.name);
    expect(shown).toHaveLength(1);
    const members = vi
      .mocked(repositories.evidence.collectedKeys)
      .mock.calls.flatMap(([keys]) => keys.map((key) => key.name));
    expect(new Set(members).size).toBeGreaterThan(1);
    const hydrated = vi
      .mocked(repositories.evidence.getCompleted)
      .mock.calls.map(([key]) => key.name);
    expect([...new Set(hydrated)]).toEqual(shown);
  });

  it("spends no character-cap slot on an excluded connection", async () => {
    // Break caught: ranking the excluded row alongside the rest let it push a
    // researchable character past the cap while contributing nothing.
    const { dossiers, repositories } = fixture({ characterCap: 2 });
    (
      repositories.manualConnections.list as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        key: manualKey,
        displayName: "Manual",
        className: "Warrior",
        level: 80,
        guild: null,
        raiderIoUrl: "https://raider.io/characters/eu/silvermoon/manual",
        pending: false,
        origin: "dossier",
        excluded: true
      }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    const names = result.dossier.characters.map(
      (character) => character.key.name
    );
    expect(names).toContain("ryii");
    expect(names).toContain("ryalts");
    expect(names).toContain("manual");
  });

  it("excludes a connected character on request", async () => {
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.setExcluded as ReturnType<typeof vi.fn>
    ).mockResolvedValue("updated");

    await expect(
      dossiers.setConnectedCharacterExclusion(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/manual",
        excluded: true
      })
    ).resolves.toEqual({ kind: "updated" });

    expect(repositories.manualConnections.setExcluded).toHaveBeenCalledWith(
      root,
      manualKey,
      true
    );
  });

  it("reports an exclusion of an unlinked character as missing", async () => {
    // Two reviewers can hold the same dossier. The second must be told the
    // link has gone rather than shown a success it did not cause.
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.setExcluded as ReturnType<typeof vi.fn>
    ).mockResolvedValue("missing");

    await expect(
      dossiers.setConnectedCharacterExclusion(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/manual",
        excluded: false
      })
    ).resolves.toEqual({ kind: "missing" });
  });

  it("refuses an exclusion whose character cannot be parsed", async () => {
    const { dossiers, repositories } = fixture();

    await expect(
      dossiers.setConnectedCharacterExclusion(root, {
        characterUrl: "not-a-character",
        excluded: true
      })
    ).resolves.toEqual({ kind: "invalid", code: "invalid_character_url" });

    expect(repositories.manualConnections.setExcluded).not.toHaveBeenCalled();
  });

  it("unlinks a connected character on request", async () => {
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.remove as ReturnType<typeof vi.fn>
    ).mockResolvedValue("removed");

    await expect(
      dossiers.removeConnectedCharacter(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/manual"
      })
    ).resolves.toEqual({ kind: "removed" });

    expect(repositories.manualConnections.remove).toHaveBeenCalledWith(
      root,
      manualKey
    );
  });

  it("reports the removal of an unlinked character as missing", async () => {
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.remove as ReturnType<typeof vi.fn>
    ).mockResolvedValue("missing");

    await expect(
      dossiers.removeConnectedCharacter(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/manual"
      })
    ).resolves.toEqual({ kind: "missing" });
  });

  it("maps rejection results: missing stays missing, a wrapped split failure is unavailable (#903)", async () => {
    const { dossiers, repositories } = fixture();
    const connections = repositories.manualConnections as unknown as {
      rejectFromGroup: ReturnType<typeof vi.fn>;
      undoRejection: ReturnType<typeof vi.fn>;
    };
    connections.rejectFromGroup = vi.fn().mockResolvedValue("missing");
    connections.undoRejection = vi.fn().mockResolvedValue("missing");
    const input = {
      characterUrl: "https://raider.io/characters/eu/silvermoon/manual"
    };

    await expect(
      dossiers.rejectConnectedCharacter(root, input)
    ).resolves.toEqual({ kind: "missing" });
    await expect(
      dossiers.undoConnectedCharacterRejection(root, input)
    ).resolves.toEqual({ kind: "missing" });

    connections.rejectFromGroup.mockResolvedValue("rejected");
    connections.undoRejection.mockResolvedValue("undone");
    await expect(
      dossiers.rejectConnectedCharacter(root, input)
    ).resolves.toEqual({ kind: "rejected" });
    await expect(
      dossiers.undoConnectedCharacterRejection(root, input)
    ).resolves.toEqual({ kind: "undone" });

    // Matched by code through a wrapper's cause, never by class.
    connections.rejectFromGroup.mockRejectedValue(
      new Error("edit failed", {
        cause: Object.assign(new Error("inner"), {
          code: "rejection_did_not_split"
        })
      })
    );
    await expect(
      dossiers.rejectConnectedCharacter(root, input)
    ).resolves.toEqual({ kind: "unavailable" });
    connections.rejectFromGroup.mockRejectedValue(new Error("other"));
    await expect(
      dossiers.rejectConnectedCharacter(root, input)
    ).rejects.toThrow("other");
  });

  it("refuses a removal whose character cannot be parsed", async () => {
    const { dossiers, repositories } = fixture();

    await expect(
      dossiers.removeConnectedCharacter(root, {
        characterUrl: "not-a-character"
      })
    ).resolves.toEqual({ kind: "invalid", code: "invalid_character_url" });

    expect(repositories.manualConnections.remove).not.toHaveBeenCalled();
  });

  it("queues nothing for a former identity the store refuses", async () => {
    const { dossiers, repositories } = fixture();
    const alias = { region: "eu", realm: "neptulon", name: "erilla" } as const;
    vi.mocked(repositories.evidence.addHistoricAlias!).mockResolvedValue(
      "missing"
    );
    await expect(dossiers.addHistoricAlias(root, alt, alias)).resolves.toBe(
      "missing"
    );
    expect(repositories.evidence.reserve).not.toHaveBeenCalled();
  });

  it("links a former identity to a connected character and queues recollection", async () => {
    const { dossiers, repositories } = fixture();
    const alias = { region: "eu", realm: "neptulon", name: "erilla" } as const;
    await expect(dossiers.addHistoricAlias(root, alt, alias)).resolves.toBe(
      "added"
    );
    expect(repositories.evidence.addHistoricAlias).toHaveBeenCalledWith(
      alt,
      alias
    );
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      // The dossier the edit was made in, not the character re-collected.
      expect.objectContaining({ key: alt, origin: "historic_alias", root })
    );
  });

  it("tells a reader's refresh from an operator's rebuild on the run", async () => {
    // Break caught: both reach one `refreshCharacter`, which cannot tell them
    // apart, so the run would record whichever the function assumed (#708).
    const { dossiers, repositories } = fixture();
    Object.assign(repositories.evidence, {
      clearTerminalTiers: vi.fn().mockResolvedValue(0),
      listStatus: vi.fn().mockResolvedValue([])
    });

    await dossiers.refreshCharacter(alt);
    await dossiers.rebuildCharacter(third);

    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: alt, origin: "refresh", root: null })
    );
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: third, origin: "rebuild", root: null })
    );
  });

  it("encrypts a signed-out visitor's Warcraft Logs key into the refresh it reserves (#855)", async () => {
    // Break caught: a visitor's refresh reserved its run with no key, so the
    // worker spent the service's allowance and costed the run 'own'.
    const { dossiers, repositories } = fixture();
    Object.assign(repositories.evidence, {
      listStatus: vi.fn().mockResolvedValue([])
    });

    await dossiers.refreshCharacter(alt, undefined, {
      wclCredentials: { clientId: "visitor-id", clientSecret: "visitor-secret" }
    });

    const [input] = vi.mocked(repositories.evidence.reserve).mock.calls[0]!;
    expectVisitorCiphertext(input.credentials);
  });

  it("reserves a refresh with the account's key reference alone, never its header key too (#855)", async () => {
    const { dossiers, repositories } = fixture();
    Object.assign(repositories.evidence, {
      listStatus: vi.fn().mockResolvedValue([])
    });

    await dossiers.refreshCharacter(alt, undefined, {
      wclCredentials: { clientId: "account-id", clientSecret: "account-key" },
      wclCredentialRef: { accountId: "alice", credentialVersion: 2 }
    });

    const [input] = vi.mocked(repositories.evidence.reserve).mock.calls[0]!;
    expect(input.credentials).toEqual({
      accountId: "alice",
      credentialVersion: 2
    });
  });

  it("reserves a refresh with no key when none is supplied", async () => {
    const { dossiers, repositories } = fixture();
    Object.assign(repositories.evidence, {
      listStatus: vi.fn().mockResolvedValue([])
    });

    await dossiers.refreshCharacter(alt);

    const [input] = vi.mocked(repositories.evidence.reserve).mock.calls[0]!;
    expect(input.credentials ?? null).toBeNull();
  });

  it("records the dossier root on every character's run, not the character's own key", async () => {
    // Break caught: the monitor could not say which search queued an alt's
    // collection, because the run named only the alt.
    const { dossiers, repositories } = fixture({ storedEvidence: false });

    await dossiers.read(root);

    const reserved = vi
      .mocked(repositories.evidence.reserve)
      .mock.calls.map(([input]) => input);
    expect(reserved.map((input) => input.key)).toContainEqual(alt);
    for (const input of reserved) expect(input.root).toEqual(root);
  });

  it("rejects self-links and unconnected targets before persisting aliases", async () => {
    const { dossiers, repositories } = fixture();
    const alias = { region: "eu", realm: "neptulon", name: "erilla" } as const;
    await expect(dossiers.addHistoricAlias(root, alt, alt)).resolves.toBe(
      "self"
    );
    await expect(dossiers.addHistoricAlias(root, third, alias)).resolves.toBe(
      "missing"
    );
    expect(repositories.evidence.addHistoricAlias).not.toHaveBeenCalled();
  });

  it("stores a former name's accent in one form, and compares it so", async () => {
    const { dossiers, repositories } = fixture();
    const usual = { region: "eu", realm: "neptulon", name: "érilla" } as const;
    const typed = { ...usual, name: usual.name.normalize("NFD") };
    await expect(dossiers.addHistoricAlias(root, alt, typed)).resolves.toBe(
      "added"
    );
    expect(repositories.evidence.addHistoricAlias).toHaveBeenCalledWith(
      alt,
      usual
    );
    await expect(dossiers.addHistoricAlias(root, usual, typed)).resolves.toBe(
      "self"
    );
  });

  it("excludes a discovered character from evidence while retaining its row", async () => {
    const { dossiers, repositories } = fixture();
    (
      repositories.manualConnections.setExcluded as ReturnType<typeof vi.fn>
    ).mockResolvedValue("missing");
    (
      repositories.manualConnections.listDiscoveredExclusions as ReturnType<
        typeof vi.fn
      >
    ).mockResolvedValue([alt]);
    await expect(
      dossiers.setConnectedCharacterExclusion(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
        excluded: true
      })
    ).resolves.toEqual({ kind: "updated" });
    expect(
      repositories.manualConnections.setDiscoveredExcluded
    ).toHaveBeenCalledWith(root, alt, true);
    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");
    expect(
      result.dossier.characters.find(
        (character) => character.key.name === "ryalts"
      )
    ).toMatchObject({ excluded: true, source: "fingerprint_derived" });
  });
});

describe("applicant dossier Warcraft Logs identity", () => {
  const thirdCharacter: StoredSnapshot["characters"][number] = {
    characterId: "10000000-0000-4000-8000-000000000003",
    key: third,
    displayName: "Third",
    className: "Rogue",
    level: 70,
    guild: null,
    raiderIoUrl: "https://raider.io/characters/eu/silvermoon/third",
    source: "fingerprint",
    displayOrder: 2
  };

  function withRecordedIds(
    repositories: Repositories,
    recorded: readonly { key: CharacterKey; characterId: number }[]
  ) {
    const warcraftLogsCharacterIds = vi.fn(
      async (keys: readonly CharacterKey[]) =>
        recorded.filter((entry) =>
          keys.some(
            (key) =>
              key.region === entry.key.region &&
              key.realm === entry.key.realm &&
              key.name === entry.key.name
          )
        )
    );
    Object.assign(repositories.evidence, { warcraftLogsCharacterIds });
    return warcraftLogsCharacterIds;
  }

  it("shows two keys that resolved to one Warcraft Logs ID as one character", async () => {
    // Break caught: a former and a current name for the same Warcraft Logs
    // character were two dossier rows, each with half of its history (#423).
    const { dossiers, repositories } = fixture();
    withRecordedIds(repositories, [
      { key: root, characterId: 40989140 },
      { key: alt, characterId: 40989140 }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    expect(result.dossier.characters).toHaveLength(1);
    expect(result.dossier.characters[0]).toMatchObject({
      key: root,
      warcraftLogsAliases: [alt]
    });
    // The alias keeps its own collection; its evidence is shown under the
    // one identity rather than under a row that no longer exists.
    expect(repositories.evidence.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ key: alt })
    );
    expect(JSON.stringify(result.dossier.raids)).not.toContain("ryalts");
    expect(JSON.stringify(result.dossier.limitations)).not.toContain("ryalts");
  });

  it("marks a parse read under the alias's collection as logged under that name (#721)", async () => {
    // Break caught: the queried identity was dropped as each kill was
    // re-keyed to the subject, so a parse from the former name read as if the
    // current one had logged it.
    const { dossiers, repositories } = fixture();
    withRecordedIds(repositories, [
      { key: root, characterId: 40989140 },
      { key: alt, characterId: 40989140 }
    ]);
    const reserve = repositories.evidence.reserve as ReturnType<typeof vi.fn>;
    const reserveEach = reserve.getMockImplementation() as (
      input: unknown
    ) => Promise<{ completed: { kills: Record<string, unknown>[] } }>;
    reserve.mockImplementation(async (input: { key: CharacterKey }) => {
      const reservation = await reserveEach(input);
      if (input.key.name !== alt.name) return reservation;
      const [kill] = reservation.completed.kills;
      return {
        ...reservation,
        completed: {
          ...reservation.completed,
          kills: [
            {
              ...kill,
              id: "10000000-0000-4000-8000-000000000021",
              fightUrl: "https://www.warcraftlogs.com/reports/former#fight=3",
              performance: {
                damage: { state: "available", percentile: 88 },
                healing: { state: "unavailable" },
                bossDamage: { state: "unavailable" }
              }
            }
          ]
        }
      };
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    const boss = result.dossier.raids
      .flatMap((raid) => raid.bosses)
      .find((item) => item.state === "kill");
    if (boss?.state !== "kill") throw new Error("expected_kill");
    expect(boss.bestParses[0]).toMatchObject({
      character: "Ryii",
      loggedAs: alt,
      damage: { state: "available", percentile: 88 }
    });
    // Annotation only: the row is still the one identity's.
    expect(boss.bestParses).toHaveLength(1);
  });

  it("keeps the current name's copy of a fight both names were read from (#721)", async () => {
    // Break caught: reversing the merge order kept the alias's copy of a
    // shared fight, so a parse the current name logged read as a former one.
    const { dossiers, repositories } = fixture();
    withRecordedIds(repositories, [
      { key: root, characterId: 40989140 },
      { key: alt, characterId: 40989140 }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    expect(JSON.stringify(result.dossier.raids)).not.toContain("loggedAs");
  });

  it("marks no parse as logged under another name for a lone identity", async () => {
    const { dossiers } = fixture();

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    expect(JSON.stringify(result.dossier.raids)).not.toContain("loggedAs");
  });

  it("attributes a limitation on the alias's collection to the one identity, once", async () => {
    const { dossiers, repositories } = fixture({
      evidenceLimitationCode: "request_cap"
    });
    withRecordedIds(repositories, [
      { key: root, characterId: 40989140 },
      { key: alt, characterId: 40989140 }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    const capped = result.dossier.limitations.filter(
      (item) => item.source === "warcraft_logs" && item.code === "request_cap"
    );
    expect(capped).toHaveLength(1);
    expect(capped[0]?.character).toEqual(root);
  });

  it("spends one character-cap slot on a merged identity", async () => {
    const { dossiers, repositories } = fixture({
      characterCap: 2,
      snapshot: storedSnapshot([...storedSnapshot().characters, thirdCharacter])
    });
    withRecordedIds(repositories, [
      { key: root, characterId: 40989140 },
      { key: alt, characterId: 40989140 }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    expect(result.dossier.characters.map((item) => item.key.name)).toEqual([
      "ryii",
      "third"
    ]);
    expect(
      result.dossier.limitations.some(
        (item) =>
          item.code === "request_cap" && item.character?.name === "third"
      )
    ).toBe(false);
  });

  it("hides a merged identity when any of its keys is excluded", async () => {
    const { dossiers, repositories } = fixture({
      snapshot: storedSnapshot([...storedSnapshot().characters, thirdCharacter])
    });
    (
      repositories.manualConnections.listDiscoveredExclusions as ReturnType<
        typeof vi.fn
      >
    ).mockResolvedValue([third]);
    withRecordedIds(repositories, [
      { key: alt, characterId: 51234567 },
      { key: third, characterId: 51234567 }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    // The excluded key leads the row, so its Include reverses that exclusion.
    expect(result.dossier.characters).toEqual([
      expect.objectContaining({ key: root }),
      expect.objectContaining({
        key: third,
        excluded: true,
        warcraftLogsAliases: [alt]
      })
    ]);
    expect(repositories.evidence.reserve).not.toHaveBeenCalledWith(
      expect.objectContaining({ key: alt })
    );
  });

  it("includes a merged identity again when more than one of its keys was excluded", async () => {
    // Break caught: Include cleared the exclusion on the row's key alone, so an
    // identity whose other name was excluded as a separate row before the IDs
    // were known stayed hidden, with no row left to include it from.
    const { dossiers, repositories } = fixture({
      snapshot: storedSnapshot([...storedSnapshot().characters, thirdCharacter])
    });
    const exclusions = new Map<string, CharacterKey>([
      ["ryalts", alt],
      ["third", third]
    ]);
    (
      repositories.manualConnections.setExcluded as ReturnType<typeof vi.fn>
    ).mockResolvedValue("missing");
    (
      repositories.manualConnections.listDiscoveredExclusions as ReturnType<
        typeof vi.fn
      >
    ).mockImplementation(async () => [...exclusions.values()]);
    (
      repositories.manualConnections.setDiscoveredExcluded as ReturnType<
        typeof vi.fn
      >
    ).mockImplementation(
      async (_root: CharacterKey, key: CharacterKey, excluded: boolean) => {
        if (excluded) exclusions.set(key.name, key);
        else exclusions.delete(key.name);
        return "updated";
      }
    );
    withRecordedIds(repositories, [
      { key: alt, characterId: 51234567 },
      { key: third, characterId: 51234567 }
    ]);

    await expect(
      dossiers.setConnectedCharacterExclusion(root, {
        characterUrl: "https://raider.io/characters/eu/silvermoon/third",
        excluded: false
      })
    ).resolves.toEqual({ kind: "updated" });
    const included = await dossiers.read(root);
    if (included.kind !== "ready") throw new Error("expected_ready");
    expect(included.dossier.characters).toEqual([
      expect.objectContaining({ key: root }),
      expect.not.objectContaining({ excluded: true })
    ]);

    // Exclude acts on the whole identity too, so the two stay in step.
    await dossiers.setConnectedCharacterExclusion(root, {
      characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
      excluded: true
    });
    expect([...exclusions.keys()].sort()).toEqual(["ryalts", "third"]);
    expect(
      repositories.manualConnections.setDiscoveredExcluded
    ).not.toHaveBeenCalledWith(root, root, expect.anything());
  });

  it("lists every key when no Warcraft Logs ID links them", async () => {
    const { dossiers, repositories } = fixture();
    const lookup = withRecordedIds(repositories, [
      { key: root, characterId: 40989140 }
    ]);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("expected_ready");

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(result.dossier.characters.map((item) => item.key.name)).toEqual([
      "ryii",
      "ryalts"
    ]);
    expect(result.dossier.characters[0]).not.toHaveProperty(
      "warcraftLogsAliases"
    );
  });
});

describe("applicant dossier tier search across characters", () => {
  // One press searches the tier for every included dossier character (#449).
  const eternalPalace = supportedRaidCatalogue().find(
    (raid) => raid.raidName === "The Eternal Palace"
  )!.raidId;
  const thirdCharacter: StoredSnapshot["characters"][number] = {
    characterId: "10000000-0000-4000-8000-000000000003",
    key: third,
    displayName: "Third",
    className: "Rogue",
    level: 70,
    guild: null,
    raiderIoUrl: "https://raider.io/characters/eu/silvermoon/third",
    source: "fingerprint",
    displayOrder: 2
  };
  const threeCharacters = () =>
    storedSnapshot([...storedSnapshot().characters, thirdCharacter]);

  function withTierSearchStore(
    repositories: Repositories,
    answer: (key: CharacterKey) => Record<string, unknown> = () => ({})
  ) {
    const reserveTierSearch = vi.fn(
      async ({ key, raidId }: { key: CharacterKey; raidId: string }) => {
        const { run, ...rest } = answer(key) as {
          run?: Record<string, unknown>;
        };
        return {
          kind: "reserved",
          ...rest,
          run: {
            id: `run-${key.name}`,
            key,
            status: "queued",
            mode: "tier_search",
            tierSearchRaidId: raidId,
            createdAt: new Date(),
            ...run
          }
        };
      }
    );
    Object.assign(repositories.evidence, { reserveTierSearch });
    return reserveTierSearch;
  }

  function withSharedId(repositories: Repositories, keys: CharacterKey[]) {
    Object.assign(repositories.evidence, {
      warcraftLogsCharacterIds: vi.fn(async () =>
        keys.map((key) => ({ key, characterId: 40989140 }))
      )
    });
  }

  function excludeDiscovered(repositories: Repositories, key: CharacterKey) {
    (
      repositories.manualConnections.listDiscoveredExclusions as ReturnType<
        typeof vi.fn
      >
    ).mockResolvedValue([key]);
  }

  it("searches every included character, past the display cap, and not an excluded one", async () => {
    // Break caught: only the character in the page URL was searched, so the
    // section's gaps belonging to connected characters could never be filled.
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture({
      characterCap: 1,
      snapshot: threeCharacters()
    });
    excludeDiscovered(repositories, third);
    const reserveTierSearch = withTierSearchStore(repositories);

    const result = await dossiers.searchTier(root, eternalPalace);

    expect(result).toEqual({
      kind: "searched",
      characters: [
        { key: root, displayName: "Ryii", outcome: { kind: "queued" } },
        { key: alt, displayName: "Ryalts", outcome: { kind: "queued" } }
      ]
    });
    expect(reserveTierSearch.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ key: root, raidId: eternalPalace }),
      expect.objectContaining({ key: alt, raidId: eternalPalace })
    ]);
    expect(enqueueCharacterEvidence.mock.calls.map(([id]) => id)).toEqual([
      "run-ryii",
      "run-ryalts"
    ]);
  });

  it("searches a merged character once", async () => {
    const { dossiers, repositories } = fixture({ snapshot: threeCharacters() });
    withSharedId(repositories, [root, alt]);
    const reserveTierSearch = withTierSearchStore(repositories);

    const result = await dossiers.searchTier(root, eternalPalace);

    if (result.kind !== "searched") throw new Error("expected_searched");
    expect(result.characters.map((item) => item.key)).toEqual([root, third]);
    expect(reserveTierSearch).toHaveBeenCalledTimes(2);
  });

  it("queues the eligible characters when others are cooling down or collecting", async () => {
    const searchedAt = new Date(Date.now() - 60 * 60 * 1_000);
    const { dossiers, repositories, enqueueCharacterEvidence } = fixture({
      snapshot: threeCharacters()
    });
    withTierSearchStore(repositories, (key) =>
      key.name === "ryii"
        ? {
            kind: "recent",
            run: { status: "complete", createdAt: searchedAt }
          }
        : key.name === "ryalts"
          ? { kind: "active", run: { status: "running", mode: "full" } }
          : {}
    );

    const result = await dossiers.searchTier(root, eternalPalace);

    if (result.kind !== "searched") throw new Error("expected_searched");
    expect(
      result.characters.map((item) => [item.key.name, item.outcome.kind])
    ).toEqual([
      ["ryii", "recent"],
      ["ryalts", "busy"],
      ["third", "queued"]
    ]);
    expect(enqueueCharacterEvidence).toHaveBeenCalledTimes(1);
  });

  it("searches the submitted character alone before its connections are known", async () => {
    const { dossiers, repositories } = fixture({ snapshot: null });
    const reserveTierSearch = withTierSearchStore(repositories);

    const result = await dossiers.searchTier(root, eternalPalace);

    if (result.kind !== "searched") throw new Error("expected_searched");
    expect(result.characters.map((item) => item.key)).toEqual([root]);
    expect(reserveTierSearch).toHaveBeenCalledTimes(1);
  });

  it("encrypts a signed-out visitor's Warcraft Logs key into every character's search (#855)", async () => {
    // Break caught: a visitor's tier search reserved its runs with no key, so
    // the worker spent the service's allowance and costed the press 'own'.
    const { dossiers, repositories } = fixture({ snapshot: threeCharacters() });
    const reserveTierSearch = withTierSearchStore(repositories);

    const charge = {
      callerBucketHash: "tier-search:hash",
      limit: 6,
      expiresAt: new Date(Date.now() + 60 * 60 * 1_000)
    };
    await dossiers.searchTier(
      root,
      eternalPalace,
      undefined,
      {
        wclCredentials: {
          clientId: "visitor-id",
          clientSecret: "visitor-secret"
        }
      },
      charge
    );

    // One press, one slot (#852), whatever key its runs carry.
    expect(
      reserveTierSearch.mock.calls.map(
        ([input]) => (input as { charge?: unknown }).charge
      )
    ).toEqual([charge, undefined, undefined]);
    const credentials = reserveTierSearch.mock.calls.map(
      ([input]) => (input as { credentials?: unknown }).credentials
    );
    expect(credentials).toHaveLength(3);
    for (const pair of credentials) expectVisitorCiphertext(pair);
  });

  it("reserves a search with the account's key reference alone, never its header key too (#855)", async () => {
    const { dossiers, repositories } = fixture({ snapshot: null });
    const reserveTierSearch = withTierSearchStore(repositories);

    await dossiers.searchTier(root, eternalPalace, undefined, {
      wclCredentials: { clientId: "account-id", clientSecret: "account-key" },
      wclCredentialRef: { accountId: "alice", credentialVersion: 2 }
    });

    expect(
      reserveTierSearch.mock.calls.map(
        ([input]) => (input as { credentials?: unknown }).credentials
      )
    ).toEqual([{ accountId: "alice", credentialVersion: 2 }]);
  });

  it("shows every included character's search of a tier, past the display cap", async () => {
    const createdAt = new Date(Date.now() - 60 * 60 * 1_000);
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    const { dossiers, repositories } = fixture({
      characterCap: 1,
      snapshot: threeCharacters(),
      tierSearches: [
        { key: root, raidId, status: "complete", createdAt },
        { key: alt, raidId, status: "running", createdAt },
        { key: third, raidId, status: "complete", createdAt }
      ]
    });
    excludeDiscovered(repositories, third);

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    expect(repositories.evidence.latestTierSearches).toHaveBeenCalledWith(
      [root, alt],
      expect.any(Date)
    );
    expect(
      result.dossier.raids.find((raid) => raid.raidId === raidId)?.tierSearch
    ).toMatchObject({
      state: "running",
      characters: [
        { key: root, displayName: "Ryii", state: "completed" },
        { key: alt, displayName: "Ryalts", state: "running" }
      ]
    });
  });

  it("says a deferred tier search is waiting and when it may start (#853)", async () => {
    const createdAt = new Date(Date.now() - 60_000);
    const retryAt = new Date(Date.now() + 20 * 60_000);
    const runId = "10000000-0000-4000-8000-000000000853";
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    const { dossiers, repositories } = fixture({
      tierSearches: [{ key: root, raidId, status: "running", createdAt, runId }]
    });
    const allowanceWaits = vi.fn(
      async (): Promise<{ runId: string; retryAt: Date | null }[]> => [
        { runId, retryAt }
      ]
    );
    Object.assign(repositories, { evidenceWaits: { allowanceWaits } });
    const searchOf = async () => {
      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("dossier_not_ready");
      return result.dossier.raids.find((raid) => raid.raidId === raidId)
        ?.tierSearch;
    };

    expect(await searchOf()).toMatchObject({
      state: "queued",
      characters: [
        { state: "waiting", waitingUntil: retryAt.toISOString(), runId },
        {}
      ]
    });
    expect(allowanceWaits).toHaveBeenCalledWith([runId]);

    // A queue that fails or stalls costs the time, never the wait or the
    // dossier.
    vi.mocked(repositories.evidence.readRunProgress!).mockResolvedValue([
      { id: runId, key: root, status: "running", deferred: true, phases: [] }
    ]);
    const stalled = () => new Promise<never>(() => {});
    for (const read of [() => Promise.reject(new Error("down")), stalled]) {
      allowanceWaits.mockImplementation(read);
      const unknown = (await searchOf())!.characters[0]!;
      expect(unknown.state).toBe("waiting");
      expect(unknown).not.toHaveProperty("waitingUntil");
    }

    // With nothing readable about the wait, the run speaks for itself.
    vi.mocked(repositories.evidence.readRunProgress!).mockRejectedValue(
      new Error("down")
    );
    expect(await searchOf()).toMatchObject({ state: "running" });
  });

  it("does not ask the queue about waits with no search in flight", async () => {
    const { dossiers, repositories } = fixture();
    const allowanceWaits = vi.fn(async () => []);
    Object.assign(repositories, { evidenceWaits: { allowanceWaits } });

    await dossiers.read(root);

    expect(allowanceWaits).not.toHaveBeenCalled();
  });

  it("tells a watching page which runs are waiting, and until when (#853)", async () => {
    const ids = [1, 2, 3, 4].map(
      (n) => `10000000-0000-4000-8000-00000000085${n}`
    );
    const run = (id: string, deferred: boolean) => ({
      id,
      status: "running" as const,
      deferred,
      key: root,
      phases: []
    });
    const { dossiers, repositories } = fixture({
      runProgress: [
        run(ids[0]!, false),
        run(ids[1]!, true),
        run(ids[2]!, true),
        // Finished with a limitation of its own, so it waits for nothing.
        { ...run(ids[3]!, true), status: "partial" }
      ]
    });
    const retryAt = new Date("2026-12-23T12:20:00.000Z");
    const allowanceWaits = vi.fn(async () => [
      { runId: ids[1]!, retryAt },
      { runId: ids[2]!, retryAt: null }
    ]);
    Object.assign(repositories, { evidenceWaits: { allowanceWaits } });

    await dossiers.readEvidenceRunProgress(ids);
    expect(allowanceWaits).not.toHaveBeenCalled();
    const tierSearch = { tierSearch: true };
    const progress = await dossiers.readEvidenceRunProgress(
      ids,
      undefined,
      tierSearch
    );

    expect(allowanceWaits).toHaveBeenCalledExactlyOnceWith([ids[1], ids[2]]);
    expect(progress.map((item) => item.waitingUntil)).toEqual([
      undefined,
      retryAt.toISOString(),
      null,
      undefined
    ]);

    allowanceWaits.mockRejectedValue(new Error("queue_down"));
    const degraded = await dossiers.readEvidenceRunProgress(
      ids,
      undefined,
      tierSearch
    );
    expect(degraded.map((item) => item.waitingUntil)).toEqual([
      undefined,
      null,
      null,
      undefined
    ]);
  });

  it("marks a character with nothing collected as a search that cannot run", async () => {
    const createdAt = new Date(Date.now() - 60 * 60 * 1_000);
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    const { dossiers, repositories } = fixture({
      characterCap: 1,
      tierSearches: [{ key: root, raidId, status: "complete", createdAt }]
    });
    const withCompletedEvidence = vi.fn(async () => [root]);
    Object.assign(repositories.evidence, { withCompletedEvidence });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    expect(withCompletedEvidence).toHaveBeenCalledWith([root, alt]);
    expect(
      result.dossier.raids.find((raid) => raid.raidId === raidId)?.tierSearch
    ).toMatchObject({
      state: "searched",
      characters: [
        { key: root, state: "completed" },
        { key: alt, state: "no_evidence" }
      ]
    });
  });

  it("treats every character as searchable when their evidence cannot be read", async () => {
    // A failed read costs the button its precision, never the dossier.
    const createdAt = new Date(Date.now() - 60 * 60 * 1_000);
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    const { dossiers, repositories } = fixture({
      tierSearches: [{ key: root, raidId, status: "complete", createdAt }]
    });
    Object.assign(repositories.evidence, {
      withCompletedEvidence: vi.fn(async () => {
        throw new Error("database_down");
      })
    });

    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");

    expect(
      result.dossier.raids.find((raid) => raid.raidId === raidId)?.tierSearch
    ).toMatchObject({
      state: "partly_searched",
      characters: [{ state: "completed" }, { state: "not_searched" }]
    });
  });

  it("keeps every character's verified evidence when one character's search failed", async () => {
    // A failed search publishes nothing (#492), so the section still shows
    // what every character had before it.
    const createdAt = new Date(Date.now() - 60 * 60 * 1_000);
    const before = await fixture().dossiers.read(root);
    if (before.kind !== "ready") throw new Error("dossier_not_ready");
    const raid = before.dossier.raids[0]!;

    const after = await fixture({
      tierSearches: [
        { key: root, raidId: raid.raidId, status: "complete", createdAt },
        { key: alt, raidId: raid.raidId, status: "failed", createdAt }
      ]
    }).dossiers.read(root);
    if (after.kind !== "ready") throw new Error("dossier_not_ready");

    const searched = after.dossier.raids.find(
      (item) => item.raidId === raid.raidId
    )!;
    expect(searched.bosses).toEqual(raid.bosses);
    expect(searched.tierSearch).toMatchObject({
      state: "searched",
      characters: [{ state: "completed" }, { state: "failed" }]
    });
  });
});

describe("group dossier admission and root access", () => {
  function run(
    status: DiscoveryRun["status"],
    completedAt: Date | null = null,
    rootKey: CharacterKey = root
  ): DiscoveryRun {
    return {
      id: "run",
      status,
      rootKey,
      completedAt,
      createdAt: completedAt ?? new Date()
    } as DiscoveryRun;
  }
  it.each(["fresh", "negative", "active", "backoff", "stale"] as const)(
    "groupStale observes %s facts",
    async (condition) => {
      const { dossiers, repositories } = fixture();
      const group = withGroupRead(repositories);
      const now = new Date();
      Object.assign(
        group,
        condition === "negative"
          ? { negativeUntil: new Date(now.getTime() + 60_000) }
          : {
              runs:
                condition === "fresh"
                  ? [run("complete", now)]
                  : condition === "active"
                    ? [run("queued")]
                    : condition === "backoff"
                      ? [run("failed", now)]
                      : []
            }
      );
      const result = await dossiers.read(root);
      expect(result.kind).toBe("ready");
      if (result.kind === "ready")
        expect(!!result.dossier.groupStale).toBe(condition === "stale");
    }
  );
  describe("connectionsPending (#796)", () => {
    const minutesAgo = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000);
    function pendingRead(
      sweep: Partial<GroupRead["sweepStates"][number]> = {},
      publishedMinutesAgo = 0
    ) {
      const context = fixture();
      const group = withGroupRead(context.repositories);
      Object.assign(group, {
        ownSnapshot: {
          ...group.ownSnapshot!,
          refreshedAt: minutesAgo(publishedMinutesAgo)
        },
        sweepStates: [
          {
            key: root,
            lastPublishedAt: new Date(),
            resumeAfter: "eu/silvermoon/member",
            continuationFailures: 0,
            ...sweep
          }
        ]
      });
      return { ...context, group };
    }
    async function dossierOf(context: ReturnType<typeof pendingRead>) {
      const result = await context.dossiers.read(root);
      if (result.kind !== "ready") throw new Error("dossier_not_ready");
      return result.dossier;
    }

    it("says so while the root's own sweep has a cursor, never that the list is complete", async () => {
      const dossier = await dossierOf(pendingRead());
      expect(dossier.connectionsPending).toBe(true);
      expect(dossier.research).toEqual({
        state: "partial",
        message:
          "Linked characters are still being found, so more may be added."
      });
    });

    it.each([
      ["the sweep has sealed", { resumeAfter: null }, 0],
      ["the sweep gave up", { continuationFailures: 5 }, 0],
      ["only a linked character's sweep is running", { key: alt }, 0],
      ["ten minutes have passed", {}, 10]
    ])("is absent once %s", async (_name, sweep, publishedMinutesAgo) => {
      const dossier = await dossierOf(pendingRead(sweep, publishedMinutesAgo));
      expect(dossier).not.toHaveProperty("connectionsPending");
    });

    it("queues nothing more however often the page reads again", async () => {
      // Break caught: the page now reads in full while members are added, and
      // each of those reads can reserve evidence.
      const context = pendingRead();
      await dossierOf(context);
      const queued = context.enqueueCharacterEvidence.mock.calls.length;
      for (let read = 0; read < 5; read += 1) await dossierOf(context);
      expect(context.enqueueCharacterEvidence).toHaveBeenCalledTimes(queued);
    });
  });
  it("does not borrow freshness through a suppressed folded-in member", async () => {
    const { dossiers, repositories } = fixture();
    const group = withGroupRead(repositories);
    const id = group.graph.idOf(alt)!;
    (group.graph.suppressed as Set<string>).add(id);
    Object.assign(group, { runs: [run("complete", new Date(), alt)] });
    const result = await dossiers.read(root);
    expect(result).toMatchObject({
      kind: "ready",
      dossier: { groupStale: true }
    });
    if (result.kind === "ready") {
      expect(result.dossier.characters.map((c) => c.key)).not.toContainEqual(
        alt
      );
      expect(result.dossier.research.message).not.toContain("Ryalts");
    }
  });
  it("serialises explicit false for a group row without a manual target", async () => {
    const { dossiers, repositories } = fixture();
    withGroupRead(repositories);
    const result = await dossiers.read(root);
    expect(result).toMatchObject({
      kind: "ready",
      dossier: {
        characters: [
          { hasManualConnection: false },
          { hasManualConnection: false }
        ]
      }
    });
  });
  it.each(["job", "group_ready"] as const)(
    "keeps a %s page start out of recent searches",
    async (kind) => {
      const { dossiers, repositories, search } = fixture();
      vi.mocked(search.create).mockResolvedValue(
        kind === "job"
          ? {
              kind,
              jobId: "job",
              status: "queued",
              statusUrl: "/api/dossiers/jobs/job",
              characterUrl: raiderUrl,
              joinedExistingRun: true,
              staleCharacter: null,
              profile: {
                key: root,
                displayName: "Ryii",
                className: "Mage",
                level: 80,
                ownerId: null,
                profileGuess: null,
                declaredMain: null,
                guild: null,
                isTournamentProfile: false
              }
            }
          : { kind, key: root }
      );
      await dossiers.start({
        characterUrl: raiderUrl,
        headers,
        startedFrom: "page"
      });
      expect(repositories.recentSearches!.record).not.toHaveBeenCalled();
    }
  );
  it("records a group_ready landing search", async () => {
    const { dossiers, repositories, search } = fixture();
    vi.mocked(search.create).mockResolvedValue({
      kind: "group_ready",
      key: root
    });
    await dossiers.start({ characterUrl: raiderUrl, headers });
    expect(repositories.recentSearches!.record).toHaveBeenCalledWith(root);
  });
  it.each([false, true])(
    "permits root-only historic aliases only when suppression=%s is false",
    async (suppressed) => {
      const { dossiers, repositories } = fixture({ snapshot: null });
      Object.assign(repositories, {
        groupReads: { read: vi.fn().mockResolvedValue(null) },
        suppressions: { isActive: vi.fn().mockResolvedValue(suppressed) }
      });
      const alias = { ...root, realm: "neptulon", name: "oldroot" };
      expect(await dossiers.addHistoricAlias(root, root, alias)).toBe(
        suppressed ? "missing" : "added"
      );
      expect(await dossiers.removeHistoricAlias(root, root, alias)).toBe(
        suppressed ? "missing" : "removed"
      );
    }
  );
});

it("logs committed group merges from web edits using counts only", async () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const { dossiers, repositories } = fixture({ logger });
  const merges = [{ groupSizes: [2, 3], sources: [], throughObserved: false }];
  Object.assign(repositories.manualConnections, {
    addGroupConnection: vi.fn(
      async (
        _root: CharacterKey,
        _target: CharacterKey,
        onMerged: (
          merges: readonly {
            groupSizes: readonly number[];
            sources: readonly never[];
            throughObserved: boolean;
          }[]
        ) => void | Promise<void>
      ) => {
        await onMerged(merges);
        return "added";
      }
    ),
    removeGroupConnection: vi.fn(
      async (
        _root: CharacterKey,
        _target: CharacterKey,
        onMerged: (
          merges: readonly {
            groupSizes: readonly number[];
            sources: readonly never[];
            throughObserved: boolean;
          }[]
        ) => void | Promise<void>
      ) => {
        await onMerged(merges);
        return "removed";
      }
    )
  });
  await dossiers.addConnectedCharacter(root, {
    characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
    headers
  });
  await dossiers.removeConnectedCharacter(root, {
    characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts"
  });
  expect(logger.info).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith({
    event: "character_groups_merged",
    stage: "web",
    mergedGroups: 1,
    groupSizes: [2, 3]
  });
});

it("rejects a group manual add before searching or charging", async () => {
  const { dossiers, repositories, search } = fixture();
  Object.assign(repositories.manualConnections, {
    canAddGroupConnection: vi.fn().mockResolvedValue(false),
    addGroupConnection: vi.fn()
  });
  expect(
    await dossiers.addConnectedCharacter(root, {
      characterUrl: "https://raider.io/characters/eu/silvermoon/ryalts",
      headers
    })
  ).toEqual({ kind: "rejected", code: "connection_rejected" });
  expect(search.create).not.toHaveBeenCalled();
  expect(
    repositories.manualConnections.addGroupConnection
  ).not.toHaveBeenCalled();
});

it("passes the completed group read to the sweep admission check", async () => {
  const { dossiers, repositories, search } = fixture();
  const group = withGroupRead(repositories);
  const schedule = vi.fn().mockResolvedValue(undefined);
  Object.assign(search, { scheduleConnectedCharacterSweep: schedule });
  await dossiers.read(root);
  expect(repositories.groupReads.read).toHaveBeenCalledTimes(1);
  expect(schedule).toHaveBeenCalledWith(root, undefined, group);
});

describe("reader evidence scheduling", () => {
  it.each([false, true])(
    "does not reserve a member or alias before the root enqueue (merged alias: %s)",
    async (merged) => {
      const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
      const original = repositories.evidence.reserve;
      const scheduled: string[] = [];
      if (merged)
        Object.assign(repositories.evidence, {
          warcraftLogsCharacterIds: vi.fn(async () =>
            [root, alt].map((key) => ({ key, characterId: 1234 }))
          )
        });
      repositories.evidence.reserve = vi.fn(async (input) => {
        scheduled.push(input.key.name);
        const result = await original(input);
        const run = {
          ...result.run,
          id:
            input.key.name === "ryii"
              ? "10000000-0000-4000-8000-000000000051"
              : "10000000-0000-4000-8000-000000000052",
          status: "queued" as const,
          origin: input.origin,
          queueJobId: null,
          mode: "full" as const
        };
        return { kind: "reserved" as const, run, active: run, completed: null };
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      enqueueCharacterEvidence.mockImplementation(async (id) => {
        if (id === "10000000-0000-4000-8000-000000000051") await gate;
        return "job";
      });
      const reading = dossiers.read(root);
      try {
        await vi.waitFor(() =>
          expect(enqueueCharacterEvidence).toHaveBeenCalled()
        );
        expect(scheduled).toEqual(["ryii"]);
      } finally {
        release();
      }
      await reading;
      expect(scheduled).toEqual(["ryii", "ryalts"]);
    }
  );

  it("hydrates a fresh root concurrently with its members after metadata reservation", async () => {
    const { dossiers, repositories } = fixture();
    const selections = new Map<
      string,
      Awaited<ReturnType<typeof repositories.evidence.getCompleted>>
    >();
    repositories.evidence.reserveForScheduling = vi.fn(async (input) => {
      const full = await repositories.evidence.reserve(input);
      selections.set(input.key.name, full.completed);
      const completed = full.completed
        ? {
            run: full.completed.run,
            evidenceVersion: full.completed.evidenceVersion,
            snapshotRunId: input.key.name,
            wipeCapable: true
          }
        : null;
      return { ...full, completed } as never;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hydrated: string[] = [];
    repositories.evidence.hydrateDossierEvidence = vi.fn(async (selection) => {
      hydrated.push(selection.snapshotRunId);
      if (selection.snapshotRunId === "ryii") await gate;
      return dossierEvidenceOf(selections.get(selection.snapshotRunId)!);
    });
    const reading = dossiers.read(root);
    try {
      await vi.waitFor(() => expect(hydrated).toContain("ryalts"));
      expect(hydrated).toContain("ryii");
    } finally {
      release();
    }
    await reading;
    expect(hydrated).toEqual(["ryii", "ryalts"]);
  });
});

describe("checking for stored evidence without loading it (#820)", () => {
  // Break caught: a read that loads all of a character's evidence to learn
  // whether there is any, then loads it again to build the page.
  const reads = [
    {
      read: "initial",
      open: (dossiers: ReturnType<typeof fixture>["dossiers"]) =>
        dossiers.readInitial(root)
    },
    {
      read: "root-only",
      open: (dossiers: ReturnType<typeof fixture>["dossiers"]) =>
        dossiers.read(root)
    }
  ];

  for (const { read, open } of reads) {
    it.each(["complete", "partial"] as const)(
      `loads %s evidence once on the ${read} read, in the reservation`,
      async (evidenceStatus) => {
        const { dossiers, repositories } = fixture({
          snapshot: null,
          evidenceStatus
        });

        await expect(open(dossiers)).resolves.toMatchObject({ kind: "ready" });

        const { evidence } = repositories;
        expect(evidence.hasCompleted).toHaveBeenCalledTimes(1);
        expect(evidence.reserve).toHaveBeenCalledTimes(1);
        expect(evidence.getCompleted).not.toHaveBeenCalled();
        expect(evidence.getDossierEvidence).not.toHaveBeenCalled();
      }
    );

    it(`loads nothing on the ${read} read of a character with no evidence`, async () => {
      const { dossiers, repositories } = fixture({
        snapshot: null,
        storedEvidence: false
      });

      await expect(open(dossiers)).resolves.toEqual({ kind: "not_ready" });

      const { evidence } = repositories;
      expect(evidence.hasCompleted).toHaveBeenCalledTimes(1);
      expect(evidence.reserve).not.toHaveBeenCalled();
      expect(evidence.getCompleted).not.toHaveBeenCalled();
    });
  }

  it("loads evidence once when the bot reads a character with no snapshot", async () => {
    const { dossiers, repositories } = fixture({ snapshot: null });
    Object.assign(repositories, {
      characters: { find: vi.fn().mockResolvedValue(true) }
    });
    Object.assign(repositories.runs, {
      findActiveMany: vi.fn().mockResolvedValue([])
    });
    Object.assign(repositories.evidence, {
      activeRuns: vi.fn().mockResolvedValue([])
    });

    await expect(dossiers.readStatus(root)).resolves.toMatchObject({
      kind: "ok"
    });

    const { evidence } = repositories;
    expect(evidence.hasCompleted).toHaveBeenCalledTimes(1);
    expect(evidence.getDossierEvidence).toHaveBeenCalledTimes(1);
    // The fixture's getDossierEvidence is itself one getCompleted.
    expect(evidence.getCompleted).toHaveBeenCalledTimes(1);
  });
});

describe("a boss's evidence, read on demand (#827)", () => {
  const boss = { raidId: "1273", bossId: "2599" };
  const pull = (fight: number): StoredCharacterMythicWipe => ({
    id: `10000000-0000-4000-8000-0000000001${fight}`,
    raidId: "42",
    raidName: "Nerub-ar Palace",
    bossId: "2599",
    bossName: "Sikran",
    journalBossId: "2599",
    bossOrder: 5,
    attemptedAt: `2024-09-01T20:${fight}:00.000Z`,
    reportUrl: "https://www.warcraftlogs.com/reports/wipe",
    fightUrl: `https://www.warcraftlogs.com/reports/wipe#fight=${fight}`,
    guild: null,
    uploader: "Dorian"
  });
  const loggedKill = (
    members: readonly string[]
  ): StoredCharacterRaiderIoFirstKill => ({
    raidSlug: "tier-mn-1",
    bossSlug: "midnight-falls",
    killedAt: "2026-07-20T17:25:57.301Z",
    guild: { name: "Alfa Guild", realm: "twisting-nether", region: "eu" },
    loggedEncounterId: 700_001,
    encounterState: "read",
    encounterLimitationCode: null,
    presenceChecked: true,
    historicWorldRank: null,
    historicRankCheckedAt: null,
    encounter: {
      loggedEncounterId: 700_001,
      raidSlug: "tier-mn-1",
      bossSlug: "midnight-falls",
      pulledAt: "2026-07-20T17:17:29.977Z",
      defeatedAt: "2026-07-20T17:25:57.301Z",
      durationMs: 507_324,
      guild: { name: "Alfa Guild", realm: "twisting-nether", region: "eu" },
      itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
      deathCount: 0,
      vantusCount: 0,
      shareRaidUntil: null,
      rosterState: "available",
      members: members.map((name, index) => ({
        raiderIoCharacterId: 424_242 + index,
        name,
        realm: "draenor",
        region: "eu",
        className: "Demon Hunter",
        specName: "Havoc",
        role: "dps",
        itemLevel: 290.5
      })),
      roleCounts: { tank: 2, healer: 4, dps: 14 },
      readAt: "2026-09-28T12:00:00.000Z"
    }
  });

  async function readReady(
    dossiers: ReturnType<typeof fixture>["dossiers"]
  ): Promise<ApplicantDossier> {
    const result = await dossiers.read(root);
    if (result.kind !== "ready") throw new Error("dossier_not_ready");
    return result.dossier;
  }
  const bossesOf = (dossier: ApplicantDossier) =>
    dossier.raids.flatMap((raid) =>
      raid.bosses.map((item) => ({ raidId: raid.raidId, item }))
    );

  it("answers every boss the dossier shows, and calls no provider for it", async () => {
    // Break caught: a panel that listed other kills than its closed card, or
    // a read of stored evidence that queued a collection or spent a request.
    const { dossiers, repositories, blizzard, raiderio, ...queue } = fixture({
      wipes: [pull(10), pull(11), pull(12)],
      raiderIoFirstKills: [loggedKill(["Alfa", "Bravo"])]
    });
    const dossier = await readReady(dossiers);
    vi.mocked(repositories.evidence.reserve).mockClear();
    vi.mocked(blizzard.getCompletedAchievements).mockClear();
    vi.mocked(raiderio.getMythicBossRankings).mockClear();
    queue.enqueueCharacterEvidence.mockClear();

    const states = new Set<string>();
    for (const { raidId, item } of bossesOf(dossier)) {
      const detail = await dossiers.readBossEvidence(
        root,
        { raidId, bossId: item.bossId },
        dossier.publishedVersion
      );
      states.add(item.state);
      if (item.state !== "kill" && item.state !== "wipe") {
        expect(detail).toEqual({ kind: "not_found" });
        continue;
      }
      if (detail.kind !== "ready") throw new Error(detail.kind);
      expect(detail.evidence.publishedVersion).toBe(dossier.publishedVersion);
      expect(
        detail.evidence.kills.map((kill) => [
          kill.killedAt,
          kill.reportUrl,
          kill.roster !== undefined
        ])
      ).toEqual(
        item.state === "kill"
          ? item.firstKills.map((kill) => [
              kill.killedAt,
              kill.reportUrl,
              kill.hasRoster === true
            ])
          : []
      );
      expect(detail.evidence.wipes[0]?.attemptedAt).toBe(
        item.latestWipes[0]?.attemptedAt
      );
    }
    expect(states).toEqual(new Set(["kill", "wipe", "no_logs"]));
    expect(repositories.evidence.reserve).not.toHaveBeenCalled();
    expect(queue.enqueueCharacterEvidence).not.toHaveBeenCalled();
    expect(blizzard.getCompletedAchievements).not.toHaveBeenCalled();
    expect(raiderio.getMythicBossRankings).not.toHaveBeenCalled();
  });

  it("carries the uploader and the reports only the panel shows", async () => {
    const { dossiers } = fixture({ wipes: [pull(10)] });
    const { publishedVersion } = await readReady(dossiers);
    await expect(
      dossiers.readBossEvidence(root, boss, publishedVersion)
    ).resolves.toMatchObject({
      kind: "ready",
      evidence: {
        kills: [],
        wipes: [
          {
            uploader: "Dorian",
            source: "personal_log",
            characters: [root, alt]
          }
        ]
      }
    });
  });

  it("refuses every version but the one shown now", async () => {
    const { dossiers, repositories } = fixture({ wipes: [pull(10)] });
    const { publishedVersion } = await readReady(dossiers);
    for (const version of ["", "g.unknown", `${publishedVersion}x`, "r."])
      await expect(
        dossiers.readBossEvidence(root, boss, version)
      ).resolves.toEqual({ kind: "stale" });
    expect(repositories.evidence.bossEvidence).not.toHaveBeenCalled();
  });

  it("goes stale when a tier search publishes, though the last full run stays", async () => {
    // Break caught: a version made from the full run's id. A tier search
    // publishes a new snapshot and leaves that run in place, so the panel
    // would be answered with evidence the closed card does not show.
    const { dossiers, repositories } = fixture({ wipes: [pull(10)] });
    const before = await readReady(dossiers);
    vi.mocked(repositories.evidence.snapshotRunIds).mockImplementation(
      async (keys) => keys.map((key) => ({ key, runId: `search-${key.name}` }))
    );
    await expect(
      dossiers.readBossEvidence(root, boss, before.publishedVersion)
    ).resolves.toEqual({ kind: "stale" });

    // The re-read shows the search's own publication, and says so.
    const reserve = vi.mocked(repositories.evidence.reserve);
    const evidence = new Map<string, DossierCharacterEvidence>();
    repositories.evidence.reserveForScheduling = vi.fn(async (input) => {
      const full = await reserve(input);
      const completed = full.completed!;
      evidence.set(input.key.name, dossierEvidenceOf(completed));
      return {
        ...full,
        completed: {
          run: completed.run,
          evidenceVersion: 2,
          snapshotRunId: `search-${input.key.name}`,
          wipeCapable: true
        }
      } as never;
    });
    repositories.evidence.hydrateDossierEvidence = async (selection) =>
      evidence.get(selection.snapshotRunId.replace("search-", ""))!;
    const after = await readReady(dossiers);
    expect(after.publishedVersion).not.toBe(before.publishedVersion);
    await expect(
      dossiers.readBossEvidence(root, boss, after.publishedVersion)
    ).resolves.toMatchObject({ kind: "ready" });
  });

  it("goes stale when the characters shown change", async () => {
    const { dossiers, repositories } = fixture({ wipes: [pull(10)] });
    const { publishedVersion } = await readReady(dossiers);
    vi.mocked(
      repositories.manualConnections.listDiscoveredExclusions!
    ).mockResolvedValue([alt]);
    await expect(
      dossiers.readBossEvidence(root, boss, publishedVersion)
    ).resolves.toEqual({ kind: "stale" });
  });

  it("covers the submitted character alone under an initial read's version", async () => {
    const { dossiers, repositories } = fixture({ wipes: [pull(10)] });
    const initial = await dossiers.readInitial(root);
    if (initial.kind !== "ready") throw new Error("dossier_not_ready");
    const { publishedVersion } = initial.dossier;
    await expect(
      dossiers.readBossEvidence(root, boss, publishedVersion)
    ).resolves.toMatchObject({
      kind: "ready",
      evidence: { wipes: [{ characters: [root] }] }
    });
    expect((await readReady(dossiers)).publishedVersion).not.toBe(
      publishedVersion
    );

    vi.mocked(repositories.suppressions.isActive).mockResolvedValue(true);
    await expect(
      dossiers.readBossEvidence(root, boss, publishedVersion)
    ).resolves.toEqual({ kind: "not_ready" });
  });

  it("reads the roster afresh, so one hidden since is not shown under the same version", async () => {
    // Break caught: treating an equal version as an equal roster. Rosters
    // follow today's suppressions and guild privacy, which no version names.
    const kill = loggedKill(["Alfa", "Bravo"]);
    const { dossiers, repositories } = fixture({
      includeCachedKills: false,
      raiderIoFirstKills: [kill]
    });
    const dossier = await readReady(dossiers);
    const midnight = bossesOf(dossier).find(
      ({ item }) => item.bossName === "Midnight Falls"
    )!;
    const read = () =>
      dossiers.readBossEvidence(
        root,
        { raidId: midnight.raidId, bossId: midnight.item.bossId },
        dossier.publishedVersion
      );
    const first = await read();
    expect(first).toMatchObject({
      evidence: { kills: [{ roster: { state: "available" } }] }
    });
    expect(JSON.stringify(first)).toContain("Bravo");

    vi.mocked(repositories.evidence.bossEvidence).mockImplementation(
      async (runIds) =>
        new Map(
          runIds.map((runId) => [
            runId,
            {
              kills: [],
              wipes: [],
              raiderIoFirstKills: [
                {
                  ...kill,
                  encounter: {
                    ...kill.encounter!,
                    rosterState: "private" as const,
                    members: []
                  }
                }
              ]
            }
          ])
        )
    );
    const second = await read();
    expect(second).toMatchObject({
      evidence: {
        kills: [{ roster: { state: "unavailable", reason: "private" } }]
      }
    });
    expect(JSON.stringify(second)).not.toContain("Bravo");
  });
});

describe("reader evidence promotion", () => {
  it("promotes an active background job even when stored evidence is fresh", async () => {
    const {
      dossiers,
      repositories,
      enqueueCharacterEvidence,
      promoteCharacterEvidence
    } = fixture({ refreshingCharacter: root });
    const original = repositories.evidence.reserve;
    repositories.evidence.reserve = vi.fn(async (input) => {
      const result = await original(input);
      return {
        ...result,
        active: result.active
          ? {
              ...result.active,
              origin: "refresh" as const,
              status: "queued" as const
            }
          : null
      } as never;
    });
    await dossiers.read(root);
    expect(promoteCharacterEvidence).toHaveBeenCalledWith("evidence-job", 20);
    expect(enqueueCharacterEvidence).not.toHaveBeenCalled();
  });
});

it("dispatches a light policy already fixed by metadata reservation without a later write", async () => {
  const { dossiers, repositories, enqueueCharacterEvidence } = fixture();
  const original = repositories.evidence.reserve;
  repositories.evidence.reserveForScheduling = vi.fn(async (input) => {
    const result = await original(input);
    if (input.key.name !== root.name) return result as never;
    const run = {
      ...result.run,
      id: "10000000-0000-4000-8000-000000000051",
      origin: input.origin,
      status: "queued" as const,
      lightRefresh: true
    };
    return { kind: "reserved" as const, run, active: run, completed: null };
  });
  await dossiers.read(root);
  expect(enqueueCharacterEvidence).toHaveBeenCalledWith(
    "10000000-0000-4000-8000-000000000051",
    expect.objectContaining({ mode: "light" })
  );
  expect(repositories.evidence.markLightRefresh).not.toHaveBeenCalled();
});

it("keeps a suppressed member out of the bot's stored reads even when the group read lists it", async () => {
  // Break caught: the bot reads filter suppression themselves, so a group
  // read that still listed a suppressed member (a suppression landing after
  // its read) never reaches the bot (#932). The mocked group read knows no
  // suppression, so only that filter can remove the alt.
  const { dossiers, repositories } = fixture();
  Object.assign(repositories, {
    suppressions: {
      isActive: vi.fn(async (key: CharacterKey) => key.name === alt.name)
    },
    characters: { find: vi.fn().mockResolvedValue(true) }
  });
  Object.assign(repositories.runs, {
    findActiveMany: vi.fn().mockResolvedValue([])
  });
  Object.assign(repositories.evidence, {
    activeRuns: vi.fn().mockResolvedValue([])
  });

  const status = await dossiers.readStatus(root);
  const summary = await dossiers.readStored(root);

  expect(
    status.kind === "ok" ? status.evidence.map((item) => item.key.name) : []
  ).toEqual([root.name]);
  expect(
    summary.kind === "not_found"
      ? []
      : summary.subjects.map((subject) => subject.key.name)
  ).toEqual([root.name]);
});

describe("swallowed read-path failures (#861)", () => {
  // A message carrying what a log must never hold: a BattleTag and a URL.
  const leaky = () =>
    Object.assign(
      new Error("Fakename#1234 https://raider.io/api/v1/characters?x=1"),
      { name: "UpstreamError", kind: "transient" }
    );
  const asRequest = <T>(work: () => Promise<T>) =>
    attributeThrottlesTo({ correlationId: "corr-861" }, work);
  function recordingLogger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }
  // Times aside: what the reader is shown, unchanged by the logging.
  const shown = (value: unknown) =>
    JSON.stringify(value).replace(/"\d{4}-[^"]*Z"/g, '"T"');
  function expectNoLeak(logger: ReturnType<typeof recordingLogger>) {
    const written = JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls
    ]);
    expect(written).not.toContain("Fakename");
    expect(written).not.toContain("raider.io");
    expect(written).not.toContain("https:");
  }

  it("logs each failed tier-search state read and keeps the fallback", async () => {
    // Break caught: a failed read silently changed the tier-search state
    // shown on the page, with nothing in the logs to say why.
    const createdAt = new Date(Date.now() - 60 * 60 * 1_000);
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    const logger = recordingLogger();
    const quiet = fixture({
      tierSearches: [{ key: root, raidId, status: "complete", createdAt }]
    });
    const { dossiers, repositories } = fixture({
      logger,
      tierSearches: [{ key: root, raidId, status: "complete", createdAt }]
    });
    Object.assign(quiet.repositories.evidence, {
      withCompletedEvidence: vi.fn(async () => {
        throw leaky();
      })
    });
    Object.assign(repositories.evidence, {
      withCompletedEvidence: vi.fn(async () => {
        throw leaky();
      })
    });
    const expected = await quiet.dossiers.read(root);

    const result = await asRequest(() => dossiers.read(root));

    expect(shown(result)).toBe(shown(expected));
    expect(logger.warn).toHaveBeenCalledWith({
      event: "tier_search_state_read_failed",
      stage: "with_completed_evidence",
      correlationId: "corr-861",
      errorName: "UpstreamError",
      errorCode: null
    });

    vi.mocked(repositories.evidence.latestTierSearches).mockRejectedValue(
      leaky()
    );
    await asRequest(() => dossiers.read(root));
    expect(logger.warn).toHaveBeenCalledWith({
      event: "tier_search_state_read_failed",
      stage: "latest_tier_searches",
      correlationId: "corr-861",
      errorName: "UpstreamError",
      errorCode: null
    });
    expectNoLeak(logger);
  });

  it("logs a Blizzard achievements failure and still returns its limitation", async () => {
    const logger = recordingLogger();
    const quiet = fixture();
    const { dossiers, blizzard } = fixture({ logger });
    vi.mocked(quiet.blizzard.getCompletedAchievements).mockRejectedValue(
      leaky()
    );
    vi.mocked(blizzard.getCompletedAchievements).mockRejectedValue(leaky());
    const expected = await quiet.dossiers.read(root);

    const result = await asRequest(() => dossiers.read(root));

    expect(shown(result)).toBe(shown(expected));
    // One line for the read, not one per character: an outage would
    // otherwise write a line for every character up to the ceiling.
    const characters = vi.mocked(blizzard.getCompletedAchievements).mock.calls
      .length;
    expect(characters).toBeGreaterThan(1);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "blizzard_achievements_failed",
      reason: "unavailable",
      count: characters,
      correlationId: "corr-861",
      errorName: "UpstreamError",
      errorCode: null
    });
    expectNoLeak(logger);
  });

  it("does not warn for a Blizzard 404, which is an answer, not a failure", async () => {
    // Break caught: the achievements cache keeps no failures, so a profile
    // Blizzard no longer shows would warn on every read of its dossier.
    const logger = recordingLogger();
    const { dossiers, blizzard } = fixture({ logger });
    vi.mocked(blizzard.getCompletedAchievements).mockRejectedValue(
      Object.assign(new Error("blizzard_not_found"), {
        name: "UpstreamError",
        kind: "not_found"
      })
    );

    const result = await asRequest(() => dossiers.read(root));

    if (result.kind !== "ready") throw new Error("dossier_not_ready");
    expect(result.dossier.limitations).toContainEqual(
      expect.objectContaining({ source: "blizzard" })
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logs a failed Raider.IO character check and still answers not_ready", async () => {
    const logger = recordingLogger();
    const { dossiers, raiderio } = fixture({
      logger,
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    vi.mocked(raiderio.getCharacter).mockRejectedValue(leaky());

    await expect(asRequest(() => dossiers.readInitial(root))).resolves.toEqual({
      kind: "not_ready"
    });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "raider_io_character_failed",
      reason: "transient",
      correlationId: "corr-861",
      errorName: "UpstreamError",
      errorCode: null
    });
    expectNoLeak(logger);
  });

  it("marks a failed Raider.IO character check on the request's record, by cause (#859)", async () => {
    // Break caught: a timed-out check and an ordinary not-ready read wrote
    // the same http_request record.
    const upstream = (failure: object) =>
      Object.assign(new Error("raiderio_failed"), failure);
    for (const [error, cause] of [
      [upstream({ kind: "transient", failureCode: "timeout" }), "timeout"],
      [new DOMException("timed out", "TimeoutError"), "timeout"],
      [upstream({ kind: "transient", status: 503 }), "transient"],
      [upstream({ kind: "not_found" }), "not_found"],
      [upstream({ kind: "forbidden" }), "forbidden"],
      [upstream({ kind: "schema_drift" }), "schema_drift"],
      [new Error("https://raider.io/?name=Fakename"), "unexpected"]
    ] as const) {
      const { dossiers, raiderio } = fixture({
        storedEvidence: false,
        activeDiscoveryRun: true
      });
      vi.mocked(raiderio.getCharacter).mockRejectedValue(error);
      const scope = createMeasurementScope();

      await expect(
        dossiers.readInitial(root, undefined, undefined, scope)
      ).resolves.toEqual({ kind: "not_ready" });
      expect(scope.totals()).toHaveProperty("raiderIoCharacterFailure", cause);
    }
  });

  it("marks the real Raider.IO client's own deadline as a timeout (#859)", async () => {
    // Break caught: the client marks its deadline with `rankingTimeout`, not
    // `failureCode`, so the 10 s waits this counts read as any outage.
    const client = createRaiderIoClient({
      baseUrl: "https://raider.io",
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted"))
          );
        })
    });
    const { dossiers, raiderio } = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    vi.mocked(raiderio.getCharacter).mockImplementation(client.getCharacter);
    const scope = createMeasurementScope();

    await expect(
      dossiers.readInitial(root, undefined, undefined, scope)
    ).resolves.toEqual({ kind: "not_ready" });
    expect(scope.totals()).toHaveProperty(
      "raiderIoCharacterFailure",
      "timeout"
    );
  });

  it("marks no failure on an ordinary not-ready read (#859)", async () => {
    const scope = createMeasurementScope();
    const waiting = fixture({ storedEvidence: false });
    await expect(
      waiting.dossiers.readInitial(root, undefined, undefined, scope)
    ).resolves.toEqual({ kind: "not_ready" });

    const tournament = fixture({
      storedEvidence: false,
      activeDiscoveryRun: true
    });
    const profile = await tournament.raiderio.getCharacter(root);
    vi.mocked(tournament.raiderio.getCharacter).mockResolvedValue({
      ...profile,
      isTournamentProfile: true
    });
    await expect(
      tournament.dossiers.readInitial(root, undefined, undefined, scope)
    ).resolves.toEqual({ kind: "not_ready" });
    expect(scope.totals()).not.toHaveProperty("raiderIoCharacterFailure");
  });

  it("logs a deferred historic-alias dispatch at warn with its cause", async () => {
    const logger = recordingLogger();
    const { dossiers, repositories } = fixture({ logger });
    vi.mocked(repositories.evidence.reserve).mockRejectedValue(leaky());
    const alias = { region: "eu", realm: "neptulon", name: "erilla" } as const;

    await expect(
      asRequest(() => dossiers.addHistoricAlias(root, alt, alias))
    ).resolves.toBe("added");
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "historic_alias_enqueue_deferred",
      correlationId: "corr-861",
      errorName: "UpstreamError",
      errorCode: null
    });
    expect(logger.info).not.toHaveBeenCalled();
    expectNoLeak(logger);
  });

  it("joins the recent-search and sweep failures to their request", async () => {
    const logger = recordingLogger();
    const { dossiers, repositories, search } = fixture({ logger });
    Object.assign(repositories.recentSearches!, {
      record: vi.fn(async () => {
        throw leaky();
      })
    });
    Object.assign(search, {
      scheduleConnectedCharacterSweep: vi.fn(async () => {
        throw leaky();
      })
    });

    await asRequest(async () => {
      await dossiers.start({
        characterUrl: "https://raider.io/characters/eu/silvermoon/ryii",
        headers
      });
      await dossiers.read(root);
      await new Promise((resolve) => setImmediate(resolve));
    });

    for (const event of [
      "dossier_search_record_failed",
      "fingerprint_sweep_schedule_failed"
    ])
      expect(logger.warn).toHaveBeenCalledWith({
        event,
        correlationId: "corr-861",
        errorName: "UpstreamError",
        errorCode: null
      });
    expectNoLeak(logger);
  });
});

describe("the reads beside the provider phase (#821)", () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  };
  /** Lets everything that can run without a timer run. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const letters = (index: number) =>
    `member${String.fromCharCode(97 + Math.floor(index / 26), 97 + (index % 26))}`;
  const members = (count: number): StoredSnapshot["characters"] => [
    storedSnapshot().characters[0]!,
    ...Array.from({ length: count - 1 }, (_, index) => {
      const name = letters(index);
      return {
        ...storedSnapshot().characters[1]!,
        characterId: `10000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
        key: { region: "eu" as const, realm: "silvermoon", name },
        displayName: name,
        raiderIoUrl: `https://raider.io/characters/eu/silvermoon/${name}`,
        displayOrder: index + 1
      };
    })
  ];

  it("start together once every character's evidence is in, and not before", async () => {
    // Break caught: awaiting them one after another, or starting any of them
    // beside the reserves, which already fill the web's connection pool.
    const { dossiers, repositories, blizzard } = fixture();
    const started: string[] = [];
    const gate = deferred<void>();
    const reserve = vi
      .mocked(repositories.evidence.reserve)
      .getMockImplementation()!;
    const altReserve = deferred<void>();
    vi.mocked(repositories.evidence.reserve).mockImplementation(
      async (input) => {
        if (input.key.name === alt.name) await altReserve.promise;
        return reserve(input);
      }
    );
    const held =
      <T>(name: string, value: T) =>
      async () => {
        started.push(name);
        await gate.promise;
        return value;
      };
    Object.assign(repositories.evidence, {
      historicAliasesOf: held("aliases", []),
      withCompletedEvidence: held("searchable", [root]),
      latestTierSearches: held("searches", [])
    });
    vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
      held("achievements", [])
    );

    const reading = dossiers.read(root);
    await settle();
    expect(started).toEqual([]);

    altReserve.resolve();
    await settle();
    expect(new Set(started)).toEqual(
      new Set(["aliases", "searchable", "searches", "achievements"])
    );

    gate.resolve();
    expect((await reading).kind).toBe("ready");
  });

  it.each([3, 15])(
    "asks for %i characters' former names once and shows each on its own row",
    async (count) => {
      const characters = members(count);
      const excluded = characters.at(-1)!.key;
      const { dossiers, repositories } = fixture({
        snapshot: storedSnapshot(characters)
      });
      vi.mocked(
        repositories.manualConnections.listDiscoveredExclusions!
      ).mockResolvedValue([excluded]);
      const former = (key: CharacterKey) => ({
        ...key,
        name: `former${key.name}`
      });
      const named = [root, excluded];
      const historicAliasesOf = vi.fn(async () =>
        // Not in the order asked: rows are matched by key.
        [...named].reverse().map((key) => ({ key, aliases: [former(key)] }))
      );
      Object.assign(repositories.evidence, { historicAliasesOf });

      const result = await dossiers.read(root);

      if (result.kind !== "ready") throw new Error("dossier_not_ready");
      expect(historicAliasesOf).toHaveBeenCalledTimes(1);
      expect(result.dossier.characters).toHaveLength(count);
      for (const character of result.dossier.characters)
        expect(character.historicAliases, character.key.name).toEqual(
          named.some((key) => key.name === character.key.name)
            ? [former(character.key)]
            : undefined
        );
      expect(result.dossier.characters.at(-1)).toMatchObject({
        key: excluded,
        excluded: true
      });
    }
  );

  it("fails the read when the former names cannot be read, leaving nothing unhandled", async () => {
    // The other reads and the provider phase are still running when it fails,
    // and then fail themselves.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { dossiers, repositories, blizzard } = fixture();
      const late = deferred<never>();
      Object.assign(repositories.evidence, {
        historicAliasesOf: vi.fn(async () => {
          throw new Error("aliases_down");
        }),
        withCompletedEvidence: vi.fn(() => late.promise),
        latestTierSearches: vi.fn(() => late.promise)
      });
      vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
        () => late.promise
      );

      await expect(dossiers.read(root)).rejects.toThrow("aliases_down");
      late.reject(new Error("late_failure"));
      await settle();
      await settle();

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("still names a tier search's run when it finishes during the provider phase", async () => {
    // Break caught: showing "searching" with no run to follow, so the page
    // never learns that the search ended and the button stays stuck.
    const createdAt = new Date(Date.now() - 60 * 1_000);
    const plain = await fixture().dossiers.read(root);
    if (plain.kind !== "ready") throw new Error("dossier_not_ready");
    const raidId = plain.dossier.raids[0]!.raidId;
    const runId = "10000000-0000-4000-8000-000000000821";
    const { dossiers, repositories, blizzard } = fixture();
    let status: "running" | "complete" = "running";
    vi.mocked(repositories.evidence.latestTierSearches).mockImplementation(
      async () => [{ key: root, raidId, status, createdAt, runId }]
    );
    vi.mocked(repositories.evidence.readRunProgress!).mockImplementation(
      async () => [
        { id: runId, key: root, status, deferred: false, phases: [] }
      ]
    );
    vi.mocked(blizzard.getCompletedAchievements).mockImplementation(
      async () => {
        await settle();
        status = "complete";
        return [];
      }
    );
    const read = async () => {
      const result = await dossiers.read(root);
      if (result.kind !== "ready") throw new Error("dossier_not_ready");
      return {
        runIds: result.dossier.evidenceRunIds,
        state: result.dossier.raids.find((raid) => raid.raidId === raidId)
          ?.tierSearch?.characters[0]?.state
      };
    };

    expect(await read()).toEqual({ runIds: [runId], state: "running" });
    // What the page asks next says the run is over, so it reads again.
    await expect(
      dossiers.readEvidenceRunProgress([runId], undefined, { tierSearch: true })
    ).resolves.toMatchObject([{ id: runId, state: "settled" }]);
    expect(await read()).toEqual({ runIds: undefined, state: "completed" });
  });
});
