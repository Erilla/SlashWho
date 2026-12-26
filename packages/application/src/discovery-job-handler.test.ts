import { levelOf, recordingLogger } from "./test-support/recording-logger";
import type {
  CreateSnapshotInput,
  DiscoveryCycleCost,
  DiscoveryRun,
  FingerprintAdmission,
  FingerprintSweepCursor,
  ObservationWriteInput,
  Repositories,
  SnapshotCharacterInput,
  StoredSnapshot
} from "@slashwho/database";
import type {
  CharacterGuild,
  CharacterKey,
  RaiderIoCharacter,
  RaiderIoGateway,
  RaiderIoProfile
} from "@slashwho/domain";
import type {
  BlizzardGateway,
  BlizzardRosterCharacter
} from "@slashwho/blizzard";
import { describe, expect, it, vi } from "vitest";

import { createDiscoveryJobHandler } from "./discovery-job-handler";
import { groupReadFromMocks } from "./test-support/group-read-from-mocks";

const rootKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "root"
};
const secondKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "second"
};
const thirdKey: CharacterKey = {
  region: "us",
  realm: "area-52",
  name: "third"
};
const fingerprintKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "fingerprint-match"
};

function achievementFingerprint(count = 200): ReadonlyMap<number, number> {
  return new Map(
    Array.from({ length: count }, (_unused, index) => [
      index + 1,
      1_700_000_000 + index
    ])
  );
}

function character(key: CharacterKey): RaiderIoCharacter {
  return {
    key,
    displayName: key.name,
    className: "Mage",
    level: 80,
    ownerId: key === rootKey ? "visible-owner" : null,
    profileGuess: null,
    declaredMain: null,
    guild: null
  };
}

class MutableGateway implements RaiderIoGateway {
  failure: Error | null = null;

  async getCharacter(
    _key?: CharacterKey,
    _signal?: AbortSignal
  ): Promise<RaiderIoCharacter> {
    void _key;
    void _signal;
    if (this.failure) throw this.failure;
    return character(rootKey);
  }

  async getClaimedCharacters(
    _ownerId?: string,
    _signal?: AbortSignal
  ): Promise<RaiderIoProfile> {
    void _ownerId;
    void _signal;
    if (this.failure) throw this.failure;
    return { characters: [character(secondKey), character(thirdKey)] };
  }

  async resolveProfileGuess(
    _guess?: string,
    _signal?: AbortSignal
  ): Promise<null> {
    void _guess;
    void _signal;
    if (this.failure) throw this.failure;
    return null;
  }
}

const rosterGuild = {
  name: "Roster Guild",
  region: "eu",
  realm: "silvermoon"
} as const;

class MutableBlizzardGateway implements BlizzardGateway {
  roster: readonly BlizzardRosterCharacter[] = [];
  historicalRosters = new Map<string, readonly BlizzardRosterCharacter[]>();
  historicalGuildRosterCalls: string[] = [];
  fingerprints = new Map<string, ReadonlyMap<number, number>>();

  async getGuildRoster(
    _key?: CharacterKey,
    _signal?: AbortSignal,
    onProfileRequest?: () => Promise<void> | void
  ): Promise<readonly BlizzardRosterCharacter[]> {
    await onProfileRequest?.();
    if (this.roster.length > 0) await onProfileRequest?.();
    return this.roster;
  }

  async getGuildRosterByIdentity(
    guild: CharacterGuild,
    _signal?: AbortSignal,
    onProfileRequest?: () => Promise<void> | void
  ): Promise<readonly BlizzardRosterCharacter[]> {
    await onProfileRequest?.();
    const id = `${guild.region}/${guild.realm}/${guild.name}`;
    this.historicalGuildRosterCalls.push(id);
    return this.historicalRosters.get(id) ?? [];
  }

  async getAchievementFingerprint(
    key: CharacterKey,
    _signal?: AbortSignal,
    onProfileRequest?: () => Promise<void> | void
  ): Promise<ReadonlyMap<number, number>> {
    await onProfileRequest?.();
    return this.fingerprints.get(keyId(key)) ?? new Map();
  }

  async getCompletedAchievements(): Promise<readonly []> {
    return [];
  }
}

function keyId(key: CharacterKey): string {
  return `${key.region}/${key.realm}/${key.name}`;
}

function createMemoryRepositories(): Repositories {
  const runs = new Map<string, DiscoveryRun>();
  const snapshots = new Map<string, StoredSnapshot>();
  const negativeCache = new Map<string, Date>();
  const sweepCursors = new Map<
    string,
    {
      resumeAfter: string;
      snapshotId: string;
      runId: string;
      limitationCode: string | null;
      historicalGuilds: readonly CharacterGuild[];
      excludedTournamentCharacterIds: readonly string[];
      publishedCycles: number;
    }
  >();
  // Mirrors `fingerprint_sweep_states.continuation_failures`: incremented by a
  // non-progress cycle, reset by any cursor write that advanced.
  const continuationFailures = new Map<string, number>();
  let runSequence = 0;
  let snapshotSequence = 0;

  const base = {
    characters: {
      async ensure() {
        return "00000000-0000-4000-8000-000000000001";
      },
      async find() {
        return true;
      }
    },
    accountTokens: {
      async admitRequest() {
        throw new Error("not_used");
      },
      async findAccountById() {
        throw new Error("not_used");
      },
      async findAccountByEmail() {
        throw new Error("not_used");
      },
      async findToken() {
        throw new Error("not_used");
      },
      async confirmVerification() {
        throw new Error("not_used");
      },
      async completeReset() {
        throw new Error("not_used");
      },
      async issueEmailChange() {
        throw new Error("not_used");
      },
      async confirmEmailChange() {
        throw new Error("not_used");
      }
    },
    accountMail: {
      async issue() {
        throw new Error("not_used");
      },
      async claimDue() {
        throw new Error("not_used");
      },
      async markSent() {
        throw new Error("not_used");
      }
    },
    accountAuth: {
      async findCredential() {
        throw new Error("not_used");
      },
      async admitLoginAttempt() {
        throw new Error("not_used");
      },
      async appendEvent() {
        throw new Error("not_used");
      },
      async issueSession() {
        throw new Error("not_used");
      },
      async useSession() {
        throw new Error("not_used");
      },
      async revokeSession() {
        throw new Error("not_used");
      },
      async changePassword() {
        throw new Error("not_used");
      },
      async provisionAdmin() {
        throw new Error("not_used");
      },
      async setRole() {
        throw new Error("not_used");
      },
      async setActive() {
        throw new Error("not_used");
      },
      async requirePasswordChange() {
        throw new Error("not_used");
      },
      async listAccounts() {
        throw new Error("not_used");
      },
      async registerPending() {
        throw new Error("not_used");
      },
      async admitRegistration() {
        throw new Error("not_used");
      }
    },
    operatorAuth: {
      async findCredential() {
        return null;
      },
      async provision() {
        throw new Error("not_used");
      },
      async rotateCredential() {
        return null;
      },
      async disable() {
        return null;
      },
      async list() {
        return [];
      },
      async admitLoginAttempt() {
        return { kind: "admitted" as const };
      },
      async appendEvent() {},
      async issueSession() {
        throw new Error("not_used");
      },
      async useSession() {
        return null;
      },
      async revokeSession() {},
      async cleanupExpired() {
        return { sessions: 0, loginAttempts: 0 };
      }
    },
    searchReservations: {
      async reserve() {
        throw new Error("not used");
      },
      async cancel() {
        throw new Error("not used");
      },
      async listPending() {
        return [];
      },
      async markEnqueued() {
        throw new Error("not used");
      }
    },
    runs: {
      async createOrReuse(key, callerClass) {
        const active = [...runs.values()].find(
          (run) =>
            keyId(run.rootKey) === keyId(key) &&
            ["queued", "running", "retrying"].includes(run.status)
        );
        if (active) return active;
        const run: DiscoveryRun = {
          id: `00000000-0000-4000-8000-${String(++runSequence).padStart(12, "0")}`,
          rootKey: key,
          rootCharacterId: null,
          queueJobId: null,
          status: "queued",
          callerClass,
          attempt: 0,
          nextRetryAt: null,
          errorCode: null,
          createdAt: new Date("2026-08-05T08:00:00.000Z"),
          startedAt: null,
          completedAt: null,
          snapshotId: null
        };
        runs.set(run.id, run);
        return run;
      },
      async claim(id, attempt) {
        const run = runs.get(id);
        if (
          !run ||
          !["queued", "running", "retrying"].includes(run.status) ||
          run.attempt >= attempt
        ) {
          return null;
        }
        run.status = "running";
        run.attempt = attempt;
        run.startedAt ??= new Date("2026-08-05T08:00:00.000Z");
        run.nextRetryAt = null;
        return run;
      },
      async markRetrying(id, attempt, nextRetryAt) {
        const run = runs.get(id);
        if (!run) throw new Error("discovery_run_not_found");
        run.status = "retrying";
        run.attempt = attempt;
        run.nextRetryAt = nextRetryAt;
      },
      async completeWithLiveSweepSnapshot(id, snapshotId) {
        const run = runs.get(id);
        if (
          !run ||
          sweepCursors.get(keyId(run.rootKey))?.snapshotId !== snapshotId
        ) {
          throw new Error("discovery_run_not_found");
        }
        run.status = "complete";
        run.snapshotId = snapshotId;
      },
      async markCompletionSeen() {
        throw new Error("not used");
      },
      async recordGuildReadsDropped(id) {
        if (!runs.has(id)) throw new Error("discovery_run_not_found");
      },
      async fail(id, code) {
        const run = runs.get(id);
        if (!run) throw new Error("discovery_run_not_found");
        run.status = "failed";
        run.errorCode = code;
        run.completedAt = new Date("2026-08-05T08:00:00.000Z");
        run.nextRetryAt = null;
      },
      async find(id) {
        return runs.get(id) ?? null;
      },
      async findActive(key) {
        return (
          [...runs.values()].find(
            (run) =>
              keyId(run.rootKey) === keyId(key) &&
              ["queued", "running", "retrying"].includes(run.status)
          ) ?? null
        );
      },
      async findActiveMany(keys) {
        const wanted = new Set(keys.map(keyId));
        return [...runs.values()].filter(
          (run) =>
            wanted.has(keyId(run.rootKey)) &&
            ["queued", "running", "retrying"].includes(run.status)
        );
      },
      async listRecent() {
        throw new Error("not used");
      }
    },
    snapshots: {
      async create(input) {
        const id = `10000000-0000-4000-8000-${String(++snapshotSequence).padStart(12, "0")}`;
        const snapshot: StoredSnapshot = {
          id,
          runId: input.runId,
          rootKey: input.rootKey,
          state: input.state,
          limitationCode: input.limitationCode,
          refreshedAt: input.refreshedAt,
          characterCount: input.characters.length,
          characters: input.characters.map((item, displayOrder) => ({
            ...item,
            characterId: `20000000-0000-4000-8000-${String(displayOrder + 1).padStart(12, "0")}`,
            displayOrder
          }))
        };
        snapshots.set(id, snapshot);
        await thisRunComplete(input.runId, id);
        return snapshot;
      },
      async createAndFinishFingerprintSweep(input, _fingerprint, cursor) {
        const snapshot = await this.create(input);
        rememberCursor(input.rootKey, snapshot.id, input.runId, cursor);
        return snapshot;
      },
      async amendAndFinishFingerprintSweep(
        snapshotId,
        characters,
        fingerprint,
        cursor
      ) {
        // Appends to the published snapshot and never touches `discovery_runs`:
        // the run that published it is already complete.
        const existing = snapshots.get(snapshotId);
        if (!existing) throw new Error("snapshot_not_found");
        // Ownership, as the repository re-checks it under the root lock: the
        // cursor must still point at this snapshot and this snapshot must
        // still belong to the amending run. Otherwise nothing is written.
        const owner = sweepCursors.get(keyId(existing.rootKey));
        if (
          !owner ||
          owner.snapshotId !== snapshotId ||
          owner.runId !== fingerprint.runId
        ) {
          return null;
        }
        const amended: StoredSnapshot = {
          ...existing,
          state: fingerprint.limitationCode === null ? "complete" : "partial",
          limitationCode: fingerprint.limitationCode,
          characterCount: existing.characters.length + characters.length,
          characters: [
            ...existing.characters,
            ...characters.map((item, index) => ({
              ...item,
              characterId: `20000000-0000-4000-8000-${String(
                existing.characters.length + index + 1
              ).padStart(12, "0")}`,
              displayOrder: existing.characters.length + index
            }))
          ]
        };
        snapshots.set(snapshotId, amended);
        rememberCursor(existing.rootKey, snapshotId, existing.runId, cursor);
        return amended;
      },
      async getCurrent(key) {
        return (
          [...snapshots.values()]
            .filter(
              (snapshot) =>
                keyId(snapshot.rootKey) === keyId(key) &&
                runs.get(snapshot.runId)?.status === "complete"
            )
            .at(-1) ?? null
        );
      },
      async hasPublished(key) {
        return [...snapshots.values()].some(
          (snapshot) => keyId(snapshot.rootKey) === keyId(key)
        );
      },
      async listReverseDeclaredCharacters() {
        return [];
      },
      async find(id) {
        return snapshots.get(id) ?? null;
      },
      async listHistory() {
        return { items: [], nextCursor: null };
      }
    },
    manualConnections: {
      async add() {
        return "added" as const;
      },
      async list() {
        return [];
      },
      async setExcluded() {
        return "updated" as const;
      },
      async remove() {
        return "removed" as const;
      }
    },
    suppressions: {
      async suppress() {},
      async isActive() {
        return false;
      },
      async listActive() {
        return [];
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
      async put(key, expiresAt) {
        negativeCache.set(keyId(key), expiresAt);
      },
      async putAndFailRun(key, expiresAt, runId, options) {
        options?.signal?.throwIfAborted();
        negativeCache.set(keyId(key), expiresAt);
        const run = runs.get(runId);
        if (!run) throw new Error("discovery_run_not_found");
        run.status = "failed";
        run.errorCode = "character_not_found";
        run.completedAt = new Date("2026-08-05T08:00:00.000Z");
      },
      async find(key, at = new Date()) {
        const expiresAt = negativeCache.get(keyId(key));
        return expiresAt && expiresAt > at ? { key, expiresAt } : null;
      },
      async cleanupExpired() {
        return 0;
      }
    },
    evidence: {
      async reserve() {
        throw new Error("not used");
      },
      async reserveTierSearch() {
        throw new Error("not used");
      },
      async latestTierSearches() {
        return [];
      },
      async historicAliasesOf() {
        return [];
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
      async stageCollection() {
        throw new Error("not used");
      },
      async stagedCollection() {
        return null;
      },
      async clearSettledCollectionStages() {
        return 0;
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
      async hasCompleted() {
        return false;
      },
      async getDossierEvidence() {
        return null;
      },
      async snapshotRunIds() {
        return [];
      },
      async bossEvidence() {
        return new Map();
      },
      async collectedKeys() {
        return [];
      },
      async recordHistoricRankLookups() {},
      async listResumable() {
        return [];
      },
      async listStatus() {
        return [];
      },
      async hydratedFightUrls() {
        return [];
      },
      async collectedTierZones() {
        return [];
      },
      async storedEvidenceTiers() {
        return { kills: [], wipes: [] };
      },
      async markLightRefresh() {
        throw new Error("not used");
      },
      async lastRaiderIoRecoveryAt() {
        return null;
      },
      async terminalTiers() {
        return [];
      },
      async markTerminalTiers() {},
      async clearTerminalTiers() {
        return 0;
      },
      async recordWarcraftLogsCharacterId() {},
      async warcraftLogsCharacterId() {
        return null;
      },
      async emptyAttendanceSearches() {
        return [];
      },
      async recordEmptyAttendanceSearches() {},
      async recordLimitation() {},
      async listActive() {
        return [];
      },
      async releaseAbandoned() {
        return 0;
      },
      async recordRunCost() {},
      async openRunCost() {},
      async closeCancelledRunCosts() {
        return 0;
      },
      async pruneSupersededEvidence() {
        throw new Error("not_used");
      },
      async clearExpiredRunCosts() {
        return 0;
      },
      async clearStaleCredentials() {
        return { settled: 0, active: 0 };
      },
      async listForMonitor() {
        return [];
      },
      async activeRuns() {
        return [];
      }
    },
    fingerprintSweeps: {
      async requestAdmission() {
        return { kind: "not_due" };
      },
      async recordRequest() {},
      async finish() {},
      async release() {},
      async getResumeState(key) {
        return sweepCursors.get(keyId(key)) ?? null;
      },
      async recordContinuationFailure(key) {
        const failures = (continuationFailures.get(keyId(key)) ?? 0) + 1;
        continuationFailures.set(keyId(key), failures);
        return failures;
      },
      async requeueContinuation() {
        return false;
      },
      async requeueStrandedContinuations() {
        return [];
      },
      async listWaiting() {
        return [];
      },
      async listAdmittedUndispatched() {
        return [];
      },
      async markDispatched() {},
      async admitWaiting() {
        return { kind: "settled" };
      },
      async cleanupExpired() {
        return 0;
      }
    }
  } satisfies Omit<Repositories, "groupReads">;
  return { ...base, groupReads: groupReadFromMocks(base) };

  function rememberCursor(
    key: CharacterKey,
    snapshotId: string,
    runId: string,
    cursor: FingerprintSweepCursor
  ) {
    if (cursor.advanced) continuationFailures.delete(keyId(key));
    const previous = sweepCursors.get(keyId(key));
    if (cursor.resumeAfter === null) {
      sweepCursors.delete(keyId(key));
      return;
    }
    sweepCursors.set(keyId(key), {
      resumeAfter: cursor.resumeAfter,
      snapshotId,
      runId,
      limitationCode: cursor.limitationCode,
      historicalGuilds: cursor.historicalGuilds ?? [],
      excludedTournamentCharacterIds:
        cursor.excludedTournamentCharacterIds ?? [],
      publishedCycles:
        previous?.runId === runId ? previous.publishedCycles + 1 : 1
    });
  }

  async function thisRunComplete(runId: string, snapshotId: string) {
    const run = runs.get(runId);
    if (!run) throw new Error("discovery_run_not_found");
    run.status = "complete";
    run.snapshotId = snapshotId;
    run.completedAt = new Date("2026-08-05T08:00:00.000Z");
  }
}

function handlerFor(
  repositories: Repositories,
  gateway: RaiderIoGateway,
  overrides: Partial<Parameters<typeof createDiscoveryJobHandler>[0]> = {}
) {
  return createDiscoveryJobHandler({
    repositories,
    gateway,
    blizzardGateway: new MutableBlizzardGateway(),
    fingerprint: {
      requestCap: 300,
      hourlyBudget: 28_800,
      cadenceMs: 7 * 24 * 60 * 60 * 1_000,
      minimumCommon: 200,
      minimumIdenticalPercent: 20
    },
    enqueueFingerprintAdmission: async () => {},
    requestCap: 12,
    now: () => new Date("2026-08-05T08:00:00.000Z"),
    random: () => 0,
    baseRetryDelayMs: 1_000,
    maxRetryDelayMs: 1_800_000,
    maxAttempts: 5,
    negativeCacheTtlMs: 300_000,
    ...overrides
  });
}

function candidate(key: CharacterKey): BlizzardRosterCharacter {
  return {
    key,
    displayName: key.name,
    className: "Priest",
    level: 80,
    guild: rosterGuild
  };
}

/**
 * A roster on a realm that sorts ahead of every realm a test appends by hand,
 * so an appended candidate is reached last and only a later cycle sweeps it.
 */
function rosterOf(count: number): BlizzardRosterCharacter[] {
  return Array.from({ length: count }, (_unused, index) =>
    candidate({
      region: "eu",
      realm: "argent-dawn",
      name: `member${String(index).padStart(3, "0")}`
    })
  );
}

/**
 * `createMemoryRepositories` numbers runs from one and the harness creates
 * exactly one, so its id is known before the creation promise settles — which
 * is what lets `handlerHarness` stay synchronous.
 */
const harnessRunId = "00000000-0000-4000-8000-000000000001";

function handlerHarness(
  options: {
    roster?: BlizzardRosterCharacter[];
    sweepRequestCap?: number;
    /** Configures a first-cycle cap, and admits each cycle at the cap it asks for. */
    firstCycleRequestCap?: number;
    /** Candidates whose achievements match the root's. */
    matching?: readonly CharacterKey[];
    /** The limitation `discoverCharacter` observes; null for a clean run. */
    raiderIoLimitation?: "privacy_hidden" | null;
    /** A claimed profile Raider.IO flags as a tournament realm character. */
    tournamentProfile?: CharacterKey;
    maxJobLifetimeMs?: number;
    now?: () => Date;
  } = {}
) {
  const repositories = createMemoryRepositories();
  const runCreated = repositories.runs.createOrReuse(rootKey, "anonymous");
  const raiderIoLimitation = options.raiderIoLimitation ?? null;
  let sweepRequestCap = options.sweepRequestCap ?? 300;

  let discoverCharacterCalls = 0;
  let discoveredThisExecution = false;
  const base = new MutableGateway();
  const gateway: RaiderIoGateway = {
    async getCharacter(key, signal) {
      if (!discoveredThisExecution) {
        discoveredThisExecution = true;
        discoverCharacterCalls += 1;
      }
      if (raiderIoLimitation === "privacy_hidden") {
        return { ...character(key), ownerId: null };
      }
      return base.getCharacter(key, signal);
    },
    getClaimedCharacters: async (ownerId, signal) => {
      const profile = await base.getClaimedCharacters(ownerId, signal);
      return options.tournamentProfile
        ? {
            characters: [
              ...profile.characters,
              {
                ...character(options.tournamentProfile),
                isTournamentProfile: true
              }
            ]
          }
        : profile;
    },
    resolveProfileGuess: (value, signal) =>
      base.resolveProfileGuess(value, signal)
  };

  const blizzardGateway = new MutableBlizzardGateway();
  blizzardGateway.roster = options.roster ?? [];
  blizzardGateway.fingerprints.set(keyId(rootKey), achievementFingerprint());
  for (const key of options.matching ?? []) {
    blizzardGateway.fingerprints.set(keyId(key), achievementFingerprint());
  }

  let reservations = 0;
  // The admission the next cycle receives. It defaults to `admitted` but is
  // settable, because a harness that can only answer `admitted` cannot observe
  // the deferral path at all -- the blind spot that let a `waiting`
  // continuation silently kill the chain.
  let nextAdmission: FingerprintAdmission | null = null;
  const requestedAdmissions: { continuation: boolean }[] = [];
  const requestedCaps: number[] = [];
  // Every reservation id the default `admitted` answer handed out, in order.
  const admittedReservations: string[] = [];
  repositories.fingerprintSweeps.requestAdmission = async (input) => {
    requestedAdmissions.push({ continuation: input.continuation === true });
    requestedCaps.push(input.requestCap);
    if (nextAdmission) {
      // Mirrors the repository: a deferred ordinary run is handed back to its
      // unconsumed delivery as `queued`, and anything no longer active is
      // refused. A continuation is exempt -- its run was completed by cycle 1
      // and must stay complete, so deferral is carried by the re-enqueued
      // admission job alone.
      if (nextAdmission.kind === "waiting" && !input.continuation) {
        const deferred = await repositories.runs.find(input.runId);
        if (!deferred || !["running", "queued"].includes(deferred.status)) {
          throw new Error("fingerprint_waiting_run_not_running");
        }
        deferred.status = "queued";
      }
      return nextAdmission;
    }
    const reservationId = `harness-reservation-${++reservations}`;
    admittedReservations.push(reservationId);
    return {
      kind: "admitted" as const,
      reservationId,
      requestCap:
        options.firstCycleRequestCap === undefined
          ? sweepRequestCap
          : input.requestCap
    };
  };

  // The runs whose next cycle a non-publishing continuation queued. The
  // admission job admits only a queued row, so a bare re-enqueue is a dead end.
  const requeuedContinuations: string[] = [];
  repositories.fingerprintSweeps.requeueContinuation = async (runId) => {
    requeuedContinuations.push(runId);
    return true;
  };

  const enqueuedFingerprintAdmissions: string[] = [];
  const enqueuedEvidence: CharacterKey[] = [];
  // Runs after the id is recorded, so a test can make the follow-up throw.
  let enqueueFollowUp: ((id: string) => Promise<void>) | null = null;
  const created: CreateSnapshotInput[] = [];
  const amended: {
    snapshotId: string;
    characters: SnapshotCharacterInput[];
  }[] = [];
  let snapshot: StoredSnapshot | null = null;
  const publish = repositories.snapshots.createAndFinishFingerprintSweep.bind(
    repositories.snapshots
  );
  repositories.snapshots.createAndFinishFingerprintSweep = async (
    input,
    fingerprint,
    cursor,
    createOptions
  ) => {
    created.push(input);
    snapshot = await publish(input, fingerprint, cursor, createOptions);
    return snapshot;
  };
  const amend = repositories.snapshots.amendAndFinishFingerprintSweep.bind(
    repositories.snapshots
  );
  repositories.snapshots.amendAndFinishFingerprintSweep = async (
    snapshotId,
    characters,
    fingerprint,
    cursor,
    amendOptions
  ) => {
    amended.push({ snapshotId, characters });
    snapshot = await amend(
      snapshotId,
      characters,
      fingerprint,
      cursor,
      amendOptions
    );
    return snapshot;
  };

  // Every run record the handler logs, so a test can pin which path a cycle
  // took rather than only its side effects.
  const logged: Record<string, unknown>[] = [];
  const handler = handlerFor(repositories, gateway, {
    blizzardGateway,
    logger: recordingLogger((event) => logged.push(event)),
    enqueueFullEvidence: async (key: CharacterKey) => {
      enqueuedEvidence.push(key);
    },
    enqueueFingerprintAdmission: async (id: string) => {
      enqueuedFingerprintAdmissions.push(id);
      await enqueueFollowUp?.(id);
    },
    ...(options.firstCycleRequestCap === undefined
      ? {}
      : {
          fingerprint: {
            requestCap: 300,
            firstCycleRequestCap: options.firstCycleRequestCap,
            hourlyBudget: 28_800,
            cadenceMs: 7 * 24 * 60 * 60 * 1_000,
            minimumCommon: 200,
            minimumIdenticalPercent: 20
          }
        }),
    ...(options.maxJobLifetimeMs === undefined
      ? {}
      : { maxJobLifetimeMs: options.maxJobLifetimeMs }),
    ...(options.now ? { now: options.now } : {})
  });

  return {
    repositories,
    rootKey,
    blizzardGateway,
    runId: harnessRunId,
    /** The cap the next admission reserves, so a cycle can be starved. */
    set sweepRequestCap(value: number) {
      sweepRequestCap = value;
    },
    /** Forces every later admission; null restores the `admitted` default. */
    set admission(value: FingerprintAdmission | null) {
      nextAdmission = value;
    },
    /** Runs inside every later admission enqueue, after it is recorded. */
    set enqueueFingerprintAdmission(value: (id: string) => Promise<void>) {
      enqueueFollowUp = value;
    },
    requestedAdmissions,
    requestedCaps,
    admittedReservations,
    /** The outcome label of the most recent execution. */
    lastOutcome(): unknown {
      return logged.filter((event) => event.event === "discovery_run").at(-1)
        ?.outcome;
    },
    enqueuedFingerprintAdmissions,
    enqueuedEvidence,
    requeuedContinuations,
    snapshots: { created, amended },
    handler: {
      async execute(...arguments_: Parameters<typeof handler.execute>) {
        await runCreated;
        discoveredThisExecution = false;
        return handler.execute(...arguments_);
      }
    },
    get discoverCharacterCalls() {
      return discoverCharacterCalls;
    },
    snapshotCharacterKeys(): CharacterKey[] {
      return (snapshot?.characters ?? []).map((item) => item.key);
    },
    snapshotLimitationCode(): string | null {
      return snapshot?.limitationCode ?? null;
    }
  };
}

/** The job payload the worker dispatches for a continuation cycle. */
function continuation(harness: { runId: string; rootKey: CharacterKey }) {
  return {
    runId: harness.runId,
    key: harness.rootKey,
    enqueuedAt: "2026-08-05T08:00:00.000Z",
    continuation: true as const
  };
}

/** Requests charged to the budget, over however many writes. */
function chargedRequests(repositories: Repositories): number {
  return vi
    .mocked(repositories.fingerprintSweeps.recordRequest)
    .mock.calls.reduce((total, [, count]) => total + count, 0);
}

function delivery(attempt = 1, maxAttempts = 5) {
  return {
    attempt,
    maxAttempts,
    signal: new AbortController().signal
  };
}

describe("discovery job handler", () => {
  it.each(["ordinary", "disabled", "deferred"] as const)(
    "queues Raider.IO linked evidence without a dossier read (%s fingerprint discovery)",
    async (mode) => {
      // Break caught: the applicant collected overnight, but its Raider.IO
      // links got their first evidence runs only when a reviewer read the page.
      const repositories = createMemoryRepositories();
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      const enqueueLinkedEvidence = vi.fn(async () => {});
      const gateway = new MutableGateway();
      if (mode === "deferred") {
        repositories.fingerprintSweeps.requestAdmission = async () => ({
          kind: "waiting",
          retryAt: new Date("2026-08-05T09:00:00.000Z")
        });
      }
      const handler =
        mode === "disabled"
          ? createDiscoveryJobHandler({
              repositories,
              gateway,
              enqueueLinkedEvidence,
              requestCap: 12,
              now: () => new Date("2026-08-05T08:00:00.000Z")
            })
          : handlerFor(repositories, gateway, { enqueueLinkedEvidence });

      await handler.execute(run.id, delivery());

      expect(enqueueLinkedEvidence.mock.calls).toEqual([
        [secondKey, rootKey, null],
        [thirdKey, rootKey, null]
      ]);
      if (mode !== "deferred") {
        await expect(
          repositories.snapshots.getCurrent(rootKey)
        ).resolves.toMatchObject({
          characters: expect.arrayContaining([
            expect.objectContaining({ key: secondKey }),
            expect.objectContaining({ key: thirdKey })
          ])
        });
      }
    }
  );

  it("admits linked evidence before publishing and retries a failed dispatch", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const publish = vi.spyOn(repositories.snapshots, "create");
    const enqueueLinkedEvidence = vi
      .fn(async () => {
        expect(publish).not.toHaveBeenCalled();
      })
      .mockRejectedValueOnce(new Error("queue_unavailable"));
    const handler = handlerFor(repositories, new MutableGateway(), {
      enqueueLinkedEvidence
    });

    await expect(handler.execute(run.id, delivery())).rejects.toMatchObject({
      retryable: true
    });
    expect(publish).not.toHaveBeenCalled();
    await handler.execute(run.id, { ...delivery(), attempt: 2 });
    expect(enqueueLinkedEvidence).toHaveBeenCalledWith(thirdKey, rootKey, null);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("queues each canonical linked character once and leaves filtered tournament profiles out", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const gateway = new MutableGateway();
    gateway.getClaimedCharacters = async () => ({
      characters: [
        character(secondKey),
        character(secondKey),
        {
          ...character(thirdKey),
          isTournamentProfile: true
        }
      ]
    });
    const enqueueLinkedEvidence = vi.fn(async () => {});
    await handlerFor(repositories, gateway, { enqueueLinkedEvidence }).execute(
      run.id,
      delivery()
    );
    expect(enqueueLinkedEvidence.mock.calls).toEqual([
      [secondKey, rootKey, null]
    ]);
  });

  it.each(["claimed", "profile_guess"] as const)(
    "ignores a legacy root and discovers fresh %s relationships",
    async (source) => {
      // Break caught: pre-deployment jobs could still use stale private identity
      // instead of reading the root and traversing fresh upstream relationships.
      const repositories = createMemoryRepositories();
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      const getCharacter = vi.fn(async (key: CharacterKey) => {
        return {
          ...character(key),
          ownerId: source === "claimed" ? "fresh-owner" : null,
          profileGuess: source === "profile_guess" ? "fresh-profile" : null
        };
      });
      const getClaimedCharacters = vi.fn(async (ownerId: string) => {
        if (ownerId !== "fresh-owner") throw new Error("stale_owner_used");
        return { characters: [character(secondKey)] };
      });
      const resolveProfileGuess = vi.fn(async (guess: string) => {
        if (guess === "root") return null;
        if (guess !== "fresh-profile") throw new Error("stale_profile_used");
        return { characters: [character(thirdKey)] };
      });
      const gateway: RaiderIoGateway = {
        getCharacter,
        getClaimedCharacters,
        resolveProfileGuess
      };

      const legacyJob = {
        runId: run.id,
        key: rootKey,
        rootCharacter: {
          ...character(rootKey),
          ownerId: "stale-owner",
          profileGuess: "stale-profile"
        }
      };
      await handlerFor(repositories, gateway).execute(
        run.id,
        delivery(),
        legacyJob
      );

      expect(
        getCharacter.mock.calls.filter(([key]) => keyId(key) === keyId(rootKey))
      ).toHaveLength(1);
      await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
        status: "complete"
      });
      const snapshot = await repositories.snapshots.getCurrent(rootKey);
      expect(
        snapshot?.characters.map(({ key, source }) => ({ key, source }))
      ).toEqual([
        { key: rootKey, source: "input" },
        { key: source === "claimed" ? secondKey : thirdKey, source }
      ]);
      if (source === "claimed") {
        expect(getClaimedCharacters).toHaveBeenCalledExactlyOnceWith(
          "fresh-owner",
          expect.any(AbortSignal)
        );
        expect(resolveProfileGuess).not.toHaveBeenCalled();
      } else {
        expect(resolveProfileGuess.mock.calls).toEqual([
          ["fresh-profile", expect.any(AbortSignal)],
          ["root", expect.any(AbortSignal)]
        ]);
        expect(getClaimedCharacters).not.toHaveBeenCalled();
      }
    }
  );

  it("sweeps every region-qualified guild from completed Mythic kill evidence", async () => {
    // Break caught: historical raid guilds used to enrich only the dossier,
    // leaving their current rosters invisible to connected-character discovery.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.evidence.getCompleted = async () =>
      ({
        kills: [
          {
            guild: { name: "Rancour", region: "eu", realm: "draenor" }
          },
          // Legacy rows cannot safely name a Blizzard namespace.
          { guild: { name: "Missing Region", realm: "draenor" } }
        ]
      }) as never;
    const blizzard = new MutableBlizzardGateway();
    blizzard.fingerprints.set(keyId(rootKey), achievementFingerprint());
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation",
      requestCap: 300
    });

    await handlerFor(repositories, new MutableGateway(), {
      blizzardGateway: blizzard
    }).execute(run.id, delivery());

    expect(blizzard.historicalGuildRosterCalls).toEqual(["eu/draenor/Rancour"]);
  });

  it("queues a full evidence collection only for a newly admitted fingerprint match", async () => {
    // Break caught: a match could become visible in the dossier with no report
    // collection, while known characters would unnecessarily be recollected.
    const match = {
      region: "eu",
      realm: "draenor",
      name: "mistakinus"
    } as const;
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const blizzard = new MutableBlizzardGateway();
    blizzard.roster = [candidate(match)];
    blizzard.fingerprints.set(keyId(rootKey), achievementFingerprint());
    blizzard.fingerprints.set(keyId(match), achievementFingerprint());
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation",
      requestCap: 300
    });
    const enqueueFullEvidence = vi.fn(async () => {});

    await handlerFor(repositories, new MutableGateway(), {
      blizzardGateway: blizzard,
      enqueueFullEvidence
    }).execute(run.id, delivery());

    expect(enqueueFullEvidence).toHaveBeenCalledTimes(1);
    // The match's run names the root whose discovery admitted it.
    expect(enqueueFullEvidence).toHaveBeenCalledWith(match, rootKey, null);
  });

  it("hands the job's correlation id to the evidence it queues (#866)", async () => {
    // The worker has no request slot: a web-started discovery's id reaches
    // the evidence runs it queues only through the job data.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const enqueueLinkedEvidence = vi.fn(async () => {});
    const requestId = "0f8fad5b-d9cb-469f-a165-70867728950e";

    await handlerFor(repositories, new MutableGateway(), {
      enqueueLinkedEvidence
    }).execute(run.id, { ...delivery(), correlationId: requestId });

    expect(enqueueLinkedEvidence.mock.calls).toEqual([
      [secondKey, rootKey, requestId],
      [thirdKey, rootKey, requestId]
    ]);
  });

  it("queues full evidence before publishing a newly admitted fingerprint match", async () => {
    // Break caught: publishing first exposed the match to readers even if its
    // full evidence collection could not be admitted to the queue.
    const match = {
      region: "eu",
      realm: "draenor",
      name: "mistakinus"
    } as const;
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const blizzard = new MutableBlizzardGateway();
    blizzard.roster = [candidate(match)];
    blizzard.fingerprints.set(keyId(rootKey), achievementFingerprint());
    blizzard.fingerprints.set(keyId(match), achievementFingerprint());
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation",
      requestCap: 300
    });
    const sideEffects: string[] = [];
    const publish = repositories.snapshots.createAndFinishFingerprintSweep.bind(
      repositories.snapshots
    );
    repositories.snapshots.createAndFinishFingerprintSweep = async (
      input,
      fingerprint,
      cursor,
      options
    ) => {
      sideEffects.push("snapshot");
      return publish(input, fingerprint, cursor, options);
    };
    const enqueueFullEvidence = vi.fn(async () => {
      sideEffects.push("evidence");
    });

    await handlerFor(repositories, new MutableGateway(), {
      blizzardGateway: blizzard,
      enqueueFullEvidence
    }).execute(run.id, delivery());

    expect(sideEffects).toEqual(["evidence", "snapshot"]);
  });

  it("seeds discovery from stored reverse declared-main relationships", async () => {
    // Break caught: the repository could know that an alt declared this root
    // while the worker neither included it nor needlessly hydrated it upstream.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const reverseKey = {
      region: "eu",
      realm: "draenor",
      name: "reverse-alt"
    } as const;
    repositories.snapshots.listReverseDeclaredCharacters = vi.fn(async () => [
      {
        key: reverseKey,
        displayName: "Reverse-alt",
        className: "Priest",
        level: 80,
        guild: {
          name: "Rancour",
          region: "eu" as const,
          realm: "draenor"
        },
        raiderIoUrl: "https://raider.io/characters/eu/draenor/reverse-alt",
        source: "declared_main" as const
      }
    ]);
    const getCharacter = vi.fn(async () => ({
      ...character(rootKey),
      guild: rosterGuild
    }));
    const gateway: RaiderIoGateway = {
      getCharacter,
      async getClaimedCharacters() {
        return { characters: [] };
      },
      async resolveProfileGuess() {
        return null;
      }
    };

    await handlerFor(repositories, gateway).execute(run.id, delivery(), {
      runId: run.id,
      key: rootKey
    });

    expect(
      repositories.snapshots.listReverseDeclaredCharacters
    ).toHaveBeenCalledWith(rootKey);
    expect(getCharacter).toHaveBeenCalledExactlyOnceWith(
      rootKey,
      expect.any(AbortSignal)
    );
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({
      characters: [
        expect.objectContaining({ key: rootKey, source: "input" }),
        expect.objectContaining({ key: reverseKey, source: "declared_main" })
      ]
    });
  });

  it("announces every execution of a run, carrying the attempt", async () => {
    // Break caught: announcing only the first attempt hid a run thrashing on
    // retries behind what looked like a single quiet start.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const started: unknown[] = [];
    const handler = handlerFor(repositories, new MutableGateway(), {
      discoveryRunNotifier: {
        started: async (value) => {
          started.push(value);
        }
      }
    });

    await handler.execute(run.id, delivery());

    expect(started).toEqual([
      {
        runId: run.id,
        region: "eu",
        realm: "silvermoon",
        name: "root",
        attempt: 1
      }
    ]);
  });

  it("completes a run whose start announcement fails", async () => {
    // Break caught: a chat notification is an operational side effect, so a
    // webhook that throws must never cost the run it was announcing.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const handler = handlerFor(repositories, new MutableGateway(), {
      logger,
      discoveryRunNotifier: {
        started: async () => {
          throw new Error("webhook_unreachable");
        }
      }
    });

    await expect(handler.execute(run.id, delivery())).resolves.toBeUndefined();
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "complete"
    });
    // A failure the run carried on from: warn, with the cause (#869, #870).
    expect(logger.warn).toHaveBeenCalledWith({
      event: "discovery_run_announcement_failed",
      runId: run.id,
      errorName: "Error",
      errorCode: null
    });
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "discovery_run_announcement_failed" })
    );
  });

  it("defers an eligible run to private FIFO admission without consuming a delivery retry", async () => {
    // Break caught: budget waiting could consume a discovery retry or publish
    // the Raider.IO-only intermediate result before the atomic sweep resumes.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const retryAt = new Date("2026-08-05T08:15:00.000Z");
    const blockedSince = new Date("2026-08-05T07:44:00.000Z");
    repositories.fingerprintSweeps.requestAdmission = async () => {
      const claimed = await repositories.runs.find(run.id);
      if (!claimed) throw new Error("discovery_run_not_found");
      claimed.status = "queued";
      claimed.attempt -= 1;
      return { kind: "waiting", retryAt, blockedSince };
    };
    const gateway = new MutableGateway();
    gateway.getCharacter = vi.fn(gateway.getCharacter.bind(gateway));
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.getGuildRoster = vi.fn(
      blizzardGateway.getGuildRoster.bind(blizzardGateway)
    );

    const enqueueFingerprintAdmission = vi.fn(async () => {});
    const alerts: unknown[] = [];
    await handlerFor(repositories, gateway, {
      blizzardGateway,
      enqueueFingerprintAdmission,
      fingerprintAlertNotifier: {
        notify: async (alert) => {
          alerts.push(alert);
        }
      }
    }).execute(run.id, delivery());

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "queued",
      attempt: 0
    });
    expect(gateway.getCharacter).toHaveBeenCalled();
    expect(blizzardGateway.getGuildRoster).not.toHaveBeenCalled();
    expect(enqueueFingerprintAdmission).toHaveBeenCalledWith(run.id);
    expect(alerts).toEqual([
      {
        event: "fingerprint_admission_blocked",
        details: { blockedForMs: 16 * 60_000 }
      }
    ]);
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toBeNull();
  });

  it("accounts for an admitted sweep and publishes one deduplicated merged snapshot", async () => {
    // Break caught: fingerprint observations could be published separately,
    // duplicated, or consume Blizzard capacity without durable accounting.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = vi.fn(async () => ({
      kind: "admitted" as const,
      reservationId: "reservation-1",
      requestCap: 300
    }));
    repositories.fingerprintSweeps.recordRequest = vi.fn(async () => {});
    repositories.fingerprintSweeps.finish = vi.fn(async () => {});
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = [
      {
        key: secondKey,
        displayName: "Second from Blizzard",
        className: "Mage",
        level: 80,
        guild: rosterGuild
      },
      {
        key: fingerprintKey,
        displayName: "Fingerprint Match",
        className: "Priest",
        level: 80,
        guild: null
      }
    ];
    const fingerprint = achievementFingerprint();
    blizzardGateway.fingerprints.set(keyId(rootKey), fingerprint);
    blizzardGateway.fingerprints.set(keyId(secondKey), fingerprint);
    blizzardGateway.fingerprints.set(keyId(fingerprintKey), fingerprint);
    const publish = vi.spyOn(
      repositories.snapshots,
      "createAndFinishFingerprintSweep"
    );

    await handlerFor(repositories, new MutableGateway(), {
      blizzardGateway
    }).execute(run.id, delivery());

    expect(publish).toHaveBeenCalledOnce();
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({
      state: "complete",
      limitationCode: null,
      characterCount: 4,
      characters: expect.arrayContaining([
        expect.objectContaining({ key: fingerprintKey, source: "fingerprint" }),
        expect.objectContaining({ key: secondKey, source: "claimed" })
      ])
    });
    expect(chargedRequests(repositories)).toBe(5);
    expect(publish).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        reservationId: "reservation-1",
        limitationCode: null
      }),
      {
        resumeAfter: null,
        limitationCode: null,
        historicalGuilds: [],
        excludedTournamentCharacterIds: [],
        advanced: true
      },
      expect.any(Object)
    );
  });

  it("publishes a cap-bounded partial result", async () => {
    // Break caught: exhausting the reserved cap could publish a complete result
    // or retry and discard the permitted partial snapshot.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation-capped",
      requestCap: 2
    });
    repositories.fingerprintSweeps.recordRequest = vi.fn(async () => {});
    const publish = vi.spyOn(
      repositories.snapshots,
      "createAndFinishFingerprintSweep"
    );
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = [
      {
        key: fingerprintKey,
        displayName: "Fingerprint Match",
        className: "Priest",
        level: 80,
        guild: null
      }
    ];
    blizzardGateway.fingerprints.set(rootKey.name, achievementFingerprint());

    await handlerFor(repositories, new MutableGateway(), {
      blizzardGateway
    }).execute(run.id, delivery());

    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({
      state: "partial",
      limitationCode: "fingerprint_sweep_capped",
      characterCount: 3
    });
    expect(chargedRequests(repositories)).toBe(2);
    expect(publish).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        reservationId: "reservation-capped",
        limitationCode: "fingerprint_sweep_capped"
      }),
      {
        resumeAfter: null,
        limitationCode: null,
        historicalGuilds: [],
        excludedTournamentCharacterIds: [],
        advanced: false
      },
      expect.any(Object)
    );
  });

  it("releases a failed fingerprint reservation and retries without publication", async () => {
    // Break caught: a Blizzard failure could expose a half-merged snapshot or
    // retain unused reserved capacity across the retry.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation-failed",
      requestCap: 300
    });
    const events: string[] = [];
    repositories.fingerprintSweeps.recordRequest = vi.fn(async () => {
      events.push("accounted");
    });
    repositories.fingerprintSweeps.release = vi.fn(async () => {});
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.getGuildRoster = async (
      _key,
      _signal,
      onProfileRequest
    ) => {
      await onProfileRequest?.();
      events.push("upstream");
      throw Object.assign(new Error("private-upstream-marker"), {
        kind: "transient",
        retryAfterMs: 30_000
      });
    };

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        blizzardGateway
      }).execute(run.id, delivery())
    ).rejects.toMatchObject({ retryable: true, retryAfterMs: 30_000 });

    expect(repositories.fingerprintSweeps.recordRequest).toHaveBeenCalledOnce();
    expect(events).toEqual(["accounted", "upstream"]);
    expect(repositories.fingerprintSweeps.release).toHaveBeenCalledWith(
      "reservation-failed",
      expect.any(Date),
      "sweep_failed"
    );
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toBeNull();
  });

  it("keeps release retryable when the first release write fails", async () => {
    // Break caught: a transient release failure could be treated as settled and
    // strand the reservation for its whole accounting window.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation-release-retry",
      requestCap: 300
    });
    repositories.fingerprintSweeps.recordRequest = async () => {};
    let releases = 0;
    repositories.fingerprintSweeps.release = async () => {
      releases += 1;
      if (releases === 1) throw new Error("release_write_failed");
    };
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.getGuildRoster = async () => {
      throw Object.assign(new Error("transient"), { kind: "transient" });
    };

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        blizzardGateway
      }).execute(run.id, delivery())
    ).rejects.toMatchObject({ retryable: true });

    expect(releases).toBe(2);
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "retrying"
    });
  });

  it("releases an aborted fingerprint reservation without publishing or reconciling", async () => {
    // Break caught: worker shutdown could leak a reservation or persist the
    // transient Raider.IO half of an abandoned atomic sweep.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation-aborted",
      requestCap: 300
    });
    repositories.fingerprintSweeps.recordRequest = vi.fn(async () => {});
    repositories.fingerprintSweeps.release = vi.fn(async () => {});
    const controller = new AbortController();
    const abortReason = new DOMException("drain timeout", "AbortError");
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.getGuildRoster = async (
      _key,
      _signal,
      onProfileRequest
    ) => {
      await onProfileRequest?.();
      controller.abort(abortReason);
      return [];
    };

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        blizzardGateway
      }).execute(run.id, { ...delivery(), signal: controller.signal })
    ).rejects.toBe(abortReason);

    expect(repositories.fingerprintSweeps.recordRequest).toHaveBeenCalledOnce();
    expect(repositories.fingerprintSweeps.release).toHaveBeenCalledWith(
      "reservation-aborted",
      expect.any(Date),
      "cancelled"
    );
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "running",
      snapshotId: null,
      errorCode: null
    });
  });

  it("retries an aborted delivery when reservation release cannot be persisted", async () => {
    // Break caught: cancellation could hide a failed release and retain a full
    // reservation until expiry with no durable path to retry the cleanup.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation-abort-release-failure",
      requestCap: 300
    });
    repositories.fingerprintSweeps.recordRequest = async () => {};
    repositories.fingerprintSweeps.release = async () => {
      throw new Error("release_write_failed");
    };
    const controller = new AbortController();
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.getGuildRoster = async () => {
      controller.abort(new DOMException("drain timeout", "AbortError"));
      return [];
    };

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        blizzardGateway
      }).execute(run.id, { ...delivery(), signal: controller.signal })
    ).rejects.toMatchObject({ retryable: true });

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "retrying"
    });
  });

  it("sweeps a root whose Raider.IO ownership is not public", async () => {
    // Break caught: gating the sweep on absent Raider.IO ownership excluded
    // every character never claimed upstream, which is most of them, leaving
    // the sweep unable to reach the alts it exists to find.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = vi.fn(async () => ({
      kind: "admitted" as const,
      reservationId: "unclaimed-reservation",
      requestCap: 300
    }));
    const gateway = new MutableGateway();
    gateway.getCharacter = async () => ({
      ...character(rootKey),
      ownerId: null
    });
    gateway.resolveProfileGuess = async () => null;
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.getGuildRoster = vi.fn(
      blizzardGateway.getGuildRoster.bind(blizzardGateway)
    );

    await handlerFor(repositories, gateway, { blizzardGateway }).execute(
      run.id,
      delivery()
    );

    expect(repositories.fingerprintSweeps.requestAdmission).toHaveBeenCalled();
    expect(blizzardGateway.getGuildRoster).toHaveBeenCalled();
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({
      state: "partial",
      limitationCode: "privacy_hidden"
    });
  });

  it("keeps known tournament members out of the snapshot when fingerprint discovery also matches them", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "tournament-reservation",
      requestCap: 300
    });
    const gateway = new MutableGateway();
    gateway.getClaimedCharacters = async () => ({
      characters: [
        character(secondKey),
        { ...character(fingerprintKey), isTournamentProfile: true }
      ]
    });
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = [character(fingerprintKey)];
    blizzardGateway.fingerprints.set(keyId(rootKey), achievementFingerprint());
    blizzardGateway.fingerprints.set(
      keyId(fingerprintKey),
      achievementFingerprint()
    );

    await handlerFor(repositories, gateway, { blizzardGateway }).execute(
      run.id,
      delivery()
    );

    const snapshot = await repositories.snapshots.getCurrent(rootKey);
    expect(snapshot).toMatchObject({
      state: "partial",
      limitationCode: "unsupported_member"
    });
    expect(snapshot?.characters.map((item) => item.key)).toEqual([
      rootKey,
      secondKey
    ]);
    expect(snapshot).not.toHaveProperty("excludedTournamentCharacterIds");
  });

  it("queues no evidence for a tournament profile the first sweep cycle matches", async () => {
    // Break caught: admission enqueued full evidence for every sweep match,
    // including a tournament profile the snapshot had just excluded.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "tournament-evidence-reservation",
      requestCap: 300
    });
    const gateway = new MutableGateway();
    gateway.getClaimedCharacters = async () => ({
      characters: [
        character(secondKey),
        { ...character(fingerprintKey), isTournamentProfile: true }
      ]
    });
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = [character(fingerprintKey)];
    blizzardGateway.fingerprints.set(keyId(rootKey), achievementFingerprint());
    blizzardGateway.fingerprints.set(
      keyId(fingerprintKey),
      achievementFingerprint()
    );
    const enqueueFullEvidence = vi.fn(async () => {});

    await handlerFor(repositories, gateway, {
      blizzardGateway,
      enqueueFullEvidence
    }).execute(run.id, delivery());

    expect(enqueueFullEvidence).not.toHaveBeenCalledWith(
      fingerprintKey,
      rootKey
    );
  });

  it("spends no Raider.IO request per swept candidate", async () => {
    // Break caught: checking each candidate's upstream ownership cost one
    // unbudgeted Raider.IO request per roster member — hundreds per sweep,
    // counted against neither the discovery cap nor the Blizzard budget.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = vi.fn(async () => ({
      kind: "admitted" as const,
      reservationId: "roster-reservation",
      requestCap: 300
    }));
    const gateway = new MutableGateway();
    const getCharacter = vi.fn(gateway.getCharacter.bind(gateway));
    gateway.getCharacter = getCharacter;
    const blizzardGateway = new MutableBlizzardGateway();
    const roster = Array.from({ length: 5 }, (_, index) => ({
      key: {
        region: "eu" as const,
        realm: "silvermoon",
        name: `member${index}`
      },
      displayName: `Member${index}`,
      className: "Mage",
      level: 80,
      guild: rosterGuild
    }));
    blizzardGateway.getGuildRoster = async () => roster;

    await handlerFor(repositories, gateway, { blizzardGateway }).execute(
      run.id,
      delivery()
    );

    const sweptKeys = getCharacter.mock.calls
      .map(([key]) => key?.name ?? "")
      .filter((name) => name.startsWith("member"));
    expect(sweptKeys).toEqual([]);
  });

  it("says what started the run, on its record (#881)", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const claim = repositories.runs.claim.bind(repositories.runs);
    repositories.runs.claim = async (id, attempt) => {
      const claimed = await claim(id, attempt);
      return claimed && { ...claimed, startedFrom: "sweep" };
    };
    const events: Record<string, unknown>[] = [];

    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((event) => events.push(event))
    }).execute(run.id, delivery());

    expect(events).toEqual([
      expect.objectContaining({ event: "discovery_run", startedFrom: "sweep" })
    ]);
  });

  it("emits one allowlisted operational record per completed discovery", async () => {
    // Break caught: a production discovery could succeed or fail with nothing
    // operable in the logs, or could log private lookup values while becoming visible.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const events: Record<string, unknown>[] = [];

    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((event) => events.push(event)),
      monotonic: () => 0
    }).execute(run.id, delivery(2));

    expect(events).toEqual([
      {
        event: "discovery_run",
        runId: run.id,
        region: "eu",
        realm: "silvermoon",
        name: "root",
        startedFrom: null,
        attempt: 2,
        outcome: "snapshot",
        state: "complete",
        limitationCode: null,
        characterCount: 3,
        guildReadsDropped: 0,
        durationMs: 0,
        correlationId: null,
        queueWaitMs: null,
        fingerprintQueueWaitMs: null,
        fingerprintReservedRequests: 0,
        fingerprintUsedRequests: 0,
        fingerprintChargedRequests: 0,
        fingerprintDurationMs: 0,
        fingerprintSetupMs: null,
        fingerprintSetupRequests: null,
        fingerprintSweepMs: null,
        fingerprintReservationId: null,
        fingerprintContinuation: false,
        fingerprintCycleIndex: 1,
        fingerprintHistoricalGuilds: null,
        fingerprintEligibleCandidates: null,
        fingerprintRemainingCandidates: null,
        dbMs: 0,
        dbCallMs: 0,
        // A redelivery resets the guild-read count an earlier attempt stored.
        dbCalls: 9,
        dbMaxCallMs: 0,
        // Every call measures 0ms under this clock, so the first one to be
        // timed is the one that set the maximum.
        dbMaxCallName: "runs.claim",
        raiderIoMs: 0,
        // Two calls walk the relationships; the rest read each claimed
        // character's guild, which the profile payload does not carry. The
        // root's own payload already answered its guild, so it is not re-read.
        raiderIoCallMs: 0,
        raiderIoCalls: 4,
        raiderIoMaxCallMs: 0,
        // The first Raider.IO call reaches the 0ms maximum, as for db above.
        raiderIoMaxCallName: "getCharacter"
      }
    ]);
  });

  it("stores and logs the guild reads a discovery lost upstream", async () => {
    // Break caught: a guild read that still failed after its retry left the
    // immutable snapshot without a guild and no trace anywhere (run ed908d81).
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const recordGuildReadsDropped = vi.spyOn(
      repositories.runs,
      "recordGuildReadsDropped"
    );
    const gateway = new MutableGateway();
    const read = gateway.getCharacter.bind(gateway);
    gateway.getCharacter = async (key, signal) =>
      key?.name === secondKey.name
        ? Promise.reject(
            Object.assign(new Error("raiderio_forbidden"), {
              kind: "forbidden"
            })
          )
        : read(key, signal);
    const events: Record<string, unknown>[] = [];

    await handlerFor(repositories, gateway, {
      logger: recordingLogger((event) => events.push(event))
    }).execute(run.id, delivery());

    expect(recordGuildReadsDropped).toHaveBeenCalledExactlyOnceWith(run.id, 1);
    expect(events).toEqual([
      expect.objectContaining({
        event: "discovery_run",
        outcome: "snapshot",
        state: "complete",
        characterCount: 3,
        guildReadsDropped: 1
      })
    ]);
  });

  it("skips the guild-read write when a first delivery lost nothing", async () => {
    // The column defaults to 0, so writing 0 on a first attempt is a wasted
    // database call on every run.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const recordGuildReadsDropped = vi.spyOn(
      repositories.runs,
      "recordGuildReadsDropped"
    );
    const events: Record<string, unknown>[] = [];

    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((event) => events.push(event))
    }).execute(run.id, delivery());

    expect(recordGuildReadsDropped).not.toHaveBeenCalled();
    expect(events).toEqual([
      expect.objectContaining({ outcome: "snapshot", guildReadsDropped: 0 })
    ]);
  });

  it.each(["getCharacter", "getClaimedCharacters", "resolveProfileGuess"])(
    "names %s as the slowest Raider.IO call by operation, never by argument",
    async (slowOperation) => {
      // Break caught: every Raider.IO call was timed under one unnamed bucket,
      // so a discovery_run's raiderIoMaxCallMs could only be attributed by
      // replaying the run. The label must be the operation alone: an owner id,
      // a profile guess or a character key reaching it would put request data
      // in the logs.
      const ownerMarker = "OWNER_MARKER_c81e2f";
      const guessMarker = "GUESS_MARKER_5d93ab";
      const repositories = createMemoryRepositories();
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      const records: Array<Record<string, unknown>> = [];
      // Only the first call of the slow operation is slow. The clock is shared,
      // so advancing it on every such call would charge a guild read's latency
      // to every other guild read in flight with it; for getCharacter the
      // first call is the root read, which runs before any guild read starts.
      let tick = 0;
      let slowCallMade = false;
      const slowWhen = async <T>(operation: string, result: T): Promise<T> => {
        if (operation === slowOperation && !slowCallMade) {
          slowCallMade = true;
          tick += 1_000;
        }
        return result;
      };
      // Discovery resolves a profile guess only for a character with no
      // public owner, so the root is ownerless in that case alone.
      const isRoot = (key: CharacterKey) => key.name === rootKey.name;
      const rootOwner =
        slowOperation === "resolveProfileGuess" ? null : ownerMarker;
      // The root names its guild so discovery reads only the alt's: guild
      // reads run concurrently, and two overlapping slow reads would each time
      // the other's delay as well.
      const gateway: RaiderIoGateway = {
        getCharacter: (key) =>
          slowWhen("getCharacter", {
            ...character(key),
            ownerId: isRoot(key) ? rootOwner : null,
            profileGuess: isRoot(key) ? guessMarker : null,
            guild: isRoot(key) ? rosterGuild : null
          }),
        getClaimedCharacters: () =>
          slowWhen("getClaimedCharacters", {
            characters: [character(secondKey)]
          }),
        resolveProfileGuess: () => slowWhen("resolveProfileGuess", null)
      };

      await handlerFor(repositories, gateway, {
        logger: recordingLogger((record) => records.push(record)),
        monotonic: () => tick
      }).execute(run.id, delivery());

      const label = records[0]?.raiderIoMaxCallName;
      expect(label).toBe(slowOperation);
      for (const argument of [
        ownerMarker,
        guessMarker,
        rootKey.name,
        secondKey.name
      ]) {
        expect(label).not.toContain(argument);
      }
      expect(records[0]?.raiderIoMaxCallMs).toBe(1_000);
    }
  );

  it("keeps provider and database buckets disjoint within the run duration", async () => {
    // Break caught: timing the orchestrating domain function instead of the
    // gateway counted every suppression check and fingerprint write inside the
    // provider buckets as well as in dbMs, so raiderIoMs + blizzardMs + dbMs
    // could exceed durationMs and an operator comparing a discovery_run with an
    // http_request record -- where the same field names are disjoint -- was
    // misled about which subsystem dominated the run.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const records: Array<Record<string, unknown>> = [];
    // Every clock read advances, so any nested region would be double counted
    // and break the inequality rather than silently reading as zero.
    let tick = 0;
    // An admitted sweep is the demanding case: it runs Blizzard calls and, via
    // the fingerprint budget callback, a database write inside one of them.
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted" as const,
      reservationId: "reservation-disjoint",
      requestCap: 300
    });
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = [
      {
        key: fingerprintKey,
        displayName: "Fingerprint Match",
        className: "Priest",
        level: 80,
        guild: null
      }
    ];
    const fingerprint = achievementFingerprint();
    blizzardGateway.fingerprints.set(keyId(rootKey), fingerprint);
    blizzardGateway.fingerprints.set(keyId(fingerprintKey), fingerprint);
    // The two database calls the domain functions make from inside the provider
    // phases dominate the clock, so counting either of them in a provider
    // bucket as well as in dbMs pushes the sum past durationMs.
    repositories.suppressions.listActive = async () => {
      tick += 1_000;
      return [];
    };
    repositories.fingerprintSweeps.recordRequest = async () => {
      tick += 1_000;
    };

    await handlerFor(repositories, new MutableGateway(), {
      blizzardGateway,
      logger: recordingLogger((record) => records.push(record)),
      monotonic: () => tick++
    }).execute(run.id, delivery());

    const record = records[0]!;
    const value = (field: string) => (record[field] as number | undefined) ?? 0;

    expect(record.outcome).toBe("snapshot");
    expect(value("raiderIoCalls")).toBeGreaterThan(0);
    expect(value("blizzardCalls")).toBeGreaterThan(0);
    expect(value("dbCalls")).toBeGreaterThan(0);
    expect(value("durationMs")).toBeGreaterThan(0);
    expect(
      value("raiderIoMs") + value("blizzardMs") + value("dbMs")
    ).toBeLessThanOrEqual(value("durationMs"));
  });

  it("keeps the buckets within the run duration when sweep reads overlap", async () => {
    // Break caught: with concurrent candidate reads, summing each call's own
    // time counted the same wall time once per overlapping read, so blizzardMs
    // (and dbMs, from the budget writes inside them) ran to several times the
    // sweep's duration; and time queued in the client's request limiter read
    // as Blizzard latency.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const records: Array<Record<string, unknown>> = [];
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted" as const,
      reservationId: "reservation-overlap",
      requestCap: 300
    });
    repositories.fingerprintSweeps.recordRequest = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const fingerprint = achievementFingerprint();
    const members = Array.from({ length: 18 }, (_unused, index) => ({
      region: "eu" as const,
      realm: "silvermoon",
      name: `member${String.fromCharCode(97 + index)}`
    }));
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = members.map(candidate);
    blizzardGateway.fingerprints.set(keyId(rootKey), fingerprint);
    let inFlight = 0;
    let peak = 0;
    // Typed as the interface, which passes the limiter's slot wait.
    const limitedGateway: BlizzardGateway = blizzardGateway;
    limitedGateway.getAchievementFingerprint = async (
      key,
      _signal,
      onProfileRequest,
      waitForSlot,
      onRead
    ) => {
      await onProfileRequest?.();
      // Stands in for the client's limiter: a queue wait, then the request.
      await waitForSlot!(
        () => new Promise((resolve) => setTimeout(resolve, 20))
      );
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      onRead!.sent();
      await new Promise((resolve) => setTimeout(resolve, 70));
      onRead!.received();
      await new Promise((resolve) => setTimeout(resolve, 20));
      onRead!.parsing();
      onRead!.queued(inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      onRead!.settled();
      inFlight -= 1;
      return blizzardGateway.fingerprints.get(keyId(key)) ?? fingerprint;
    };

    vi.useFakeTimers({ now: 0 });
    try {
      const execution = handlerFor(repositories, new MutableGateway(), {
        blizzardGateway,
        fingerprint: {
          requestCap: 300,
          hourlyBudget: 28_800,
          cadenceMs: 7 * 24 * 60 * 60 * 1_000,
          minimumCommon: 200,
          minimumIdenticalPercent: 20,
          readConcurrency: 6
        },
        logger: recordingLogger((record) => records.push(record)),
        monotonic: () => Date.now()
      }).execute(run.id, delivery());
      await vi.advanceTimersByTimeAsync(10_000);
      await execution;
    } finally {
      vi.useRealTimers();
    }

    const record = records[0]!;
    const value = (field: string) => (record[field] as number | undefined) ?? 0;

    expect(peak).toBe(6);
    // The roster, the root and every member.
    expect(value("blizzardCalls")).toBe(members.length + 2);
    // The reads really did overlap: their own times add up to far more than
    // the wall time they were charged.
    expect(value("blizzardCallMs")).toBeGreaterThan(value("durationMs") * 2);
    expect(
      value("raiderIoMs") + value("blizzardMs") + value("dbMs")
    ).toBeLessThanOrEqual(value("durationMs"));
    // Queueing is reported, and not as latency: each read's own time is its
    // 100 ms request, not its 20 ms wait on top. The root reads the same way.
    expect(value("blizzardLimiterWaitMs")).toBe(20 * (members.length + 1));
    expect(value("blizzardCallMs")).toBe(100 * (members.length + 1));
    // The parts of the fingerprint reads add up to it: the roster took no
    // time here, and neither the wait nor the budget writes are in them (#718).
    const reads = members.length + 1;
    expect(record).toMatchObject({
      blizzardFingerprintRequests: reads,
      blizzardFingerprintResponseMs: 70 * reads,
      blizzardFingerprintBodyMs: 20 * reads,
      blizzardFingerprintParses: reads,
      blizzardFingerprintParseMs: 10 * reads,
      blizzardFingerprintMaxPendingParses: 6
    });
    // Setup is two 5 ms budget writes, then the root's wait and request.
    expect(value("fingerprintSetupMs")).toBe(2 * 5 + 20 + 100);
    // The fast end is the call's own time too: the roster, which the fake
    // answers at once and successfully, is the only call under 100 ms. Its shared split would
    // have made every overlapping read look fast.
    expect(record).toMatchObject({
      blizzardMinCallMs: 0,
      blizzardFastCalls: 1,
      blizzardFastCallThresholdMs: 100
    });
  });

  it("records a failure outcome without upstream detail", async () => {
    // Break caught: a permanent failure could log the upstream body, an owner id, or
    // a guess string while explaining itself.
    const marker = "UNIQUE_UPSTREAM_MARKER_a4f7c2";
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error(marker), { kind: "not_found" });
    const events: Record<string, unknown>[] = [];

    await handlerFor(repositories, gateway, {
      logger: recordingLogger((event) => events.push(event)),
      monotonic: () => 0
    }).execute(run.id, delivery());

    expect(events).toEqual([
      {
        event: "discovery_run",
        runId: run.id,
        region: "eu",
        realm: "silvermoon",
        name: "root",
        startedFrom: null,
        attempt: 1,
        outcome: "character_not_found",
        state: null,
        limitationCode: null,
        characterCount: 0,
        guildReadsDropped: 0,
        durationMs: 0,
        correlationId: null,
        queueWaitMs: null,
        fingerprintQueueWaitMs: null,
        fingerprintReservedRequests: 0,
        fingerprintUsedRequests: 0,
        fingerprintChargedRequests: 0,
        fingerprintDurationMs: 0,
        fingerprintSetupMs: null,
        fingerprintSetupRequests: null,
        fingerprintSweepMs: null,
        fingerprintReservationId: null,
        fingerprintContinuation: false,
        fingerprintCycleIndex: 1,
        fingerprintHistoricalGuilds: null,
        fingerprintEligibleCandidates: null,
        fingerprintRemainingCandidates: null,
        dbMs: 0,
        dbCallMs: 0,
        dbCalls: 5,
        dbMaxCallMs: 0,
        // Every call measures 0ms under this clock, so the first one to be
        // timed is the one that set the maximum.
        dbMaxCallName: "runs.claim",
        raiderIoMs: 0,
        raiderIoCallMs: 0,
        raiderIoCalls: 1,
        raiderIoMaxCallMs: 0,
        raiderIoMaxCallName: "getCharacter"
      }
    ]);
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  it("records correlation id, exact queue wait, and provider totals", async () => {
    // Break caught: a job's correlation id and its time spent waiting in the
    // queue could go unattributed even though the queue payload carries them,
    // and Raider.IO/db time could go unattributed even though the record
    // carries a bucket for each.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const records: Array<Record<string, unknown>> = [];
    const enqueuedAt = new Date("2026-08-05T07:59:59.000Z");
    const startedAt = new Date("2026-08-05T08:00:00.000Z");

    const handler = createDiscoveryJobHandler({
      repositories,
      gateway: new MutableGateway(),
      requestCap: 12,
      now: () => startedAt,
      monotonic: () => 0,
      logger: recordingLogger((record) => records.push(record))
    });

    await handler.execute(run.id, {
      attempt: 1,
      maxAttempts: 3,
      signal: new AbortController().signal,
      correlationId: "c1",
      enqueuedAt: enqueuedAt.toISOString()
    });

    expect(records[0]).toMatchObject({
      event: "discovery_run",
      correlationId: "c1",
      queueWaitMs: 1_000,
      raiderIoCalls: 4,
      raiderIoMs: expect.any(Number),
      raiderIoMaxCallMs: expect.any(Number),
      dbCalls: expect.any(Number),
      dbMs: expect.any(Number)
    });
  });

  it("records the delivery's CPU, loop use and overlapping jobs", async () => {
    // Break caught: no record said whether a sweep was CPU-bound, and
    // process-wide figures read as the run's own when another job ran
    // alongside it (#878).
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const records: Array<Record<string, unknown>> = [];
    const usage = vi.fn(() => ({
      cpuUserMs: 640,
      cpuSystemMs: 32,
      eventLoopUtilization: 0.75,
      eventLoopActiveMs: 900,
      eventLoopDelayMaxMs: 41,
      parserEventLoopActiveMs: 1_200,
      parserEventLoopUtilization: 0.3,
      overlapping: 2
    }));

    const handler = createDiscoveryJobHandler({
      repositories,
      gateway: new MutableGateway(),
      requestCap: 12,
      logger: recordingLogger((record) => records.push(record))
    });

    await handler.execute(run.id, { ...delivery(), usage });

    expect(records[0]).toMatchObject({
      event: "discovery_run",
      cpuUserMs: 640,
      cpuSystemMs: 32,
      eventLoopUtilization: 0.75,
      eventLoopActiveMs: 900,
      eventLoopDelayMaxMs: 41,
      parserEventLoopActiveMs: 1_200,
      parserEventLoopUtilization: 0.3,
      overlappingJobs: 2
    });
    expect(records[0]).not.toHaveProperty("overlapping");
    // Read as the record is written, so the window covers the whole delivery.
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it("leaves the usage fields off a delivery with no window", async () => {
    // A resumed run is executed outside a tracked job; zeros there would
    // read as a free delivery rather than an unmeasured one.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const records: Array<Record<string, unknown>> = [];
    const handler = createDiscoveryJobHandler({
      repositories,
      gateway: new MutableGateway(),
      requestCap: 12,
      logger: recordingLogger((record) => records.push(record))
    });

    await handler.execute(run.id, delivery());

    expect(records[0]).not.toHaveProperty("cpuUserMs");
    expect(records[0]).not.toHaveProperty("overlappingJobs");
  });

  it("reports a null queue wait for a job with no enqueue time", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const records: Array<Record<string, unknown>> = [];

    const handler = createDiscoveryJobHandler({
      repositories,
      gateway: new MutableGateway(),
      requestCap: 12,
      logger: recordingLogger((record) => records.push(record))
    });

    await handler.execute(run.id, delivery());

    expect(records[0]).toMatchObject({ queueWaitMs: null });
  });

  it("atomically persists a trustworthy snapshot and completes the run", async () => {
    // Break caught: a successful discovery could publish status without membership.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");

    await handlerFor(repositories, new MutableGateway()).execute(run.id);

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "complete"
    });
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({ characterCount: 3 });
  });

  it("keeps the old snapshot when the gateway becomes unavailable", async () => {
    // Break caught: a transient refresh could replace trustworthy data with emptiness.
    const repositories = createMemoryRepositories();
    const firstRun = await repositories.runs.createOrReuse(
      rootKey,
      "anonymous"
    );
    await handlerFor(repositories, new MutableGateway()).execute(firstRun.id);
    const old = await repositories.snapshots.getCurrent(rootKey);
    const refreshRun = await repositories.runs.createOrReuse(
      rootKey,
      "anonymous"
    );
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient",
      retryAfterMs: 30_000
    });

    await expect(
      handlerFor(repositories, gateway).execute(refreshRun.id)
    ).rejects.toMatchObject({ retryable: true });

    await expect(repositories.runs.find(refreshRun.id)).resolves.toMatchObject({
      status: "retrying",
      attempt: 1,
      nextRetryAt: new Date("2026-08-05T08:00:30.000Z")
    });
    expect((await repositories.snapshots.getCurrent(rootKey))?.id).toBe(
      old?.id
    );
  });

  it("negative-caches definitive absence without creating a snapshot", async () => {
    // Break caught: confirmed absence could be retried or stored as an empty snapshot.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("missing"), {
      kind: "not_found"
    });

    await handlerFor(repositories, gateway).execute(run.id);

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "character_not_found"
    });
    await expect(
      repositories.negativeCache.find(
        rootKey,
        new Date("2026-08-05T08:00:00.000Z")
      )
    ).resolves.toMatchObject({
      expiresAt: new Date("2026-08-05T08:05:00.000Z")
    });
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toBeNull();
  });

  it("ends the fifth transient attempt with a stable public failure", async () => {
    // Break caught: application state could remain retrying after pg-boss exhausts retries.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await repositories.runs.markRetrying(
      run.id,
      4,
      new Date("2026-08-05T07:59:00.000Z")
    );
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient"
    });

    await expect(
      handlerFor(repositories, gateway).execute(run.id)
    ).resolves.toBeUndefined();

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "upstream_unavailable"
    });
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toBeNull();
  });

  it("caps upstream Retry-After at the thirty-minute retry ceiling", async () => {
    // Break caught: an untrusted upstream delay could defer a job indefinitely.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient",
      retryAfterMs: 7_200_000
    });

    await expect(
      handlerFor(repositories, gateway).execute(run.id)
    ).rejects.toMatchObject({ retryable: true });

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      nextRetryAt: new Date("2026-08-05T08:30:00.000Z")
    });
  });

  it("fails rather than retrying beyond the thirty-minute run lifetime", async () => {
    // Break caught: per-attempt expiration could let an old run retry indefinitely.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    run.createdAt = new Date("2026-08-05T07:30:00.000Z");
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient"
    });

    await expect(
      handlerFor(repositories, gateway).execute(run.id)
    ).resolves.toBeUndefined();

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "upstream_unavailable",
      nextRetryAt: null
    });
  });

  it("lets only one duplicate delivery perform discovery", async () => {
    // Break caught: duplicate same-attempt workers could both call the gateway.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    let calls = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const base = new MutableGateway();
    const gateway: RaiderIoGateway = {
      async getCharacter(key) {
        calls += 1;
        started();
        await blocked;
        return base.getCharacter(key);
      },
      getClaimedCharacters: (owner) => base.getClaimedCharacters(owner),
      resolveProfileGuess: (value) => base.resolveProfileGuess(value)
    };
    const handler = handlerFor(repositories, gateway);

    const first = handler.execute(run.id, delivery());
    await firstStarted;
    const duplicate = handler.execute(run.id, delivery());
    await new Promise((resolve) => setImmediate(resolve));

    expect(calls).toBe(1);
    await expect(duplicate).resolves.toBeUndefined();
    release();
    await first;
    await expect(repositories.negativeCache.find(rootKey)).resolves.toBeNull();
  });

  it("reconciles an unexpected persistence error to retrying", async () => {
    // Break caught: snapshot failure could leave a non-final run stuck in running.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.snapshots.create = async () => {
      throw new Error("controlled_snapshot_failure");
    };

    await expect(
      handlerFor(repositories, new MutableGateway()).execute(
        run.id,
        delivery(1)
      )
    ).rejects.toMatchObject({ retryable: true });

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "retrying",
      attempt: 1
    });
  });

  it("fails when less than one durable retry second remains", async () => {
    // Break caught: pg-boss would round a sub-second retry beyond the deadline.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    run.createdAt = new Date("2026-08-05T07:30:00.000Z");
    repositories.snapshots.create = async () => {
      throw new Error("controlled_snapshot_failure");
    };

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        now: () => new Date("2026-08-05T07:59:59.001Z")
      }).execute(run.id, delivery(1))
    ).rejects.toThrow("controlled_snapshot_failure");

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "search_failed",
      nextRetryAt: null
    });
  });

  it("allows a one-second durable retry at the lifetime boundary", async () => {
    // Break caught: the whole-second boundary could terminate one retry too early.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    run.createdAt = new Date("2026-08-05T07:30:00.000Z");
    repositories.snapshots.create = async () => {
      throw new Error("controlled_snapshot_failure");
    };

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        now: () => new Date("2026-08-05T07:59:59.000Z")
      }).execute(run.id, delivery(1))
    ).rejects.toMatchObject({ retryable: true, retryAfterMs: 1_000 });

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "retrying",
      nextRetryAt: new Date("2026-08-05T08:00:00.000Z")
    });
  });

  it("enforces the durable-delay contract with 1,500 milliseconds remaining", async () => {
    // Break caught: capping in milliseconds could let pg-boss round past the deadline.
    const retryableRepositories = createMemoryRepositories();
    const retryableRun = await retryableRepositories.runs.createOrReuse(
      rootKey,
      "anonymous"
    );
    retryableRun.createdAt = new Date("2026-08-05T07:30:00.000Z");
    const oneSecondGateway = new MutableGateway();
    oneSecondGateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient",
      retryAfterMs: 1_000
    });

    await expect(
      handlerFor(retryableRepositories, oneSecondGateway, {
        now: () => new Date("2026-08-05T07:59:58.500Z")
      }).execute(retryableRun.id, delivery(1))
    ).rejects.toMatchObject({ retryable: true, retryAfterMs: 1_000 });
    await expect(
      retryableRepositories.runs.find(retryableRun.id)
    ).resolves.toMatchObject({
      status: "retrying",
      nextRetryAt: new Date("2026-08-05T07:59:59.500Z")
    });

    const terminalRepositories = createMemoryRepositories();
    const terminalRun = await terminalRepositories.runs.createOrReuse(
      rootKey,
      "anonymous"
    );
    terminalRun.createdAt = new Date("2026-08-05T07:30:00.000Z");
    const twoSecondGateway = new MutableGateway();
    twoSecondGateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient",
      retryAfterMs: 2_000
    });

    await expect(
      handlerFor(terminalRepositories, twoSecondGateway, {
        now: () => new Date("2026-08-05T07:59:58.500Z")
      }).execute(terminalRun.id, delivery(1))
    ).resolves.toBeUndefined();
    await expect(
      terminalRepositories.runs.find(terminalRun.id)
    ).resolves.toMatchObject({
      status: "failed",
      errorCode: "upstream_unavailable",
      nextRetryAt: null
    });
  });

  it("rejects a rounded multi-second delay that exceeds fractional lifetime", async () => {
    // Break caught: a 2,001 ms request could be capped to 2,500 ms then persisted as 3 seconds.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    run.createdAt = new Date("2026-08-05T07:30:00.000Z");
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient",
      retryAfterMs: 2_001
    });

    await expect(
      handlerFor(repositories, gateway, {
        now: () => new Date("2026-08-05T07:59:57.500Z")
      }).execute(run.id, delivery(1))
    ).resolves.toBeUndefined();

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "upstream_unavailable",
      nextRetryAt: null
    });
  });

  it("fails an unexpected error when reconciliation reaches the lifetime deadline", async () => {
    // Break caught: an error crossing the lifetime boundary could still retry.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    run.createdAt = new Date("2026-08-05T07:30:00.000Z");
    repositories.snapshots.create = async () => {
      throw new Error("controlled_snapshot_failure");
    };
    const times = [
      new Date("2026-08-05T07:59:59.900Z"),
      new Date("2026-08-05T07:59:59.950Z"),
      new Date("2026-08-05T08:00:00.001Z")
    ];

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        now: () => times.shift() ?? new Date("2026-08-05T08:00:00.001Z")
      }).execute(run.id, delivery(1))
    ).rejects.toThrow("controlled_snapshot_failure");

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "search_failed",
      nextRetryAt: null
    });
  });

  it("reconciles an unexpected final-delivery error to failed", async () => {
    // Break caught: fifth-delivery persistence failure could leave an active run forever.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.snapshots.create = async () => {
      throw new Error("controlled_snapshot_failure");
    };

    await expect(
      handlerFor(repositories, new MutableGateway()).execute(
        run.id,
        delivery(5)
      )
    ).rejects.toThrow("controlled_snapshot_failure");

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      attempt: 5,
      errorCode: "search_failed"
    });
  });

  it("names an unexpected error on the run record, at warn, never its message (#869, #870)", async () => {
    // Break caught: the unexpected_error path logged the outcome and nothing
    // else, at info, so the cause survived only in pg-boss's job output.
    const logs = async (thrown: Error) => {
      const repositories = createMemoryRepositories();
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      repositories.snapshots.create = async () => {
        throw thrown;
      };
      const events: Record<string, unknown>[] = [];
      await handlerFor(repositories, new MutableGateway(), {
        logger: recordingLogger((event) => events.push(event))
      })
        .execute(run.id, delivery(5))
        .catch(() => undefined);
      return events.filter((event) => event.event === "discovery_run");
    };

    const coded = await logs(new Error("discovery_run_not_found"));
    expect(coded).toEqual([
      expect.objectContaining({
        outcome: "search_failed",
        errorName: "Error",
        errorCode: "discovery_run_not_found"
      })
    ]);
    expect(coded.map(levelOf)).toEqual(["warn"]);

    const leaky = await logs(
      new TypeError("Fakename#1234 https://raider.io/characters/eu/x/y")
    );
    expect(leaky).toEqual([
      expect.objectContaining({ errorName: "TypeError", errorCode: null })
    ]);
    expect(JSON.stringify(leaky)).not.toMatch(/Fakename|raider\.io/);
  });

  it("writes a routine discovery run at info, with no error fields", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const events: Record<string, unknown>[] = [];
    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((event) => events.push(event))
    }).execute(run.id, delivery());
    const runs = events.filter((event) => event.event === "discovery_run");
    expect(runs.map(levelOf)).toEqual(["info"]);
    expect(runs[0]).not.toHaveProperty("errorName");
  });

  it("does not persist any outcome after delivery cancellation", async () => {
    // Break caught: an aborted gateway call could still publish or negative-cache.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const controller = new AbortController();
    const base = new MutableGateway();
    const gateway: RaiderIoGateway = {
      async getCharacter(key, signal) {
        expect(signal).toBe(controller.signal);
        controller.abort(new DOMException("drain timeout", "AbortError"));
        return base.getCharacter(key);
      },
      getClaimedCharacters: (owner, signal) =>
        base.getClaimedCharacters(owner, signal),
      resolveProfileGuess: (value, signal) =>
        base.resolveProfileGuess(value, signal)
    };

    await expect(
      handlerFor(repositories, gateway).execute(run.id, {
        ...delivery(),
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: "AbortError" });

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "running",
      attempt: 1,
      snapshotId: null,
      errorCode: null
    });
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toBeNull();
    await expect(repositories.negativeCache.find(rootKey)).resolves.toBeNull();
  });

  it("rechecks the lifetime deadline after discovery before publication", async () => {
    // Break caught: a slow successful discovery could publish after the 30-minute bound.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    run.createdAt = new Date("2026-08-05T07:30:00.000Z");
    const times = [
      new Date("2026-08-05T07:59:59.000Z"),
      new Date("2026-08-05T08:00:01.000Z")
    ];

    await handlerFor(repositories, new MutableGateway(), {
      now: () => times.shift() ?? new Date("2026-08-05T08:00:01.000Z")
    }).execute(run.id, delivery());

    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      errorCode: "upstream_unavailable",
      snapshotId: null
    });
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toBeNull();
  });

  it("recovers a one-shot retry-state persistence failure", async () => {
    // Break caught: a recoverable markRetrying error could strand a running run.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const persistRetry = repositories.runs.markRetrying;
    let writes = 0;
    repositories.runs.markRetrying = async (...arguments_) => {
      writes += 1;
      if (writes === 1) throw new Error("controlled_retry_write_failure");
      return persistRetry(...arguments_);
    };
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient"
    });

    await expect(
      handlerFor(repositories, gateway).execute(run.id, delivery(1))
    ).rejects.toMatchObject({ retryable: true });

    expect(writes).toBe(2);
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "retrying",
      attempt: 1
    });
  });

  it("recovers a one-shot final failure-state persistence error", async () => {
    // Break caught: the final delivery could exhaust pg-boss with the run still active.
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const persistFailure = repositories.runs.fail;
    let writes = 0;
    repositories.runs.fail = async (...arguments_) => {
      writes += 1;
      if (writes === 1) throw new Error("controlled_failure_write_failure");
      return persistFailure(...arguments_);
    };
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("unavailable"), {
      kind: "transient"
    });

    await expect(
      handlerFor(repositories, gateway).execute(run.id, delivery(5))
    ).rejects.toThrow("controlled_failure_write_failure");

    expect(writes).toBe(2);
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "failed",
      attempt: 5,
      errorCode: "search_failed"
    });
  });

  describe("a new root's shorter first cycle (#796)", () => {
    const roster = rosterOf(700);
    const matching = [5, 40, 60, 200, 320, 699].map(
      (index) => roster[index]!.key
    );
    const withGuilds = (count: number) =>
      ({
        kills: Array.from({ length: count }, (_unused, index) => ({
          guild: { name: `Guild ${index}`, region: "eu", realm: "draenor" }
        }))
      }) as never;

    async function seal(harness: ReturnType<typeof handlerHarness>) {
      const published: { members: number; limitation: string | null }[] = [];
      const note = () =>
        published.push({
          members: harness.snapshotCharacterKeys().length,
          limitation: harness.snapshotLimitationCode()
        });
      await harness.handler.execute(harness.runId);
      note();
      while (
        await harness.repositories.fingerprintSweeps.getResumeState(rootKey)
      ) {
        await harness.handler.execute(
          harness.runId,
          undefined,
          continuation(harness)
        );
        note();
      }
      return published;
    }

    it("seals the membership a full first cycle would have", async () => {
      const short = handlerHarness({
        roster,
        matching,
        firstCycleRequestCap: 50
      });
      const full = handlerHarness({
        roster,
        matching,
        firstCycleRequestCap: 300
      });

      const published = await seal(short);
      await seal(full);

      expect(short.requestedCaps).toEqual([50, 300, 300, 300]);
      expect(full.requestedCaps).toEqual([300, 300, 300]);
      expect(short.snapshotCharacterKeys()).toEqual(
        full.snapshotCharacterKeys()
      );
      expect(short.snapshotLimitationCode()).toBe(
        full.snapshotLimitationCode()
      );
      expect(short.snapshotCharacterKeys()).toEqual(
        expect.arrayContaining(matching)
      );
      // One snapshot, marked unfinished until it seals, that only ever grows.
      expect(short.snapshots.created).toHaveLength(1);
      expect(published.map((cycle) => cycle.limitation)).toEqual([
        "fingerprint_sweep_capped",
        "fingerprint_sweep_capped",
        "fingerprint_sweep_capped",
        null
      ]);
      const sizes = published.map((cycle) => cycle.members);
      expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
      expect(sizes[0]).toBeLessThan(sizes.at(-1)!);
    });

    it("asks for the full cap when the root is already published", async () => {
      // Break caught: a refresh replaces the snapshot on show, so a short first
      // cycle would drop members the last sweep had found.
      const harness = handlerHarness({
        roster,
        matching,
        firstCycleRequestCap: 50
      });
      await seal(harness);
      const getCompleted = vi.spyOn(
        harness.repositories.evidence,
        "getCompleted"
      );
      const refresh = await harness.repositories.runs.createOrReuse(
        rootKey,
        "anonymous"
      );
      harness.requestedCaps.length = 0;
      harness.admission = { kind: "not_due" };

      await harness.handler.execute(refresh.id);

      expect(harness.requestedCaps).toEqual([300]);
      // Nor does a refresh nobody admits load evidence it did not before.
      expect(getCompleted).not.toHaveBeenCalled();
    });

    it("does not run a delivery repeated after the first cycle published", async () => {
      const harness = handlerHarness({ roster, firstCycleRequestCap: 50 });
      await harness.handler.execute(harness.runId);

      await harness.handler.execute(harness.runId, delivery(2));

      expect(harness.requestedCaps).toEqual([50]);
      expect(harness.snapshots.created).toHaveLength(1);
    });

    it("keeps the short cap when a failed first cycle is retried", async () => {
      const harness = handlerHarness({ roster, firstCycleRequestCap: 50 });
      const read = vi
        .spyOn(harness.blizzardGateway, "getGuildRoster")
        .mockRejectedValue(new Error("controlled_failure"));
      await expect(
        harness.handler.execute(harness.runId, delivery())
      ).rejects.toMatchObject({ retryable: true });
      read.mockRestore();

      await harness.handler.execute(harness.runId, delivery(2));

      expect(harness.requestedCaps).toEqual([50, 50]);
      expect(harness.snapshots.created).toHaveLength(1);
    });

    it.each([
      [5, 50],
      [6, 300]
    ])(
      "with %i former guilds, asks for a cap of %i",
      async (guilds, expected) => {
        const harness = handlerHarness({ roster, firstCycleRequestCap: 50 });
        harness.repositories.evidence.getCompleted = async (key) =>
          keyId(key) === keyId(rootKey) ? withGuilds(guilds) : null;

        await harness.handler.execute(harness.runId);

        expect(harness.requestedCaps).toEqual([expected]);
        // Either way the chain has a cursor, so its tail is not lost.
        await expect(
          harness.repositories.fingerprintSweeps.getResumeState(rootKey)
        ).resolves.not.toBeNull();
      }
    );

    it("defers a refused admission as before, publishing nothing", async () => {
      const harness = handlerHarness({ roster, firstCycleRequestCap: 50 });
      harness.admission = {
        kind: "waiting",
        retryAt: new Date("2026-08-05T09:00:00.000Z")
      };

      await harness.handler.execute(harness.runId, delivery());

      expect(harness.lastOutcome()).toBe("fingerprint_admission_waiting");
      expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
      expect(harness.snapshots.created).toHaveLength(0);
      await expect(
        harness.repositories.runs.find(harness.runId)
      ).resolves.toMatchObject({ status: "queued" });
    });
  });

  it("re-enqueues a capped sweep as a continuation", async () => {
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });

    await harness.handler.execute(harness.runId);

    expect(harness.snapshots.created).toHaveLength(1);
    expect(harness.snapshots.created[0]!.limitationCode).toBe(
      "fingerprint_sweep_capped"
    );
    expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(harness.rootKey)
    ).resolves.not.toBeNull();
  });

  it("retains a waiting admission while a capped cursor is live", async () => {
    // Break caught: the cap publication finished its only admission, so the
    // queued follow-up settled without ever dispatching this continuation.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    const publish = vi.spyOn(
      harness.repositories.snapshots,
      "createAndFinishFingerprintSweep"
    );

    await harness.handler.execute(harness.runId);

    expect(publish).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        continuationAdmission: expect.objectContaining({
          requestCap: 300
        })
      }),
      expect.any(Object),
      expect.any(Object)
    );
  });

  it("does not replace a live capped snapshot after a cadence-gated refresh", async () => {
    // Break caught: a fresh Raider.IO-only run was allowed to publish after its
    // fingerprint admission was cadence-gated, shrinking the live cursor's
    // membership before its continuation could amend it.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const live = await harness.repositories.fingerprintSweeps.getResumeState(
      harness.rootKey
    );
    if (!live) throw new Error("expected_live_cursor");
    const fresh = await harness.repositories.runs.createOrReuse(
      harness.rootKey,
      "anonymous"
    );
    harness.admission = { kind: "not_due" };

    await harness.handler.execute(fresh.id);

    expect(harness.snapshots.created).toHaveLength(1);
    await expect(
      harness.repositories.runs.find(fresh.id)
    ).resolves.toMatchObject({
      status: "complete",
      snapshotId: live.snapshotId
    });
  });

  it("amends rather than republishes on a continuation", async () => {
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);

    await harness.handler.execute(harness.runId, undefined, {
      runId: harness.runId,
      key: harness.rootKey,
      enqueuedAt: new Date().toISOString(),
      continuation: true
    });

    expect(harness.snapshots.created).toHaveLength(1);
    expect(harness.snapshots.amended).toHaveLength(1);
    expect(harness.discoverCharacterCalls).toBe(1); // not re-run
  });

  it("surfaces a match that only the second cycle reaches", async () => {
    // The Yawners regression: the match sorts past the first cycle's cap.
    const late = { region: "eu", realm: "draenor", name: "yawners" } as const;
    const harness = handlerHarness({
      roster: [...rosterOf(399), candidate(late)],
      sweepRequestCap: 50,
      matching: [late]
    });

    await harness.handler.execute(harness.runId);
    expect(harness.snapshotCharacterKeys()).not.toContainEqual(late);

    for (
      let cycle = 0;
      harness.enqueuedFingerprintAdmissions.length > 0;
      cycle += 1
    ) {
      if (cycle > 20) throw new Error("continuation did not terminate");
      harness.enqueuedFingerprintAdmissions.length = 0;
      await harness.handler.execute(harness.runId, undefined, {
        runId: harness.runId,
        key: harness.rootKey,
        enqueuedAt: new Date().toISOString(),
        continuation: true
      });
    }

    expect(harness.snapshotCharacterKeys()).toContainEqual(late);
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(harness.rootKey)
    ).resolves.toBeNull();
  });

  it("keeps a tournament profile out of a continuation cycle's amend, write and evidence", async () => {
    // Break caught: only cycle 1 filtered the tournament exclusion, so a
    // tournament profile the roster matched after the first request cap joined
    // the snapshot, the group and the evidence queue through a continuation.
    const tournament = {
      region: "eu",
      realm: "draenor",
      name: "tournamentalt"
    } as const;
    const harness = handlerHarness({
      roster: [...rosterOf(399), candidate(tournament)],
      sweepRequestCap: 50,
      matching: [tournament],
      tournamentProfile: tournament
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;

    await harness.handler.execute(harness.runId);
    for (
      let cycle = 0;
      harness.enqueuedFingerprintAdmissions.length > 0;
      cycle += 1
    ) {
      if (cycle > 20) throw new Error("continuation did not terminate");
      harness.enqueuedFingerprintAdmissions.length = 0;
      await harness.handler.execute(
        harness.runId,
        undefined,
        continuation(harness)
      );
    }

    expect(harness.snapshots.amended.length).toBeGreaterThan(0);
    expect(harness.snapshotCharacterKeys()).not.toContainEqual(tournament);
    for (const amend of harness.snapshots.amended) {
      expect(amend.characters.map((item) => item.key)).not.toContainEqual(
        tournament
      );
    }
    for (const write of connections.writes) {
      for (const family of write.families) {
        expect(family.observed.map((item) => item.key)).not.toContainEqual(
          tournament
        );
      }
    }
    expect(harness.enqueuedEvidence).not.toContainEqual(tournament);
  });

  it("restores the Raider.IO limitation when the chain seals", async () => {
    // Cycle 1 overwrites limitation_code with fingerprint_sweep_capped. Sealing
    // must put back what discoverCharacter actually observed, not invent one and
    // not falsely claim complete.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50,
      raiderIoLimitation: "privacy_hidden"
    });

    await harness.handler.execute(harness.runId);
    expect(harness.snapshotLimitationCode()).toBe("fingerprint_sweep_capped");

    for (
      let cycle = 0;
      harness.enqueuedFingerprintAdmissions.length > 0;
      cycle += 1
    ) {
      if (cycle > 20) throw new Error("continuation did not terminate");
      harness.enqueuedFingerprintAdmissions.length = 0;
      await harness.handler.execute(harness.runId, undefined, {
        runId: harness.runId,
        key: harness.rootKey,
        enqueuedAt: new Date().toISOString(),
        continuation: true
      });
    }

    expect(harness.snapshotLimitationCode()).toBe("privacy_hidden");
  });

  it("seals to complete when Raider.IO discovery had no limitation", async () => {
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50,
      raiderIoLimitation: null
    });

    await harness.handler.execute(harness.runId);
    for (
      let cycle = 0;
      harness.enqueuedFingerprintAdmissions.length > 0;
      cycle += 1
    ) {
      if (cycle > 20) throw new Error("continuation did not terminate");
      harness.enqueuedFingerprintAdmissions.length = 0;
      await harness.handler.execute(harness.runId, undefined, {
        runId: harness.runId,
        key: harness.rootKey,
        enqueuedAt: new Date().toISOString(),
        continuation: true
      });
    }

    expect(harness.snapshotLimitationCode()).toBeNull();
  });

  it("publishes nothing when a continuation reaches a handler with no sweep configured", async () => {
    // Break caught: credentials rotated out between cycles leave a queued
    // continuation dispatched to a handler that skips the sweep block
    // entirely. Its outcome is a characterless placeholder, so falling through
    // to the plain publish path would overwrite a good dossier with an empty
    // snapshot and re-complete an already complete run.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const published = await harness.repositories.snapshots.getCurrent(rootKey);
    const create = vi.spyOn(harness.repositories.snapshots, "create");

    await createDiscoveryJobHandler({
      repositories: harness.repositories,
      gateway: new MutableGateway(),
      requestCap: 12,
      now: () => new Date("2026-08-05T08:00:00.000Z")
    }).execute(harness.runId, undefined, {
      runId: harness.runId,
      key: harness.rootKey,
      enqueuedAt: new Date().toISOString(),
      continuation: true
    });

    expect(create).not.toHaveBeenCalled();
    expect(harness.snapshots.created).toHaveLength(1);
    await expect(
      harness.repositories.snapshots.getCurrent(rootKey)
    ).resolves.toEqual(published);
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(harness.rootKey)
    ).resolves.not.toBeNull();
  });

  it("seals a chain that outlives the job lifetime", async () => {
    // Break caught: every lifetime check measures from cycle 1's createdAt, so
    // a chain gated across the hourly budget -- the large rosters this feature
    // exists for -- failed an already complete run, swallowed the throw, and
    // abandoned the tail on fingerprint_sweep_capped forever.
    let currentTime = new Date("2026-08-05T08:00:00.000Z");
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50,
      maxJobLifetimeMs: 60_000,
      now: () => currentTime
    });

    await harness.handler.execute(harness.runId);
    // Every later cycle starts well past the run's one-minute job lifetime.
    currentTime = new Date("2026-08-05T09:00:00.000Z");

    for (
      let cycle = 0;
      harness.enqueuedFingerprintAdmissions.length > 0;
      cycle += 1
    ) {
      if (cycle > 20) throw new Error("continuation did not terminate");
      harness.enqueuedFingerprintAdmissions.length = 0;
      await harness.handler.execute(harness.runId, undefined, {
        runId: harness.runId,
        key: harness.rootKey,
        enqueuedAt: currentTime.toISOString(),
        continuation: true
      });
    }

    expect(harness.snapshotLimitationCode()).toBeNull();
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(harness.rootKey)
    ).resolves.toBeNull();
    await expect(
      harness.repositories.runs.find(harness.runId)
    ).resolves.toMatchObject({ status: "complete" });
  });

  it("re-enqueues a continuation whose sweep fails transiently", async () => {
    // Break caught: one flaky Blizzard call routed the continuation into
    // markRetrying/fail on a complete run, and nothing re-enqueued.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const published = await harness.repositories.snapshots.getCurrent(rootKey);
    const cursor =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    harness.enqueuedFingerprintAdmissions.length = 0;
    harness.blizzardGateway.getGuildRoster = async () => {
      throw Object.assign(new Error("transient"), {
        kind: "transient",
        retryAfterMs: 30_000
      });
    };

    await expect(
      harness.handler.execute(harness.runId, undefined, {
        runId: harness.runId,
        key: harness.rootKey,
        enqueuedAt: new Date().toISOString(),
        continuation: true
      })
    ).resolves.toBeUndefined();

    expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
    expect(harness.requeuedContinuations).toEqual([harness.runId]);
    expect(harness.snapshots.amended).toHaveLength(0);
    await expect(
      harness.repositories.snapshots.getCurrent(rootKey)
    ).resolves.toEqual(published);
    await expect(
      harness.repositories.runs.find(harness.runId)
    ).resolves.toMatchObject({ status: "complete" });
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(rootKey)
    ).resolves.toEqual(cursor);
  });

  it("names why a continuation sweep failed, beside the chain decision (#882)", async () => {
    // Break caught: a failed cycle logged `continuation_retrying` and nothing
    // else, so a Blizzard 5xx, a 403 and a fault in our own code looked alike,
    // the backoff was invisible, and the released reservation gave no reason.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const release = vi.spyOn(harness.repositories.fingerprintSweeps, "release");
    harness.blizzardGateway.getGuildRoster = async () => {
      throw Object.assign(new Error("blizzard_transient"), {
        kind: "transient",
        status: 503,
        retryAfterMs: 30_000
      });
    };
    const events: Record<string, unknown>[] = [];
    const handler = handlerFor(harness.repositories, new MutableGateway(), {
      blizzardGateway: harness.blizzardGateway,
      logger: recordingLogger((event) => events.push(event)),
      enqueueFingerprintAdmission: async () => {}
    });

    await handler.execute(harness.runId, undefined, continuation(harness));

    const runs = events.filter((event) => event.event === "discovery_run");
    expect(runs).toEqual([
      expect.objectContaining({
        outcome: "continuation_retrying",
        failure: "transient",
        status: "5xx",
        // The first failure's 2-minute floor outweighs the 30 s Retry-After.
        continuationDelayMs: 120_000
      })
    ]);
    expect(runs[0]).not.toHaveProperty("errorName");
    expect(runs.map(levelOf)).toEqual(["warn"]);
    expect(release).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Date),
      "sweep_failed"
    );
  });

  describe("when one candidate read fails twice (#798)", () => {
    /** Fails `name`'s candidate reads while `failing`, after charging them. */
    function failReadsOf(
      harness: ReturnType<typeof handlerHarness>,
      name: string
    ) {
      const state = { failing: true, attempts: 0 };
      const gateway = harness.blizzardGateway;
      const read = gateway.getAchievementFingerprint.bind(gateway);
      gateway.getAchievementFingerprint = async (key, signal, observer) => {
        const result = await read(key, signal, observer);
        if (key.name === name) {
          state.attempts += 1;
          if (state.failing) {
            throw Object.assign(new Error("blizzard_transient"), {
              kind: "transient",
              status: 503
            });
          }
        }
        return result;
      };
      return state;
    }

    it("publishes the reads before it as a capped cycle, and continues at once from it", async () => {
      // Break caught: one failed read threw away every other read of its cycle
      // and left the chain idle for two minutes.
      const roster = rosterOf(20);
      const harness = handlerHarness({
        roster,
        matching: [roster[3]!.key, roster[10]!.key, roster[15]!.key]
      });
      const read = failReadsOf(harness, "member010");
      const release = vi.spyOn(
        harness.repositories.fingerprintSweeps,
        "release"
      );
      const events: Record<string, unknown>[] = [];
      const enqueued: string[] = [];
      const charged = vi.spyOn(
        harness.repositories.fingerprintSweeps,
        "recordRequest"
      );
      const handler = handlerFor(harness.repositories, new MutableGateway(), {
        blizzardGateway: harness.blizzardGateway,
        logger: recordingLogger((event) => events.push(event)),
        enqueueFingerprintAdmission: async (id) => {
          enqueued.push(id);
        }
      });

      await handler.execute(harness.runId, delivery());

      expect(read.attempts).toBe(2);
      // Profile, roster and root, ten candidates, and the failed one twice.
      expect(events).toContainEqual(
        expect.objectContaining({
          fingerprintUsedRequests: 15,
          fingerprintSetupRequests: 3
        })
      );
      // Three requests before the candidates, and one block for them.
      expect(charged.mock.calls.map(([, count]) => count)).toEqual([
        1, 1, 1, 20
      ]);
      const published =
        await harness.repositories.snapshots.getCurrent(rootKey);
      expect(published).toMatchObject({
        state: "partial",
        limitationCode: "fingerprint_sweep_capped"
      });
      const names = published!.characters.map((item) => item.key.name);
      expect(names).toContain("member003");
      expect(names).not.toContain("member010");
      expect(names).not.toContain("member015");
      expect(events.filter((event) => event.event === "discovery_run")).toEqual(
        [
          expect.objectContaining({
            outcome: "snapshot",
            state: "partial",
            failure: "transient",
            status: "5xx",
            fingerprintUsedRequests: 15
          })
        ]
      );
      expect(release).not.toHaveBeenCalled();
      expect(enqueued).toEqual([harness.runId]);
      expect(harness.requeuedContinuations).toEqual([]);

      read.failing = false;
      await handler.execute(harness.runId, undefined, continuation(harness));

      expect(read.attempts).toBe(3);
      const sealed = await harness.repositories.snapshots.getCurrent(rootKey);
      expect(sealed?.limitationCode).toBeNull();
      expect(sealed!.characters.map((item) => item.key.name)).toEqual(
        expect.arrayContaining(["member003", "member010", "member015"])
      );
    });

    it("gives up on a chain whose next candidate never answers", async () => {
      const harness = handlerHarness({ roster: rosterOf(20) });
      failReadsOf(harness, "member010");
      await harness.handler.execute(harness.runId);
      const cursor =
        await harness.repositories.fingerprintSweeps.getResumeState(rootKey);

      const outcomes: unknown[] = [];
      for (let cycle = 0; cycle < 5; cycle += 1) {
        await harness.handler.execute(
          harness.runId,
          undefined,
          continuation(harness)
        );
        outcomes.push(harness.lastOutcome());
      }

      expect(outcomes).toEqual([
        ...Array.from({ length: 4 }, () => "continuation_retrying"),
        "continuation_abandoned"
      ]);
      expect(harness.snapshots.amended).toHaveLength(0);
      await expect(
        harness.repositories.fingerprintSweeps.getResumeState(rootKey)
      ).resolves.toMatchObject({ resumeAfter: cursor!.resumeAfter });
    });
  });

  it("names a fault outside the upstream path on a first-cycle sweep, and keeps the limitation (#882)", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "reservation-database",
      requestCap: 300
    });
    // The budget write is inside the sweep's catch, so a database failure there
    // used to read as `upstream_unavailable` like any Blizzard outage.
    repositories.fingerprintSweeps.recordRequest = async () => {
      throw Object.assign(new Error("terminating connection"), {
        code: "57P01"
      });
    };
    const release = vi.fn(async () => {});
    repositories.fingerprintSweeps.release = release;
    const events: Record<string, unknown>[] = [];

    await expect(
      handlerFor(repositories, new MutableGateway(), {
        blizzardGateway: new MutableBlizzardGateway(),
        logger: recordingLogger((event) => events.push(event))
      }).execute(run.id, delivery())
    ).rejects.toMatchObject({ retryable: true });

    const runs = events.filter((event) => event.event === "discovery_run");
    expect(runs).toEqual([
      expect.objectContaining({
        outcome: "retrying",
        limitationCode: "upstream_unavailable",
        failure: "non_upstream",
        status: "none",
        errorName: "Error",
        errorCode: "57P01"
      })
    ]);
    expect(JSON.stringify(runs)).not.toMatch(/terminating/);
    expect(runs.map(levelOf)).toEqual(["warn"]);
    expect(release).toHaveBeenCalledWith(
      "reservation-database",
      expect.any(Date),
      "sweep_failed"
    );
  });

  it("names why a Raider.IO discovery failed on the retry branch (#882)", async () => {
    // Break caught: this branch kept only the limitation, and discovery's
    // catch also covers our own database calls, so a suppression lookup that
    // failed was logged at info as an upstream outage.
    const logs = async (setup: (repositories: Repositories) => void) => {
      const repositories = createMemoryRepositories();
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      setup(repositories);
      const events: Record<string, unknown>[] = [];
      await handlerFor(repositories, new MutableGateway(), {
        logger: recordingLogger((event) => events.push(event))
      })
        .execute(run.id, delivery())
        .catch(() => undefined);
      return events.filter((event) => event.event === "discovery_run");
    };

    const ours = await logs((repositories) => {
      repositories.suppressions.listActive = async () => {
        throw Object.assign(new Error("terminating connection"), {
          code: "57P01"
        });
      };
    });
    expect(ours).toEqual([
      expect.objectContaining({
        outcome: "retrying",
        limitationCode: "upstream_unavailable",
        failure: "non_upstream",
        status: "none",
        errorName: "Error",
        errorCode: "57P01"
      })
    ]);
    expect(ours.map(levelOf)).toEqual(["warn"]);
    expect(JSON.stringify(ours)).not.toMatch(/terminating/);
  });

  it("names an upstream 5xx on a Raider.IO discovery retry (#882)", async () => {
    const repositories = createMemoryRepositories();
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const gateway = new MutableGateway();
    gateway.getCharacter = async () => {
      throw Object.assign(new Error("raiderio_transient"), {
        kind: "transient",
        status: 502
      });
    };
    const events: Record<string, unknown>[] = [];
    await handlerFor(repositories, gateway, {
      logger: recordingLogger((event) => events.push(event))
    })
      .execute(run.id, delivery())
      .catch(() => undefined);

    const runs = events.filter((event) => event.event === "discovery_run");
    expect(runs).toEqual([
      expect.objectContaining({
        outcome: "retrying",
        limitationCode: "upstream_unavailable",
        failure: "transient",
        status: "5xx"
      })
    ]);
    expect(runs[0]).not.toHaveProperty("errorName");
    expect(runs.map(levelOf)).toEqual(["warn"]);
  });

  it("keeps an unexpected continuation error's cause and backoff (#882)", async () => {
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const release = vi.spyOn(harness.repositories.fingerprintSweeps, "release");
    harness.repositories.snapshots.amendAndFinishFingerprintSweep =
      async () => {
        throw new Error("discovery_run_not_found");
      };
    const events: Record<string, unknown>[] = [];
    const handler = handlerFor(harness.repositories, new MutableGateway(), {
      blizzardGateway: harness.blizzardGateway,
      logger: recordingLogger((event) => events.push(event)),
      enqueueFingerprintAdmission: async () => {}
    });

    await handler.execute(harness.runId, undefined, continuation(harness));

    const runs = events.filter((event) => event.event === "discovery_run");
    expect(runs).toEqual([
      expect.objectContaining({
        outcome: "continuation_retrying",
        failure: "non_upstream",
        errorName: "Error",
        errorCode: "discovery_run_not_found",
        continuationDelayMs: 120_000
      })
    ]);
    expect(release).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Date),
      "error"
    );
  });

  it("re-enqueues a continuation capped before it swept anything", async () => {
    // Break caught: a budget that ran out on the roster fetch produces a capped
    // outcome with no cursor. The cursor is rightly left alone, but with no
    // re-enqueue the chain simply stopped with its tail unswept.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const cursor =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    harness.enqueuedFingerprintAdmissions.length = 0;
    // Enough for the roster fetch and the root fingerprint, and no candidate.
    harness.sweepRequestCap = 3;

    await harness.handler.execute(harness.runId, undefined, {
      runId: harness.runId,
      key: harness.rootKey,
      enqueuedAt: new Date().toISOString(),
      continuation: true
    });

    expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(rootKey)
    ).resolves.toEqual(cursor);
    expect(harness.snapshotLimitationCode()).toBe("fingerprint_sweep_capped");
  });

  it("re-enqueues a continuation whose admission is deferred", async () => {
    // Break caught: a `waiting` admission reverted the run to `queued`, which a
    // continuation's complete run can never satisfy, so the repository threw,
    // the outer catch swallowed it against the complete run, and the chain
    // died silently -- under exactly the saturated hourly budget this feature
    // exists to survive.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const cursor =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    harness.enqueuedFingerprintAdmissions.length = 0;
    harness.admission = {
      kind: "waiting",
      retryAt: new Date("2026-08-05T08:05:00.000Z")
    };

    await expect(
      harness.handler.execute(harness.runId, undefined, continuation(harness))
    ).resolves.toBeUndefined();

    expect(harness.requestedAdmissions.at(-1)).toEqual({ continuation: true });
    // The deferral itself must succeed. Reaching the outer catch instead means
    // the repository refused to defer a complete run, which is the failure the
    // chain used to die of.
    expect(harness.lastOutcome()).toBe("fingerprint_admission_waiting");
    expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
    expect(harness.snapshots.amended).toHaveLength(0);
    await expect(
      harness.repositories.runs.find(harness.runId)
    ).resolves.toMatchObject({ status: "complete" });
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(rootKey)
    ).resolves.toEqual(cursor);
  });

  it("discards a continuation whose cursor a newer run has taken over", async () => {
    // Break caught: ownership was never checked, so this cycle amended a dead
    // snapshot and overwrote the live chain's cursor with the dead one's.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);

    // A fresh refresh for the same root publishes its own snapshot and takes
    // the cursor over while this continuation is still queued.
    const fresh = await harness.repositories.runs.createOrReuse(
      rootKey,
      "anonymous"
    );
    await harness.repositories.snapshots.createAndFinishFingerprintSweep(
      {
        runId: fresh.id,
        rootKey,
        state: "partial",
        limitationCode: "fingerprint_sweep_capped",
        refreshedAt: new Date("2026-08-05T09:00:00.000Z"),
        characters: []
      },
      {
        reservationId: "fresh-reservation",
        finishedAt: new Date("2026-08-05T09:00:00.000Z"),
        limitationCode: "fingerprint_sweep_capped"
      },
      {
        resumeAfter: "eu/argent-dawn/member100",
        limitationCode: null,
        advanced: true
      }
    );
    const live =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    harness.enqueuedFingerprintAdmissions.length = 0;

    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );

    expect(harness.snapshots.amended).toHaveLength(0);
    expect(harness.enqueuedFingerprintAdmissions).toEqual([]);
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(rootKey)
    ).resolves.toEqual(live);
    expect(live).toMatchObject({
      runId: fresh.id,
      resumeAfter: "eu/argent-dawn/member100"
    });
  });

  it("re-enqueues a continuation that throws unexpectedly", async () => {
    // Break caught: any unexpected throw mid-chain landed in the outer catch,
    // saw a complete run and returned, ending the chain forever with the
    // cursor still set and nothing anywhere to re-animate it.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const cursor =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    harness.enqueuedFingerprintAdmissions.length = 0;
    harness.repositories.snapshots.amendAndFinishFingerprintSweep =
      async () => {
        throw new Error("controlled_amend_failure");
      };

    await expect(
      harness.handler.execute(harness.runId, undefined, continuation(harness))
    ).resolves.toBeUndefined();

    expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
    expect(harness.requeuedContinuations).toEqual([harness.runId]);
    await expect(
      harness.repositories.runs.find(harness.runId)
    ).resolves.toMatchObject({ status: "complete" });
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(rootKey)
    ).resolves.toEqual(cursor);
  });

  it("gives up after five continuation cycles that make no progress", async () => {
    // Break caught: disabling the job lifetime for continuations removed the
    // chain's only bound, so a roster whose upstream persistently fails looped
    // through the admission gate forever, burning the hourly budget.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);
    const cursor =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    // Enough for the roster fetch and the root fingerprint, and no candidate:
    // every cycle from here leaves the cursor exactly where it was.
    harness.sweepRequestCap = 3;

    const enqueuedPerCycle: number[] = [];
    for (let cycle = 0; cycle < 5; cycle += 1) {
      harness.enqueuedFingerprintAdmissions.length = 0;
      await harness.handler.execute(
        harness.runId,
        undefined,
        continuation(harness)
      );
      enqueuedPerCycle.push(harness.enqueuedFingerprintAdmissions.length);
    }

    expect(enqueuedPerCycle).toEqual([1, 1, 1, 1, 0]);
    // The cursor stays set on give-up, so a later natural sweep of this root
    // resumes from here rather than restarting at the first candidate.
    await expect(
      harness.repositories.fingerprintSweeps.getResumeState(rootKey)
    ).resolves.toEqual(cursor);
    expect(harness.snapshotLimitationCode()).toBe("fingerprint_sweep_capped");
  });

  it("resets the give-up counter on a cycle that advances the cursor", async () => {
    // A chain that is making progress must never be cut off, however many
    // barren cycles the budget forced along the way.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    await harness.handler.execute(harness.runId);

    harness.sweepRequestCap = 3;
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await harness.handler.execute(
        harness.runId,
        undefined,
        continuation(harness)
      );
    }
    const stalled =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);

    harness.sweepRequestCap = 50;
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );
    const advanced =
      await harness.repositories.fingerprintSweeps.getResumeState(rootKey);
    expect(advanced?.resumeAfter).not.toBe(stalled?.resumeAfter);

    harness.sweepRequestCap = 3;
    harness.enqueuedFingerprintAdmissions.length = 0;
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );

    expect(harness.enqueuedFingerprintAdmissions).toEqual([harness.runId]);
  });
});

function recordingConnections() {
  const writes: ObservationWriteInput[] = [];
  const recomputed: string[][] = [];
  return {
    writes,
    recomputed,
    repository: {
      async writeObservations(input: ObservationWriteInput) {
        writes.push(input);
        return { changedCharacterIds: ["x"], unknownCharacters: 0 };
      },
      async recomputeGroupsOf(ids: readonly string[]) {
        recomputed.push([...ids]);
        return { mergedGroups: 0 };
      },
      async recomputePass() {
        return {
          groupsRecomputed: 0,
          ungroupedAssigned: 0,
          cycleCompleted: true,
          cyclesCompleted: 1,
          mergedGroups: 0
        };
      },
      async rebuild() {
        return { observers: 0, links: 0, groups: 0, rejoins: 0 };
      }
    }
  };
}

describe("what each cycle cost (#883)", () => {
  const costsOf = (repositories: Repositories) => {
    const costs: DiscoveryCycleCost[] = [];
    const store = {
      record: vi.fn(async (cost: DiscoveryCycleCost) => {
        costs.push(cost);
      }),
      clearExpired: vi.fn(async () => 0)
    };
    repositories.discoveryCycleCosts = store;
    return { costs, store };
  };

  it("records a first cycle and the continuation that follows it", async () => {
    // Break caught: a chain's cost could only be rebuilt from rotating logs,
    // which never said which cycle a line was or how much roster it had left.
    const harness = handlerHarness({
      roster: rosterOf(100),
      sweepRequestCap: 50
    });
    const { costs } = costsOf(harness.repositories);
    await harness.handler.execute(harness.runId);
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );

    // A roster read is two requests and the root's one, leaving 47 candidates.
    expect(costs).toMatchObject([
      {
        runId: harness.runId,
        reservationId: "harness-reservation-1",
        continuation: false,
        cycleIndex: 1,
        outcome: "snapshot",
        failure: null,
        failureStatus: null,
        requestsUsed: 50,
        historicalGuilds: 0,
        eligibleCandidates: 100,
        remainingCandidates: 53,
        blizzardCalls: 49
      },
      {
        reservationId: "harness-reservation-2",
        continuation: true,
        cycleIndex: 2,
        eligibleCandidates: 53,
        remainingCandidates: 6
      },
      {
        reservationId: "harness-reservation-3",
        continuation: true,
        cycleIndex: 3,
        eligibleCandidates: 6,
        remainingCandidates: 0
      }
    ]);
    for (const cost of costs) {
      expect(cost.setupMs).toEqual(expect.any(Number));
      expect(cost.sweepMs).toEqual(expect.any(Number));
      expect(cost.dbCalls).toBeGreaterThan(0);
    }
  });

  it("carries the same figures as the log record", async () => {
    const harness = handlerHarness({
      roster: rosterOf(10),
      sweepRequestCap: 50
    });
    const { costs } = costsOf(harness.repositories);
    const events: Record<string, unknown>[] = [];
    let clock = 0;
    await handlerFor(harness.repositories, new MutableGateway(), {
      blizzardGateway: harness.blizzardGateway,
      logger: recordingLogger((event) => events.push(event)),
      monotonic: () => (clock += 1)
    }).execute(harness.runId, delivery());

    const line = events.find((event) => event.event === "discovery_run")!;
    expect(costs).toEqual([
      {
        runId: line.runId,
        reservationId: line.fingerprintReservationId,
        attempt: line.attempt,
        continuation: line.fingerprintContinuation,
        cycleIndex: line.fingerprintCycleIndex,
        outcome: line.outcome,
        failure: null,
        failureStatus: null,
        requestsUsed: line.fingerprintUsedRequests,
        historicalGuilds: line.fingerprintHistoricalGuilds,
        eligibleCandidates: line.fingerprintEligibleCandidates,
        remainingCandidates: line.fingerprintRemainingCandidates,
        durationMs: line.durationMs,
        queueWaitMs: line.queueWaitMs,
        setupMs: line.fingerprintSetupMs,
        sweepMs: line.fingerprintSweepMs,
        blizzardCalls: line.blizzardCalls,
        blizzardCallMs: line.blizzardCallMs,
        blizzardMaxCallMs: line.blizzardMaxCallMs,
        // The fake has no limiter, so nothing measured a wait.
        blizzardLimiterWaitMs: null,
        // Nor does it say how its reads went.
        blizzardFingerprintRequests: null,
        blizzardFingerprintResponseMs: null,
        blizzardFingerprintBodyMs: null,
        blizzardFingerprintParses: null,
        blizzardFingerprintParseMs: null,
        blizzardFingerprintMaxPendingParses: null,
        dbCalls: line.dbCalls,
        dbMs: line.dbMs
      }
    ]);
    expect(costs[0]!.sweepMs).toBeGreaterThan(0);
  });

  it("records a failed attempt beside its retry, leaving what it never measured null", async () => {
    // Break caught: a failed attempt's figures overwritten by the retry's, or
    // a roster never listed stored as an empty one.
    const harness = handlerHarness({ roster: rosterOf(10) });
    const { costs } = costsOf(harness.repositories);
    vi.spyOn(harness.blizzardGateway, "getGuildRoster").mockRejectedValueOnce(
      Object.assign(new Error("blizzard_forbidden"), { kind: "forbidden" })
    );
    await expect(
      harness.handler.execute(harness.runId, delivery(1))
    ).rejects.toMatchObject({ retryable: true });
    await harness.handler.execute(harness.runId, delivery(2));

    expect(costs).toMatchObject([
      {
        reservationId: "harness-reservation-1",
        attempt: 1,
        cycleIndex: 1,
        outcome: "retrying",
        failure: "forbidden",
        failureStatus: "4xx",
        setupMs: expect.any(Number),
        eligibleCandidates: null,
        remainingCandidates: null,
        sweepMs: null
      },
      {
        reservationId: "harness-reservation-2",
        attempt: 2,
        cycleIndex: 1,
        outcome: "snapshot",
        failure: null,
        eligibleCandidates: 10
      }
    ]);
  });

  it("records an attempt that ended before it held a reservation", async () => {
    const repositories = createMemoryRepositories();
    const { costs } = costsOf(repositories);
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const gateway = new MutableGateway();
    gateway.failure = Object.assign(new Error("raiderio_transient"), {
      kind: "transient",
      status: 503
    });
    await expect(
      handlerFor(repositories, gateway).execute(run.id, delivery())
    ).rejects.toMatchObject({ retryable: true });

    expect(costs).toMatchObject([
      {
        reservationId: null,
        outcome: "retrying",
        failure: "transient",
        failureStatus: "5xx",
        requestsUsed: 0,
        historicalGuilds: null,
        setupMs: null,
        blizzardCalls: null,
        blizzardCallMs: null,
        blizzardMaxCallMs: null
      }
    ]);
  });

  it("gives a continuation that found no chain no cycle number", async () => {
    const harness = handlerHarness({ roster: rosterOf(10) });
    await harness.handler.execute(harness.runId);
    const { costs } = costsOf(harness.repositories);
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );
    expect(costs).toMatchObject([
      {
        outcome: "continuation_without_cursor",
        continuation: true,
        cycleIndex: null,
        reservationId: null
      }
    ]);
  });

  it("changes nothing about a run whose cost cannot be stored", async () => {
    const harness = handlerHarness({ roster: rosterOf(10) });
    const { store } = costsOf(harness.repositories);
    const events: Record<string, unknown>[] = [];
    const order: string[] = [];
    store.record.mockImplementation(async () => {
      order.push(
        (await harness.repositories.snapshots.getCurrent(rootKey))
          ? "published"
          : "unpublished"
      );
      throw new Error("private-value");
    });
    await handlerFor(harness.repositories, new MutableGateway(), {
      blizzardGateway: harness.blizzardGateway,
      logger: recordingLogger((event) => events.push(event))
    }).execute(harness.runId, delivery());

    // Only ever written once the snapshot is out.
    expect(order).toEqual(["published"]);
    await expect(
      harness.repositories.runs.find(harness.runId)
    ).resolves.toMatchObject({ status: "complete", attempt: 1 });
    expect(events.map((event) => event.event)).toEqual([
      "discovery_run",
      "discovery_cycle_cost_record_failed"
    ]);
    expect(JSON.stringify(events)).not.toContain("private-value");
  });

  it("stops waiting for a cost that does not store", async () => {
    // Break caught: a hung write would hold a finished run's worker slot.
    const harness = handlerHarness({ roster: rosterOf(10) });
    const { store } = costsOf(harness.repositories);
    store.record.mockImplementation(() => new Promise(() => {}));
    const events: Record<string, unknown>[] = [];
    vi.useFakeTimers();
    try {
      const execution = handlerFor(harness.repositories, new MutableGateway(), {
        blizzardGateway: harness.blizzardGateway,
        logger: recordingLogger((event) => events.push(event))
      }).execute(harness.runId, delivery());
      await vi.advanceTimersByTimeAsync(1_000);
      await execution;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(events.at(-1)).toMatchObject({
      event: "discovery_cycle_cost_record_failed",
      errorCode: "discovery_cycle_cost_record_timed_out"
    });
  });
});

describe("observation writes after publication", () => {
  it("writes a Raider.IO publication after it commits", async () => {
    const repositories = createMemoryRepositories();
    const connections = recordingConnections();
    repositories.characterConnections = connections.repository;
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handlerFor(repositories, new MutableGateway()).execute(
      run.id,
      delivery()
    );
    expect(connections.writes).toHaveLength(1);
    expect(connections.writes[0]).toMatchObject({
      runId: run.id,
      observerKey: rootKey,
      families: [{ family: "raiderio" }]
    });
    expect(connections.recomputed).toEqual([["x"]]);
  });

  it("writes nothing when the publication did not commit", async () => {
    const repositories = createMemoryRepositories();
    const connections = recordingConnections();
    repositories.characterConnections = connections.repository;
    repositories.snapshots.create = async () => {
      throw new Error("database_unavailable");
    };
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handlerFor(repositories, new MutableGateway())
      .execute(run.id, delivery())
      .catch(() => undefined);
    expect(connections.writes).toEqual([]);
  });

  it("writes after a follow-up throws", async () => {
    // Break caught: enqueueFingerprintAdmission throwing after commit skipped
    // the write, and check (a) reset the three days for nothing.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 5
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    harness.enqueueFingerprintAdmission = async () => {
      throw new Error("queue_unavailable");
    };
    await harness.handler.execute(harness.runId).catch(() => undefined);
    expect(
      connections.writes.map((write) =>
        write.families.map((family) => family.family)
      )
    ).toEqual([["raiderio", "fingerprint"]]);
  });

  it("writes when aborted after commit, and still ends cancelled", async () => {
    // Path a returns straight after `snapshots.create`, so an abort there has
    // nothing left to throw. A cycle-1 sweep that is still sweeping has a
    // follow-up after its commit; one that honours the abort ends cancelled.
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 5
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    const controller = new AbortController();
    const snapshots = harness.repositories.snapshots;
    const publish = snapshots.createAndFinishFingerprintSweep.bind(snapshots);
    snapshots.createAndFinishFingerprintSweep = async (...arguments_) => {
      const stored = await publish(...arguments_);
      controller.abort(new Error("shutdown"));
      return stored;
    };
    harness.enqueueFingerprintAdmission = async () => {
      controller.signal.throwIfAborted();
    };
    await expect(
      harness.handler.execute(harness.runId, {
        attempt: 1,
        maxAttempts: 3,
        signal: controller.signal
      })
    ).rejects.toThrow("shutdown");
    expect(connections.writes).toHaveLength(1);
    // A shutdown leaves the recompute to the hourly maintenance pass.
    expect(connections.recomputed).toEqual([]);
  });

  it("keeps a throwing failure log from escaping the run", async () => {
    const repositories = createMemoryRepositories();
    repositories.characterConnections = {
      ...recordingConnections().repository,
      async writeObservations() {
        throw new Error("lock timeout");
      }
    };
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handlerFor(repositories, new MutableGateway(), {
      logger: {
        info() {},
        warn(value) {
          if (value.event === "character_groups_write_failed") {
            throw new Error("log sink down");
          }
        },
        error() {}
      }
    }).execute(run.id, delivery());
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({ state: "complete" });
  });

  it("keeps a known tournament member out of the fingerprint write when the sweep also matches it", async () => {
    // Break caught: nothing tested that the handler hands the tournament
    // filter to the write. Dropping it recorded a tournament profile the
    // sweep matched as a fingerprint observation, which joined the group
    // while the snapshot stayed clean.
    const repositories = createMemoryRepositories();
    const connections = recordingConnections();
    repositories.characterConnections = connections.repository;
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    repositories.fingerprintSweeps.requestAdmission = async () => ({
      kind: "admitted",
      reservationId: "tournament-write-reservation",
      requestCap: 300
    });
    const gateway = new MutableGateway();
    gateway.getClaimedCharacters = async () => ({
      characters: [
        character(secondKey),
        { ...character(fingerprintKey), isTournamentProfile: true }
      ]
    });
    const matchedKey: CharacterKey = {
      region: "eu",
      realm: "silvermoon",
      name: "matched-alt"
    };
    const blizzardGateway = new MutableBlizzardGateway();
    blizzardGateway.roster = [character(fingerprintKey), character(matchedKey)];
    blizzardGateway.fingerprints.set(keyId(rootKey), achievementFingerprint());
    blizzardGateway.fingerprints.set(
      keyId(fingerprintKey),
      achievementFingerprint()
    );
    blizzardGateway.fingerprints.set(
      keyId(matchedKey),
      achievementFingerprint()
    );

    await handlerFor(repositories, gateway, { blizzardGateway }).execute(
      run.id,
      delivery()
    );

    expect(connections.writes).toHaveLength(1);
    const fingerprintFamily = connections.writes[0]!.families.find(
      (family) => family.family === "fingerprint"
    );
    // The other match is written, so the family is not empty by accident.
    expect(fingerprintFamily?.observed.map((item) => item.key)).toEqual([
      matchedKey
    ]);
  });

  it("carries an unread root to the write as added_only", async () => {
    const harness = handlerHarness();
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    harness.blizzardGateway.getGuildRoster = async () => {
      throw Object.assign(new Error("missing"), { kind: "not_found" });
    };
    await harness.handler.execute(harness.runId);
    expect(connections.writes[0]!.families[1]).toMatchObject({
      family: "fingerprint",
      decision: "added_only",
      reason: "unread"
    });
  });

  it("reads a former guild on an accented realm by Blizzard's realm slug", async () => {
    // Break caught: Warcraft Logs' accented spelling reached the Blizzard
    // client, which refused it, so every run of the character failed (#1039).
    const harness = handlerHarness({ roster: rosterOf(1) });
    harness.repositories.evidence.getCompleted = async () =>
      ({
        kills: ["aggra-português", "Aggra-Portugues", "pozzo-delleternità"].map(
          (realm) => ({ guild: { name: "Old Guild", region: "eu", realm } })
        )
      }) as never;

    await harness.handler.execute(harness.runId);

    expect(harness.blizzardGateway.historicalGuildRosterCalls).toEqual([
      "eu/aggra-portugues/Old Guild",
      "eu/pozzo-delleternita/Old Guild"
    ]);
    expect(harness.snapshots.created).toHaveLength(1);
  });

  it("publishes when a former guild cannot be addressed", async () => {
    const harness = handlerHarness({ roster: rosterOf(1) });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    harness.repositories.evidence.getCompleted = async () =>
      ({
        kills: [{ guild: { name: "Gone", region: "eu", realm: "гордунни" } }]
      }) as never;

    await harness.handler.execute(harness.runId);

    expect(harness.blizzardGateway.historicalGuildRosterCalls).toEqual([]);
    expect(harness.snapshots.created).toHaveLength(1);
    expect(connections.writes[0]!.families[1]).toMatchObject({
      family: "fingerprint",
      decision: "added_only",
      reason: "skipped_guild"
    });
  });

  it("carries a skipped historical guild on a capped cycle to the write as added_only", async () => {
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 5
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    harness.repositories.evidence.getCompleted = async () =>
      ({
        kills: [{ guild: { name: "Gone", region: "eu", realm: "draenor" } }]
      }) as never;
    harness.blizzardGateway.getGuildRosterByIdentity = async () => {
      throw Object.assign(new Error("missing"), { kind: "not_found" });
    };
    await harness.handler.execute(harness.runId);
    expect(connections.writes[0]!.families[1]).toMatchObject({
      family: "fingerprint",
      decision: "added_only",
      reason: "skipped_guild"
    });
  });

  it("logs a failed write and changes nothing else", async () => {
    const repositories = createMemoryRepositories();
    const logged: Record<string, unknown>[] = [];
    repositories.characterConnections = {
      ...recordingConnections().repository,
      async writeObservations() {
        throw new Error("lock timeout");
      }
    };
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((value) => logged.push(value))
    }).execute(run.id, delivery());
    // A lost write restarts the replay's three days; the stage says so.
    expect(
      logged.filter(
        (record) => record.event === "character_groups_write_failed"
      )
    ).toEqual([
      {
        event: "character_groups_write_failed",
        stage: "write",
        errorName: "Error",
        errorCode: null
      }
    ]);
    expect(
      logged
        .filter((record) => record.event === "character_groups_write_failed")
        .map(levelOf)
    ).toEqual(["warn"]);
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({ state: "complete" });
  });

  it("logs a failed recompute apart from a failed write, and changes nothing else", async () => {
    // Break caught: a lost recompute, which the maintenance cycle heals,
    // logged exactly as a lost write, which restarts the three days.
    const repositories = createMemoryRepositories();
    const logged: Record<string, unknown>[] = [];
    const connections = recordingConnections();
    repositories.characterConnections = {
      ...connections.repository,
      async recomputeGroupsOf() {
        throw new Error("lock timeout");
      }
    };
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((value) => logged.push(value))
    }).execute(run.id, delivery());
    expect(connections.writes).toHaveLength(1);
    expect(
      logged.filter(
        (record) => record.event === "character_groups_write_failed"
      )
    ).toEqual([
      {
        event: "character_groups_write_failed",
        stage: "recompute",
        errorName: "Error",
        errorCode: null
      }
    ]);
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({ state: "complete" });
  });

  it("logs the SQLSTATE or the repository's own code with a failed write or recompute, never the message", async () => {
    // Break caught: `errorName` is `error` for every pg failure and `Error`
    // for every repository throw, so a lock timeout looked like a real fault.
    const repositories = createMemoryRepositories();
    const logged: Record<string, unknown>[] = [];
    repositories.characterConnections = {
      ...recordingConnections().repository,
      async writeObservations() {
        throw Object.assign(
          new Error("canceling statement due to lock timeout"),
          { name: "error", code: "55P03" }
        );
      }
    };
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handlerFor(repositories, new MutableGateway(), {
      logger: recordingLogger((value) => logged.push(value))
    }).execute(run.id, delivery());

    const recomputeRepositories = createMemoryRepositories();
    recomputeRepositories.characterConnections = {
      ...recordingConnections().repository,
      async recomputeGroupsOf() {
        throw new Error("character_connections_run_root_mismatch");
      }
    };
    const recomputeRun = await recomputeRepositories.runs.createOrReuse(
      rootKey,
      "anonymous"
    );
    await handlerFor(recomputeRepositories, new MutableGateway(), {
      logger: recordingLogger((value) => logged.push(value))
    }).execute(recomputeRun.id, delivery());

    const failures = logged.filter(
      (record) => record.event === "character_groups_write_failed"
    );
    expect(failures).toEqual([
      {
        event: "character_groups_write_failed",
        stage: "write",
        // `errorFields` names pg's lower-case `error` by its class.
        errorName: "Error",
        errorCode: "55P03"
      },
      {
        event: "character_groups_write_failed",
        stage: "recompute",
        errorName: "Error",
        errorCode: "character_connections_run_root_mismatch"
      }
    ]);
    expect(JSON.stringify(failures)).not.toContain("canceling");
    expect(failures.map(levelOf)).toEqual(["warn", "warn"]);
  });

  it("logs character_groups_merged, with counts only, when the recompute merged groups", async () => {
    // Break caught: nothing reported a merge of two multi-member groups, so
    // phase 1 could not measure the alert's base rate before phase 2.
    const logs = async (mergedGroups: number) => {
      const repositories = createMemoryRepositories();
      const logged: Record<string, unknown>[] = [];
      repositories.characterConnections = {
        ...recordingConnections().repository,
        async recomputeGroupsOf() {
          return { mergedGroups };
        }
      };
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      await handlerFor(repositories, new MutableGateway(), {
        logger: recordingLogger((value) => logged.push(value))
      }).execute(run.id, delivery());
      return logged.filter(
        (record) => record.event === "character_groups_merged"
      );
    };
    expect(await logs(2)).toEqual([
      {
        event: "character_groups_merged",
        stage: "publication",
        mergedGroups: 2
      }
    ]);
    expect(await logs(0)).toEqual([]);
  });

  it("writes a continuation cycle as fingerprint only, with its reservation", async () => {
    const harness = handlerHarness({
      roster: rosterOf(12),
      sweepRequestCap: 5
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    await harness.handler.execute(harness.runId);
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );
    expect(harness.admittedReservations).toHaveLength(2);
    expect(connections.writes[1]!.families).toEqual([
      expect.objectContaining({
        family: "fingerprint",
        sweepReservationId: harness.admittedReservations[1]
      })
    ]);
  });

  it("writes nothing for a continuation the amend found superseded", async () => {
    const harness = handlerHarness({
      roster: rosterOf(12),
      sweepRequestCap: 5
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    await harness.handler.execute(harness.runId);
    harness.repositories.snapshots.amendAndFinishFingerprintSweep = async () =>
      null;
    await harness.handler.execute(
      harness.runId,
      undefined,
      continuation(harness)
    );
    expect(harness.lastOutcome()).toBe("continuation_superseded");
    expect(connections.writes).toHaveLength(1);
  });

  it("only adds Raider.IO observations on a live-sweep completion", async () => {
    const harness = handlerHarness({
      roster: rosterOf(400),
      sweepRequestCap: 50
    });
    const connections = recordingConnections();
    harness.repositories.characterConnections = connections.repository;
    await harness.handler.execute(harness.runId);
    const fresh = await harness.repositories.runs.createOrReuse(
      harness.rootKey,
      "anonymous"
    );
    harness.admission = { kind: "not_due" };
    await harness.handler.execute(fresh.id);
    expect(harness.lastOutcome()).toBe("fingerprint_continuation_pending");
    expect(connections.writes[1]).toMatchObject({
      runId: fresh.id,
      families: [
        {
          family: "raiderio",
          decision: "added_only",
          reason: "live_sweep_completion"
        }
      ]
    });
  });
});
