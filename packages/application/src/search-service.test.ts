import type {
  DiscoverCharacterJob,
  DiscoveryQueue,
  DiscoveryRun,
  Repositories,
  StoredSnapshot
} from "@slashwho/database";
import { describe, expect, it, vi } from "vitest";

import { applicationConfigSchema } from "./config";
import type { StructuredLogger } from "./log-levels";
import { createMeasurementScope } from "./measurement";
import { createSearchService, recoverPendingSearches } from "./search-service";
import { groupReadFromMocks } from "./test-support/group-read-from-mocks";
import { attributeThrottlesTo } from "./throttle-attribution";

const key = { region: "eu", realm: "silvermoon", name: "ryii" } as const;
const characterUrl = "https://raider.io/characters/eu/silvermoon/ryii";
const now = new Date("2026-08-04T12:00:00.000Z");
const config = applicationConfigSchema.parse({
  BOT_API_KEY: "bot-secret-that-is-at-least-32-characters",
  RATE_LIMIT_HASH_SECRET: "rate-secret-that-is-at-least-32-characters"
});

function snapshot(refreshedAt: Date): StoredSnapshot {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    runId: "00000000-0000-4000-8000-000000000002",
    rootKey: key,
    state: "complete",
    limitationCode: null,
    refreshedAt,
    characterCount: 1,
    characters: [
      {
        characterId: "00000000-0000-4000-8000-000000000003",
        key,
        displayName: "Ryii",
        className: "Mage",
        level: 80,
        guild: null,
        raiderIoUrl: characterUrl,
        source: "input",
        displayOrder: 0
      }
    ]
  };
}

function policyFixture(
  options: {
    current?: StoredSnapshot | null;
    negative?: boolean;
    suppressed?: boolean;
    searchLimit?: number;
    readLimit?: number;
    enqueueFailsOnce?: boolean;
    raiderIoFailure?: Readonly<{
      kind: "not_found" | "transient";
      status?: number;
    }>;
    now?: () => Date;
    logger?: StructuredLogger;
  } = {}
) {
  let activeRun: DiscoveryRun | null = null;
  let nextRun = 10;
  let enqueueFails = options.enqueueFailsOnce ?? false;
  const enqueued: string[] = [];
  const events = new Map<string, Date[]>();
  const cancelled: string[] = [];
  const rootCharacter = {
    key,
    displayName: "Ryii",
    className: "Mage",
    level: 80,
    guild: null,
    ownerId: "fixture-owner",
    profileGuess: "fixture-discord-profile",
    declaredMain: null
  } as const;
  const getCharacter = vi.fn(async () => {
    if (options.raiderIoFailure) {
      throw Object.assign(
        new Error(`raiderio_${options.raiderIoFailure.kind}`),
        options.raiderIoFailure
      );
    }
    return rootCharacter;
  });
  let negativeCached = options.negative ?? false;

  const reserveRate = (
    bucket: string,
    limit: number,
    expiresAt: Date,
    at: Date
  ) => {
    const active = (events.get(bucket) ?? []).filter((date) => date > at);
    if (active.length >= limit) {
      return { allowed: false, retryAt: active[0] ?? null };
    }
    events.set(bucket, [...active, expiresAt]);
    return { allowed: true, retryAt: null };
  };

  const baseRepositories = {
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
      async reserve(input) {
        if (activeRun) return { kind: "active" as const, run: activeRun };
        const limited = reserveRate(
          input.callerBucketHash,
          options.searchLimit ?? input.limit,
          input.expiresAt,
          input.at
        );
        if (!limited.allowed) {
          return {
            kind: "rate_limited" as const,
            retryAt: limited.retryAt ?? input.expiresAt
          };
        }
        const id = `00000000-0000-4000-8000-${String(nextRun++).padStart(12, "0")}`;
        activeRun = {
          id,
          rootKey: input.key,
          rootCharacterId: null,
          queueJobId: null,
          status: "queued",
          callerClass: input.callerClass,
          attempt: 0,
          nextRetryAt: null,
          errorCode: null,
          createdAt: input.at,
          startedAt: null,
          completedAt: null,
          snapshotId: null
        };
        return { kind: "reserved" as const, run: activeRun };
      },
      async cancel(runId) {
        cancelled.push(runId);
        for (const [bucket, dates] of events) {
          if (bucket.startsWith("search:")) events.set(bucket, dates.slice(1));
        }
        if (activeRun?.id === runId) activeRun = null;
      },
      async listPending() {
        return [];
      },
      async markEnqueued(runId, queueJobId) {
        if (activeRun?.id === runId) activeRun.queueJobId = queueJobId;
      }
    },
    runs: {
      async createOrReuse() {
        return {
          id: "00000000-0000-4000-8000-000000000099",
          rootKey: key,
          rootCharacterId: null,
          queueJobId: null,
          status: "queued",
          callerClass: "anonymous",
          attempt: 0,
          nextRetryAt: null,
          errorCode: null,
          createdAt: now,
          startedAt: null,
          completedAt: null,
          snapshotId: null
        };
      },
      async claim() {
        return null;
      },
      async markRetrying() {},
      async completeWithLiveSweepSnapshot() {},
      async recordGuildReadsDropped() {},
      async markCompletionSeen() {},
      async fail() {},
      async find(id) {
        return activeRun?.id === id ? activeRun : null;
      },
      async findActive() {
        return activeRun;
      },
      async findActiveMany() {
        return activeRun ? [activeRun] : [];
      },
      async listRecent() {
        throw new Error("not used");
      }
    },
    characters: {
      async ensure() {
        return "00000000-0000-4000-8000-000000000001";
      },
      async find() {
        return true;
      }
    },
    snapshots: {
      async create() {
        throw new Error("not used");
      },
      async createAndFinishFingerprintSweep() {
        throw new Error("not used");
      },
      async amendAndFinishFingerprintSweep() {
        throw new Error("not used");
      },
      async getCurrent() {
        return options.current ?? null;
      },
      async hasPublished() {
        return options.current != null;
      },
      async listReverseDeclaredCharacters() {
        return [];
      },
      async find() {
        return options.current ?? null;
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
        return options.suppressed ?? false;
      },
      async listActive(keys) {
        return options.suppressed ? keys : [];
      },
      async cleanupExpired() {
        return 0;
      }
    },
    rateLimits: {
      async check(bucket, limit, at = now) {
        const live = (events.get(bucket) ?? []).filter((date) => date > at);
        return live.length >= limit
          ? { allowed: false, retryAt: live[0] ?? null }
          : { allowed: true, retryAt: null };
      },
      async reserve(bucket, limit, expiresAt, at = now) {
        return reserveRate(bucket, options.readLimit ?? limit, expiresAt, at);
      },
      async reserveRead(bucket, limit, expiresAt, at = now) {
        return reserveRate(bucket, options.readLimit ?? limit, expiresAt, at);
      },
      async cleanupExpired() {
        return 0;
      }
    },
    negativeCache: {
      async put() {
        negativeCached = true;
      },
      async putAndFailRun() {},
      async find() {
        return negativeCached
          ? { key, expiresAt: new Date("2026-08-04T12:15:00.000Z") }
          : null;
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
      async recordContinuationFailure() {
        return 0;
      },
      async requeueContinuation() {
        return false;
      },
      async requeueStrandedContinuations() {
        return [];
      },
      async recordRequest() {},
      async finish() {},
      async release() {},
      async getResumeState() {
        return null;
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
  const repositories = {
    ...baseRepositories,
    groupReads: groupReadFromMocks(baseRepositories)
  } satisfies Repositories;

  const enqueuedPayloads: DiscoverCharacterJob[] = [];
  const queue: Pick<DiscoveryQueue, "enqueue"> = {
    async enqueue(payload) {
      if (enqueueFails) {
        enqueueFails = false;
        throw new Error("queue_unavailable");
      }
      enqueued.push(payload.runId);
      enqueuedPayloads.push(payload);
      return payload.runId;
    }
  };
  const service = createSearchService({
    repositories,
    queue,
    config,
    now: options.now ?? (() => now),
    raiderio: { getCharacter },
    ...(options.logger ? { logger: options.logger } : {})
  });
  const command = {
    characterUrl,
    headers: new Headers({ "x-real-ip": "203.0.113.8" })
  };
  return {
    service,
    command,
    enqueued,
    enqueuedPayloads,
    cancelled,
    events,
    repositories,
    getCharacter
  };
}

describe("search freshness policy", () => {
  it("queues a cadence-due connected-character sweep without reading the root upstream", async () => {
    const fixture = policyFixture({ current: snapshot(now) });

    await fixture.service.scheduleConnectedCharacterSweep?.(key);

    expect(fixture.enqueuedPayloads).toEqual([
      expect.objectContaining({ key, runId: expect.any(String) })
    ]);
    expect(fixture.getCharacter).not.toHaveBeenCalled();
  });

  describe("fingerprint_sweep_scheduled (#862)", () => {
    const setup = (options: { enqueueFailsOnce?: boolean } = {}) => {
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const fixture = policyFixture({
        ...options,
        current: snapshot(now),
        logger
      });
      const group = () => fixture.repositories.groupReads.read(key, now);
      const sweep = (read: Awaited<ReturnType<typeof group>>) =>
        fixture.service.scheduleConnectedCharacterSweep!(
          key,
          undefined,
          read ?? undefined
        );
      return { ...fixture, logger, group, sweep };
    };
    const line = (
      due: boolean,
      enqueued: boolean,
      dbCalls: number
    ): Record<string, unknown> => ({
      event: "fingerprint_sweep_scheduled",
      due,
      enqueued,
      dbCalls,
      dbMs: expect.any(Number)
    });
    /** The record of a sweep that found or made a run (#881). */
    const queued = (reused: boolean): Record<string, unknown> => ({
      event: "connected_character_sweep_queued",
      runId: "00000000-0000-4000-8000-000000000010",
      region: key.region,
      realm: key.realm,
      name: key.name,
      reused
    });

    it("queues no second sweep while the root's own is still adding members (#796)", async () => {
      const { logger, group, sweep, enqueued } = setup();
      const read = (await group())!;
      const live = {
        ...read,
        sweepStates: [
          {
            key,
            lastPublishedAt: now,
            resumeAfter: "eu/silvermoon/member",
            continuationFailures: 0
          }
        ]
      };
      for (let visit = 0; visit < 5; visit += 1) await sweep(live);
      expect(enqueued).toHaveLength(0);
      expect(logger.info).toHaveBeenLastCalledWith(line(false, false, 0));
    });

    it("records a sweep it queued, then one that is no longer due", async () => {
      const { logger, group, sweep, enqueued } = setup();

      await sweep(await group());
      // The reservation and its queue mark; the group read was the request's.
      expect(logger.info.mock.calls).toEqual([
        [queued(false)],
        [line(true, true, 2)]
      ]);

      logger.info.mockClear();
      await sweep(await group());
      // Nothing was asked of the database, which is a measured zero.
      expect(logger.info).toHaveBeenCalledExactlyOnceWith({
        ...line(false, false, 0),
        dbMs: 0
      });
      expect(enqueued).toHaveLength(1);
    });

    it("records a due sweep another visit had already reserved", async () => {
      const { logger, group, sweep, enqueued } = setup();
      const stale = await group();
      await sweep(stale);
      logger.info.mockClear();

      await sweep(stale);

      expect(logger.info.mock.calls).toEqual([
        [queued(true)],
        [line(true, false, 1)]
      ]);
      expect(enqueued).toHaveLength(1);
    });

    it("names no run when the queue refused the sweep's job", async () => {
      const { logger, group, sweep } = setup({ enqueueFailsOnce: true });

      await expect(sweep(await group())).rejects.toThrow();
      expect(logger.info).toHaveBeenCalledExactlyOnceWith(line(true, false, 1));
    });

    it("records what a check that failed cost, and still fails", async () => {
      const { logger, group, sweep, repositories } = setup();
      const read = await group();
      vi.spyOn(repositories.searchReservations, "reserve").mockRejectedValue(
        new Error("reserve_failed")
      );

      await expect(sweep(read)).rejects.toThrow("reserve_failed");
      expect(logger.info).toHaveBeenCalledExactlyOnceWith(line(true, false, 1));
    });

    it("queues the sweep even when the record cannot be written", async () => {
      const { logger, group, sweep, enqueued } = setup();
      logger.info.mockImplementation(() => {
        throw new Error("log_failed");
      });

      await expect(sweep(await group())).resolves.toBeUndefined();
      expect(enqueued).toHaveLength(1);
    });
  });

  it("authorizes public reads through the independent read bucket", async () => {
    // Break caught: direct character/history reads could bypass auth and read limits.
    const fixture = policyFixture({ readLimit: 1 });

    await expect(
      fixture.service.authorizePublicRead(fixture.command.headers)
    ).resolves.toEqual({ allowed: true });
    await expect(
      fixture.service.authorizePublicRead(fixture.command.headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "public_read",
      retryAfterSeconds: 60
    });
    await expect(
      fixture.service.authorizePublicRead(new Headers())
    ).resolves.toEqual({
      allowed: false,
      code: "trusted_client_ip_unavailable"
    });
  });

  it("limits client reports without spending the caller's public reads (#795)", async () => {
    // Break caught: a page reporting how it loaded took a slot from the
    // allowance its visitor reads dossiers with.
    const fixture = policyFixture({ readLimit: 1 });
    const { headers } = fixture.command;

    await expect(
      fixture.service.authorizeClientReport(headers)
    ).resolves.toEqual({ allowed: true });
    await expect(
      fixture.service.authorizeClientReport(headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "client_report",
      retryAfterSeconds: 60
    });
    await expect(fixture.service.authorizePublicRead(headers)).resolves.toEqual(
      { allowed: true }
    );
    await expect(
      fixture.service.authorizeClientReport(new Headers())
    ).resolves.toEqual({
      allowed: false,
      code: "trusted_client_ip_unavailable"
    });
  });

  it("charges admission reservations to a supplied scope", async () => {
    // Break caught: routes admit before their scoped service call, so an
    // unwrapped reservation lands in durationMs and never in dbMs.
    const fixture = policyFixture();
    const read = createMeasurementScope();
    const tier = createMeasurementScope();
    const mutation = createMeasurementScope();

    await fixture.service.authorizePublicRead(fixture.command.headers, read);
    await fixture.service.authorizeTierSearch(fixture.command.headers, tier);
    await fixture.service.authorizeConnectionMutation(
      fixture.command.headers,
      mutation
    );

    expect(read.totals()).toMatchObject({
      dbCalls: 1,
      dbMaxCallName: "rateLimits.reserveRead"
    });
    expect(mutation.totals()).toMatchObject({
      dbCalls: 1,
      dbMaxCallName: "rateLimits.reserve"
    });
    // The tier allowance is read, and the press charged as a public read.
    expect(tier.totals()).toMatchObject({ dbCalls: 2 });
  });

  it("admits a tier search for the price of a public read, not a slot", async () => {
    // Break caught (#852): a press was charged before it was known to queue
    // anything; with that charge gone, only the read bounds repeated presses.
    const fixture = policyFixture({ readLimit: 2 });

    const admitted = await fixture.service.authorizeTierSearch(
      fixture.command.headers
    );
    expect(admitted).toEqual({
      allowed: true,
      charge: {
        callerBucketHash: expect.stringMatching(/^tier-search:[a-f0-9]{64}$/),
        limit: 6,
        expiresAt: expect.any(Date)
      }
    });
    await fixture.service.authorizeTierSearch(fixture.command.headers);
    expect(
      [...fixture.events.keys()].map((bucket) => bucket.split(":")[0])
    ).toEqual(["read"]);

    await expect(
      fixture.service.authorizeTierSearch(fixture.command.headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "public_read",
      retryAfterSeconds: 60
    });
  });

  it("refuses a caller with no tier search left without charging a read", async () => {
    const fixture = policyFixture();
    const admitted = await fixture.service.authorizeTierSearch(
      fixture.command.headers
    );
    if (!admitted.allowed) throw new Error("not_admitted");
    const { callerBucketHash, limit, expiresAt } = admitted.charge;
    fixture.events.set(callerBucketHash, Array(limit).fill(expiresAt));
    const reads = () =>
      [...fixture.events.entries()].find(([b]) => b.startsWith("read:"))![1]
        .length;
    const before = reads();

    await expect(
      fixture.service.authorizeTierSearch(fixture.command.headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "tier_search",
      retryAfterSeconds: 3600
    });
    expect(reads()).toBe(before);
  });

  it("exhausts the caller's mutation allowance without spending read or search allowance", async () => {
    const fixture = policyFixture();
    for (let i = 0; i < 10; i++) {
      await expect(
        fixture.service.authorizeConnectionMutation(fixture.command.headers)
      ).resolves.toEqual({ allowed: true });
    }
    await expect(
      fixture.service.authorizeConnectionMutation(fixture.command.headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "connection_mutation",
      retryAfterSeconds: 3600
    });
    await expect(
      fixture.service.authorizePublicRead(fixture.command.headers)
    ).resolves.toEqual({ allowed: true });
    await expect(
      fixture.service.create(fixture.command)
    ).resolves.toMatchObject({ kind: "job" });
    await expect(
      fixture.service.authorizeConnectionMutation(
        new Headers({ "x-real-ip": "203.0.113.9" })
      )
    ).resolves.toEqual({ allowed: true });
    expect(
      [...fixture.events.keys()].filter((bucket) =>
        bucket.startsWith("connection-mutation:")
      )
    ).toHaveLength(2);
    for (const bucket of fixture.events.keys()) {
      expect(bucket).toMatch(
        /^(connection-mutation|read|search):[a-f0-9]{64}$/
      );
      expect(bucket).not.toContain("203.0.113.");
    }
  });

  it("expires mutation reservations at the hourly boundary", async () => {
    let at = now;
    const fixture = policyFixture({ readLimit: 1, now: () => at });
    await fixture.service.authorizeConnectionMutation(fixture.command.headers);
    at = new Date("2026-08-04T12:59:59.000Z");
    await expect(
      fixture.service.authorizeConnectionMutation(fixture.command.headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "connection_mutation",
      retryAfterSeconds: 1
    });
    at = new Date("2026-08-04T13:00:00.000Z");
    await expect(
      fixture.service.authorizeConnectionMutation(fixture.command.headers)
    ).resolves.toEqual({ allowed: true });
  });

  it("gives authenticated bots their configured mutation allowance", async () => {
    const fixture = policyFixture();
    const headers = new Headers({
      authorization: `Bearer ${config.BOT_API_KEY}`
    });
    for (let i = 0; i < 60; i++) {
      await expect(
        fixture.service.authorizeConnectionMutation(headers)
      ).resolves.toEqual({ allowed: true });
    }
    await expect(
      fixture.service.authorizeConnectionMutation(headers)
    ).resolves.toEqual({
      allowed: false,
      limiter: "connection_mutation",
      retryAfterSeconds: 3600
    });
    await expect(
      fixture.service.authorizeConnectionMutation(fixture.command.headers)
    ).resolves.toEqual({ allowed: true });
  });

  it.each([
    { headers: new Headers(), code: "trusted_client_ip_unavailable" },
    {
      headers: new Headers({ "x-real-ip": "invalid" }),
      code: "trusted_client_ip_unavailable"
    },
    {
      headers: new Headers({ "x-forwarded-for": "203.0.113.8" }),
      code: "trusted_client_ip_unavailable"
    },
    {
      headers: new Headers({
        "x-real-ip": "203.0.113.8",
        authorization: "Bearer wrong-key"
      }),
      code: "unauthorized"
    }
  ])(
    "refuses mutation admission with $code before reserving",
    async ({ headers, code }) => {
      const fixture = policyFixture();
      await expect(
        fixture.service.authorizeConnectionMutation(headers)
      ).resolves.toEqual({ allowed: false, code });
      expect(fixture.events.size).toBe(0);
    }
  );

  it("propagates a mutation reservation failure rather than admitting a write", async () => {
    const fixture = policyFixture();
    fixture.repositories.rateLimits.reserve = async () => {
      throw new Error("reservation_failed");
    };
    await expect(
      fixture.service.authorizeConnectionMutation(fixture.command.headers)
    ).rejects.toThrow("reservation_failed");
  });

  it("returns contract-mappable auth failures without touching persistence", async () => {
    // Break caught: invalid Bearer could downgrade or missing Railway identity could proceed.
    const fixture = policyFixture();

    await expect(
      fixture.service.create({
        ...fixture.command,
        headers: new Headers({ authorization: `Bearer ${"x".repeat(40)}` })
      })
    ).resolves.toEqual({ kind: "unauthorized", code: "unauthorized" });
    await expect(
      fixture.service.create({ ...fixture.command, headers: new Headers() })
    ).resolves.toEqual({
      kind: "client_ip_unavailable",
      code: "trusted_client_ip_unavailable"
    });
    expect(fixture.enqueued).toHaveLength(0);
    expect(fixture.events.size).toBe(0);
  });

  it("serves a fresh snapshot without enqueuing or charging search allowance", async () => {
    // Break caught: a cache hit could create work or consume the search-job budget.
    const fixture = policyFixture({
      current: snapshot(new Date("2026-08-03T12:00:01.000Z"))
    });

    await expect(
      fixture.service.create(fixture.command)
    ).resolves.toMatchObject({
      kind: "character",
      character: { character: { name: "Ryii" } }
    });
    expect(fixture.enqueued).toHaveLength(0);
    expect([...fixture.events.keys()]).toEqual([
      expect.stringMatching(/^read:[a-f0-9]{64}$/)
    ]);
  });

  it("serves stale data immediately and reuses one refresh", async () => {
    // Break caught: simultaneous stale hits could create duplicate runs or jobs.
    const fixture = policyFixture({
      current: snapshot(new Date("2026-08-03T11:59:59.000Z"))
    });

    const [first, second] = await Promise.all([
      fixture.service.create(fixture.command),
      fixture.service.create(fixture.command)
    ]);

    expect(first).toMatchObject({
      kind: "job",
      staleCharacter: expect.any(Object)
    });
    expect(second).toMatchObject({
      kind: "job",
      jobId: first.kind === "job" ? first.jobId : ""
    });
    expect(fixture.getCharacter).toHaveBeenCalledTimes(1);
    expect(fixture.enqueued).toHaveLength(1);
  });

  it("creates one job when no snapshot exists", async () => {
    // Break caught: a cache miss could return an empty resource instead of durable work.
    const fixture = policyFixture();

    await expect(
      fixture.service.create(fixture.command)
    ).resolves.toMatchObject({
      kind: "job",
      status: "queued",
      staleCharacter: null
    });
    expect(fixture.enqueued).toHaveLength(1);
    expect(fixture.getCharacter).toHaveBeenCalledTimes(1);
    expect(fixture.enqueuedPayloads).toEqual([
      {
        runId: fixture.enqueued[0],
        key,
        correlationId: undefined,
        enqueuedAt: "2026-08-04T12:00:00.000Z"
      }
    ]);
  });

  it("returns and caches a missing root before reserving discovery work", async () => {
    // Break caught: a confirmed absence could reserve and enqueue a run, which
    // then posted start notifications and exposed a polling URL before failing.
    const fixture = policyFixture({
      raiderIoFailure: { kind: "not_found", status: 404 }
    });
    const reserve = vi.spyOn(
      fixture.repositories.searchReservations,
      "reserve"
    );

    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "not_found",
      code: "character_not_found"
    });
    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "not_found",
      code: "character_not_found"
    });

    expect(fixture.getCharacter).toHaveBeenCalledTimes(1);
    expect(reserve).not.toHaveBeenCalled();
    expect(fixture.enqueued).toHaveLength(0);
  });

  it.each([
    ["timeout", undefined],
    ["rate limit", 429],
    ["server failure", 503]
  ])(
    "keeps a genuine Raider.IO %s retryable without reserving work",
    async (_description, status) => {
      // Break caught: a temporary provider failure could be cached as absence,
      // or admitted to the queue only to burn all delivery attempts there.
      const fixture = policyFixture({
        raiderIoFailure: { kind: "transient", ...(status ? { status } : {}) }
      });
      const reserve = vi.spyOn(
        fixture.repositories.searchReservations,
        "reserve"
      );

      await expect(fixture.service.create(fixture.command)).resolves.toEqual({
        kind: "failed",
        code: "upstream_unavailable"
      });
      await expect(fixture.service.create(fixture.command)).resolves.toEqual({
        kind: "failed",
        code: "upstream_unavailable"
      });

      expect(fixture.getCharacter).toHaveBeenCalledTimes(2);
      expect(reserve).not.toHaveBeenCalled();
      expect(fixture.enqueued).toHaveLength(0);
      expect([...fixture.events.keys()]).toEqual([
        expect.stringMatching(/^read:[a-f0-9]{64}$/)
      ]);
    }
  );

  it("returns a recent negative result without creating work", async () => {
    // Break caught: repeated known-missing names could hammer the upstream service.
    const fixture = policyFixture({ negative: true });

    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "not_found",
      code: "character_not_found"
    });
    expect(fixture.enqueued).toHaveLength(0);
  });

  it("never rediscoveries an actively suppressed root", async () => {
    // Break caught: a removal request could be undone by search creation.
    const fixture = policyFixture({ suppressed: true });

    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "not_found",
      code: "suppressed_character"
    });
    expect(fixture.enqueued).toHaveLength(0);
  });

  it("cancels the run and its charge when enqueue fails so retry can work", async () => {
    // Break caught: a transient queue failure could strand an active run and charge no work.
    const fixture = policyFixture({ enqueueFailsOnce: true });

    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "failed",
      code: "search_failed"
    });
    expect(fixture.cancelled).toHaveLength(1);
    await expect(
      fixture.service.create(fixture.command)
    ).resolves.toMatchObject({
      kind: "job"
    });
    expect(fixture.enqueued).toHaveLength(1);
  });

  it("names the public-read limiter when it refuses a settled search (#859)", async () => {
    // Break caught: both limiters answer a start with the same 429, so a
    // refusal could not be told apart from an exhausted search allowance.
    const fixture = policyFixture({ current: snapshot(now), readLimit: 1 });
    await fixture.service.create(fixture.command);

    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "rate_limited",
      limiter: "public_read",
      retryAfterSeconds: 60
    });
  });

  it("returns Retry-After only when new search work exceeds allowance", async () => {
    // Break caught: active reuse or cache hits could be incorrectly rejected as expensive work.
    const fixture = policyFixture({ searchLimit: 0 });

    await expect(fixture.service.create(fixture.command)).resolves.toEqual({
      kind: "rate_limited",
      limiter: "search_reservation",
      retryAfterSeconds: 3600
    });
    expect(fixture.enqueued).toHaveLength(0);
  });
});

describe("job telemetry", () => {
  it("carries a correlation id and a fresh enqueuedAt onto the discovery job", async () => {
    // The service injects its clock (options.now) rather than reading the
    // system clock directly, so this asserts against that injected time.
    const fixture = policyFixture();

    await fixture.service.create({
      ...fixture.command,
      correlationId: "corr-1"
    });

    expect(fixture.enqueuedPayloads[0]).toMatchObject({
      correlationId: "corr-1",
      enqueuedAt: now.toISOString()
    });
  });

  it("enqueues without a correlation id when none is supplied", async () => {
    const fixture = policyFixture();

    await fixture.service.create(fixture.command);

    expect(fixture.enqueuedPayloads[0]?.correlationId).toBeUndefined();
    expect(typeof fixture.enqueuedPayloads[0]?.enqueuedAt).toBe("string");
  });

  it("attributes create's database and admission reads to the supplied scope", async () => {
    // Break caught: dossier_start is measured as "submission to first
    // response," so create's database and provider work must land in their
    // buckets rather than vanishing when a scope is passed through.
    const fixture = policyFixture();
    const scope = createMeasurementScope();

    await fixture.service.create(fixture.command, scope);

    expect(scope.totals().dbCalls).toBeGreaterThan(0);
    expect(scope.totals().raiderIoCalls).toBe(1);
  });

  it("stamps a fresh enqueuedAt when recovering a pending search", async () => {
    // Break caught: carrying over the original enqueuedAt would measure the
    // wait since the first deployment's enqueue, not the recovered one.
    const runId = "00000000-0000-4000-8000-000000000099";
    const pendingRepositories = {
      searchReservations: {
        async listPending() {
          return [{ runId, key }];
        },
        async markEnqueued() {}
      }
    } as unknown as Repositories;
    const recovered: DiscoverCharacterJob[] = [];
    const queue: Pick<DiscoveryQueue, "enqueue"> = {
      async enqueue(payload) {
        recovered.push(payload);
        return payload.runId;
      }
    };

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-15T11:30:00.000Z"));
      await recoverPendingSearches(pendingRepositories, queue);
    } finally {
      vi.useRealTimers();
    }

    expect(recovered[0]).toMatchObject({
      runId,
      key,
      enqueuedAt: "2026-09-15T11:30:00.000Z"
    });
  });
});

describe("completion seen by a page (#886)", () => {
  const byPage = { seenByPage: true };
  async function finished(
    status: DiscoveryRun["status"],
    completionSeenAt: Date | null = null,
    logger?: StructuredLogger
  ) {
    const fixture = policyFixture(logger ? { logger } : {});
    const created = await fixture.service.create(fixture.command);
    if (created.kind !== "job") throw new Error("fixture_not_queued");
    const { runs } = fixture.repositories;
    const run = (await runs.find(created.jobId))!;
    runs.find = async () => ({ ...run, status, completionSeenAt });
    const mark = vi.spyOn(runs, "markCompletionSeen");
    return { ...fixture, jobId: created.jobId, mark };
  }

  it.each(["complete", "failed"] as const)(
    "records the first answer that the run is %s",
    async (status) => {
      const { service, jobId, mark } = await finished(status);
      await service.getRun(jobId, undefined, byPage);
      expect(mark).toHaveBeenCalledExactlyOnceWith(jobId);
    }
  );

  it("writes nothing for a run already seen, still going, or asked after by another caller", async () => {
    const seen = await finished("complete", now);
    await seen.service.getRun(seen.jobId, undefined, byPage);
    expect(seen.mark).not.toHaveBeenCalled();
    for (const status of ["queued", "running", "retrying"] as const) {
      const going = await finished(status);
      await going.service.getRun(going.jobId, undefined, byPage);
      expect(going.mark).not.toHaveBeenCalled();
    }
    const other = await finished("complete");
    await other.service.getRun(other.jobId);
    await other.service.getRun(other.jobId, undefined, { seenByPage: false });
    expect(other.mark).not.toHaveBeenCalled();
  });

  it("answers without waiting for the write", async () => {
    const { service, jobId, mark } = await finished("complete");
    mark.mockReturnValue(new Promise(() => undefined));
    await expect(
      service.getRun(jobId, undefined, byPage)
    ).resolves.toMatchObject({ status: "complete" });
  });

  it("answers when the write fails, and logs it by code alone", async () => {
    const warn = vi.fn();
    const { service, jobId, mark } = await finished("complete", null, {
      info: vi.fn(),
      warn,
      error: vi.fn()
    });
    mark.mockRejectedValue(new Error("Fakename#1234 https://raider.io/x"));
    await expect(
      service.getRun(jobId, undefined, byPage)
    ).resolves.toMatchObject({ status: "complete" });
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledExactlyOnceWith({
        event: "search_completion_seen_failed",
        errorName: "Error",
        errorCode: null
      })
    );
  });

  it("names a visitor's search, a page's refresh, an added character, a sweep and the bot", async () => {
    const startOf = async (
      work: (fixture: ReturnType<typeof policyFixture>) => Promise<unknown>
    ) => {
      const fixture = policyFixture({
        current: snapshot(new Date("2026-08-01T12:00:00.000Z"))
      });
      const reserve = vi.spyOn(
        fixture.repositories.searchReservations,
        "reserve"
      );
      await work(fixture);
      return reserve.mock.calls[0]![0].startedFrom;
    };
    expect(await startOf((f) => f.service.create(f.command))).toBe("search");
    for (const startedFrom of ["page", "connection"] as const)
      expect(
        await startOf((f) => f.service.create({ ...f.command, startedFrom }))
      ).toBe(startedFrom);
    expect(
      await startOf((f) => f.service.scheduleConnectedCharacterSweep!(key))
    ).toBe("sweep");
    expect(
      await startOf((f) =>
        f.service.create({
          ...f.command,
          headers: new Headers({
            authorization: `Bearer ${config.BOT_API_KEY}`
          })
        })
      )
    ).toBe("bot");
  });
});

describe("swallowed search failures (#861)", () => {
  // A message carrying what a log must never hold: a BattleTag and a URL.
  const leaky = (fields: Record<string, unknown> = {}) =>
    Object.assign(
      new Error("Fakename#1234 https://raider.io/api/v1/characters?x=1"),
      { name: "QueueError", ...fields }
    );
  const asRequest = <T>(work: () => Promise<T>) =>
    attributeThrottlesTo({ correlationId: "corr-861" }, work);
  function recordingLogger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }
  function expectNoLeak(logger: ReturnType<typeof recordingLogger>) {
    const written = JSON.stringify(logger.warn.mock.calls);
    expect(written).not.toContain("Fakename");
    expect(written).not.toContain("raider.io");
    expect(written).not.toContain("https:");
    expect(logger.info).not.toHaveBeenCalled();
  }

  it("logs a failed root lookup with its upstream kind and still answers 503", async () => {
    const logger = recordingLogger();
    const fixture = policyFixture({ logger });
    fixture.getCharacter.mockRejectedValueOnce(
      leaky({ name: "UpstreamError", kind: "transient", status: 503 })
    );

    await expect(
      asRequest(() => fixture.service.create(fixture.command))
    ).resolves.toEqual({ kind: "failed", code: "upstream_unavailable" });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "root_lookup_failed",
      reason: "transient",
      correlationId: "corr-861",
      errorName: "UpstreamError",
      errorCode: null
    });
    expectNoLeak(logger);
  });

  it("logs a failed enqueue and still cancels and answers search_failed", async () => {
    const logger = recordingLogger();
    const fixture = policyFixture({ logger, enqueueFailsOnce: true });

    await expect(
      asRequest(() => fixture.service.create(fixture.command))
    ).resolves.toEqual({ kind: "failed", code: "search_failed" });
    expect(fixture.cancelled).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "search_enqueue_failed",
      correlationId: "corr-861",
      errorName: "Error",
      errorCode: null
    });
    expectNoLeak(logger);
  });

  it("logs a failed markEnqueued and still returns the job", async () => {
    const logger = recordingLogger();
    const fixture = policyFixture({ logger });
    fixture.repositories.searchReservations.markEnqueued = async () => {
      throw leaky();
    };

    await expect(
      asRequest(() => fixture.service.create(fixture.command))
    ).resolves.toMatchObject({ kind: "job" });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "search_mark_enqueued_failed",
      correlationId: "corr-861",
      errorName: "QueueError",
      errorCode: null
    });
    expectNoLeak(logger);
  });
});
