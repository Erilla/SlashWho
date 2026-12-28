import type {
  DiscoveryRunStatus,
  EvidenceRunOrigin,
  EvidenceRunRequestOrigin,
  DiscoveryStart,
  FingerprintReleaseReason,
  PublicErrorCode,
  SnapshotState
} from "@slashwho/contracts";
import type {
  CharacterGuild,
  CharacterKey,
  ConnectionFamily,
  LedgerReason,
  ObservationSource
} from "@slashwho/domain";
import type { RosterProfileResolutionRepository } from "./roster-profile-resolutions";
import type { GroupReadRepository } from "./group-reads";
import type { SweepProgress } from "./sweep-progress";

export type CallerClass = "anonymous" | "bot";
export type { DiscoveryStart };
export type EvidenceRunStatus =
  "queued" | "running" | "retrying" | "complete" | "partial" | "failed";
export type DiscoverySource =
  "input" | "claimed" | "declared_main" | "profile_guess" | "fingerprint";

export interface DiscoveryRun {
  id: string;
  rootKey: CharacterKey;
  rootCharacterId: string | null;
  queueJobId: string | null;
  status: DiscoveryRunStatus;
  callerClass: CallerClass;
  attempt: number;
  nextRetryAt: Date | null;
  errorCode: PublicErrorCode | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  snapshotId: string | null;
  /** What started the run; null when nothing recorded it. */
  startedFrom?: DiscoveryStart | null;
  /** When a page was first told the run had finished (#886); null if none was. */
  completionSeenAt?: Date | null;
}

/**
 * A discovery run as the operator monitor lists it: with why its latest
 * fingerprint reservation was released (#882), or null when it finished, is
 * still held, or the run never reserved one.
 */
export type RecentDiscoveryRun = DiscoveryRun & {
  fingerprintReleaseReason: FingerprintReleaseReason | null;
  sweep: SweepProgress;
};

export interface SnapshotCharacterInput {
  key: CharacterKey;
  displayName: string;
  className: string;
  level: number;
  /** The guild as at this snapshot, or null when guildless or unknown. */
  guild: CharacterGuild | null;
  raiderIoUrl: string;
  source: DiscoverySource;
}

export interface StoredSnapshotCharacter extends SnapshotCharacterInput {
  characterId: string;
  displayOrder: number;
}

export interface StoredSnapshot {
  id: string;
  runId: string;
  rootKey: CharacterKey;
  state: SnapshotState;
  limitationCode: string | null;
  refreshedAt: Date;
  characterCount: number;
  characters: StoredSnapshotCharacter[];
}

export interface CreateSnapshotInput {
  runId: string;
  rootKey: CharacterKey;
  state: SnapshotState;
  limitationCode: string | null;
  refreshedAt: Date;
  characters: SnapshotCharacterInput[];
}

export interface SnapshotHistoryItem {
  id: string;
  refreshedAt: Date;
  state: SnapshotState;
  characterCount: number;
}

export interface SnapshotHistoryPage {
  items: SnapshotHistoryItem[];
  nextCursor: string | null;
}

export interface FingerprintSweepCursor {
  /** Canonical id of the last candidate swept, or null to seal the sweep. */
  resumeAfter: string | null;
  /**
   * The Raider.IO limitation observed by the run that started this sweep.
   * `snapshots.limitation_code` is overwritten with `fingerprint_sweep_capped`
   * while the chain runs, so this is the only surviving copy and it is what the
   * sealing cycle restores.
   */
  limitationCode: string | null;
  /**
   * Region-qualified public guild observations frozen when the sweep begins.
   * They are carried through continuations so a later evidence refresh cannot
   * turn this one-hop sweep into an expanding graph traversal.
   */
  historicalGuilds?: readonly CharacterGuild[];
  /**
   * Canonical ids of the tournament profiles cycle 1 excluded. Continuation
   * cycles do no discovery of their own, so they read the exclusion from here
   * and apply it to whatever the sweep matches.
   */
  excludedTournamentCharacterIds?: readonly string[];
  /**
   * True when this cycle moved the sweep forward -- it swept at least one new
   * candidate, or it exhausted the roster. False only for a cycle that swept
   * nothing new (the budget ran out before the first candidate), which is what
   * distinguishes a stuck chain from a slow one: `continuation_failures` is
   * reset on progress and preserved otherwise.
   */
  advanced: boolean;
}

/** The next admission a capped sweep persists atomically with its cursor. */
export type FingerprintContinuationAdmission = Readonly<{
  requestCap: number;
  hourlyBudget: number;
  cadenceCutoff: Date;
}>;

export interface SnapshotRepository {
  create(
    input: CreateSnapshotInput,
    options?: { signal?: AbortSignal }
  ): Promise<StoredSnapshot>;
  createAndFinishFingerprintSweep(
    input: CreateSnapshotInput,
    fingerprint: {
      reservationId: string;
      finishedAt: Date;
      limitationCode: string | null;
      continuationAdmission?: FingerprintContinuationAdmission;
    },
    cursor: FingerprintSweepCursor,
    options?: { signal?: AbortSignal }
  ): Promise<StoredSnapshot>;
  /**
   * Appends fingerprint matches to a snapshot already published by an earlier
   * cycle of the same sweep. Never touches `discovery_runs`: the run that
   * published the snapshot is already complete.
   *
   * Returns `null` without writing anything when `runId` no longer owns the
   * cursor -- the stored `resume_snapshot_id` has moved on, or the snapshot
   * belongs to another run. Ownership is re-checked under the root lock, so a
   * fresh refresh that publishes concurrently discards this continuation
   * instead of having its own cursor overwritten by a dead one.
   */
  amendAndFinishFingerprintSweep(
    snapshotId: string,
    characters: SnapshotCharacterInput[],
    fingerprint: {
      /** The run that must still own the cursor for this amend to apply. */
      runId: string;
      reservationId: string;
      finishedAt: Date;
      limitationCode: string | null;
      continuationAdmission?: FingerprintContinuationAdmission;
    },
    cursor: FingerprintSweepCursor,
    options?: { signal?: AbortSignal }
  ): Promise<StoredSnapshot | null>;
  getCurrent(key: CharacterKey): Promise<StoredSnapshot | null>;
  /** Whether any run has ever published a snapshot rooted at this character. */
  hasPublished(key: CharacterKey): Promise<boolean>;
  /**
   * Characters whose current snapshot stores this key as their direct declared
   * main. Only the first declared-main membership is direct (later ones are a
   * forward chain), and only the latest completed snapshot per declaring root
   * contributes, so a later observation that omits the edge retires it.
   */
  listReverseDeclaredCharacters(
    key: CharacterKey
  ): Promise<readonly SnapshotCharacterInput[]>;
  find(id: string): Promise<StoredSnapshot | null>;
  listHistory(
    key: CharacterKey,
    page: { cursor: string | null; limit: number }
  ): Promise<SnapshotHistoryPage>;
}

/**
 * A manually connected character. It is stored by key, so it can be linked
 * before discovery has created its row: until then the upstream details are
 * unknown and `pending` is true, rather than a placeholder class and level
 * being invented for it.
 */
export interface ManualConnectionCharacter {
  key: CharacterKey;
  displayName: string;
  className: string | null;
  level: number;
  raiderIoUrl: string;
  pending: boolean;
  /** A reviewer's own link, one the applicant sheet watcher made, or the bot. */
  origin: "dossier" | "applicant_sheet" | "bot";
  /** A reviewer has hidden this character from the dossier evidence. */
  excluded: boolean;
}

export interface ManualConnectionRepository {
  /**
   * The group-against-group rejection check. A reviewer's add may link
   * inside one group; a bot's (`origin: "bot"`) uses the strict rule.
   */
  canAddGroupConnection?(
    root: CharacterKey,
    target: CharacterKey,
    options?: { origin: "bot" }
  ): Promise<boolean>;
  /**
   * Writes a manual link under the groups lock after the group-against-group
   * rejection check, and recomputes in the same transaction. A reviewer's add
   * (the default) converts a worker's row to a reviewer link; a bot add never
   * overwrites a row, as `add` with `{ origin: "bot" }` never does.
   */
  addGroupConnection?(
    root: CharacterKey,
    target: CharacterKey,
    onMerged?: GroupEditCallback,
    options?: { origin: "bot" }
  ): Promise<"added" | "duplicate" | "rejected">;
  removeGroupConnection?(
    root: CharacterKey,
    target: CharacterKey,
    onMerged?: GroupEditCallback
  ): Promise<"removed" | "missing">;
  setGroupExcluded?(
    root: CharacterKey,
    targets: readonly CharacterKey[],
    excluded: boolean
  ): Promise<"updated" | "missing">;
  /**
   * "Not the same person" (#903): cuts `subject`, and every Warcraft Logs
   * alias of it on the page, from `root`'s page. Writes a `rejected` row,
   * under one new rejection id, from each cut character to every character
   * `root` still reaches over live counting links that it links to directly,
   * at any age; asserts the split; then recomputes. `missing` for a subject
   * that is not a page member, is suppressed, or is `root` or its alias. A
   * split the rows did not make throws `RejectionDidNotSplitError` and
   * writes nothing.
   */
  rejectFromGroup?(
    root: CharacterKey,
    subject: CharacterKey,
    onMerged?: GroupEditCallback
  ): Promise<"rejected" | "missing">;
  /**
   * Undoes every rejection action taken on `root`'s page whose subject is
   * `subject` or a Warcraft Logs alias of it, whole actions only, then
   * recomputes. `missing` alike for a suppressed, unknown or never-rejected
   * subject.
   */
  undoRejection?(
    root: CharacterKey,
    subject: CharacterKey,
    onMerged?: GroupEditCallback
  ): Promise<"undone" | "missing">;
  /** Exclusions for snapshot-discovered characters; manual links keep their flag. */
  listDiscoveredExclusions?(
    root: CharacterKey
  ): Promise<readonly CharacterKey[]>;
  setDiscoveredExcluded?(
    root: CharacterKey,
    character: CharacterKey,
    excluded: boolean
  ): Promise<"updated" | "missing">;
  list(root: CharacterKey): Promise<readonly ManualConnectionCharacter[]>;
  add(
    root: CharacterKey,
    character: CharacterKey,
    options?:
      { origin: "applicant_sheet"; applicationId: string } | { origin: "bot" }
  ): Promise<"added" | "duplicate">;
  /**
   * Hides the character from the dossier evidence, or restores it. Reports a
   * connection that is no longer linked rather than reporting a change it did
   * not make: two reviewers can hold the same dossier at once.
   */
  setExcluded(
    root: CharacterKey,
    character: CharacterKey,
    excluded: boolean
  ): Promise<"updated" | "missing">;
  remove(
    root: CharacterKey,
    character: CharacterKey
  ): Promise<"removed" | "missing">;
}

export interface SuppressionRepository {
  suppress(
    key: CharacterKey,
    reason: string,
    expiresAt: Date | null
  ): Promise<void>;
  isActive(key: CharacterKey, at?: Date): Promise<boolean>;
  /** The `keys` with an active suppression, read in one query. */
  listActive(
    keys: readonly CharacterKey[],
    at?: Date
  ): Promise<readonly CharacterKey[]>;
  cleanupExpired(at?: Date): Promise<number>;
}

/** The canonical character row, written before discovery has published one. */
export interface CharacterRepository {
  /**
   * Ensures the canonical row and returns its id. An existing row is left
   * untouched, so a snapshot's class, level, name or URL is never lowered.
   */
  ensure(input: {
    key: CharacterKey;
    displayName: string;
    className: string;
    level: number;
    raiderIoUrl: string;
  }): Promise<string>;
  find(key: CharacterKey): Promise<boolean>;
}

/** One character on the landing page's list of recent dossier searches. */
export interface RecentDossierSearch {
  key: CharacterKey;
  /** Null until discovery has created the character. */
  displayName: string | null;
  searchedAt: Date;
  /**
   * Whether the dossier is still being researched: a discovery or evidence run
   * for the character, or for any other member of its page, is queued, running
   * or retrying.
   */
  inProgress: boolean;
}

/**
 * The characters people have opened dossiers for, one row per character. It
 * records what was searched and when, and nothing about who searched.
 */
export interface RecentDossierSearchRepository {
  /** A repeat search for the same character moves its time forward. */
  record(key: CharacterKey, at?: Date): Promise<void>;
  /** Newest first, leaving out suppressed characters. */
  listRecent(limit: number): Promise<readonly RecentDossierSearch[]>;
}

/** One slot of a caller's allowance, for the hashed bucket alone. */
export type CallerCharge = Readonly<{
  callerBucketHash: string;
  limit: number;
  expiresAt: Date;
}>;

export interface RateLimitRepository {
  /** Whether a slot is left, without taking it. Holds nothing for later. */
  check(
    callerBucketHash: string,
    limit: number,
    at?: Date
  ): Promise<{ allowed: boolean; retryAt: Date | null }>;
  reserve(
    callerBucketHash: string,
    limit: number,
    expiresAt: Date,
    at?: Date
  ): Promise<{ allowed: boolean; retryAt: Date | null }>;
  /** `reserve` in one round trip, for the reads that page polling repeats. */
  reserveRead(
    callerBucketHash: string,
    limit: number,
    expiresAt: Date,
    at?: Date
  ): Promise<{ allowed: boolean; retryAt: Date | null }>;
  cleanupExpired(at?: Date): Promise<number>;
}

export interface NegativeCacheEntry {
  key: CharacterKey;
  expiresAt: Date;
}

export interface NegativeCacheRepository {
  put(key: CharacterKey, expiresAt: Date): Promise<void>;
  putAndFailRun(
    key: CharacterKey,
    expiresAt: Date,
    runId: string,
    options?: { signal?: AbortSignal }
  ): Promise<void>;
  find(key: CharacterKey, at?: Date): Promise<NegativeCacheEntry | null>;
  cleanupExpired(at?: Date): Promise<number>;
}

export interface CharacterEvidenceRun {
  id: string;
  key: CharacterKey;
  queueJobId: string | null;
  status: EvidenceRunStatus;
  attempt: number;
  limitationCode: string | null;
  parseLimitationCode: string | null;
  /**
   * Every parse shortfall the run met, of which `parseLimitationCode` is the
   * one it is judged by. Absent when there were none.
   */
  parseLimitationCodesSeen?: readonly string[];
  /** Finished collection omitted fights whose timestamps could not be used. */
  omittedInvalidTimestamp?: boolean;
  /**
   * Reserved as a light refresh: one page of history, bookmark untouched.
   * Absent on every other run.
   */
  lightRefresh?: boolean;
  retryAfterAt: Date | null;
  errorCode: string | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  wclClientIdEncrypted: string | null;
  wclClientSecretEncrypted: string | null;
  accountCredentialOwnerId?: string | null;
  accountCredentialVersion?: number | null;
  /**
   * Reserved with a visitor's or an account's key (#856). It outlives the key,
   * so a claim that finds none can say the run fell back. Absent when it was
   * not, or when the run predates the marker.
   */
  reservedWithVisitorKey?: boolean;
  /** The character's class, carried so evidence collection can resolve shared specialisation names. */
  className: string | null;
  /** What the run was reserved to do; see `EvidenceRunMode`. */
  mode: EvidenceRunMode;
  /** Why the run was queued, fixed when it was reserved (#708). */
  origin: EvidenceRunOrigin;
  /** The Journal raid id a `tier_search` run searches, and null otherwise. */
  tierSearchRaidId: string | null;
  /** Why this run's Raider.IO logged-encounter reads fell short (#732). Absent when they did not. */
  raiderIoLimitationCode?: string | null;
  /**
   * The run published without scanning the Warcraft Logs kill history, as a
   * light or targeted run does. Absent when it scanned. A negative conclusion
   * never rests on such a run.
   */
  killScanSkipped?: boolean;
}

/**
 * `full` is every collection there has always been. `tier_search` is a
 * targeted collection of one selected tier (#450): its guild attendance and
 * ranked kills, with their parses, and no history scan or other provider. It
 * publishes additively, so nothing it did not find is dropped, and it leaves
 * the ordinary run's freshness, limitations, history cursor and cutting edges
 * as they were. A capped ranked walk keeps this mode on budgeted automatic
 * continuations; completed guild attendance can be reused.
 */
export type EvidenceRunMode = "full" | "tier_search";

/**
 * The Warcraft Logs key a reserved run carries: a visitor's header key,
 * encrypted, or a reference to an account's saved key; never both. Null or
 * absent is the service's own key.
 */
export type EvidenceRunCredentials =
  | {
      wclClientIdEncrypted: string;
      wclClientSecretEncrypted: string;
      accountId?: never;
      credentialVersion?: never;
    }
  | {
      accountId: string;
      credentialVersion: number;
      wclClientIdEncrypted?: never;
      wclClientSecretEncrypted?: never;
    }
  | null;

export type { EvidenceRunOrigin, EvidenceRunRequestOrigin };

/**
 * Why a tier search was or was not reserved. `recent` is the per-tier,
 * per-character rate limit; `no_evidence` means there is nothing yet to add
 * to, so an ordinary collection has to come first.
 */
/** The newest tier search of one raid for a character, for the dossier. */
export type LatestTierSearch = Readonly<{
  /** The character the search was for. */
  key: CharacterKey;
  /** The Journal raid id the search was asked for. */
  raidId: string;
  status: EvidenceRunStatus;
  createdAt: Date;
  /** The search's run, so a dossier can watch it while it is in flight. */
  runId?: string;
}>;

/**
 * What is stored about a character that says what searching one tier again
 * would cost, or that it would find nothing (#851). Facts only: what they
 * mean is decided in `packages/application`.
 */
export type TierSearchSignals = Readonly<{
  key: CharacterKey;
  /** A run of any mode is in flight, so what is stored may be about to change. */
  active: boolean;
  /** When a former name was last linked to the character; null for none. */
  formerNameAddedAt: Date | null;
  /** The distinct guilds its stored kills were in. */
  knownGuilds: number;
  /** Every raid and boss its stored kills and wipes are of, each once. */
  storedEncounters: readonly Readonly<{
    raidName: string;
    bossName: string;
    journalBossId: string | null;
  }>[];
  /** Its newest search of the tier, whatever became of it. */
  newestSearch: Readonly<{
    status: EvidenceRunStatus;
    createdAt: Date;
    /** Published by the evidence rules in force now. */
    currentVersion: boolean;
    /** Its ranked walk began at the start and reached the end. */
    wholeRankedWalk: boolean;
    /** The publishing attempt's `tier_search_outcome`; null when unrecorded. */
    attendanceOutcome: string | null;
    /** What that attempt spent on guild attendance; null when unrecorded. */
    attendanceRequests: number | null;
  }> | null;
  /** A search now would go on with its ranked walk and walk no guild again. */
  attendanceSkipped: boolean;
  /** Every Warcraft Logs request the last measured search made; null if none. */
  lastRequests: number | null;
  /** The part of `lastRequests` that was guild attendance. */
  lastAttendanceRequests: number | null;
}>;

/**
 * Where one evidence run has got to: its status and each step's state, in
 * order. Nothing else about the run, so a page can watch it cheaply.
 */
export type EvidenceRunProgress = Readonly<{
  id: string;
  key: CharacterKey;
  status: EvidenceRunStatus;
  /**
   * Whether the run carries a limitation while still active: a points-budget
   * deferral, which can hold a `running` run for up to an hour.
   */
  deferred: boolean;
  phases: readonly Pick<EvidenceRunPhase, "id" | "state" | "limitationCode">[];
}>;

export type TierSearchReservationResult =
  | { kind: "reserved"; run: CharacterEvidenceRun }
  | { kind: "active"; run: CharacterEvidenceRun }
  | { kind: "recent"; run: CharacterEvidenceRun }
  | { kind: "no_evidence" }
  /** The caller has no slot left for `charge`, so nothing was reserved. */
  | { kind: "rate_limited"; retryAt: Date };

/**
 * The deliberately narrow evidence-run projection available to the operator
 * monitor. Run ids, queue ids, collection payloads, costs, and encrypted
 * visitor credentials are not part of this boundary.
 */
export type EvidenceMonitorRun = Readonly<{
  key: CharacterKey;
  status: EvidenceRunStatus;
  origin: EvidenceRunOrigin;
  /** The dossier root recorded at reservation; null when none was. */
  root: CharacterKey | null;
  evidenceVersion: number;
  attempt: number;
  limitationCode: string | null;
  parseLimitationCode: string | null;
  retryAfterAt: Date | null;
  errorCode: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  /** The in-flight run's steps in order; empty once the run has settled. */
  phases: readonly EvidenceMonitorPhase[];
}>;

export type EvidenceMonitorPhase = Pick<
  EvidenceRunPhase,
  "id" | "state" | "limitationCode"
>;

/** A privacy-safe operational projection; provider payloads never enter it. */
export type EvidenceRunPhase = Readonly<{
  id: string;
  ordinal: number;
  state:
    | "pending"
    | "active"
    | "completed"
    | "skipped"
    | "limited"
    | "failed"
    | "cancelled";
  startedAt: Date | null;
  completedAt: Date | null;
  limitationCode: string | null;
}>;

export type CharacterMythicKillParseMetric =
  | Readonly<{ state: "available"; percentile: number }>
  | Readonly<{ state: "not_applicable" | "unavailable" }>;

export type CharacterMythicKillPerformance = Readonly<{
  spec?: Readonly<{ name: string; iconUrl: string }> | null;
  damage: CharacterMythicKillParseMetric;
  healing: CharacterMythicKillParseMetric;
  bossDamage: CharacterMythicKillParseMetric;
}>;

export interface CharacterMythicKillInput {
  raidId: string;
  raidName: string;
  bossId: string;
  bossName: string;
  journalBossId: string | null;
  bossOrder: number;
  killedAt: string;
  reportUrl: string;
  fightUrl: string;
  /** Region is absent only on evidence stored before report guild regions. */
  guild: {
    name: string;
    realm: string;
    region?: CharacterKey["region"];
  } | null;
  /** Absent on evidence collected before Warcraft Logs exposed report owners. */
  uploader?: string | null;
  /** Raider.IO's confirmed world rank for this kill, if available. */
  historicWorldRank?: number | null;
  /** A successful ranking response, including one with no unique match. */
  historicRankCheckedAt?: string | null;
  performance: CharacterMythicKillPerformance;
}

export interface StoredCharacterMythicKill extends CharacterMythicKillInput {
  id: string;
  /**
   * ISO 8601 of when this fight's rankings were last asked about and
   * answered, or null if they never have been. An answer of "no ranking" is
   * still an answer, so this is not derivable from the parse states.
   */
  parsesReadAt: string | null;
}

/**
 * A character's best Mythic parse for one encounter of one raid zone. It is a
 * claim about the character's history rather than about any stored kill, so it
 * carries a rankings link instead of a fight link and is keyed by encounter
 * rather than by fight.
 */
export interface CharacterTierBestParseInput {
  raidId: string;
  raidName: string;
  bossId: string;
  bossName: string;
  rankingsUrl: string;
  performance: CharacterMythicKillPerformance;
}

export interface StoredCharacterTierBestParse extends CharacterTierBestParseInput {
  id: string;
}

export interface CharacterMythicWipeInput {
  raidId: string;
  raidName: string;
  bossId: string;
  bossName: string;
  journalBossId: string | null;
  bossOrder: number;
  attemptedAt: string;
  reportUrl: string;
  fightUrl: string;
  /** Absent on evidence collected before report provenance was stored. */
  guild?: { name: string; realm: string } | null;
  /** Absent on evidence collected before Warcraft Logs exposed report owners. */
  uploader?: string | null;
}

export interface StoredCharacterMythicWipe extends CharacterMythicWipeInput {
  id: string;
}

export type CharacterCuttingEdgeInput = Readonly<{
  achievementId: string;
  completedAt: string;
}>;

export type RaiderIoLoggedEncounterRole = "tank" | "healer" | "dps";

/** One raider on a Raider.IO logged encounter's roster, as stored (#732). */
export interface RaiderIoLoggedEncounterMemberInput {
  raiderIoCharacterId: number;
  name: string;
  /** The Blizzard realm slug: lower case, accents dropped, as a character key. */
  realm: string;
  region: string;
  className: string;
  specName: string;
  role: RaiderIoLoggedEncounterRole;
  /** Null when Raider.IO did not say; never zero. */
  itemLevel: number | null;
}

/**
 * Raider.IO's parsed combat log of one Mythic kill. Shared: stored once for
 * every character and run that names it. The kill is kept as first read; a
 * later read may change only the roster and the guild's privacy, so a guild
 * that hides its roster after the kill hides it here too. Never its
 * uploaders, never the response.
 */
export interface RaiderIoLoggedEncounterInput {
  loggedEncounterId: number;
  raidSlug: string;
  bossSlug: string;
  pulledAt: string;
  defeatedAt: string;
  durationMs: number;
  /** Null for a kill with no guild: a pug. */
  guild: { name: string; realm: string; region: string } | null;
  itemLevel: { average: number; min: number; max: number };
  deathCount: number;
  /** Null where Raider.IO gives no Vantus data for the boss; never zero runes. */
  vantusCount: number | null;
  /**
   * Until when the guild shares its raids, as Raider.IO last said, or null
   * where it named no end. A visible roster is read again once it has passed.
   */
  shareRaidUntil: string | null;
  rosterState: "available" | "private";
  /** Empty when the roster is private. */
  members: readonly RaiderIoLoggedEncounterMemberInput[];
}

export interface StoredRaiderIoLoggedEncounter extends RaiderIoLoggedEncounterInput {
  /** ISO 8601 of the read that stored this answer. */
  readAt: string;
}

/** Raider.IO's permanent refusals of a logged encounter: a deleted log, a 403, or a log of another kill. */
export type RaiderIoLoggedEncounterUnavailableCode =
  "not_found" | "private" | "schema_drift";

/**
 * A logged encounter Raider.IO answered for permanently without one. Stored
 * so later runs do not ask again until it is due a re-read, and never over a
 * read encounter.
 */
export interface RaiderIoLoggedEncounterUnavailableInput {
  loggedEncounterId: number;
  code: RaiderIoLoggedEncounterUnavailableCode;
}

export interface StoredRaiderIoLoggedEncounterUnavailable extends RaiderIoLoggedEncounterUnavailableInput {
  readAt: string;
}

/** What one run learned about logged encounters, to store in one call. */
export type RaiderIoLoggedEncounterAnswers = Readonly<{
  encounters: readonly RaiderIoLoggedEncounterInput[];
  unavailable: readonly RaiderIoLoggedEncounterUnavailableInput[];
}>;

/** The stored answers among some ids: read encounters and permanent refusals. */
export type StoredRaiderIoLoggedEncounterAnswers = Readonly<{
  encounters: readonly StoredRaiderIoLoggedEncounter[];
  unavailable: readonly StoredRaiderIoLoggedEncounterUnavailable[];
}>;

/**
 * A stored encounter as a dossier may show it. `members` leaves out every
 * raider under an active suppression, so a removed character never appears on
 * anyone's dossier; `roleCounts` counts everyone Raider.IO listed.
 */
export interface PublishedRaiderIoLoggedEncounter extends StoredRaiderIoLoggedEncounter {
  roleCounts: Readonly<Record<RaiderIoLoggedEncounterRole, number>>;
}

/**
 * One Raider.IO Mythic first kill of the run's character, as a run publishes
 * it (#732). `read` names a stored logged encounter. `unavailable` with an id
 * and a code is an encounter not read, and why; `unavailable` with neither is
 * a kill Raider.IO holds no log of.
 */
export interface CharacterRaiderIoFirstKillInput {
  raidSlug: string;
  bossSlug: string;
  /** The logged encounter's defeat once read; until then Raider.IO's first-defeated time. */
  killedAt: string;
  /** Raider.IO's attribution from the kill list, shown only while the log is unread. */
  guild: { name: string; realm: string; region: string } | null;
  loggedEncounterId: number | null;
  encounterState: "read" | "unavailable";
  encounterLimitationCode: string | null;
  historicWorldRank: number | null;
  /** When the rank was last looked up; set with a null rank too, so a checked kill is not asked about again. */
  historicRankCheckedAt: string | null;
  /**
   * Whether this kill passed the presence check against a visible roster.
   * Absent reads as false, so an unchecked kill is checked again; never
   * inferred from the roster's history.
   */
  presenceChecked?: boolean;
}

export interface StoredCharacterRaiderIoFirstKill extends CharacterRaiderIoFirstKillInput {
  /** The stored encounter a `read` row names, as a dossier may show it; null otherwise. */
  encounter: PublishedRaiderIoLoggedEncounter | null;
}

/** A stored encounter without its raiders: only whether any may be shown (#827). */
export type SummarisedRaiderIoLoggedEncounter = Omit<
  StoredRaiderIoLoggedEncounter,
  "members" | "roleCounts"
> &
  Readonly<{ rosterShown: boolean }>;

export type SummarisedRaiderIoFirstKill = CharacterRaiderIoFirstKillInput &
  Readonly<{ encounter: SummarisedRaiderIoLoggedEncounter | null }>;

/**
 * Every code the Raider.IO logged-encounter phase can fall short with, the
 * same set as `RaiderIoEvidenceLimitation`. The cost table's CHECK holds it
 * too, so a new code needs a migration (#891).
 */
export const EVIDENCE_RAIDERIO_LIMITATION_CODES = [
  "not_found",
  "private",
  "rate_limited",
  "request_cap",
  "unavailable",
  "schema_drift"
] as const;

export type EvidenceRaiderIoLimitationCode =
  (typeof EVIDENCE_RAIDERIO_LIMITATION_CODES)[number];

/**
 * Every class of Warcraft Logs query a schema drift can be traced to, the same
 * set as `WarcraftLogsQueryType`. Held by a CHECK like the codes above.
 */
export const EVIDENCE_LIMITATION_QUERIES = [
  "history_scan",
  "history_actors",
  "character_guilds",
  "guild_attendance",
  "guild_reports",
  "report_hydration",
  "zone_rankings",
  "fight_parses",
  "ranking_identities"
] as const;

export type EvidenceLimitationQuery =
  (typeof EVIDENCE_LIMITATION_QUERIES)[number];

/** What one run hands storage about the character's Raider.IO first kills. */
export type RaiderIoFirstKillsPublication = Readonly<{
  kills: readonly CharacterRaiderIoFirstKillInput[];
  /**
   * The Raider.IO raids the run's kill-list requests answered for. A complete
   * publish keeps stored first kills of every other raid: the run
   * deliberately did not look there.
   */
  askedRaidSlugs: readonly string[];
  /** Why the logged-encounter phase fell short, or null. Makes a partial run explicable. */
  limitationCode: EvidenceRaiderIoLimitationCode | null;
}>;

export interface CompletedCharacterEvidence {
  run: CharacterEvidenceRun;
  /** Internal cache generation used to invalidate evidence after a parser fix. */
  evidenceVersion?: number;
  kills: readonly StoredCharacterMythicKill[];
  wipes: readonly StoredCharacterMythicWipe[];
  tierBests: readonly StoredCharacterTierBestParse[];
  cuttingEdges: readonly CharacterCuttingEdgeInput[];
  /** True only when this run completed its Blizzard achievement phase. */
  cuttingEdgesCollected?: boolean;
  raiderIoFirstKills?: readonly StoredCharacterRaiderIoFirstKill[];
  wipeCapable: boolean;
}

/**
 * A publication as a dossier read needs it (#827): no raiders, no uploaders,
 * and of the wiped pulls only the newest of each night in each report.
 */
export type DossierCharacterEvidence = Omit<
  CompletedCharacterEvidence,
  "raiderIoFirstKills"
> &
  Readonly<{
    /**
     * The newest publication, which every row here was loaded from. After a
     * tier search it is not `run`, which stays the last full collection.
     */
    snapshotRunId: string;
    raiderIoFirstKills: readonly SummarisedRaiderIoFirstKill[];
  }>;

/** One publication's whole evidence for one boss. */
export type StoredBossEvidence = Readonly<{
  kills: readonly StoredCharacterMythicKill[];
  wipes: readonly StoredCharacterMythicWipe[];
  raiderIoFirstKills: readonly StoredCharacterRaiderIoFirstKill[];
}>;

/**
 * `kind` answers "is the stored evidence usable" and `active` answers "is a
 * collection running" -- two independent questions. A refresh deliberately
 * forces a run past the freshness window, so fresh evidence and an in-flight
 * run coexist; a reader that infers one from the other reports a refresh it
 * started as no work at all.
 */
/** The two immutable publications selected before payload hydration. */
export type CompletedEvidenceSelection = Pick<
  CompletedCharacterEvidence,
  "run" | "wipeCapable"
> & { snapshotRunId: string; evidenceVersion: number };

export type EvidenceSettlementKill = Pick<
  StoredCharacterMythicKill,
  "raidId" | "killedAt" | "fightUrl"
>;

/**
 * A request-scoped timer for one named read step inside a repository call.
 *
 * The label is a closed, static identifier: it reaches `dbMaxCallName`, which
 * the logs allowlist, so it must never carry a character, realm or query. The
 * caller-supplied work runs exactly where it would have run without an
 * observer, on the same client, so rows, suppression filtering and ordering
 * are unchanged.
 */
export type EvidenceReadStepMeasurement = <T>(
  label: "evidence.raiderIoRoster",
  work: () => Promise<T>
) => Promise<T>;

/** Reads needed to choose light/full policy without loading display evidence. */
export type EvidenceSchedulingReads = Pick<
  EvidenceRepository,
  | "terminalTiers"
  | "lastRaiderIoRecoveryAt"
  | "hydratedFightUrls"
  | "collectedTierZones"
> & {
  storedEvidenceTiers(key: CharacterKey): Promise<{
    /** One row per distinct boss, with the names that place its raid. */
    kills: readonly Readonly<{
      raidId: string;
      raidName?: string;
      bossName?: string;
      journalBossId?: string | null;
    }>[];
    wipes: readonly { raidId: string }[];
    lastCleanKillScanAt?: string;
    historyScanResumePage?: number;
    historicAliasProgress?: readonly Pick<
      HistoricAliasScanProgress,
      "historyScanResumePage"
    >[];
  }>;
  completedSettlementKills(
    selection: CompletedEvidenceSelection
  ): Promise<readonly EvidenceSettlementKill[]>;
};

/**
 * Runs only for a new full reservation, under its character lock. Use only
 * the supplied transaction-bound reads: no provider/queue calls, pool reads
 * or side effects. Do not retain the read view beyond this callback. Return
 * light/full policy; it is persisted before visibility.
 */
export type EvidenceRunPreparation = (input: {
  completed: CompletedEvidenceSelection | null;
  completedVersionCurrent: boolean;
  reads: EvidenceSchedulingReads;
  /** Times any roster read this callback performs, at its declared position. */
  measureReadStep?: EvidenceReadStepMeasurement;
}) => Promise<boolean>;

export type EvidenceReservationResult<Completed = CompletedCharacterEvidence> =
  | {
      kind: "fresh";
      run: CharacterEvidenceRun;
      completed: Completed;
      /** An in-flight run collecting over this already-fresh evidence. */
      active: CharacterEvidenceRun | null;
      /**
       * When a capped tier search next continues, adding to this evidence
       * without it going stale (#663). Optional for a store that keeps no tier
       * searches.
       */
      tierSearchResumesAt?: Date | null;
    }
  | {
      kind: "active";
      run: CharacterEvidenceRun;
      completed: Completed | null;
      /** Always the joined run -- the same value as `run`. */
      active: CharacterEvidenceRun;
    }
  | {
      kind: "reserved";
      run: CharacterEvidenceRun;
      completed: Completed | null;
      /** Always the run this call created -- the same value as `run`. */
      active: CharacterEvidenceRun;
      /**
       * Whether `completed` was collected by the current collector. A snapshot
       * from an older one is re-collected in full whatever else it holds, so a
       * caller deciding how much this run should read must not treat it as
       * settled. Absent reads as false.
       */
      completedVersionCurrent?: boolean;
    };

/**
 * The parts of a character's Warcraft Logs evidence that settle independently,
 * so a collection fix can re-collect one without disturbing the others.
 */
export type EvidenceCollectionDomain = "kills" | "parses" | "tier_bests";

/** A verified kill whose night was searched to the end and held nothing. */
export type EmptyAttendanceSearch = Readonly<{
  /** Raider.IO's first-defeated time, as an ISO string. */
  at: string;
  guild: Readonly<{ name: string; realm: string; region: string }>;
}>;

/** Where and when one stored kill happened, without its evidence. */
export type StoredKillTier = Readonly<{
  raidId: string;
  raidName: string;
  /**
   * The boss, so a combined zone such as `VS / DR / MQD`, which names no raid,
   * can still be placed in one. Absent from an implementation that does not
   * store it.
   */
  bossName?: string;
  journalBossId?: string | null;
  killedAt: string;
  /**
   * The report the kill came from, so a kill the character's own history
   * does not list can be re-read directly rather than searched for again.
   */
  reportUrl?: string;
}>;

/** A guild stored evidence places the character in. */
export type StoredEvidenceGuild = Readonly<{
  name: string;
  realm: string;
  region: CharacterKey["region"];
}>;

/** Where and when one stored wipe happened, without its evidence. */
export type StoredWipeTier = Readonly<{
  raidId: string;
  /**
   * Carried so the scan floor can tell a raid zone from one it knows is not a
   * raid. A wipe in a Mythic dungeon held the floor down exactly as a kill in
   * one did (#346).
   */
  raidName: string;
  /** The boss, as on a stored kill tier. */
  bossName?: string;
  journalBossId?: string | null;
  attemptedAt: string;
  /**
   * The report the wipe came from, so a wipe found through guild attendance,
   * absent from the character's own history, can be re-read rather than
   * dropped by the next complete publish.
   */
  reportUrl?: string;
}>;

/**
 * Everything a character holds that a complete publish would drop if the scan
 * stopped above it. Kills and wipes travel together because the publish keeps
 * them on the same condition.
 */
export type StoredEvidenceTiers = Readonly<{
  kills: readonly StoredKillTier[];
  wipes: readonly StoredWipeTier[];
  /**
   * The guilds the stored kills were in, as places a tier search walks
   * attendance for. Absent from an implementation that does not know them.
   */
  guilds?: readonly StoredEvidenceGuild[];
  /** When the last complete history scan was published, if known. */
  lastCleanKillScanAt?: string;
  /**
   * The first page below a capped prefix that decoded cleanly. Absent means
   * either no capped scan has published one, or a later clean scan completed.
   */
  historyScanResumePage?: number;
  /** The final report code on the stored boundary page, used to validate its offset. */
  historyScanResumeBoundaryReportCode?: string;
  /** Cursor and parse state for each former identity, carried by a published run. */
  historicAliasProgress?: readonly HistoricAliasScanProgress[];
  /** Rotates scarce history requests fairly across the current name and aliases. */
  identityScanTurn?: number;
  rankedBackfillCursor?: StoredRankedBackfillCursor;
  /** A prior search of this tier completed its guild attendance walk. */
  tierSearchAttendanceComplete?: boolean;
  /**
   * Whether the newest completed run established that its only unfinished
   * collection work was parses. Absent is conservative: it does not license
   * skipping a scan.
   */
  parseWorkOutstanding?: boolean;
  parseOnlyKills?: readonly CharacterMythicKillInput[];
}>;

export type HistoricAliasScanProgress = Readonly<{
  key: CharacterKey;
  historyScanResumePage?: number;
  historyScanResumeBoundaryReportCode?: string;
  historyComplete?: boolean;
  parseWorkOutstanding?: boolean;
  /** Alias fights awaiting rankings after a capped parse pass. */
  pendingParseFightUrls?: readonly string[];
}>;

/** JSON cursor for an explicit tier's ranked report walk. */
export type StoredRankedBackfillCursor = Readonly<{
  journalRaidId: string;
  characterId?: number;
  zoneIds: readonly number[];
  partitionIds?: readonly number[];
  zoneEncounterIds?: readonly (readonly number[] | null)[];
  acceptedFightKeys?: readonly string[];
  failingReport?:
    | Readonly<{ code: string; attempts: number; unanswered: number }>
    | undefined;
  skippedReportCodes?: readonly string[];
  answeredReportCode?: string;
  zonesLoaded: boolean;
  zoneIndex: number;
  encounterIds: readonly number[];
  encountersLoaded: boolean;
  encounterIndex: number;
  metricIndex: number;
  reportIndex: number;
}>;

/** One raid a character is finished collecting one domain of evidence for. */
export type TerminalTier = Readonly<{
  /** The Warcraft Logs zone id, as carried on the character's stored kills. */
  raidId: string;
  domain: EvidenceCollectionDomain;
}>;

/**
 * Stored reports outside finished raids that a run neither found on its page
 * nor re-read (#847). It says nothing about them, so a complete publish keeps
 * every row they hold, and no raid they hold a row in is marked finished.
 */
export type UnreadStoredReports = Readonly<{
  reportCodes: readonly string[];
  raidIds: readonly string[];
}>;

/**
 * One run's collected evidence, held between a finished Warcraft Logs scan and
 * a successful publication. Timestamps are ISO strings because this crosses a
 * JSON boundary; everything else is the publication input verbatim.
 *
 * Normalised gateway facts only. Never credentials.
 */
export interface StagedEvidenceCollection {
  state: "complete" | "partial";
  scanSkipped?: boolean;
  omittedInvalidTimestamp?: boolean;
  /**
   * Updates the stored history cursor: a page number resumes below a proved
   * prefix; null clears it after a clean full scan; absent preserves it.
   */
  historyScanResumePage?: number | null;
  historyScanResumeBoundaryReportCode?: string | null;
  historicAliasProgress?: readonly HistoricAliasScanProgress[];
  rankedBackfillCursor?: StoredRankedBackfillCursor | null;
  limitationCode: string | null;
  parseLimitationCode: string | null;
  /**
   * Every distinct parse limitation the run raised. Optional because a stage
   * written before #349 does not carry it.
   */
  parseLimitationCodesSeen?: readonly string[];
  /** ISO 8601, or null when the publication carries no retry hint. */
  retryAfterAt: string | null;
  kills: readonly CharacterMythicKillInput[];
  wipes: readonly CharacterMythicWipeInput[];
  tierBests: readonly CharacterTierBestParseInput[];
  /** Blizzard cutting-edge facts collected with this run. */
  cuttingEdges?: readonly CharacterCuttingEdgeInput[];
  /** The run's Raider.IO first kills. Absent means the run did not read them. */
  raiderIoFirstKills?: RaiderIoFirstKillsPublication;
  /**
   * Fight URLs the run got a ranking answer about, so a republished stage
   * records the attempts it paid for rather than making the next run pay
   * again. Optional because a stage written before this field existed is
   * still republishable; absent means no attempt is recorded, which costs a
   * request and nothing else.
   */
  parsedFightUrls?: readonly string[];
  /** ISO 8601. */
  completedAt: string;
  /**
   * Raids the run attributed a parse-domain limitation to, which is the one
   * input terminal marking needs that no other column records. Without it a
   * republished stage stores evidence but settles nothing, and the character
   * re-pays for zones and scan pages it had already earned the right to stop
   * re-querying.
   *
   * Optional because stages written before this field existed are still
   * republishable. **Absent is not the same as empty**: a stage that cannot
   * say which raids it had trouble with settles nothing at all, because
   * reading its silence as "none" would mark a troubled raid terminal and
   * freeze the parse gaps that trouble was raised to keep open.
   */
  troubledRaidIds?: Readonly<{
    parses: readonly string[];
    tierBests: readonly string[];
  }>;
  /**
   * Rankings zones the run found settled for tier bests. Decided when it
   * collected, because it takes stored kills the stage does not hold. Absent
   * means none, which only costs a zone being asked for again.
   */
  settledTierZones?: readonly string[];
  /**
   * The query behind the run's schema drift, so an attempt that republishes
   * this stage can still name it (#891). Absent when there was no drift, or on
   * a stage written before the field existed.
   */
  limitationQuery?: EvidenceLimitationQuery;
  /**
   * Written by every run, empty when nothing was left unread. **Absent is not
   * the same as empty**: a stage written before this field existed cannot say
   * what it left unread, so it is republished as `"unknown"`.
   */
  unreadStoredReports?: UnreadStoredReports;
}

/** Rankings lookup failures by closed class; `total` is their sum (#892). */
export type RaiderIoRankingsFailureCounts = Readonly<{
  total: number;
  notFound: number;
  http4xx: number;
  http5xx: number;
  timeout: number;
  network: number;
  schema: number;
  throttled: number;
  private: number;
  thrown: number;
}>;

/**
 * What is known of an attempt before it collects anything (#890): the budget
 * it was given and the allowance it opened on. Stored as a `running` cost row,
 * so an attempt cancelled by a deploy still leaves one.
 */
export type EvidenceRunCostOpening = Readonly<
  Pick<
    EvidenceRunCost,
    | "runId"
    | "attempt"
    | "credentials"
    | "pointsLimitPerHour"
    | "pointsRemainingBefore"
    | "requestCapUsed"
    | "parseRequestCapUsed"
  > & {
    pointsResetInSecondsBefore: number | null;
    mode: EvidenceRunMode;
    origin: EvidenceRunOrigin;
    tierSearchRaidId: string | null;
    queueWaitMs: number | null;
    slotWaitMs: number | null;
  }
>;

/**
 * Whose allowance an attempt spent, as a class and never an identity.
 * `service_fallback` spent the service's, like `own`, on a run reserved with a
 * visitor's key that was gone or unusable at claim (#856). A query about the
 * service's allowance has to count both.
 */
export type EvidenceRunCostCredentials = "own" | "visitor" | "service_fallback";

/**
 * What one attempt of an evidence run spent, and the configuration it spent it
 * under. Written once per attempt, from the same record the `evidence_job` log
 * line is built from, so the table and the log can never disagree.
 */
export type EvidenceRunCost = Readonly<{
  runId: string;
  attempt: number;
  /** How the attempt ended, as `evidence_job` names it. */
  outcome: string;
  credentials: EvidenceRunCostCredentials;
  limitationCode: string | null;
  parseLimitationCode: string | null;
  /**
   * Why the Raider.IO logged-encounter phase fell short, which alone can make
   * a run partial (#891). Null when it did not, or never ran.
   */
  raiderIoLimitationCode: EvidenceRaiderIoLimitationCode | null;
  /** The Warcraft Logs query the attempt last met a schema drift in, or null. */
  limitationQuery: EvidenceLimitationQuery | null;
  /**
   * The spend readings, each null when the allowance could not be read. Null
   * is `unavailable`; it is never collapsed into a zero, which is a legitimate
   * reading of a run that spent nothing.
   */
  pointsSpent: number | null;
  pointsLimitPerHour: number | null;
  pointsRemainingBefore: number | null;
  pointsRemainingAfter: number | null;
  /**
   * The opening reading's countdown to the hourly reset, in seconds. Null when
   * the allowance could not be read; absent is null. `pointsSpent` is null on
   * a row whose attempt outlasted it (#888).
   */
  pointsResetInSecondsBefore?: number | null;
  /** The caps the run was given, which since #320 are not the configured ones. */
  requestCapUsed: number;
  parseRequestCapUsed: number;
  /** Upstream requests by class, as the log line counts them. */
  /** The run's mode; absent is `full`. */
  mode?: EvidenceRunMode;
  /** The run's origin; absent is `unknown`. */
  origin?: EvidenceRunOrigin;
  requests: Readonly<{
    historyScan: number;
    /**
     * `ReportActors`, at most one per history page. Absent is zero: callers
     * written before #712 never sent one.
     */
    historyActors?: number;
    /** Absent is zero: only a tier search reads it. */
    characterGuilds?: number;
    guildAttendance: number;
    /**
     * `GuildReports`, the pages attendance recovery lists a kill's night from.
     * Absent is zero: callers written before #712 walked attendance instead.
     */
    guildReports?: number;
    reportHydration: number;
    zoneRankings: number;
    fightParses: number;
    rankingIdentities: number;
    /**
     * Requests sent to the two other upstreams. Absent is zero: a run that
     * never asked them spent nothing there.
     */
    raiderIoHistoric?: number;
    raiderIoRankings?: number;
    /** Raider.IO logged-encounter reads (#732). Absent is zero. */
    raiderIoLoggedEncounters?: number;
    blizzardAchievements?: number;
  }>;
  /**
   * Why the attempt's Raider.IO rankings lookups failed (#892): the total and
   * one count per closed class, which partition it. Absent or null is not
   * counted, stored as null in every column -- never a zero, which is an
   * attempt whose lookups all answered.
   */
  raiderIoRankingsFailures?: RaiderIoRankingsFailureCounts | null;
  /**
   * What attendance recovery was asked to do and what it yielded, so its cost
   * can be weighed against its return. Each is null when that step did not
   * run, which is not a zero: a Raider.IO lookup not made is not one that
   * found nothing to search.
   */
  recovery: Readonly<{
    /** `evidence`, or the limitation Raider.IO answered with. */
    raiderIoOutcome: string | null;
    raiderIoMs: number | null;
    verifiedKillsSearched: number | null;
    /** Kills not searched for because a recent search found them empty. */
    verifiedKillsSkippedEmpty: number | null;
    recoveredKills: number | null;
  }>;
  /**
   * What a tier search was asked for and what it yielded. Absent or null on a
   * run that searched no tier; its fields are null when the search itself
   * never ran, never zero.
   */
  tierSearch?: Readonly<{
    raidId: string;
    outcome: string | null;
    requests: number | null;
    guilds: number | null;
    reportsHydrated: number | null;
    recoveredKills: number | null;
    recoveredWipes: number | null;
  }> | null;
  /**
   * Where the attempt's time went, from the totals the log line carries.
   * Absent, or any field null, is not measured -- never a zero, which is a
   * measured bucket the attempt spent no time in.
   */
  timings?: Readonly<{
    durationMs: number | null;
    queueWaitMs: number | null;
    slotWaitMs: number | null;
    warcraftLogsMs: number | null;
    warcraftLogsHistoricAliasMs: number | null;
    /**
     * Each query kind's requests added together (#887). Concurrent requests
     * each count in full, so the kinds can sum to more than `warcraftLogsMs`.
     */
    warcraftLogsKindMs: Readonly<{
      historyScan: number | null;
      historyActors: number | null;
      characterGuilds: number | null;
      guildAttendance: number | null;
      guildReports: number | null;
      reportHydration: number | null;
      zoneRankings: number | null;
      fightParses: number | null;
      rankingIdentities: number | null;
    }>;
    /** The opening and closing allowance reads, outside `warcraftLogsMs`. */
    warcraftLogsAllowanceMs: number | null;
    raiderIoRankingsMs: number | null;
    raiderIoLoggedEncountersMs: number | null;
    blizzardMs: number | null;
    /** Staging and publishing, which is repository time and so inside `dbMs`. */
    publishMs: number | null;
    dbMs: number | null;
    dbMaxCallMs: number | null;
    dbMaxCallName: string | null;
  }> | null;
}>;

export interface EvidenceRepository {
  /** Optional for stores whose reservation already returns hydrated evidence. */
  reserveForScheduling?(
    input: Parameters<EvidenceRepository["reserve"]>[0],
    prepareNewRun?: EvidenceRunPreparation,
    measureReadStep?: EvidenceReadStepMeasurement
  ): Promise<EvidenceReservationResult<CompletedEvidenceSelection>>;
  /** A selected publication, holding only what a dossier read shows (#827). */
  hydrateDossierEvidence?(
    selection: CompletedEvidenceSelection,
    measureReadStep?: EvidenceReadStepMeasurement
  ): Promise<DossierCharacterEvidence>;
  /** `getCompleted`, holding only what a dossier read shows. */
  getDossierEvidence(
    key: CharacterKey,
    measureReadStep?: EvidenceReadStepMeasurement
  ): Promise<DossierCharacterEvidence | null>;
  /**
   * Each key's newest publication, the `snapshotRunId` its evidence is loaded
   * from. A key nothing has been published for is left out.
   */
  snapshotRunIds(
    keys: readonly CharacterKey[]
  ): Promise<readonly Readonly<{ key: CharacterKey; runId: string }>[]>;
  /**
   * What these publications hold for one boss, by run. Rows are immutable once
   * published, so the answer never mixes in a newer publication; rosters alone
   * follow today's suppressions and guild privacy.
   */
  bossEvidence(
    runIds: readonly string[],
    boss: Readonly<{ raidId: string; bossId: string }>,
    measureReadStep?: EvidenceReadStepMeasurement
  ): Promise<ReadonlyMap<string, StoredBossEvidence>>;
  completedSettlementKills?(
    selection: CompletedEvidenceSelection
  ): Promise<readonly EvidenceSettlementKill[]>;
  rosterProfileResolutions?: RosterProfileResolutionRepository;
  /**
   * Reviewer-declared former identities of this connected character, without
   * any under an active suppression.
   */
  historicAliases?(key: CharacterKey): Promise<readonly CharacterKey[]>;
  /** Whether `historicAliases` leaves one out for an active suppression. */
  withholdsHistoricAlias?(key: CharacterKey): Promise<boolean>;
  /**
   * The same for several characters, in one query (#821). A key with none is
   * left out.
   */
  historicAliasesOf(keys: readonly CharacterKey[]): Promise<
    readonly Readonly<{
      key: CharacterKey;
      aliases: readonly CharacterKey[];
    }>[]
  >;
  /** A former name under an active suppression is `missing` to both edits. */
  addHistoricAlias?(
    key: CharacterKey,
    alias: CharacterKey
  ): Promise<"added" | "duplicate" | "missing">;
  removeHistoricAlias?(
    key: CharacterKey,
    alias: CharacterKey
  ): Promise<"removed" | "missing">;
  reserve(
    input: {
      key: CharacterKey;
      /**
       * Why this caller wants the character collected. Recorded on a run this
       * call creates; a run it joins keeps the origin it was reserved with.
       */
      origin: EvidenceRunRequestOrigin;
      /**
       * The dossier root this collection serves, recorded like `origin`: on a
       * run this call creates, never on one it joins. Absent or null is a
       * caller with no root.
       */
      root?: CharacterKey | null;
      freshnessCutoff: Date;
      at: Date;
      /** The ordered collection plan fixed when a new run is reserved. */
      phasePlan?: readonly string[];
      /**
       * Records a newly reserved run as a light refresh. A run already in
       * flight is joined as it is.
       */
      lightRefresh?: boolean;
      credentials?: EvidenceRunCredentials | undefined;
      /**
       * The web request that asked for this run (#866), recorded like
       * `origin`: on a run this call creates, never on one it joins. Null or
       * absent outside a request; a value that is not a uuid is written as null.
       */
      correlationId?: string | null | undefined;
    },
    measureReadStep?: EvidenceReadStepMeasurement
  ): Promise<EvidenceReservationResult>;
  /**
   * Reserves a tier search, under the same per-character lock as `reserve`.
   * This reserves a new explicit search; `reserve` can separately continue a
   * capped ranked walk once its retry is due. A search of the same tier
   * created at or after `searchedSince` refuses another explicit request as
   * `recent`, and an in-flight run of any mode as `active`.
   */
  /**
   * Each raid's newest tier search for the character created at or after
   * `since`, so the dossier can say whether a tier's search is queued,
   * running or done without a request per tier.
   */
  /**
   * Each character's newest search of each tier since a time. A dossier
   * searches a tier for all of its characters (#449), so it reads them in one
   * query rather than one per character.
   */
  latestTierSearches(
    keys: readonly CharacterKey[],
    since: Date
  ): Promise<readonly LatestTierSearch[]>;
  /**
   * The keys among these with a complete or partial collection: the ones a
   * tier search can add to, by the same test `reserveTierSearch` applies.
   */
  withCompletedEvidence?(
    keys: readonly CharacterKey[]
  ): Promise<readonly CharacterKey[]>;
  /**
   * What is stored that a press orders its searches by, and may answer one
   * from (#851). One read for the whole press, in the order of `keys`.
   */
  tierSearchSignals?(
    keys: readonly CharacterKey[],
    raidId: string
  ): Promise<readonly TierSearchSignals[]>;
  reserveTierSearch(input: {
    key: CharacterKey;
    /** The dossier whose tier search this is; see `reserve`. */
    root?: CharacterKey | null;
    raidId: string;
    at: Date;
    searchedSince: Date;
    phasePlan?: readonly string[];
    /** See `reserve`. */
    credentials?: EvidenceRunCredentials | undefined;
    /** See `reserve`. */
    correlationId?: string | null | undefined;
    /**
     * The caller's slot this run costs (#852), taken in the transaction that
     * creates it, so only an answer of `reserved` is ever charged.
     */
    charge?: CallerCharge | undefined;
  }): Promise<TierSearchReservationResult>;
  find(id: string): Promise<CharacterEvidenceRun | null>;
  claim(id: string, attempt: number): Promise<CharacterEvidenceRun | null>;
  /**
   * Records the job a run was sent to, whatever state the run has reached: its
   * worker can claim it before the caller that queued it gets here. Throws for
   * a missing run, or one already holding a different job.
   */
  markEnqueued(id: string, queueJobId: string): Promise<void>;
  /**
   * Records a still-queued run as a light refresh, for a caller that can only
   * decide that after `reserve` created it: a stale dossier read of a settled
   * character (#540). The same flag `reserve({ lightRefresh })` sets.
   */
  markLightRefresh(id: string): Promise<void>;
  seedPhases?(
    runId: string,
    phases: readonly { id: string; ordinal: number }[]
  ): Promise<void>;
  /**
   * Stores these phases' new states in one statement: all of them, or none
   * and `character_evidence_phase_not_found` when any is missing, may not
   * make its move, or belongs to a run that is no longer active. Each phase
   * may appear once.
   */
  recordPhaseTransitions?(
    runId: string,
    phases: readonly Omit<EvidenceRunPhase, "ordinal">[]
  ): Promise<void>;
  listPhases?(runId: string): Promise<readonly EvidenceRunPhase[]>;
  /**
   * The progress of each of these runs that exists and whose character is not
   * suppressed at `at`, in one query (#690). A run it leaves out is one the
   * caller should stop watching.
   */
  readRunProgress?(
    ids: readonly string[],
    at: Date
  ): Promise<readonly EvidenceRunProgress[]>;
  /**
   * The active evidence runs for any of these keys, for a dossier-wide state
   * read. One query, no provider call.
   */
  activeRuns(
    keys: readonly CharacterKey[]
  ): Promise<readonly { id: string; key: CharacterKey }[]>;
  publish(
    runId: string,
    input: {
      scanSkipped?: boolean;
      omittedInvalidTimestamp?: boolean;
      historyScanResumePage?: number | null;
      historyScanResumeBoundaryReportCode?: string | null;
      historicAliasProgress?: readonly HistoricAliasScanProgress[];
      rankedBackfillCursor?: StoredRankedBackfillCursor | null;
      state: "complete" | "partial";
      limitationCode: string | null;
      /** The parse limitation the run is judged by: retry, and the dossier. */
      parseLimitationCode: string | null;
      /**
       * Every distinct parse limitation the run raised, recorded so one that
       * lost the judgement is still visible afterwards (#349). Optional here
       * and required on `EvidencePublication`: the handler that knows the
       * whole list must not forget it, while a caller that only ever had the
       * one code should not have to restate it.
       */
      parseLimitationCodesSeen?: readonly string[];
      retryAfterAt?: Date | null;
      kills: readonly CharacterMythicKillInput[];
      wipes: readonly CharacterMythicWipeInput[];
      /**
       * Zones this run actually read. The budget covers only a few tiers per
       * run, so the ones it did not reach are carried forward from the
       * character's previous evidence rather than written back blank.
       */
      tierBests: readonly CharacterTierBestParseInput[];
      cuttingEdges?: readonly CharacterCuttingEdgeInput[];
      /**
       * The run's Raider.IO first kills (#732). Absent means the run did not
       * read the kill list, and every stored first kill is carried forward.
       */
      raiderIoFirstKills?: RaiderIoFirstKillsPublication;
      /**
       * Fight URLs this run asked about and got an answer for, whatever the
       * answer was. Stamped onto those kills so a later run can tell them
       * from fights nothing has ever requested (#297); every other kill keeps
       * whatever it was last stamped with.
       *
       * Optional, and absent safely means empty here: a publication that
       * cannot say what it read simply records no attempt, and the fights are
       * asked about again. That is the behaviour that predates this field, so
       * it costs a request rather than correctness -- unlike
       * `troubledRaidIds`, where reading silence as "none" would settle a
       * tier that was never cleanly read.
       */
      parsedFightUrls?: readonly string[];
      /**
       * What a complete run left unread, kept rather than dropped. Absent
       * means it read everything; `"unknown"`, from a stage that cannot say,
       * keeps every stored row.
       */
      unreadStoredReports?: UnreadStoredReports | "unknown";
      completedAt: Date;
    }
  ): Promise<void>;
  /**
   * Stores what a run learned about logged encounters. Outside any snapshot
   * transaction on purpose: a reader reaches an encounter only through a
   * published run's first kills. A read kill keeps its kill fields as first
   * read and takes only a later read's roster and privacy, and a permanent
   * refusal never overwrites a read.
   */
  saveRaiderIoLoggedEncounters?(
    answers: RaiderIoLoggedEncounterAnswers,
    readAt: Date
  ): Promise<void>;
  /** The stored answers among these ids, each read encounter with its whole roster. */
  raiderIoLoggedEncounters?(
    ids: readonly number[]
  ): Promise<StoredRaiderIoLoggedEncounterAnswers>;
  /** The first kills of the character's newest publication. */
  storedRaiderIoFirstKills?(
    key: CharacterKey
  ): Promise<readonly CharacterRaiderIoFirstKillInput[]>;
  fail(id: string, code: string): Promise<void>;
  /**
   * Holds a finished collection so a retry republishes it rather than paying
   * for the scan again (#292). Overwrites any stage the run already has: the
   * newest scan is the one the publication will use.
   */
  stageCollection(
    runId: string,
    payload: StagedEvidenceCollection
  ): Promise<void>;
  /**
   * The stage `stageCollection` wrote, if this run still has one. `publish`
   * deletes it in the same transaction, so a stage always means a collection
   * that has been paid for upstream and not yet stored.
   */
  stagedCollection(runId: string): Promise<StagedEvidenceCollection | null>;
  /**
   * Drops stages belonging to runs that are no longer active, for a run whose
   * job never reached a publication. Returns the number of rows removed.
   */
  clearSettledCollectionStages(): Promise<number>;
  getCompleted(
    key: CharacterKey,
    measureReadStep?: EvidenceReadStepMeasurement
  ): Promise<CompletedCharacterEvidence | null>;
  /**
   * Whether the character has stored evidence: the same answer as
   * `getCompleted(key) !== null`, in one query and with nothing loaded (#820).
   */
  hasCompleted(key: CharacterKey): Promise<boolean>;
  /**
   * The keys whose completed evidence has a collection time: for each key,
   * the same answer as `getCompleted(key)?.run.completedAt != null`, in one
   * query and with nothing hydrated. The bot's derive filter needs only this
   * for members past the display ceiling (#939).
   */
  collectedKeys(keys: readonly CharacterKey[]): Promise<CharacterKey[]>;
  /**
   * Records answered legacy rank lookups on the published kills themselves, in
   * one statement (#822). A null rank means Raider.IO was asked and has none;
   * a kill it could not answer for must be left out.
   *
   * A kill already checked, or not on a published run, is left alone, and a
   * stored rank is never replaced. A kill another transaction holds is passed
   * over and stays unchecked unless that one records it, so a later read
   * retries it.
   */
  recordHistoricRankLookups(
    lookups: readonly Readonly<{ killId: string; rank: number | null }>[],
    checkedAt: Date
  ): Promise<void>;
  /**
   * Fight URLs there is nothing left to ask about, so a budget-limited
   * collection run can spend its requests on what is missing instead of
   * redoing the same reports every time.
   *
   * That is a fight carrying at least one available parse metric, or one
   * whose rankings were asked about and answered with nothing. The second
   * half is not decoration: roughly half of hydrated fights return no
   * ranking, and without the attempt recorded they look exactly like fights
   * never requested, so every run re-reads them ahead of anything new (#297).
   *
   * A fight killed at or after `settledBefore` is excluded however well
   * hydrated it is: its rankings are still moving, so treating it as done
   * would freeze a percentile we have reason to believe is not final yet.
   *
   * Scoped to the evidence `getCompleted` returns, so this can never skip a
   * fight the dossier shows blank.
   */
  hydratedFightUrls(
    key: CharacterKey,
    settledBefore: Date
  ): Promise<readonly string[]>;
  /**
   * When each zone's tier best parses were last collected, as
   * `[raidId, completedAt]` pairs. A collection run drops a zone collected
   * since its newest kill before it measures its zone budget, so a saturated
   * character stops raising `parse_request_cap` and the budget reaches the
   * deeper tiers the newest ones were displacing.
   *
   * Scoped like `hydratedFightUrls`, to the evidence `getCompleted` returns.
   */
  collectedTierZones(
    key: CharacterKey
  ): Promise<readonly (readonly [string, string])[]>;
  /**
   * The raid tiers this character is finished with, at or above the current
   * collection version for their own domain. A mark below it is omitted, which
   * is how bumping one domain's version re-collects that domain and leaves the
   * rest settled.
   */
  /**
   * The raid and time of every stored kill and wipe. This is what turns a
   * terminal raid id into a date the report scan can stop at: the marks carry
   * Warcraft Logs zone ids, and only the evidence says when that zone was
   * raided. Wipes are included because a complete publish drops them on the
   * same condition it drops kills, so a floor blind to them skips evidence
   * nothing carries forward (#326).
   *
   * Scoped like `hydratedFightUrls`, to the evidence `getCompleted` returns.
   */
  storedEvidenceTiers(
    key: CharacterKey,
    tierSearchRaidId?: string
  ): Promise<StoredEvidenceTiers>;
  terminalTiers(key: CharacterKey): Promise<readonly TerminalTier[]>;
  /**
   * When the newest published run whose Raider.IO lookup answered with
   * evidence completed, or null if none has within the run-cost retention.
   * Only such a run can recover a kill the character's own report history
   * omits, through guild attendance, so this is how long that recovery has
   * gone unasked.
   */
  lastRaiderIoRecoveryAt(key: CharacterKey): Promise<Date | null>;
  /**
   * Records tiers as terminal, stamping each with its domain's current
   * collection version. Idempotent: a run that re-reads an already-settled
   * tier refreshes the mark rather than failing on the primary key.
   */
  markTerminalTiers(
    key: CharacterKey,
    tiers: readonly TerminalTier[],
    at: Date
  ): Promise<void>;
  /**
   * Forgets every terminal mark for one character, so its history is collected
   * again over as many runs as the budget allows. Deletes no evidence: the
   * stored kills, wipes and tier bests stay readable until their replacements
   * arrive. Also clears the character's Raider.IO tier reads. Returns the
   * number of marks forgotten.
   */
  clearTerminalTiers(key: CharacterKey): Promise<number>;
  /** Settled Raider.IO tiers read at the current version since `since`. */
  raiderIoTierReads?(
    key: CharacterKey,
    since: Date
  ): Promise<readonly number[]>;
  /**
   * Marks settled tiers as read. Written only after a complete publish whose
   * Raider.IO phase fell short of nothing. Never lowers a stored version.
   */
  markRaiderIoTierReads?(
    key: CharacterKey,
    ordinals: readonly number[],
    at: Date
  ): Promise<void>;
  /**
   * Records the stable Warcraft Logs character ID a key resolved to, replacing
   * any earlier answer: a released name can come to belong to somebody else.
   * Rejects an ID that is not a positive integer.
   */
  recordWarcraftLogsCharacterId(
    key: CharacterKey,
    characterId: number,
    at: Date
  ): Promise<void>;
  /** The Warcraft Logs character ID a key last resolved to, if any. */
  warcraftLogsCharacterId(key: CharacterKey): Promise<number | null>;
  /**
   * The recorded Warcraft Logs character IDs for many keys in one read. Keys
   * with no recorded ID are simply absent. Optional so a store without it
   * still assembles a dossier, one row per key.
   */
  warcraftLogsCharacterIds?(
    keys: readonly CharacterKey[]
  ): Promise<readonly Readonly<{ key: CharacterKey; characterId: number }>[]>;
  /**
   * Verified kills whose night an attendance search covered to the end and
   * found empty, searched at or after `searchedSince` and at the current kill
   * collection version (#434).
   */
  emptyAttendanceSearches(
    key: CharacterKey,
    searchedSince: Date
  ): Promise<readonly EmptyAttendanceSearch[]>;
  /** Records searches that came up empty; a repeat refreshes `searched_at`. */
  recordEmptyAttendanceSearches(
    key: CharacterKey,
    searches: readonly EmptyAttendanceSearch[],
    at: Date
  ): Promise<void>;
  /**
   * Characters whose last completed run asked to be resumed and whose deadline
   * has passed, oldest deadline first, with nothing already in flight for them.
   *
   * This is what a background sweep drives, because `reserve` is otherwise
   * only reached from a dossier read: a run that set `retry_after_at` became
   * *eligible* to resume and nothing made it happen, so collection continued
   * only when somebody happened to load the page.
   *
   * Deliberately narrower than `reserve`'s own staleness rule, which also
   * hands back evidence that is merely older than the freshness window.
   * Sweeping those too would turn this into a background re-collection of
   * every character ever seen; they are re-collected when read, as before.
   * This returns only characters that asked to be resumed.
   */
  listResumable(limit: number, at: Date): Promise<readonly CharacterKey[]>;
  listStatus(keys: readonly CharacterKey[]): Promise<CharacterEvidenceRun[]>;
  /**
   * Records a limitation on a run that is still active, without publishing
   * anything. A points-budget refusal collects nothing and publishes nothing,
   * so this is the only way the reason a dossier is waiting reaches a reader.
   * `claim` clears it, so it never outlives the attempt that recorded it.
   */
  recordLimitation(runId: string, code: string): Promise<void>;
  /**
   * Clears any lingering encrypted WCL credential columns from evidence runs.
   * `publish` and `fail` already clear these columns on every normal
   * completion path; this is the backstop for a run whose job never reaches
   * either (a crash, a timeout, a killed process between `claim()` and
   * `publish()`/`fail()`), so ciphertext never outlives the run by more than
   * the retention window. Returns the runs whose keys were cleared, settled
   * and still active apart: only an active one can go on to fall back.
   *
   * Two cutoffs, because a still-active run may legitimately be waiting: a
   * points-budget refusal defers it for up to five attempts of 1800 seconds.
   * Stripping its credentials mid-flight would not fail the run -- it would
   * fall back to the worker's shared account and spend the wrong allowance on
   * a visitor's dossier, costed as `service_fallback`. `active` must therefore
   * outlive the longest deferral chain; `settled` applies to everything else.
   */
  clearStaleCredentials(cutoffs: {
    settled: Date;
    active: Date;
  }): Promise<Readonly<{ settled: number; active: number }>>;
  /**
   * Persisted runs, projected only to the fields the operator monitor displays:
   * every active run, plus the `completedLimit` most recently completed and
   * the `failedLimit` most recently failed ones. Both settled sets accumulate
   * forever, so each is limited by its own; active runs are never cut short.
   */
  listForMonitor(options: {
    completedLimit: number;
    failedLimit: number;
  }): Promise<readonly EvidenceMonitorRun[]>;
  /**
   * Every run `reserve` currently counts as active, oldest first, with the two
   * facts recovery judges them by: the job they were sent to, and when a
   * worker claimed them. A null `queueJobId` is a run reserved but not yet
   * enqueued -- possibly milliseconds old, because `reserve` inserts the row
   * before `enqueue` returns an id.
   */
  listActive(limit: number): Promise<readonly ActiveEvidenceRunRow[]>;
  /**
   * Settles runs nothing is working on any more as `failed` with the code
   * `abandoned`, clearing their credentials as `fail` would. Returns how many
   * rows it actually changed.
   *
   * Guarded on the active statuses, so a run that published or failed between
   * the sweep's read and this write keeps its outcome: recovery must never
   * overwrite a publication that landed while it was deciding.
   */
  releaseAbandoned(runIds: readonly string[]): Promise<number>;
  /**
   * Records what one attempt spent. Upserted on `(runId, attempt)`, so a
   * re-entered attempt refreshes its row rather than failing on the key.
   *
   * The caller is the evidence job, which writes this after its outcome is
   * settled and treats a failure here as a non-event: a lost measurement is
   * cheaper than a lost run.
   */
  recordRunCost(cost: EvidenceRunCost): Promise<void>;
  /**
   * Opens an attempt's cost row as `running`, with its spend and request
   * counts null (#890). `recordRunCost` replaces it. Never overwrites a row, so
   * one that lands late cannot undo a recorded cost.
   */
  openRunCost(opening: EvidenceRunCostOpening): Promise<void>;
  /**
   * Marks `cancelled` every `running` cost row whose attempt has ended: its
   * run was claimed by a later attempt, or is no longer active. Returns how
   * many. The attempt itself may still record its cost, which then wins.
   */
  closeCancelledRunCosts(): Promise<number>;
  /**
   * Drops cost rows recorded before `cutoff`. Retention is deliberately weeks
   * rather than years: the question this table answers is always "what does a
   * run cost *now*", and an old row describes a configuration that no longer
   * runs -- which is the trap #342 was filed to close, not one to re-open with
   * a long tail of stale rows. Returns the number of rows removed.
   */
  clearExpiredRunCosts(cutoff: Date): Promise<number>;
  /**
   * Deletes kill, wipe and tier-best copies that a newer publication of the
   * same character fully replaces, from runs superseded before
   * `supersededBefore`. Run rows stay, and no loader's answer changes (#898).
   */
  pruneSupersededEvidence: SupersededEvidencePrune;
}

/** One bounded pass of the superseded evidence prune (#898). Never throws. */
export type SupersededEvidencePrune = (
  options: Readonly<{
    supersededBefore: Date;
    /** Ends the pass once the server has written this much WAL since it began. */
    walBudgetBytes: number;
    timeBudgetMs: number;
    /** Asked before each run, so a stopping worker finishes only the current one. */
    shouldStop: () => boolean;
  }>
) => Promise<
  Readonly<{
    runs: number;
    kills: number;
    wipes: number;
    tierBests: number;
    firstKills: number;
    walBytes: number;
    stopReason:
      | "complete"
      | "wal_budget"
      | "time_budget"
      | "stopped"
      | "locked"
      | "failed";
    /** What ended the pass, when `stopReason` is `failed`. */
    error?: unknown;
  }>
>;

/** One active evidence run, as recovery reads it. */
export type ActiveEvidenceRunRow = Readonly<{
  runId: string;
  /**
   * Whose run it is. Recovery needs it only to mark terminal tiers for a run
   * it republishes -- `markTerminalTiers` is keyed by character, not by run --
   * and it must not reach the sweep's log record, which carries counts alone.
   */
  key: CharacterKey;
  queueJobId: string | null;
  startedAt: Date | null;
  createdAt: Date;
}>;

export type FingerprintAdmission =
  | { kind: "not_due" }
  | { kind: "waiting"; retryAt: Date; blockedSince?: Date | undefined }
  | {
      kind: "admitted";
      reservationId: string;
      requestCap: number;
      committedRequests?: number;
      hourlyBudget?: number;
    };

export type FingerprintAdmissionDispatch =
  | { kind: "admitted" }
  | { kind: "waiting"; retryAt: Date; blockedSince?: Date | undefined }
  | { kind: "not_due" }
  | { kind: "settled" };

export type { FingerprintReleaseReason };

export interface FingerprintSweepRepository {
  requestAdmission(input: {
    runId: string;
    key: CharacterKey;
    requestCap: number;
    hourlyBudget: number;
    cadenceCutoff: Date;
    at: Date;
    /**
     * A continuation finishes the sweep already in progress rather than
     * starting a new one, so it is exempt from the cadence gate. Every other
     * gate still applies.
     */
    continuation?: true;
  }): Promise<FingerprintAdmission>;
  /**
   * Charges `count` requests before any of them is sent. They leave the rolling
   * hour one hour after `at`, so `at` must not be earlier than the latest any
   * of them can be sent.
   */
  recordRequest(reservationId: string, count: number, at: Date): Promise<void>;
  finish(
    reservationId: string,
    input: { published: boolean; at: Date; limitationCode: string | null }
  ): Promise<void>;
  release(
    reservationId: string,
    at: Date,
    reason: FingerprintReleaseReason
  ): Promise<void>;
  getResumeState(key: CharacterKey): Promise<{
    resumeAfter: string;
    historicalGuilds: readonly CharacterGuild[];
    excludedTournamentCharacterIds: readonly string[];
    snapshotId: string;
    /**
     * The run that published `snapshotId`, and so the only run allowed to
     * continue this chain. A dispatch or amend for any other run is a no-op:
     * the cursor belongs to a sweep that run is not part of.
     */
    runId: string;
    limitationCode: string | null;
    /** How many of that run's cycles have published (#883). */
    publishedCycles: number;
  } | null>;
  /**
   * Counts one continuation cycle that re-enqueued without advancing the
   * cursor and returns the new consecutive total. The count is reset to zero by
   * any cycle that does advance it.
   */
  recordContinuationFailure(key: CharacterKey): Promise<number>;
  /**
   * Queues the next cycle of a chain whose last cycle ended without
   * publishing, by leaving a `waiting` admission for the admission job to
   * find. A bare admission job finds nothing to admit and settles, stranding
   * the chain with its cursor set. The new admission keeps the caps of the
   * run's previous one and still waits on the hourly budget.
   *
   * Only the cycle that just ended may call this: it first releases any
   * reservation the run still holds. It then queues nothing unless `runId`
   * owns its root's live cursor and has no admission waiting. Returns whether
   * it queued one.
   *
   * The admission is not considered until `notBefore`, so a retry waits out
   * the fault that failed its cycle instead of spending the give-up bound on
   * it in seconds.
   */
  requeueContinuation(
    runId: string,
    input: { at: Date; notBefore: Date }
  ): Promise<boolean>;
  /**
   * Queues the next cycle of every chain left with a cursor and no live
   * admission -- stranded by an interruption between a cycle's release and
   * its re-admission -- skipping any chain that has already failed
   * `maxFailures` cycles in a row. Returns the run ids it queued, at most
   * `limit` of them.
   */
  requeueStrandedContinuations(input: {
    at: Date;
    maxFailures: number;
    limit: number;
  }): Promise<readonly string[]>;
  listWaiting(limit: number, offset?: number): Promise<readonly string[]>;
  listAdmittedUndispatched(limit: number): Promise<readonly string[]>;
  markDispatched(runId: string, at: Date): Promise<void>;
  admitWaiting(runId: string, at: Date): Promise<FingerprintAdmissionDispatch>;
  cleanupExpired(at?: Date): Promise<number>;
}

export type SearchReservationResult =
  | { kind: "active"; run: DiscoveryRun }
  | { kind: "reserved"; run: DiscoveryRun }
  | { kind: "rate_limited"; retryAt: Date }
  | { kind: "fresh" }
  | { kind: "not_due" }
  | { kind: "negative" }
  | { kind: "suppressed" };

export interface SearchReservationRepository {
  reserve(input: {
    key: CharacterKey;
    callerClass: CallerClass;
    callerBucketHash: string;
    limit: number;
    expiresAt: Date;
    at: Date;
    freshnessCutoff: Date;
    ignoreFreshness?: boolean;
    sweepDue?: { cadenceCutoff: Date; maxFailures: number };
    /**
     * The web request that asked for this run (#866), written only on a run
     * this call creates. A value that is not a uuid is written as null.
     */
    correlationId?: string | null | undefined;
    /**
     * What asked for this run (#886). A run this creates keeps it as its start,
     * which nothing rewrites. When a `search` or `page` joins an active run no
     * visitor's page started, the first of them is kept beside it (#881).
     */
    startedFrom?: DiscoveryStart | undefined;
  }): Promise<SearchReservationResult>;
  checkAllowance?(input: {
    callerBucketHash: string;
    limit: number;
    at: Date;
  }): Promise<{ allowed: boolean; retryAt: Date | null }>;
  cancel(runId: string): Promise<void>;
  listPending(
    limit?: number
  ): Promise<Array<{ runId: string; key: CharacterKey }>>;
  markEnqueued(runId: string, queueJobId: string): Promise<void>;
}

/** An operator projection safe for application callers. */
export type Operator = Readonly<{
  id: string;
  canonicalLogin: string;
  displayLogin: string;
  active: boolean;
  credentialVersion: number;
  createdAt: Date;
  updatedAt: Date;
}>;

/** Safe account projection; credential material is confined to a separate type. */
export type Account = Readonly<{
  id: string;
  canonicalEmail: string;
  email: string;
  role: "user" | "admin";
  active: boolean;
  verifiedAt: Date | null;
  passwordChangeRequired: boolean;
  credentialVersion: number;
  createdAt: Date;
  updatedAt: Date;
}>;

export type AccountSummary = Pick<
  Account,
  "id" | "email" | "role" | "active" | "verifiedAt" | "createdAt"
>;

export type AccountCredential = Account &
  Readonly<{
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
  }>;

export type MailOutboxRow = Readonly<{
  id: string;
  encryptedMessage: string;
  idempotencyKey: string;
  expiresAt: Date;
  attempt: number;
}>;

export type Provider = "blizzard" | "raiderio" | "warcraftlogs";
export type ProviderPresence = Readonly<{
  provider: Provider;
  present: boolean;
  version: number;
  updatedAt: Date | null;
}>;
export type ProviderCredentials =
  | { provider: "blizzard"; clientId: string; clientSecret: string }
  | { provider: "raiderio"; accessKey: string }
  | { provider: "warcraftlogs"; clientId: string; clientSecret: string };

export interface AccountAuthRepository {
  findCredential(canonicalEmail: string): Promise<AccountCredential | null>;
  admitLoginAttempt(input: {
    subjectHash: string;
    limit: number;
    expiresAt: Date;
    at: Date;
  }): Promise<OperatorLoginAdmission>;
  appendEvent(input: {
    accountId: string | null;
    action: "sign_in" | "sign_out" | "session_revoke" | "password_change";
    outcome: "success" | "failure";
    at: Date;
  }): Promise<void>;
  issueSession(input: {
    sessionId: string;
    secretDigest: string;
    accountId: string;
    credentialVersion: number;
    issuedAt: Date;
    lastUsedAt: Date;
    idleExpiresAt: Date;
    absoluteExpiresAt: Date | null;
  }): Promise<AccountSession | null>;
  /**
   * Checks a session against the database on every call, and returns null
   * unless it is usable at `at`. The expiry returned is the one stored.
   */
  useSession(input: {
    sessionId: string;
    secretDigest: string;
    at: Date;
    idleExpiresAt: Date;
    /** Move the expiry only if the session was last used at or before this. */
    renewIfUsedBefore: Date;
  }): Promise<{ account: Account; session: AccountSession } | null>;
  revokeSession(sessionId: string, at: Date): Promise<void>;
  changePassword(input: {
    accountId: string;
    sessionId: string;
    expectedCredentialVersion: number;
    expectedPasswordHash: string;
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
    at: Date;
  }): Promise<boolean>;
  provisionAdmin(input: {
    canonicalEmail: string;
    email: string;
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
    at: Date;
  }): Promise<Account>;
  /**
   * Admin changes apply only while the actor's session is still usable;
   * otherwise they are refused as `forbidden`.
   */
  setRole(input: {
    actorId: string;
    actorSessionId: string;
    targetId: string;
    role: Account["role"];
    at: Date;
  }): Promise<"updated" | "last_admin" | "forbidden" | "missing">;
  setActive(input: {
    actorId: string;
    actorSessionId: string;
    targetId: string;
    active: boolean;
    at: Date;
  }): Promise<"updated" | "last_admin" | "forbidden" | "missing">;
  requirePasswordChange(input: {
    actorId: string;
    actorSessionId: string;
    targetId: string;
    at: Date;
  }): Promise<boolean>;
  listAccounts(actorId: string): Promise<readonly AccountSummary[]>;
  registerPending(input: {
    canonicalEmail: string;
    email: string;
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
    at: Date;
  }): Promise<{ kind: "created" | "existing"; accountId?: string }>;
  /** Inputs are HMAC digests; null means no trusted X-Real-IP was available. */
  admitRegistration(input: {
    ipSubjectHash: string | null;
    emailSubjectHash: string;
    at: Date;
  }): Promise<"admitted" | "throttled">;
}
export type AccountSession = Readonly<{
  id: string;
  accountId: string;
  credentialVersion: number;
  issuedAt: Date;
  lastUsedAt: Date;
  idleExpiresAt: Date;
  /** Null when the session has no absolute lifetime. */
  absoluteExpiresAt: Date | null;
  revokedAt: Date | null;
}>;
export interface AccountMailRepository {
  issue(input: {
    accountId: string;
    purpose: "verify" | "reset" | "email_change_current" | "email_change_new";
    /** Kept only inside encryptedMessage, never duplicated as plaintext. */
    destination: string;
    /** Required for reset: guards a mailbox snapshot under the account row lock. */
    expectedCanonicalEmail?: string | undefined;
    encryptedMessage: string;
    tokenDigest: string;
    expiresAt: Date;
    at: Date;
  }): Promise<void>;
  /** Persists a lease/backoff before returning; crashes retry the same row. */
  claimDue(at: Date, signal?: AbortSignal): Promise<MailOutboxRow | null>;
  markSent(id: string, at: Date, signal?: AbortSignal): Promise<void>;
}
export type AccountTokenPurpose =
  "verify" | "reset" | "email_change_current" | "email_change_new";
export interface AccountTokenRepository {
  admitRequest(input: {
    purpose: "verify" | "reset";
    subjectHash: string;
    limit: number;
    expiresAt: Date;
    at: Date;
  }): Promise<boolean>;
  findAccountById(id: string): Promise<AccountCredential | null>;
  findAccountByEmail(canonicalEmail: string): Promise<AccountCredential | null>;
  findToken(input: {
    digest: string;
    purpose: AccountTokenPurpose;
    at: Date;
  }): Promise<AccountCredential | null>;
  confirmVerification(input: {
    digest: string;
    passwordHash: string;
    at: Date;
  }): Promise<boolean>;
  completeReset(input: {
    digest: string;
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
    at: Date;
  }): Promise<boolean>;
  /** Atomically admits bounded mail requests and issues both mailbox proofs. */
  /** Issues nothing unless the requesting session is still usable. */
  issueEmailChange(input: {
    accountId: string;
    sessionId: string;
    destinationSubjectHash: string;
    expectedPasswordHash: string;
    expectedCurrentCanonicalEmail: string;
    expectedCredentialVersion: number;
    canonicalEmail: string;
    email: string;
    current: { digest: string; encryptedMessage: string };
    next: { digest: string; encryptedMessage: string };
    expiresAt: Date;
    at: Date;
  }): Promise<boolean>;
  confirmEmailChange(input: {
    digest: string;
    purpose: "email_change_current" | "email_change_new";
    at: Date;
  }): Promise<"pending" | "changed" | "invalid">;
}
export type AccountCredentialProvider =
  "blizzard" | "raiderio" | "warcraftlogs";
export type AccountCredentialRecord = Readonly<{
  provider: AccountCredentialProvider;
  encryptedPayload: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}>;
export interface AccountCredentialRepository {
  list(accountId: string): Promise<readonly AccountCredentialRecord[]>;
  get(
    accountId: string,
    provider: AccountCredentialProvider
  ): Promise<AccountCredentialRecord | null>;
  /** Changes nothing (`conflict`) unless the session is still usable. */
  replace(input: {
    accountId: string;
    sessionId: string;
    provider: AccountCredentialProvider;
    encryptedPayload: string;
    expectedVersion: number;
    at: Date;
  }): Promise<"saved" | "conflict">;
  /** Changes nothing (`false`) unless the session is still usable. */
  remove(input: {
    accountId: string;
    sessionId: string;
    provider: AccountCredentialProvider;
    at: Date;
    expectedVersion?: number | undefined;
  }): Promise<boolean>;
}

/**
 * The derived material needed only to verify an operator credential. This is
 * intentionally distinct from `Operator`, so ordinary callers never receive
 * a hash or salt; neither type can expose a raw password.
 */
export type OperatorCredential = Operator &
  Readonly<{
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
  }>;

/** A browser session projection that deliberately omits its secret digest. */
export type OperatorSession = Readonly<{
  id: string;
  operatorId: string;
  credentialVersion: number;
  issuedAt: Date;
  lastUsedAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
}>;

export type OperatorLoginAdmission =
  { kind: "admitted" } | { kind: "throttled"; retryAt: Date };

/** The only lifecycle actions an operator-auth audit record may name. */
export type OperatorAuthEventAction =
  | "provision"
  | "rotate"
  | "disable"
  | "sign_in"
  | "sign_out"
  | "session_revoke";

/** Safe, bounded outcomes for an operator-auth audit record. */
export type OperatorAuthEventOutcome = "success" | "failure";

/**
 * Persistence boundary for operator credentials and revocable browser
 * sessions. Inputs accept derived digests only; outputs never expose raw
 * passwords or browser-session secrets.
 */
export interface OperatorAuthRepository {
  findCredential(canonicalLogin: string): Promise<OperatorCredential | null>;
  provision(input: {
    canonicalLogin: string;
    displayLogin: string;
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
    at: Date;
  }): Promise<Operator>;
  rotateCredential(input: {
    operatorId: string;
    passwordHash: string;
    passwordSalt: string;
    scryptVersion: number;
    scryptCost: number;
    at: Date;
  }): Promise<Operator | null>;
  disable(operatorId: string, at: Date): Promise<Operator | null>;
  list(): Promise<readonly Operator[]>;
  admitLoginAttempt(input: {
    subjectHash: string;
    limit: number;
    expiresAt: Date;
    at: Date;
  }): Promise<OperatorLoginAdmission>;
  appendEvent(input: {
    operatorId: string | null;
    action: OperatorAuthEventAction;
    outcome: OperatorAuthEventOutcome;
    at: Date;
  }): Promise<void>;
  issueSession(input: {
    sessionId: string;
    secretDigest: string;
    operatorId: string;
    credentialVersion: number;
    issuedAt: Date;
    lastUsedAt: Date;
    idleExpiresAt: Date;
    absoluteExpiresAt: Date;
  }): Promise<OperatorSession>;
  useSession(input: {
    sessionId: string;
    secretDigest: string;
    at: Date;
    idleExpiresAt: Date;
  }): Promise<{ operator: Operator; session: OperatorSession } | null>;
  revokeSession(sessionId: string, at: Date): Promise<void>;
  cleanupExpired(at: Date): Promise<{
    sessions: number;
    loginAttempts: number;
  }>;
}

export interface FamilyObservationWrite {
  readonly family: ConnectionFamily;
  readonly decision: "added_only" | "replaced";
  readonly reason: LedgerReason;
  /** The run's published set for this family, before de-duplication. */
  readonly observed: readonly Readonly<{
    key: CharacterKey;
    source: ObservationSource;
  }>[];
  /** The sweep reservation for a fingerprint family write; null otherwise. */
  readonly sweepReservationId: string | null;
}

export interface ObservationWriteInput {
  readonly runId: string;
  readonly observerKey: CharacterKey;
  readonly families: readonly FamilyObservationWrite[];
}

export interface ObservationWriteResult {
  /** Characters whose counting links this write changed, observer included. */
  readonly changedCharacterIds: readonly string[];
  /** Observed keys with no `characters` row, which were skipped. */
  readonly unknownCharacters: number;
}

export interface CharacterConnectionRepository {
  writeObservations(
    input: ObservationWriteInput
  ): Promise<ObservationWriteResult>;
  /**
   * `mergedGroups` counts recomputed groups that joined two or more existing
   * groups, each with more than one member.
   */
  recomputeGroupsOf(characterIds: readonly string[]): Promise<{
    mergedGroups: number;
    merges?: readonly CharacterGroupMerge[];
    /**
     * Rejected pairs the recompute put back in one group, whatever the
     * groups' sizes: the rejoin alert's count (#903).
     */
    rejoins?: number;
  }>;
  /**
   * Recomputes groups whose `links_valid_until` has passed, oldest first,
   * one short groups-locked transaction per group, until none is due or the
   * budget is spent (#903). Each transaction picks its own next group, so
   * overlapping passes serialise on the groups lock. A recompute always
   * leaves `links_valid_until` later than `now()` or NULL, so the column is
   * the pass's saved position.
   */
  expiryPass?(input: { budgetMs: number }): Promise<{
    groupsRecomputed: number;
    mergedGroups: number;
    merges?: readonly CharacterGroupMerge[];
    rejoins: number;
  }>;
  recomputePass(input: { budgetMs: number }): Promise<{
    groupsRecomputed: number;
    /** Previously-ungrouped characters newly assigned a group this call. */
    ungroupedAssigned: number;
    /** Whether any cycle completed during this call. */
    cycleCompleted: boolean;
    /**
     * Cycles completed during this call: at most two, a cycle already in
     * progress when it began and then one that began during it.
     */
    cyclesCompleted: number;
    /** Merges of multi-member groups, as `recomputeGroupsOf` counts them. */
    mergedGroups: number;
    merges?: readonly CharacterGroupMerge[];
    /** Rejoins, as `recomputeGroupsOf` counts them. */
    rejoins?: number;
  }>;
  /**
   * `rejoins`: rejected pairs the rebuilt groups put together that were
   * apart before it. The rebuild script prints it (#903).
   */
  rebuild(): Promise<{
    observers: number;
    links: number;
    groups: number;
    rejoins: number;
  }>;
}

/**
 * Called once a web edit commits, with the merges and rejoins its
 * recomputes made. Best effort: a throw is ignored.
 */
export type GroupEditCallback = (
  merges: readonly CharacterGroupMerge[],
  rejoins: number
) => void | Promise<void>;

export type CharacterGroupMerge = Readonly<{
  groupSizes: readonly number[];
  sources: readonly ObservationSource[];
  throughObserved: boolean;
}>;

export interface Repositories {
  groupReads: GroupReadRepository;
  /** Optional so test repositories need not carry it; waits then show no time. */
  evidenceWaits?: import("./evidence-waits").EvidenceWaitRepository;
  /** Optional for the same reason; a run without it records no cost. */
  discoveryCycleCosts?: import("./discovery-cycle-costs").DiscoveryCycleCostRepository;
  fingerprintDeliveries?: import("./fingerprint-delivery").FingerprintDeliveryRepository;
  /** Optional for the same reason; a web without it keeps no timings. */
  webRequestTimings?: import("./web-request-timings").WebRequestTimingRepository;
  accountAuth: AccountAuthRepository;
  accountMail: AccountMailRepository;
  accountTokens: AccountTokenRepository;
  accountCredentials?: AccountCredentialRepository;
  characterConnections?: CharacterConnectionRepository;
  operatorAuth: OperatorAuthRepository;
  searchReservations: SearchReservationRepository;
  runs: {
    createOrReuse(
      key: CharacterKey,
      caller: CallerClass
    ): Promise<DiscoveryRun>;
    claim(id: string, attempt: number): Promise<DiscoveryRun | null>;
    markRetrying(id: string, attempt: number, nextRetryAt: Date): Promise<void>;
    /**
     * Completes a run against the snapshot another run's live fingerprint
     * sweep cursor is extending for the same root, instead of one it published
     * itself. Refuses any other snapshot.
     */
    completeWithLiveSweepSnapshot(
      id: string,
      snapshotId: string
    ): Promise<void>;
    fail(id: string, code: PublicErrorCode): Promise<void>;
    /**
     * Records how many guild reads the run's discovery lost to an upstream
     * failure, replacing any count an earlier attempt of the same run left.
     */
    recordGuildReadsDropped(id: string, count: number): Promise<void>;
    /**
     * Records that a page has been told this run finished (#886). Keeps the
     * first time, and does nothing for a run that has not finished.
     */
    markCompletionSeen(id: string): Promise<void>;
    find(id: string): Promise<DiscoveryRun | null>;
    findActive(key: CharacterKey): Promise<DiscoveryRun | null>;
    /** Every active run for any of these keys, for a dossier-wide state read. */
    findActiveMany(keys: readonly CharacterKey[]): Promise<DiscoveryRun[]>;
    /** The most recently requested runs, newest first, for the operator monitor. */
    listRecent(limit: number): Promise<readonly RecentDiscoveryRun[]>;
  };
  snapshots: SnapshotRepository;
  characters: CharacterRepository;
  manualConnections: ManualConnectionRepository;
  suppressions: SuppressionRepository;
  recentSearches?: RecentDossierSearchRepository;
  rateLimits: RateLimitRepository;
  negativeCache: NegativeCacheRepository;
  evidence: EvidenceRepository;
  fingerprintSweeps: FingerprintSweepRepository;
}
