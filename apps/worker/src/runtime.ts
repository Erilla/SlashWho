import { hkdfSync } from "node:crypto";
import { enqueueFingerprintAdmissionEvidence } from "./fingerprint-admission-evidence";
import {
  createApplicantEvidenceJobHandler,
  cleanupExpired,
  createDiscoveryJobHandler,
  recoverPendingSearches,
  recoverStrandedContinuations,
  recoverAbandonedEvidenceRuns,
  resumeWaitingEvidence,
  fullEvidencePhasePlan,
  attributeThrottlesTo,
  timeoutCounter,
  decryptCredential,
  failureReporter,
  throttleReporter,
  databasePoolErrorLogger,
  discoveryQueueEventLoggers,
  logFailure,
  createProcessStatsSampler,
  createWorkTracker,
  defaultWorkUsageSources,
  type ProcessStatsSampler,
  type DiscoveryJobHandler,
  type DiscoveryJobHandlerOptions,
  type DiscoveryLogger,
  type DiscoveryRunNotifier,
  type EvidenceRunNotifier,
  type FingerprintAlertNotifier
} from "@slashwho/application";
import {
  createBlizzardClient,
  createFingerprintParserPool,
  type ParserFallback,
  type ParserThreadDeath,
  type ParserThreadUsage
} from "@slashwho/blizzard";
import {
  collectCharacterEvidenceQueueName,
  createDatabasePool,
  createDiscoveryQueue,
  DATABASE_APPLICATION_NAMES,
  evidenceRunPriority,
  createPostgresRepositories,
  DiscoveryQueueStopTimeoutError,
  discoverCharacterQueueName,
  fingerprintAdmissionQueueName,
  runMigrations,
  WORKER_POOL_MAX,
  type CreateDiscoveryQueueOptions,
  type DiscoveryQueue,
  type Repositories
} from "@slashwho/database";
import { type RaiderIoGateway as DiscoveryRaiderIoGateway } from "@slashwho/domain";
import {
  createRaiderIoClient,
  type RaiderIoGateway as EvidenceRaiderIoGateway
} from "@slashwho/raiderio";
import {
  createWarcraftLogsClient,
  type WarcraftLogsGateway
} from "@slashwho/warcraftlogs";
import type { Pool, PoolConfig } from "pg";
import { notifyGroupMerges, notifyGroupRejoins } from "@slashwho/application";

import { createApplicantSheetClient } from "./applicant-sheet";
import {
  POLL_DEFERRAL_REASONS,
  deferralFailureLog,
  noDeferrals,
  type PollDeferralReason
} from "./applicant-deferrals";
import { decodeApplicantIdentity } from "./applicant-identity";
import {
  closeStaleApplicantApplications,
  linkApplicantApplications,
  settleApplicantApplications
} from "./applicant-links";
import {
  drainApplicantIntents,
  isApplicantPollDue,
  pollApplicantSheet,
  wasSuppressedAt
} from "./applicant-watcher";
import type { WorkerConfig } from "./config";
import { type Clock, elapsedMs, monotonicClock } from "./cycle-log";
import {
  AccountMailStopTimeoutError,
  startAccountMailWorker
} from "./account-mail";
import type { WorkerHealth, WorkerHealthProbe } from "./health-server";
import {
  announceNewApplicantIntents,
  createDiscoveryRunNotifier,
  createEvidenceRunNotifier,
  createFingerprintAlertNotifier
} from "./notifiers";
import {
  ANNOUNCEMENT_DRAIN_TIMEOUT_MS,
  createAnnouncementQueue,
  type AnnouncementQueue
} from "./announcement-queue";

// Ciphertext for an abandoned evidence run's WCL credentials should not
// outlive the run by more than this window. Normal completion (`publish` or
// `fail`) clears these columns immediately; this is only the backstop for a
// job that never reaches either.
const STALE_EVIDENCE_CREDENTIAL_RETENTION_MS = 60 * 60_000;
/**
 * A still-active run keeps its credentials for longer, because it may simply
 * be waiting: a points-budget refusal defers a run for up to five attempts of
 * 1800 seconds, so a live run can legitimately be 2.5 hours old. Stripping it
 * mid-flight does not fail the run -- it falls back to the worker's shared
 * account and spends the wrong allowance on a visitor's dossier.
 */
const STALE_ACTIVE_EVIDENCE_CREDENTIAL_RETENTION_MS = 6 * 60 * 60_000;
/**
 * The far backstop: a run older than this is released whatever the queue says
 * about it, so it has to clear the longest life a *healthy* run can have. The
 * evidence queue allows five attempts, each able to occupy its full
 * 1800-second expiry and to wait up to another 1800 seconds before the next,
 * and `started_at` is stamped on the first claim and never advanced -- so a
 * run working normally through a points-budget deferral chain can measure
 * close to five hours old. Eight hours leaves three hours of margin.
 *
 * Almost nothing reaches this. A run that was enqueued is judged by whether
 * its job can still run, and one that was never touched by the orphan cutoff
 * below.
 */
const ABANDONED_EVIDENCE_RUN_RETENTION_MS = 8 * 60 * 60_000;
/**
 * How long a run's recorded cost is kept: an evidence attempt's points spend
 * (#342) and a discovery cycle's figures (#883). Four weeks, and
 * deliberately weeks rather than years: the question this table answers is
 * always "what does a run cost *now*", and a row older than this describes a
 * configuration that no longer runs. Keeping those would re-open the trap the
 * table was built to close -- a budget re-derived from measurements of a
 * deployment nobody is running any more.
 */
const RUN_COST_RETENTION_MS = 28 * 24 * 60 * 60_000;
/** How long the web's hourly request timings are kept (#867): as long. */
const WEB_REQUEST_TIMING_RETENTION_MS = RUN_COST_RETENTION_MS;
/**
 * How long a run nothing has ever touched -- no job id, never claimed -- may
 * stay active before recovery releases it. `reserve` inserts the row and
 * `markEnqueued` follows within milliseconds, so a run still in that gap after
 * fifteen minutes is orphaned with near-certainty: its reserving process died
 * before `enqueue` returned.
 *
 * Such a run cannot be deferred and cannot be mid-collection, so the long
 * backstop above buys nothing here and costs a character most of a working
 * day. The margin is against clock skew and a pathologically slow enqueue, not
 * against a deferral chain.
 */
const ORPHANED_EVIDENCE_RESERVATION_MS = 15 * 60_000;
/**
 * How many active runs one tick inspects. Deliberately not
 * `evidenceResumeSweepLimit`: that bounds reserve-and-enqueue work, while this
 * bounds two cheap reads, and sharing it would let a backlog of legitimately
 * queued characters hide an abandoned run behind them indefinitely.
 */
const ABANDONED_EVIDENCE_SCAN_LIMIT = 200;

type RuntimePool = {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
};

export type WorkerRuntimeDependencies = {
  startAccountMailWorker?: typeof startAccountMailWorker;
  /**
   * Measures the process for `worker_process` (#877): one sampler for the
   * five-minute tick, and one per discovery cycle. Real by default.
   */
  createProcessStatsSampler?: () => ProcessStatsSampler;
  /** Times each background cycle; monotonic by default. */
  clock?: Clock;
  /** `logger` receives the pool's dropped idle connections (#868). */
  createPool: (
    connectionString: string,
    applicationName?: string,
    logger?: DiscoveryLogger
  ) => RuntimePool;
  runMigrations: (pool: RuntimePool) => Promise<void>;
  createRepositories: (pool: RuntimePool) => Repositories;
  /** `logger` receives pg-boss's `error` and `warning` events (#868). */
  createQueue: (
    connectionString: string,
    applicationName?: string,
    logger?: DiscoveryLogger
  ) => DiscoveryQueue;
  createGateway: (
    config: WorkerConfig,
    logger?: DiscoveryLogger
  ) => DiscoveryRaiderIoGateway &
    Pick<EvidenceRaiderIoGateway, "getMythicBossRankings">;
  createEvidenceGateway: (
    config: WorkerConfig,
    logger?: DiscoveryLogger
  ) => Pick<WarcraftLogsGateway, "getFirstKillReports" | "getRateLimit"> &
    Partial<
      Pick<
        WarcraftLogsGateway,
        "resolveCharacter" | "resolveCharacterById" | "getRateLimitWithIdentity"
      >
    >;
  createFingerprintIntegration?: (
    config: WorkerConfig,
    logger?: DiscoveryLogger
  ) => FingerprintIntegration;
  createFingerprintAlertNotifier?: (
    config: WorkerConfig,
    logger?: DiscoveryLogger
  ) => FingerprintAlertNotifier;
  /** Run announcements go out on `announcements`, never on the job (#875). */
  createDiscoveryRunNotifier?: (
    config: WorkerConfig,
    announcements: AnnouncementQueue
  ) => DiscoveryRunNotifier;
  createEvidenceRunNotifier?: (
    config: WorkerConfig,
    announcements: AnnouncementQueue
  ) => EvidenceRunNotifier;
  createHandler: (options: DiscoveryJobHandlerOptions) => DiscoveryJobHandler;
  createEvidenceHandler: typeof createApplicantEvidenceJobHandler;
  sleep: (milliseconds: number) => Promise<void>;
};

export type WorkerRuntime = {
  health(): Promise<WorkerHealth>;
  probe(): Promise<WorkerHealthProbe>;
  stop(): Promise<void>;
};

const workerQueueNames = [
  discoverCharacterQueueName,
  fingerprintAdmissionQueueName,
  collectCharacterEvidenceQueueName
];

async function readWorkerHealthProbe(
  pool: RuntimePool
): Promise<Omit<WorkerHealthProbe, "ready">> {
  const result = await pool.query(
    `SELECT
       CASE
         WHEN MAX(completed_at) IS NULL THEN NULL
         ELSE GREATEST(
           0,
           EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - MAX(completed_at))) * 1000
         )
       END AS last_successful_run_age_ms,
       (
         SELECT COUNT(*)
         FROM pgboss.job
         WHERE name = ANY($1::text[])
           AND state < 'active'
       ) AS queue_depth
     FROM discovery_runs
     WHERE status = 'complete'`,
    [workerQueueNames]
  );
  const row = result.rows[0];
  const ageValue = row?.last_successful_run_age_ms;
  const depthValue = row?.queue_depth;
  const lastSuccessfulRunAgeMs =
    ageValue === null || ageValue === undefined ? null : Number(ageValue);
  const queueDepth = Number(depthValue);
  if (
    (lastSuccessfulRunAgeMs !== null &&
      (!Number.isFinite(lastSuccessfulRunAgeMs) ||
        lastSuccessfulRunAgeMs < 0)) ||
    !Number.isInteger(queueDepth) ||
    queueDepth < 0
  ) {
    throw new Error("worker_health_probe_invalid");
  }
  return { lastSuccessfulRunAgeMs, queueDepth };
}

export type QueueDepth = {
  /** Everything not yet active: `ready + deferred`. */
  depth: number;
  /** From the oldest waiting job's enqueue, deferred jobs included. */
  oldestWaitMs: number | null;
  /** Waiting and runnable now: `start_after` has passed. */
  ready: number;
  /** Waiting for a future `start_after`, such as a points-budget retry. */
  deferred: number;
  /** Running now. */
  active: number;
  /** From the oldest ready job's `start_after`, when it became runnable. */
  oldestReadyWaitMs: number | null;
};

const idleQueueDepth: QueueDepth = {
  depth: 0,
  oldestWaitMs: null,
  ready: 0,
  deferred: 0,
  active: 0,
  oldestReadyWaitMs: null
};

// Counts only, never a payload or singleton key: a job's data carries a
// character key, and this record exists to be kept and read over time.
// `depth` and `oldestWaitMs` keep their #509 meaning (anything not yet
// active, aged from enqueue) so existing dashboards still read. The split
// (#876) separates runnable backlog from deliberate deferral, such as a
// points refusal's future `start_after`, and says whether a slot is busy.
// It reads pgboss.job rather than pgboss.queue's counters, which only a
// supervising instance refreshes on its monitor interval.
export async function readQueueDepths(
  pool: RuntimePool
): Promise<Record<string, QueueDepth>> {
  const result = await pool.query(
    `SELECT
       name,
       COUNT(*) FILTER (WHERE state < 'active') AS depth,
       EXTRACT(EPOCH FROM (
         CURRENT_TIMESTAMP - MIN(created_on) FILTER (WHERE state < 'active')
       )) * 1000 AS oldest_wait_ms,
       COUNT(*) FILTER (
         WHERE state < 'active' AND start_after <= CURRENT_TIMESTAMP
       ) AS ready,
       COUNT(*) FILTER (
         WHERE state < 'active' AND start_after > CURRENT_TIMESTAMP
       ) AS deferred,
       COUNT(*) FILTER (WHERE state = 'active') AS active,
       EXTRACT(EPOCH FROM (
         CURRENT_TIMESTAMP - MIN(start_after) FILTER (
           WHERE state < 'active' AND start_after <= CURRENT_TIMESTAMP
         )
       )) * 1000 AS oldest_ready_wait_ms
     FROM pgboss.job
     WHERE name = ANY($1::text[])
       AND state <= 'active'
     GROUP BY name`,
    [workerQueueNames]
  );
  const queues: Record<string, QueueDepth> = Object.fromEntries(
    workerQueueNames.map((name) => [name, { ...idleQueueDepth }])
  );
  for (const row of result.rows) {
    const name = row?.name;
    const counts = {
      depth: Number(row?.depth),
      ready: Number(row?.ready),
      deferred: Number(row?.deferred),
      active: Number(row?.active)
    };
    const oldestWaitMs = optionalAge(row?.oldest_wait_ms);
    const oldestReadyWaitMs = optionalAge(row?.oldest_ready_wait_ms);
    if (
      typeof name !== "string" ||
      !(name in queues) ||
      Object.values(counts).some(
        (count) => !Number.isInteger(count) || count < 0
      ) ||
      counts.depth !== counts.ready + counts.deferred ||
      oldestWaitMs === undefined ||
      oldestReadyWaitMs === undefined ||
      (oldestWaitMs === null) !== (counts.depth === 0) ||
      (oldestReadyWaitMs === null) !== (counts.ready === 0)
    ) {
      throw new Error("worker_queue_depth_invalid");
    }
    queues[name] = {
      depth: counts.depth,
      oldestWaitMs,
      ready: counts.ready,
      deferred: counts.deferred,
      active: counts.active,
      oldestReadyWaitMs
    };
  }
  return queues;
}

/**
 * A rounded age, null when the aggregate had no rows and undefined when it
 * is not a number. Clamped here rather than with SQL GREATEST, which would
 * turn an absent age into 0; a small negative is clock skew, not an error.
 */
function optionalAge(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  const age = Number(value);
  return Number.isFinite(age) ? Math.max(0, Math.round(age)) : undefined;
}

/**
 * Limits on the worker's single Blizzard client, which discovery sweeps and
 * evidence runs share, so they bound the process rather than one caller.
 * Blizzard allows the credentials 100 requests a second and the web service
 * spends the same allowance, so the worker takes two fifths of it; the web's
 * own limiter (BLIZZARD_WEB_REQUEST_LIMITS) takes another fifth, and the
 * runtime test holds the sum to 80. The rate limit, not the concurrency, is
 * what bounds that share: 10 in flight at a pessimistic 100 ms would be 100 a
 * second. The concurrency is sized to reach the limit instead: at 40 a second
 * and 6 in flight, a measured full run managed only 24 a second, because 6
 * reads at the 219 ms mean it saw cannot go faster (#655). 10 in flight reaches
 * about 45 a second at that mean, so the limit binds in normal running and the
 * worker spends its full share rather than only when Blizzard is fast. Both are
 * per process, which is per credential only while the worker runs one
 * replica. See
 * docs/research/2026-09-26-issue-549-blizzard-sweep-concurrency.md.
 */
export const BLIZZARD_WORKER_REQUEST_LIMITS = {
  maxConcurrent: 10,
  maxPerSecond: 40
} as const;

/**
 * Threads that parse the achievements bodies. A sweep tops out near 25 reads a
 * second on one thread, about 60 ms of CPU for each 1.9 MB body under load
 * (#718); the container has 8 CPUs, so four leave the main thread, the database
 * and the other jobs their share.
 */
export const FINGERPRINT_PARSER_THREADS = 4;

export type FingerprintIntegration = Pick<
  DiscoveryJobHandlerOptions,
  "blizzardGateway" | "fingerprint"
> & {
  /** Ends the parser threads; the worker calls it once the queue has drained. */
  closeFingerprintParser?: () => Promise<void>;
  /** Parses the threads still owe, for `worker_process` (#877). */
  fingerprintParserPending?: () => number;
  /** The threads' cumulative loop time, for `discovery_run` (#959). */
  fingerprintParserUsage?: () => ParserThreadUsage;
};

/**
 * How often each parser loss or fallback reason may be logged. A pool that
 * cannot start threads falls back, or loses a thread, on every body a sweep
 * reads -- 25 a second -- so after the first record of a reason the rest wait
 * out the interval and the next one counts them in `suppressed`. A count still
 * held when the worker stops is never logged.
 */
export const FINGERPRINT_PARSER_LOG_INTERVAL_MS = 60_000;

/**
 * The parser pool's loss and fallback records (#871): a closed reason, the
 * error's `errorFields` (never its message, which can carry a path), the exit
 * code where the thread exited, and what the pool still holds. Never the body
 * being parsed.
 */
export function fingerprintParserReporters(
  logger: DiscoveryLogger | undefined,
  now: () => number = Date.now
): {
  onThreadDeath: (death: ParserThreadDeath) => void;
  onFallback: (fallback: ParserFallback) => void;
} {
  const windows = new Map<string, { loggedAt: number; suppressed: number }>();
  // The number of records this one stands for that were not logged, or
  // `undefined` while the reason's interval has not run out.
  function admit(key: string): number | undefined {
    const at = now();
    const window = windows.get(key);
    if (window && at - window.loggedAt < FINGERPRINT_PARSER_LOG_INTERVAL_MS) {
      window.suppressed += 1;
      return undefined;
    }
    windows.set(key, { loggedAt: at, suppressed: 0 });
    return window?.suppressed ?? 0;
  }

  return {
    onThreadDeath({ reason, error, exitCode, ...pool }) {
      const suppressed = admit(`thread_died:${reason}`);
      if (suppressed === undefined) return;
      const record = {
        event: "fingerprint_parser_thread_died",
        reason,
        exitCode,
        ...pool,
        suppressed
      };
      if (reason === "thread_error") logFailure(logger, record, error);
      else logger?.warn({ ...record, errorName: null, errorCode: null });
    },
    onFallback({ reason, error, ...pool }) {
      const suppressed = admit(`fallback:${reason}`);
      if (suppressed === undefined) return;
      logFailure(
        logger,
        { event: "fingerprint_parser_fallback", reason, ...pool, suppressed },
        error
      );
    }
  };
}

export function createFingerprintIntegration(
  config: WorkerConfig,
  logger?: DiscoveryLogger
): FingerprintIntegration {
  const parserPool = createFingerprintParserPool(
    FINGERPRINT_PARSER_THREADS,
    fingerprintParserReporters(logger)
  );
  return {
    closeFingerprintParser: () => parserPool.close(),
    fingerprintParserPending: () => parserPool.pendingParses(),
    fingerprintParserUsage: () => parserPool.threadUsage(),
    blizzardGateway: createBlizzardClient({
      fetch: globalThis.fetch,
      clientId: config.blizzardClientId,
      clientSecret: config.blizzardClientSecret,
      baseUrl: config.blizzardBaseUrl,
      onThrottle: throttleReporter(logger, "blizzard"),
      onFailure: failureReporter(logger, "blizzard"),
      onTimeout: timeoutCounter("blizzard"),
      requestLimits: BLIZZARD_WORKER_REQUEST_LIMITS,
      fingerprintParser: parserPool
    }),
    fingerprint: {
      requestCap: config.blizzardSweepRequestCap,
      firstCycleRequestCap: config.blizzardSweepFirstCycleCap,
      // The sweep offers as many reads as the client will run at once; the
      // client, not the sweep, holds the line.
      readConcurrency: BLIZZARD_WORKER_REQUEST_LIMITS.maxConcurrent,
      hourlyBudget: config.blizzardHourlyRequestBudget,
      cadenceMs: config.fingerprintSweepCadenceHours * 60 * 60 * 1_000,
      minimumCommon: config.fingerprintMinimumCommon,
      minimumIdenticalPercent: config.fingerprintMinimumIdenticalPercent
    }
  };
}

/**
 * The worker's own Raider.IO client. It receives the server-configured access
 * key when one is set, but the shared client attaches it only to official
 * /api/v1 requests. There is no visitor on this path to supply a key of their
 * own.
 */
export function createRaiderIoGateway(
  config: WorkerConfig,
  logger?: DiscoveryLogger
): DiscoveryRaiderIoGateway &
  Pick<EvidenceRaiderIoGateway, "getMythicBossRankings"> {
  return createRaiderIoClient({
    fetch: globalThis.fetch,
    baseUrl: config.raiderIoBaseUrl,
    timeoutMs: config.raiderIoTimeoutMs,
    accessKey: config.raiderIoAccessKey,
    onThrottle: throttleReporter(logger, "raiderio"),
    onFailure: failureReporter(logger, "raiderio")
  });
}

/**
 * The shared Warcraft Logs client. `baseUrl` moves both the OAuth token and the
 * GraphQL requests; unset, they go to warcraftlogs.com.
 */
export function createEvidenceGateway(
  config: WorkerConfig,
  logger?: DiscoveryLogger
): WarcraftLogsGateway {
  return createWarcraftLogsClient({
    fetch: globalThis.fetch,
    clientId: config.warcraftLogsClientId,
    clientSecret: config.warcraftLogsClientSecret,
    baseUrl: config.warcraftLogsBaseUrl,
    onThrottle: throttleReporter(logger, "warcraftlogs"),
    onFailure: failureReporter(logger, "warcraftlogs"),
    onTimeout: timeoutCounter("warcraftlogs")
  });
}

export function createAccountWarcraftLogsResolver(
  repository:
    | {
        get(
          accountId: string,
          provider: "warcraftlogs"
        ): Promise<{ encryptedPayload: string | null; version: number } | null>;
      }
    | undefined,
  masterKey: Buffer | undefined
) {
  return async (accountId: string, credentialVersion: number) => {
    if (!masterKey) return null;
    // The repository get joins the active, verified account. A disabled owner
    // therefore has no usable record, even while the run remains queued.
    const row = await repository?.get(accountId, "warcraftlogs");
    if (!row?.encryptedPayload || row.version !== credentialVersion)
      return null;
    const key = Buffer.from(
      hkdfSync("sha256", masterKey, "", "account-provider-credentials-v1", 32)
    );
    const values: unknown = JSON.parse(
      decryptCredential(row.encryptedPayload, key)
    );
    if (
      !values ||
      typeof values !== "object" ||
      !("clientId" in values) ||
      !("clientSecret" in values) ||
      typeof values.clientId !== "string" ||
      typeof values.clientSecret !== "string"
    )
      return null;
    return {
      values: { clientId: values.clientId, clientSecret: values.clientSecret },
      version: row.version
    };
  };
}

/**
 * The worker's pool settings. `max` is sized in `@slashwho/database`'s
 * connection budget. The acquisition timeout (since #451) stays: without it a
 * job whose checkout never comes back would hold its pg-boss slot and
 * heartbeat until the job expired, where a timed-out checkout fails the
 * attempt and pg-boss retries it. It stays an untyped pg error: the worker
 * has no response to shape, and its retry handling already sees this one.
 * Ten seconds rather than the web's five because no reader is waiting.
 */
export function workerPoolConfig(
  connectionString: string,
  applicationName: string | undefined
): PoolConfig {
  return {
    connectionString,
    application_name: applicationName,
    max: WORKER_POOL_MAX,
    connectionTimeoutMillis: 10_000
  };
}

/** The worker's pg-boss, with its `error` and `warning` logged (#868). */
export function workerQueueOptions(
  connectionString: string,
  applicationName: string | undefined,
  logger: DiscoveryLogger | undefined
): CreateDiscoveryQueueOptions {
  return {
    connectionString,
    applicationName,
    ...discoveryQueueEventLoggers(
      logger,
      applicationName ?? DATABASE_APPLICATION_NAMES.workerQueue
    )
  };
}

export const defaultWorkerRuntimeDependencies: WorkerRuntimeDependencies = {
  createPool: (connectionString, applicationName, logger) =>
    createDatabasePool(
      workerPoolConfig(connectionString, applicationName),
      databasePoolErrorLogger(
        logger,
        applicationName ?? DATABASE_APPLICATION_NAMES.worker
      )
    ),
  runMigrations: (pool) => runMigrations(pool as Pool),
  createRepositories: (pool) => createPostgresRepositories(pool as Pool),
  createQueue: (connectionString, applicationName, logger) =>
    createDiscoveryQueue(
      workerQueueOptions(connectionString, applicationName, logger)
    ),
  createGateway: createRaiderIoGateway,
  createEvidenceGateway,
  createFingerprintIntegration,
  createFingerprintAlertNotifier: (config, logger) =>
    createFingerprintAlertNotifier(config, { logger }),
  createDiscoveryRunNotifier,
  createEvidenceRunNotifier,
  createHandler: createDiscoveryJobHandler,
  createEvidenceHandler: createApplicantEvidenceJobHandler,
  sleep: (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds))
};

function fingerprintAdmissionRetry(retryAt: Date): Error & {
  retryable: true;
  retryAfterMs: number;
} {
  return Object.assign(new Error("fingerprint_admission_waiting"), {
    retryable: true as const,
    // Whole seconds: the queue ignores any other delay and falls back to its
    // default, which would miss a deferred continuation's time by up to a
    // minute.
    retryAfterMs:
      Math.ceil(Math.max(1_000, retryAt.getTime() - Date.now()) / 1_000) * 1_000
  });
}

/** What every stage of the runtime shares once storage and the queue are up. */
type WorkerContext = Readonly<{
  config: WorkerConfig;
  pool: RuntimePool;
  repositories: Repositories;
  queue: DiscoveryQueue;
  clock: Clock;
  logger: DiscoveryLogger | undefined;
  /** Whether `stop` has been called: long maintenance work ends early on it. */
  isStopping: () => boolean;
}>;

/**
 * Waits for the database to answer, backing off exponentially between
 * attempts, and rethrows the last failure once the attempts run out. Each
 * retry is a `warn` naming its attempt, wait and error class (#874), so a
 * database outage at boot is visible before `worker_start_failed`; the last
 * failure is that record's to report. Returns the attempts it took.
 */
async function connectWithRetry(
  pool: RuntimePool,
  config: WorkerConfig,
  sleep: WorkerRuntimeDependencies["sleep"],
  logger: DiscoveryLogger | undefined
): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query("SELECT 1");
      return attempt;
    } catch (error) {
      if (attempt >= config.databaseStartupAttempts) throw error;
      const delayMs = config.databaseStartupRetryMs * 2 ** (attempt - 1);
      logFailure(
        logger,
        { event: "database_connect_retry", attempt, delayMs },
        error
      );
      await sleep(delayMs);
    }
  }
}

type WorkerHandlers = Readonly<{
  handler: DiscoveryJobHandler;
  evidenceHandler: ReturnType<typeof createApplicantEvidenceJobHandler>;
  gateway: ReturnType<WorkerRuntimeDependencies["createGateway"]>;
  evidenceGateway: ReturnType<
    WorkerRuntimeDependencies["createEvidenceGateway"]
  >;
  fingerprintAlertNotifier: FingerprintAlertNotifier | undefined;
  closeFingerprintParser: (() => Promise<void>) | undefined;
  fingerprintParserPending: (() => number) | undefined;
  fingerprintParserUsage: (() => ParserThreadUsage) | undefined;
  /** Closed after the job queue drains, so the last outcomes still go out. */
  announcements: AnnouncementQueue;
}>;

/**
 * The discovery and evidence job handlers, with the upstream clients and
 * notifiers they are built on. Nothing here touches the queue's workers or
 * schedules; it only wires dependencies together.
 */
function buildHandlers(
  context: WorkerContext,
  dependencies: WorkerRuntimeDependencies
): WorkerHandlers {
  const { config, repositories, queue, logger } = context;
  const gateway = dependencies.createGateway(config, logger);
  const fingerprintIntegration = dependencies.createFingerprintIntegration?.(
    config,
    logger
  );
  const fingerprintAlertNotifier =
    dependencies.createFingerprintAlertNotifier?.(config, logger);
  // One queue for both run notifiers: they share a webhook, and Discord's
  // Retry-After is per webhook.
  const announcements = createAnnouncementQueue({ logger });
  const discoveryRunNotifier = dependencies.createDiscoveryRunNotifier?.(
    config,
    announcements
  );
  const {
    closeFingerprintParser,
    fingerprintParserPending,
    fingerprintParserUsage,
    ...fingerprintOptions
  } = fingerprintIntegration ?? {};
  const handler = dependencies.createHandler({
    repositories,
    gateway,
    ...fingerprintOptions,
    ...(fingerprintAlertNotifier ? { fingerprintAlertNotifier } : {}),
    ...(discoveryRunNotifier ? { discoveryRunNotifier } : {}),
    enqueueFingerprintAdmission: (runId) =>
      queue.enqueueFingerprintAdmission(runId),
    enqueueLinkedEvidence: async (key, root, correlationId) => {
      const at = new Date();
      if (await repositories.suppressions.isActive(key, at)) return;
      const reservation = await repositories.evidence.reserve({
        key,
        root,
        origin: "discovery",
        // The web request that queued this discovery, from its job data:
        // the worker has no request slot of its own (#866).
        correlationId,
        at,
        freshnessCutoff: new Date(
          at.getTime() - config.evidenceFreshnessHours * 60 * 60_000
        ),
        phasePlan: fullEvidencePhasePlan()
      });
      // A queue failure leaves its reservation durable. Fresh completed
      // evidence can coexist with that active run, so inspect both results.
      const run =
        reservation.kind === "fresh" ? reservation.active : reservation.run;
      if (
        !run ||
        (reservation.kind !== "reserved" &&
          (run.status !== "queued" || run.queueJobId !== null))
      ) {
        return;
      }
      const queueJobId = await queue.enqueueCharacterEvidence(run.id, {
        priority: evidenceRunPriority(run.origin ?? "discovery"),
        enqueuedAt: at.toISOString(),
        ...(correlationId == null ? {} : { correlationId }),
        // Repair another caller's run with its original collection policy.
        mode: run.lightRefresh ? "light" : "full"
      });
      await repositories.evidence.markEnqueued(run.id, queueJobId);
    },
    enqueueFullEvidence: async (key, root, correlationId) => {
      const at = new Date();
      await enqueueFingerprintAdmissionEvidence({
        key,
        root,
        correlationId,
        at,
        freshnessMs: config.evidenceFreshnessHours * 60 * 60_000,
        evidence: repositories.evidence,
        queue
      });
    },
    requestCap: config.discoveryRequestCap,
    negativeCacheTtlMs: config.negativeCacheTtlMs,
    ...(logger ? { logger } : {})
  });
  const evidence = (
    repositories as Repositories & {
      evidence: Parameters<
        typeof createApplicantEvidenceJobHandler
      >[0]["evidence"];
    }
  ).evidence;
  if (!evidence) throw new Error("character_evidence_repository_unavailable");
  const evidenceRunNotifier = dependencies.createEvidenceRunNotifier?.(
    config,
    announcements
  );
  const evidenceGateway = dependencies.createEvidenceGateway(config, logger);
  const evidenceHandler = dependencies.createEvidenceHandler({
    evidence,
    isSuppressed: (key) => repositories.suppressions.isActive(key, new Date()),
    warcraftLogs: evidenceGateway,
    resolveAccountWarcraftLogs: createAccountWarcraftLogsResolver(
      repositories.accountCredentials,
      config.accountCredentialEncryptionKey
    ),
    // These are collection dependencies too: the dossier reader only reads
    // the facts this worker publishes, so progress and publication share
    // one durable run.
    raiderio: gateway,
    ...(fingerprintIntegration?.blizzardGateway
      ? { blizzard: fingerprintIntegration.blizzardGateway }
      : {}),
    // A run carrying a visitor's own credentials gets its own client, and it
    // reports throttling exactly as the shared one does: the record names the
    // provider and the delay only, never whose key was in use.
    createWarcraftLogsGateway: (credentials) =>
      createWarcraftLogsClient({
        fetch: globalThis.fetch,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        baseUrl: config.warcraftLogsBaseUrl,
        onThrottle: throttleReporter(logger, "warcraftlogs"),
        onFailure: failureReporter(logger, "warcraftlogs", "visitor"),
        onTimeout: timeoutCounter("warcraftlogs")
      }),
    decryptionKey: config.evidenceJobCredentialEncryptionKey,
    requestCap: config.evidenceRequestCap,
    parseRequestCap: config.evidenceParseRequestCap,
    tierSearchRequestCap: config.evidenceTierSearchRequestCap,
    capRetryMs: config.evidenceCapRetryMs,
    transientRetryMs: config.evidenceTransientRetryMs,
    pointsReserve: config.evidencePointsReserve,
    killSettleMs: config.evidenceKillSettleDays * 24 * 60 * 60 * 1000,
    retryCostCeiling: config.evidenceRetryCostCeiling,
    failureCooldownMs: config.evidenceFailureCooldownMs,
    ...(evidenceRunNotifier ? { evidenceRunNotifier } : {}),
    ...(logger ? { logger } : {})
  });
  return {
    handler,
    evidenceHandler,
    gateway,
    evidenceGateway,
    fingerprintAlertNotifier,
    closeFingerprintParser,
    fingerprintParserPending,
    fingerprintParserUsage,
    announcements
  };
}

/**
 * Writes one `worker_process` record (#877): the sampler's loop delay,
 * utilisation, CPU and memory since its last sample, and the parses the
 * fingerprint threads still owe. Numbers only, plus the discovery run it
 * measured when there is one. A failed sample is skipped: it must never cost
 * the sweep or the cycle it rides on.
 */
function logWorkerProcess(
  logger: DiscoveryLogger | undefined,
  sampler: ProcessStatsSampler,
  pendingParses: (() => number) | undefined,
  runId?: string
): void {
  if (!logger) return;
  let stats;
  try {
    stats = sampler.sample();
  } catch {
    return;
  }
  logger.info({
    event: "worker_process",
    ...(runId === undefined ? {} : { runId }),
    ...stats,
    ...(pendingParses ? { pendingParses: pendingParses() } : {})
  });
}

/** Sends an admitted fingerprint run back to discovery. */
function fingerprintRunDispatcher(
  context: WorkerContext
): (runId: string) => Promise<void> {
  const { repositories, queue } = context;
  return async (runId) => {
    const run = await repositories.runs.find(runId);
    if (!run) return;
    const delivery =
      await repositories.fingerprintDeliveries?.descriptor(runId);
    if (repositories.fingerprintDeliveries && !delivery) return;
    const resume = await repositories.fingerprintSweeps.getResumeState(
      run.rootKey
    );
    // The root having a cursor is not enough: the cursor belongs to whichever
    // run published the snapshot it points at. A fresh refresh for the same
    // root is a different run, and dispatching it as a continuation would
    // skip its own discovery entirely and amend someone else's snapshot
    // without ever completing itself. It goes out as an ordinary job.
    const continues = delivery
      ? delivery.continuation
      : resume !== null && resume.runId === runId;
    // No correlationId is available here: this dispatch is a background
    // fingerprint-admission follow-up, not the continuation of an HTTP
    // request, so it stays absent rather than being invented.
    await queue.enqueue({
      runId,
      key: run.rootKey,
      enqueuedAt: new Date().toISOString(),
      ...(delivery
        ? {
            admissionId: delivery.admissionId,
            attemptBase: delivery.attemptBase
          }
        : {}),
      ...(continues ? { continuation: true as const } : {})
    });
    if (delivery)
      await repositories.fingerprintDeliveries!.markDispatched(
        delivery.admissionId,
        new Date()
      );
    else await repositories.fingerprintSweeps.markDispatched(runId, new Date());
  };
}

/**
 * Picks up fingerprint work a previous process left behind: queues the next
 * cycle of every sweep chain it stranded, re-enqueues every run still waiting
 * for admission, and dispatches every run that was admitted but never sent
 * back to discovery.
 */
async function drainFingerprintBacklog(
  context: WorkerContext,
  dispatch: (runId: string) => Promise<void>
): Promise<void> {
  const { repositories, queue, logger } = context;
  const recovered = await recoverStrandedContinuations(repositories, queue);
  if (recovered > 0) {
    logger?.info({ event: "fingerprint_continuations_recovered", recovered });
  }
  for (let offset = 0; ;) {
    const waitingFingerprintRuns =
      await repositories.fingerprintSweeps.listWaiting(100, offset);
    for (const runId of waitingFingerprintRuns) {
      await queue.enqueueFingerprintAdmission(runId);
    }
    if (waitingFingerprintRuns.length < 100) break;
    offset += waitingFingerprintRuns.length;
  }
  for (;;) {
    const admittedFingerprintRuns =
      await repositories.fingerprintSweeps.listAdmittedUndispatched(100);
    if (admittedFingerprintRuns.length === 0) break;
    for (const runId of admittedFingerprintRuns) {
      await dispatch(runId);
    }
  }
}

/** One fingerprint admission attempt, dispatching the run once admitted. */
function fingerprintAdmissionWork(
  context: WorkerContext,
  dispatch: (runId: string) => Promise<void>
): (runId: string) => Promise<void> {
  const { repositories, clock, logger } = context;
  return async (runId) => {
    // One record per admission attempt, whatever it decided. The run id
    // stays out: the outcome and the time taken are what show a slow cycle.
    const startedAt = clock();
    let outcome: string | undefined;
    let failure: { error: unknown } | undefined;
    try {
      const admission = await repositories.fingerprintSweeps.admitWaiting(
        runId,
        new Date()
      );
      outcome = admission.kind;
      if (admission.kind === "waiting") {
        const blockedForMs = admission.blockedSince
          ? Math.max(0, Date.now() - admission.blockedSince.getTime())
          : 0;
        if (blockedForMs >= 15 * 60_000) {
          logger?.warn({
            event: "fingerprint_admission_blocked",
            blockedForMs
          });
        }
        throw fingerprintAdmissionRetry(admission.retryAt);
      }
      // A not-due run is dispatched too: it already went back to `queued` with
      // its job id kept, so pending-dispatch recovery never picks it up. Its
      // discovery job meets the same not-due admission and publishes or
      // completes it exactly as a run that was never deferred.
      if (admission.kind === "settled") return;
      await dispatch(runId);
    } catch (error) {
      // A waiting run throws only to ask the queue for a later retry; that
      // is the outcome working, not a failure.
      if (outcome !== "waiting") failure = { error };
      throw error;
    } finally {
      const record = {
        event: "fingerprint_admission",
        ...(outcome === undefined ? {} : { outcome }),
        durationMs: elapsedMs(clock, startedAt)
      };
      if (failure === undefined) logger?.info(record);
      else logFailure(logger, record, failure.error);
    }
  };
}

/**
 * What actually drives a waiting run. `reserve` is otherwise reached only
 * from a dossier read or the refresh endpoint, so a run that deferred itself
 * resumed only when somebody happened to load the page — which made the
 * dossier nobody was watching the one that quietly never finished.
 *
 * It only reserves and enqueues. The evidence queue still collects one run at
 * a time and the points gate still refuses a run it cannot afford, so this
 * cannot spend more per hour than a reader already could.
 */
async function evidenceResumeSweep(context: WorkerContext): Promise<void> {
  const { config, pool, repositories, queue, clock, logger } = context;
  if (repositories.fingerprintDeliveries) {
    try {
      await repositories.fingerprintDeliveries.recoverTerminal();
      await drainFingerprintBacklog(context, fingerprintRunDispatcher(context));
    } catch (error) {
      logFailure(
        logger,
        { event: "fingerprint_delivery_recovery_failed" },
        error
      );
    }
  }
  const sweepStartedAt = clock();
  // The backlog over time (#509). It rides this five-minute tick because
  // the cadence is modest and the tick already runs on every worker, and
  // it samples before the sweep enqueues anything of its own. Guarded like
  // recovery below: a failed read must never cost the sweep.
  try {
    logger?.info({
      event: "queue_depth",
      queues: await readQueueDepths(pool)
    });
  } catch (error) {
    logFailure(logger, { event: "queue_depth_failed" }, error);
  }
  // A sweep chain can strand without a restart too: an admitted cycle whose
  // discovery job was deduplicated onto the still-running cycle that queued
  // it never runs, and its chain becomes recoverable once that reservation
  // expires. Guarded for the same reason as the reads around it.
  try {
    const recovered = await recoverStrandedContinuations(repositories, queue);
    if (recovered > 0) {
      logger?.info({ event: "fingerprint_continuations_recovered", recovered });
    }
  } catch (error) {
    logFailure(
      logger,
      { event: "fingerprint_continuation_recovery_failed" },
      error
    );
  }
  // Recovery runs first, and shares this five-minute schedule rather than
  // the hourly cleanup, because an abandoned run is precisely what hides a
  // character from the pass below: `reserve` counts it as active, so the
  // resume sweep skips that character as already in hand. Releasing first
  // means one whose previous evidence is due can resume on this same tick
  // instead of waiting for the next one.
  //
  // Guarded, and not merely for tidiness: an unguarded throw here would
  // skip the resume pass below on every tick, and the resume queue's
  // `retryLimit` is 1, so the only symptom would be a log line that
  // stopped appearing while no character was ever resumed again.
  let released = 0;
  let republished = 0;
  let republishFailed = 0;
  try {
    ({ released, republished, republishFailed } =
      await recoverAbandonedEvidenceRuns(repositories.evidence, queue, {
        startedBefore: new Date(
          Date.now() - ABANDONED_EVIDENCE_RUN_RETENTION_MS
        ),
        reservedBefore: new Date(Date.now() - ORPHANED_EVIDENCE_RESERVATION_MS),
        settleMs: config.evidenceKillSettleDays * 24 * 60 * 60 * 1000,
        limit: ABANDONED_EVIDENCE_SCAN_LIMIT,
        ...(logger ? { logger } : {})
      }));
  } catch (error) {
    logFailure(logger, { event: "evidence_recovery_failed" }, error);
  }
  // After recovery, so a run it has just settled has its cost row closed on
  // the same tick (#890). Guarded like the rest: this is only bookkeeping.
  let cancelledRunCosts = 0;
  try {
    cancelledRunCosts = await repositories.evidence.closeCancelledRunCosts();
  } catch (error) {
    logFailure(logger, { event: "evidence_run_cost_close_failed" }, error);
  }
  let resumed: number;
  try {
    resumed = await resumeWaitingEvidence(repositories.evidence, queue, {
      freshnessCutoff: new Date(
        Date.now() - config.evidenceFreshnessHours * 60 * 60 * 1000
      ),
      limit: config.evidenceResumeSweepLimit,
      ...(logger ? { logger } : {})
    });
  } catch (error) {
    // Still rethrown for the queue's one retry, but no longer silent.
    logFailure(
      logger,
      {
        event: "evidence_resume_sweep",
        released,
        republished,
        republishFailed,
        cancelledRunCosts,
        durationMs: elapsedMs(clock, sweepStartedAt)
      },
      error
    );
    throw error;
  }
  // Counts only, never a character key -- recovery reads one now, to mark
  // the tiers a republished stage earned, and it must not leak here. This
  // says whether the sweep is doing anything, which is the thing that was
  // impossible to tell before it existed.
  logger?.info({
    event: "evidence_resume_sweep",
    resumed,
    released,
    republished,
    republishFailed,
    cancelledRunCosts,
    durationMs: elapsedMs(clock, sweepStartedAt)
  });
}

type ApplicantSheet = ReturnType<typeof createApplicantSheetClient>;

function createApplicantSheet(config: WorkerConfig): ApplicantSheet | null {
  if (!config.applicantWatcher.enabled) return null;
  return config.applicantWatcher.apiKey
    ? createApplicantSheetClient({
        sheetId: config.applicantWatcher.sheetId!,
        column: config.applicantWatcher.column,
        apiKey: config.applicantWatcher.apiKey
      })
    : createApplicantSheetClient({
        sheetId: config.applicantWatcher.sheetId!,
        column: config.applicantWatcher.column,
        email: config.applicantWatcher.serviceAccountEmail!,
        privateKey: config.applicantWatcher.privateKey!
      });
}

/**
 * One applicant watcher tick: poll the Sheet when it is due, then drain the
 * intents it has recorded. The returned tick keeps the poll's backoff and
 * alert throttling between calls, and never throws: a failure anywhere is
 * logged with how long the tick ran.
 */
function createApplicantSheetTick(
  context: WorkerContext,
  applicantSheet: ApplicantSheet,
  handlers: Pick<
    WorkerHandlers,
    "gateway" | "evidenceGateway" | "fingerprintAlertNotifier"
  >
): () => Promise<void> {
  const { config, pool, repositories, queue, clock, logger } = context;
  const { gateway, evidenceGateway, fingerprintAlertNotifier } = handlers;
  let applicantPollFailures = 0;
  // When the current run of failed polls began. A count of failures is a poor
  // stand-in at a one-minute cadence: three of them is only six minutes.
  let applicantFailingSince: number | null = null;
  const pollFailureAlertMs = 900_000;
  let applicantNextPollAttempt = 0;
  let applicantAlertedAt = 0;
  // A blocked WCL allowance stays blocked for a while; probing it again every
  // minute would spend a point a probe while points are already short.
  const pointsBlockMs = 300_000;
  let pointsBlockedUntil = 0;
  // Replaced at the start of every tick, so each logs a cause once (#872).
  let logDeferral = deferralFailureLog(logger);

  async function pollSheet(): Promise<void> {
    const pollStartedAt = clock();
    // last_polled_at is this poll's start, so the next due check measures a
    // whole cadence from when this tick began, however long the read took.
    const pollStartedAtDate = new Date();
    try {
      let numericChecks = 0;
      let numericAllowance: boolean | undefined;
      const resolvedDossiers = new Map<string, string>();
      const deferredReasons = noDeferrals(POLL_DEFERRAL_REASONS);
      const defer = (reason: PollDeferralReason): "defer" => {
        deferredReasons[reason]++;
        return "defer";
      };
      const poll = await pollApplicantSheet({
        pool: pool as Pool,
        readRows: () => applicantSheet.readRows(),
        now: () => pollStartedAtDate,
        resolveDossierPath: (identity) => resolvedDossiers.get(identity),
        isSuppressed: async (identity, observedAt) => {
          const decoded = decodeApplicantIdentity(identity);
          if (decoded.kind === "warcraftlogs_id") {
            if (++numericChecks > 4) return defer("check_limit");
            if (!evidenceGateway.resolveCharacterById)
              return defer("resolver_missing");
            try {
              if (Date.now() < pointsBlockedUntil)
                return defer("points_blocked");
              if (numericAllowance === undefined) {
                const allowance = await evidenceGateway.getRateLimit();
                numericAllowance =
                  allowance.kind === "rate_limit" &&
                  allowance.limitPerHour - allowance.pointsSpentThisHour >=
                    config.applicantWatcher.minimumPoints;
                if (!numericAllowance)
                  pointsBlockedUntil = Date.now() + pointsBlockMs;
              }
              if (!numericAllowance) return defer("points_low");
              const resolved = await evidenceGateway.resolveCharacterById(
                decoded.id
              );
              if (resolved.kind !== "identity")
                return defer("identity_unavailable");
              resolvedDossiers.set(
                identity,
                `/dossiers/${resolved.key.region}/${resolved.key.realm}/${encodeURIComponent(resolved.key.name)}`
              );
              return wasSuppressedAt(pool as Pool, resolved.key, observedAt);
            } catch (error) {
              logDeferral("poll", "error", error);
              return defer("error");
            }
          }
          return wasSuppressedAt(pool as Pool, decoded.key, observedAt);
        },
        backlogLimit: config.applicantWatcher.backlog,
        linkingEnabled: config.applicantWatcher.linkingEnabled
      });
      applicantPollFailures = 0;
      applicantFailingSince = null;
      applicantNextPollAttempt = 0;
      logger?.info({
        event: "applicant_sheet_poll",
        baseline: poll.baseline,
        rebaselined: poll.rebaselined,
        created: poll.created,
        backlog: poll.backlog,
        invalid: poll.invalid,
        truncated: poll.truncated,
        unrecognised: poll.unrecognised,
        recovered: poll.recovered,
        applications: poll.applications,
        deferredReasons,
        durationMs: elapsedMs(clock, pollStartedAt)
      });
      await announceNewApplicantIntents(
        poll,
        fingerprintAlertNotifier,
        logger,
        config.applicantWatcher.dossierBaseUrl
      );
      // A new response with a link cell but no recognised link would
      // otherwise vanish silently, as raiderio.com links did (#933). Each
      // response is counted once, so this alert is not throttled.
      if (poll.unrecognised > 0)
        await fingerprintAlertNotifier?.notify({
          event: "applicant_unrecognised_links",
          details: { responses: poll.unrecognised }
        });
      if (poll.truncated > 0 && Date.now() - applicantAlertedAt > 3_600_000) {
        applicantAlertedAt = Date.now();
        await fingerprintAlertNotifier?.notify({
          event: "applicant_input_truncated",
          details: { cells: poll.truncated }
        });
      }
      if (
        poll.backlog >= Math.ceil(config.applicantWatcher.backlog * 0.8) &&
        Date.now() - applicantAlertedAt > 3_600_000
      ) {
        applicantAlertedAt = Date.now();
        await fingerprintAlertNotifier?.notify({
          event: "applicant_backlog_pressure",
          details: {
            backlog: poll.backlog,
            limit: config.applicantWatcher.backlog
          }
        });
      }
    } catch (error) {
      applicantPollFailures++;
      applicantFailingSince ??= Date.now();
      // From the poll's start, so a slow failed read does not push the retry
      // later still.
      applicantNextPollAttempt =
        pollStartedAtDate.getTime() +
        Math.min(
          3_600_000,
          config.applicantWatcher.cadenceMs *
            2 ** Math.min(applicantPollFailures, 4)
        );
      logFailure(
        logger,
        {
          event: "applicant_sheet_poll_failed",
          failures: applicantPollFailures,
          durationMs: elapsedMs(clock, pollStartedAt)
        },
        error
      );
    }
  }

  /**
   * Alerts once polls have been failing for fifteen minutes. It runs on every
   * tick, including those back-off skips: attempts land at about 0, 2, 6, 14
   * and 30 minutes, so checking only when a poll runs would alert at 30.
   */
  async function alertOnLongFailure(): Promise<void> {
    if (applicantFailingSince === null) return;
    const failingMs = Date.now() - applicantFailingSince;
    if (
      failingMs < pollFailureAlertMs ||
      Date.now() - applicantAlertedAt <= 3_600_000
    )
      return;
    applicantAlertedAt = Date.now();
    await fingerprintAlertNotifier?.notify({
      event: "applicant_poll_failed",
      details: {
        failures: applicantPollFailures,
        failingMinutes: Math.floor(failingMs / 60_000)
      }
    });
  }

  return async () => {
    // Outside the try, so a tick that fails anywhere -- the due check or the
    // poll's alerts -- still reports how long it ran.
    const tickStartedAt = clock();
    logDeferral = deferralFailureLog(logger);
    try {
      const due = await pool.query(
        "SELECT last_polled_at FROM applicant_source_state WHERE source = $1",
        ["applicant_sheet"]
      );
      if (
        isApplicantPollDue({
          now: Date.now(),
          lastPolledAt: due.rows[0]?.last_polled_at as
            Date | string | null | undefined,
          nextAttemptAt: applicantNextPollAttempt,
          cadenceMs: config.applicantWatcher.cadenceMs
        })
      ) {
        await pollSheet();
      }
      await alertOnLongFailure();
      if (Date.now() >= pointsBlockedUntil) {
        const drainStartedAt = clock();
        // Its own try/catch: a failing drain must never skip settlement or
        // linking below.
        try {
          const wcl = evidenceGateway;
          if (!wcl.resolveCharacterById)
            throw new Error("applicant_resolver_unavailable");
          const drained = await drainApplicantIntents({
            pool: pool as Pool,
            config,
            repositories,
            queue,
            raiderio: gateway,
            warcraftlogs: {
              getRateLimit: wcl.getRateLimit,
              resolveCharacterById: wcl.resolveCharacterById
            },
            onDeferralError: (reason, error) =>
              logDeferral("drain", reason, error)
          });
          if (drained.pointsBlocked)
            pointsBlockedUntil = Date.now() + pointsBlockMs;
          logger?.info({
            event: "applicant_sheet_drain",
            ...drained,
            durationMs: elapsedMs(clock, drainStartedAt)
          });
        } catch (error) {
          // Class and code only: an error message can carry identities.
          logFailure(
            logger,
            {
              event: "applicant_sheet_drain_failed",
              durationMs: elapsedMs(clock, drainStartedAt)
            },
            error
          );
        }
      }
      try {
        // Whatever the linking flag says: expiry must run from when each root
        // settled, not from when linking was switched on. It also runs while
        // a points block skips the drain.
        await settleApplicantApplications(pool as Pool);
      } catch (error) {
        logFailure(
          logger,
          { event: "applicant_applications_settle_failed" },
          error
        );
      }
      if (config.applicantWatcher.linkingEnabled) {
        const linkStartedAt = clock();
        try {
          const linked = await linkApplicantApplications({
            pool: pool as Pool,
            repositories
          });
          logger?.info({
            event: "applicant_links",
            ...linked,
            durationMs: elapsedMs(clock, linkStartedAt)
          });
        } catch (error) {
          // Linking is best effort: a failure never stops intake or the drain.
          logFailure(
            logger,
            {
              event: "applicant_links_failed",
              durationMs: elapsedMs(clock, linkStartedAt)
            },
            error
          );
        }
      }
    } catch (error) {
      logFailure(
        logger,
        {
          event: "applicant_sheet_tick_failed",
          durationMs: elapsedMs(clock, tickStartedAt)
        },
        error
      );
    }
  };
}

/** The hourly cleanup of expired caches, stale credentials and old costs. */
async function cacheCleanup(context: WorkerContext): Promise<void> {
  const { repositories, queue, clock, logger } = context;
  const startedAt = clock();
  let clearedCredentials:
    | Awaited<ReturnType<Repositories["evidence"]["clearStaleCredentials"]>>
    | undefined;
  let removedCollectionStages: number | undefined;
  let removedRunCosts: number | undefined;
  let removedDiscoveryCycleCosts: number | undefined;
  let removedWebRequestTimings: number | undefined;
  let expired: Awaited<ReturnType<typeof cleanupExpired>> | undefined;
  let recoveredSearches: number | undefined;
  // On the injected logger rather than console.info: this record passes
  // through the worker's redaction like every other one. It carries counts
  // only — never a credential, a run id or a character key. It is written
  // once the whole cycle has run, so its duration covers the search
  // recovery too, and a failed cycle still reports what it had removed.
  const record = (failure?: { error: unknown }) => {
    const line = {
      event: "evidence_cache_cleanup",
      // Runs whose encrypted key was cleared, not runs deleted (#856).
      settledRunKeysCleared: clearedCredentials?.settled,
      activeRunKeysCleared: clearedCredentials?.active,
      removedCollectionStages,
      removedRunCosts,
      removedDiscoveryCycleCosts,
      removedWebRequestTimings,
      removedRateLimits: expired?.rateLimits,
      removedNegativeCache: expired?.negativeCache,
      removedSuppressions: expired?.suppressions,
      removedFingerprintRequests: expired?.fingerprintRequests,
      // Non-zero means an earlier enqueue failed after its reservation (#873).
      recoveredSearches,
      durationMs: elapsedMs(clock, startedAt)
    };
    if (failure === undefined) logger?.info(line);
    else logFailure(logger, line, failure.error);
  };
  try {
    expired = await cleanupExpired(repositories);
    clearedCredentials = await repositories.evidence.clearStaleCredentials({
      settled: new Date(Date.now() - STALE_EVIDENCE_CREDENTIAL_RETENTION_MS),
      active: new Date(
        Date.now() - STALE_ACTIVE_EVIDENCE_CREDENTIAL_RETENTION_MS
      )
    });
    // A stage belongs to an attempt in flight. One whose run has settled
    // is work nothing will ever republish, so it is dropped rather than
    // left to hold a copy of the evidence indefinitely.
    removedCollectionStages =
      await repositories.evidence.clearSettledCollectionStages();
    const costCutoff = new Date(Date.now() - RUN_COST_RETENTION_MS);
    removedRunCosts =
      await repositories.evidence.clearExpiredRunCosts(costCutoff);
    removedDiscoveryCycleCosts =
      await repositories.discoveryCycleCosts?.clearExpired(costCutoff);
    removedWebRequestTimings =
      await repositories.webRequestTimings?.clearExpired(
        new Date(Date.now() - WEB_REQUEST_TIMING_RETENTION_MS)
      );
    recoveredSearches = await recoverPendingSearches(repositories, queue);
  } catch (error) {
    record({ error });
    throw error;
  }
  record();
}

/** How long one maintenance cycle may spend recomputing character groups (#738). */
export const CHARACTER_GROUPS_RECOMPUTE_BUDGET_MS = 30_000;

/**
 * The share of that budget the expiry step may take first (#903). Capped so
 * a mass expiry cannot starve the recompute cycle, which keeps the rest.
 */
export const CHARACTER_GROUPS_EXPIRY_BUDGET_MS = 15_000;

/**
 * The hourly maintenance: the existing cache cleanup, then the character
 * groups recompute. The recompute runs even when the cleanup failed, and a
 * recompute failure never hides the cleanup's own.
 */
async function maintenanceCleanup(context: WorkerContext): Promise<void> {
  try {
    await cacheCleanup(context);
    // Whatever the watcher flag says: applications recorded before it was
    // switched off must still expire and be deleted on time. Its own
    // try/catch: a failure here must never skip the recompute.
    try {
      const cleaned = await closeStaleApplicantApplications(
        context.pool as Pool
      );
      context.logger?.info({
        event: "applicant_applications_cleanup",
        ...cleaned
      });
    } catch (error) {
      logFailure(
        context.logger,
        { event: "applicant_applications_cleanup_failed" },
        error
      );
    }
  } finally {
    // Expiry first, in its own try, so neither the cleanup's failure nor its
    // own skips the recompute cycle, which takes what is left of the budget.
    const groupsStartedAt = context.clock();
    await characterGroupsExpiry(context);
    await characterGroupsRecompute(
      context,
      CHARACTER_GROUPS_RECOMPUTE_BUDGET_MS -
        Math.min(
          elapsedMs(context.clock, groupsStartedAt),
          CHARACTER_GROUPS_EXPIRY_BUDGET_MS
        )
    );
    await evidencePrune(context);
  }
}

/**
 * How long a superseded run's evidence copies are left before a prune may take
 * them (#898). A dossier read picks its run and loads the rows separately, so
 * they must outlive the longest read; a day is far past any.
 */
export const EVIDENCE_PRUNE_GRACE_MS = 24 * 60 * 60 * 1_000;

/**
 * How long one prune pass may take. With the group budgets above it stays
 * well inside the maintenance job's 300 s expiry.
 */
export const EVIDENCE_PRUNE_BUDGET_MS = 120_000;

/** Deletes evidence copies a newer publication replaces, when enabled (#898). */
async function evidencePrune(context: WorkerContext): Promise<void> {
  const { config, repositories, clock, logger, isStopping } = context;
  if (!config.evidencePrune.enabled) return;
  const startedAt = clock();
  const result = await repositories.evidence.pruneSupersededEvidence({
    supersededBefore: new Date(Date.now() - EVIDENCE_PRUNE_GRACE_MS),
    walBudgetBytes: config.evidencePrune.walBudgetBytes,
    timeBudgetMs: EVIDENCE_PRUNE_BUDGET_MS,
    shouldStop: isStopping
  });
  // Counts only: never a run id or a character key.
  const line = {
    event: "evidence_prune",
    prunedRuns: result.runs,
    prunedKills: result.kills,
    prunedWipes: result.wipes,
    prunedTierBests: result.tierBests,
    prunedFirstKills: result.firstKills,
    walBytes: result.walBytes,
    stopReason: result.stopReason,
    durationMs: elapsedMs(clock, startedAt)
  };
  // A failure ends this pass alone. The run it hit was rolled back, and the
  // next hour's pass starts from it again.
  if (result.stopReason === "failed") logFailure(logger, line, result.error);
  else logger?.info(line);
}

/** Recomputes groups whose oldest counting observed link has expired (#903). */
async function characterGroupsExpiry(context: WorkerContext): Promise<void> {
  const { repositories, clock, logger } = context;
  const connections = repositories.characterConnections;
  if (!connections) return;
  const startedAt = clock();
  try {
    if (!connections.expiryPass) return;
    const result = await connections.expiryPass({
      budgetMs: CHARACTER_GROUPS_EXPIRY_BUDGET_MS
    });
    logger?.info({
      event: "character_groups_expiry",
      groupsRecomputed: result.groupsRecomputed,
      mergedGroups: result.mergedGroups,
      durationMs: elapsedMs(clock, startedAt)
    });
    const notifier = createFingerprintAlertNotifier(context.config, {
      logger
    });
    // The pass's recomputes close over group co-membership, so they can
    // merge groups as the recompute cycle can: alerted the same way.
    if (result.mergedGroups > 0) {
      logger?.info({
        event: "character_groups_merged",
        stage: "maintenance",
        mergedGroups: result.mergedGroups,
        ...(result.merges?.length ? { merges: result.merges } : {})
      });
      await notifyGroupMerges(notifier, result.merges ?? []);
    }
    await notifyGroupRejoins(notifier, result.rejoins, "maintenance", logger);
  } catch (error) {
    // `errorCode` carries the SQLSTATE or the repository's own code.
    logFailure(
      logger,
      {
        event: "character_groups_expiry_failed",
        durationMs: elapsedMs(clock, startedAt)
      },
      error
    );
  }
}

async function characterGroupsRecompute(
  context: WorkerContext,
  budgetMs: number
): Promise<void> {
  const { repositories, clock, logger } = context;
  const connections = repositories.characterConnections;
  if (!connections) return;
  const startedAt = clock();
  try {
    const result = await connections.recomputePass({ budgetMs });
    logger?.info({
      event: "character_groups_recompute",
      ...result,
      durationMs: elapsedMs(clock, startedAt)
    });
    // Whatever mergedGroups says: a singleton's rejoin merges no
    // multi-member groups, and is the commonest rejoin (#903).
    await notifyGroupRejoins(
      createFingerprintAlertNotifier(context.config, { logger }),
      result.rejoins ?? 0,
      "maintenance",
      logger
    );
    if (result.mergedGroups > 0) {
      logger?.info({
        event: "character_groups_merged",
        stage: "maintenance",
        mergedGroups: result.mergedGroups,
        ...(result.merges?.length ? { merges: result.merges } : {})
      });
      await notifyGroupMerges(
        createFingerprintAlertNotifier(context.config, { logger }),
        result.merges ?? []
      );
    }
  } catch (error) {
    logFailure(
      logger,
      {
        event: "character_groups_write_failed",
        // Nothing was written here, so no write was lost: the next
        // maintenance cycle recomputes what this one missed.
        stage: "recompute",
        durationMs: elapsedMs(clock, startedAt)
      },
      error
    );
  }
}

export async function createWorkerRuntime(
  config: WorkerConfig,
  dependencies: WorkerRuntimeDependencies = defaultWorkerRuntimeDependencies,
  logger?: DiscoveryLogger
): Promise<WorkerRuntime> {
  const pool = dependencies.createPool(
    config.databaseUrl,
    DATABASE_APPLICATION_NAMES.worker,
    logger
  );
  const clock = dependencies.clock ?? monotonicClock;
  const newProcessStatsSampler =
    dependencies.createProcessStatsSampler ??
    (() => createProcessStatsSampler());
  // From the start, so the first tick's record covers start-up too.
  const processStats = newProcessStatsSampler();
  let queue: DiscoveryQueue | undefined;
  let ready = false;
  let stopping: Promise<void> | undefined;
  let mailWorker: ReturnType<typeof startAccountMailWorker> | undefined;

  try {
    const connectStartedAt = clock();
    const connectAttempts = await connectWithRetry(
      pool,
      config,
      dependencies.sleep,
      logger
    );
    const connectMs = elapsedMs(clock, connectStartedAt);
    const migrationStartedAt = clock();
    await dependencies.runMigrations(pool);
    const migrationMs = elapsedMs(clock, migrationStartedAt);
    const repositories = dependencies.createRepositories(pool);
    const initializedQueue = dependencies.createQueue(
      config.databaseUrl,
      DATABASE_APPLICATION_NAMES.workerQueue,
      logger
    );
    queue = initializedQueue;
    const context: WorkerContext = {
      config,
      pool,
      repositories,
      queue: initializedQueue,
      clock,
      logger,
      isStopping: () => stopping !== undefined
    };
    const applicantSheet = createApplicantSheet(config);
    const handlers = buildHandlers(context, dependencies);
    const applicantSheetTick = applicantSheet
      ? createApplicantSheetTick(context, applicantSheet, handlers)
      : null;

    const queueStartedAt = clock();
    await initializedQueue.start();
    const queueStartMs = elapsedMs(clock, queueStartedAt);
    await repositories.fingerprintDeliveries?.recoverLegacy();
    await repositories.fingerprintDeliveries?.recoverTerminal();
    const recoveredSearches = await recoverPendingSearches(
      repositories,
      initializedQueue
    );
    const dispatchAdmittedFingerprintRun = fingerprintRunDispatcher(context);
    const backlogDrainStartedAt = clock();
    await drainFingerprintBacklog(context, dispatchAdmittedFingerprintRun);
    // Written once the slow phases are behind it, so a later registration
    // failure still leaves their times (#874). Counts and durations only.
    logger?.info({
      event: "worker_startup",
      connectAttempts,
      connectMs,
      migrationMs,
      queueStartMs,
      backlogDrainMs: elapsedMs(clock, backlogDrainStartedAt),
      recoveredSearches
    });
    // Every pg-boss handler runs as one tracked job, so a discovery_run can
    // say how many others shared the process while it ran (#878).
    const jobs = createWorkTracker({
      ...defaultWorkUsageSources(),
      parserThreads: handlers.fingerprintParserUsage
    });
    const admitFingerprintRun = fingerprintAdmissionWork(
      context,
      dispatchAdmittedFingerprintRun
    );
    await initializedQueue.workFingerprintAdmissions((runId) =>
      jobs.track(() => admitFingerprintRun(runId))
    );
    // A web edit's rejoins: the web has no webhook, so it enqueues the
    // count and this sends it (#903).
    await initializedQueue.workGroupRejoinNotices?.((rejoins) =>
      jobs.track(() =>
        notifyGroupRejoins(
          createFingerprintAlertNotifier(context.config, {
            logger: context.logger,
            throwOnFailure: true
          }),
          rejoins,
          "notice",
          context.logger,
          { rethrow: true }
        )
      )
    );
    await initializedQueue.scheduleEvidenceResume(() =>
      jobs.track(async () => {
        // First, so a failing sweep still leaves the tick's record.
        logWorkerProcess(
          logger,
          processStats,
          handlers.fingerprintParserPending
        );
        await evidenceResumeSweep(context);
      })
    );
    if (applicantSheetTick)
      await initializedQueue.scheduleApplicantSheetTick(() =>
        jobs.track(() => applicantSheetTick())
      );
    await initializedQueue.scheduleMaintenanceCleanup(() =>
      jobs.track(() => maintenanceCleanup(context))
    );
    await initializedQueue.work(async (payload, workContext) => {
      // Its own sampler, so the record covers this cycle alone and can sit
      // beside its discovery_run. CPU and memory are still the process's:
      // other jobs running alongside are in them too.
      const cycleStats = newProcessStatsSampler();
      try {
        await attributeThrottlesTo({ runId: payload.runId }, () =>
          jobs.track((window) =>
            handlers.handler.execute(
              payload.runId,
              {
                ...workContext,
                correlationId: payload.correlationId,
                enqueuedAt: payload.enqueuedAt,
                usage: window.usage
              },
              payload
            )
          )
        );
      } finally {
        logWorkerProcess(
          logger,
          cycleStats,
          handlers.fingerprintParserPending,
          payload.runId
        );
        cycleStats.stop();
      }
    });
    await initializedQueue.workCharacterEvidence(
      async (payload, workContext) => {
        await attributeThrottlesTo({ runId: payload.runId }, () =>
          jobs.track(() =>
            handlers.evidenceHandler.execute(payload, workContext)
          )
        );
      }
    );
    if (config.accountMail) {
      mailWorker = (
        dependencies.startAccountMailWorker ?? startAccountMailWorker
      )(repositories.accountMail, config.accountMail, logger);
    }
    ready = true;

    return {
      async health() {
        if (!ready || !initializedQueue.isReady()) {
          return { live: true, ready: false };
        }
        // A failed read throws to the health server, which answers 503 and
        // records it (#874).
        await pool.query("SELECT 1");
        return { live: true, ready: true };
      },

      async probe() {
        if (!ready || !initializedQueue.isReady()) {
          return {
            ready: false,
            lastSuccessfulRunAgeMs: null,
            queueDepth: 0
          };
        }
        return {
          ready: true,
          ...(await readWorkerHealthProbe(pool))
        };
      },

      stop() {
        ready = false;
        processStats.stop();
        stopping ??= (async () => {
          try {
            // Start both drains before awaiting either. Storage stays available
            // until both settle; a mail timeout must not delay evidence aborts.
            const drained = await Promise.allSettled([
              mailWorker?.stop(config.workerDrainTimeoutMs),
              initializedQueue.stop({
                graceful: true,
                timeoutMs: config.workerDrainTimeoutMs,
                // Waiting out the whole budget was the bug: an evidence run
                // cannot finish inside it, so the wait only ever expired. The
                // grace covers a job that is nearly done; past it the run is
                // aborted, and the handler releases it with the remainder.
                abortGraceMs: config.workerAbortGraceMs
              })
            ]);
            const failed = drained.find(
              (result) => result.status === "rejected"
            );
            // The jobs have stopped, so nothing more is announced: send what
            // they queued, briefly. A drain that failed or ran out of time has
            // no budget left to spend, so its leftovers are only counted.
            await handlers.announcements.close(
              failed ? 0 : ANNOUNCEMENT_DRAIN_TIMEOUT_MS
            );
            if (failed?.status === "rejected") throw failed.reason;
          } catch (error) {
            void handlers.closeFingerprintParser?.().catch(() => undefined);
            if (
              error instanceof DiscoveryQueueStopTimeoutError ||
              error instanceof AccountMailStopTimeoutError
            ) {
              // Pool.end drains checked-out clients; initiating it must not
              // turn the already-expired shutdown budget into another wait.
              void pool.end().catch(() => undefined);
              throw error;
            }
            await pool.end();
            throw error;
          }
          // After the drain, so a sweep read in flight still has its parser.
          await handlers.closeFingerprintParser?.();
          await pool.end();
        })();
        return stopping;
      }
    };
  } catch (error) {
    processStats.stop();
    await mailWorker?.stop();
    await Promise.allSettled([
      ...(queue
        ? [
            queue.stop({
              graceful: false,
              timeoutMs: config.workerDrainTimeoutMs
            })
          ]
        : []),
      pool.end()
    ]);
    throw error;
  }
}
