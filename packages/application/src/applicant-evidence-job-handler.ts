import type {
  CharacterMythicKillInput,
  CharacterCuttingEdgeInput,
  CharacterMythicWipeInput,
  CharacterRaiderIoFirstKillInput,
  CharacterTierBestParseInput,
  DiscoveryWorkContext,
  EmptyAttendanceSearch,
  EvidenceRaiderIoLimitationCode,
  EvidenceRunCost,
  EvidenceRunCostCredentials,
  EvidenceRunCostOpening,
  EvidenceRunOrigin,
  EvidenceRunPhase,
  RaiderIoFirstKillsPublication,
  RaiderIoLoggedEncounterAnswers,
  StagedEvidenceCollection,
  HistoricAliasScanProgress,
  StoredEvidenceTiers,
  StoredRaiderIoLoggedEncounterAnswers,
  TerminalTier
} from "@slashwho/database";
import type { RosterProfileResolutionRepository } from "@slashwho/database";
import type { BlizzardGateway } from "@slashwho/blizzard";
import type { CharacterKey } from "@slashwho/domain";
import {
  canonicalCharacterId,
  isAccountWideCuttingEdgeAchievement,
  lookupRaidForEvidence,
  tierBestRaidId,
  warcraftLogsRankingsZoneForRaid,
  warcraftLogsReportCode
} from "@slashwho/domain";
import type {
  MythicBossRanking,
  MythicBossRankingsOptions,
  RaiderIoGateway
} from "@slashwho/raiderio";
import type {
  WarcraftLogsFirstKillEvidence,
  WarcraftLogsGateway,
  WarcraftLogsIdentityResult,
  WarcraftLogsReportResult,
  WarcraftLogsLimitation,
  WarcraftLogsLimitationCode,
  WarcraftLogsQueryType,
  WarcraftLogsRequestEvent,
  WarcraftLogsRateLimit,
  WarcraftLogsTierSearchOutcome
} from "@slashwho/warcraftlogs";
import { MYTHIC_DIFFICULTY } from "@slashwho/warcraftlogs";

import { bestEffort } from "./best-effort";
import {
  countBestEffortFailure,
  noBestEffortFailures,
  type BestEffortFailureFields,
  type BestEffortStage
} from "./best-effort-failures";
import { createConcurrencyLimiter } from "./concurrency";
import { decryptCredential } from "./credential-encryption";
import { errorFields } from "./error-fields";
import { logFailure, type StructuredLogger } from "./log-levels";
import {
  classifyEvidenceFailure,
  evidenceRetryDecision,
  type EvidenceRetryDecision
} from "./evidence-retry-policy";
import {
  belowReserve,
  evidenceRunBudget,
  parseOnlyRequestCap,
  pointsSpentWithinWindow,
  remainingPoints
} from "./evidence-run-budget";
import {
  drivingParseLimitation,
  drivingLimitation,
  limitationRetryDelayMs
} from "./limitation-retry-policy";
import { measuredRepositories } from "./measured-repositories";
import { createMeasurementScope, type MeasurementScope } from "./measurement";
import { queueWaitMs } from "./queue-wait";
import {
  collectRaiderIoFirstKills,
  rankRaiderIoFirstKills,
  rebuildSettledFirstKills,
  type RaiderIoFirstKillLimitation
} from "./raiderio-first-kills";
import { raiderIoTierReadSince } from "./raiderio-tier-reads";
import { bindThrottleScope } from "./throttle-attribution";
import {
  fromStagedCollection,
  terminalTiersFromStage,
  toStagedCollection,
  type EvidenceLimitationCode,
  type EvidencePublication
} from "./evidence-publication";
import { killScanFloorFrom, terminalTiersFrom } from "./terminal-tiers";

/** A cursor at the start of the walk that still knows which reports fail. */
function restartedRankedCursor(
  saved: StoredEvidenceTiers["rankedBackfillCursor"]
): StoredEvidenceTiers["rankedBackfillCursor"] {
  if (!saved?.failingReport && !saved?.skippedReportCodes?.length) {
    return undefined;
  }
  return {
    journalRaidId: saved.journalRaidId,
    zoneIds: [],
    zonesLoaded: false,
    zoneIndex: 0,
    encounterIds: [],
    encountersLoaded: false,
    encounterIndex: 0,
    metricIndex: 0,
    reportIndex: 0,
    ...(saved.failingReport ? { failingReport: saved.failingReport } : {}),
    ...(saved.skippedReportCodes
      ? { skippedReportCodes: saved.skippedReportCodes }
      : {}),
    ...(saved.answeredReportCode
      ? { answeredReportCode: saved.answeredReportCode }
      : {})
  };
}

/** Keep one publication under the connected key while scanning former names. */
function mergeHistoricAliasResponse(
  current: WarcraftLogsReportResult,
  historic: WarcraftLogsReportResult,
  delays: Readonly<{ transientRetryMs: number; capRetryMs: number }>
): WarcraftLogsReportResult {
  const currentLimitation =
    current.kind === "limitation" ? current : current.limitation;
  const historicLimitation =
    historic.kind === "limitation" ? historic : historic.limitation;
  const limitation = drivingLimitation(
    [currentLimitation, historicLimitation].filter(
      (item) => item !== undefined
    ),
    delays
  );
  if (current.kind === "limitation") {
    if (historic.kind === "limitation") return limitation ?? current;
    return {
      ...historic,
      historyScanResumePage: undefined,
      historyScanResumeBoundaryReportCode: undefined,
      // The current name's zones went unread, whatever a former name's did.
      answeredTierZones: [],
      historyScanLimitReached:
        current.code === "history_limit" ? true : undefined,
      limitation: limitation ?? current
    };
  }
  if (historic.kind === "limitation") {
    return { ...current, limitation: limitation ?? historic };
  }
  const distinct = <T>(
    values: readonly T[],
    key: (value: T) => string
  ): T[] => [...new Map(values.map((value) => [key(value), value])).values()];
  return {
    ...current,
    ...(current.omittedInvalidTimestamp || historic.omittedInvalidTimestamp
      ? { omittedInvalidTimestamp: true as const }
      : {}),
    kills: distinct(
      [...current.kills, ...historic.kills],
      (kill) => kill.fightUrl
    ),
    wipes: distinct(
      [...current.wipes, ...historic.wipes],
      (wipe) => wipe.fightUrl
    ),
    tierBests: distinct(
      [...current.tierBests, ...historic.tierBests],
      (parse) => `${parse.raidId}/${parse.bossId}/${parse.rankingsUrl}`
    ),
    parsedFightUrls: distinct(
      [...current.parsedFightUrls, ...historic.parsedFightUrls],
      (url) => url
    ),
    troubledRaidIds: {
      parses: [
        ...new Set([
          ...current.troubledRaidIds.parses,
          ...historic.troubledRaidIds.parses
        ])
      ],
      tierBests: [
        ...new Set([
          ...current.troubledRaidIds.tierBests,
          ...historic.troubledRaidIds.tierBests
        ])
      ]
    },
    ...(limitation ? { limitation } : {}),
    ...(current.parseLimitation || historic.parseLimitation
      ? { parseLimitation: current.parseLimitation ?? historic.parseLimitation }
      : {}),
    parseLimitations: [
      ...(current.parseLimitations ?? []),
      ...(historic.parseLimitations ?? [])
    ]
  };
}
import {
  EMPTY_SEARCH_RECHECK_MS,
  emptySearchKey,
  raiderIoVerifiedKills,
  storedKillReportCodes
} from "./verified-kills";
import {
  DEFAULT_TIER_SEARCH_REQUEST_CAP,
  tierSearchGuilds,
  tierSearchRequestCaps,
  tierSearchWindow,
  tierSearchZoneIds
} from "./tier-search";
import {
  createEvidencePhaseLedger,
  fullEvidencePhasePlan,
  type EvidencePhase
} from "./evidence-phase-ledger";
import {
  historicWorldRankForKill,
  raiderIoRankingRequest,
  rankingRequestKey
} from "./historic-world-rank";
import { settledTierZonesFrom } from "./settled-tier-zones";
import { createWarcraftLogsCollectionPlan } from "./warcraftlogs-collection-plan";
import {
  countRankingsLimitation,
  countThrownRankingsLookup,
  rankingsFailureCounts
} from "./rankings-failure-counts";

export type ApplicantEvidenceRun = Readonly<{
  id: string;
  key: CharacterKey;
  status: "queued" | "running" | "retrying" | "complete" | "partial" | "failed";
  createdAt: Date;
  wclClientIdEncrypted: string | null;
  wclClientSecretEncrypted: string | null;
  accountCredentialOwnerId?: string | null;
  accountCredentialVersion?: number | null;
  /** Reserved with a visitor's or an account's key, which may be gone by now. */
  reservedWithVisitorKey?: boolean;
  className?: string | null;
  /**
   * What the run was reserved to do. A `tier_search` run is a targeted
   * collection of `tierSearchRaidId` alone (#435, #450): its guild attendance
   * and ranked kills, with their parses, and no history scan or other
   * provider. Absent is `full`.
   */
  mode?: "full" | "tier_search";
  /** Why the run was queued (#708). Absent is `unknown`. */
  origin?: EvidenceRunOrigin;
  tierSearchRaidId?: string | null;
}>;

export type { EvidenceLimitationCode };

export type ApplicantEvidenceStore = {
  rosterProfileResolutions?: RosterProfileResolutionRepository;
  find(runId: string): Promise<ApplicantEvidenceRun | null>;
  claim(runId: string, attempt: number): Promise<ApplicantEvidenceRun | null>;
  seedPhases?(
    runId: string,
    phases: readonly { id: string; ordinal: number }[]
  ): Promise<void>;
  recordPhaseTransitions?(
    runId: string,
    phases: readonly Omit<EvidenceRunPhase, "ordinal">[]
  ): Promise<void>;
  listPhases?(runId: string): Promise<readonly EvidenceRunPhase[]>;
  publish(
    runId: string,
    result: Readonly<{
      state: "complete" | "partial";
      historicAliasProgress?: Exclude<
        StagedEvidenceCollection["historicAliasProgress"],
        undefined
      >;
      limitationCode: EvidenceLimitationCode | null;
      parseLimitationCode: EvidenceLimitationCode | null;
      retryAfterAt?: Date | null;
      kills: readonly CharacterMythicKillInput[];
      wipes: readonly CharacterMythicWipeInput[];
      tierBests: readonly CharacterTierBestParseInput[];
      cuttingEdges?: readonly CharacterCuttingEdgeInput[];
      raiderIoFirstKills?: RaiderIoFirstKillsPublication;
      /**
       * Fight URLs this run asked about and got an answer for. Named here
       * rather than left to structural typing so an implementation cannot
       * quietly drop it: unrecorded, a fight answered with no ranking is
       * re-requested on every later run (#297).
       */
      parsedFightUrls?: readonly string[];
      completedAt: Date;
    }>
  ): Promise<void>;
  fail(runId: string, code: EvidenceLimitationCode): Promise<void>;
  /**
   * Records why a still-active run collected nothing. A refusal publishes
   * nothing, so this is the only way the reason reaches a reader.
   */
  recordLimitation(runId: string, code: EvidenceLimitationCode): Promise<void>;
  /**
   * Records what this attempt spent and the configuration it spent it under,
   * so the points budget can be re-derived by query rather than by grepping
   * deployment logs (#342).
   */
  recordRunCost(cost: EvidenceRunCost): Promise<void>;
  /**
   * Opens this attempt's cost row before it collects, so one cancelled by a
   * deploy still leaves a row (#890). `recordRunCost` replaces it.
   */
  openRunCost(opening: EvidenceRunCostOpening): Promise<void>;
  /**
   * Verified kills whose night an attendance search covered to the end and
   * found empty since `searchedSince` (#434). Optional: a store without it
   * searches every verified kill, which is only slower.
   */
  emptyAttendanceSearches?(
    key: CharacterKey,
    searchedSince: Date
  ): Promise<readonly EmptyAttendanceSearch[]>;
  recordEmptyAttendanceSearches?(
    key: CharacterKey,
    searches: readonly EmptyAttendanceSearch[],
    at: Date
  ): Promise<void>;
  /**
   * Holds a finished collection between the scan that paid for it and the
   * publication that stores it, so a retry republishes rather than re-collects.
   */
  stageCollection(
    runId: string,
    payload: StagedEvidenceCollection
  ): Promise<void>;
  /** The stage this run already holds, if a previous attempt left one. */
  stagedCollection(runId: string): Promise<StagedEvidenceCollection | null>;
  /** Former names explicitly linked to this character by a reviewer. */
  historicAliases?(key: CharacterKey): Promise<readonly CharacterKey[]>;
  /** Whether `historicAliases` leaves one out for an active suppression. */
  withholdsHistoricAlias?(key: CharacterKey): Promise<boolean>;
  /**
   * Remembers the stable Warcraft Logs character ID the run's key resolved to.
   * Optional so a store without it still collects, reading by name.
   */
  recordWarcraftLogsCharacterId?(
    key: CharacterKey,
    characterId: number,
    at: Date
  ): Promise<void>;
  /**
   * Fight URLs whose parses are already stored for this character, so a
   * budget-limited run spends its requests on what is still missing rather
   * than redoing the same reports on every run.
   */
  hydratedFightUrls(
    key: CharacterKey,
    settledBefore: Date
  ): Promise<readonly string[]>;
  /**
   * The tiers this character is finished with, so the run spends no request on
   * them, and the means to record the ones it has just finished with.
   */
  /**
   * Where and when this character's stored kills and wipes happened, which is
   * what turns a terminal raid id into a date the report scan can stop at.
   */
  storedEvidenceTiers(
    key: CharacterKey,
    tierSearchRaidId?: string
  ): Promise<StoredEvidenceTiers>;
  terminalTiers(key: CharacterKey): Promise<readonly TerminalTier[]>;
  markTerminalTiers(
    key: CharacterKey,
    tiers: readonly TerminalTier[],
    at: Date
  ): Promise<void>;
  /**
   * When each zone's tier bests were last collected, as `[raidId, completedAt]`
   * pairs, so a zone with nothing left to fetch neither spends a request nor
   * counts towards the run's zone budget.
   */
  collectedTierZones(
    key: CharacterKey
  ): Promise<readonly (readonly [string, string])[]>;
  /** The first kills of the character's newest publication (#732). */
  storedRaiderIoFirstKills?(
    key: CharacterKey
  ): Promise<readonly CharacterRaiderIoFirstKillInput[]>;
  /** The stored answers among these logged-encounter ids. */
  raiderIoLoggedEncounters?(
    ids: readonly number[]
  ): Promise<StoredRaiderIoLoggedEncounterAnswers>;
  /** Stores a run's logged-encounter answers, outside the snapshot transaction. */
  saveRaiderIoLoggedEncounters?(
    answers: RaiderIoLoggedEncounterAnswers,
    readAt: Date
  ): Promise<void>;
  /** Settled Raider.IO tiers read at the current version since `since`. */
  raiderIoTierReads?(
    key: CharacterKey,
    since: Date
  ): Promise<readonly number[]>;
  /** Marks settled Raider.IO tiers read, after a clean, complete publish. */
  markRaiderIoTierReads?(
    key: CharacterKey,
    ordinals: readonly number[],
    at: Date
  ): Promise<void>;
};

/**
 * Announces an evidence run to whoever is watching. Evidence runs spend the
 * Warcraft Logs allowance, so a run that starts, stalls or drains it should be
 * visible without anyone deliberately querying for it.
 *
 * Both calls carry only what `evidence_job` already records: run identity, the
 * canonical (public) character key, the attempt and the outcome. Never the
 * run's credentials, an owner id or a correlation id.
 *
 * Delivery is the implementation's problem and is best effort. The handler
 * treats either call throwing as a non-event.
 */
export type EvidenceRunNotifier = {
  started(run: {
    runId: string;
    region: string;
    realm: string;
    name: string;
    attempt: number;
  }): Promise<void> | void;
  finished(run: {
    runId: string;
    region: string;
    realm: string;
    name: string;
    attempt: number;
    outcome: string;
    limitationCode: string | null;
    parseLimitationCode: string | null;
    pointsSpent: number | null;
    /** Whether this attempt earned another one, and why. */
    retryDecision?: string;
    retryReason?: string | null;
  }): Promise<void> | void;
};

export type ApplicantEvidenceJobHandlerOptions = Readonly<{
  isSuppressed?: (key: CharacterKey) => Promise<boolean>;
  evidence: ApplicantEvidenceStore;
  warcraftLogs: Pick<
    WarcraftLogsGateway,
    "getFirstKillReports" | "getRateLimit"
  > &
    Partial<
      Pick<WarcraftLogsGateway, "resolveCharacter" | "getRateLimitWithIdentity">
    >;
  blizzard?: Pick<BlizzardGateway, "getCompletedAchievements">;
  raiderio?: Pick<RaiderIoGateway, "getMythicBossRankings"> &
    Partial<
      Pick<
        RaiderIoGateway,
        | "getHistoricMythicKills"
        | "getLoggedEncounter"
        | "getCharacter"
        | "resolveRosterProfile"
      >
    >;
  createWarcraftLogsGateway?: (credentials: {
    clientId: string;
    clientSecret: string;
  }) => Pick<WarcraftLogsGateway, "getFirstKillReports" | "getRateLimit"> &
    Partial<
      Pick<WarcraftLogsGateway, "resolveCharacter" | "getRateLimitWithIdentity">
    >;
  decryptionKey?: Buffer;
  resolveAccountWarcraftLogs?: (
    accountId: string,
    credentialVersion: number
  ) => Promise<{
    values: { clientId: string; clientSecret: string };
    version: number;
  } | null>;
  requestCap: number;
  parseRequestCap: number;
  /**
   * The most requests a tier search may make. It is carved out of the scan
   * cap, never added to it, so it cannot move the run's points budget.
   */
  tierSearchRequestCap?: number;
  /**
   * How long a run that exhausted one of its own request budgets waits before
   * it is collectable again. A capped run records that work is outstanding,
   * and `retry_after_at` is the one signal that makes `reserve` hand it back:
   * with no retry the run stays fresh for the full 24 hours and the character
   * settles permanently short of the data it knows it did not fetch.
   */
  capRetryMs: number;
  /**
   * How long a run stopped by something outside itself -- an unreachable
   * upstream, or throttling that carried no `Retry-After` -- waits before it
   * is collectable again. Applied only where upstream supplied no hint of its
   * own; see `limitation-retry-policy` for which codes get one and which are left
   * alone.
   */
  transientRetryMs: number;
  /**
   * How many Warcraft Logs points must remain unspent this hour before a run
   * may start. The gateway reports the allowance; this is the policy applied
   * to it.
   */
  pointsReserve: number;
  /**
   * How long after a kill its rankings are taken to have settled. A kill
   * younger than this is re-read rather than frozen, and its tier cannot go
   * terminal.
   *
   * The default of seven days is a guess, like `EVIDENCE_POINTS_RESERVE`. Two
   * attempts to measure the settling period retrospectively failed, so the
   * observation times now stored alongside each percentile are what should
   * eventually replace it.
   */
  killSettleMs: number;
  /**
   * Points above which a failed attempt is not retried, whatever kind of fault
   * it was. A retry that repeats a 2,500-point collection is not comparable to
   * one that repeats a cheap request, and #292 paid for five of the former.
   * 0 switches the veto off.
   */
  retryCostCeiling: number;
  /**
   * How long a run that stopped on a fault waits before a reader may reserve
   * another. `failed` is invisible to `reserve` -- neither active nor
   * completed -- so a run that stops without this is re-reserved by the very
   * next page read, and a retry storm becomes a reservation storm.
   */
  failureCooldownMs: number;
  now?: () => Date;
  logger?: StructuredLogger;
  evidenceRunNotifier?: EvidenceRunNotifier;
  monotonic?: () => number;
}>;

/**
 * Either a plain run id (existing callers) or a job payload carrying the
 * correlation id and enqueue time forwarded from the queue.
 */
export type ApplicantEvidenceJobInput =
  | string
  | Readonly<{
      runId: string;
      correlationId?: string | undefined;
      enqueuedAt?: string | undefined;
      /**
       * `light` reads only the most recent page of reports. A manual refresh
       * inside its cooldown uses it to look for a new raid night without
       * spending a whole history's worth of requests.
       */
      mode?: "full" | "light";
    }>;

function toCharacterMythicKillInput(
  kill: WarcraftLogsFirstKillEvidence
): CharacterMythicKillInput {
  return {
    raidId: kill.raidId,
    raidName: kill.raidName,
    bossId: kill.bossId,
    bossName: kill.bossName,
    journalBossId: kill.journalBossId,
    bossOrder: kill.bossOrder,
    killedAt: kill.killedAt,
    reportUrl: kill.reportUrl,
    fightUrl: kill.fightUrl,
    guild: kill.guild,
    ...(kill.uploader === undefined ? {} : { uploader: kill.uploader }),
    performance: kill.performance
  };
}

const MAX_RAIDER_IO_RANKING_REQUESTS_PER_RUN = 50;
/** Checked nulls can resolve later, without paying again on every full run. */
const HISTORIC_NULL_RANK_RECHECK_MS = 7 * 24 * 60 * 60_000;
const RAIDER_IO_RANKING_CONCURRENCY = 4;

/**
 * Log-field prefix per class of upstream Warcraft Logs request. A closed map
 * authored in source rather than a name derived from the query type, so every
 * field on the `evidence_job` record is greppable from the field name alone.
 */
const REQUEST_COUNTER_PREFIX: Readonly<Record<WarcraftLogsQueryType, string>> =
  {
    history_scan: "warcraftLogsHistoryScan",
    history_actors: "warcraftLogsHistoryActors",
    character_guilds: "warcraftLogsCharacterGuilds",
    guild_attendance: "warcraftLogsGuildAttendance",
    guild_reports: "warcraftLogsGuildReports",
    report_hydration: "warcraftLogsReportHydration",
    zone_rankings: "warcraftLogsZoneRankings",
    fight_parses: "warcraftLogsFightParses",
    ranking_identities: "warcraftLogsRankingIdentities"
  };

/**
 * The durable phase each class of request belongs to. A closed map rather than
 * a chain of comparisons, so a new class cannot fall through into some other
 * phase: `ReportActors` did, and flipped a scanning run to ranking identities
 * after every page (#712). Attendance recovery and the history page's actors
 * are part of the history phase: they read for the same kills, under the same
 * request cap.
 */
const PHASE_FOR_QUERY: Readonly<
  Record<WarcraftLogsQueryType, EvidencePhase["id"]>
> = {
  history_scan: "warcraft_logs_history",
  history_actors: "warcraft_logs_history",
  character_guilds: "warcraft_logs_history",
  guild_attendance: "warcraft_logs_history",
  guild_reports: "warcraft_logs_history",
  report_hydration: "warcraft_logs_history",
  zone_rankings: "warcraft_logs_tier_bests",
  fight_parses: "warcraft_logs_fight_parses",
  ranking_identities: "warcraft_logs_ranking_identities"
};

/**
 * Counts and times one upstream Warcraft Logs request against its query kind.
 * `warcraftLogsMs` times the gateway call, which is many requests; these say
 * which of them the time went on. The slowest is named by its query kind, a
 * closed set authored in source, so no request argument reaches the record.
 */
function observeRequest(
  scope: MeasurementScope,
  event: WarcraftLogsRequestEvent
): void {
  const prefix = REQUEST_COUNTER_PREFIX[event.query];
  scope.increment(`${prefix}Requests`);
  scope.observe(`${prefix}Ms`, event.durationMs);
  scope.observeSlowest("warcraftLogsMaxRequest", event.durationMs, event.query);
}

// The queue's own ceiling. `requestedRetryDelaySeconds` rejects anything above
// `retryDelayMax` and the job then falls back to `retryDelay: 1` with backoff,
// retrying almost immediately into another refusal. `pointsResetIn` reaches
// 3600, so a long reset costs one extra attempt; by the second refusal the
// reset is necessarily within this window.
const MAXIMUM_REFUSAL_RETRY_SECONDS = 1_800;

type PointsBudgetRefusal = Error & {
  readonly retryable: true;
  readonly retryAfterMs: number;
  readonly code: "points_budget_low";
};

function pointsBudgetRefusal(resetInSeconds: number): PointsBudgetRefusal {
  // Whole seconds, at least 1 and at most 1800: outside that range
  // `requestedRetryDelaySeconds` returns null and the delay is discarded.
  const delaySeconds = Math.min(
    Math.max(Math.ceil(resetInSeconds), 1),
    MAXIMUM_REFUSAL_RETRY_SECONDS
  );
  return Object.assign(new Error("evidence_points_budget_low"), {
    retryable: true as const,
    retryAfterMs: delaySeconds * 1_000,
    code: "points_budget_low" as const
  });
}

/**
 * The final attempt asks for no retry: there is none left to schedule, and a
 * retryable error would send the queue to `updateActiveRetryDelay`, whose
 * `AND state = 'active'` matches no row once the job is failing. That throws,
 * replacing this refusal and losing the cause from the logs.
 */
function terminalPointsBudgetRefusal(): Error & {
  readonly code: "points_budget_low";
} {
  return Object.assign(new Error("evidence_points_budget_low"), {
    code: "points_budget_low" as const
  });
}

function isPointsBudgetRefusal(error: unknown): error is PointsBudgetRefusal {
  return (
    error instanceof Error &&
    (error as Partial<PointsBudgetRefusal>).code === "points_budget_low"
  );
}

function storedKillForParse(
  kill: NonNullable<StoredEvidenceTiers["parseOnlyKills"]>[number],
  region: CharacterKey["region"]
): WarcraftLogsFirstKillEvidence | null {
  const reportCode = /\/reports\/([^/?#]+)/i.exec(kill.reportUrl)?.[1];
  const fightId = /[#?&]fight=(\d+)/i.exec(kill.fightUrl)?.[1];
  if (!reportCode || !fightId) return null;
  return {
    raidId: kill.raidId,
    raidName: kill.raidName,
    bossId: kill.bossId,
    bossName: kill.bossName,
    journalBossId: kill.journalBossId,
    bossOrder: kill.bossOrder,
    killedAt: kill.killedAt,
    reportCode,
    fightId: Number(fightId),
    // character_mythic_kills contains Mythic-only evidence, so the gateway's
    // Mythic difficulty constant is the only difficulty value available here.
    difficulty: MYTHIC_DIFFICULTY,
    performance: kill.performance,
    reportUrl: kill.reportUrl,
    fightUrl: kill.fightUrl,
    guild: kill.guild ? { ...kill.guild, region } : null,
    uploader: kill.uploader ?? null
  };
}

const KILL_SCAN_FRESHNESS_MS = 24 * 60 * 60 * 1000;

/**
 * Collects one character's complete public Warcraft Logs history outside the
 * web request deadline. Only normalized gateway facts are handed to storage.
 */
type PhaseLedger = ReturnType<typeof createEvidencePhaseLedger>;

/** Progress is observational; its storage failure cannot change collection. */
function bestEffortPhaseLedger(
  ledger: PhaseLedger,
  onFailure: () => void
): PhaseLedger {
  // The evidence publication remains the source of truth for the run.
  const attempt = (work: () => Promise<void>) =>
    bestEffort(work, (error) => {
      // A refused move is not counted (#872): no write was lost. The ledger
      // refuses one whenever a retry or a former name's scan returns to a
      // phase already skipped, cancelled or failed. A failed write is counted
      // each time, and the next call carries what it held (#1026).
      const refused =
        error instanceof Error &&
        error.message === "evidence_phase_transition_invalid";
      if (!refused) onFailure();
    });
  return {
    seed: () => attempt(() => ledger.seed()),
    transition: (...args) => attempt(() => ledger.transition(...args)),
    transitionAll: (moves) => attempt(() => ledger.transitionAll(moves)),
    unknownStop: () => attempt(() => ledger.unknownStop()),
    cancelActive: () => attempt(() => ledger.cancelActive()),
    failActive: (...args) => attempt(() => ledger.failActive(...args)),
    skipPending: () => attempt(() => ledger.skipPending()),
    skipPendingBefore: (...args) =>
      attempt(() => ledger.skipPendingBefore(...args))
  };
}

type EvidenceJobOutcome =
  | "unknown"
  | "not_claimed"
  | "suppressed"
  | "republished"
  | "points_budget_low"
  | "limitation"
  | "partial"
  | "complete"
  | "cancelled"
  | "unexpected_error";

/**
 * The `evidence_job` log line, and the source of the cost row and the finished
 * announcement. Every field is listed here, so nothing unlisted -- a
 * credential, a character name, an upstream payload -- can be added to it
 * without the compiler objecting.
 */
type EvidenceJobRecord = {
  event: "evidence_job";
  runId: string;
  correlationId: string | null;
  /** Since the job was first queued: earlier attempts and delays included. */
  queueWaitMs: number | null;
  /** Since this attempt was ready to run: neither of those (#889). */
  slotWaitMs: number | null;
  attempt: number;
  /**
   * Why the run was queued, read off the claimed run. Null until the claim,
   * so an attempt that never owned the run does not guess.
   */
  origin: EvidenceRunOrigin | null;
  outcome: EvidenceJobOutcome;
  limitationCode: string | null;
  parseLimitationCode: string | null;
  /**
   * Why the Raider.IO logged-encounter phase fell short, which alone can make
   * a run partial (#891). Null when it did not, or never ran.
   */
  raiderIoLimitationCode: EvidenceRaiderIoLimitationCode | null;
  killCount: number;
  raiderIoHistoricOutcome: string | null;
  verifiedKillsSearched: number | null;
  verifiedKillsSkippedEmpty: number | null;
  attendanceRecoveredKills: number | null;
  tierSearchRaidId: string | null;
  tierSearchOutcome: WarcraftLogsTierSearchOutcome["outcome"] | null;
  tierSearchRecoveredKills: number | null;
  tierSearchRecoveredWipes: number | null;
  terminalTierCount: number;
  requestCapUsed: number;
  parseRequestCapUsed: number;
  pointsLimitPerHour: number | null;
  pointsRemainingBefore: number | null;
  /**
   * The opening reading's countdown to the hourly reset. A run whose elapsed
   * time reaches it has no spend reading (#888), and this is what lets a
   * query tell that null from an allowance that could not be read.
   */
  pointsResetInSecondsBefore: number | null;
  pointsSpentByRun: number | null;
  pointsRemainingAfter: number | null;
  errorName: string | null;
  errorCode: string | null;
  retryDecision: EvidenceRetryDecision["action"] | null;
  retryReason: EvidenceRetryDecision["reason"] | null;
  stopDisposition: "published" | "failed" | null;
  limitationQuery: WarcraftLogsQueryType | null;
  durationMs: number;
} & BestEffortFailureFields;

/** How long an attempt waits for its opening cost row to be written (#890). */
export const COST_OPENING_WAIT_MS = 1_000;

/**
 * What one attempt has learned about itself so far. The phases of `execute`
 * each read and advance it, and the `catch` and `finally` read it to decide
 * how the attempt ends and what it cost.
 */
type AttemptState = {
  readonly job: Exclude<ApplicantEvidenceJobInput, string>;
  readonly context: DiscoveryWorkContext;
  readonly scope: MeasurementScope;
  /** The store wrapped in the attempt's measurement scope. */
  readonly evidence: ApplicantEvidenceStore;
  readonly record: EvidenceJobRecord;
  /** The attempt's clock, the same one its duration is measured on. */
  readonly monotonic: () => number;
  /**
   * When the opening allowance read was sent, so the closing read can tell
   * whether the hourly window may have reset in between (#888).
   */
  openingReadAt?: number;
  /**
   * Set once the run is claimed, and the sole gate on announcing: a run this
   * execution never owned is neither started nor finished.
   */
  announced?: CharacterKey;
  /** Which run this attempt owns, so the catch has something to publish onto. */
  claimedRunId?: string;
  /**
   * The tier this run was reserved to search, read off the run itself so a
   * re-claimed attempt is still a search. Undefined on every other run.
   */
  tierSearchRaidId?: string | undefined;
  tierSearchResult?: WarcraftLogsTierSearchOutcome;
  tierSearchStarved: boolean;
  /**
   * Whether the attempt reached the `raiderio_rankings` phase, so its
   * failure counts are a measurement rather than null (#892).
   */
  rankingsCounted: boolean;
  /** Whether the attempt got as far as spending the allowance. */
  collectionBegan: boolean;
  /**
   * Whose allowance this attempt spent. Read by the cost row as well as by the
   * budget, so it outlives the phase that decides it.
   */
  credentials: EvidenceRunCostCredentials;
  /** How to find out what the attempt spent, once there is a gateway to ask. */
  sampleSpend?: () => Promise<void>;
};

/** How much of the allowance a run may spend, and on what. */
type CapPlan = Readonly<{
  parseOnlyResume: boolean;
  targeted: boolean;
  tierWindow: ReturnType<typeof tierSearchWindow> | null;
  tierCaps: ReturnType<typeof tierSearchRequestCaps> | null;
  requestCap: number;
  parseRequestCap: number;
  tierSearchAsked: boolean;
  /**
   * The guild attendance a tier search reads, and what it may spend reading
   * it. Null when the run asks for none.
   */
  attendanceSearch: Readonly<{
    window: NonNullable<ReturnType<typeof tierSearchWindow>>;
    requestCap: number;
  }> | null;
  continuationRankedCap: number;
}>;

export function createApplicantEvidenceJobHandler(
  options: ApplicantEvidenceJobHandlerOptions
) {
  const now = options.now ?? (() => new Date());

  /**
   * How long this limitation should defer the character, or `null` for one
   * that waiting cannot help. An upstream `Retry-After` always wins: upstream
   * knows better than a configured default when upstream will be ready.
   */
  function retryDelayMs(
    limitation: Parameters<typeof limitationRetryDelayMs>[0] | undefined
  ): number | null {
    return limitation ? limitationRetryDelayMs(limitation, options) : null;
  }

  function newRecord(
    job: AttemptState["job"],
    { attempt, slotWaitMs }: DiscoveryWorkContext
  ): EvidenceJobRecord {
    return {
      event: "evidence_job",
      runId: job.runId,
      correlationId: job.correlationId ?? null,
      queueWaitMs: queueWaitMs(job.enqueuedAt, now()),
      slotWaitMs: slotWaitMs ?? null,
      attempt,
      origin: null,
      outcome: "unknown",
      limitationCode: null,
      parseLimitationCode: null,
      raiderIoLimitationCode: null,
      killCount: 0,
      raiderIoHistoricOutcome: null,
      verifiedKillsSearched: null,
      verifiedKillsSkippedEmpty: null,
      attendanceRecoveredKills: null,
      // Null on a run that searched no tier, like every recovery field.
      tierSearchRaidId: null,
      tierSearchOutcome: null,
      tierSearchRecoveredKills: null,
      tierSearchRecoveredWipes: null,
      terminalTierCount: 0,
      // Overwritten with the effective cap once the allowance is read; this
      // is the value for a run that never got that far.
      requestCapUsed: options.requestCap,
      // Unlike the scan cap, this one does not scale with the reported
      // allowance, so configured and effective are the same number. It is
      // recorded anyway: it is the other half of what the run was given, and
      // the half whose divergence between code and Railway caused #295.
      parseRequestCapUsed: options.parseRequestCap,
      pointsLimitPerHour: null,
      pointsRemainingBefore: null,
      pointsResetInSecondsBefore: null,
      pointsSpentByRun: null,
      pointsRemainingAfter: null,
      // Present on every record so the shape does not change with the
      // outcome, and filled from whatever `execute` catches.
      errorName: null,
      errorCode: null,
      // Whether this attempt earned another one, and why. A closed
      // enumeration authored in source, like every other field here.
      retryDecision: null,
      retryReason: null,
      // How a stopped attempt left the run: published as partial, or failed
      // because the publication was itself what broke. `outcome` keeps
      // naming the fault, so neither answer displaces the other.
      stopDisposition: null,
      limitationQuery: null,
      durationMs: 0,
      // This attempt's own, so a retry starts from zero (#872).
      ...noBestEffortFailures()
    };
  }

  /**
   * A previous attempt already paid for this collection upstream and failed
   * on the way to storage. Republishing it is the whole point of the stage, so
   * it happens before the admission gate: it spends nothing, and refusing it
   * for a low allowance would throw away work already bought.
   *
   * Returns whether there was a stage to republish.
   */
  async function republishStaged(
    state: AttemptState,
    run: ApplicantEvidenceRun
  ): Promise<boolean> {
    const { evidence, record } = state;
    const staged = await evidence.stagedCollection(run.id);
    if (!staged) return false;
    record.outcome = "republished";
    record.limitationCode = staged.limitationCode;
    record.parseLimitationCode = staged.parseLimitationCode;
    record.raiderIoLimitationCode =
      staged.raiderIoFirstKills?.limitationCode ?? null;
    record.limitationQuery = staged.limitationQuery ?? null;
    record.killCount = staged.kills.length;
    await state.scope.time("publish", () =>
      evidence.publish(run.id, fromStagedCollection(staged))
    );
    // Marked here too, and for the same reason the collect path marks: a
    // republication that stored evidence and settled nothing left the
    // character re-paying for zones and scan pages the original run had
    // already earned the right to stop re-querying. Timed from the stage's
    // own `completedAt`, which is the instant the run that collected it would
    // have used.
    const stagedMarks = terminalTiersFromStage(staged, options.killSettleMs);
    record.terminalTierCount = stagedMarks.length;
    if (stagedMarks.length > 0) {
      await evidence.markTerminalTiers(
        run.key,
        stagedMarks,
        new Date(staged.completedAt)
      );
    }
    return true;
  }

  /**
   * The run's own Warcraft Logs credentials when the enqueuing visitor, or
   * their account, supplied them, the worker's shared gateway otherwise. The
   * decrypted values are used to build the gateway and never leave this
   * function: nothing derived from them reaches the record.
   *
   * Also records on `state` whose allowance the run spends, before anything
   * is decrypted, so an attempt whose credentials fail to decrypt is still
   * costed as a visitor's. The scan share differs by this and not by how big
   * the allowance turns out to be.
   *
   * A run reserved with a key that is no longer here still collects, on the
   * service's allowance, and is recorded as having fallen back (#856).
   */
  async function gatewayFor(
    state: AttemptState,
    run: ApplicantEvidenceRun
  ): Promise<ApplicantEvidenceJobHandlerOptions["warcraftLogs"]> {
    const create = options.createWarcraftLogsGateway;
    const accountCredential =
      run.accountCredentialOwnerId &&
      run.accountCredentialVersion !== null &&
      run.accountCredentialVersion !== undefined
        ? await options.resolveAccountWarcraftLogs?.(
            run.accountCredentialOwnerId,
            run.accountCredentialVersion
          )
        : null;
    const currentAccountCredential =
      accountCredential &&
      accountCredential.version === run.accountCredentialVersion
        ? accountCredential.values
        : null;
    if (currentAccountCredential) {
      state.credentials = "visitor";
      return create ? create(currentAccountCredential) : options.warcraftLogs;
    }
    if (
      run.wclClientIdEncrypted &&
      run.wclClientSecretEncrypted &&
      create &&
      options.decryptionKey
    ) {
      state.credentials = "visitor";
      return create({
        clientId: decryptCredential(
          run.wclClientIdEncrypted,
          options.decryptionKey
        ),
        clientSecret: decryptCredential(
          run.wclClientSecretEncrypted,
          options.decryptionKey
        )
      });
    }
    // The key's own remains are read as well as the marker, for a run reserved
    // before the marker existed. A version outlives its deleted account.
    const reservedWithKey =
      run.reservedWithVisitorKey === true ||
      Boolean(run.wclClientIdEncrypted) ||
      (run.accountCredentialVersion ?? null) !== null;
    if (reservedWithKey) state.credentials = "service_fallback";
    return options.warcraftLogs;
  }

  /**
   * Reads the allowance the run's gateway reports and refuses the run when too
   * little of it is left, by throwing. Returns the opening reading, or `null`
   * when it could not be read, and the run's Warcraft Logs identity when the
   * same request answered it: the two cost one point together, and a point
   * each apart (#712). `undefined` leaves the run to resolve it itself.
   *
   * Read from the run's gateway, not `options.warcraftLogs`: a run carrying a
   * visitor's own credentials spends *their* allowance, and the worker's
   * shared allowance says nothing about it.
   *
   * A limitation here does not refuse the run. We are no worse off than
   * before this gate existed, and a gate that fails closed on its own
   * transport errors could stop all collection permanently.
   */
  async function admitOrRefuse(
    state: AttemptState,
    run: ApplicantEvidenceRun,
    gateway: ApplicantEvidenceJobHandlerOptions["warcraftLogs"]
  ): Promise<
    Readonly<{
      openingBudget: WarcraftLogsRateLimit | null;
      identity: WarcraftLogsIdentityResult | undefined;
    }>
  > {
    const { context, evidence, record } = state;
    // Before the request, not after: the countdown is relative to when
    // upstream answered, and an earlier start only overstates the elapsed
    // time, which errs towards an unmeasured row rather than a corrupt one.
    state.openingReadAt = state.monotonic();
    const { budgetBefore, identity } = await state.scope.time(
      "warcraftLogsAllowance",
      async () => {
        const combined = gateway.getRateLimitWithIdentity
          ? await gateway.getRateLimitWithIdentity(run.key, context.signal)
          : undefined;
        return {
          budgetBefore:
            combined?.rateLimit ?? (await gateway.getRateLimit(context.signal)),
          identity: combined?.identity ?? undefined
        };
      }
    );
    if (budgetBefore.kind !== "rate_limit") {
      return { openingBudget: null, identity };
    }
    record.pointsLimitPerHour = budgetBefore.limitPerHour;
    record.pointsRemainingBefore = remainingPoints(budgetBefore);
    record.pointsResetInSecondsBefore = budgetBefore.pointsResetInSeconds;
    if (!belowReserve(budgetBefore, options.pointsReserve)) {
      return { openingBudget: budgetBefore, identity };
    }
    // The run stays claimed and nothing is published. Leaving it unclaimed
    // instead would be a bug: `reserve` counts ('queued','running','retrying')
    // as active, so the character would join a run that is never processed
    // and never collect again. Publishing instead risks the destructive merge
    // of #250.
    record.outcome = "points_budget_low";
    record.limitationCode = "points_budget_low";
    // Nothing is published, so the run row is the only place a reader can
    // learn why the dossier is waiting rather than collecting.
    await evidence.recordLimitation(run.id, "points_budget_low");
    if (context.attempt >= context.maxAttempts) {
      // The queue is about to give up, and a run abandoned in `running` is
      // never collected again: `reserve` counts ('queued','running',
      // 'retrying') as active with no staleness cutoff, so it would block
      // every later reservation for this character. `failed` is in neither
      // that set nor `loadCompletedEvidence`'s ('complete','partial'), so the
      // character falls back to its previous evidence and a later read
      // reserves a fresh run.
      await evidence.fail(run.id, "points_budget_low");
      throw terminalPointsBudgetRefusal();
    }
    throw pointsBudgetRefusal(budgetBefore.pointsResetInSeconds);
  }

  /**
   * Sampled by the success path and by the catch alike: what a failed attempt
   * cost is exactly what decides whether another one is affordable (#292).
   * Never at the cost of the collection it measures -- a failure to measure
   * leaves the record null, which is what happened.
   */
  function spendSampler(
    state: AttemptState,
    gateway: ApplicantEvidenceJobHandlerOptions["warcraftLogs"],
    openingBudget: WarcraftLogsRateLimit | null
  ): () => Promise<void> {
    const { context, record } = state;
    const failed = () =>
      countBestEffortFailure(record, "closing_allowance", context.signal);
    return () =>
      bestEffort(async () => {
        const budgetAfter = await state.scope.time(
          "warcraftLogsAllowance",
          () => gateway.getRateLimit(context.signal)
        );
        if (budgetAfter.kind === "rate_limit") {
          record.pointsRemainingAfter = remainingPoints(budgetAfter);
          if (openingBudget && state.openingReadAt !== undefined) {
            // Null, not the delta, once the hourly window may have reset:
            // the delta is then negative or understated (#888).
            record.pointsSpentByRun = pointsSpentWithinWindow(
              openingBudget,
              budgetAfter,
              state.monotonic() - state.openingReadAt
            );
          }
        }
      }, failed);
  }

  /**
   * Divides the allowance between the history scan, a tier search and fight
   * parses, and records what the run was actually given.
   */
  function planCaps(
    state: AttemptState,
    input: Readonly<{
      storedEvidence: StoredEvidenceTiers;
      historicAliasCount: number;
      openingBudget: WarcraftLogsRateLimit | null;
    }>
  ): CapPlan {
    const { job, record, tierSearchRaidId } = state;
    const { storedEvidence, openingBudget } = input;
    // A light refresh reads one page of reports. The gateway marks a
    // page-capped scan as a request-cap limitation, so the run publishes as
    // partial and the kills it did not revisit are preserved.
    // Scaled to the allowance the run's own credentials report, so a
    // visitor's account is not handed a page budget sized for the worker's.
    // A budget that could not be read falls back to the configured cap: the
    // admission gate is allowed to fail open, and this has to inherit that
    // rather than scale off a limit it never saw.
    const scanFresh =
      storedEvidence.lastCleanKillScanAt !== undefined &&
      now().getTime() - new Date(storedEvidence.lastCleanKillScanAt).getTime() <
        KILL_SCAN_FRESHNESS_MS;
    // Freshness alone is not evidence that this run is a parse resume. A
    // recent complete collection followed by a manual refresh still has to
    // look for new kills. The previous publication must also say that parses
    // were the only unfinished domain.
    // A tier search is never a parse resume: it parses only what it finds in
    // its own tier, and the ordinary run keeps its parse work.
    const parseOnlyResume =
      tierSearchRaidId === undefined &&
      input.historicAliasCount === 0 &&
      scanFresh &&
      storedEvidence.parseWorkOutstanding === true;
    const scanCap = parseOnlyResume
      ? 0
      : openingBudget
        ? evidenceRunBudget({
            limitPerHour: openingBudget.limitPerHour,
            // A fallback spends the service's allowance, so it is budgeted
            // as the service's own run.
            credentials: state.credentials === "visitor" ? "visitor" : "own",
            requestCap: options.requestCap,
            parseRequestCap: options.parseRequestCap,
            pointsReserve: options.pointsReserve
          }).scanPages
        : options.requestCap;
    // A tier search spends part of the scan cap rather than adding to it. A
    // raid with no catalogued window has no nights to search, so the run
    // publishes that and collects nothing.
    const tierWindow =
      tierSearchRaidId === undefined
        ? null
        : tierSearchWindow(tierSearchRaidId, now());
    const tierCaps = tierWindow
      ? tierSearchRequestCaps(
          scanCap,
          options.tierSearchRequestCap ?? DEFAULT_TIER_SEARCH_REQUEST_CAP
        )
      : null;
    // Preserve the existing attendance allowance. Ranked discovery draws a
    // bounded share from history, and all three still fit the scan cap.
    const rankedCap = tierCaps
      ? Math.min(tierCaps.history, Math.max(1, Math.floor(tierCaps.tier / 2)))
      : 0;
    // A tier search is targeted (#450): it reads no history at all, and what
    // the split sets aside for history goes unspent rather than to the
    // search, so the search's own caps are unchanged.
    const targeted = tierSearchRaidId !== undefined;
    const requestCap = targeted
      ? 0
      : job.mode === "light"
        ? 1
        : tierCaps
          ? tierCaps.history - rankedCap
          : scanCap;
    const tierSearchAsked =
      tierWindow !== null && tierCaps !== null && tierCaps.tier > 0;
    // A ranked cursor alone does not prove attendance finished. Skip its
    // costly guild pages only when a published run recorded completion.
    const tierSearchAttendanceAsked =
      tierSearchAsked &&
      !(
        storedEvidence.rankedBackfillCursor &&
        storedEvidence.tierSearchAttendanceComplete
      );
    const continuationRankedCap =
      rankedCap + (tierCaps && !tierSearchAttendanceAsked ? tierCaps.tier : 0);
    // Asked for, with a tier to search, and no budget to search it with.
    // Recorded as such rather than as a search that never ran.
    state.tierSearchStarved = tierWindow !== null && !tierSearchAsked;
    const parseRequestCap =
      parseOnlyResume && openingBudget
        ? parseOnlyRequestCap({
            limitPerHour: openingBudget.limitPerHour,
            pointsReserve: options.pointsReserve
          })
        : options.parseRequestCap;
    // What the run was actually given, not what was configured. The two were
    // the same field until #320, and every record for a day named a 500 that
    // a run may never have been allowed to reach.
    record.requestCapUsed = requestCap;
    record.parseRequestCapUsed = parseRequestCap;
    return {
      parseOnlyResume,
      targeted,
      tierWindow,
      tierCaps,
      requestCap,
      parseRequestCap,
      tierSearchAsked,
      attendanceSearch:
        tierSearchAttendanceAsked && tierWindow && tierCaps
          ? { window: tierWindow, requestCap: tierCaps.tier }
          : null,
      continuationRankedCap
    };
  }

  /**
   * Stopping means publishing what there is rather than abandoning the run:
   * `publish` carries a partial's previous kills, wipes and parses forward, so
   * this can only add. `retryAfterAt` is what keeps the next page read from
   * reserving straight over the top of it.
   */
  async function publishStopped(
    state: AttemptState,
    runId: string
  ): Promise<void> {
    const stopped: EvidencePublication = {
      state: "partial",
      limitationCode: "collection_failed",
      parseLimitationCode: null,
      parseLimitationCodesSeen: [],
      retryAfterAt: new Date(now().getTime() + options.failureCooldownMs),
      kills: [],
      wipes: [],
      tierBests: [],
      cuttingEdges: [],
      // Whatever this attempt read is lost with the error that stopped it:
      // the fights it answered are not in hand to be recorded, so they stay
      // eligible and the next attempt asks again.
      parsedFightUrls: [],
      completedAt: now()
    };
    try {
      await state.scope.time("publish", () =>
        state.evidence.publish(runId, stopped)
      );
      state.record.stopDisposition = "published";
    } catch {
      // Publication is itself what is broken -- #290's case, where the guard
      // threw before any query. The run still has to leave the active set, or
      // `reserve` counts it forever and the character never collects again.
      state.record.stopDisposition = "failed";
      await state.evidence.fail(runId, "collection_failed");
    }
  }

  /**
   * Opens the attempt's cost row before it collects anything (#890). An aborted
   * attempt records no cost, by design, so this is all that says it ran.
   *
   * Waited for no longer than `COST_OPENING_WAIT_MS`, and not past an abort: a
   * slow database must not hold up the collection or the shutdown. A write
   * left behind may still land, and never overwrites a recorded cost.
   */
  async function openCost(state: AttemptState, runId: string): Promise<void> {
    const { context, record, tierSearchRaidId } = state;
    const { signal } = context;
    if (signal.aborted) return;
    const failed = (error: unknown) =>
      logFailure(
        options.logger,
        { event: "evidence_run_cost_open_failed", runId: state.job.runId },
        error
      );
    let stopWaiting = () => {};
    const waitedEnough = new Promise<void>((resolve) => {
      const onAbort = () => resolve();
      const timer = setTimeout(() => {
        failed(new Error("evidence_run_cost_open_timed_out"));
        resolve();
      }, COST_OPENING_WAIT_MS);
      signal.addEventListener("abort", onAbort, { once: true });
      stopWaiting = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
    });
    // `bestEffort` never rejects, so the write left behind by the race cannot
    // surface as an unhandled rejection.
    const written = bestEffort(
      () =>
        options.evidence.openRunCost({
          runId,
          attempt: context.attempt,
          credentials: state.credentials,
          mode: tierSearchRaidId === undefined ? "full" : "tier_search",
          origin: record.origin ?? "unknown",
          tierSearchRaidId: tierSearchRaidId ?? null,
          pointsLimitPerHour: record.pointsLimitPerHour,
          pointsRemainingBefore: record.pointsRemainingBefore,
          pointsResetInSecondsBefore: record.pointsResetInSecondsBefore,
          requestCapUsed: record.requestCapUsed,
          parseRequestCapUsed: record.parseRequestCapUsed,
          queueWaitMs: record.queueWaitMs,
          slotWaitMs: record.slotWaitMs
        }),
      failed
    );
    await Promise.race([written, waitedEnough]);
    stopWaiting();
  }

  /**
   * Stores what this attempt spent and the configuration it spent it under,
   * so the points budget can be re-derived by query (#342).
   */
  async function recordCost(state: AttemptState, runId: string): Promise<void> {
    const { record, tierSearchRaidId, tierSearchResult } = state;
    const totals = state.scope.totals();
    const requests = (field: string) => {
      const value = totals[`${field}Requests`];
      return typeof value === "number" ? value : 0;
    };
    // Absent from the totals is a bucket never timed, which stays null rather
    // than reading as time the attempt did not spend.
    const measured = (field: string) => {
      const value = totals[field];
      return typeof value === "number" ? value : null;
    };
    await bestEffort(
      () =>
        // `options.evidence`, not the measured wrapper: the totals this would
        // add to have already been logged.
        options.evidence.recordRunCost({
          runId,
          attempt: state.context.attempt,
          outcome: record.outcome,
          credentials: state.credentials,
          limitationCode: record.limitationCode,
          parseLimitationCode: record.parseLimitationCode,
          raiderIoLimitationCode: record.raiderIoLimitationCode,
          limitationQuery: record.limitationQuery,
          // Carried across as they are, nulls included: a null is an
          // allowance that could not be read, and a zero is a run that spent
          // nothing. Collapsing the two would report a cost no run ever had.
          pointsSpent: record.pointsSpentByRun,
          pointsLimitPerHour: record.pointsLimitPerHour,
          pointsRemainingBefore: record.pointsRemainingBefore,
          pointsRemainingAfter: record.pointsRemainingAfter,
          pointsResetInSecondsBefore: record.pointsResetInSecondsBefore,
          requestCapUsed: record.requestCapUsed,
          parseRequestCapUsed: record.parseRequestCapUsed,
          mode: tierSearchRaidId === undefined ? "full" : "tier_search",
          origin: record.origin ?? "unknown",
          tierSearch:
            tierSearchRaidId === undefined
              ? null
              : {
                  raidId: tierSearchRaidId,
                  outcome:
                    tierSearchResult?.outcome ??
                    (state.tierSearchStarved ? "request_cap" : null),
                  requests:
                    tierSearchResult?.requests ??
                    (state.tierSearchStarved ? 0 : null),
                  guilds: tierSearchResult?.guildsSearched ?? null,
                  reportsHydrated: tierSearchResult?.reportsHydrated ?? null,
                  recoveredKills: tierSearchResult?.recoveredKills ?? null,
                  recoveredWipes: tierSearchResult?.recoveredWipes ?? null
                },
          requests: {
            historyScan: requests(REQUEST_COUNTER_PREFIX.history_scan),
            historyActors: requests(REQUEST_COUNTER_PREFIX.history_actors),
            characterGuilds: requests(REQUEST_COUNTER_PREFIX.character_guilds),
            guildAttendance: requests(REQUEST_COUNTER_PREFIX.guild_attendance),
            guildReports: requests(REQUEST_COUNTER_PREFIX.guild_reports),
            reportHydration: requests(REQUEST_COUNTER_PREFIX.report_hydration),
            zoneRankings: requests(REQUEST_COUNTER_PREFIX.zone_rankings),
            fightParses: requests(REQUEST_COUNTER_PREFIX.fight_parses),
            rankingIdentities: requests(
              REQUEST_COUNTER_PREFIX.ranking_identities
            ),
            // The other two upstreams, counted so their cost can be weighed
            // before any of it is retained (#298).
            raiderIoHistoric: requests("raiderIoHistoric"),
            raiderIoRankings: requests("raiderIoRankings"),
            raiderIoLoggedEncounters: requests("raiderIoLoggedEncounter"),
            blizzardAchievements: requests("blizzardAchievements")
          },
          // Null when the attempt never reached the rankings phase (no
          // Raider.IO client, a tier search, or an earlier failure); a zero
          // is an attempt whose lookups all answered, or that needed none.
          raiderIoRankingsFailures: state.rankingsCounted
            ? rankingsFailureCounts(totals)
            : null,
          recovery: {
            raiderIoOutcome: record.raiderIoHistoricOutcome,
            raiderIoMs:
              typeof totals.raiderIoHistoricKillsMs === "number"
                ? Math.round(totals.raiderIoHistoricKillsMs)
                : null,
            verifiedKillsSearched: record.verifiedKillsSearched,
            recoveredKills: record.attendanceRecoveredKills,
            verifiedKillsSkippedEmpty: record.verifiedKillsSkippedEmpty
          },
          // The same totals the log line carries, so historical latency
          // survives the log rotation (#502).
          timings: {
            durationMs: record.durationMs,
            queueWaitMs: record.queueWaitMs,
            slotWaitMs: record.slotWaitMs,
            warcraftLogsMs: measured("warcraftLogsMs"),
            warcraftLogsHistoricAliasMs: measured(
              "warcraftLogsHistoricAliasMs"
            ),
            // Each kind's own requests added together, so concurrent ones
            // can sum to more than the time they took (#887).
            warcraftLogsKindMs: {
              historyScan: measured(`${REQUEST_COUNTER_PREFIX.history_scan}Ms`),
              historyActors: measured(
                `${REQUEST_COUNTER_PREFIX.history_actors}Ms`
              ),
              characterGuilds: measured(
                `${REQUEST_COUNTER_PREFIX.character_guilds}Ms`
              ),
              guildAttendance: measured(
                `${REQUEST_COUNTER_PREFIX.guild_attendance}Ms`
              ),
              guildReports: measured(
                `${REQUEST_COUNTER_PREFIX.guild_reports}Ms`
              ),
              reportHydration: measured(
                `${REQUEST_COUNTER_PREFIX.report_hydration}Ms`
              ),
              zoneRankings: measured(
                `${REQUEST_COUNTER_PREFIX.zone_rankings}Ms`
              ),
              fightParses: measured(`${REQUEST_COUNTER_PREFIX.fight_parses}Ms`),
              rankingIdentities: measured(
                `${REQUEST_COUNTER_PREFIX.ranking_identities}Ms`
              )
            },
            warcraftLogsAllowanceMs: measured("warcraftLogsAllowanceMs"),
            raiderIoRankingsMs: measured("raiderIoRankingsMs"),
            raiderIoLoggedEncountersMs: measured("raiderIoLoggedEncountersMs"),
            blizzardMs: measured("blizzardMs"),
            publishMs: measured("publishMs"),
            dbMs: measured("dbMs"),
            dbMaxCallMs: measured("dbMaxCallMs"),
            dbMaxCallName:
              typeof totals.dbMaxCallName === "string"
                ? totals.dbMaxCallName
                : null
          }
        }),
      // A measurement that could not be stored is not a run that failed. The
      // `evidence_job` line still carries the same numbers; only the ability
      // to query them is lost.
      (error) =>
        logFailure(
          options.logger,
          { event: "evidence_run_cost_record_failed", runId: state.job.runId },
          error
        )
    );
  }

  /** Announcing is best effort: a notifier that throws is logged and ignored. */
  function announcementFailed(
    state: AttemptState,
    phase: "started" | "finished"
  ): (error: unknown) => void {
    return (error) =>
      logFailure(
        options.logger,
        {
          event: "evidence_run_announcement_failed",
          runId: state.job.runId,
          phase
        },
        error
      );
  }

  return {
    async execute(
      input: ApplicantEvidenceJobInput,
      context?: DiscoveryWorkContext
    ): Promise<void> {
      const job = typeof input === "string" ? { runId: input } : input;
      const monotonic = options.monotonic ?? (() => performance.now());
      const scope = createMeasurementScope(monotonic);
      bindThrottleScope(scope);
      const observedAt = monotonic();
      const activeContext = context ?? {
        attempt: 1,
        maxAttempts: 1,
        signal: new AbortController().signal
      };
      const evidence = measuredRepositories(
        { evidence: options.evidence },
        scope
      ).evidence;
      const record = newRecord(job, activeContext);
      const state: AttemptState = {
        job,
        context: activeContext,
        scope,
        evidence,
        record,
        monotonic,
        tierSearchStarved: false,
        rankingsCounted: false,
        collectionBegan: false,
        credentials: "own"
      };
      // Counts a swallowed failure on this attempt's record (#872).
      const failedAt = (stage: BestEffortStage) =>
        countBestEffortFailure(record, stage, activeContext.signal);
      let phaseLedger: PhaseLedger | undefined;
      let phaseWrites = Promise.resolve();

      try {
        const run = await evidence.claim(job.runId, activeContext.attempt);
        if (!run) {
          record.outcome = "not_claimed";
          return;
        }
        if (await options.isSuppressed?.(run.key)) {
          await evidence.fail(run.id, "suppressed_character");
          record.outcome = "suppressed";
          return;
        }
        // Announcing only once the claim succeeds keeps one run to one pair of
        // announcements however many workers race for it, and is the first
        // point at which there is a character to name.
        state.announced = run.key;
        state.claimedRunId = run.id;
        record.origin = run.origin ?? "unknown";
        const tierSearchRaidId =
          run.mode === "tier_search" && run.tierSearchRaidId
            ? run.tierSearchRaidId
            : undefined;
        state.tierSearchRaidId = tierSearchRaidId;
        record.tierSearchRaidId = tierSearchRaidId ?? null;
        // Only the first attempt announces its start (#875): a retry is the
        // same run, and a burst of points-budget retries re-announcing itself
        // was a burst of Discord 429s. The outcome is still announced below.
        if (activeContext.attempt <= 1) {
          await bestEffort(
            () =>
              options.evidenceRunNotifier?.started({
                runId: job.runId,
                region: run.key.region,
                realm: run.key.realm,
                name: run.key.name,
                attempt: activeContext.attempt
              }),
            announcementFailed(state, "started")
          );
        }

        if (await republishStaged(state, run)) return;

        const gateway = await gatewayFor(state, run);
        const { openingBudget, identity: admittedIdentity } =
          await admitOrRefuse(state, run, gateway);

        // Storage happens in two steps on purpose: the stage records that the
        // scan has been paid for, so a publication that fails transiently is
        // retried from the stage rather than from Warcraft Logs. `publish`
        // deletes it in its own transaction.
        // The trouble sets travel with the publication because terminal
        // marking needs them and nothing a settled run stores records them. A
        // stage is read by a re-claimed retry and by the recovery sweep alike,
        // and neither has the gateway response that raised them.
        const stageAndPublish = async (
          publication: EvidencePublication,
          troubledRaidIds: StagedEvidenceCollection["troubledRaidIds"],
          settledTierZones?: readonly string[]
        ) =>
          scope.time("publish", async () => {
            await evidence.stageCollection(
              run.id,
              toStagedCollection(
                publication,
                troubledRaidIds,
                settledTierZones,
                record.limitationQuery
              )
            );
            await evidence.publish(run.id, publication);
          });

        const sampleSpend = spendSampler(state, gateway, openingBudget);
        state.sampleSpend = sampleSpend;

        activeContext.signal.throwIfAborted();
        // A fight whose rankings have not settled is re-read rather than left
        // frozen at whatever it showed on the night.
        const settledBefore = new Date(now().getTime() - options.killSettleMs);
        const hydratedFightUrls = new Set(
          await evidence.hydratedFightUrls(run.key, settledBefore)
        );
        const collectedTierZones = new Map(
          await evidence.collectedTierZones(run.key)
        );
        const storedTerminal = await evidence.terminalTiers(run.key);
        const terminalRaidIds = {
          kills: new Set(
            storedTerminal
              .filter((tier) => tier.domain === "kills")
              .map((tier) => tier.raidId)
          ),
          parses: new Set(
            storedTerminal
              .filter((tier) => tier.domain === "parses")
              .map((tier) => tier.raidId)
          ),
          tierBests: new Set(
            storedTerminal
              .filter((tier) => tier.domain === "tier_bests")
              .map((tier) => tier.raidId)
          )
        };
        // How far back the report scan still has to page. Pages below this can
        // only re-find evidence already stored, so the scan stops there.
        const storedEvidence = await evidence.storedEvidenceTiers(
          run.key,
          tierSearchRaidId
        );
        // A capped ranked walk can accept an old-name fight before its cursor
        // reaches the next metric. Keep that already attributed fight in the
        // next publication, including when the next walk completes cleanly.
        const savedRankedCursor = storedEvidence.rankedBackfillCursor;
        const acceptedRankedKeys = new Set(
          savedRankedCursor?.acceptedFightKeys ?? []
        );
        const carriedRankedKills = (storedEvidence.parseOnlyKills ?? [])
          .map((kill) => storedKillForParse(kill, run.key.region))
          .filter(
            (kill): kill is WarcraftLogsFirstKillEvidence =>
              kill !== null &&
              // The cursor walks rankings zones, and a stored kill's raidId
              // is usually the in-game instance instead (#975).
              savedRankedCursor?.zoneIds.includes(
                Number(tierBestRaidId(kill))
              ) === true &&
              acceptedRankedKeys.has(`${kill.reportCode}:${kill.fightId}`)
          );
        const carriedRankedKeys = new Set(
          carriedRankedKills.map((kill) => `${kill.reportCode}:${kill.fightId}`)
        );
        // If an accepted fight is missing from storage, replay discovery so
        // the cursor cannot skip evidence the next publish would lose.
        // What it learnt of reports that fail is kept, or a walk that has to
        // start again would never give up on one (#1063).
        const rankedCursor = [...acceptedRankedKeys].every((fightKey) =>
          carriedRankedKeys.has(fightKey)
        )
          ? savedRankedCursor
          : restartedRankedCursor(savedRankedCursor);
        const killScanFloor = killScanFloorFrom(
          storedTerminal,
          storedEvidence.kills,
          storedEvidence.wipes
        );
        activeContext.signal.throwIfAborted();
        const historicAliases =
          (await evidence.historicAliases?.(run.key)) ?? [];
        // A former name that is not read cannot confirm what was stored
        // through it, so stored reports the scan does not meet are carried.
        const aliasWithheld =
          (await evidence.withholdsHistoricAlias?.(run.key)) ?? false;
        const {
          parseOnlyResume,
          targeted,
          tierWindow,
          tierCaps,
          requestCap,
          parseRequestCap,
          tierSearchAsked,
          attendanceSearch,
          continuationRankedCap
        } = planCaps(state, {
          storedEvidence,
          historicAliasCount: historicAliases.length,
          openingBudget
        });
        // The search ignores the tier's parse marks for its one run, so a kill
        // it recovers there is parsed and the tier's bests re-read. Only the
        // run's view changes: the stored marks, the kill marks among them,
        // stand as they are for every later ordinary run.
        if (tierSearchRaidId !== undefined && tierWindow) {
          for (const zone of tierSearchZoneIds(
            tierSearchRaidId,
            storedEvidence
          )) {
            terminalRaidIds.parses.delete(zone);
          }
          // Tier-best marks are kept by rankings zone, which the raid names
          // whether or not a kill of it is stored.
          const rankingsZone =
            warcraftLogsRankingsZoneForRaid(tierSearchRaidId);
          if (rankingsZone) {
            terminalRaidIds.tierBests.delete(String(rankingsZone.zoneId));
          }
        }
        await openCost(state, run.id);
        activeContext.signal.throwIfAborted();
        state.collectionBegan = true;
        // This must match reservation exactly. Rebuilding only the WCL subset
        // makes real provider ids unknown to the ledger that owns them.
        const phasePlan = fullEvidencePhasePlan();
        const reservedPhases = await evidence.listPhases?.(run.id).catch(() => {
          failedAt("list_phases");
          return undefined;
        });
        const reservedPhaseIds = new Set(
          reservedPhases?.map((phase) => phase.id) ?? []
        );
        const hasReservedPhasePlan = phasePlan.every((id) =>
          reservedPhaseIds.has(id)
        );
        try {
          phaseLedger =
            hasReservedPhasePlan && evidence.recordPhaseTransitions
              ? bestEffortPhaseLedger(
                  createEvidencePhaseLedger({
                    plan: phasePlan,
                    initialPhases: reservedPhases,
                    now,
                    reload: async () =>
                      (await evidence.listPhases?.(run.id)) ?? [],
                    persist: async (phases) => {
                      const changed = phases.filter(
                        (item) => item.state !== "pending"
                      );
                      if (changed.length)
                        await evidence.recordPhaseTransitions!(
                          run.id,
                          changed.map((item) => ({
                            id: item.id,
                            state: item.state,
                            startedAt: item.startedAt ?? null,
                            completedAt: item.completedAt ?? null,
                            limitationCode: item.limitationCode ?? null
                          }))
                        );
                    }
                  }),
                  () => failedAt("phase_ledger")
                )
              : undefined;
        } catch {
          // A corrupt progress projection must not discard collected evidence.
          failedAt("phase_ledger");
          phaseLedger = undefined;
        }
        // Set only when Warcraft Logs resolved the run's own key: reads by
        // ID still match report actors against that key, so an ID for
        // whatever the name resolves to instead would read somebody else.
        let characterId: number | undefined;
        // Why there is no ID, so parses only it could pair are left for a
        // later run rather than recorded as read (#784).
        let characterIdLimitation: WarcraftLogsLimitation | undefined;
        const resolveCharacter = gateway.resolveCharacter;
        if (admittedIdentity || resolveCharacter) {
          await phaseLedger?.transition(
            "warcraft_logs_identity_resolution",
            "active"
          );
          try {
            const identity =
              admittedIdentity ??
              (await resolveCharacter!(run.key, activeContext.signal));
            if (identity.kind === "identity") {
              const ownKey =
                canonicalCharacterId(identity.key) ===
                canonicalCharacterId(run.key);
              if (ownKey) characterId = identity.characterId;
              // Recorded even when the answer names another key: a former
              // name that Warcraft Logs answers with the current one is the
              // rename that makes both one dossier identity (#423). Only the
              // read above is limited to the run's own key.
              // Bookkeeping, not evidence: a failed write must not cost the
              // collection it accompanies.
              const at = now();
              for (const recordedKey of ownKey
                ? [run.key]
                : [run.key, identity.key]) {
                await evidence
                  .recordWarcraftLogsCharacterId?.(
                    recordedKey,
                    identity.characterId,
                    at
                  )
                  .catch(() => failedAt("wcl_character_id"));
              }
            } else {
              characterIdLimitation = identity;
            }
            await phaseLedger?.transition(
              "warcraft_logs_identity_resolution",
              identity.kind === "identity" ? "completed" : "limited",
              identity.kind === "limitation" ? identity.code : undefined
            );
          } catch (error) {
            if (activeContext.signal.aborted) throw error;
            failedAt("wcl_identity");
            characterIdLimitation = { kind: "limitation", code: "unavailable" };
            await phaseLedger?.transition(
              "warcraft_logs_identity_resolution",
              "limited",
              "unavailable"
            );
          }
        } else {
          await phaseLedger?.transition(
            "warcraft_logs_identity_resolution",
            "skipped"
          );
        }
        if (parseOnlyResume) {
          // A parse-only retry neither scans history nor reads tier bests.
          // Both precede fight parsing in the durable plan and must settle
          // before the first parse request can become active.
          await phaseLedger?.transitionAll([
            { id: "warcraft_logs_history", state: "skipped" },
            { id: "warcraft_logs_tier_bests", state: "skipped" }
          ]);
        }
        let activePhase: EvidencePhase["id"] | undefined;
        let observedPhase: EvidencePhase["id"] | undefined;
        const phaseLimitations = new Map<EvidencePhase["id"], string>();
        const phaseForQuery = (
          query: WarcraftLogsQueryType
        ): EvidencePhase["id"] => PHASE_FOR_QUERY[query];
        const observePhase = (query: WarcraftLogsQueryType) => {
          const ledger = phaseLedger;
          const next = phaseForQuery(query);
          if (!ledger || observedPhase === next) return;
          observedPhase = next;
          phaseWrites = phaseWrites.then(async () => {
            const code = activePhase && phaseLimitations.get(activePhase);
            // One step ends as the next begins, so both are one write (#1026).
            await ledger.transitionAll([
              ...(activePhase
                ? [
                    {
                      id: activePhase,
                      state: code ? "limited" : "completed",
                      limitationCode: code
                    } as const
                  ]
                : []),
              { id: next, state: "active" }
            ]);
            activePhase = next;
          });
        };
        // A light refresh reads the newest page for a new raid night, so it
        // neither resumes the history bookmark nor moves it. Resuming spent
        // its one request probing the boundary page, which read nothing new
        // and reset the bookmark to page one; publishing its own "resume at
        // page 2" sent the next full run on a resumed scan that may never
        // publish complete (#437), so it paid for the history twice.
        const movesHistoryBookmark = !targeted && job.mode !== "light";
        // The bookmark lives on each run's own row, and the loader reads it
        // from the newest published run. So a run that must not move it
        // cannot simply leave it out -- its new row would hold none, and the
        // bookmark would be lost -- it has to carry the stored one forward.
        const carriedHistoryBookmark =
          storedEvidence.historyScanResumePage !== undefined
            ? {
                historyScanResumePage: storedEvidence.historyScanResumePage,
                historyScanResumeBoundaryReportCode:
                  storedEvidence.historyScanResumeBoundaryReportCode ?? null
              }
            : {};
        const historyScanResumeOptions =
          movesHistoryBookmark &&
          storedEvidence.historyScanResumePage &&
          storedEvidence.historyScanResumeBoundaryReportCode
            ? {
                historyScanStartPage: storedEvidence.historyScanResumePage,
                historyScanResumeBoundaryReportCode:
                  storedEvidence.historyScanResumeBoundaryReportCode
              }
            : {};
        // Raider.IO names the kills worth searching guild attendance for, and
        // attendance is read for nothing else. It is asked only when the run
        // scans history in earnest, and never decides the run's status: a
        // lookup that fails skips recovery, and the run is judged by its
        // history scan alone.
        // A targeted search asks no other provider: the guilds it walks come
        // from stored kills and Warcraft Logs' own list of the character's.
        const historicKills = targeted
          ? undefined
          : options.raiderio?.getHistoricMythicKills;
        // Settled Raider.IO tiers already read (#732 follow-up). A failure to
        // read them costs a few Raider.IO requests, never a kill.
        const markedTierOrdinals = new Set(
          historicKills
            ? await (
                evidence.raiderIoTierReads?.(
                  run.key,
                  raiderIoTierReadSince(run.key, now())
                ) ?? Promise.resolve([])
              ).catch(() => {
                failedAt("tier_reads");
                return [];
              })
            : []
        );
        const verified =
          historicKills && (requestCap > 1 || tierCaps !== null)
            ? await scope.time("raiderIoHistoricKills", () =>
                raiderIoVerifiedKills(
                  { getHistoricMythicKills: historicKills },
                  run.key,
                  {
                    storedKills: storedEvidence.kills,
                    ...(killScanFloor ? { killScanFloor } : {}),
                    markedTierOrdinals,
                    signal: activeContext.signal,
                    onPhysicalRequest: () =>
                      scope.increment("raiderIoHistoricRequests")
                  }
                )
              )
            : undefined;
        // Null when Raider.IO was not asked, which is not the same as asked
        // and answering with nothing to search.
        record.raiderIoHistoricOutcome = verified
          ? (verified.limitation ?? "evidence")
          : null;
        // A night searched to the end and found empty in the last week is not
        // searched again (#434). A failure to read that memory costs a search,
        // never a kill, so it is not allowed to fail the run.
        const remembered =
          verified &&
          verified.kills.length > 0 &&
          evidence.emptyAttendanceSearches
            ? new Set(
                (
                  await evidence
                    .emptyAttendanceSearches(
                      run.key,
                      new Date(now().getTime() - EMPTY_SEARCH_RECHECK_MS)
                    )
                    .catch(() => {
                      failedAt("empty_searches_read");
                      return [];
                    })
                ).map(emptySearchKey)
              )
            : new Set<string>();
        const toSearch = (verified?.kills ?? []).filter(
          (kill) => !remembered.has(emptySearchKey(kill))
        );
        record.verifiedKillsSearched = verified ? toSearch.length : null;
        record.verifiedKillsSkippedEmpty = verified
          ? verified.kills.length - toSearch.length
          : null;
        // The history scan is the first real upstream boundary for a normal
        // collection. Persist it before entering the gateway, rather than
        // after its promise settles: an interrupted long scan is then plainly
        // active, not a run that merely looks queued to readers.
        if (!parseOnlyResume) {
          await phaseLedger?.transition("warcraft_logs_history", "active");
          activePhase = phaseLedger ? "warcraft_logs_history" : undefined;
          observedPhase = activePhase;
        }
        const identities = [run.key, ...historicAliases];
        const aliasProgress = new Map(
          (storedEvidence.historicAliasProgress ?? []).map((progress) => [
            canonicalCharacterId(progress.key),
            progress
          ])
        );
        const turn = targeted
          ? 0
          : (storedEvidence.identityScanTurn ?? 0) % identities.length;
        const historyCaps = new Map<number, number>();
        // A light refresh reads the newest page for a new raid night, which
        // is the current name's to have; it scans no former name. Its one
        // request would otherwise go to the alias whose turn it is, and a
        // capped page one would publish that alias a "resume at page 2" with
        // the same double read the main bookmark had. Skipping the scan
        // leaves each alias's stored progress in the map, so the run carries
        // it forward unchanged, and the deferred alias keeps the run partial.
        if (targeted || historicAliases.length === 0 || !movesHistoryBookmark) {
          // Explicit tier searches belong to the current identity. With no
          // aliases this is also the established parse-only zero-scan path.
          historyCaps.set(0, requestCap);
        } else {
          let available = requestCap;
          for (let offset = 0; offset < identities.length; offset += 1) {
            const index = (turn + offset) % identities.length;
            const progress =
              index === 0
                ? historyScanResumeOptions
                : aliasProgress.get(canonicalCharacterId(identities[index]!));
            // A resumed scan spends one request proving its saved boundary;
            // admitting it with only one repeats the probe forever.
            const minimum = progress?.historyScanResumeBoundaryReportCode
              ? 2
              : 1;
            if (minimum > available) continue;
            historyCaps.set(index, minimum);
            available -= minimum;
          }
          const selected = [...historyCaps.keys()];
          for (
            let extra = 0;
            extra < available && selected.length > 0;
            extra += 1
          ) {
            const index = selected[extra % selected.length]!;
            historyCaps.set(index, historyCaps.get(index)! + 1);
          }
        }
        const parseCapFor = (index: number): number => {
          if (!historyCaps.has(index)) return 0;
          const selected = [...historyCaps.keys()];
          const position = selected.indexOf(index);
          return (
            Math.floor(parseRequestCap / selected.length) +
            (position < parseRequestCap % selected.length ? 1 : 0)
          );
        };
        // A targeted search defers no alias: it never scans one.
        const deferred = !targeted && historyCaps.size < identities.length;
        // A search with nothing to spend, or no window to spend it in, has no
        // request worth making. It publishes that shortfall and nothing else.
        const targetedShortfall: WarcraftLogsLimitationCode | undefined =
          !targeted || tierSearchAsked
            ? undefined
            : tierWindow === null
              ? "unavailable"
              : "request_cap";
        const collects = historyCaps.has(0) && targetedShortfall === undefined;
        let response: WarcraftLogsReportResult = collects
          ? await scope.time("warcraftLogs", () =>
              gateway.getFirstKillReports(run.key, {
                requestCap: historyCaps.get(0)!,
                parseRequestCap: parseCapFor(0),
                ...(run.className ? { className: run.className } : {}),
                plan: createWarcraftLogsCollectionPlan({
                  hydratedFightUrls,
                  collectedTierZones,
                  terminalRaidIds,
                  ...(targeted && tierSearchRaidId
                    ? { parseJournalRaidId: tierSearchRaidId }
                    : {
                        recovery: {
                          storedKills: storedEvidence.kills,
                          at: now(),
                          settleMs: options.killSettleMs
                        }
                      })
                }),
                ...(targeted && tierSearchRaidId ? { targetedOnly: true } : {}),
                ...(!targeted && historicAliases.length === 0 && killScanFloor
                  ? { killScanFloor }
                  : {}),
                ...(characterId !== undefined ? { characterId } : {}),
                ...(characterIdLimitation ? { characterIdLimitation } : {}),
                ...(toSearch.length > 0 ? { verifiedKills: toSearch } : {}),
                // From stored evidence on every scanning run, whatever Raider.IO
                // answered: a complete publish keeps only what the run finds again
                // outside terminal raids, so a kill recovered from attendance is
                // re-read rather than dropped.
                ...(requestCap > 0
                  ? {
                      storedKillReportCodes: storedKillReportCodes(
                        [...storedEvidence.kills, ...storedEvidence.wipes],
                        terminalRaidIds.kills
                      ),
                      // One request is one page, with none left to re-read
                      // with. What it leaves unread is carried instead (#847).
                      ...(requestCap === 1 || aliasWithheld
                        ? { leaveStoredReportsUnread: true }
                        : {})
                    }
                  : {}),
                ...(attendanceSearch
                  ? {
                      tierSearch: {
                        ...attendanceSearch.window,
                        guilds: tierSearchGuilds(
                          verified?.guilds ?? [],
                          storedEvidence.guilds ?? []
                        ),
                        requestCap: attendanceSearch.requestCap,
                        // Every stored kill's report: one in a terminal raid is
                        // carried by the publish, and one outside it is re-read.
                        skipReportCodes: storedKillReportCodes(
                          [...storedEvidence.kills, ...storedEvidence.wipes],
                          new Set()
                        ),
                        // Stored evidence in the tier is reason enough to
                        // walk its guilds; without it the ranked walk decides.
                        ...(tierSearchRaidId &&
                        tierSearchZoneIds(tierSearchRaidId, storedEvidence)
                          .size > 0
                          ? { raidedTier: true }
                          : {}),
                        // Attendance lists the name of the night, so a
                        // former name is how an old night is recognised.
                        ...(historicAliases.length > 0
                          ? {
                              formerNames: historicAliases.map((alias) => ({
                                name: alias.name,
                                realm: alias.realm
                              }))
                            }
                          : {})
                      }
                    }
                  : {}),
                ...(tierSearchAsked &&
                tierSearchRaidId &&
                continuationRankedCap > 0
                  ? {
                      rankedBackfill: {
                        journalRaidId: tierSearchRaidId,
                        requestCap: continuationRankedCap,
                        ...(rankedCursor ? { cursor: rankedCursor } : {}),
                        // A report that ranks nobody is proved by a name on
                        // its ranked fight, the name of the night (#742).
                        ...(historicAliases.length > 0
                          ? {
                              formerNames: historicAliases.map((alias) => ({
                                name: alias.name,
                                realm: alias.realm
                              }))
                            }
                          : {})
                      }
                    }
                  : {}),
                // The ordinary history cursor is not a targeted search's or a
                // light refresh's to prove or move: the options are empty then.
                ...historyScanResumeOptions,
                ...(parseOnlyResume
                  ? {
                      storedKills: (storedEvidence.parseOnlyKills ?? [])
                        .map((kill) => storedKillForParse(kill, run.key.region))
                        .filter(
                          (kill): kill is WarcraftLogsFirstKillEvidence =>
                            kill !== null
                        )
                    }
                  : {}),
                // `warcraftLogsCalls` counts gateway invocations; one of those is
                // four classes of upstream request. Counting them apart is what
                // makes a run's points attributable to the history scan or to
                // rankings, rather than a total nobody can act on (#303).
                onRequest: (event) => {
                  observePhase(event.query);
                  observeRequest(scope, event);
                  if (event.limited) {
                    scope.increment(
                      `${REQUEST_COUNTER_PREFIX[event.query]}Limited`
                    );
                  }
                  if (event.limitationCode === "schema_drift") {
                    record.limitationQuery = event.query;
                  }
                },
                onLimitation: (query, code) => {
                  if (code === "schema_drift") record.limitationQuery = query;
                  observePhase(query);
                  if (phaseLedger) {
                    const limitedPhase = phaseForQuery(query);
                    phaseLimitations.set(limitedPhase, code);
                  }
                },
                signal: activeContext.signal
              })
            )
          : {
              kind: "limitation",
              code: targetedShortfall ?? "request_cap"
            };
        // A former name is collected by name and realm, then its evidence is
        // published under the connected character's key. No alias becomes a
        // separate dossier character or independent evidence run.
        for (const [aliasIndex, alias] of historicAliases.entries()) {
          if (!historyCaps.has(aliasIndex + 1)) continue;
          const previous = aliasProgress.get(canonicalCharacterId(alias));
          const historic = await scope.time("warcraftLogsHistoricAlias", () =>
            gateway.getFirstKillReports(alias, {
              requestCap: historyCaps.get(aliasIndex + 1)!,
              parseRequestCap: parseCapFor(aliasIndex + 1),
              ...(previous?.historyScanResumePage &&
              previous.historyScanResumeBoundaryReportCode
                ? {
                    historyScanStartPage: previous.historyScanResumePage,
                    historyScanResumeBoundaryReportCode:
                      previous.historyScanResumeBoundaryReportCode
                  }
                : {}),
              ...(previous?.pendingParseFightUrls?.length
                ? {
                    storedKills: (storedEvidence.parseOnlyKills ?? [])
                      .filter((kill) =>
                        previous.pendingParseFightUrls!.includes(kill.fightUrl)
                      )
                      .map((kill) => storedKillForParse(kill, run.key.region))
                      .filter(
                        (kill): kill is WarcraftLogsFirstKillEvidence =>
                          kill !== null
                      )
                  }
                : {}),
              ...(run.className ? { className: run.className } : {}),
              plan: createWarcraftLogsCollectionPlan({
                hydratedFightUrls,
                collectedTierZones
              }),
              onRequest: (event) => {
                observePhase(event.query);
                observeRequest(scope, event);
              },
              onLimitation: (query, code) => {
                if (code === "schema_drift") record.limitationQuery = query;
                observePhase(query);
                if (phaseLedger)
                  phaseLimitations.set(phaseForQuery(query), code);
              },
              signal: activeContext.signal
            })
          );
          if (historic.kind === "evidence") {
            const pendingParseFightUrls =
              historic.parseLimitation || historic.parseLimitations?.length
                ? [
                    ...new Set([
                      ...(previous?.pendingParseFightUrls ?? []),
                      ...historic.kills.map((kill) => kill.fightUrl)
                    ])
                  ].filter(
                    (url) =>
                      !historic.parsedFightUrls.includes(url) &&
                      !hydratedFightUrls.has(url)
                  )
                : [];
            const next: HistoricAliasScanProgress = {
              key: alias,
              pendingParseFightUrls,
              ...(historic.historyScanResumePage !== undefined
                ? {
                    historyScanResumePage: historic.historyScanResumePage,
                    ...(historic.historyScanResumeBoundaryReportCode
                      ? {
                          historyScanResumeBoundaryReportCode:
                            historic.historyScanResumeBoundaryReportCode
                        }
                      : {})
                  }
                : historic.limitation && !historic.historyScanLimitReached
                  ? {
                      ...(previous?.historyScanResumePage
                        ? {
                            historyScanResumePage:
                              previous.historyScanResumePage
                          }
                        : {}),
                      ...(previous?.historyScanResumeBoundaryReportCode
                        ? {
                            historyScanResumeBoundaryReportCode:
                              previous.historyScanResumeBoundaryReportCode
                          }
                        : {})
                    }
                  : {}),
              historyComplete:
                !historic.limitation &&
                historic.historyScanResumePage === undefined,
              parseWorkOutstanding: pendingParseFightUrls.length > 0
            };
            aliasProgress.set(canonicalCharacterId(alias), next);
          }
          response = mergeHistoricAliasResponse(response, historic, options);
        }
        if (deferred && response.kind === "evidence") {
          response = {
            ...response,
            limitation: drivingLimitation(
              [
                ...(response.limitation ? [response.limitation] : []),
                { kind: "limitation" as const, code: "request_cap" as const }
              ],
              options
            )!
          };
        }
        const historicAliasProgress = historicAliases
          .map((alias) => aliasProgress.get(canonicalCharacterId(alias)))
          .filter(
            (item): item is HistoricAliasScanProgress => item !== undefined
          );
        await phaseWrites;
        // Only a search this run asked for is the run's to record.
        if (
          attendanceSearch &&
          response.kind === "evidence" &&
          response.tierSearch
        ) {
          state.tierSearchResult = response.tierSearch;
          record.tierSearchOutcome = response.tierSearch.outcome;
          record.tierSearchRecoveredKills = response.tierSearch.recoveredKills;
          record.tierSearchRecoveredWipes = response.tierSearch.recoveredWipes;
        }
        activeContext.signal.throwIfAborted();

        // What the run actually cost. This is the measurement that replaces the
        // guessed reserve with evidence, so it is sampled even when the run was
        // limited. A run that crossed the hourly reset records null, never a
        // negative or understated delta (#888).
        // Never at the cost of the collection it is measuring. This is an extra
        // round trip standing between a finished scan and its publish, and the
        // gateway rethrows the abort reason -- a graceful shutdown landing in
        // this window would otherwise discard a run that has already spent its
        // whole request and parse budget.
        await sampleSpend();

        if (response.kind === "limitation") {
          if (activePhase)
            await phaseLedger?.transition(
              activePhase,
              "limited",
              response.code
            );
          await phaseLedger?.skipPending();
          record.outcome = "limitation";
          record.limitationCode = response.code;
          const limitationRetryMs = retryDelayMs(response);
          const retryAfterAt =
            limitationRetryMs === null
              ? undefined
              : new Date(now().getTime() + limitationRetryMs);
          // Empty rather than absent, and it changes nothing either way: a
          // stage carrying a scan limitation settles no tier in any domain,
          // because a scan that went wrong may be missing reports from any.
          await stageAndPublish(
            {
              state: "partial",
              // A targeted search read no history, so it carries no history
              // state of its own: storage keeps the ordinary run's.
              ...(targeted ? { scanSkipped: true } : {}),
              ...(!targeted && historicAliases.length > 0
                ? { historicAliasProgress }
                : {}),
              ...(targeted ? {} : carriedHistoryBookmark),
              limitationCode: response.code,
              parseLimitationCode: null,
              // The scan stopped before any parse work, so there is nothing
              // to have raised.
              parseLimitationCodesSeen: [],
              ...(retryAfterAt ? { retryAfterAt } : {}),
              kills: [],
              wipes: [],
              tierBests: [],
              cuttingEdges: [],
              // The scan stopped before any parse work, so no fight was
              // asked about.
              parsedFightUrls: [],
              completedAt: now()
            },
            // A targeted search settles no tier, so its stage says nothing
            // that terminal marking could read.
            targeted ? undefined : { parses: [], tierBests: [] }
          );
          return;
        }

        // Every parse limitation the read raised, not only the one it happened
        // to report last. Older gateways -- and any response that raised none
        // -- fall back to the single reported code, so this is never empty
        // when there was something to say.
        const parseLimitationsSeen =
          response.parseLimitations ??
          (response.parseLimitation ? [response.parseLimitation] : []);
        // Which of them decides the retry, and so which code the run records.
        // Deliberate policy rather than assignment order: a cap that earns a
        // retry must not be suppressed by a drift that does not (#349).
        const drivingParse = drivingParseLimitation(parseLimitationsSeen, {
          transientRetryMs: options.transientRetryMs,
          capRetryMs: options.capRetryMs
        });
        if (activePhase) {
          const limitationCode =
            phaseLimitations.get(activePhase) ??
            (activePhase === "warcraft_logs_history"
              ? response.limitation?.code
              : undefined);
          await phaseLedger?.transition(
            activePhase,
            limitationCode ? "limited" : "completed",
            limitationCode
          );
        }
        // The remaining providers are part of this run, not dossier-read
        // embellishments. Each phase is entered at its own gateway boundary
        // and terminalised before the next one begins. A targeted search asks
        // none of them, so each is recorded as skipped rather than checked.
        if (targeted) await phaseLedger?.skipPending();
        else await phaseLedger?.skipPendingBefore("raiderio_rankings");
        // A targeted search publishes only its own raid. A report found on
        // the tier's nights can hold another raid's fights too, and those are
        // the ordinary collection's to find and parse. The boss decides, as
        // it does in the dossier: a combined zone such as `VS / DR / MQD`
        // names no raid of its own.
        const inScope = (
          evidence: Readonly<{
            raidName: string;
            bossName: string;
            journalBossId?: string | null;
          }>
        ) =>
          !targeted ||
          lookupRaidForEvidence({
            ...evidence,
            journalBossId: evidence.journalBossId ?? null
          })?.raidId === tierSearchRaidId;
        const allKills = new Map(
          carriedRankedKills.map((kill) => [kill.fightUrl, kill] as const)
        );
        for (const kill of response.kills) {
          if (inScope(kill)) allKills.set(kill.fightUrl, kill);
        }
        const publishedKills = [...allKills.values()].map(
          toCharacterMythicKillInput
        );
        const publishedWipes = response.wipes.filter(inScope);
        // Tier bests are kept for the raid's whole rankings zone, though. One
        // zone can rank several raids, and it counts as read once any row of
        // it is stored: keeping only this raid's would stop the next ordinary
        // run asking for the others' (#975).
        const searchedZoneId =
          targeted && tierSearchRaidId
            ? warcraftLogsRankingsZoneForRaid(tierSearchRaidId)?.zoneId
            : undefined;
        const publishedTierBests = response.tierBests.filter(
          (parse) => parse.raidId === String(searchedZoneId) || inScope(parse)
        );
        // Publishing restamps every listed fight as parsed, stored ones
        // included, so a fight left out of the kills must be left out here
        // too: its stored parse would otherwise be marked read and never
        // fetched again.
        const publishedParsedFightUrls = targeted
          ? response.parsedFightUrls.filter((url) => allKills.has(url))
          : response.parsedFightUrls;
        if (options.raiderio && !targeted) {
          state.rankingsCounted = true;
          // A kill's world rank is fixed once found, and publishing keeps a
          // stored rank whatever a new lookup returns, so a kill the last
          // published run already ranked is not worth a request. A stored
          // null is a no-match, which a later lookup can still resolve.
          const rankCheckedAt = now();
          const storedRanks = new Set(
            (storedEvidence.parseOnlyKills ?? [])
              .filter((kill) => {
                if (kill.historicWorldRank != null) return true;
                if (!kill.historicRankCheckedAt) return false;
                const age =
                  rankCheckedAt.getTime() -
                  Date.parse(kill.historicRankCheckedAt);
                return age >= 0 && age < HISTORIC_NULL_RANK_RECHECK_MS;
              })
              .map((kill) => kill.fightUrl)
          );
          const requests = new Map<string, MythicBossRankingsOptions>();
          for (const kill of publishedKills) {
            if (storedRanks.has(kill.fightUrl)) continue;
            const request = raiderIoRankingRequest(kill, run.key.region);
            if (request) requests.set(rankingRequestKey(request), request);
          }
          if (requests.size === 0) {
            await phaseLedger?.transition("raiderio_rankings", "skipped");
          } else {
            await phaseLedger?.transition("raiderio_rankings", "active");
            try {
              const cappedRequests = [...requests.entries()].slice(
                0,
                MAX_RAIDER_IO_RANKING_REQUESTS_PER_RUN
              );
              const results = new Map<string, readonly MythicBossRanking[]>();
              let limitationCode: string | undefined =
                requests.size > cappedRequests.length
                  ? "request_cap"
                  : undefined;
              // A pool rather than batches: a batch waited for its slowest
              // lookup before the next could start. A thrown lookup fails the
              // phase at once, as a failed batch did, and the lookups still
              // queued behind it are abandoned rather than sent for nothing.
              const limiter = createConcurrencyLimiter(
                RAIDER_IO_RANKING_CONCURRENCY
              );
              let abandoned = false;
              const lookUp = () =>
                Promise.all(
                  cappedRequests.map(([key, request]) =>
                    limiter.run(async () => {
                      if (abandoned) throw new Error("rank_lookup_abandoned");
                      try {
                        const result =
                          await options.raiderio!.getMythicBossRankings(
                            request,
                            activeContext.signal,
                            () => scope.increment("raiderIoRankingsRequests")
                          );
                        // Counted as each lookup settles, so one that throws
                        // later does not lose the earlier ones (#892).
                        if (result.kind === "limitation")
                          countRankingsLimitation(scope, result);
                        return { key, result };
                      } catch (error) {
                        abandoned = true;
                        if (!activeContext.signal.aborted)
                          countThrownRankingsLookup(scope, error);
                        throw error;
                      }
                    })
                  )
                );
              const settled = await scope.time("raiderIoRankings", lookUp);
              for (const item of settled) {
                if (item.result.kind === "rankings")
                  results.set(item.key, item.result.rows);
                else if (
                  item.result.code === "not_found" &&
                  item.result.guildNotFound === true
                )
                  results.set(item.key, []);
                else limitationCode ??= item.result.code;
              }
              for (let index = 0; index < publishedKills.length; index += 1) {
                const kill = publishedKills[index]!;
                if (storedRanks.has(kill.fightUrl)) continue;
                const request = raiderIoRankingRequest(kill, run.key.region);
                const rows = request
                  ? results.get(rankingRequestKey(request))
                  : undefined;
                if (rows) {
                  publishedKills[index] = {
                    ...kill,
                    historicRankCheckedAt: rankCheckedAt.toISOString(),
                    historicWorldRank: historicWorldRankForKill(
                      kill,
                      run.key.region,
                      rows
                    )
                  };
                }
              }
              await phaseLedger?.transition(
                "raiderio_rankings",
                limitationCode ? "limited" : "completed",
                limitationCode
              );
            } catch (error) {
              if (activeContext.signal.aborted) throw error;
              await phaseLedger?.transition(
                "raiderio_rankings",
                "limited",
                "unavailable"
              );
            }
          }
        }
        // Raider.IO's parsed combat log of each first kill (#732). Read only
        // when this run read the kill list: without it there is nothing to
        // look up, and storage carries every stored first kill forward.
        let raiderIoFirstKills: RaiderIoFirstKillsPublication | undefined;
        let raiderIoShortfall: RaiderIoFirstKillLimitation | null = null;
        // True only when the phase ran and returned: the one case that may
        // vouch for a settled tier.
        let raiderIoPhaseRan = false;
        const raiderIoLogs = options.raiderio;
        const getLoggedEncounter = raiderIoLogs?.getLoggedEncounter;
        if (
          !targeted &&
          raiderIoLogs &&
          getLoggedEncounter &&
          verified?.firstKills
        ) {
          const askedRaidSlugs = verified.askedRaidSlugs ?? [];
          // Loaded before the ledger decides active or skipped: a settled
          // tier's kills are rebuilt from it, and they may be the only logged
          // kills this run has.
          let published: readonly CharacterRaiderIoFirstKillInput[] | null;
          try {
            published =
              (await evidence.storedRaiderIoFirstKills?.(run.key)) ?? [];
          } catch (error) {
            if (activeContext.signal.aborted) throw error;
            failedAt("first_kills_read");
            published = null;
          }
          // Every stored kill in a raid this run did not ask about, due or
          // not and logged or not: rebuilding only some while their raids
          // join askedRaidSlugs would delete the rest on a complete publish.
          const rebuilt =
            published === null
              ? []
              : rebuildSettledFirstKills(published, askedRaidSlugs);
          const firstKills = [...verified.firstKills, ...rebuilt];
          // A load that failed is recorded as run and limited, never skipped.
          const logged =
            published === null ||
            firstKills.some((kill) => kill.loggedEncounterId != null);
          await phaseLedger?.transition(
            "raiderio_logged_encounters",
            logged ? "active" : "skipped"
          );
          try {
            if (published === null)
              throw new Error("stored_first_kills_unread");
            const storedFirstKills = published;
            const collected = await scope.time("raiderIoLoggedEncounters", () =>
              collectRaiderIoFirstKills({
                key: run.key,
                kills: firstKills,
                published: storedFirstKills,
                settledRaidSlugs: new Set(verified.settledRaidSlugs ?? []),
                storedEncounters: async (ids) =>
                  (await evidence.raiderIoLoggedEncounters?.(ids)) ?? {
                    encounters: [],
                    unavailable: []
                  },
                saveAnswers: async (answers) => {
                  await evidence.saveRaiderIoLoggedEncounters?.(answers, now());
                },
                rosterProfileResolutions: evidence.rosterProfileResolutions,
                onIdentityRequest: () =>
                  scope.increment("raiderIoHistoricRequests"),
                raiderio: {
                  getLoggedEncounter,
                  ...(raiderIoLogs.resolveRosterProfile
                    ? {
                        resolveRosterProfile: raiderIoLogs.resolveRosterProfile
                      }
                    : {}),
                  ...(raiderIoLogs.getCharacter
                    ? { getCharacter: raiderIoLogs.getCharacter }
                    : {})
                },
                signal: activeContext.signal,
                now,
                onEncounterRequest: () =>
                  scope.increment("raiderIoLoggedEncounterRequests"),
                // A Raider.IO character read, counted with the kill list's
                // character reads rather than with the encounters.
                onCharacterRequest: () =>
                  scope.increment("raiderIoHistoricRequests")
              })
            );
            const ranked = await scope.time("raiderIoRankings", () =>
              rankRaiderIoFirstKills({
                kills: collected.kills,
                encounters: collected.encounters,
                warcraftLogsKills: [...publishedKills, ...storedEvidence.kills],
                published: storedFirstKills,
                raiderio: raiderIoLogs,
                signal: activeContext.signal,
                now,
                onPhysicalRequest: () =>
                  scope.increment("raiderIoRankingsRequests")
              })
            );
            raiderIoShortfall = collected.limitation;
            raiderIoFirstKills = {
              kills: ranked,
              askedRaidSlugs: [
                ...new Set([
                  ...askedRaidSlugs,
                  ...rebuilt.map((kill) => kill.raidSlug)
                ])
              ].sort(),
              limitationCode: collected.limitation?.code ?? null
            };
            raiderIoPhaseRan = true;
          } catch (error) {
            if (activeContext.signal.aborted) throw error;
            // An unread store is already counted as `first_kills_read`.
            if (published !== null) failedAt("first_kills");
            // Nothing read here can be trusted to be whole: publish no first
            // kill of this run's own, and hold the run partial so storage
            // carries every stored one forward.
            raiderIoShortfall = { code: "unavailable" };
            raiderIoFirstKills = {
              kills: [],
              askedRaidSlugs: [],
              limitationCode: "unavailable"
            };
          }
          if (logged) {
            await phaseLedger?.transition(
              "raiderio_logged_encounters",
              raiderIoShortfall ? "limited" : "completed",
              raiderIoShortfall?.code
            );
          }
        }
        let cuttingEdges: readonly CharacterCuttingEdgeInput[] = [];
        if (options.blizzard && !targeted) {
          await phaseLedger?.transition("blizzard_achievements", "active");
          try {
            const blizzard = options.blizzard;
            // The request observer only bumps a counter, so unlike discovery's
            // database-writing observer it needs no exclusion from the bucket.
            cuttingEdges = (
              await scope.time("blizzard", () =>
                blizzard.getCompletedAchievements(
                  run.key,
                  activeContext.signal,
                  () => scope.increment("blizzardAchievementsRequests")
                )
              )
            )
              .filter((achievement) =>
                isAccountWideCuttingEdgeAchievement(achievement.achievementId)
              )
              .map((achievement) => ({
                achievementId: achievement.achievementId,
                completedAt: achievement.completedAt
              }));
            await phaseLedger?.transition("blizzard_achievements", "completed");
          } catch (error) {
            if (activeContext.signal.aborted) throw error;
            failedAt("blizzard_achievements");
            await phaseLedger?.transition(
              "blizzard_achievements",
              "limited",
              "unavailable"
            );
          }
        }
        await phaseLedger?.skipPending();
        activeContext.signal.throwIfAborted();
        // Whichever limitation asks to wait longest decides, because the run
        // is not collectable again until both are. A limitation with no answer
        // at all contributes nothing rather than forcing a retry the code was
        // deliberately not given.
        const retryAfterMs = Math.max(
          retryDelayMs(response.limitation) ?? 0,
          retryDelayMs(drivingParse) ?? 0
          // A Raider.IO logged-encounter shortfall asks for no retry of its
          // own, whatever its code (#732): a capped backlog, a rate limit and
          // a failed read are all read again by the next ordinary run. A
          // retry would be a whole evidence run, spending Warcraft Logs
          // points to read Raider.IO. The run is still partial for it.
        );
        // Honest about the run, not just about its history scan: a run that
        // spent its whole parse budget did not finish, and reporting it
        // `complete` was the other half of why the character looked settled.
        // A targeted search skipped the scan by design, not as a shortfall.
        const incomplete =
          Boolean(
            response.limitation ??
            drivingParse ??
            (targeted ? undefined : response.scanSkipped)
          ) || raiderIoFirstKills?.limitationCode != null;
        record.outcome = incomplete ? "partial" : "complete";
        record.limitationCode = response.limitation?.code ?? null;
        record.parseLimitationCode = drivingParse?.code ?? null;
        record.raiderIoLimitationCode =
          raiderIoFirstKills?.limitationCode ?? null;
        record.killCount = publishedKills.length;
        record.attendanceRecoveredKills =
          response.attendanceRecoveredKills ?? null;
        if (response.attendanceSearchedEmpty?.length) {
          // A cache of where not to look, not evidence: losing a write costs
          // one repeated search next run.
          await evidence
            .recordEmptyAttendanceSearches?.(
              run.key,
              response.attendanceSearchedEmpty,
              now()
            )
            .catch(() => failedAt("empty_searches_write"));
        }
        // Judged on stored kills as well as this run's, so a zone the run asked
        // for on a stored kill's account is settled by its answer (#978).
        const settledTierZones = targeted
          ? []
          : settledTierZonesFrom({
              at: now(),
              settleMs: options.killSettleMs,
              kills: [...storedEvidence.kills, ...allKills.values()],
              scanLimited: response.limitation !== undefined,
              answered: response.answeredTierZones ?? [],
              troubled: response.troubledRaidIds.tierBests,
              collectedTierZones
            });
        const unreadCodes = new Set(response.unreadStoredReportCodes);
        const unreadStoredReports = {
          reportCodes: [...unreadCodes],
          raidIds: [
            ...new Set(
              [...storedEvidence.kills, ...storedEvidence.wipes]
                .filter((row) =>
                  unreadCodes.has(warcraftLogsReportCode(row.reportUrl) ?? "")
                )
                .map((row) => row.raidId)
            )
          ]
        };
        await stageAndPublish(
          {
            state: incomplete ? "partial" : "complete",
            ...(!targeted && historicAliases.length > 0
              ? { historicAliasProgress }
              : {}),
            ...(targeted || response.scanSkipped ? { scanSkipped: true } : {}),
            ...(response.omittedInvalidTimestamp
              ? { omittedInvalidTimestamp: true }
              : {}),
            ...(response.rankedBackfillCursor !== undefined
              ? { rankedBackfillCursor: response.rankedBackfillCursor }
              : {}),
            // A light run's own cursor is its one-page budget, not a place to
            // resume: it carries the stored bookmark forward unchanged.
            ...(targeted || response.scanSkipped
              ? {}
              : response.historyScanLimitReached
                ? {
                    historyScanResumePage: null,
                    historyScanResumeBoundaryReportCode: null
                  }
                : !movesHistoryBookmark
                  ? carriedHistoryBookmark
                  : response.historyScanResumePage !== undefined
                    ? {
                        historyScanResumePage: response.historyScanResumePage,
                        historyScanResumeBoundaryReportCode:
                          response.historyScanResumeBoundaryReportCode ?? null
                      }
                    : response.limitation === undefined
                      ? storedEvidence.historyScanResumePage !== undefined
                        ? {
                            historyScanResumePage: null,
                            historyScanResumeBoundaryReportCode: null
                          }
                        : {}
                      : storedEvidence.historyScanResumePage !== undefined
                        ? {
                            historyScanResumePage:
                              storedEvidence.historyScanResumePage,
                            historyScanResumeBoundaryReportCode:
                              storedEvidence.historyScanResumeBoundaryReportCode ??
                              null
                          }
                        : {}),
            limitationCode: response.limitation?.code ?? null,
            parseLimitationCode: drivingParse?.code ?? null,
            parseLimitationCodesSeen: parseLimitationsSeen.map(
              (limitation) => limitation.code
            ),
            ...(retryAfterMs > 0
              ? { retryAfterAt: new Date(now().getTime() + retryAfterMs) }
              : {}),
            kills: publishedKills,
            wipes: publishedWipes,
            tierBests: publishedTierBests,
            cuttingEdges,
            ...(raiderIoFirstKills ? { raiderIoFirstKills } : {}),
            parsedFightUrls: publishedParsedFightUrls,
            ...(unreadCodes.size > 0 ? { unreadStoredReports } : {}),
            completedAt: now()
          },
          targeted ? undefined : response.troubledRaidIds,
          settledTierZones
        );

        // A targeted search settles nothing. It parsed only the kills it
        // found, not the tier's stored ones, so it cannot vouch for the tier
        // in any domain; the marks already stored stand as they are.
        if (targeted) return;

        // A settled Raider.IO tier is marked read only once a complete publish
        // holds everything its kill list named: a partial one carries stale
        // rows forward, and a short phase left logged kills unanswered. A
        // lost mark only asks the tier again.
        const backCatalogue = verified?.backCatalogueTierOrdinals ?? [];
        if (
          !incomplete &&
          raiderIoPhaseRan &&
          raiderIoShortfall === null &&
          backCatalogue.length > 0
        ) {
          await evidence
            .markRaiderIoTierReads?.(run.key, backCatalogue, now())
            .catch(() => failedAt("tier_marks"));
        }

        // Marked only after publication succeeded. A mark that outlived a
        // failed publish would stop the tier being collected while nothing
        // was stored for it.
        const marks = terminalTiersFrom({
          at: now(),
          settleMs: options.killSettleMs,
          kills: [...allKills.values()],
          scanSkipped: response.scanSkipped === true,
          scanLimitation: response.limitation?.code ?? null,
          troubledRaidIds: response.troubledRaidIds,
          unreadRaidIds: unreadStoredReports.raidIds,
          settledTierZones
        });
        record.terminalTierCount = marks.length;
        if (marks.length > 0) {
          await evidence.markTerminalTiers(run.key, marks, now());
        }
      } catch (error) {
        // The gateway can reject after it has emitted progress callbacks.
        // Drain their chain before settling the run so no late write escapes.
        await phaseWrites.catch(() => undefined);
        const aborted = activeContext.signal.aborted;
        if (aborted) await phaseLedger?.cancelActive();
        record.outcome = aborted
          ? "cancelled"
          : isPointsBudgetRefusal(error)
            ? "points_budget_low"
            : "unexpected_error";
        // Recorded for every caught error, not only the unexplained ones: the
        // outcome says which branch was taken, and this says what was thrown
        // to get there. Bounded to an error class and a code-authored
        // identifier -- see `errorFields` -- so no message text reaches a log.
        const { errorName, errorCode } = errorFields(error);
        record.errorName = errorName;
        record.errorCode = errorCode;

        // What this attempt cost is half the decision, so measure it before
        // deciding -- unless the run was cancelled, where the abort would only
        // reject this call too.
        if (
          !aborted &&
          state.collectionBegan &&
          record.pointsSpentByRun === null &&
          state.sampleSpend
        ) {
          await state.sampleSpend();
        }

        const decision = evidenceRetryDecision({
          classification: classifyEvidenceFailure(error, { aborted }),
          attempt: activeContext.attempt,
          maxAttempts: activeContext.maxAttempts,
          pointsSpent: record.pointsSpentByRun,
          collectionBegan: state.collectionBegan,
          costCeiling: options.retryCostCeiling
        });
        record.retryDecision = decision.action;
        record.retryReason = decision.reason;

        if (decision.action !== "retry" && !aborted)
          await phaseLedger?.failActive("collection_failed");

        // Rethrowing is what schedules the retry. A run this attempt never
        // claimed has nothing to publish onto either way.
        if (decision.action === "retry" || state.claimedRunId === undefined) {
          throw error;
        }
        await publishStopped(state, state.claimedRunId);
      } finally {
        // Outside the logger guard: the cost row stores it too, and a handler
        // built without a logger still ran for as long as it ran.
        record.durationMs = Math.max(0, Math.round(monotonic() - observedAt));
        if (options.logger) {
          // Only an unexplained error is a failure: a cancelled run or one
          // the points gate refused ended as designed.
          const line = { ...record, ...scope.totals() };
          if (record.outcome === "unexpected_error") options.logger.warn(line);
          else options.logger.info(line);
        }
        const announced = state.announced;
        // Only a terminal outcome is announced (#875). An attempt that will be
        // retried -- a points-budget refusal, a cancelled deploy, a transient
        // failure -- is not how the run ended. The last attempt is terminal
        // whatever its decision says: there is no retry left to schedule.
        const willRetry =
          record.retryDecision === "retry" &&
          activeContext.attempt < activeContext.maxAttempts;
        if (announced && !willRetry) {
          // Read from `record`, so the announcement and the log can never
          // disagree about how the run ended.
          await bestEffort(
            () =>
              options.evidenceRunNotifier?.finished({
                runId: job.runId,
                region: announced.region,
                realm: announced.realm,
                name: announced.name,
                attempt: activeContext.attempt,
                outcome: record.outcome,
                limitationCode: record.limitationCode,
                parseLimitationCode: record.parseLimitationCode,
                pointsSpent: record.pointsSpentByRun,
                ...(record.retryDecision
                  ? { retryDecision: record.retryDecision }
                  : {}),
                retryReason: record.retryReason
              }),
            announcementFailed(state, "finished")
          );
        }
        // Last on every path, and skipped outright on an abort. #309 gives a
        // cancelled run a deliberately tight budget to record its outcome
        // before the container goes, and the catch above already spends one
        // database write inside it. A lost cost row costs a sample; a lost
        // outcome costs the run, so this never competes for that window. The
        // row `openCost` left says the attempt ran, and the sweep closes it.
        if (state.claimedRunId !== undefined && !activeContext.signal.aborted) {
          await recordCost(state, state.claimedRunId);
        }
      }
    }
  };
}

export type ApplicantEvidenceJobHandler = ReturnType<
  typeof createApplicantEvidenceJobHandler
>;
