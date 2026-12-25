import {
  attributeThrottlesTo,
  bindThrottleScope,
  BLIZZARD_WEB_REQUEST_LIMITS,
  createMeasurementScope,
  recordDatabasePoolCheckout,
  recordDatabasePoolExhaustion,
  type MeasurementScope,
  type UpstreamFailureObserver
} from "@slashwho/application";
import { createBlizzardClient, type BlizzardGateway } from "@slashwho/blizzard";
import {
  createExhaustionAwarePool,
  WEB_POOL_MAX,
  type DiscoveryQueue,
  type Repositories
} from "@slashwho/database";
import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { Pool, type PoolClient } from "pg";
import { expect, it, vi } from "vitest";

import {
  createWebContainer,
  createWebPool,
  defaultWebContainerDependencies,
  sharedContainerSlot,
  WEB_POOL_CONNECTION_TIMEOUT_MS,
  WEB_POOL_IDLE_TIMEOUT_MS,
  WEB_POOL_KEEPALIVE_DELAY_MS,
  WEB_POOL_MIN,
  webPoolConfig,
  webQueueOptions,
  type WebContainer
} from "./container";
import { createContainerProvider } from "./container";
import {
  accountAuthFixture,
  accountEmail,
  operatorCredential,
  operatorMutation
} from "./operator-auth-test-fixture";
import { webPoolCounts } from "./pool-counts";
import { visitorTokenCache } from "./visitor-token-cache";

// Mocked so the upstream_throttle test below can assert against a plain
// spy instead of parsing pino's serialized output; production code is
// untouched since this only replaces the module inside this test file.
vi.mock("./logger", () => ({
  webLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
const { webLogger } = await import("./logger");

it("bounds the web pool by the connection budget and its checkout wait", () => {
  // Break caught: pg's defaults, 10 clients and an unlimited wait, let a
  // burst of large dossiers queue every later request with no bound (#819).
  expect(webPoolConfig("postgres://db")).toEqual({
    connectionString: "postgres://db",
    application_name: "slashwho-web",
    max: WEB_POOL_MAX,
    connectionTimeoutMillis: WEB_POOL_CONNECTION_TIMEOUT_MS,
    min: WEB_POOL_MIN,
    idleTimeoutMillis: WEB_POOL_IDLE_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: WEB_POOL_KEEPALIVE_DELAY_MS
  });
  expect(WEB_POOL_CONNECTION_TIMEOUT_MS).toBe(5_000);
});

it("keeps some web connections warm, inside the pool's budgeted size (#823)", () => {
  // Break caught: pg-pool's defaults, a minimum of 0 and a 10 s idle timeout,
  // empty the pool between visits, so the next request opens a connection.
  expect(WEB_POOL_MIN).toBe(2);
  expect(WEB_POOL_MIN).toBeLessThan(WEB_POOL_MAX);
  expect(WEB_POOL_IDLE_TIMEOUT_MS).toBe(300_000);
  // A delay of 0 leaves the operating system's own, two hours on Linux.
  expect(WEB_POOL_KEEPALIVE_DELAY_MS).toBe(60_000);
});

it("publishes the web pool's counts for the process record (#823)", async () => {
  // Break caught: a pool the process record cannot see leaves the warm
  // connections unprovable from the logs.
  const pool = createWebPool("postgres://db");
  const counts = vi.spyOn(pool, "totalCount", "get").mockReturnValue(3);
  try {
    expect(webPoolCounts()).toEqual({
      dbPoolTotal: 3,
      dbPoolIdle: 0,
      dbPoolWaiting: 0
    });
  } finally {
    counts.mockRestore();
    await pool.end();
  }
});

it("names the web's pg-boss apart from its pool (#897)", () => {
  // Break caught: a queue with no application_name shows up blank in
  // pg_stat_activity, beside the pool's slashwho-web.
  expect(webQueueOptions("postgres://db")).toMatchObject({
    connectionString: "postgres://db",
    applicationName: "slashwho-web-queue"
  });
});

it("starts the web's pg-boss to enqueue only (#843)", () => {
  // Break caught: pg-boss defaults to supervising and firing cron, so the web
  // would run its own maintenance and cron loops beside the worker's.
  expect(webQueueOptions("postgres://db").enqueueOnly).toBe(true);
});

it("logs the web pool's dropped idle connection instead of throwing (#868)", async () => {
  // Break caught: a web pool with no `error` listener turns a Postgres
  // restart into an uncaught exception, logged only as web_uncaught_exception
  // with nothing naming the database.
  vi.mocked(webLogger.warn).mockClear();
  const pool = createWebPool("postgres://db");
  try {
    expect(() =>
      pool.emit(
        "error",
        Object.assign(
          new Error("terminated: postgres://web:hunter2@db.internal/slashwho"),
          { code: "57P01" }
        )
      )
    ).not.toThrow();
  } finally {
    await pool.end();
  }
  expect(webLogger.warn).toHaveBeenCalledExactlyOnceWith({
    event: "db_pool_error",
    applicationName: "slashwho-web",
    errorName: "Error",
    errorCode: "57P01"
  });
});

it("logs the web pg-boss's errors and warnings (#868)", () => {
  // Break caught: the web's queue built without observers would drop
  // pg-boss's `error` and `warning` silently.
  vi.mocked(webLogger.warn).mockClear();
  const options = webQueueOptions("postgres://db");
  options.onError?.(new Error("terminated: postgres://web:hunter2@db"));
  options.onWarning?.("queue_backlog");
  expect(vi.mocked(webLogger.warn).mock.calls).toEqual([
    [
      {
        event: "queue_error",
        applicationName: "slashwho-web-queue",
        errorName: "Error",
        errorCode: null
      }
    ],
    [
      {
        event: "queue_warning",
        applicationName: "slashwho-web-queue",
        warningType: "queue_backlog"
      }
    ]
  ]);
});

it("builds the default pool as the web pool that reports timed-out checkouts", async () => {
  // Break caught: a default that builds a plain or unreporting pool leaves
  // the whole-read guard dead in production while every test passes.
  expect(defaultWebContainerDependencies.createPool).toBe(createWebPool);
  const pool = createWebPool("postgres://db");
  expect(pool.options).toMatchObject({
    application_name: "slashwho-web",
    max: WEB_POOL_MAX,
    connectionTimeoutMillis: WEB_POOL_CONNECTION_TIMEOUT_MS
  });
  await pool.end();
});

it("charges the web pool's checkout wait to the request that waited (#879)", async () => {
  // Break caught: a web pool built without the checkout observer leaves
  // dbPoolWait* off every request while the pool's own tests pass.
  const connect = vi
    .spyOn(Pool.prototype, "connect")
    .mockImplementation(
      (async () =>
        ({ release: () => undefined }) as unknown as PoolClient) as never
    );
  const pool = createWebPool("postgres://db");
  const scope = createMeasurementScope();
  try {
    await attributeThrottlesTo({ correlationId: "c1" }, async () => {
      bindThrottleScope(scope);
      await pool.connect();
    });
  } finally {
    connect.mockRestore();
    await pool.end();
  }
  expect(scope.totals()).toMatchObject({
    dbPoolWaitCalls: 1,
    dbPoolWaitingPeak: 0,
    dbPoolTotalPeak: 0
  });
  expect(scope.totals().dbPoolWaitMs).toBeTypeOf("number");
});

/**
 * A pg client without a database whose callbacks, like a real client's
 * socket events, run in the async context it was opened in, whoever made
 * the call. `query`'s first value is how long the query holds the client.
 */
class ContextBoundClient extends EventEmitter {
  _queryable = true;
  _ending = false;
  private readonly opened = new AsyncResource("ContextBoundClient");
  connect(callback: (error?: Error) => void): void {
    setTimeout(() => this.opened.runInAsyncScope(callback), 0);
  }
  query(
    _text: string,
    values: unknown[],
    callback: (error: Error | undefined, result: unknown) => void
  ): void {
    setTimeout(
      () =>
        this.opened.runInAsyncScope(callback, null, undefined, { rows: [] }),
      Number(values[0])
    );
  }
  isConnected(): boolean {
    return true;
  }
  end(callback?: () => void): Promise<void> {
    this._ending = true;
    callback?.();
    return Promise.resolve();
  }
}

it("charges a queued checkout's wait to the request that queued, not the one that released (#879)", async () => {
  // Break caught: pg-pool serves a queued checkout from the releasing
  // client's callback, which runs in the context that client was opened in.
  // Unbound, the waiter's wait went to that context (here none, so it was
  // dropped) and the waiter's record carried no wait (CI on #943).
  const pool = createExhaustionAwarePool(
    { max: 1, Client: ContextBoundClient as never },
    {
      onError: () => undefined,
      onExhausted: recordDatabasePoolExhaustion,
      onCheckout: recordDatabasePoolCheckout
    }
  );
  // Opened outside any request, as a pool's clients outlive the request
  // that first opened them.
  await pool.query("warm", [0]);
  const unit = (id: string, scope: MeasurementScope) =>
    attributeThrottlesTo({ correlationId: id }, async () => {
      bindThrottleScope(scope);
      await pool.query("hold", [150]);
    });
  const holder = createMeasurementScope();
  const waiter = createMeasurementScope();
  try {
    await Promise.all([unit("holder", holder), unit("waiter", waiter)]);
  } finally {
    await pool.end();
  }
  expect(holder.totals()).toMatchObject({
    dbPoolWaitCalls: 1,
    dbPoolWaitingPeak: 0
  });
  expect(waiter.totals()).toMatchObject({
    dbPoolWaitCalls: 1,
    dbPoolWaitingPeak: 1
  });
  expect(holder.totals().dbPoolWaitMs).toBeLessThanOrEqual(50);
  expect(waiter.totals().dbPoolWaitMs).toBeGreaterThanOrEqual(100);
});

it("shares one container between every copy of this module in the process", async () => {
  // Break caught: Next bundles proxy.ts with its own copy of container.ts,
  // so a module-level singleton gave the web a second pool, pg-boss queue
  // and migration run the connection budget never counted (#819).
  const target = {};
  expect(sharedContainerSlot(target)).toBe(sharedContainerSlot(target));
  expect(sharedContainerSlot(globalThis)).toBe(sharedContainerSlot());

  const container = { marker: "first" } as unknown as WebContainer;
  const slot = sharedContainerSlot();
  const previous = slot.promise;
  slot.promise = Promise.resolve(container);
  try {
    vi.resetModules();
    const first = await import("./container");
    vi.resetModules();
    const second = await import("./container");
    expect(first.getContainer).not.toBe(second.getContainer);
    await expect(first.getContainer()).resolves.toBe(container);
    await expect(second.getContainer()).resolves.toBe(container);
  } finally {
    slot.promise = previous;
  }
});

it("migrates and initializes the durable queue before serving searches", async () => {
  // Break caught: a route could run against an old schema or an uninitialized queue.
  const events: string[] = [];
  const pool = {
    async query() {
      events.push("query");
      return {};
    },
    async end() {}
  };
  const queue = {
    async start() {
      events.push("queue");
    },
    async enqueue() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async enqueueFingerprintAdmission() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async promoteCharacterEvidence() {},
    async enqueueCharacterEvidence() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async work() {},
    async workFingerprintAdmissions() {},
    async workCharacterEvidence() {},
    async scheduleMaintenanceCleanup() {},
    async scheduleEvidenceResume() {},
    async scheduleApplicantSheetTick() {},
    async settledEvidenceJobIds() {
      return [];
    },
    async stop() {},
    isReady() {
      return true;
    }
  } satisfies DiscoveryQueue;
  const fixture = await accountAuthFixture();
  const repositories = {
    accountAuth: fixture.repository
  } as unknown as Repositories;

  const container = await createWebContainer(
    {
      databaseUrl: "postgresql://db/slashwho",
      operatorAuth: {
        origin: "https://slashwho.example",
        sessionHashSecret: "s".repeat(32)
      },
      application: {
        BOT_API_KEY: "b".repeat(32),
        RATE_LIMIT_HASH_SECRET: "r".repeat(32),
        ANONYMOUS_SEARCHES_PER_HOUR: 10,
        BOT_SEARCHES_PER_HOUR: 60,
        PUBLIC_READS_PER_MINUTE: 300,
        TIER_SEARCHES_PER_HOUR: 6,
        FRESHNESS_HOURS: 24,
        FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
        DOSSIER_CHARACTER_CEILING: 50,
        DOSSIER_PROVIDER_CONCURRENCY: 4,
        NEGATIVE_CACHE_TTL_MS: 300_000
      },
      dossier: {
        raiderIoBaseUrl: "https://raider.io",
        raiderIoTimeoutMs: 10_000,
        blizzardClientId: "blizzard-client-id",
        blizzardClientSecret: "blizzard-client-secret",
        evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
      }
    },
    {
      createPool() {
        return pool;
      },
      async runMigrations() {
        events.push("migrate");
      },
      createRepositories() {
        events.push("repositories");
        return repositories;
      },
      createQueue() {
        return queue;
      },
      createSearchService() {
        events.push("service");
        return {} as never;
      },
      createRaiderIoGateway() {
        return {} as never;
      },
      createBlizzardGateway() {
        return {} as never;
      },
      createApplicantDossierService() {
        return {} as never;
      }
    }
  );

  expect(events).toEqual(["migrate", "repositories", "queue", "service"]);
  const signedIn = await container.accountAuth.signIn(
    operatorMutation({ email: accountEmail, password: operatorCredential })
  );
  expect(signedIn.principal).toMatchObject({
    kind: "account",
    email: accountEmail
  });
  expect(fixture.repository.issueSession).toHaveBeenCalledOnce();
  await expect(
    container.accountAuth.authenticate(
      new Request("https://slashwho.example", {
        headers: { authorization: `Bearer ${"b".repeat(32)}` }
      })
    )
  ).resolves.toEqual({ principal: { kind: "automation" } });
  await expect(container.ready()).resolves.toBe(true);
  expect(events.at(-1)).toBe("query");
});

it("exposes a dossier service built from server-only gateway dependencies", async () => {
  // Break caught: dossier routes could construct their own clients or lose the
  // shared repository/search dependencies needed to reuse discovery work.
  const pool = { async query() {}, async end() {} };
  const queue = {
    async start() {},
    async enqueue() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async enqueueFingerprintAdmission() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async promoteCharacterEvidence() {},
    async enqueueCharacterEvidence() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async work() {},
    async workFingerprintAdmissions() {},
    async workCharacterEvidence() {},
    async scheduleMaintenanceCleanup() {},
    async scheduleEvidenceResume() {},
    async scheduleApplicantSheetTick() {},
    async settledEvidenceJobIds() {
      return [];
    },
    async stop() {},
    isReady() {
      return true;
    }
  } satisfies DiscoveryQueue;
  const dossiers = {
    async start() {
      return {
        kind: "invalid" as const,
        code: "invalid_character_url" as const
      };
    },
    async addConnectedCharacter() {
      return {
        kind: "invalid" as const,
        code: "invalid_character_url" as const
      };
    },
    async addHistoricAlias() {
      return "added" as const;
    },
    async rejectConnectedCharacter() {
      return { kind: "missing" as const };
    },
    async undoConnectedCharacterRejection() {
      return { kind: "missing" as const };
    },
    async removeHistoricAlias() {
      return "removed" as const;
    },
    async readEvidenceRunProgress() {
      return [];
    },
    async readStored() {
      return { kind: "not_found" as const };
    },
    async readStatus() {
      return { kind: "not_found" as const };
    },
    async read() {
      return { kind: "not_ready" as const };
    },
    async readInitial() {
      return { kind: "not_ready" as const };
    },
    async readBossEvidence() {
      return { kind: "not_ready" as const };
    },
    async setConnectedCharacterExclusion() {
      return { kind: "updated" as const };
    },
    async removeConnectedCharacter() {
      return { kind: "removed" as const };
    },
    async refreshCharacter() {
      return { mode: "full" as const, lastCollectedAt: null, clearedTiers: 0 };
    },
    async rebuildCharacter() {
      return {
        mode: "rebuild" as const,
        lastCollectedAt: null,
        clearedTiers: 0
      };
    },
    async searchTier() {
      return { kind: "unknown_tier" as const };
    },
    async listRecentSearches() {
      return [];
    }
  };
  const raiderio = { getCharacter: vi.fn() };
  let searchRaiderIo: unknown;
  let searchLogger: unknown;
  let dossierRaiderIo: unknown;

  const container = await createWebContainer(
    {
      databaseUrl: "postgresql://db/slashwho",
      operatorAuth: {
        origin: "https://slashwho.example",
        sessionHashSecret: "s".repeat(32)
      },
      application: {
        BOT_API_KEY: "b".repeat(32),
        RATE_LIMIT_HASH_SECRET: "r".repeat(32),
        ANONYMOUS_SEARCHES_PER_HOUR: 10,
        BOT_SEARCHES_PER_HOUR: 60,
        PUBLIC_READS_PER_MINUTE: 300,
        TIER_SEARCHES_PER_HOUR: 6,
        FRESHNESS_HOURS: 24,
        FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
        DOSSIER_CHARACTER_CEILING: 50,
        DOSSIER_PROVIDER_CONCURRENCY: 4,
        NEGATIVE_CACHE_TTL_MS: 300_000
      },
      dossier: {
        raiderIoBaseUrl: "https://raider.io",
        raiderIoTimeoutMs: 10_000,
        blizzardClientId: "blizzard-client-id",
        blizzardClientSecret: "blizzard-client-secret",
        evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
      }
    },
    {
      createPool() {
        return pool;
      },
      async runMigrations() {},
      createRepositories() {
        return {} as Repositories;
      },
      createQueue() {
        return queue;
      },
      createSearchService(options) {
        searchRaiderIo = options.raiderio;
        searchLogger = options.logger;
        return {} as never;
      },
      createRaiderIoGateway() {
        return raiderio as never;
      },
      createBlizzardGateway() {
        return {} as never;
      },
      createApplicantDossierService(options) {
        dossierRaiderIo = options.raiderio;
        return dossiers;
      }
    }
  );

  expect(container.dossiers).toBe(dossiers);
  expect(searchRaiderIo).toBe(raiderio);
  expect(dossierRaiderIo).toBe(raiderio);
  // A search's swallowed failures are logged through the web logger (#861).
  expect(searchLogger).toBe(webLogger);
});

it("clears a rejected startup promise so the next request can recover", async () => {
  // Break caught: one transient migration/queue outage could poison every later request.
  let attempts = 0;
  const provider = createContainerProvider(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary_database_outage");
    return {
      searches: {} as never,
      dossiers: {} as never,
      botDossiers: {} as never,
      collectionMonitor: {} as never,
      accountAuth: {} as never,
      accountAdmin: {} as never,
      accountTokens: null,
      accountRegistration: {} as never,
      registrationHashSecret: "test",
      accountOrigin: "https://slashwho.example",
      characterIds: {} as never,
      async ready() {
        return true;
      },
      async close() {}
    };
  });

  await expect(provider()).rejects.toThrow("temporary_database_outage");
  await expect(provider()).resolves.toMatchObject({ searches: {} });
  expect(attempts).toBe(2);
});

it("wires a working onThrottle from both provider gateways to the web logger", async () => {
  // Break caught: the composition root could stop passing onThrottle to the
  // clients it constructs (or never wire it in the first place) with nothing
  // here to notice -- upstream throttling would then vanish from the logs.
  const pool = { async query() {}, async end() {} };
  const queue = {
    async start() {},
    async enqueue() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async enqueueFingerprintAdmission() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async promoteCharacterEvidence() {},
    async enqueueCharacterEvidence() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async work() {},
    async workFingerprintAdmissions() {},
    async workCharacterEvidence() {},
    async scheduleMaintenanceCleanup() {},
    async scheduleEvidenceResume() {},
    async scheduleApplicantSheetTick() {},
    async settledEvidenceJobIds() {
      return [];
    },
    async stop() {},
    isReady() {
      return true;
    }
  } satisfies DiscoveryQueue;
  let raiderIoOnThrottle:
    ((event: { retryAfterMs: number | undefined }) => void) | undefined;
  let raiderIoOnFailure: UpstreamFailureObserver | undefined;
  let blizzardOnFailure: UpstreamFailureObserver | undefined;
  let blizzardOnThrottle:
    ((event: { retryAfterMs: number | undefined }) => void) | undefined;

  await createWebContainer(
    {
      databaseUrl: "postgresql://db/slashwho",
      operatorAuth: {
        origin: "https://slashwho.example",
        sessionHashSecret: "s".repeat(32)
      },
      application: {
        BOT_API_KEY: "b".repeat(32),
        RATE_LIMIT_HASH_SECRET: "r".repeat(32),
        ANONYMOUS_SEARCHES_PER_HOUR: 10,
        BOT_SEARCHES_PER_HOUR: 60,
        PUBLIC_READS_PER_MINUTE: 300,
        TIER_SEARCHES_PER_HOUR: 6,
        FRESHNESS_HOURS: 24,
        FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
        DOSSIER_CHARACTER_CEILING: 50,
        DOSSIER_PROVIDER_CONCURRENCY: 4,
        NEGATIVE_CACHE_TTL_MS: 300_000
      },
      dossier: {
        raiderIoBaseUrl: "https://raider.io",
        raiderIoTimeoutMs: 10_000,
        blizzardClientId: "blizzard-client-id",
        blizzardClientSecret: "blizzard-client-secret",
        evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "k")
      }
    },
    {
      createPool() {
        return pool;
      },
      async runMigrations() {},
      createRepositories() {
        return {} as Repositories;
      },
      createQueue() {
        return queue;
      },
      createSearchService() {
        return {} as never;
      },
      createRaiderIoGateway(options) {
        raiderIoOnThrottle = options.onThrottle;
        raiderIoOnFailure = options.onFailure;
        return {} as never;
      },
      createBlizzardGateway(options) {
        blizzardOnThrottle = options.onThrottle;
        blizzardOnFailure = options.onFailure;
        return {} as never;
      },
      createApplicantDossierService() {
        return {} as never;
      }
    }
  );

  raiderIoOnThrottle?.({ retryAfterMs: 5_000 });
  blizzardOnThrottle?.({ retryAfterMs: undefined });

  expect(webLogger.info).toHaveBeenCalledWith({
    event: "upstream_throttle",
    provider: "raiderio",
    retryAfterMs: 5_000
  });
  expect(webLogger.info).toHaveBeenCalledWith({
    event: "upstream_throttle",
    provider: "blizzard",
    retryAfterMs: null
  });

  // And why a request failed (#895).
  raiderIoOnFailure?.({ callKind: "character", failureKind: "network" });
  blizzardOnFailure?.({ callKind: "achievements", failureKind: "network" });
  for (const provider of ["raiderio", "blizzard"])
    expect(webLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "upstream_failure",
        provider,
        keySource: "own",
        failureKind: "network"
      })
    );
});

it.each([
  { raiderIoAccessKey: "server-key", expected: "server-key" },
  { raiderIoAccessKey: undefined, expected: undefined }
])(
  "threads the configured Raider.IO access key into the shared gateway (%j)",
  async ({ raiderIoAccessKey, expected }) => {
    // Break caught: the server key could be parsed from the environment and
    // then never reach the client, leaving the shared gateway anonymous; or an
    // absent key could be forwarded as an empty access_key parameter.
    const pool = {
      async query() {
        return {};
      },
      async end() {}
    };
    const queue = {
      async start() {},
      async enqueue() {
        return "54f14e37-7df7-43db-91d5-21e797d1d145";
      },
      async enqueueFingerprintAdmission() {
        return "54f14e37-7df7-43db-91d5-21e797d1d145";
      },
      async promoteCharacterEvidence() {},
      async enqueueCharacterEvidence() {
        return "54f14e37-7df7-43db-91d5-21e797d1d145";
      },
      async work() {},
      async workFingerprintAdmissions() {},
      async workCharacterEvidence() {},
      async scheduleMaintenanceCleanup() {},
      async scheduleEvidenceResume() {},
      async scheduleApplicantSheetTick() {},
      async settledEvidenceJobIds() {
        return [];
      },
      async stop() {},
      isReady() {
        return true;
      }
    } satisfies DiscoveryQueue;
    let capturedAccessKey: string | undefined;
    let sawAccessKeyProperty = false;

    await createWebContainer(
      {
        databaseUrl: "postgresql://db/slashwho",
        operatorAuth: {
          origin: "https://slashwho.example",
          sessionHashSecret: "s".repeat(32)
        },
        application: {
          BOT_API_KEY: "b".repeat(32),
          RATE_LIMIT_HASH_SECRET: "r".repeat(32),
          ANONYMOUS_SEARCHES_PER_HOUR: 10,
          BOT_SEARCHES_PER_HOUR: 60,
          PUBLIC_READS_PER_MINUTE: 300,
          TIER_SEARCHES_PER_HOUR: 6,
          FRESHNESS_HOURS: 24,
          FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
          DOSSIER_CHARACTER_CEILING: 50,
          DOSSIER_PROVIDER_CONCURRENCY: 4,
          NEGATIVE_CACHE_TTL_MS: 300_000
        },
        dossier: {
          raiderIoBaseUrl: "https://raider.io",
          raiderIoTimeoutMs: 10_000,
          raiderIoAccessKey,
          blizzardClientId: "blizzard-client-id",
          blizzardClientSecret: "blizzard-client-secret",
          evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
        }
      },
      {
        createPool() {
          return pool;
        },
        async runMigrations() {},
        createRepositories() {
          return {} as Repositories;
        },
        createQueue() {
          return queue;
        },
        createSearchService() {
          return {} as never;
        },
        createRaiderIoGateway(options) {
          sawAccessKeyProperty = "accessKey" in options;
          capturedAccessKey = options.accessKey;
          return {} as never;
        },
        createBlizzardGateway() {
          return {} as never;
        },
        createApplicantDossierService() {
          return {} as never;
        }
      }
    );

    expect(sawAccessKeyProperty).toBe(true);
    expect(capturedAccessKey).toBe(expected);
  }
);

it.each([
  { blizzardBaseUrl: "http://127.0.0.1:4321" },
  { blizzardBaseUrl: undefined }
])(
  "threads the configured Blizzard base URL into the shared gateway (%j)",
  async ({ blizzardBaseUrl }) => {
    // Break caught (#654): BLIZZARD_BASE_URL could be parsed and then never
    // reach the client, so e2e dossier reads called live Blizzard.
    const queue = {
      async start() {},
      async enqueue() {
        return "54f14e37-7df7-43db-91d5-21e797d1d145";
      },
      async enqueueFingerprintAdmission() {
        return "54f14e37-7df7-43db-91d5-21e797d1d145";
      },
      async promoteCharacterEvidence() {},
      async enqueueCharacterEvidence() {
        return "54f14e37-7df7-43db-91d5-21e797d1d145";
      },
      async work() {},
      async workFingerprintAdmissions() {},
      async workCharacterEvidence() {},
      async scheduleMaintenanceCleanup() {},
      async scheduleEvidenceResume() {},
      async scheduleApplicantSheetTick() {},
      async settledEvidenceJobIds() {
        return [];
      },
      async stop() {},
      isReady() {
        return true;
      }
    } satisfies DiscoveryQueue;
    let captured: { baseUrl?: string | undefined } | undefined;

    await createWebContainer(
      {
        databaseUrl: "postgresql://db/slashwho",
        operatorAuth: {
          origin: "https://slashwho.example",
          sessionHashSecret: "s".repeat(32)
        },
        application: {
          BOT_API_KEY: "b".repeat(32),
          RATE_LIMIT_HASH_SECRET: "r".repeat(32),
          ANONYMOUS_SEARCHES_PER_HOUR: 10,
          BOT_SEARCHES_PER_HOUR: 60,
          PUBLIC_READS_PER_MINUTE: 300,
          TIER_SEARCHES_PER_HOUR: 6,
          FRESHNESS_HOURS: 24,
          FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
          DOSSIER_CHARACTER_CEILING: 50,
          DOSSIER_PROVIDER_CONCURRENCY: 4,
          NEGATIVE_CACHE_TTL_MS: 300_000
        },
        dossier: {
          raiderIoBaseUrl: "https://raider.io",
          raiderIoTimeoutMs: 10_000,
          blizzardClientId: "blizzard-client-id",
          blizzardClientSecret: "blizzard-client-secret",
          blizzardBaseUrl,
          evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
        }
      },
      {
        createPool() {
          return {
            async query() {
              return {};
            },
            async end() {}
          };
        },
        async runMigrations() {},
        createRepositories() {
          return {} as Repositories;
        },
        createQueue() {
          return queue;
        },
        createSearchService() {
          return {} as never;
        },
        createRaiderIoGateway() {
          return {} as never;
        },
        createBlizzardGateway(options) {
          captured = options;
          return {} as never;
        },
        createApplicantDossierService() {
          return {} as never;
        }
      }
    );

    expect(captured?.baseUrl).toBe(blizzardBaseUrl);
  }
);

it("rate limits the web's shared Blizzard client, not each dossier read", async () => {
  // Break caught (#673): the composition root could build the shared Blizzard
  // client without request limits, leaving only DOSSIER_PROVIDER_CONCURRENCY
  // to bound it. A concurrency cap does not bound a rate, so fast answers
  // would let the web overrun its share of the per-second allowance it
  // splits with the worker. Every answer here is instant, so only a
  // per-second limit can hold reads back.
  const queue = {
    async start() {},
    async enqueue() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async enqueueFingerprintAdmission() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async promoteCharacterEvidence() {},
    async enqueueCharacterEvidence() {
      return "54f14e37-7df7-43db-91d5-21e797d1d145";
    },
    async work() {},
    async workFingerprintAdmissions() {},
    async workCharacterEvidence() {},
    async scheduleMaintenanceCleanup() {},
    async scheduleEvidenceResume() {},
    async scheduleApplicantSheetTick() {},
    async settledEvidenceJobIds() {
      return [];
    },
    async stop() {},
    isReady() {
      return true;
    }
  } satisfies DiscoveryQueue;
  let blizzard: Pick<BlizzardGateway, "getCompletedAchievements"> | undefined;
  let apiReads = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request) => {
    if (String(input).endsWith("/token")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    apiReads += 1;
    return Response.json({ achievements: [] });
  };
  try {
    await createWebContainer(
      {
        databaseUrl: "postgresql://db/slashwho",
        operatorAuth: {
          origin: "https://slashwho.example",
          sessionHashSecret: "s".repeat(32)
        },
        application: {
          BOT_API_KEY: "b".repeat(32),
          RATE_LIMIT_HASH_SECRET: "r".repeat(32),
          ANONYMOUS_SEARCHES_PER_HOUR: 10,
          BOT_SEARCHES_PER_HOUR: 60,
          PUBLIC_READS_PER_MINUTE: 300,
          TIER_SEARCHES_PER_HOUR: 6,
          FRESHNESS_HOURS: 24,
          FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
          DOSSIER_CHARACTER_CEILING: 50,
          DOSSIER_PROVIDER_CONCURRENCY: 4,
          NEGATIVE_CACHE_TTL_MS: 300_000
        },
        dossier: {
          raiderIoBaseUrl: "https://raider.io",
          raiderIoTimeoutMs: 10_000,
          blizzardClientId: "blizzard-client-id",
          blizzardClientSecret: "blizzard-client-secret",
          blizzardBaseUrl: "http://127.0.0.1:4321",
          evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
        }
      },
      {
        createPool() {
          return {
            async query() {
              return {};
            },
            async end() {}
          };
        },
        async runMigrations() {},
        createRepositories() {
          return {} as Repositories;
        },
        createQueue() {
          return queue;
        },
        createSearchService() {
          return {} as never;
        },
        createRaiderIoGateway() {
          return {} as never;
        },
        createBlizzardGateway: createBlizzardClient,
        createApplicantDossierService(options) {
          blizzard = options.blizzard;
          return {} as never;
        }
      }
    );

    const limit = BLIZZARD_WEB_REQUEST_LIMITS.maxPerSecond;
    const reads = Array.from({ length: limit + 5 }, (_, index) =>
      blizzard!.getCompletedAchievements({
        region: "eu",
        realm: "silvermoon",
        name: `sentinel${String.fromCharCode(97 + index)}`
      })
    );
    await vi.waitFor(() => expect(apiReads).toBe(limit));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(apiReads).toBe(limit);

    await expect(Promise.all(reads)).resolves.toHaveLength(limit + 5);
    expect(apiReads).toBe(limit + 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function startupConfig(): Parameters<typeof createWebContainer>[0] {
  return {
    databaseUrl: "postgresql://Fakename:secret@db/slashwho",
    operatorAuth: {
      origin: "https://slashwho.example",
      sessionHashSecret: "s".repeat(32)
    },
    application: {
      BOT_API_KEY: "b".repeat(32),
      RATE_LIMIT_HASH_SECRET: "r".repeat(32),
      ANONYMOUS_SEARCHES_PER_HOUR: 10,
      BOT_SEARCHES_PER_HOUR: 60,
      PUBLIC_READS_PER_MINUTE: 300,
      TIER_SEARCHES_PER_HOUR: 6,
      FRESHNESS_HOURS: 24,
      FINGERPRINT_SWEEP_CADENCE_HOURS: 168,
      DOSSIER_CHARACTER_CEILING: 50,
      DOSSIER_PROVIDER_CONCURRENCY: 4,
      NEGATIVE_CACHE_TTL_MS: 300_000
    },
    dossier: {
      raiderIoBaseUrl: "https://raider.io",
      raiderIoTimeoutMs: 10_000,
      blizzardClientId: "blizzard-client-id",
      blizzardClientSecret: "blizzard-client-secret",
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
    }
  };
}

/**
 * Dependencies whose migration and queue start each advance a fake clock, so
 * the startup record's timings are exact.
 */
function timedStartupDependencies(
  clock: { ms: number },
  steps: {
    migrate?: () => void;
    queueStart?: () => void;
    query?: () => void;
  } = {}
) {
  const end = vi.fn(async () => {});
  const dependencies = {
    now: () => clock.ms,
    createPool() {
      return {
        async query() {
          steps.query?.();
          return {};
        },
        end
      };
    },
    async runMigrations() {
      clock.ms += 1_200;
      steps.migrate?.();
    },
    createRepositories() {
      return {
        accountAuth: {},
        evidence: {},
        runs: {}
      } as unknown as Repositories;
    },
    createQueue() {
      return {
        async start() {
          clock.ms += 300;
          steps.queueStart?.();
        },
        async stop() {}
      } as unknown as DiscoveryQueue;
    },
    createSearchService() {
      clock.ms += 50;
      return {} as never;
    },
    createRaiderIoGateway() {
      return {} as never;
    },
    createBlizzardGateway() {
      return {} as never;
    },
    createApplicantDossierService() {
      return {} as never;
    }
  } satisfies Parameters<typeof createWebContainer>[1];
  return { end, dependencies };
}

it("records one web_container_ready with the build, migration and queue start times (#865)", async () => {
  // Break caught: forty container starts on test left no record of what a
  // cold start cost or where the time went.
  vi.mocked(webLogger.info).mockClear();
  const clock = { ms: 10_000 };
  const { dependencies } = timedStartupDependencies(clock);

  await createWebContainer(startupConfig(), dependencies);

  expect(webLogger.info).toHaveBeenCalledExactlyOnceWith({
    event: "web_container_ready",
    durationMs: 1_550,
    migrationsMs: 1_200,
    queueStartMs: 300
  });
});

it("records web_container_failed with the failed stage and the error's class only (#865)", async () => {
  // Break caught: a container build that threw left the deploy's failed
  // health check with no structured reason.
  const cases = [
    {
      stage: "migrations",
      durationMs: 1_200,
      errorName: "Error",
      errorCode: "57P03",
      steps: {
        migrate: () => {
          throw Object.assign(
            new Error("connect ECONNREFUSED postgresql://Fakename:secret@db"),
            { code: "57P03" }
          );
        }
      }
    },
    {
      stage: "queue_start",
      durationMs: 1_500,
      errorName: "TypeError",
      errorCode: null,
      steps: {
        queueStart: () => {
          throw new TypeError("postgresql://Fakename:secret@db refused");
        }
      }
    }
  ];
  for (const { steps, ...expected } of cases) {
    vi.mocked(webLogger.warn).mockClear();
    vi.mocked(webLogger.info).mockClear();
    const { dependencies, end } = timedStartupDependencies({ ms: 0 }, steps);

    await expect(
      createWebContainer(startupConfig(), dependencies)
    ).rejects.toThrow();

    expect(webLogger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "web_container_failed",
      ...expected
    });
    expect(webLogger.info).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(webLogger.warn).mock.calls)).not.toMatch(
      /Fakename|postgresql:/
    );
  }
});

it("lets a failed readiness query reach the caller instead of swallowing it (#865)", async () => {
  // Break caught: `ready()` turned the database's error into `false`, so the
  // probe that failed could never say why.
  let fail = false;
  const { dependencies } = timedStartupDependencies(
    { ms: 0 },
    {
      query: () => {
        if (fail) throw Object.assign(new Error("down"), { code: "57P01" });
      }
    }
  );
  const container = await createWebContainer(startupConfig(), dependencies);

  await expect(container.ready()).resolves.toBe(true);
  fail = true;
  await expect(container.ready()).rejects.toMatchObject({ code: "57P01" });
});

it("gives the visitors' token cache to visitors' clients alone (#857)", async () => {
  // Break caught: the server's own clients picking up the cache would mix the
  // service's tokens with those of keys visitors supply.
  const { dependencies } = timedStartupDependencies({ ms: 0 });
  const blizzard = vi.fn<(options: object) => never>(() => ({}) as never);
  const warcraftLogs = vi.fn((options: { clientId: string }) => {
    void options;
    return {
      resolveCharacterById: async () =>
        ({ kind: "limitation", code: "not_found" }) as const
    };
  });
  const config = startupConfig();
  const container = await createWebContainer(
    {
      ...config,
      dossier: {
        ...config.dossier,
        warcraftLogs: { clientId: "own-id", clientSecret: "own-secret" }
      }
    },
    {
      ...dependencies,
      createBlizzardGateway: blizzard,
      createWarcraftLogsGateway: warcraftLogs
    }
  );
  await container.characterIds.resolve(1);
  await container.characterIds.resolve(1, {
    clientId: "visitor-id",
    clientSecret: "visitor-secret"
  });

  expect(blizzard).toHaveBeenCalledOnce();
  expect(blizzard.mock.calls[0]![0]).not.toHaveProperty("tokenCache");
  const [own, visitor] = warcraftLogs.mock.calls.map(([options]) => options);
  expect(own).toMatchObject({ clientId: "own-id" });
  expect(own).not.toHaveProperty("tokenCache");
  expect(visitor).toMatchObject({
    clientId: "visitor-id",
    tokenCache: visitorTokenCache()
  });
});
