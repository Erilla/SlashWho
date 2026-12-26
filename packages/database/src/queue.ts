import { canonicalCharacterId, type CharacterKey } from "@slashwho/domain";
import { PgBoss, type JobWithMetadata } from "pg-boss";

import { QUEUE_POOL_MAX } from "./connection-budget";
import {
  queueErrorCause,
  queueWarningType,
  type DatabaseErrorHandler,
  type QueueWarningType
} from "./connection-errors";
import {
  CONTINUATION_MAX_YIELD_MS,
  discoveryJobPriority,
  SEARCH_PRIORITY
} from "./discovery-priority";

export const discoverCharacterQueueName = "discover-character";
export const maintenanceCleanupQueueName = "maintenance-cleanup";
export const fingerprintAdmissionQueueName = "fingerprint-admission";
export const collectCharacterEvidenceQueueName = "collect-character-evidence";
export const evidenceResumeQueueName = "evidence-resume";
export const applicantSheetTickQueueName = "applicant-sheet-tick";
/**
 * A rejoin a web edit made: the web has no alert webhook, so it hands the
 * count to the worker, which sends the alert (#903). Counts only.
 */
export const groupRejoinNoticeQueueName = "group-rejoin-notice";

type GroupRejoinNoticeJob = { rejoins: number };

export { evidenceRunPriority } from "./evidence-priority";

export type EvidenceJobMetadata = JobTelemetry & {
  mode?: "full" | "light";
  priority?: number;
};

/** Optional so jobs enqueued before this deployment stay valid in flight. */
export type JobTelemetry = {
  correlationId?: string | undefined;
  /** ISO 8601. Absent yields a null queueWaitMs rather than a wrong one. */
  enqueuedAt?: string | undefined;
};

export type DiscoverCharacterJob = {
  /** Stable fingerprint cycle identity; never derived from delivery time. */
  admissionId?: string;
  attemptBase?: number;
  runId: string;
  key: CharacterKey;
  /**
   * Set when this job resumes a fingerprint sweep that capped. It skips
   * Raider.IO re-discovery and the completed-run guard.
   */
  continuation?: true;
} & JobTelemetry;

type FingerprintAdmissionJob = {
  runId: string;
};

export type CollectCharacterEvidenceJob = {
  runId: string;
  /**
   * `light` reads only the most recent page of reports, for a manual refresh
   * inside its cooldown. Absent means a full collection.
   */
  mode?: "full" | "light";
} & JobTelemetry;

export type DiscoveryWorkContext = {
  jobId?: string;
  /** Per-delivery count, separate from the durable discovery claim attempt. */
  deliveryAttempt?: number;
  fingerprintValidated?: boolean;
  attempt: number;
  maxAttempts: number;
  /**
   * How long this attempt was ready to run before a worker claimed it, apart
   * from any retry backoff or deferral (#889). Evidence deliveries only; null
   * when it could not be measured, never a zero.
   */
  slotWaitMs?: number | null;
  signal: AbortSignal;
};

export class DiscoveryQueueStopTimeoutError extends Error {
  readonly code = "discovery_queue_stop_timeout" as const;

  constructor() {
    super("discovery queue work did not settle before shutdown deadline");
    this.name = "DiscoveryQueueStopTimeoutError";
  }
}

export interface DiscoveryQueue {
  start(): Promise<void>;
  enqueue(payload: DiscoverCharacterJob): Promise<string>;
  enqueueFingerprintAdmission(runId: string): Promise<string>;
  enqueueCharacterEvidence(
    runId: string,
    meta?: EvidenceJobMetadata
  ): Promise<string>;
  promoteCharacterEvidence(jobId: string, priority: number): Promise<void>;
  work(
    handler: (
      payload: DiscoverCharacterJob,
      context: DiscoveryWorkContext
    ) => Promise<void>
  ): Promise<void>;
  workFingerprintAdmissions(
    handler: (runId: string) => Promise<void>
  ): Promise<void>;
  /**
   * Hands a web edit's rejoin count to the worker. Optional so test queues
   * need not carry it; a web without it logs the rejoin and sends nothing.
   */
  enqueueGroupRejoinNotice?(rejoins: number): Promise<void>;
  workGroupRejoinNotices?(
    handler: (rejoins: number) => Promise<void>
  ): Promise<void>;
  workCharacterEvidence(
    handler: (
      payload: CollectCharacterEvidenceJob,
      context: DiscoveryWorkContext
    ) => Promise<void>
  ): Promise<void>;
  scheduleMaintenanceCleanup(handler: () => Promise<void>): Promise<void>;
  /**
   * Runs `handler` every five minutes, to drive evidence runs whose retry
   * deadline has passed. Separate from the hourly maintenance cleanup because
   * the deadlines it chases are minutes apart: on the hourly cadence every
   * waiting character would sit for up to an extra hour.
   */
  scheduleEvidenceResume(handler: () => Promise<void>): Promise<void>;
  /**
   * Runs the applicant sheet watcher every minute. At most one tick is queued
   * or running across every worker, so a slow Sheet read never overlaps the
   * next tick, and ticks never pile up behind it.
   */
  scheduleApplicantSheetTick(handler: () => Promise<void>): Promise<void>;
  /**
   * The subset of `jobIds` whose evidence job can no longer run: completed,
   * cancelled, failed, or archived out of the job table altogether. A run row
   * still active behind one of these is a run nothing is working on, which is
   * the only way to tell a killed worker's run from one that is simply slow.
   */
  settledEvidenceJobIds(jobIds: readonly string[]): Promise<readonly string[]>;
  stop(options: {
    graceful: boolean;
    timeoutMs: number;
    /**
     * How much of `timeoutMs` a still-running job may spend finishing before
     * its signal is aborted. Capped at half the budget: the remainder belongs
     * to the handler's release path, which is the only thing that takes an
     * abandoned run out of the active set. Absent means abort at once.
     */
    abortGraceMs?: number;
  }): Promise<void>;
  isReady(): boolean;
}

export type CreateDiscoveryQueueOptions = {
  connectionString: string;
  applicationName?: string | undefined;
  /**
   * Set by a process that only sends jobs, such as the web (#843): its pg-boss
   * then neither supervises nor fires cron, which the worker's does for every
   * queue. Never set it on the worker, or nobody expires a dead job or runs a
   * schedule.
   */
  enqueueOnly?: boolean | undefined;
  /**
   * Told about each pg-boss `error` (#868): its pool losing an idle
   * connection, a failed poll or maintenance pass. pg-boss carries on and
   * retries on its next interval; this only reports. The queue listens
   * whether or not this is given, so an unheard `error` never becomes an
   * uncaught exception.
   */
  onError?: DatabaseErrorHandler | undefined;
  /** Told about each pg-boss `warning`, by closed type only (#868). */
  onWarning?: ((warningType: QueueWarningType) => void) | undefined;
  /**
   * How often the discovery and admission workers look for work. For tests
   * only: a long interval shows which jobs were woken for, not polled for.
   */
  sweepPollSeconds?: number | undefined;
};

/**
 * Discovery cycles one worker process runs at once (#842), so two characters
 * refreshing together do not take turns on one slot. Never two for the same
 * character: see `discoveryGroupId`.
 *
 * This does not raise what Blizzard sees. Every cycle shares the process's one
 * Blizzard client, whose limits hold for all of them together, and each cycle
 * still reserves its requests from the one hourly budget. The time a prepaid
 * request may wait to be sent assumes this many sweeps share that client; the
 * worker's runtime test fails if this grows past what that allows.
 */
export const DISCOVERY_CYCLES_AT_ONCE = 2;

/** How often the discovery and admission workers look for work. */
const SWEEP_QUEUE_POLL_SECONDS = 0.5;

/**
 * How often to look for a job only a schedule sends (#843). Nobody waits on
 * the hourly cleanup or the five-minute resume sweep, so polling them twice a
 * second only kept an idle database busy.
 */
const SCHEDULED_QUEUE_POLL_SECONDS = 20;

/**
 * How often the worker checks for due schedules (#843). pg-boss sends a tick
 * only within 60 s of its time, and refuses a check that comes no more than
 * one interval after the last, so a lone worker whose timer lands a hair early
 * waits two. At pg-boss's default of 30 s that is just over the minute and can
 * miss a tick; at 20 s it is 40 s.
 */
const CRON_MONITOR_INTERVAL_SECONDS = 20;

/**
 * How often pg-boss releases jobs that depend on other jobs (#1029). SlashWho
 * sends none, and in 12.27.0 that is all this check does, yet each one commits:
 * at the default of 5 s, twelve disk writes a minute on an idle database.
 */
const FLOW_CHECK_INTERVAL_SECONDS = 3_600;

/**
 * What the queue's pg-boss is built with. Its pool `max` is stated, not left
 * to pg's default, so the connection budget counts what actually runs.
 */
export function discoveryQueueBossOptions(
  options: CreateDiscoveryQueueOptions
): {
  connectionString: string;
  max: number;
  application_name?: string;
  supervise: boolean;
  schedule: boolean;
  cronMonitorIntervalSeconds: number;
  flowIntervalSeconds: number;
} {
  return {
    connectionString: options.connectionString,
    max: QUEUE_POOL_MAX,
    supervise: !options.enqueueOnly,
    schedule: !options.enqueueOnly,
    cronMonitorIntervalSeconds: CRON_MONITOR_INTERVAL_SECONDS,
    flowIntervalSeconds: FLOW_CHECK_INTERVAL_SECONDS,
    ...(options.applicationName
      ? { application_name: options.applicationName }
      : {})
  };
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const queueOptions = {
  retryLimit: 4,
  retryDelay: 1,
  retryBackoff: true,
  retryDelayMax: 1_800,
  expireInSeconds: 1_800
} as const;

const exclusiveQueuePolicyMigration = `
DO $slashwho_queue_upgrade$
BEGIN
  LOCK TABLE pgboss.queue IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE pgboss.job IN SHARE ROW EXCLUSIVE MODE;

  WITH ranked AS (
    SELECT name, id,
      row_number() OVER (
        PARTITION BY name, COALESCE(singleton_key, '')
        ORDER BY (state = 'active') DESC, created_on, id
      ) AS position
    FROM pgboss.job
    WHERE name IN ('discover-character', 'fingerprint-admission', 'collect-character-evidence')
      AND state < 'completed'
  )
  UPDATE pgboss.job AS job
  SET state = 'cancelled', completed_on = now()
  FROM ranked
  WHERE job.name = ranked.name
    AND job.id = ranked.id
    AND ranked.position > 1;

  UPDATE pgboss.job
  SET policy = 'exclusive'
  WHERE name IN ('discover-character', 'fingerprint-admission', 'collect-character-evidence')
    AND state < 'completed'
    AND policy <> 'exclusive';

  UPDATE pgboss.queue
  SET policy = 'exclusive', updated_on = now()
  WHERE name IN ('discover-character', 'fingerprint-admission', 'collect-character-evidence')
    AND policy <> 'exclusive';
END
$slashwho_queue_upgrade$;
`;

function requestedRetryDelaySeconds(
  error: unknown,
  maximumDelaySeconds: number = queueOptions.retryDelayMax
): number | null {
  if (
    typeof error !== "object" ||
    error === null ||
    !("retryable" in error) ||
    error.retryable !== true ||
    !("retryAfterMs" in error) ||
    typeof error.retryAfterMs !== "number" ||
    !Number.isFinite(error.retryAfterMs)
  ) {
    return null;
  }
  const retryDelaySeconds = error.retryAfterMs / 1_000;
  return Number.isInteger(retryDelaySeconds) &&
    retryDelaySeconds >= 1 &&
    retryDelaySeconds <= maximumDelaySeconds
    ? retryDelaySeconds
    : null;
}

/**
 * pg-boss sets `start_after` when a job is queued and moves it to the end of
 * the delay on every retry, and claims a job only once it has passed. Both
 * times come from the database clock, so a negative wait means they cannot be
 * trusted rather than that the clocks disagree.
 */
function slotWaitMs(job: { startAfter: Date; startedOn: Date }): number | null {
  const wait = job.startedOn?.getTime() - job.startAfter?.getTime();
  return wait >= 0 ? wait : null;
}

/**
 * The pg-boss group that keeps one character's cycles apart. The singleton key
 * cannot: every cycle of a chain has its own, and the next one is queued before
 * the last has written its connections and ended. By character rather than by
 * run, because a new refresh and the chain it may replace are different runs
 * of one character that share its sweep cursor.
 */
function discoveryGroupId(key: CharacterKey): string {
  return canonicalCharacterId(key);
}

type SqlExecutor = {
  executeSql(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export async function updateActiveRetryDelay(
  db: SqlExecutor,
  jobId: string,
  retryDelaySeconds: number,
  queueName = discoverCharacterQueueName
): Promise<void> {
  const result = await db.executeSql(
    `UPDATE pgboss.job
     SET retry_delay = $2, retry_backoff = false,
         retry_delay_max = $2
     WHERE id = $1::uuid
       AND name = $3
       AND state = 'active'
     RETURNING id`,
    [jobId, retryDelaySeconds, queueName]
  );
  if (result.rows.length !== 1) throw new Error("retry_delay_update_failed");
}

export function createDiscoveryQueue(
  options: CreateDiscoveryQueueOptions
): DiscoveryQueue {
  const boss = new PgBoss(discoveryQueueBossOptions(options));
  boss.on("error", (error: unknown) => {
    try {
      options.onError?.(queueErrorCause(error));
    } catch {
      // Reporting failed; pg-boss carries on regardless.
    }
  });
  boss.on("warning", (warning: unknown) => {
    try {
      options.onWarning?.(queueWarningType(warning));
    } catch {
      // As above.
    }
  });
  const inFlight = new Set<Promise<void>>();
  /**
   * Aborted by `stop`, so a shutdown can end work it cannot wait out. Every
   * handler sees this alongside pg-boss's own per-job signal rather than
   * instead of it: that one still carries job expiry and heartbeat failure.
   */
  const shutdown = new AbortController();
  let ready = false;
  let maintenanceRegistered = false;
  let evidenceResumeRegistered = false;
  let applicantSheetTickRegistered = false;
  let fingerprintAdmissionsRegistered = false;
  let groupRejoinNoticesRegistered = false;
  let characterEvidenceRegistered = false;
  let acceptingFingerprintAdmissions = false;
  const sweepPollSeconds = options.sweepPollSeconds ?? SWEEP_QUEUE_POLL_SECONDS;
  const discoveryWorkerIds: string[] = [];
  let admissionWorkerId: string | undefined;

  /**
   * Has this process's own worker look for the job just stored now, not at its
   * next poll (#840). A sweep chain passes through both queues between every
   * two cycles, so each hop saved is saved on every cycle. A busy worker looks
   * again as soon as it is free.
   *
   * Only a hint: it carries no state, and a process without that worker, or a
   * wake that fails, leaves the job to the poll. So does a second job stored
   * before the worker looks: one wake covers one look, which takes one job.
   *
   * One order the poll used to hide: admission jobs are unique per run, so a
   * cycle that ended while the admission job that dispatched it was still
   * active would have its own refused. Its waiting admission survives, and the
   * five-minute recovery queues it again.
   */
  function wake(workerId: string | undefined): void {
    if (workerId === undefined) return;
    try {
      boss.notifyWorker(workerId);
    } catch {
      // The job is stored; the poll finds it.
    }
  }

  async function settleInFlight(timeoutMs: number): Promise<void> {
    const executions = [...inFlight];
    if (executions.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new DiscoveryQueueStopTimeoutError()),
        timeoutMs
      );
      timer.unref();
    });
    try {
      await Promise.race([Promise.allSettled(executions), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function existingSingletonJobId(
    queueName: string,
    singletonKey: string
  ): Promise<string | null> {
    const result = await boss.getDb().executeSql(
      `SELECT id::text AS id FROM pgboss.job
       WHERE name = $1 AND singleton_key = $2
         AND state IN ('created', 'retry', 'active')
       ORDER BY created_on DESC LIMIT 1`,
      [queueName, singletonKey]
    );
    const row = result.rows[0] as { id?: unknown } | undefined;
    return typeof row?.id === "string" ? row.id : null;
  }

  async function promoteCharacterEvidence(jobId: string, priority: number) {
    if (!ready) throw new Error("discovery_queue_not_ready");
    if (!uuidPattern.test(jobId)) throw new Error("invalid_evidence_job_id");
    if (!Number.isInteger(priority) || priority < 0 || priority > 30)
      throw new Error("invalid_evidence_priority");
    // pg-boss 12.27.0 private schema contract: pin changes with the Docker
    // promotion test. Claimed/settled jobs are expected no-ops; never duplicate.
    await boss.getDb().executeSql(
      `UPDATE pgboss.job SET priority = GREATEST(priority, $2)
       WHERE name = $3 AND id = $1::uuid AND state IN ('created', 'retry')`,
      [jobId, priority, collectCharacterEvidenceQueueName]
    );
  }

  /**
   * Lifts every discovery job that has been ready for longer than a
   * continuation yields to the searches' priority, where its age puts it ahead
   * of any search queued after it (#1036). Run before each search is stored:
   * only a new search can hold a continuation back, so nothing else has to
   * watch the clock. It counts from `start_after`, which a retry moves on, so
   * a backoff is not time spent waiting for a slot.
   *
   * Skips a locked job: a worker is claiming it, or another search lifting it.
   */
  async function endLongYields(): Promise<void> {
    // pg-boss 12.27.0 private schema contract: pin changes with the Docker test.
    await boss.getDb().executeSql(
      `UPDATE pgboss.job SET priority = $2
       WHERE name = $1 AND id IN (
         SELECT id FROM pgboss.job
         WHERE name = $1 AND state IN ('created', 'retry') AND priority < $2
           AND start_after <= now() - $3 * interval '1 millisecond'
         FOR UPDATE SKIP LOCKED
       )`,
      [discoverCharacterQueueName, SEARCH_PRIORITY, CONTINUATION_MAX_YIELD_MS]
    );
  }

  return {
    async start() {
      await boss.start();
      await boss.createQueue(discoverCharacterQueueName, {
        ...queueOptions,
        // pg-boss persists this policy and its singleton-key index, so duplicate
        // recovery sends from a restarted worker remain one durable delivery.
        policy: "exclusive"
      });
      await boss.updateQueue(discoverCharacterQueueName, queueOptions);
      await boss.createQueue(fingerprintAdmissionQueueName, {
        policy: "exclusive",
        retryLimit: 2_147_483_647,
        retryDelay: 60,
        expireInSeconds: 300
      });
      await boss.createQueue(collectCharacterEvidenceQueueName, {
        ...queueOptions,
        policy: "exclusive"
      });
      // pg-boss deliberately makes createQueue idempotent and forbids changing
      // policy through updateQueue. Migrate deployed queues and their runnable
      // jobs atomically before this worker accepts sends or registers work.
      await boss.getDb().executeSql(exclusiveQueuePolicyMigration);
      await boss.updateQueue(fingerprintAdmissionQueueName, {
        retryLimit: 2_147_483_647,
        retryDelay: 60,
        expireInSeconds: 300
      });
      await boss.updateQueue(collectCharacterEvidenceQueueName, queueOptions);
      // A few retries for a webhook outage; an alert older than a day is
      // noise, so the job expires rather than retrying for ever.
      await boss.createQueue(groupRejoinNoticeQueueName, {
        retryLimit: 5,
        retryDelay: 60,
        expireInSeconds: 300,
        retentionSeconds: 86_400
      });
      acceptingFingerprintAdmissions = true;
      ready = true;
    },

    async enqueue(payload) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      const singletonKey = payload.admissionId
        ? `${payload.runId}:admission:${payload.admissionId}`
        : payload.continuation
          ? `${payload.runId}:continuation`
          : payload.runId;
      // Caller objects can be structurally wider than the type, including the
      // nested key. Only explicit queue fields may reach durable job storage.
      const data: DiscoverCharacterJob = {
        runId: payload.runId,
        key: {
          region: payload.key.region,
          realm: payload.key.realm,
          name: payload.key.name
        }
      };
      if (payload.correlationId !== undefined)
        data.correlationId = payload.correlationId;
      if (payload.enqueuedAt !== undefined)
        data.enqueuedAt = payload.enqueuedAt;
      if (payload.continuation === true) data.continuation = true;
      if (payload.admissionId !== undefined)
        data.admissionId = payload.admissionId;
      if (payload.attemptBase !== undefined)
        data.attemptBase = payload.attemptBase;
      const priority = discoveryJobPriority(data);
      if (priority === SEARCH_PRIORITY) await endLongYields();
      const id = await boss.send(discoverCharacterQueueName, data, {
        singletonKey,
        priority,
        group: { id: discoveryGroupId(data.key) }
      });
      // Every slot: a busy one looks again only when its own cycle ends, and
      // this process cannot tell which is free.
      if (id) for (const workerId of discoveryWorkerIds) wake(workerId);
      return (
        id ??
        (await existingSingletonJobId(
          discoverCharacterQueueName,
          singletonKey
        )) ??
        (() => {
          throw new Error("discovery_queue_enqueue_not_created");
        })()
      );
    },

    async enqueueFingerprintAdmission(runId) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      const id = await boss.send(
        fingerprintAdmissionQueueName,
        { runId },
        {
          singletonKey: runId
        }
      );
      if (id) wake(admissionWorkerId);
      return (
        id ??
        (await existingSingletonJobId(fingerprintAdmissionQueueName, runId)) ??
        (() => {
          throw new Error("fingerprint_admission_enqueue_not_created");
        })()
      );
    },

    async enqueueCharacterEvidence(runId, meta) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      const data: CollectCharacterEvidenceJob = { runId };
      if (meta?.correlationId !== undefined)
        data.correlationId = meta.correlationId;
      if (meta?.enqueuedAt !== undefined) data.enqueuedAt = meta.enqueuedAt;
      if (meta?.mode !== undefined) data.mode = meta.mode;
      const id = await boss.send(collectCharacterEvidenceQueueName, data, {
        singletonKey: runId,
        ...(meta?.priority !== undefined ? { priority: meta.priority } : {})
      });
      const jobId =
        id ??
        (await existingSingletonJobId(
          collectCharacterEvidenceQueueName,
          runId
        )) ??
        (() => {
          throw new Error("character_evidence_enqueue_not_created");
        })();
      if (id === null && meta?.priority !== undefined) {
        await promoteCharacterEvidence(jobId, meta.priority);
      }
      return jobId;
    },

    promoteCharacterEvidence,

    async work(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      const deliver = async ([
        job
      ]: JobWithMetadata<DiscoverCharacterJob>[]) => {
        if (!job) return;
        const execution = (async () => {
          try {
            await handler(job.data, {
              jobId: job.id,
              attempt: job.retryCount + 1,
              maxAttempts: job.retryLimit + 1,
              signal: AbortSignal.any([job.signal, shutdown.signal])
            });
          } catch (error) {
            const retryDelaySeconds = requestedRetryDelaySeconds(error);
            if (retryDelaySeconds !== null) {
              await updateActiveRetryDelay(
                boss.getDb(),
                job.id,
                retryDelaySeconds
              );
            }
            throw error;
          }
        })();
        inFlight.add(execution);
        try {
          await execution;
        } finally {
          inFlight.delete(execution);
        }
      };
      // One registration a slot, not one with `localConcurrency: 2`: pg-boss
      // returns, and `notifyWorker` wakes, only the first worker of a
      // registration, so the other slot would be left to its poll. The group
      // count is kept per queue, so it still holds across both.
      for (let slot = 0; slot < DISCOVERY_CYCLES_AT_ONCE; slot += 1) {
        discoveryWorkerIds.push(
          await boss.work<
            DiscoverCharacterJob,
            void,
            {
              pollingIntervalSeconds: number;
              includeMetadata: true;
              localConcurrency: number;
              localGroupConcurrency: number;
            }
          >(
            discoverCharacterQueueName,
            {
              pollingIntervalSeconds: sweepPollSeconds,
              includeMetadata: true,
              localConcurrency: 1,
              localGroupConcurrency: 1
            },
            deliver
          )
        );
      }
    },

    async enqueueGroupRejoinNotice(rejoins) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (!Number.isInteger(rejoins) || rejoins < 1) return;
      const data: GroupRejoinNoticeJob = { rejoins };
      await boss.send(groupRejoinNoticeQueueName, data);
    },

    async workGroupRejoinNotices(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (groupRejoinNoticesRegistered) return;
      await boss.work<GroupRejoinNoticeJob>(
        groupRejoinNoticeQueueName,
        { pollingIntervalSeconds: 5 },
        async ([job]) => {
          const rejoins = job?.data.rejoins;
          if (!Number.isInteger(rejoins) || (rejoins ?? 0) < 1) return;
          const execution = handler(rejoins!);
          inFlight.add(execution);
          try {
            await execution;
          } finally {
            inFlight.delete(execution);
          }
        }
      );
      groupRejoinNoticesRegistered = true;
    },

    async workFingerprintAdmissions(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (fingerprintAdmissionsRegistered) return;
      admissionWorkerId = await boss.work<
        FingerprintAdmissionJob,
        void,
        { pollingIntervalSeconds: number; includeMetadata: true }
      >(
        fingerprintAdmissionQueueName,
        { pollingIntervalSeconds: sweepPollSeconds, includeMetadata: true },
        async ([job]) => {
          if (!job || !acceptingFingerprintAdmissions) return;
          const execution = (async () => {
            try {
              await handler(job.data.runId);
            } catch (error) {
              const retryDelaySeconds = requestedRetryDelaySeconds(
                error,
                86_400
              );
              if (retryDelaySeconds !== null) {
                await updateActiveRetryDelay(
                  boss.getDb(),
                  job.id,
                  retryDelaySeconds,
                  fingerprintAdmissionQueueName
                );
              }
              throw error;
            }
          })();
          inFlight.add(execution);
          try {
            await execution;
          } finally {
            inFlight.delete(execution);
          }
        }
      );
      fingerprintAdmissionsRegistered = true;
    },

    async workCharacterEvidence(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (characterEvidenceRegistered) return;
      await boss.work<
        CollectCharacterEvidenceJob,
        void,
        {
          pollingIntervalSeconds: number;
          includeMetadata: true;
          localConcurrency: number;
        }
      >(
        collectCharacterEvidenceQueueName,
        {
          pollingIntervalSeconds: 0.5,
          includeMetadata: true,
          // One run at a time, deliberately. The binding constraint on evidence
          // collection is the hourly Warcraft Logs points allowance, not worker
          // slots: parallel runs do not collect more per hour, they reach the
          // ceiling sooner. On 2026-09-18 three runs at this setting spent the
          // whole 18000-point allowance in eight minutes and produced the same
          // failures faster, not more coverage.
          //
          // Serial execution is also what makes the two points measurements
          // mean anything. The #283 admission check reads the remaining
          // allowance and then acts on it, so it is only sound when no other
          // run can spend between the read and the act; and `pointsSpentByRun`
          // is a before/after delta, so overlapping runs charge their spend to
          // each other.
          //
          // This is per worker instance. One instance runs today, so this is
          // sufficient. Scaling horizontally would reintroduce the race across
          // instances, and that -- not now -- is when a shared reservation
          // stops being premature.
          localConcurrency: 1
        },
        async ([job]) => {
          if (!job) return;
          const execution = (async () => {
            try {
              await handler(job.data, {
                attempt: job.retryCount + 1,
                maxAttempts: job.retryLimit + 1,
                slotWaitMs: slotWaitMs(job),
                signal: AbortSignal.any([job.signal, shutdown.signal])
              });
            } catch (error) {
              // A points-budget refusal carries how long to wait. Without this
              // the job retries on the 1-second backoff, straight into another
              // refusal, and exhausts retryLimit in seconds.
              const retryDelaySeconds = requestedRetryDelaySeconds(error);
              if (retryDelaySeconds !== null) {
                await updateActiveRetryDelay(
                  boss.getDb(),
                  job.id,
                  retryDelaySeconds,
                  collectCharacterEvidenceQueueName
                );
              }
              throw error;
            }
          })();
          inFlight.add(execution);
          try {
            await execution;
          } finally {
            inFlight.delete(execution);
          }
        }
      );
      characterEvidenceRegistered = true;
    },

    async scheduleMaintenanceCleanup(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (maintenanceRegistered) return;
      await boss.createQueue(maintenanceCleanupQueueName, {
        retryLimit: 2,
        retryDelay: 60,
        expireInSeconds: 300
      });
      await boss.updateQueue(maintenanceCleanupQueueName, {
        retryLimit: 2,
        retryDelay: 60,
        expireInSeconds: 300
      });
      await boss.schedule(
        maintenanceCleanupQueueName,
        "0 * * * *",
        {},
        { tz: "UTC" }
      );
      await boss.work(
        maintenanceCleanupQueueName,
        { pollingIntervalSeconds: SCHEDULED_QUEUE_POLL_SECONDS },
        async () => {
          const execution = handler();
          inFlight.add(execution);
          try {
            await execution;
          } finally {
            inFlight.delete(execution);
          }
        }
      );
      maintenanceRegistered = true;
    },

    async scheduleEvidenceResume(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (evidenceResumeRegistered) return;
      // A tick only reserves and enqueues, so it is quick and cheap. It is
      // also idempotent -- a tick that does nothing costs one query -- which
      // is why a missed run needs no catching up and one retry is plenty.
      const options = {
        retryLimit: 1,
        retryDelay: 60,
        expireInSeconds: 120
      };
      await boss.createQueue(evidenceResumeQueueName, options);
      await boss.updateQueue(evidenceResumeQueueName, options);
      await boss.schedule(
        evidenceResumeQueueName,
        "*/5 * * * *",
        {},
        {
          tz: "UTC"
        }
      );
      await boss.work(
        evidenceResumeQueueName,
        { pollingIntervalSeconds: SCHEDULED_QUEUE_POLL_SECONDS },
        async () => {
          const execution = handler();
          inFlight.add(execution);
          try {
            await execution;
          } finally {
            inFlight.delete(execution);
          }
        }
      );
      evidenceResumeRegistered = true;
    },

    async scheduleApplicantSheetTick(handler) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      if (applicantSheetTickRegistered) return;
      // Exclusive: one tick queued or active across every worker, so a deploy's
      // overlap or a second replica never runs two polls at once, and a slow
      // tick drops the next minute's job rather than queueing it behind. A
      // missed minute needs no retry: the next one does the same work.
      // createQueue is idempotent and the policy is fixed at creation, so this
      // queue is born exclusive and never needs the policy migration.
      await boss.createQueue(applicantSheetTickQueueName, {
        policy: "exclusive",
        retryLimit: 0,
        expireInSeconds: 300
      });
      await boss.updateQueue(applicantSheetTickQueueName, {
        retryLimit: 0,
        expireInSeconds: 300
      });
      await boss.schedule(
        applicantSheetTickQueueName,
        "* * * * *",
        {},
        {
          tz: "UTC"
        }
      );
      await boss.work(
        applicantSheetTickQueueName,
        { pollingIntervalSeconds: 0.5 },
        async () => {
          const execution = handler();
          inFlight.add(execution);
          try {
            await execution;
          } finally {
            inFlight.delete(execution);
          }
        }
      );
      applicantSheetTickRegistered = true;
    },

    async settledEvidenceJobIds(jobIds) {
      if (!ready) throw new Error("discovery_queue_not_ready");
      // A non-uuid id would fail the cast and take the whole sweep down with
      // it, so it is left out and answers to the recovery time cutoff instead.
      const candidates = jobIds.filter((id) => uuidPattern.test(id));
      if (candidates.length === 0) return [];
      // The enum ordering (created < retry < active < completed < cancelled <
      // failed) is the same test the queue's own policy migration uses, and
      // `name` narrows the scan to this queue's rows. An id with no row at all
      // -- deleted once its retention elapsed -- is absent from `runnable` and
      // so counts as settled, which is what it is. pg-boss's own expiry path
      // deletes and reinserts a timed-out job under the same id, so a run's
      // recorded job id still matches across every retry.
      const result = await boss.getDb().executeSql(
        `SELECT id::text AS id FROM pgboss.job
         WHERE name = $1 AND id = ANY($2::uuid[]) AND state < 'completed'`,
        [collectCharacterEvidenceQueueName, candidates]
      );
      const runnable = new Set(
        result.rows
          .map((row) => (row as { id?: unknown }).id)
          .filter((id): id is string => typeof id === "string")
      );
      return candidates.filter((id) => !runnable.has(id));
    },

    async stop({ graceful, timeoutMs, abortGraceMs }) {
      ready = false;
      maintenanceRegistered = false;
      evidenceResumeRegistered = false;
      applicantSheetTickRegistered = false;
      fingerprintAdmissionsRegistered = false;
      characterEvidenceRegistered = false;
      acceptingFingerprintAdmissions = false;
      // The budget is split rather than spent entirely on waiting (#306). An
      // evidence run takes 199-591 seconds, so no realistic drain budget lets
      // one finish; waiting out the whole of it only guaranteed that the
      // handler's release path never ran. Half is the ceiling on the wait, so
      // there is always a remainder for the release itself.
      const graceMs = graceful
        ? Math.min(Math.max(abortGraceMs ?? 0, 0), Math.floor(timeoutMs / 2))
        : 0;
      let stopFailure: { error: unknown } | undefined;
      try {
        // pg-boss stops polling immediately and then waits for active jobs, so
        // this is the grace: nothing new is fetched during it, and a job that
        // is nearly done still gets to finish.
        await boss.stop({ graceful, timeout: graceful ? graceMs : timeoutMs });
      } catch (error) {
        stopFailure = { error };
      }
      // Whatever is still running now cannot finish inside this shutdown.
      // Aborting is what gives the handler its one database write -- releasing
      // the run -- instead of dying mid-flight with it left `running`.
      if (!shutdown.signal.aborted) {
        shutdown.abort(new Error("worker_shutdown"));
      }
      // The declared remainder, not the measured one: pg-boss floors its own
      // stop timeout at one second, and a grace shorter than that must not be
      // allowed to eat the window the release needs.
      await settleInFlight(timeoutMs - graceMs);
      if (stopFailure) throw stopFailure.error;
    },

    isReady() {
      return ready;
    }
  };
}
