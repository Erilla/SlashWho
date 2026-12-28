import {
  parseApplicantDossier,
  type ApplicantDossier as ContractApplicantDossier,
  type CollectionPhase,
  type DossierTierSearch,
  type EvidenceRunProgressResponse,
  type ValidatedApplicantDossier
} from "@slashwho/contracts";
import { reportWebRejoins } from "./group-merge-alert";
import {
  isUpstreamFailure,
  type UpstreamFailureCode,
  type UpstreamFailureKind
} from "@slashwho/upstream-http";

import { logFailure, type StructuredLogger } from "./log-levels";
import { currentCorrelationId } from "./throttle-attribution";
import { evidenceRunPriority } from "@slashwho/database/evidence-priority";
import type {
  CallerCharge,
  CharacterGroupMerge,
  DiscoveryQueue,
  EvidenceReservationResult,
  CompletedCharacterEvidence,
  CompletedEvidenceSelection,
  DossierCharacterEvidence,
  EvidenceRunCredentials,
  EvidenceRunPhase,
  EvidenceRunProgress,
  EvidenceRunWait,
  GroupRead,
  RecentDossierSearch,
  Repositories,
  StoredBossEvidence,
  StoredCharacterMythicKill,
  StoredCharacterMythicWipe,
  StoredCharacterTierBestParse,
  StoredSnapshot
} from "@slashwho/database";
import {
  groupMemberFacts,
  MAX_CONTINUATION_NON_PROGRESS_CYCLES
} from "@slashwho/domain";
import {
  buildApplicantDossier,
  collectGuildRaidNights,
  collectKilledWithMarks,
  dossierBossDetail,
  formatCharacterDisplayName,
  canonicalCharacterId,
  groupPageMembers,
  isFresh,
  hasFailureBackoff,
  isAccountWideCuttingEdgeAchievement,
  parseApplicantCharacterUrl,
  summariseDossierRaids,
  summarizeLimitationEncounters,
  toRaiderIoUrl,
  type CharacterKey,
  type DossierBossDetail,
  type DossierCuttingEdgeEvidence,
  type DossierKillEvidence,
  type DossierWipeEvidence,
  type DossierTierBestParse,
  type DossierLimitation,
  type DossierRaiderIoFirstKill
} from "@slashwho/domain";
import type { BlizzardGateway } from "@slashwho/blizzard";
import type { RaiderIoGateway } from "@slashwho/raiderio";

import { isAbort } from "./abort";
import type { ApplicationConfig } from "./config";
import { encryptCredential } from "./credential-encryption";
import { collectionProgress } from "./collection-progress";
import {
  isRootOnlyVersion,
  publishedVersion,
  type SnapshotKey
} from "./dossier-version";
import {
  createDossierGateways,
  PROVIDER_TIMEOUT_MS,
  type DossierGatewayOverrides,
  type WclCredentials
} from "./dossier-gateways";
import {
  blizzardLimitationCode,
  contractLimitation,
  limitation,
  mergeLimitations,
  retryAfterAt
} from "./dossier-limitations";
import { yieldToEventLoop } from "./event-loop-yield";
import { fullEvidencePhasePlan } from "./evidence-phase-ledger";
import { isTimeout } from "./rankings-failure-counts";
import {
  restoreMissingHistoricRanks,
  type StoredRankKillEvidence
} from "./historic-ranks";
import {
  refreshCharacter,
  type RefreshCharacterResult
} from "./refresh-character";
import {
  searchDossierTier,
  type SearchDossierTierResult
} from "./search-dossier-tier";
import { resolveSubjects, type DossierSubject } from "./dossier-subjects";
import { dossierRaiderIoFirstKill } from "./raiderio-first-kill-evidence";
import {
  TIER_SEARCH_SPACING_MS,
  tierSearchStates,
  type TierSearchSubject
} from "./tier-search";

/**
 * How an initial read's Raider.IO character check failed, as a closed name for
 * the `http_request` record (#859). `timeout` is either deadline, the client's
 * own or this read's; `unexpected` is anything but a provider failure.
 */
function characterFailure(
  error: unknown
): UpstreamFailureKind | UpstreamFailureCode | "unexpected" {
  if (isTimeout(error)) return "timeout";
  if (!isUpstreamFailure(error)) return "unexpected";
  if (error.kind !== "transient") return error.kind;
  // The Raider.IO client marks its own deadline with this, not `failureCode`.
  if ("rankingTimeout" in error && error.rankingTimeout === true)
    return "timeout";
  return error.failureCode ?? error.kind;
}

/**
 * How long after a collection a manual refresh does the light path instead.
 * Deliberately invisible: pressing inside it still looks for a new raid night
 * rather than refusing.
 */
const REFRESH_COOLDOWN_MS = 15 * 60 * 1000;
import type { createConcurrencyLimiter } from "./concurrency";
import { measuredRepositories } from "./measured-repositories";
import { staleReadNeedsOnlyNewestPage } from "./settled-collection";
import type { ExcludeFromBucket, MeasurementScope } from "./measurement";
import type {
  CreateSearchCommand,
  CreateSearchResult,
  SearchService
} from "./search-service";

export type { DossierGatewayOverrides } from "./dossier-gateways";

export type CreateDossierCommand = CreateSearchCommand;
export type CreateDossierResult = CreateSearchResult;
export type ReadDossierResult =
  { kind: "ready"; dossier: ValidatedApplicantDossier } | { kind: "not_ready" };
/**
 * One boss's evidence panel (#827). `stale` is any version but the one the
 * dossier has now, whether older, unknown or malformed.
 */
export type ReadBossEvidenceResult =
  | {
      kind: "ready";
      evidence: DossierBossDetail & Readonly<{ publishedVersion: string }>;
    }
  | { kind: "stale" }
  | { kind: "not_found" }
  | { kind: "not_ready" };

/** What a stored-only read tells the bot about one character's evidence. */
export type StoredDossierLimitation = {
  code: ContractApplicantDossier["limitations"][number]["code"];
  affects: ContractApplicantDossier["limitations"][number]["affects"];
  character: CharacterKey | null;
  recovery: "automatic" | "none";
};

export type StoredDossierEvidence = Readonly<{
  key: CharacterKey;
  evidenceState: DossierEvidenceState;
  completedAt: Date | null;
  limitations: readonly StoredDossierLimitation[];
}>;

export type StoredDossierSnapshotState = "complete" | "partial" | null;

/**
 * The stored-only read behind the bot summary. `collecting` is returned when
 * the character has no snapshot of its own yet; the subjects are still listed
 * so a declared but undiscovered character is visible as pending.
 */
export type StoredDossierRead =
  | { kind: "not_found" }
  | {
      kind: "collecting";
      subjects: readonly DossierSubject[];
      evidence: readonly StoredDossierEvidence[];
      limitations: readonly { recovery: "automatic" | "none" }[];
    }
  | {
      kind: "ready";
      dossier: ContractApplicantDossier;
      snapshotId: string;
      snapshotState: Exclude<StoredDossierSnapshotState, null>;
      snapshotLimitationCode: string | null;
      lastCollectedAt: Date | null;
      kills: readonly DossierKillEvidence[];
      subjects: readonly DossierSubject[];
      pendingKeys: readonly CharacterKey[];
      evidence: readonly StoredDossierEvidence[];
      limitations: readonly { recovery: "automatic" | "none" }[];
      cuttingEdgesRestored: boolean;
      evidenceRunIds: readonly string[];
      activeDiscovery: boolean;
    };

export type StoredDossierStatus =
  | { kind: "not_found" }
  | {
      kind: "ok";
      snapshotId: string | null;
      snapshotState: StoredDossierSnapshotState;
      snapshotLimitationCode: string | null;
      lastCollectedAt: Date | null;
      evidence: readonly StoredDossierEvidence[];
      limitations: readonly { recovery: "automatic" | "none" }[];
      evidenceRunIds: readonly string[];
      activeDiscovery: boolean;
    };
/**
 * The two reads that can reserve collection: `readInitial`, the root-only
 * answer while discovery runs, and an ordinary `read`.
 */
type DossierReadOrigin = "dossier_initial" | "dossier_read";
/** `missing` covers a link another reviewer has already removed. */
export type ConnectedCharacterExclusionResult =
  | { kind: "updated" }
  | { kind: "missing" }
  | { kind: "invalid"; code: "invalid_character_url" };
export type ConnectedCharacterRemovalResult =
  | { kind: "removed" }
  | { kind: "missing" }
  | { kind: "invalid"; code: "invalid_character_url" };

/**
 * "Not the same person" and its undo (#903). `missing` alike for a character
 * that is not on the page, is suppressed or was never rejected there, so the
 * routes are no oracle. `unavailable` is a cut that did not split, rolled
 * back: safe to retry once.
 */
export type ConnectedCharacterRejectionResult =
  | { kind: "rejected" }
  | { kind: "undone" }
  | { kind: "missing" }
  | { kind: "unavailable" }
  | { kind: "invalid"; code: "invalid_character_url" };

/**
 * `RejectionDidNotSplitError`, matched by code through any `cause` chain:
 * this package imports only the database package's types.
 */
function isRejectionDidNotSplit(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if ((current as { code?: unknown }).code === "rejection_did_not_split")
      return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export interface ApplicantDossierService {
  rejectConnectedCharacter(
    root: CharacterKey,
    input: { characterUrl: string },
    scope?: MeasurementScope
  ): Promise<ConnectedCharacterRejectionResult>;
  undoConnectedCharacterRejection(
    root: CharacterKey,
    input: { characterUrl: string },
    scope?: MeasurementScope
  ): Promise<ConnectedCharacterRejectionResult>;
  addHistoricAlias(
    root: CharacterKey,
    character: CharacterKey,
    alias: CharacterKey,
    scope?: MeasurementScope
  ): Promise<"added" | "duplicate" | "self" | "missing">;
  removeHistoricAlias(
    root: CharacterKey,
    character: CharacterKey,
    alias: CharacterKey,
    scope?: MeasurementScope
  ): Promise<"removed" | "missing">;
  start(
    input: CreateDossierCommand,
    scope?: MeasurementScope
  ): Promise<CreateDossierResult>;
  /**
   * The characters most recently searched through `start`, one row each,
   * for the landing page.
   */
  listRecentSearches(
    limit: number,
    scope?: MeasurementScope
  ): Promise<readonly RecentDossierSearch[]>;
  addConnectedCharacter(
    root: CharacterKey,
    input: CreateDossierCommand,
    scope?: MeasurementScope
  ): Promise<CreateSearchResult | { kind: "linked" | "duplicate" }>;
  readInitial(
    key: CharacterKey,
    signal?: AbortSignal,
    overrides?: DossierGatewayOverrides,
    scope?: MeasurementScope
  ): Promise<ReadDossierResult>;
  read(
    key: CharacterKey,
    signal?: AbortSignal,
    overrides?: DossierGatewayOverrides,
    scope?: MeasurementScope
  ): Promise<ReadDossierResult>;
  /**
   * One boss's reports, rosters and wiped nights, for a dossier already read
   * at `version`. Stored evidence only: it reserves nothing and calls no
   * provider.
   */
  readBossEvidence(
    key: CharacterKey,
    boss: Readonly<{ raidId: string; bossId: string }>,
    version: string,
    scope?: MeasurementScope
  ): Promise<ReadBossEvidenceResult>;
  setConnectedCharacterExclusion(
    root: CharacterKey,
    input: { characterUrl: string; excluded: boolean },
    scope?: MeasurementScope
  ): Promise<ConnectedCharacterExclusionResult>;
  removeConnectedCharacter(
    root: CharacterKey,
    input: { characterUrl: string },
    scope?: MeasurementScope
  ): Promise<ConnectedCharacterRemovalResult>;
  /**
   * Re-collects one character on demand, without the evidence-version bump
   * that would sweep every character at once.
   */
  refreshCharacter(
    key: CharacterKey,
    scope?: MeasurementScope,
    overrides?: DossierGatewayOverrides,
    beforeReserve?: () => Promise<
      { allowed: true } | { allowed: false; retryAfterSeconds: number }
    >
  ): Promise<RefreshCharacterResult>;
  /**
   * Forgets every terminal mark for one character, so its history is collected
   * again over as many runs as the points allowance allows.
   *
   * Operator-only, and deliberately not reachable from the unauthenticated
   * dossier refresh route: one press there costs one run, and a rebuild costs
   * a whole history.
   */
  rebuildCharacter(
    key: CharacterKey,
    scope?: MeasurementScope
  ): Promise<RefreshCharacterResult>;
  /**
   * Queues one explicit search of a tier (#435), keyed by the Journal raid id
   * the dossier shows it under, for every included character of the dossier
   * (#449): each keeps its own reservation, cap, cooldown and run.
   */
  searchTier(
    key: CharacterKey,
    raidId: string,
    scope?: MeasurementScope,
    overrides?: DossierGatewayOverrides,
    /** The caller's slot the press costs if it creates a run (#852). */
    charge?: CallerCharge
  ): Promise<SearchDossierTierResult>;
  /** Backend-only progress projection for the dossier and operator monitor. */
  readEvidencePhases?(runId: string): Promise<readonly EvidenceRunPhase[]>;
  /**
   * Where each of these evidence runs has got to, for a page watching a
   * dossier's collection (#690). One query, and none of the dossier's
   * assembly: no reservation, no provider call.
   */
  readEvidenceRunProgress(
    ids: readonly string[],
    scope?: MeasurementScope,
    /** `tierSearch` also says which runs are waiting for the allowance. */
    options?: Readonly<{ tierSearch?: boolean }>
  ): Promise<EvidenceRunProgressResponse["runs"]>;
  /**
   * The bot summary's source: the dossier assembled from stored evidence only.
   * No reservation, provider call, publish or repair.
   */
  readStored(
    key: CharacterKey,
    scope?: MeasurementScope
  ): Promise<StoredDossierRead>;
  /** The bot's cheap poll, from the same stored evidence. */
  readStatus(
    key: CharacterKey,
    scope?: MeasurementScope
  ): Promise<StoredDossierStatus>;
}

const isDeferred = (run: EvidenceRunProgress) =>
  run.deferred && ACTIVE_RUN_STATUSES.has(run.status);

/** The longest a page waits to learn when a deferred search is next tried. */
const ALLOWANCE_WAIT_READ_MS = 500;

async function withinWaitRead<T>(read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("allowance_wait_read_timeout")),
          ALLOWANCE_WAIT_READ_MS
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Which tier searches are waiting for the hourly allowance, and until when
 * (#853). The times are a courtesy on a read that is not about them, so they
 * may neither fail nor hold it up: when they cannot be had in time, a
 * deferred run is still reported as waiting, with no time. `progress` is the
 * runs' own state where the caller has already read it.
 */
async function readAllowanceWaits(
  repositories: Pick<Repositories, "evidence" | "evidenceWaits">,
  runIds: readonly string[],
  logger: Pick<StructuredLogger, "warn"> | undefined,
  progress?: readonly EvidenceRunProgress[]
): Promise<readonly EvidenceRunWait[]> {
  const failed = (stage: string) => (error: unknown) => {
    logFailure(
      logger,
      { event: "tier_search_state_read_failed", stage },
      error
    );
    return null;
  };
  const store = repositories.evidenceWaits;
  if (!store) return [];
  const waits = await withinWaitRead(async () =>
    store.allowanceWaits(runIds)
  ).catch(failed("allowance_waits"));
  if (waits) return waits;
  const known =
    progress ??
    (await withinWaitRead(
      async () =>
        (await repositories.evidence.readRunProgress?.(runIds, new Date())) ??
        []
    ).catch(failed("allowance_waits_fallback"))) ??
    [];
  return known
    .filter(isDeferred)
    .map((run) => ({ runId: run.id, retryAt: null }));
}

/**
 * A run's progress as the page sees it. The version is the status, any
 * deferral and every step's state, so it moves exactly when a re-read of the
 * dossier would show something new: a step starting or finishing, a deferral
 * the row reports, or the run publishing. A deferred run is waiting, not
 * collecting, however its status reads.
 */
export function evidenceRunProgressView(
  progress: EvidenceRunProgress,
  wait?: EvidenceRunWait
): EvidenceRunProgressResponse["runs"][number] {
  return {
    ...(wait ? { waitingUntil: wait.retryAt?.toISOString() ?? null } : {}),
    id: progress.id,
    key: progress.key,
    collectionProgress: collectionProgress(progress.phases),
    evidenceState:
      progress.status === "complete"
        ? "complete"
        : ACTIVE_RUN_STATUSES.has(progress.status)
          ? progress.status === "running"
            ? "scanning"
            : "waiting"
          : "partial",
    state: !ACTIVE_RUN_STATUSES.has(progress.status)
      ? "settled"
      : progress.status === "running" && !progress.deferred
        ? "running"
        : "queued",
    version: [
      progress.deferred ? `${progress.status}-deferred` : progress.status,
      ...progress.phases.map(
        (phase) => `${phase.id}:${phase.state}:${phase.limitationCode ?? ""}`
      )
    ].join(":")
  };
}

type DossierEvidenceState = "waiting" | "scanning" | "complete" | "partial";
type EvidenceResult = Readonly<{
  kills: readonly StoredRankKillEvidence[];
  wipes: readonly DossierWipeEvidence[];
  tierBests: readonly DossierTierBestParse[];
  raiderIoFirstKills: readonly DossierRaiderIoFirstKill[];
  cuttingEdges: readonly DossierCuttingEdgeEvidence[] | null;
  /** Whether the completed run actually collected account-wide Cutting Edge. */
  cuttingEdgesCollected: boolean;
  warcraftLogsComplete: boolean;
  limitations: readonly DossierLimitation[];
  evidenceState: DossierEvidenceState;
  /**
   * When a read may next collect over fresh evidence: the last run's retry
   * time, past which its evidence stops counting as fresh.
   */
  resumesAt: Date | null;
  /** When this character's evidence last finished collecting. */
  collectedAt: Date | null;
}>;
type CuttingEdgeEvidenceResult = Readonly<{
  cuttingEdges: readonly DossierCuttingEdgeEvidence[];
  limitations: readonly DossierLimitation[];
}>;

/**
 * A stored kill the dossier shows no parse for. Not "any metric unavailable":
 * every fight starts all three unavailable and only a ranking row makes one
 * available, so a DPS kill with a good damage parse still carries an
 * unavailable healing metric. Counting that would name nearly every kill.
 */
function hasNoParse(kill: StoredCharacterMythicKill): boolean {
  const { damage, healing, bossDamage } = kill.performance;
  return [damage, healing, bossDamage].every(
    (metric) => metric.state === "unavailable"
  );
}

/** The queried identity, when the evidence is shown under another (#721). */
function loggedAsOf(
  queried: CharacterKey,
  character: CharacterKey
): { loggedAs?: CharacterKey } {
  return canonicalCharacterId(queried) === canonicalCharacterId(character)
    ? {}
    : { loggedAs: queried };
}

function cachedKill(
  kill: StoredCharacterMythicKill,
  character: CharacterKey,
  queried: CharacterKey
): StoredRankKillEvidence {
  return {
    raidId: kill.raidId,
    raidName: kill.raidName,
    bossId: kill.bossId,
    bossName: kill.bossName,
    journalBossId: kill.journalBossId,
    bossOrder: kill.bossOrder,
    character,
    ...loggedAsOf(queried, character),
    killedAt: kill.killedAt,
    guild: kill.guild ? { ...kill.guild, region: character.region } : null,
    uploader: kill.uploader ?? null,
    historicWorldRank: kill.historicWorldRank ?? null,
    rankLookup: {
      killId: kill.id,
      checkedAt: kill.historicRankCheckedAt ?? null
    },
    reportUrl: kill.fightUrl,
    performance: kill.performance
  };
}

function cachedTierBest(
  tierBest: StoredCharacterTierBestParse,
  character: CharacterKey,
  queried: CharacterKey
): DossierTierBestParse {
  return {
    raidName: tierBest.raidName,
    bossName: tierBest.bossName,
    character,
    ...loggedAsOf(queried, character),
    rankingsUrl: tierBest.rankingsUrl,
    performance: tierBest.performance
  };
}

function cachedWipe(
  wipe: StoredCharacterMythicWipe,
  character: CharacterKey
): DossierWipeEvidence {
  return {
    raidId: wipe.raidId,
    raidName: wipe.raidName,
    bossId: wipe.bossId,
    bossName: wipe.bossName,
    journalBossId: wipe.journalBossId,
    bossOrder: wipe.bossOrder,
    character,
    attemptedAt: wipe.attemptedAt,
    reportUrl: wipe.fightUrl,
    guild: wipe.guild ? { ...wipe.guild, region: character.region } : null,
    uploader: wipe.uploader ?? null
  };
}

type GatherEvidenceOptions = {
  /** Which read this is, recorded on a run it reserves (#708). */
  origin: DossierReadOrigin;
  /** The dossier being read, recorded on a run it reserves. */
  root: CharacterKey;
  repositories: Pick<Repositories, "evidence">;
  queue: Pick<
    DiscoveryQueue,
    "enqueueCharacterEvidence" | "promoteCharacterEvidence"
  >;
  freshnessCutoff: Date;
  signal?: AbortSignal;
  wclCredentials?: WclCredentials | null | undefined;
  wclCredentialRef?:
    { accountId: string; credentialVersion: number } | undefined;
  encryptionKey: Buffer;
  /** The subject the evidence is shown under, when not `character` itself. */
  attributeTo?: CharacterKey;
};

/**
 * The Warcraft Logs key a reserved run carries to the worker. An account's
 * saved key travels by reference alone, and wins over the header copy the
 * same request resolved. A visitor's header key is stored only encrypted,
 * and the columns are cleared when the run publishes, fails or is abandoned.
 * Never logged: the plaintext exists only in the request's memory.
 */
function evidenceRunCredentials(
  overrides:
    | Pick<DossierGatewayOverrides, "wclCredentials" | "wclCredentialRef">
    | undefined,
  encryptionKey: Buffer
): EvidenceRunCredentials {
  if (overrides?.wclCredentialRef) return overrides.wclCredentialRef;
  const supplied = overrides?.wclCredentials;
  if (!supplied) return null;
  return {
    wclClientIdEncrypted: encryptCredential(supplied.clientId, encryptionKey),
    wclClientSecretEncrypted: encryptCredential(
      supplied.clientSecret,
      encryptionKey
    )
  };
}

type ScheduledEvidence = {
  reservation: EvidenceReservationResult<
    CompletedCharacterEvidence | CompletedEvidenceSelection
  >;
  lightRunId: string | null;
};

async function scheduleCharacterEvidence(
  character: DossierSubject,
  options: GatherEvidenceOptions
): Promise<ScheduledEvidence> {
  const store = options.repositories.evidence;
  // The request reading the dossier, so the run it queues can be joined to
  // its `http_request` line (#866). Undefined outside a request.
  const correlationId = currentCorrelationId();
  const request = {
    key: character.key,
    origin: options.origin,
    root: options.root,
    freshnessCutoff: options.freshnessCutoff,
    at: new Date(),
    correlationId,
    credentials: evidenceRunCredentials(options, options.encryptionKey),
    phasePlan: fullEvidencePhasePlan()
  };
  const reservation = store.reserveForScheduling
    ? await store.reserveForScheduling(
        request,
        async ({ completed, completedVersionCurrent, reads }) =>
          staleReadNeedsOnlyNewestPage({
            key: character.key,
            at: new Date(),
            completed,
            completedVersionCurrent,
            evidence: reads,
            loadKills: async () =>
              completed ? reads.completedSettlementKills(completed) : []
          })
      )
    : await store.reserve(request);
  let lightRunId: string | null = null;
  if (reservation.kind === "reserved") {
    // Stale evidence of a character with nothing left to collect needs only
    // the newest page, for a raid night since its last run (#540). A ranked
    // continuation is its own targeted run and keeps its mode.
    const light = store.reserveForScheduling
      ? reservation.run.lightRefresh === true
      : reservation.run.mode !== "tier_search" &&
        (await staleReadNeedsOnlyNewestPage({
          key: character.key,
          at: new Date(),
          completed: reservation.completed,
          loadKills: async () => {
            const completed = reservation.completed;
            if (!completed) return [];
            return "snapshotRunId" in completed
              ? await store.completedSettlementKills!(completed)
              : completed.kills;
          },
          completedVersionCurrent: reservation.completedVersionCurrent ?? false,
          evidence: options.repositories.evidence
        }));
    // Recorded before the job exists, so no read of the queued run sees it as
    // a full run that supersedes the last one's notices (#541).
    if (light && !store.reserveForScheduling)
      await options.repositories.evidence.markLightRefresh(reservation.run.id);
    const queueJobId = await options.queue.enqueueCharacterEvidence(
      reservation.run.id,
      {
        priority: evidenceRunPriority(reservation.run.origin ?? options.origin),
        enqueuedAt: new Date().toISOString(),
        correlationId,
        ...(light ? { mode: "light" as const } : {})
      }
    );
    await options.repositories.evidence.markEnqueued(
      reservation.run.id,
      queueJobId
    );
    if (light) lightRunId = reservation.run.id;
  }
  if (reservation.kind !== "reserved" && reservation.active) {
    const active = reservation.active;
    const priority = Math.max(
      evidenceRunPriority(active.origin ?? options.origin),
      evidenceRunPriority(options.origin)
    );
    if (active.queueJobId) {
      await options.queue.promoteCharacterEvidence(active.queueJobId, priority);
    } else if (active.status === "queued") {
      const jobId = await options.queue.enqueueCharacterEvidence(active.id, {
        priority,
        enqueuedAt: new Date().toISOString(),
        correlationId,
        mode: active.lightRefresh ? "light" : "full"
      });
      await store.markEnqueued(active.id, jobId);
    }
  }
  return { reservation, lightRunId };
}

/** The shortfalls a completed publication reports, without any live run. */
function completedLimitations(
  completed: CompletedCharacterEvidence | DossierCharacterEvidence | undefined,
  attributed: CharacterKey
): DossierLimitation[] {
  const limitations: DossierLimitation[] = [];
  const lastRun = completed?.run;
  if (lastRun?.limitationCode) {
    limitations.push(
      limitation(
        "warcraft_logs",
        attributed,
        lastRun.limitationCode,
        lastRun.completedAt ?? new Date(),
        lastRun.retryAfterAt
      )
    );
  }
  if (lastRun?.omittedInvalidTimestamp) {
    limitations.push(
      limitation(
        "warcraft_logs",
        attributed,
        "invalid_fight_timestamp",
        lastRun.completedAt ?? new Date()
      )
    );
  }
  if (lastRun?.parseLimitationCode) {
    // Every reason the run met, not only the one it is judged by: two
    // characters capped for different reasons read differently (#526).
    const missingParses = summarizeLimitationEncounters(
      (completed?.kills ?? []).filter(hasNoParse)
    );
    for (const code of new Set([
      lastRun.parseLimitationCode,
      ...(lastRun.parseLimitationCodesSeen ?? [])
    ])) {
      limitations.push({
        ...limitation(
          "warcraft_logs",
          attributed,
          code,
          lastRun.completedAt ?? new Date(),
          lastRun.retryAfterAt,
          missingParses
        ),
        // The code usually retries, but a report that is gone, or one no zone
        // ranks, schedules nothing (#850). Without a retry there is none to
        // promise.
        ...(code === "parse_unavailable" && lastRun.retryAfterAt === null
          ? { recovery: "none" as const }
          : {})
      });
    }
  }
  return limitations;
}

async function gatherCharacterEvidence(
  character: DossierSubject,
  options: GatherEvidenceOptions,
  scheduled?: ScheduledEvidence
): Promise<IdentityEvidence> {
  const attributed = options.attributeTo ?? character.key;
  const { reservation: metadata, lightRunId } =
    scheduled ?? (await scheduleCharacterEvidence(character, options));
  const completedMetadata = metadata.completed;
  // Hydrate exactly the publications selected by the locked reservation.
  const completedEvidence =
    completedMetadata && "snapshotRunId" in completedMetadata
      ? await options.repositories.evidence.hydrateDossierEvidence!(
          completedMetadata
        )
      : completedMetadata;
  const reservation = {
    ...metadata,
    completed: completedEvidence
  } as EvidenceReservationResult<
    CompletedCharacterEvidence | DossierCharacterEvidence
  >;
  const limitations: DossierLimitation[] = [];
  const completed = reservation.completed;
  // The same run `gathering` below is keyed on, so the steps describe exactly
  // the collection the row's spinner reports. A run this read just marked
  // light carries the mark here too.
  const activeRun =
    reservation.active && reservation.active.id === lightRunId
      ? { ...reservation.active, lightRefresh: true }
      : reservation.active;
  // What the last run fell short on is only current until the next full run
  // starts re-reading it. From then the row shows that collection and its
  // steps, and repeating the old shortfall beside it reads as today's news
  // about a read already being redone (#526). A tier search re-reads none of
  // it, and neither does a light refresh -- one page of history, bookmark
  // untouched -- so neither supersedes anything.
  const superseded =
    !!activeRun &&
    activeRun.id !== completed?.run.id &&
    activeRun.mode !== "tier_search" &&
    activeRun.lightRefresh !== true;
  limitations.push(
    ...completedLimitations(
      superseded ? undefined : (completed ?? undefined),
      attributed
    )
  );
  // The run that is collecting right now, not the last one that finished. A
  // points-budget refusal publishes nothing, so a deferral exists only here --
  // without this the reader sees an indefinite "collecting" and no reason for
  // it. `claim` clears the code, so it never describes a healthy attempt.
  const active = reservation.active;
  if (active?.limitationCode && active.id !== completed?.run.id) {
    limitations.push(
      limitation(
        "warcraft_logs",
        attributed,
        active.limitationCode,
        active.startedAt ?? active.createdAt,
        active.retryAfterAt
      )
    );
  }
  return {
    limitations,
    collectedAt: completed?.run.completedAt ?? null,
    snapshots: [
      {
        key: character.key,
        runId:
          completedMetadata && "snapshotRunId" in completedMetadata
            ? completedMetadata.snapshotRunId
            : (completed?.run.id ?? null)
      }
    ],
    ...encounterEvidence(completed, attributed, character.key),
    tierBests:
      completed?.tierBests.map((tierBest) =>
        cachedTierBest(tierBest, attributed, character.key)
      ) ?? [],
    cuttingEdges: completed?.cuttingEdgesCollected
      ? completed.cuttingEdges
      : null,
    cuttingEdgesCollected: completed?.cuttingEdgesCollected === true,
    // Negative conclusions rest on the history scan, which `limitationCode`
    // reports. A run whose only shortfall is its parse budget, or its
    // Raider.IO logged-encounter reads (#732), scanned the whole history and
    // publishes `partial` to say so, so requiring `complete` here would
    // silently withdraw conclusions the evidence still supports. A run whose
    // scan was skipped scanned nothing, so it never supports one, whatever
    // else it names.
    warcraftLogsComplete:
      reservation.kind === "fresh" &&
      (completed?.run.status === "complete" ||
        (completed?.run.status === "partial" &&
          completed.run.killScanSkipped !== true &&
          (completed.run.parseLimitationCode !== null ||
            completed.run.raiderIoLimitationCode != null))) &&
      completed.run.limitationCode === null &&
      completed.wipeCapable,
    // Keyed on the run, not on `kind`: a refresh forces a collection past the
    // freshness window, so the read that should report "Collecting..." is
    // exactly the one whose stored evidence is still fresh. `evidenceState`
    // below stays keyed on `kind` -- fresh evidence does not become incomplete
    // because a refresh is running over it.
    gathering: reservation.active !== null,
    activeRunIds: reservation.active ? [reservation.active.id] : [],
    collectionProgress: activeRun
      ? collectionProgress(
          (await options.repositories.evidence.listPhases?.(activeRun.id)) ?? []
        )
      : [],
    // Either of two things adds to fresh evidence without a refresh: the last
    // run's own retry, and a capped tier search continuing its walk.
    resumesAt:
      reservation.kind === "fresh"
        ? earliest(
            completed?.run.retryAfterAt ?? null,
            reservation.tierSearchResumesAt ?? null
          )
        : null,
    evidenceState:
      reservation.kind === "fresh"
        ? completed?.run.status === "partial"
          ? "partial"
          : "complete"
        : reservation.run.status === "running"
          ? "scanning"
          : "waiting"
  };
}

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "retrying"
]);

function earliest(...times: readonly (Date | null)[]): Date | null {
  return times.reduce<Date | null>(
    (soonest, time) =>
      time !== null && (soonest === null || time < soonest) ? time : soonest,
    null
  );
}

const EVIDENCE_STATE_SEVERITY: Readonly<Record<DossierEvidenceState, number>> =
  { complete: 0, partial: 1, scanning: 2, waiting: 3 };

function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string | null) {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = keyOf(item);
    if (key === null) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * One subject's evidence from the collections of every key it is known by
 * (#423), already attributed to the subject. The first result is the
 * subject's own. A fight both names were read from counts once, a shortfall
 * on any collection holds the subject back from negative conclusions, and the
 * least settled state is the one shown.
 */
type IdentityEvidence = EvidenceResult & {
  gathering: boolean;
  /** The runs collecting right now, which the page watches (#690). */
  activeRunIds: readonly string[];
  collectionProgress: readonly CollectionPhase[];
  /** The publication each of the subject's names was read from. */
  snapshots: readonly SnapshotKey[];
};

/** The evidence a boss's kills and wipes are built from. */
type EncounterEvidence = Pick<
  EvidenceResult,
  "kills" | "wipes" | "raiderIoFirstKills"
>;

/** One key's stored encounters, attributed to the subject they are shown under. */
function encounterEvidence(
  stored:
    | Pick<StoredBossEvidence, "kills" | "wipes">
    | CompletedCharacterEvidence
    | DossierCharacterEvidence
    | null
    | undefined,
  attributed: CharacterKey,
  queried: CharacterKey
): EncounterEvidence {
  const firstKills =
    stored && "raiderIoFirstKills" in stored
      ? stored.raiderIoFirstKills
      : undefined;
  return {
    kills:
      stored?.kills.map((kill) => cachedKill(kill, attributed, queried)) ?? [],
    wipes: stored?.wipes.map((wipe) => cachedWipe(wipe, attributed)) ?? [],
    raiderIoFirstKills:
      firstKills?.map((kill) => dossierRaiderIoFirstKill(kill, attributed)) ??
      []
  };
}

/** Every name's encounters as the subject's own, the subject's own name first. */
function mergeEncounterEvidence(
  results: readonly EncounterEvidence[]
): EncounterEvidence {
  return {
    kills: uniqueBy(
      results.flatMap((item) => item.kills),
      (kill) =>
        kill.reportUrl === null ? null : `${kill.bossId}\0${kill.reportUrl}`
    ),
    wipes: uniqueBy(
      results.flatMap((item) => item.wipes),
      (wipe) => `${wipe.bossId}\0${wipe.reportUrl}`
    ),
    // Every name's collection is attributed to the subject, so one first kill
    // per boss: the subject's own name first.
    raiderIoFirstKills: uniqueBy(
      results.flatMap((item) => item.raiderIoFirstKills),
      (kill) => `${kill.raidSlug}\0${kill.bossSlug}`
    )
  };
}

function mergeIdentityEvidence(
  results: readonly IdentityEvidence[]
): IdentityEvidence {
  const [own, ...others] = results;
  if (!own) throw new Error("identity_evidence_missing");
  if (others.length === 0) return own;
  const collected = results.flatMap((item) =>
    item.collectedAt ? [item.collectedAt.getTime()] : []
  );
  return {
    ...mergeEncounterEvidence(results),
    snapshots: results.flatMap((item) => item.snapshots),
    tierBests: results.flatMap((item) => item.tierBests),
    cuttingEdges: own.cuttingEdges,
    cuttingEdgesCollected: results.every((item) => item.cuttingEdgesCollected),
    warcraftLogsComplete: results.every((item) => item.warcraftLogsComplete),
    limitations: mergeLimitations(results.flatMap((item) => item.limitations)),
    evidenceState: results.reduce(
      (state, item) =>
        EVIDENCE_STATE_SEVERITY[item.evidenceState] >
        EVIDENCE_STATE_SEVERITY[state]
          ? item.evidenceState
          : state,
      own.evidenceState
    ),
    collectedAt:
      collected.length === 0 ? null : new Date(Math.min(...collected)),
    // The soonest any name resumes: that read is the one that changes the row.
    resumesAt: earliest(...results.map((item) => item.resumesAt)),
    gathering: results.some((item) => item.gathering),
    activeRunIds: results.flatMap((item) => item.activeRunIds),
    // One row shows one collection's steps: the subject's own while it runs,
    // otherwise whichever other name is still collecting.
    collectionProgress:
      results.find((item) => item.gathering)?.collectionProgress ?? []
  };
}

/**
 * One stored publication as the dossier would show it, with no reservation and
 * no provider call. A character with no completed evidence is `waiting`, which
 * is what keeps a declared but undiscovered character from publishing early.
 */
async function storedEvidenceFor(
  key: CharacterKey,
  repositories: Pick<Repositories, "evidence">,
  attributed: CharacterKey
): Promise<IdentityEvidence> {
  const completed = await repositories.evidence.getDossierEvidence(key);
  return {
    limitations: completedLimitations(completed ?? undefined, attributed),
    collectedAt: completed?.run.completedAt ?? null,
    snapshots: [{ key, runId: completed?.snapshotRunId ?? null }],
    ...encounterEvidence(completed, attributed, key),
    tierBests:
      completed?.tierBests.map((tierBest) =>
        cachedTierBest(tierBest, attributed, key)
      ) ?? [],
    cuttingEdges: completed?.cuttingEdgesCollected
      ? completed.cuttingEdges
      : null,
    cuttingEdgesCollected: completed?.cuttingEdgesCollected === true,
    // The same negative-conclusion rule as a live read, minus the freshness
    // reservation: only a run that scanned the history and reported no
    // shortfall supports a negative.
    warcraftLogsComplete:
      completed !== null &&
      (completed.run.status === "complete" ||
        (completed.run.status === "partial" &&
          completed.run.killScanSkipped !== true &&
          (completed.run.parseLimitationCode !== null ||
            completed.run.raiderIoLimitationCode != null))) &&
      completed.run.limitationCode === null &&
      completed.wipeCapable,
    gathering: false,
    activeRunIds: [],
    collectionProgress: [],
    resumesAt: completed?.run.retryAfterAt ?? null,
    evidenceState: !completed
      ? "waiting"
      : completed.run.status === "partial"
        ? "partial"
        : "complete"
  };
}

/**
 * Stored evidence for every subject, merging the names that share a Warcraft
 * Logs identity. A suppressed alias is skipped; a suppressed subject is
 * filtered out before assembly, because this loader has no suppression filter.
 */
async function readStoredEvidence(
  subjects: readonly DossierSubject[],
  repositories: Pick<Repositories, "evidence" | "suppressions">,
  at: Date
): Promise<IdentityEvidence[]> {
  return Promise.all(
    subjects.map(async (character) => {
      const keys: CharacterKey[] = [];
      for (const key of [
        character.key,
        ...(character.warcraftLogsAliases ?? [])
      ]) {
        if (!(await repositories.suppressions.isActive(key, at)))
          keys.push(key);
      }
      if (keys.length === 0) {
        // A suppression can land between the subject filter and this read. A
        // vanished alias is waiting, not a 500.
        return {
          limitations: [],
          collectedAt: null,
          snapshots: [],
          kills: [],
          wipes: [],
          tierBests: [],
          raiderIoFirstKills: [],
          cuttingEdges: null,
          cuttingEdgesCollected: false,
          warcraftLogsComplete: false,
          gathering: false,
          activeRunIds: [],
          collectionProgress: [],
          resumesAt: null,
          evidenceState: "waiting"
        };
      }
      return mergeIdentityEvidence(
        await Promise.all(
          keys.map((key) => storedEvidenceFor(key, repositories, character.key))
        )
      );
    })
  );
}

type CuttingEdgeOutcome =
  | Readonly<{
      kind: "evidence";
      supported: readonly DossierCuttingEdgeEvidence[];
      /** True when this subject alone settles the account for the tail. */
      establishes: boolean;
    }>
  | Readonly<{ kind: "limitation"; limitation: DossierLimitation }>
  | Readonly<{ kind: "abort"; error: unknown }>;

/**
 * Two phases rather than one serial loop.
 *
 * The sequencing this replaces was protecting one thing: once a subject
 * yields an account-wide achievement, the remaining `fingerprint` subjects
 * are redundant. But the two halves of that rule are asymmetric. Only
 * `fingerprint` subjects are ever skipped, while every source except
 * `claimed` can establish the account. So every non-`fingerprint` subject is
 * a pure producer of the flag and never a consumer of it: nothing it learns
 * depends on what ran before it, and serialising them buys nothing.
 *
 * Phase 1 therefore fans all non-`fingerprint` subjects out under the shared
 * provider limiter. Phase 2 keeps the `fingerprint` tail sequential, because
 * each of those can still establish the account for the rest -- and skips it
 * outright when phase 1 already did, which saves the calls rather than
 * merely reordering them.
 */
async function gatherCuttingEdgeEvidence(
  subjects: readonly DossierSubject[],
  options: {
    blizzard: Pick<BlizzardGateway, "getCompletedAchievements">;
    stored: readonly (readonly DossierCuttingEdgeEvidence[] | null)[];
    concurrency: ReturnType<typeof createConcurrencyLimiter>;
    signal?: AbortSignal;
    /** Use the stored achievements only; never call Blizzard. */
    storedOnly?: boolean;
    logger?: Pick<StructuredLogger, "warn"> | undefined;
  }
): Promise<CuttingEdgeEvidenceResult> {
  // Failures by limitation code, logged once for the read after the batch
  // settles: a Blizzard outage would otherwise write one identical line per
  // character, up to the character ceiling. `not_found` is left out: a 404
  // is Blizzard's answer for a profile that is gone or hidden, not a failure,
  // and the cache does not keep failures, so it would warn on every read.
  const failures = new Map<string, { count: number; error: unknown }>();

  // Never throws: an abort is returned as an outcome so a concurrent batch
  // can be settled in full before it is rethrown. A bare rethrow would leave
  // this subject's siblings in flight and their rejections unhandled.
  async function read(
    character: DossierSubject,
    index: number
  ): Promise<CuttingEdgeOutcome> {
    try {
      const achievements = options.storedOnly
        ? (options.stored[index] ?? [])
        : (options.stored[index] ??
          (await options.concurrency.run(() =>
            options.blizzard.getCompletedAchievements(
              character.key,
              options.signal
            )
          )));
      const supported = achievements.filter((achievement) =>
        isAccountWideCuttingEdgeAchievement(achievement.achievementId)
      );
      return {
        kind: "evidence",
        supported,
        establishes: character.source !== "claimed" && supported.length > 0
      };
    } catch (error) {
      if (isAbort(error, options.signal)) return { kind: "abort", error };
      const code = blizzardLimitationCode(error);
      if (code !== "not_found") {
        const failure = failures.get(code);
        if (failure) failure.count += 1;
        else failures.set(code, { count: 1, error });
      }
      return {
        kind: "limitation",
        limitation: limitation(
          "blizzard",
          character.key,
          code,
          new Date(),
          retryAfterAt(error)
        )
      };
    }
  }

  const leading: number[] = [];
  const tail: number[] = [];
  subjects.forEach((character, index) =>
    (character.source === "fingerprint" ? tail : leading).push(index)
  );

  // Indexed by the subject's own position, never appended on completion: a
  // concurrent batch settles in whatever order the provider answers, and the
  // dossier's limitation ordering is part of what a reviewer reads.
  const outcomes = new Array<CuttingEdgeOutcome | undefined>(subjects.length);
  await Promise.all(
    leading.map(async (index) => {
      outcomes[index] = await read(subjects[index]!, index);
    })
  );
  // Settled in full above, so rethrowing here abandons nothing in flight.
  // The first abort in subject order is chosen so the rejection is the same
  // one whatever order the batch happened to settle in.
  const aborted = outcomes.find((outcome) => outcome?.kind === "abort");
  if (aborted?.kind === "abort") throw aborted.error;

  let fingerprintAccountEstablished = outcomes.some(
    (outcome) => outcome?.kind === "evidence" && outcome.establishes
  );
  for (const index of tail) {
    if (fingerprintAccountEstablished) break;
    const outcome = await read(subjects[index]!, index);
    if (outcome.kind === "abort") throw outcome.error;
    outcomes[index] = outcome;
    if (outcome.kind === "evidence" && outcome.establishes) {
      fingerprintAccountEstablished = true;
    }
  }

  // The reader sees each limitation; the log says it was Blizzard, why, and
  // for how many characters, with the first such error's class.
  for (const [reason, { count, error }] of failures)
    logFailure(
      options.logger,
      { event: "blizzard_achievements_failed", reason, count },
      error
    );

  const cuttingEdges: DossierCuttingEdgeEvidence[] = [];
  const limitations: DossierLimitation[] = [];
  for (const outcome of outcomes) {
    if (outcome?.kind === "evidence") cuttingEdges.push(...outcome.supported);
    else if (outcome?.kind === "limitation")
      limitations.push(outcome.limitation);
  }
  return { cuttingEdges, limitations };
}

function serializeDossierSubject(
  character: DossierSubject,
  evidence?: {
    evidenceState: DossierEvidenceState;
    resumesAt?: Date | null;
    gathering: boolean;
    collectionProgress?: readonly CollectionPhase[];
  },
  excluded = false,
  historicAliases: readonly CharacterKey[] = []
) {
  return {
    key: character.key,
    displayName: formatCharacterDisplayName(character.displayName),
    className: character.className,
    guild: character.guild,
    raiderIoUrl: character.raiderIoUrl,
    ...(historicAliases.length > 0 ? { historicAliases } : {}),
    ...(character.warcraftLogsAliases?.length
      ? { warcraftLogsAliases: character.warcraftLogsAliases }
      : {}),
    source:
      character.source === "submitted"
        ? ("submitted" as const)
        : character.source === "manually_added"
          ? ("manually_added" as const)
          : character.source === "fingerprint"
            ? ("fingerprint_derived" as const)
            : ("raiderio_declared" as const),
    ...(character.hasManualConnection !== undefined
      ? { hasManualConnection: character.hasManualConnection }
      : {}),
    ...(character.origin === "application"
      ? { origin: "application" as const }
      : {}),
    ...(excluded ? { excluded: true as const } : {}),
    ...(evidence
      ? {
          evidenceState: evidence.evidenceState,
          ...(evidence.resumesAt
            ? { evidenceResumesAt: evidence.resumesAt.toISOString() }
            : {}),
          // Keyed on the run, not on `evidenceState`. A refresh over evidence
          // that is still fresh leaves the stored state `complete`, so
          // deriving the spinner from it left the row static through exactly
          // the collection the page was reporting at the top.
          researchState: evidence.gathering
            ? ("gathering" as const)
            : ("complete" as const),
          ...(evidence.gathering && evidence.collectionProgress?.length
            ? { collectionProgress: [...evidence.collectionProgress] }
            : {})
        }
      : {})
  };
}

/** The submitted character alone, before any snapshot names its connections. */
function rootOnlySubject(key: CharacterKey): DossierSubject {
  return {
    key,
    displayName: key.name,
    className: null,
    guild: null,
    raiderIoUrl: toRaiderIoUrl(key),
    source: "submitted"
  };
}

/** Included dossier characters, as a tier search names and reads them. */
function tierSearchSubjects(
  subjects: readonly DossierSubject[]
): readonly TierSearchSubject[] {
  return subjects.map((subject) => ({
    key: subject.key,
    displayName: formatCharacterDisplayName(subject.displayName),
    ...(subject.warcraftLogsAliases?.length
      ? { aliases: subject.warcraftLogsAliases }
      : {})
  }));
}

/**
 * The included characters with evidence to search, by canonical id. One with
 * nothing collected cannot be searched, so it is never offered as remaining.
 * Searches reserve under the name shown, so that is the name checked. A failed
 * read leaves every character searchable, never the dossier unread.
 */
async function readSearchableCharacters(
  options: {
    repositories: Pick<Repositories, "evidence">;
    logger?: Pick<StructuredLogger, "warn"> | undefined;
  },
  subjects: readonly TierSearchSubject[]
): Promise<ReadonlySet<string> | undefined> {
  try {
    const keys = await options.repositories.evidence.withCompletedEvidence?.(
      subjects.map((subject) => subject.key)
    );
    return keys ? new Set(keys.map(canonicalCharacterId)) : undefined;
  } catch (error) {
    logFailure(
      options.logger,
      {
        event: "tier_search_state_read_failed",
        stage: "with_completed_evidence"
      },
      error
    );
    return undefined;
  }
}

/**
 * Each tier's latest search within the spacing, under any of the characters'
 * names. A failure costs the button its state, never the dossier.
 */
async function readLatestTierSearches(
  options: {
    repositories: Pick<Repositories, "evidence">;
    logger?: Pick<StructuredLogger, "warn"> | undefined;
  },
  subjects: readonly TierSearchSubject[],
  at: Date
): ReturnType<Repositories["evidence"]["latestTierSearches"]> {
  try {
    return await options.repositories.evidence.latestTierSearches(
      subjects.flatMap((subject) => [subject.key, ...(subject.aliases ?? [])]),
      new Date(at.getTime() - TIER_SEARCH_SPACING_MS)
    );
  } catch (error) {
    logFailure(
      options.logger,
      { event: "tier_search_state_read_failed", stage: "latest_tier_searches" },
      error
    );
    return [];
  }
}

async function assembleDossier(options: {
  root: CharacterKey;
  /** Which read is assembling, recorded on any run it reserves (#708). */
  evidenceOrigin: DossierReadOrigin;
  subjects: readonly DossierSubject[];
  skippedSubjects: readonly DossierSubject[];
  /**
   * Manually added characters a reviewer has excluded. They are listed so the
   * exclusion can be reversed, and are kept out of every evidence request and
   * out of `buildApplicantDossier` entirely: an exclusion is a deliberate
   * choice, so it raises no limitation and leaves no catalogue gap.
   */
  excludedSubjects: readonly DossierSubject[];
  research: ContractApplicantDossier["research"];
  /**
   * What only this page's read knows of the dossier. Passed in, not added to
   * the result, because the dossier is validated once, here (#828).
   */
  pageFields?: Pick<
    ContractApplicantDossier,
    "groupStale" | "rejected" | "connectionsPending"
  >;
  /** Only the submitted character is covered, whoever it is connected to. */
  rootOnly?: boolean;
  /** The roster is unknown and only durable evidence for the submitted root is shown. */
  rootOnlyStoredEvidence?: boolean;
  repositories: Pick<
    Repositories,
    "evidence" | "evidenceWaits" | "suppressions"
  >;
  queue: Pick<
    DiscoveryQueue,
    "enqueueCharacterEvidence" | "promoteCharacterEvidence"
  >;
  blizzard: Pick<BlizzardGateway, "getCompletedAchievements">;
  raiderio: Pick<RaiderIoGateway, "getMythicBossRankings">;
  concurrency: ReturnType<typeof createConcurrencyLimiter>;

  freshnessCutoff: Date;
  signal: AbortSignal;
  wclCredentials?: WclCredentials | null | undefined;
  wclCredentialRef?:
    { accountId: string; credentialVersion: number } | undefined;
  encryptionKey: Buffer;
  /** Where a failure the assembly carries on from is logged (#861). */
  logger?: Pick<StructuredLogger, "warn"> | undefined;
  /** The read's scope, which times the assembly as `assemble` (#687). */
  scope?: MeasurementScope | undefined;
  /**
   * Assemble only from stored evidence: no reservation, no live Blizzard
   * Cutting Edge call, no Raider.IO rank restore, no queue. Used by the bot
   * summary so a read spends no provider budget.
   */
  storedOnly?: boolean;
  /** The evidence a stored-only caller already read, reused instead of re-read. */
  storedEvidence?: readonly IdentityEvidence[];
}): Promise<{
  dossier: ValidatedApplicantDossier;
  evidence: readonly IdentityEvidence[];
  rankedKills: readonly DossierKillEvidence[];
}> {
  const gatherOptions: GatherEvidenceOptions = {
    origin: options.evidenceOrigin,
    root: options.root,
    repositories: options.repositories,
    queue: options.queue,
    freshnessCutoff: options.freshnessCutoff,
    signal: options.signal,
    wclCredentials: options.wclCredentials,
    wclCredentialRef: options.wclCredentialRef,
    encryptionKey: options.encryptionKey
  };
  // The root is the opened character, not a group's original discovery root.
  const rootSubject = options.subjects.find(
    (subject) =>
      canonicalCharacterId(subject.key) === canonicalCharacterId(options.root)
  );
  const evidence = options.storedOnly
    ? (options.storedEvidence ??
      (await readStoredEvidence(
        options.subjects,
        options.repositories,
        new Date()
      )))
    : await (async () => {
        const rootScheduling = rootSubject
          ? await scheduleCharacterEvidence(rootSubject, gatherOptions)
          : undefined;
        return Promise.all(
          options.subjects.map(async (character) =>
            mergeIdentityEvidence(
              await Promise.all(
                [character.key, ...(character.warcraftLogsAliases ?? [])].map(
                  (key) =>
                    gatherCharacterEvidence(
                      { ...character, key },
                      { ...gatherOptions, attributeTo: character.key },
                      rootScheduling &&
                        canonicalCharacterId(key) ===
                          canonicalCharacterId(options.root)
                        ? rootScheduling
                        : undefined
                    )
                )
              )
            )
          )
        );
      })();
  // A tier is searched for every included character (#449), including any the
  // display cap skipped, so each one's search is shown.
  const searchedAt = new Date();
  const searchSubjects = tierSearchSubjects([
    ...options.subjects,
    ...options.skippedSubjects
  ]);
  // Everything still to be read starts together (#821). None of it needs
  // another's answer, and it waits for the evidence gather, whose reserves
  // already use every pool connection they can get.
  const [
    aliasRows,
    withEvidence,
    latestTierSearches,
    cuttingEdgeEvidence,
    ranked
  ] = await Promise.all([
    options.repositories.evidence.historicAliasesOf(
      [...options.subjects, ...options.excludedSubjects].map(({ key }) => key)
    ),
    options.storedOnly
      ? undefined
      : readSearchableCharacters(options, searchSubjects),
    options.storedOnly
      ? []
      : readLatestTierSearches(options, searchSubjects, searchedAt),
    gatherCuttingEdgeEvidence(options.subjects, {
      blizzard: options.blizzard,
      stored: evidence.map((item) => item.cuttingEdges),
      concurrency: options.concurrency,
      signal: options.signal,
      logger: options.logger,
      ...(options.storedOnly ? { storedOnly: true } : {})
    }),
    options.storedOnly
      ? Promise.resolve({
          kills: evidence.flatMap((item) => item.kills),
          limitations: [] as DossierLimitation[]
        })
      : restoreMissingHistoricRanks({
          kills: evidence.flatMap((item) => item.kills),
          raiderio: options.raiderio,
          recordLookups: (...args) =>
            options.repositories.evidence.recordHistoricRankLookups(...args),
          concurrency: options.concurrency,
          signal: options.signal
        })
  ]);
  const aliases = new Map(
    aliasRows.map((row) => [canonicalCharacterId(row.key), row.aliases])
  );
  const aliasesOf = (character: DossierSubject) =>
    aliases.get(canonicalCharacterId(character.key));
  // Everything from here on works on evidence already in hand, so it is timed
  // as the read's own `assemble` bucket (#687). The one database read inside,
  // made only while a tier search is in flight, is left out of it, because
  // `db` already times it.
  const assemble = async (excluded: ExcludeFromBucket) => {
    // Each stage is also timed on its own (#863), nested in `assemble` as its
    // breakdown: the stages' sum is `assembleMs` less the few statements
    // between them. A stage's database reads go through `stageExcluded`, so
    // they leave the stage's bucket and `assemble`'s alike. The no-scope path
    // runs the same stages untimed.
    const stage = <T>(
      prefix:
        | "assembleBuild"
        | "assembleTierSearch"
        | "assembleGuildHistory"
        | "assembleValidate",
      work: (stageExcluded: ExcludeFromBucket) => T | Promise<T>
    ): Promise<T> =>
      options.scope
        ? options.scope.time(prefix, async (inner) =>
            work((read) => inner(() => excluded(read)))
          )
        : Promise.resolve().then(() => work(excluded));
    // A large dossier's stages would otherwise run as one block, holding every
    // other request on this process (#788). What runs meanwhile is not this
    // read's work, so the wait has its own bucket and leaves the enclosing
    // ones. Nothing is re-read after a turn: every stage works on the evidence
    // gathered above, so no other publication can mix in.
    const letOthersRun = (outside: ExcludeFromBucket) =>
      outside(() =>
        options.scope
          ? options.scope.time("loopYield", yieldToEventLoop)
          : yieldToEventLoop()
      );
    // How much evidence was assembled, as counts only, so a slower stage can
    // be read against the volume it worked through.
    options.scope?.increment("assembledKills", ranked.kills.length);
    options.scope?.increment(
      "assembledWipes",
      evidence.reduce((total, item) => total + item.wipes.length, 0)
    );
    options.scope?.increment(
      "assembledFirstKills",
      evidence.reduce(
        (total, item) => total + item.raiderIoFirstKills.length,
        0
      )
    );
    await letOthersRun(excluded);
    const { dossier, collectedTimes, characters } = await stage(
      "assembleBuild",
      () => {
        const limitations = [
          ...evidence.flatMap((item) => item.limitations),
          ...cuttingEdgeEvidence.limitations,
          ...ranked.limitations,
          // Past the display cap nothing was requested, and nothing will be
          // until the roster changes: no retry brings these in.
          ...options.skippedSubjects.map((character) => ({
            ...limitation(
              "warcraft_logs",
              character.key,
              "request_cap",
              new Date()
            ),
            recovery: "none" as const
          }))
        ];
        const dossier = buildApplicantDossier({
          root: options.root,
          characters: options.subjects.map(
            ({ key, displayName, className, guild, raiderIoUrl }) => ({
              key,
              displayName,
              className,
              guild,
              raiderIoUrl
            })
          ),
          kills: ranked.kills,
          wipes: evidence.flatMap((item) => item.wipes),
          tierBests: evidence.flatMap((item) => item.tierBests),
          raiderIoFirstKills: evidence.flatMap(
            (item) => item.raiderIoFirstKills
          ),
          completeWarcraftLogsCharacters: evidence.flatMap((item, index) =>
            item.warcraftLogsComplete ? [options.subjects[index]!.key] : []
          ),
          cuttingEdges: cuttingEdgeEvidence.cuttingEdges,
          limitations
        });
        // The oldest of the characters' collections, so the value reads as
        // "everything is at least this fresh" rather than tracking whichever
        // character happened to collect most recently.
        const collectedTimes = evidence.flatMap((item) =>
          item.collectedAt ? [item.collectedAt.getTime()] : []
        );
        const characters = [
          ...options.subjects.map((character, index) =>
            serializeDossierSubject(
              character,
              evidence[index],
              false,
              aliasesOf(character)
            )
          ),
          // Excluded rows sit after the researched ones rather than holding
          // their ranked position, so the list reads top-down as evidence
          // then exclusions.
          ...options.excludedSubjects.map((character) =>
            serializeDossierSubject(
              character,
              undefined,
              true,
              aliasesOf(character)
            )
          )
        ];
        return { dossier, collectedTimes, characters };
      }
    );
    await letOthersRun(excluded);
    const { tierSearches, evidenceRunIds } = await stage(
      "assembleTierSearch",
      async (stageExcluded) => {
        const activeSearchRunIds = latestTierSearches.flatMap((search) =>
          search.runId !== undefined && ACTIVE_RUN_STATUSES.has(search.status)
            ? [search.runId]
            : []
        );
        // Asked only while a search is in flight (#853).
        const waits =
          activeSearchRunIds.length === 0
            ? []
            : await stageExcluded(() =>
                readAllowanceWaits(
                  options.repositories,
                  activeSearchRunIds,
                  options.logger
                )
              );
        const tierSearches: ReadonlyMap<string, DossierTierSearch> =
          options.storedOnly
            ? new Map<string, DossierTierSearch>()
            : tierSearchStates(
                searchSubjects,
                latestTierSearches,
                searchedAt,
                withEvidence,
                waits
              );
        // A character past the display cap has no evidence row, so its tier
        // search is the only way the page learns that run is still going.
        const evidenceRunIds = options.storedOnly
          ? []
          : [
              ...new Set([
                ...evidence.flatMap((item) => item.activeRunIds),
                ...activeSearchRunIds
              ])
            ];
        return { tierSearches, evidenceRunIds };
      }
    );
    const { guildHistory, killedWith } = await stage(
      "assembleGuildHistory",
      () => ({
        // Every stored kill, not only the first kills the raids lead with: a
        // guild's history is the nights it raided, which the raids do not keep.
        guildHistory: collectGuildRaidNights(ranked.kills),
        // Raider.IO kills no stored Warcraft Logs kill accounts for, drawn as
        // "killed with" marks rather than as nights in a guild (#921).
        killedWith: collectKilledWithMarks(
          ranked.kills,
          evidence.flatMap((item) => item.raiderIoFirstKills)
        )
      })
    );
    await letOthersRun(excluded);
    const contractDossier = await stage("assembleValidate", async (outside) => {
      // Summarised first: the reports, rosters and wiped nights are read per
      // boss, so they are neither validated nor sent (#827, #828).
      const raids = summariseDossierRaids(dossier).map((raid) => {
        const tierSearch = tierSearches.get(raid.raidId);
        return tierSearch ? { ...raid, tierSearch } : raid;
      });
      await letOthersRun(outside);
      // The dossier's only validation, so everything sent must go in here.
      return parseApplicantDossier({
        ...dossier,
        ...options.pageFields,
        publishedVersion: publishedVersion(
          options.rootOnly ? "root" : "group",
          options.subjects.map((subject, index) => ({
            key: subject.key,
            snapshots: evidence[index]!.snapshots
          }))
        ),
        raids,
        guildHistory,
        killedWith,
        lastCollectedAt:
          collectedTimes.length === 0
            ? null
            : new Date(Math.min(...collectedTimes)).toISOString(),
        ...(evidenceRunIds.length > 0 ? { evidenceRunIds } : {}),
        // A provisional list is the page's cue to research the character
        // itself, so evidence still gathering beneath it must not replace
        // that state.
        research:
          options.research.state !== "provisional" &&
          evidence.some((item) => item.gathering)
            ? options.rootOnlyStoredEvidence
              ? {
                  state: "gathering" as const,
                  message:
                    "Linked-character research is pending, and historic mythic evidence is still gathering. Cached results for only the submitted character are shown."
                }
              : {
                  state: "gathering" as const,
                  message:
                    "Historic mythic evidence is still gathering in the background. Cached results are shown while it completes."
                }
            : options.research,
        characters,
        limitations: dossier.limitations.map(contractLimitation)
      });
    });
    // Serialising is the caller's next step, and another block of its own.
    await letOthersRun(excluded);
    return { dossier: contractDossier, evidence, rankedKills: ranked.kills };
  };
  return options.scope
    ? options.scope.time("assemble", assemble)
    : assemble((inner) => inner());
}

/**
 * How long after a snapshot is published its page is told that more characters
 * may join it. Most sweeps finish in seconds. One waiting on the hourly budget
 * can take hours, and a page must not re-read its whole dossier for all of it.
 */
const CONNECTIONS_PENDING_MS = 10 * 60_000;

/**
 * Whether the character's own sweep is still adding members to the snapshot on
 * show. The cursor is cleared as the sweep's last cycle publishes; a sweep that
 * gave up keeps it, and adds nothing more.
 */
function areConnectionsPending(
  group: GroupRead,
  root: CharacterKey,
  at: Date
): boolean {
  if (
    !group.ownSnapshot ||
    at.getTime() - group.ownSnapshot.refreshedAt.getTime() >=
      CONNECTIONS_PENDING_MS
  )
    return false;
  return group.sweepStates.some(
    (state) =>
      canonicalCharacterId(state.key) === canonicalCharacterId(root) &&
      state.resumeAfter !== null &&
      state.continuationFailures < MAX_CONTINUATION_NON_PROGRESS_CYCLES
  );
}

/** The character a submitted URL names, or null when it names none. */
function parseTarget(url: string): CharacterKey | null {
  try {
    return parseApplicantCharacterUrl(url);
  } catch {
    return null;
  }
}

export function createApplicantDossierService(options: {
  repositories: Pick<
    Repositories,
    | "snapshots"
    | "evidence"
    | "evidenceWaits"
    | "manualConnections"
    | "recentSearches"
    | "runs"
    | "suppressions"
    | "characters"
    | "groupReads"
  >;
  queue: Pick<
    DiscoveryQueue,
    | "enqueueCharacterEvidence"
    | "promoteCharacterEvidence"
    | "enqueueGroupRejoinNotice"
  >;
  search: Pick<SearchService, "create" | "scheduleConnectedCharacterSweep">;
  blizzard: Pick<BlizzardGateway, "getCompletedAchievements">;
  raiderio: Pick<RaiderIoGateway, "getCharacter" | "getMythicBossRankings">;
  config: ApplicationConfig;
  evidenceJobCredentialEncryptionKey: Buffer;
  onCacheEvent?: ((source: string, event: string) => void) | undefined;
  logger?: StructuredLogger;
}): ApplicantDossierService {
  const { gatewaysFor, scopedConcurrency } = createDossierGateways(options);
  // Built per call and never captured at construction: this service is a
  // process-wide singleton, so a wrapper held in a closure would attribute one
  // request's queries to another request's scope. The dossier read path is the
  // heaviest database path in the system, so without this it could never report
  // `dbMs` at all.
  function scopedRepositories(
    scope?: MeasurementScope
  ): typeof options.repositories {
    if (!scope) return options.repositories;
    return measuredRepositories(options.repositories, scope);
  }
  /**
   * After a web edit commits. A rejoin is sent through the worker, which has
   * the webhook: the web has none (#903). Best effort, like the log.
   */
  async function logWebMerges(
    merges: readonly CharacterGroupMerge[],
    rejoins = 0
  ) {
    await reportWebRejoins(rejoins, {
      logger: options.logger,
      queue: options.queue
    });
    if (merges.length === 0) return;
    try {
      options.logger?.info({
        event: "character_groups_merged",
        stage: "web",
        mergedGroups: merges.reduce(
          (count, merge) => count + merge.groupSizes.length - 1,
          0
        ),
        groupSizes: merges.flatMap((merge) => merge.groupSizes)
      });
    } catch {
      /* Logging cannot fail a committed edit. */
    }
  }
  async function isConnectedToDossier(
    repositories: typeof options.repositories,
    root: CharacterKey,
    target: CharacterKey
  ): Promise<boolean> {
    const wanted = canonicalCharacterId(target);
    if (wanted === canonicalCharacterId(root))
      return !(await repositories.suppressions?.isActive(root, new Date()));
    const group = await repositories.groupReads.read(root, new Date());
    const origin = group?.graph.idOf(root);
    return (
      !!group &&
      !!origin &&
      [...groupPageMembers(origin, group.graph)].some(
        (id) =>
          canonicalCharacterId(group.graph.characters.get(id)!.key) === wanted
      )
    );
  }
  /**
   * The other keys of this dossier that share the target's recorded Warcraft
   * Logs ID, so are shown on the target's row (#423). The root is left out: a
   * dossier cannot exclude the character it is about. Empty when the target
   * has no recorded ID or the store cannot read IDs.
   */
  async function sharedIdentityKeys(
    repositories: typeof options.repositories,
    root: CharacterKey,
    target: CharacterKey
  ): Promise<readonly CharacterKey[]> {
    if (!repositories.evidence.warcraftLogsCharacterIds) return [];
    const group = await repositories.groupReads.read(root, new Date());
    const originId = group?.graph.idOf(root);
    const targetId = group?.graph.idOf(target);
    if (!group || !originId || !targetId) return [];
    const members = groupPageMembers(originId, group.graph);
    return [...group.graph.sharedIdentity(targetId)]
      .filter((id) => members.has(id) && id !== targetId && id !== originId)
      .map((id) => group.graph.characters.get(id)!.key);
  }
  async function queueHistoricAliasRecollection(
    root: CharacterKey,
    character: CharacterKey,
    scope?: MeasurementScope
  ): Promise<void> {
    try {
      await refreshCharacter({
        key: character,
        origin: "historic_alias",
        root,
        at: new Date(),
        cooldownMs: 0,
        repositories: options.repositories,
        queue: options.queue,
        ...(scope ? { scope } : {})
      });
    } catch (error) {
      // The alias edit stored a durable recollection request. The resume
      // sweep will enqueue it if the immediate dispatch could not finish.
      logFailure(
        options.logger,
        { event: "historic_alias_enqueue_deferred" },
        error
      );
    }
  }
  // A reader's refresh and an operator's rebuild are the same request, except
  // that a rebuild first forgets the character's terminal marks.
  async function requestCollection(
    key: CharacterKey,
    scope: MeasurementScope | undefined,
    request: Pick<
      Parameters<typeof refreshCharacter>[0],
      "rebuild" | "credentials" | "beforeReserve"
    > & { origin: "refresh" | "rebuild" }
  ): Promise<RefreshCharacterResult> {
    if (
      await scopedRepositories(scope).suppressions.isActive(key, new Date())
    ) {
      return {
        mode: "light",
        lastCollectedAt: null,
        clearedTiers: 0,
        queued: false,
        removed: true
      };
    }
    return refreshCharacter({
      key,
      // Both are addressed to one character, not to a dossier.
      root: null,
      at: new Date(),
      cooldownMs: REFRESH_COOLDOWN_MS,
      repositories: options.repositories,
      queue: options.queue,
      ...request,
      ...(options.logger ? { logger: options.logger } : {}),
      ...(scope ? { scope } : {})
    });
  }
  /** What every dossier assembly for one read shares, whoever it covers. */
  function assemblyContext(
    repositories: ReturnType<typeof scopedRepositories>,
    signal?: AbortSignal,
    overrides?: DossierGatewayOverrides,
    scope?: MeasurementScope
  ) {
    return {
      repositories,
      queue: options.queue,
      ...gatewaysFor(overrides, scope),
      concurrency: scopedConcurrency(scope),
      freshnessCutoff: new Date(
        Date.now() - options.config.FRESHNESS_HOURS * 60 * 60 * 1000
      ),
      signal: signal ?? new AbortController().signal,
      wclCredentials: overrides?.wclCredentials,
      wclCredentialRef: overrides?.wclCredentialRef,
      encryptionKey: options.evidenceJobCredentialEncryptionKey,
      logger: options.logger,
      scope
    };
  }

  async function readRootOnly(
    key: CharacterKey,
    hasStoredEvidence: boolean,
    evidenceOrigin: DossierReadOrigin,
    context: ReturnType<typeof assemblyContext>
  ): Promise<ReadDossierResult> {
    const { dossier } = await assembleDossier({
      root: key,
      evidenceOrigin,
      subjects: [rootOnlySubject(key)],
      skippedSubjects: [],
      excludedSubjects: [],
      research: {
        state: "initial",
        message: hasStoredEvidence
          ? "Linked-character research is pending; stored evidence is shown only for the submitted character."
          : "Linked-character research is still running; this evidence covers only the submitted character."
      },
      rootOnly: true,
      rootOnlyStoredEvidence: hasStoredEvidence,
      ...context
    });
    return { kind: "ready", dossier };
  }

  async function pendingSubjects(
    root: CharacterKey,
    repositories: typeof options.repositories,
    at: Date
  ): Promise<DossierSubject[]> {
    const subjects: DossierSubject[] = [
      {
        ...rootOnlySubject(root),
        displayName: formatCharacterDisplayName(root.name)
      }
    ];
    for (const connection of await repositories.manualConnections.list(root)) {
      if (connection.excluded) continue;
      if (await repositories.suppressions.isActive(connection.key, at))
        continue;
      subjects.push({
        key: connection.key,
        displayName: formatCharacterDisplayName(connection.displayName),
        className: connection.className,
        guild: null,
        raiderIoUrl: connection.raiderIoUrl,
        source: "manually_added",
        ...(connection.pending ? { pending: true } : {})
      });
    }
    return subjects;
  }

  /**
   * The characters the root declared, whose evidence is always requested:
   * the root, its own snapshot's members (discovery enqueues their evidence
   * before it publishes, #766) and the root's own manual targets. Canonical
   * ids, so a row matches through any of its keys.
   */
  function declaredBy(
    originId: string,
    group: GroupRead,
    own: StoredSnapshot
  ): ReadonlySet<string> {
    const declared = new Set([
      canonicalCharacterId(own.rootKey),
      ...own.characters.map((character) => canonicalCharacterId(character.key))
    ]);
    // An undiscovered target needs no entry: it is pending, and a pending
    // subject is always kept.
    for (const row of group.graph.manual) {
      const target = group.graph.characters.get(row.targetId);
      if (row.makerId === originId && target)
        declared.add(canonicalCharacterId(target.key));
    }
    return declared;
  }

  /**
   * Whether the bot shows a group page member: one the root declared, a
   * pending one, or one with completed evidence or an active evidence or
   * discovery run on any of its keys. Anything else is a member nobody
   * requested evidence for, and stored-only reads never collect, so showing it
   * would hold the bot at "collecting" until someone opened the page. It
   * joins once it has evidence or a run (#932, a user decision on
   * 2026-12-01). Decided from what the read already loaded: no extra query.
   */
  function requestedForBot(
    subject: DossierSubject,
    collected: ReadonlySet<string>,
    declared: ReadonlySet<string>,
    running: ReadonlySet<string>
  ): boolean {
    if (subject.pending === true) return true;
    return [subject.key, ...(subject.warcraftLogsAliases ?? [])].some(
      (candidate) => {
        const id = canonicalCharacterId(candidate);
        return collected.has(id) || declared.has(id) || running.has(id);
      }
    );
  }

  /**
   * The ids of the subjects' keys with collected evidence: what
   * `readStoredEvidence` would give a `collectedAt` for, without hydrating
   * it. A suppressed alias is skipped there, so it is skipped here; each
   * subject's own key was checked when the subjects were built.
   */
  async function collectedIds(
    subjects: readonly DossierSubject[],
    repositories: typeof options.repositories,
    at: Date
  ): Promise<ReadonlySet<string>> {
    const keys: CharacterKey[] = [];
    for (const subject of subjects) {
      keys.push(subject.key);
      for (const alias of subject.warcraftLogsAliases ?? [])
        if (!(await repositories.suppressions.isActive(alias, at)))
          keys.push(alias);
    }
    const collected = await repositories.evidence.collectedKeys(keys);
    return new Set(collected.map(canonicalCharacterId));
  }

  async function characterHasDossier(
    key: CharacterKey,
    own: StoredSnapshot | null,
    repositories: typeof options.repositories,
    at: Date
  ): Promise<boolean> {
    if (await repositories.suppressions.isActive(key, at)) return false;
    if (!(await repositories.characters.find(key))) return false;
    if (own) return true;
    const [discovery, evidence] = await Promise.all([
      repositories.runs.findActiveMany([key]),
      repositories.evidence.activeRuns([key])
    ]);
    if (discovery.length > 0 || evidence.length > 0) return true;
    return repositories.evidence.hasCompleted(key);
  }

  function earliestCollected(
    evidence: readonly IdentityEvidence[]
  ): Date | null {
    const times = evidence.flatMap((item) =>
      item.collectedAt ? [item.collectedAt.getTime()] : []
    );
    return times.length === 0 ? null : new Date(Math.min(...times));
  }

  /**
   * The subject list and stored evidence both bot routes share. A pending
   * manual connection is an included subject with no terminal run, so it keeps
   * the dossier collecting until every declared character settles.
   */
  async function dossierEvidence(
    key: CharacterKey,
    own: StoredSnapshot | null,
    repositories: typeof options.repositories,
    at: Date
  ): Promise<{
    subjects: readonly DossierSubject[];
    skipped: readonly DossierSubject[];
    evidence: readonly IdentityEvidence[];
    views: StoredDossierEvidence[];
    limitations: readonly { recovery: "automatic" | "none" }[];
    activeEvidenceRunIds: readonly string[];
    activeDiscovery: boolean;
  }> {
    let subjects: DossierSubject[];
    let skipped: DossierSubject[] = [];
    // Set on the group path only: the characters the root declared.
    let declared: ReadonlySet<string> | null = null;
    const resolved = own
      ? await resolveSubjects(key, repositories, options.config)
      : null;
    const group = resolved?.group;
    const originId = group?.graph.idOf(key);
    if (resolved && group && originId !== undefined) {
      // The group page's subjects (#932). A manual target with no character
      // row is still undiscovered, so it is pending, as the bot has always
      // shown it.
      const shaped = (subject: DossierSubject): DossierSubject =>
        group.graph.idOf(subject.key) === undefined
          ? { ...subject, pending: true }
          : subject;
      // Every included member, past the ceiling too: the bot's derive filter
      // runs first and the ceiling is cut from what it keeps (#939), so a
      // member nobody requested never costs a displayed member its slot.
      subjects = [];
      for (const subject of [...resolved.selected, ...resolved.skipped]) {
        if (!(await repositories.suppressions.isActive(subject.key, at)))
          subjects.push(shaped(subject));
      }
      declared = declaredBy(originId, group, own!);
    } else {
      subjects = await pendingSubjects(key, repositories, at);
      // No group page to resolve from: today's root-and-manual list, never
      // showing a character the page would not, such as one cut by "Not the
      // same person" (#903). A pending manual target has no character row,
      // so it is in no group and stays.
      const pageGroup = group ?? (await repositories.groupReads.read(key, at));
      const pageOrigin = pageGroup?.graph.idOf(key);
      if (pageGroup && pageOrigin !== undefined) {
        const members = groupPageMembers(pageOrigin, pageGroup.graph);
        subjects = subjects.filter((subject) => {
          const id = pageGroup.graph.idOf(subject.key);
          if (id !== undefined) return members.has(id);
          const canonical = canonicalCharacterId(subject.key);
          return pageGroup.graph.undiscoveredManualTargets.some(
            (row) =>
              members.has(row.makerId) &&
              canonicalCharacterId(row.targetKey) === canonical
          );
        });
      }
    }
    const keysOf = (list: readonly DossierSubject[]) =>
      list.flatMap((subject) => [
        subject.key,
        ...(subject.warcraftLogsAliases ?? [])
      ]);
    let [activeRuns, activeDiscoveryRuns] = await Promise.all([
      repositories.evidence.activeRuns(keysOf(subjects)),
      repositories.runs.findActiveMany(keysOf(subjects))
    ]);
    const activeIds = new Set(
      activeRuns.map((run) => canonicalCharacterId(run.key))
    );
    if (declared) {
      const running = new Set([
        ...activeIds,
        ...activeDiscoveryRuns.map((run) => canonicalCharacterId(run.rootKey))
      ]);
      // The filter runs over every member, past the ceiling too (#939), but
      // needs only whether each has collected evidence: one set-based read.
      // Only the members shown are hydrated, so the evidence reads stay
      // bounded by the ceiling as they were before the filter moved.
      const collected = await collectedIds(subjects, repositories, at);
      const kept = subjects.filter((subject) =>
        requestedForBot(subject, collected, declared, running)
      );
      const ceiling = options.config.DOSSIER_CHARACTER_CEILING;
      subjects = kept.slice(0, ceiling);
      skipped = kept.slice(ceiling);
      // A member left out by the filter has no active run, but one past the
      // ceiling may: the run ids and the discovery flag speak only for the
      // members shown, as they did when only those were read.
      const shownIds = new Set(keysOf(subjects).map(canonicalCharacterId));
      activeRuns = activeRuns.filter((run) =>
        shownIds.has(canonicalCharacterId(run.key))
      );
      activeDiscoveryRuns = activeDiscoveryRuns.filter((run) =>
        shownIds.has(canonicalCharacterId(run.rootKey))
      );
    }
    const evidence = await readStoredEvidence(subjects, repositories, at);
    const views = subjects.map((subject, index) => {
      const active = [subject.key, ...(subject.warcraftLogsAliases ?? [])].some(
        (key) => activeIds.has(canonicalCharacterId(key))
      );
      const item = evidence[index];
      return {
        key: subject.key,
        evidenceState: active
          ? ("scanning" as const)
          : (item?.evidenceState ?? "waiting"),
        completedAt: item?.collectedAt ?? null,
        limitations: (item?.limitations ?? []).map((limitation) => {
          const contract = contractLimitation(limitation);
          return {
            code: contract.code,
            affects: contract.affects,
            character: contract.character,
            recovery: contract.recovery ?? "none"
          };
        })
      };
    });
    const limitations = [
      ...views.flatMap((view) =>
        view.limitations.map((item) => ({ recovery: item.recovery }))
      ),
      // A character past the ceiling is not researched; its cap is still a
      // shortfall the payload carries, so the state cannot call itself ready.
      ...skipped.map(() => ({ recovery: "none" as const }))
    ];
    return {
      subjects,
      skipped,
      evidence,
      views,
      limitations,
      activeEvidenceRunIds: activeRuns.map((run) => run.id),
      activeDiscovery: activeDiscoveryRuns.length > 0
    };
  }

  return {
    async addHistoricAlias(root, character, typed, scope) {
      const repositories = scopedRepositories(scope);
      // A typed accent can arrive as two code points; store the usual one.
      const alias = { ...typed, name: typed.name.normalize("NFC") };
      if (
        canonicalCharacterId(alias) ===
        canonicalCharacterId({
          ...character,
          name: character.name.normalize("NFC")
        })
      )
        return "self";
      if (character.region !== alias.region) return "missing";
      if (!(await isConnectedToDossier(repositories, root, character)))
        return "missing";
      const result = await repositories.evidence.addHistoricAlias?.(
        character,
        alias
      );
      if (result !== "added") return result ?? "missing";
      await queueHistoricAliasRecollection(root, character, scope);
      return "added";
    },
    async removeHistoricAlias(root, character, alias, scope) {
      const repositories = scopedRepositories(scope);
      if (!(await isConnectedToDossier(repositories, root, character)))
        return "missing";
      const result = await repositories.evidence.removeHistoricAlias?.(
        character,
        alias
      );
      if (result !== "removed") return "missing";
      await queueHistoricAliasRecollection(root, character, scope);
      return "removed";
    },
    async readEvidencePhases(runId) {
      return options.repositories.evidence.listPhases?.(runId) ?? [];
    },
    async readEvidenceRunProgress(ids, scope, { tierSearch = false } = {}) {
      if (ids.length === 0) return [];
      const repositories = scopedRepositories(scope);
      const progress =
        (await repositories.evidence.readRunProgress?.(ids, new Date())) ?? [];
      // A page asks this often, so the queue is read only for one following a
      // tier search, and then only while a run is deferred.
      const deferred = tierSearch
        ? progress.filter(isDeferred).map((run) => run.id)
        : [];
      const waits =
        deferred.length === 0
          ? []
          : await readAllowanceWaits(
              repositories,
              deferred,
              options.logger,
              progress
            );
      const waitOf = new Map(waits.map((wait) => [wait.runId, wait]));
      return progress.map((run) =>
        evidenceRunProgressView(run, waitOf.get(run.id))
      );
    },
    async readStored(key, scope) {
      const repositories = scopedRepositories(scope);
      const at = new Date();
      const own = await repositories.snapshots.getCurrent(key);
      if (!(await characterHasDossier(key, own, repositories, at))) {
        return { kind: "not_found" };
      }
      const state = await dossierEvidence(key, own, repositories, at);
      const views = state.views;
      if (!own) {
        return {
          kind: "collecting",
          subjects: state.subjects,
          evidence: views,
          limitations: state.limitations
        };
      }
      const assembled = await assembleDossier({
        root: own.rootKey,
        evidenceOrigin: "dossier_read",
        subjects: state.subjects,
        skippedSubjects: state.skipped,
        excludedSubjects: [],
        research: {
          state: own.state === "complete" ? "complete" : "partial",
          message: "Stored evidence."
        },
        storedOnly: true,
        storedEvidence: state.evidence,
        ...assemblyContext(repositories)
      });
      return {
        kind: "ready",
        dossier: assembled.dossier,
        snapshotId: own.id,
        snapshotState: own.state,
        snapshotLimitationCode: own.limitationCode,
        lastCollectedAt: earliestCollected(state.evidence),
        kills: assembled.rankedKills,
        subjects: state.subjects,
        pendingKeys: state.subjects
          .filter(
            (subject, index) =>
              subject.pending === true &&
              state.evidence[index]?.collectedAt === null
          )
          .map((subject) => subject.key),
        evidence: views,
        limitations: assembled.dossier.limitations.map((limitation) => ({
          recovery: limitation.recovery ?? "none"
        })),
        cuttingEdgesRestored: state.subjects.every(
          (_subject, index) =>
            state.evidence[index]?.cuttingEdgesCollected === true
        ),
        evidenceRunIds: state.activeEvidenceRunIds,
        activeDiscovery: state.activeDiscovery
      };
    },
    async readStatus(key, scope) {
      const repositories = scopedRepositories(scope);
      const at = new Date();
      const own = await repositories.snapshots.getCurrent(key);
      if (!(await characterHasDossier(key, own, repositories, at))) {
        return { kind: "not_found" };
      }
      const state = await dossierEvidence(key, own, repositories, at);
      return {
        kind: "ok",
        snapshotId: own?.id ?? null,
        snapshotState: own?.state ?? null,
        snapshotLimitationCode: own?.limitationCode ?? null,
        lastCollectedAt: earliestCollected(state.evidence),
        evidence: state.views,
        limitations: state.limitations,
        evidenceRunIds: state.activeEvidenceRunIds,
        activeDiscovery: state.activeDiscovery
      };
    },
    async start(input, scope) {
      // start does real database and queue work through search.create, so its
      // scope is threaded through rather than discarded: this is the endpoint
      // the research doc measures as "submission to first response".
      const key = parseTarget(input.characterUrl);
      if (!key) return { kind: "invalid", code: "invalid_character_url" };
      const command = { ...input, characterUrl: toRaiderIoUrl(key) };
      const result = scope
        ? await options.search.create(command, scope)
        : await options.search.create(command);
      // Only a search that opened a dossier is listed; a refused, suppressed
      // or unknown character is not. The list is a convenience, so failing to
      // record the search must not fail the search itself.
      if (
        input.startedFrom !== "page" &&
        (result.kind === "job" ||
          result.kind === "character" ||
          result.kind === "group_ready")
      ) {
        await scopedRepositories(scope)
          .recentSearches?.record?.(key)
          ?.catch((error: unknown) => {
            logFailure(
              options.logger,
              { event: "dossier_search_record_failed" },
              error
            );
          });
      }
      return result;
    },

    async listRecentSearches(limit, scope) {
      return (
        (await scopedRepositories(scope).recentSearches?.listRecent(limit)) ??
        []
      );
    },

    async addConnectedCharacter(root, input, scope) {
      const target = parseTarget(input.characterUrl);
      if (!target) return { kind: "invalid", code: "invalid_character_url" };
      if (canonicalCharacterId(root) === canonicalCharacterId(target))
        return { kind: "duplicate" };
      if (
        options.repositories.manualConnections.canAddGroupConnection &&
        !(await options.repositories.manualConnections.canAddGroupConnection(
          root,
          target
        ))
      )
        return { kind: "rejected", code: "connection_rejected" };
      const connectedCommand = {
        ...input,
        startedFrom: "connection" as const,
        characterUrl: toRaiderIoUrl(target)
      };
      const result = scope
        ? await options.search.create(connectedCommand, scope)
        : await options.search.create(connectedCommand);
      // Record the link for a queued character too. Connections are stored by
      // key, so this survives until discovery creates the character and the
      // dossier resolves it without a second attempt. Anything other than a
      // started search — invalid, suppressed, rate limited — links nothing.
      if (
        result.kind !== "character" &&
        result.kind !== "job" &&
        result.kind !== "group_ready"
      )
        return result;
      const connections = options.repositories.manualConnections;
      const connection = connections.addGroupConnection
        ? await connections.addGroupConnection(root, target, logWebMerges)
        : await connections.add(root, target);
      if (connection === "rejected")
        return { kind: "rejected", code: "connection_rejected" };
      if (result.kind === "job") return result;
      return { kind: connection === "added" ? "linked" : "duplicate" };
    },

    async setConnectedCharacterExclusion(root, input, scope) {
      const target = parseTarget(input.characterUrl);
      if (!target) return { kind: "invalid", code: "invalid_character_url" };
      const repositories = scopedRepositories(scope);
      if (repositories.manualConnections.setGroupExcluded) {
        const group = await repositories.groupReads.read(root, new Date());
        const targetId = group?.graph.idOf(target);
        const keys =
          targetId && group
            ? [...group.graph.sharedIdentity(targetId)].flatMap((id) => {
                const c = group.graph.characters.get(id);
                return c ? [c.key] : [];
              })
            : [target];
        const result = await repositories.manualConnections.setGroupExcluded(
          root,
          keys,
          input.excluded
        );
        return { kind: result === "updated" ? "updated" : "missing" };
      }
      const exclude = async (key: CharacterKey) => {
        const result = await repositories.manualConnections.setExcluded(
          root,
          key,
          input.excluded
        );
        if (result === "updated") return true;
        if (!(await isConnectedToDossier(repositories, root, key)))
          return false;
        const discovered =
          await repositories.manualConnections.setDiscoveredExcluded?.(
            root,
            key,
            input.excluded
          );
        return discovered === "updated";
      };
      if (!(await exclude(target))) return { kind: "missing" };
      // A merged row is hidden while any of its names is excluded, so the
      // row's action applies to every name, or Include would clear one of two
      // exclusions and leave the row as it was, with no row for the other.
      for (const key of await sharedIdentityKeys(repositories, root, target)) {
        await exclude(key);
      }
      return { kind: "updated" };
    },

    async rejectConnectedCharacter(root, input, scope) {
      const subject = parseTarget(input.characterUrl);
      if (!subject) return { kind: "invalid", code: "invalid_character_url" };
      const connections = scopedRepositories(scope).manualConnections;
      if (!connections.rejectFromGroup) return { kind: "missing" };
      try {
        const result = await connections.rejectFromGroup(
          root,
          subject,
          logWebMerges
        );
        return result === "rejected"
          ? { kind: "rejected" }
          : { kind: "missing" };
      } catch (error) {
        // Rolled back whole. The error carries no ids, and nor does this.
        if (isRejectionDidNotSplit(error)) return { kind: "unavailable" };
        throw error;
      }
    },

    async undoConnectedCharacterRejection(root, input, scope) {
      const subject = parseTarget(input.characterUrl);
      if (!subject) return { kind: "invalid", code: "invalid_character_url" };
      const connections = scopedRepositories(scope).manualConnections;
      if (!connections.undoRejection) return { kind: "missing" };
      const result = await connections.undoRejection(
        root,
        subject,
        logWebMerges
      );
      return result === "undone" ? { kind: "undone" } : { kind: "missing" };
    },

    async removeConnectedCharacter(root, input, scope) {
      const target = parseTarget(input.characterUrl);
      if (!target) return { kind: "invalid", code: "invalid_character_url" };
      const connections = scopedRepositories(scope).manualConnections;
      const result = connections.removeGroupConnection
        ? await connections.removeGroupConnection(root, target, logWebMerges)
        : await connections.remove(root, target);
      return result === "removed" ? { kind: "removed" } : { kind: "missing" };
    },

    async refreshCharacter(key, scope, overrides, beforeReserve) {
      // Deliberately takes no mode. The reader-facing control is `full` outside
      // the cooldown and `light` inside it, one run either way, and there is no
      // argument a caller could pass to turn it into a rebuild.
      return requestCollection(key, scope, {
        origin: "refresh",
        credentials: evidenceRunCredentials(
          overrides,
          options.evidenceJobCredentialEncryptionKey
        ),
        ...(beforeReserve ? { beforeReserve } : {})
      });
    },

    async searchTier(key, raidId, scope, overrides, charge) {
      // The same characters the dossier researches, before its display cap:
      // a character the list has no room for still has gaps to fill.
      const repositories = scopedRepositories(scope);
      const resolved = await resolveSubjects(
        key,
        repositories,
        options.config,
        options.logger
      );
      // A removed character resolves to no group, and has nothing to search.
      const subjects = resolved
        ? [...resolved.selected, ...resolved.skipped]
        : (await repositories.suppressions.isActive(key, new Date()))
          ? []
          : [rootOnlySubject(key)];
      return searchDossierTier({
        root: key,
        subjects: tierSearchSubjects(subjects),
        raidId,
        at: new Date(),
        repositories: options.repositories,
        queue: options.queue,
        // Encrypted once per press: every character's run carries the same
        // ciphertext, and each is cleared with its own run.
        credentials: evidenceRunCredentials(
          overrides,
          options.evidenceJobCredentialEncryptionKey
        ),
        charge,
        logger: options.logger,
        ...(scope ? { scope } : {})
      });
    },

    async rebuildCharacter(key, scope) {
      return requestCollection(key, scope, {
        origin: "rebuild",
        rebuild: true
      });
    },

    async readInitial(key, signal, overrides, scope) {
      const repositories = scopedRepositories(scope);
      if (await repositories.suppressions.isActive(key, new Date()))
        return { kind: "not_ready" };
      // Only whether there is any: assembly loads it, once (#820).
      const hasStoredEvidence = await repositories.evidence.hasCompleted(key);
      if (!hasStoredEvidence) {
        // Collecting a character nobody has evidence for is the expensive half
        // of a search, so it happens only while a search's discovery run is
        // active: the one case the web client asks for the initial scope in.
        // Without that, a direct call queued a full collection at public-read
        // limits and left no search behind (#709).
        // A never-seen character has no characters row until its first
        // discovery publishes, so during that first search there is no group
        // read: the active run is read directly. This is a live path, not a
        // fallback for stores without a group read (#939).
        const group = await repositories.groupReads.read(key, new Date());
        const active = group
          ? groupMemberFacts(group, key).runs.some((run) =>
              ["queued", "running", "retrying"].includes(run.status)
            )
          : await repositories.runs.findActive(key);
        if (!active) return { kind: "not_ready" };
        // Initial evidence precedes the worker's snapshot filter. Completed
        // evidence is already public dossier material; without it, one bounded
        // lookup prevents a tournament root from appearing before the current
        // discovery finishes.
        const timeout = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
        const requestSignal = signal
          ? AbortSignal.any([signal, timeout])
          : timeout;
        const profiles = overrides?.raiderio ?? options.raiderio;
        try {
          requestSignal.throwIfAborted();
          // The visitor's own gateway when supplied, the shared gateway
          // otherwise; either call is timed against this read's scope.
          const loadCharacter = async () =>
            profiles.getCharacter(key, requestSignal);
          const character = scope
            ? await scope.time("raiderIoCharacter", loadCharacter)
            : await loadCharacter();
          requestSignal.throwIfAborted();
          if (character.isTournamentProfile === true)
            return { kind: "not_ready" };
        } catch (error) {
          signal?.throwIfAborted();
          // The visitor gets the ordinary not-ready answer, so the request's
          // own record says the check failed, and how (#859).
          scope?.label("raiderIoCharacterFailure", characterFailure(error));
          logFailure(
            options.logger,
            {
              event: "raider_io_character_failed",
              ...(isUpstreamFailure(error) ? { reason: error.kind } : {})
            },
            error
          );
          return { kind: "not_ready" };
        }
      }
      return readRootOnly(
        key,
        hasStoredEvidence,
        "dossier_initial",
        assemblyContext(repositories, signal, overrides, scope)
      );
    },

    async read(key, signal, overrides, scope) {
      const repositories = scopedRepositories(scope);
      const resolved = await resolveSubjects(
        key,
        repositories,
        options.config,
        options.logger
      );
      if (!resolved) {
        // No group to show, which is also the answer for a removed character:
        // its own stored evidence is hidden like the rest of its dossier.
        if (await repositories.suppressions.isActive(key, new Date()))
          return { kind: "not_ready" };
        // Evidence is keyed by character, not by dossier. Reuse that already
        // public material here, while the ordinary assembly path below still
        // reserves stale collection work and loads the evidence, once (#820).
        if (!(await repositories.evidence.hasCompleted(key)))
          return { kind: "not_ready" };
        return readRootOnly(
          key,
          true,
          "dossier_read",
          assemblyContext(repositories, signal, overrides, scope)
        );
      }
      const { group, selected, skipped, excludedOrdered } = resolved;

      // The existing dossier stays readable while this cadence-gated background
      // sweep checks for members who joined current or historical guilds. Its
      // dispatch must not turn a usable cached dossier into an HTTP failure.
      // Do not retain the request's measurement scope after the response ends.
      void Promise.resolve()
        .then(() =>
          options.search.scheduleConnectedCharacterSweep?.(
            key,
            undefined,
            group
          )
        )
        .catch((error: unknown) => {
          logFailure(
            options.logger,
            { event: "fingerprint_sweep_schedule_failed" },
            error
          );
        });

      const at = new Date();
      const facts = groupMemberFacts(group, key);
      const groupStale =
        !group.negativeUntil &&
        !facts.runs.some((run) =>
          ["queued", "running", "retrying"].includes(run.status)
        ) &&
        !isFresh(
          facts.runs.flatMap((run) =>
            run.status === "complete" && run.completedAt
              ? [run.completedAt]
              : []
          ),
          at,
          options.config.FRESHNESS_HOURS
        ) &&
        !hasFailureBackoff(
          facts.runs,
          at,
          options.config.FRESHNESS_HOURS,
          options.config.FINGERPRINT_SWEEP_CADENCE_HOURS
        );
      // The characters "Not the same person" cut from this page, listed
      // on this page only, for its undo (#903). No id leaves the database.
      const rejected = group.rejected.map((entry) => ({
        characterUrl: entry.raiderIoUrl,
        displayName: entry.displayName
      }));
      const connectionsPending = areConnectionsPending(group, key, at);
      const { dossier } = await assembleDossier({
        root: key,
        evidenceOrigin: "dossier_read",
        subjects: selected,
        skippedSubjects: skipped,
        excludedSubjects: excludedOrdered,
        research: connectionsPending
          ? {
              state: "partial",
              message:
                "Linked characters are still being found, so more may be added."
            }
          : resolved.research,
        pageFields: {
          ...(connectionsPending ? { connectionsPending: true as const } : {}),
          ...(groupStale ? { groupStale: true } : {}),
          ...(rejected.length ? { rejected } : {})
        },
        ...assemblyContext(repositories, signal, overrides, scope)
      });
      return { kind: "ready", dossier };
    },

    async readBossEvidence(key, boss, version, scope) {
      const repositories = scopedRepositories(scope);
      // The same characters the dossier was read for: a page still showing the
      // submitted character alone asks for that character's evidence alone.
      let subjects: readonly DossierSubject[];
      const rootOnly = isRootOnlyVersion(version);
      if (rootOnly) {
        if (await repositories.suppressions.isActive(key, new Date()))
          return { kind: "not_ready" };
        subjects = [rootOnlySubject(key)];
      } else {
        const resolved = await resolveSubjects(
          key,
          repositories,
          options.config
        );
        // No group to show any more: a re-read decides what this page is now.
        if (!resolved) return { kind: "stale" };
        subjects = resolved.selected;
      }
      const keysOf = (subject: DossierSubject) => [
        subject.key,
        ...(subject.warcraftLogsAliases ?? [])
      ];
      const newest = new Map(
        (
          await repositories.evidence.snapshotRunIds(subjects.flatMap(keysOf))
        ).map((item) => [canonicalCharacterId(item.key), item.runId])
      );
      const snapshotsOf = (subject: DossierSubject): SnapshotKey[] =>
        keysOf(subject).map((candidate) => ({
          key: candidate,
          runId: newest.get(canonicalCharacterId(candidate)) ?? null
        }));
      const current = publishedVersion(
        rootOnly ? "root" : "group",
        subjects.map((subject) => ({
          key: subject.key,
          snapshots: snapshotsOf(subject)
        }))
      );
      if (current !== version) return { kind: "stale" };
      // From exactly the publications the version names, so a collection that
      // publishes from here on cannot be mixed in.
      const stored = await repositories.evidence.bossEvidence(
        [...new Set(newest.values())],
        boss
      );
      const assemble = (): ReadBossEvidenceResult => {
        const evidence = subjects.map((subject) =>
          mergeEncounterEvidence(
            snapshotsOf(subject).map((snapshot) =>
              encounterEvidence(
                snapshot.runId === null ? null : stored.get(snapshot.runId),
                subject.key,
                snapshot.key
              )
            )
          )
        );
        const kills = evidence.flatMap((item) => item.kills);
        const wipes = evidence.flatMap((item) => item.wipes);
        const raiderIoFirstKills = evidence.flatMap(
          (item) => item.raiderIoFirstKills
        );
        scope?.increment("assembledKills", kills.length);
        scope?.increment("assembledWipes", wipes.length);
        scope?.increment("assembledFirstKills", raiderIoFirstKills.length);
        const detail = dossierBossDetail(
          buildApplicantDossier({
            root: key,
            characters: subjects.map(
              ({ key, displayName, className, guild, raiderIoUrl }) => ({
                key,
                displayName,
                className,
                guild,
                raiderIoUrl
              })
            ),
            kills,
            wipes,
            raiderIoFirstKills,
            cuttingEdges: [],
            limitations: []
          }),
          boss.raidId,
          boss.bossId
        );
        return detail
          ? {
              kind: "ready",
              evidence: { publishedVersion: version, ...detail }
            }
          : { kind: "not_found" };
      };
      return scope
        ? scope.time("assemble", () => Promise.resolve(assemble()))
        : assemble();
    }
  };
}
