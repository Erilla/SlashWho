import {
  BLIZZARD_WEB_REQUEST_LIMITS,
  createApplicantDossierService,
  createBotDossierService,
  createSearchService,
  databasePoolErrorLogger,
  discoveryQueueEventLoggers,
  logFailure,
  recordDatabasePoolCheckout,
  recordDatabasePoolExhaustion,
  recordVisitorTokenUse,
  failureReporter,
  throttleReporter,
  timeoutCounter,
  type ApplicantDossierService,
  type ApplicationConfig,
  type BotDossierService,
  type SearchService,
  type StructuredLogger,
  type TokenCache,
  type TokenUse,
  type UpstreamFailureObserver
} from "@slashwho/application";
import {
  createDiscoveryQueue,
  createExhaustionAwarePool,
  DATABASE_APPLICATION_NAMES,
  createPostgresRepositories,
  WEB_POOL_MAX,
  runMigrations,
  type CreateDiscoveryQueueOptions,
  type DiscoveryQueue,
  type Repositories
} from "@slashwho/database";
import { createRaiderIoClient, type RaiderIoGateway } from "@slashwho/raiderio";
import {
  createBlizzardClient,
  type BlizzardGateway,
  type RequestLimits
} from "@slashwho/blizzard";
import {
  createWarcraftLogsClient,
  type WarcraftLogsGateway
} from "@slashwho/warcraftlogs";
import type { Pool, PoolConfig } from "pg";
import { createAccountTokens } from "./account-tokens";
import { createAccountCredentials } from "./account-credentials";

import { loadWebConfig, type WebConfig } from "./config";
import {
  createCollectionMonitorService,
  type CollectionMonitorService
} from "./collection-monitor";
import { webLogger } from "./logger";
import { shareWebPool } from "./pool-counts";
import { sharedRequestTimings } from "./request-timings";
import { visitorTokenCache } from "./visitor-token-cache";
import {
  createCharacterIdResolver,
  type CharacterIdResolver
} from "./warcraft-logs-characters";
import { createAccountAuth, type AccountAuth } from "./operator-auth";

type WebPool = {
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
};

/**
 * How long a request waits for a database client before its read fails whole
 * with `db_pool_exhausted` (#819). pg's default of 0 waits forever, so a burst
 * of large dossiers would queue every later request behind them with no
 * bound. Five seconds is two orders of magnitude above a 14-character
 * gather (52 ms p50 on test), so it trips on real saturation, not on a slow
 * read.
 */
export const WEB_POOL_CONNECTION_TIMEOUT_MS = 5_000;

/**
 * Idle clients the web pool keeps however long the site is quiet (#823), so a
 * page's first request does not open a connection: account_session's one
 * query took 23 ms p50 after 15 s idle on test, against 5 ms warm. Two covers
 * that request and one beside it. pg-pool opens none ahead of need; `min`
 * only spares that many of the clients already opened from the idle timeout.
 */
export const WEB_POOL_MIN = 2;
/**
 * How long a client above `WEB_POOL_MIN` stays open unused, up from pg-pool's
 * 10 s, so a visitor reading one dossier finds the connections it opened
 * still there for the next. The connection budget already counts the web at
 * its `max`, so holding them longer takes nothing it had not allowed for.
 */
export const WEB_POOL_IDLE_TIMEOUT_MS = 300_000;
/**
 * Idle time before TCP probes a connection. A client that idles for hours
 * could otherwise outlive a peer that vanished without closing it, and hang
 * the request that used it next. Stated because pg passes 0, which leaves
 * the operating system's delay: two hours on Linux.
 */
export const WEB_POOL_KEEPALIVE_DELAY_MS = 60_000;

/**
 * The web pool's settings. `max` is sized in `@slashwho/database`'s
 * connection budget, against the PostgreSQL connection limit the web shares
 * with the worker and both pg-boss queues, through a deployment overlap.
 */
export function webPoolConfig(connectionString: string): PoolConfig {
  return {
    connectionString,
    application_name: DATABASE_APPLICATION_NAMES.web,
    max: WEB_POOL_MAX,
    connectionTimeoutMillis: WEB_POOL_CONNECTION_TIMEOUT_MS,
    min: WEB_POOL_MIN,
    idleTimeoutMillis: WEB_POOL_IDLE_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: WEB_POOL_KEEPALIVE_DELAY_MS
  };
}

/**
 * The web's pg-boss, named apart from its pool for `pg_stat_activity`, with
 * its `error` and `warning` events logged (#868). It only enqueues: the worker
 * supervises the queues and fires their schedules (#843).
 */
export function webQueueOptions(
  connectionString: string
): CreateDiscoveryQueueOptions {
  return {
    connectionString,
    applicationName: DATABASE_APPLICATION_NAMES.webQueue,
    enqueueOnly: true,
    ...discoveryQueueEventLoggers(
      webLogger,
      DATABASE_APPLICATION_NAMES.webQueue
    )
  };
}

export type WebContainer = Readonly<{
  searches: SearchService;
  dossiers: ApplicantDossierService;
  botDossiers: BotDossierService;
  collectionMonitor: CollectionMonitorService;
  accountAuth: AccountAuth;
  accountAdmin: Pick<
    Repositories["accountAuth"],
    "listAccounts" | "setRole" | "setActive" | "requirePasswordChange"
  >;
  accountTokens: ReturnType<typeof createAccountTokens> | null;
  accountCredentials?: ReturnType<typeof createAccountCredentials> | null;
  accountRegistration: Pick<
    Repositories["accountAuth"],
    "registerPending" | "admitRegistration"
  >;
  registrationHashSecret: string;
  accountOrigin: string;
  characterIds: CharacterIdResolver;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}>;

export type WebContainerDependencies = Readonly<{
  /** Monotonic milliseconds for the startup record; defaults to `performance.now`. */
  now?(): number;
  createPool(connectionString: string): WebPool;
  runMigrations(pool: WebPool): Promise<void>;
  createRepositories(pool: WebPool): Repositories;
  createQueue(connectionString: string): DiscoveryQueue;
  createSearchService(options: {
    repositories: Repositories;
    queue: Pick<DiscoveryQueue, "enqueue">;
    raiderio: Pick<RaiderIoGateway, "getCharacter">;
    config: ApplicationConfig;
    logger?: Pick<StructuredLogger, "info" | "warn">;
  }): SearchService;
  createRaiderIoGateway(options: {
    fetch: typeof globalThis.fetch;
    baseUrl: string;
    timeoutMs: number;
    accessKey?: string | undefined;
    onThrottle?(event: { retryAfterMs: number | undefined }): void;
    onFailure?: UpstreamFailureObserver;
  }): RaiderIoGateway;
  createBlizzardGateway(options: {
    fetch: typeof globalThis.fetch;
    clientId: string;
    clientSecret: string;
    baseUrl?: string | undefined;
    onThrottle?(event: { retryAfterMs: number | undefined }): void;
    onFailure?: UpstreamFailureObserver;
    onTimeout?(): void;
    requestLimits?: RequestLimits;
  }): BlizzardGateway;
  /** Defaults to the real client; only character-ID resolution uses it. */
  createWarcraftLogsGateway?(options: {
    fetch: typeof globalThis.fetch;
    clientId: string;
    clientSecret: string;
    baseUrl?: string;
    onThrottle?(event: { retryAfterMs: number | undefined }): void;
    onFailure?: UpstreamFailureObserver;
    onTimeout?(): void;
    tokenCache?: TokenCache;
    onTokenUse?(use: TokenUse): void;
  }): Pick<WarcraftLogsGateway, "resolveCharacterById">;
  createApplicantDossierService(options: {
    repositories: Pick<
      Repositories,
      | "snapshots"
      | "evidence"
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
    raiderio: Pick<RaiderIoGateway, "getCharacter">;
    config: ApplicationConfig;
    evidenceJobCredentialEncryptionKey: Buffer;
    onCacheEvent?: ((source: string, event: string) => void) | undefined;
    logger?: StructuredLogger;
  }): ApplicantDossierService;
}>;

/**
 * The web's pool: bounded by `webPoolConfig`, and reporting each timed-out
 * checkout to the request it belongs to, which is what lets a whole read fail
 * on a timeout a tolerant step swallowed. Every checkout's wait for a client
 * is charged to its request too, as `dbPoolWait*` (#879). Both go through the
 * process-wide attribution slot, so a pool built by either Next layer's copy
 * of this module reaches the request that is running. A dropped idle
 * connection is logged as `db_pool_error` rather than thrown (#868), and the
 * pool's counts go on each `process_stats` record (#823).
 */
export function createWebPool(connectionString: string): Pool {
  const pool = createExhaustionAwarePool(webPoolConfig(connectionString), {
    onError: databasePoolErrorLogger(webLogger, DATABASE_APPLICATION_NAMES.web),
    onExhausted: recordDatabasePoolExhaustion,
    onCheckout: recordDatabasePoolCheckout
  });
  shareWebPool(pool);
  return pool;
}

export const defaultWebContainerDependencies: WebContainerDependencies = {
  createPool: createWebPool,
  runMigrations: (pool) => runMigrations(pool as Pool),
  createRepositories: (pool) => createPostgresRepositories(pool as Pool),
  createQueue: (connectionString) =>
    createDiscoveryQueue(webQueueOptions(connectionString)),
  createSearchService,
  createRaiderIoGateway: createRaiderIoClient,
  createBlizzardGateway: createBlizzardClient,
  createApplicantDossierService
};

/** The step a container build was on when it failed, for `web_container_failed`. */
type ContainerBuildStage = "migrations" | "wiring" | "queue_start";

/**
 * Builds the web's container: pool, migrations, pg-boss and every service.
 * Each build leaves one record (#865): `web_container_ready` with the whole
 * build's `durationMs` and the `migrationsMs` and `queueStartMs` inside it,
 * or `web_container_failed` with the `stage` it was on and the error's class.
 *
 * The migration run stays even though `railway.web.toml`'s preDeployCommand
 * has already migrated: it is what migrates a local or e2e web started on its
 * own, and on a deployed web it is a journal check under the advisory lock.
 * `migrationsMs` measures what that check costs a cold start.
 */
export async function createWebContainer(
  config: WebConfig,
  dependencies: WebContainerDependencies = defaultWebContainerDependencies
): Promise<WebContainer> {
  const now = dependencies.now ?? (() => performance.now());
  const startedAt = now();
  const elapsedSince = (from: number) => Math.round(now() - from);
  let stage: ContainerBuildStage = "migrations";
  const pool = dependencies.createPool(config.databaseUrl);
  let queue: DiscoveryQueue | undefined;
  try {
    const migrationsStartedAt = now();
    await dependencies.runMigrations(pool);
    const migrationsElapsed = elapsedSince(migrationsStartedAt);
    stage = "wiring";
    const repositories = dependencies.createRepositories(pool);
    const accountAuth = createAccountAuth({
      repository: repositories.accountAuth,
      config: config.application,
      ...config.operatorAuth
    });
    const accountTokens = config.accountMail
      ? createAccountTokens({
          repositories,
          tokenHashSecret: config.application.RATE_LIMIT_HASH_SECRET,
          encryptionKey: config.accountMail.encryptionKey,
          origin: config.operatorAuth.origin,
          from: config.accountMail.from
        })
      : null;
    const accountCredentials =
      config.accountCredentialEncryptionKey && repositories.accountCredentials
        ? createAccountCredentials(
            repositories.accountCredentials,
            config.accountCredentialEncryptionKey
          )
        : null;
    const collectionMonitor = createCollectionMonitorService({
      evidence: repositories.evidence,
      runs: repositories.runs
    });
    const initializedQueue = dependencies.createQueue(config.databaseUrl);
    queue = initializedQueue;
    stage = "queue_start";
    const queueStartedAt = now();
    await initializedQueue.start();
    const queueStartElapsed = elapsedSince(queueStartedAt);
    stage = "wiring";
    const raiderio = dependencies.createRaiderIoGateway({
      fetch: globalThis.fetch,
      baseUrl: config.dossier.raiderIoBaseUrl,
      timeoutMs: config.dossier.raiderIoTimeoutMs,
      accessKey: config.dossier.raiderIoAccessKey,
      onThrottle: throttleReporter(webLogger, "raiderio"),
      onFailure: failureReporter(webLogger, "raiderio")
    });
    const searches = dependencies.createSearchService({
      repositories,
      queue: initializedQueue,
      raiderio,
      config: config.application,
      logger: webLogger
    });
    const dossiers = dependencies.createApplicantDossierService({
      repositories,
      search: searches,
      queue: initializedQueue,
      blizzard: dependencies.createBlizzardGateway({
        fetch: globalThis.fetch,
        clientId: config.dossier.blizzardClientId,
        clientSecret: config.dossier.blizzardClientSecret,
        baseUrl: config.dossier.blizzardBaseUrl,
        onThrottle: throttleReporter(webLogger, "blizzard"),
        onFailure: failureReporter(webLogger, "blizzard"),
        onTimeout: timeoutCounter("blizzard"),
        requestLimits: BLIZZARD_WEB_REQUEST_LIMITS
      }),
      raiderio,
      config: config.application,
      evidenceJobCredentialEncryptionKey:
        config.dossier.evidenceJobCredentialEncryptionKey,
      logger: webLogger
    });
    const botDossiers = createBotDossierService({
      repositories,
      search: searches,
      dossiers,
      queue: initializedQueue,
      logger: webLogger,
      config: config.application
    });
    const createWarcraftLogsGateway =
      dependencies.createWarcraftLogsGateway ?? createWarcraftLogsClient;
    const characterIds = createCharacterIdResolver({
      credentials: config.dossier.warcraftLogs,
      createGateway: (credentials, keySource) =>
        createWarcraftLogsGateway({
          fetch: globalThis.fetch,
          ...credentials,
          onThrottle: throttleReporter(webLogger, "warcraftlogs"),
          onFailure: failureReporter(webLogger, "warcraftlogs", keySource),
          onTimeout: timeoutCounter("warcraftlogs"),
          // The server's own gateway is built once and keeps its own token.
          ...(keySource === "visitor"
            ? {
                tokenCache: visitorTokenCache(),
                onTokenUse: recordVisitorTokenUse
              }
            : {})
        })
    });
    sharedRequestTimings().storeIn(repositories.webRequestTimings);
    webLogger.info({
      event: "web_container_ready",
      durationMs: elapsedSince(startedAt),
      migrationsMs: migrationsElapsed,
      queueStartMs: queueStartElapsed
    });
    return {
      searches,
      dossiers,
      botDossiers,
      collectionMonitor,
      accountAuth,
      accountAdmin: repositories.accountAuth,
      accountTokens,
      accountCredentials,
      accountRegistration: repositories.accountAuth,
      registrationHashSecret: config.application.RATE_LIMIT_HASH_SECRET,
      accountOrigin: config.operatorAuth.origin,
      characterIds,
      // A failed query rejects rather than answering `false`, so `/ready`
      // can say why it failed (#865).
      async ready() {
        await pool.query("SELECT 1");
        return true;
      },
      async close() {
        await Promise.allSettled([
          initializedQueue.stop({ graceful: true, timeoutMs: 5_000 }),
          pool.end()
        ]);
      }
    };
  } catch (error) {
    // Class and code only: a connection error's message can carry the
    // database URL.
    logFailure(
      webLogger,
      {
        event: "web_container_failed",
        stage,
        durationMs: elapsedSince(startedAt)
      },
      error
    );
    await Promise.allSettled([
      ...(queue ? [queue.stop({ graceful: false, timeoutMs: 5_000 })] : []),
      pool.end()
    ]);
    throw error;
  }
}

/** Where a provider keeps the one container it builds. */
export type ContainerSlot = { promise?: Promise<WebContainer> | undefined };

export function createContainerProvider(
  factory: () => Promise<WebContainer>,
  slot: ContainerSlot = {}
): () => Promise<WebContainer> {
  return () => {
    slot.promise ??= factory().catch((error: unknown) => {
      slot.promise = undefined;
      throw error;
    });
    return slot.promise;
  };
}

const sharedContainerKey = Symbol.for("slashwho.web.container");

/**
 * The process-wide slot for the web's container. Next bundles the proxy
 * (`proxy.ts`) in its own layer, with its own copy of this module, and loads
 * it with a plain `require` in the same process. A module-level singleton
 * would give that copy a second container: a second pool and pg-boss queue,
 * which the connection budget does not count, and a second migration run.
 * Keyed on `globalThis` through `Symbol.for`, every copy shares one (#819).
 *
 * In `next dev` the slot also outlives a hot reload, so the container built
 * before an edit to its wiring keeps serving until the dev server restarts.
 */
export function sharedContainerSlot(
  target: object = globalThis
): ContainerSlot {
  const holder = target as Record<symbol, ContainerSlot | undefined>;
  return (holder[sharedContainerKey] ??= {});
}

export const getContainer = createContainerProvider(
  () => createWebContainer(loadWebConfig()),
  sharedContainerSlot()
);
