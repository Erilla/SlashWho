import {
  BLIZZARD_WEB_REQUEST_LIMITS,
  encryptAccountMail,
  encryptCredential,
  PREPAID_SEND_MARGIN_MS,
  upstreamThrottleRecord
} from "@slashwho/application";
import { hkdfSync } from "node:crypto";
import type {
  ApplicantEvidenceJobHandler,
  ApplicantEvidenceJobHandlerOptions,
  DiscoveryJobHandler,
  DiscoveryJobHandlerOptions,
  EvidenceRunNotifier,
  ProcessStats,
  ProcessStatsSampler
} from "@slashwho/application";
import {
  DISCOVERY_CYCLES_AT_ONCE,
  DiscoveryQueueStopTimeoutError,
  WORKER_POOL_MAX
} from "@slashwho/database";
import { BLIZZARD_REQUEST_DEADLINE_MS } from "@slashwho/blizzard";
import type { CharacterKey } from "@slashwho/domain";
import type {
  SupersededEvidencePrune,
  CharacterConnectionRepository,
  DiscoverCharacterJob,
  DiscoveryQueue,
  DiscoveryWorkContext,
  Repositories,
  StagedEvidenceCollection
} from "@slashwho/database";
import type { RaiderIoGateway } from "@slashwho/raiderio";
import type { WarcraftLogsGateway } from "@slashwho/warcraftlogs";
import { describe, expect, it, type Mock, vi } from "vitest";

import {
  ANNOUNCEMENT_DRAIN_TIMEOUT_MS,
  createAnnouncementQueue,
  type AnnouncementQueue,
  type AnnouncementQueueOptions
} from "./announcement-queue";
import {
  closeStaleApplicantApplications,
  linkApplicantApplications,
  settleApplicantApplications
} from "./applicant-links";
import { drainApplicantIntents, pollApplicantSheet } from "./applicant-watcher";
import type { WorkerConfig } from "./config";
import {
  announceNewApplicantIntents,
  createDiscoveryRunNotifier,
  createEvidenceRunNotifier,
  createFingerprintAlertNotifier
} from "./notifiers";
import {
  BLIZZARD_WORKER_REQUEST_LIMITS,
  CHARACTER_GROUPS_EXPIRY_BUDGET_MS,
  CHARACTER_GROUPS_RECOMPUTE_BUDGET_MS,
  EVIDENCE_PRUNE_BUDGET_MS,
  createEvidenceGateway,
  createFingerprintIntegration,
  fingerprintParserReporters,
  FINGERPRINT_PARSER_LOG_INTERVAL_MS,
  createRaiderIoGateway,
  createWorkerRuntime,
  createAccountWarcraftLogsResolver,
  defaultWorkerRuntimeDependencies,
  workerPoolConfig,
  workerQueueOptions
} from "./runtime";

// The applicant watcher builds its Sheet client itself rather than taking it
// as a dependency, so the tests that switch the watcher on stub the client and
// the poll and drain it feeds. Every other test leaves the watcher disabled,
// where none of these is ever reached.
vi.mock("./applicant-sheet", () => ({
  createApplicantSheetClient: vi.fn(() => ({ readRows: vi.fn(async () => []) }))
}));
vi.mock("./applicant-links", () => ({
  linkApplicantApplications: vi.fn(async () => ({
    linked: 1,
    waiting: 0,
    suppressed: 0,
    same_character: 0,
    skipped_region: 0,
    skipped_excluded: 0,
    skipped_cross_group: 0,
    skipped_rejected: 0,
    needed_link_pairs: 0,
    expired: 0,
    failed: 0
  })),
  closeStaleApplicantApplications: vi.fn(async () => ({
    expired: 0,
    deleted: 0
  })),
  settleApplicantApplications: vi.fn(async () => 0)
}));
vi.mock("./applicant-watcher", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./applicant-watcher")>()),
  pollApplicantSheet: vi.fn(),
  drainApplicantIntents: vi.fn()
}));

const noDrainDeferrals = {
  identity_unavailable: 0,
  reservation_refused: 0,
  raiderio_failed: 0,
  queue_failed: 0,
  error: 0
};
const noPollDeferrals = {
  check_limit: 0,
  resolver_missing: 0,
  points_blocked: 0,
  points_low: 0,
  identity_unavailable: 0,
  error: 0
};

it("announces newly recorded applicant intents without alerting on baseline or unchanged polls", async () => {
  const notify = vi.fn(async () => undefined);
  const notifier = { notify };

  await announceNewApplicantIntents({ baseline: true, created: 2 }, notifier);
  await announceNewApplicantIntents({ baseline: false, created: 0 }, notifier);
  await announceNewApplicantIntents({ baseline: false, created: 2 }, notifier);

  expect(notify).toHaveBeenCalledExactlyOnceWith({
    event: "applicant_new_intents",
    details: { count: 2 }
  });
});

it("announces applicant details with both the character and dossier links", async () => {
  const notify = vi.fn(async () => undefined);
  await announceNewApplicantIntents(
    {
      baseline: false,
      created: 1,
      newApplicants: [
        {
          battletag: "Aria#123",
          discordId: "123456789012345678",
          characterName: "Aria",
          characterUrl: "https://raider.io/characters/eu/example/aria",
          dossierPath: "/dossiers/eu/example/aria"
        }
      ]
    },
    { notify },
    undefined,
    "https://web-test.example.test"
  );
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    event: "applicant_new_intents",
    details: { count: 1 },
    applicant: {
      battletag: "Aria#123",
      discordId: "123456789012345678",
      characterName: "Aria",
      characterUrl: "https://raider.io/characters/eu/example/aria",
      dossierUrl: "https://web-test.example.test/dossiers/eu/example/aria"
    }
  });
});

it("sends a new response's detailed alert even when all of its links were deferred", async () => {
  // Break caught: a response whose links were all deferred created nothing,
  // and the early return on created === 0 dropped its only detailed alert.
  const notify = vi.fn(async () => undefined);
  await announceNewApplicantIntents(
    {
      baseline: false,
      created: 0,
      newApplicants: [
        {
          battletag: "Aria#123",
          characterUrl: "https://raider.io/characters/eu/example/aria"
        }
      ]
    },
    { notify }
  );
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    event: "applicant_new_intents",
    details: { count: 1 },
    applicant: {
      battletag: "Aria#123",
      characterUrl: "https://raider.io/characters/eu/example/aria"
    }
  });
});

it("sends no count-only ping when a deferred occurrence is admitted later", async () => {
  // Break caught: admitting an already-announced occurrence created an
  // intent with no new response, and fell into a detail-less count ping.
  const notify = vi.fn(async () => undefined);
  await announceNewApplicantIntents(
    { baseline: false, created: 1, newApplicants: [] },
    { notify }
  );
  expect(notify).not.toHaveBeenCalled();
});

it("does not let an applicant alert failure interrupt intake", async () => {
  const notify = vi.fn(async () => {
    throw new Error("webhook unavailable");
  });

  await expect(
    announceNewApplicantIntents({ baseline: false, created: 1 }, { notify })
  ).resolves.toBeUndefined();
  expect(notify).toHaveBeenCalledOnce();
});

it("continues notifying later applicants when one delivery throws", async () => {
  const received: string[] = [];
  const notify = vi.fn(
    async (alert: { applicant?: { battletag?: string | undefined } }) => {
      received.push(alert.applicant?.battletag ?? "");
      if (received.length === 1) throw new Error("webhook unavailable");
    }
  );
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  await announceNewApplicantIntents(
    {
      baseline: false,
      created: 2,
      newApplicants: [
        {
          battletag: "First#111",
          characterUrl: "https://raider.io/characters/eu/example/first"
        },
        {
          battletag: "Second#222",
          characterUrl: "https://raider.io/characters/eu/example/second"
        }
      ]
    },
    { notify },
    logger
  );
  expect(received).toEqual(["First#111", "Second#222"]);
  expect(logger.warn).toHaveBeenCalledWith({
    event: "applicant_announcement_failed",
    errorName: "Error",
    errorCode: null
  });
});

it("resolves the worker account key only while active and at the reserved version", async () => {
  const masterKey = Buffer.alloc(32, 7);
  const key = Buffer.from(
    hkdfSync("sha256", masterKey, "", "account-provider-credentials-v1", 32)
  );
  let row: { encryptedPayload: string; version: number } | null = {
    encryptedPayload: encryptCredential(
      JSON.stringify({ clientId: "alice-id", clientSecret: "alice-key" }),
      key
    ),
    version: 1
  };
  const get = vi.fn(async () => row);
  const resolve = createAccountWarcraftLogsResolver({ get }, masterKey);
  expect(await resolve("alice", 1)).toEqual({
    values: { clientId: "alice-id", clientSecret: "alice-key" },
    version: 1
  });
  row = { ...row, version: 2 };
  expect(await resolve("alice", 1)).toBeNull();
  row = null;
  expect(await resolve("alice", 1)).toBeNull();
  expect(get).toHaveBeenCalledWith("alice", "warcraftlogs");
});

type LevelledMocks = Record<
  "info" | "warn" | "error",
  {
    mock: {
      calls: unknown[][];
      invocationCallOrder: number[];
    };
  }
>;

/** Every record a mocked logger wrote, in order, with its level (#869). */
function written(
  logger: LevelledMocks,
  event?: string
): Array<{ level: string; record: Record<string, unknown> }> {
  return (["info", "warn", "error"] as const)
    .flatMap((level) =>
      logger[level].mock.calls.map((call, index) => ({
        level,
        record: call[0] as Record<string, unknown>,
        order: logger[level].mock.invocationCallOrder[index]!
      }))
    )
    .sort((a, b) => a.order - b.order)
    .filter(({ record }) => event === undefined || record.event === event)
    .map(({ level, record }) => ({ level, record }));
}

const config: WorkerConfig = {
  applicantWatcher: {
    enabled: false,
    column: "F",
    cadenceMs: 300_000,
    perTick: 1,
    perDay: 5,
    backlog: 100,
    queueDepth: 10,
    minimumPoints: 3500,
    linkingEnabled: false
  },
  evidencePrune: { enabled: false, walBudgetBytes: 1_024 },
  databaseUrl: "postgres://worker:secret@database/slashwho",
  healthHost: "127.0.0.1",
  port: 3001,
  workerDrainTimeoutMs: 12_345,
  workerAbortGraceMs: 5_000,
  databaseStartupAttempts: 3,
  databaseStartupRetryMs: 10,
  discoveryRequestCap: 12,
  negativeCacheTtlMs: 300_000,
  raiderIoBaseUrl: "https://raider.io",
  raiderIoTimeoutMs: 5_000,
  blizzardClientId: "worker-client-id",
  blizzardClientSecret: "worker-client-secret",
  warcraftLogsClientId: "warcraft-logs-client-id",
  warcraftLogsClientSecret: "warcraft-logs-client-secret",
  evidenceRequestCap: 500,
  evidenceCapRetryMs: 1_800_000,
  evidenceTransientRetryMs: 900_000,
  evidenceResumeSweepLimit: 25,
  evidenceFreshnessHours: 24,
  evidencePointsReserve: 1_500,
  evidenceKillSettleDays: 7,
  evidenceRetryCostCeiling: 250,
  evidenceFailureCooldownMs: 1_800_000,
  evidenceParseRequestCap: 8,
  evidenceTierSearchRequestCap: 60,
  blizzardSweepRequestCap: 300,
  blizzardSweepFirstCycleCap: 50,
  blizzardHourlyRequestBudget: 28_800,
  fingerprintMinimumCommon: 200,
  fingerprintMinimumIdenticalPercent: 20,
  fingerprintSweepCadenceHours: 168,
  evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
};

function runtimeFakes(
  options: {
    probeHasCompletedRun?: boolean;
    queueDepthRows?: Array<Record<string, unknown>> | Error;
  } = {}
) {
  let connectionAttempts = 0;
  let ended = false;
  let queueReady = false;
  let workHandler:
    | ((
        payload: DiscoverCharacterJob,
        context: DiscoveryWorkContext
      ) => Promise<void>)
    | undefined;
  let maintenanceHandler: (() => Promise<void>) | undefined;
  let evidenceResumeHandler: (() => Promise<void>) | undefined;
  let applicantSheetTickHandler: (() => Promise<void>) | undefined;
  let admissionHandler: ((runId: string) => Promise<void>) | undefined;
  let evidenceWorkHandler:
    | ((
        payload: { runId: string },
        context: DiscoveryWorkContext
      ) => Promise<void>)
    | undefined;
  const pendingDispatches: DiscoverCharacterJob[] = [];
  const recoveredDispatches: string[] = [];
  const enqueued: DiscoverCharacterJob[] = [];
  const evidenceEnqueues: Array<{
    runId: string;
    meta: unknown;
  }> = [];
  const fingerprintAdmissions: string[] = [];
  const waitingFingerprintRuns: string[] = [];
  // Chains with a cursor and no live admission. Queuing one consumes it, as
  // the repository's inserted `waiting` row takes it out of the next batch.
  const strandedContinuationRuns: string[] = [];
  const admittedFingerprintRuns = new Set<string>();
  const admittedUndispatchedFingerprintRuns: string[] = [];
  const dispatchedFingerprintRuns: string[] = [];
  let resumeState: {
    resumeAfter: string;
    snapshotId: string;
    /** The run that published `snapshotId`, and so owns this cursor. */
    runId: string;
    limitationCode: string | null;
  } | null = null;
  const queue: DiscoveryQueue = {
    async start() {
      queueReady = true;
    },
    async enqueue(payload) {
      enqueued.push(payload);
      return payload.runId;
    },
    async enqueueFingerprintAdmission(runId) {
      fingerprintAdmissions.push(runId);
      return runId;
    },
    async promoteCharacterEvidence() {},
    async enqueueCharacterEvidence(runId, meta) {
      evidenceEnqueues.push({ runId, meta });
      return runId;
    },
    async work(handler) {
      workHandler = handler;
    },
    async scheduleMaintenanceCleanup(handler) {
      maintenanceHandler = handler;
    },
    async scheduleEvidenceResume(handler) {
      evidenceResumeHandler = handler;
    },
    async scheduleApplicantSheetTick(handler) {
      applicantSheetTickHandler = handler;
    },
    async settledEvidenceJobIds(jobIds: readonly string[]) {
      return jobIds.filter((id) => settledEvidenceJobs.includes(id));
    },
    async workFingerprintAdmissions(handler) {
      admissionHandler = handler;
    },
    async workCharacterEvidence(handler) {
      evidenceWorkHandler = handler;
    },
    async stop() {
      queueReady = false;
    },
    isReady() {
      return queueReady;
    }
  };
  const handler: DiscoveryJobHandler = { execute: vi.fn(async () => {}) };
  const evidenceHandler: ApplicantEvidenceJobHandler = {
    execute: vi.fn(async () => {})
  };
  const queueDepthQueries: Array<unknown[] | undefined> = [];
  const pool = {
    async query(text: string, values?: unknown[]) {
      if (text.includes("oldest_wait_ms")) {
        queueDepthQueries.push(values);
        if (options.queueDepthRows instanceof Error) {
          throw options.queueDepthRows;
        }
        return { rows: options.queueDepthRows ?? [] };
      }
      if (text.includes("MAX(completed_at)")) {
        const noRunAge = text.includes(
          "WHEN MAX(completed_at) IS NULL THEN NULL"
        )
          ? null
          : "0";
        return {
          rows: [
            {
              last_successful_run_age_ms:
                options.probeHasCompletedRun === false ? noRunAge : "12345",
              queue_depth: "2"
            }
          ]
        };
      }
      connectionAttempts += 1;
      if (connectionAttempts < 3) throw new Error("database_starting");
      return { rows: [{ "?column?": 1 }] };
    },
    async end() {
      ended = true;
    }
  };
  const migrations = vi.fn(async () => {});
  const cleanup = {
    rateLimits: vi.fn(async () => 2),
    negativeCache: vi.fn(async () => 3),
    suppressions: vi.fn(async () => 4),
    fingerprintRequests: vi.fn(async () => 5),
    evidence: vi.fn(async (cutoffs: { settled: Date; active: Date }) => {
      void cutoffs;
      return { settled: 6, active: 1 };
    }),
    evidencePrune: vi.fn<SupersededEvidencePrune>(async () => ({
      runs: 3,
      kills: 40,
      wipes: 500,
      tierBests: 6,
      firstKills: 8,
      walBytes: 7_000,
      stopReason: "wal_budget"
    })),
    evidenceRunCosts: vi.fn(async (cutoff: Date) => {
      void cutoff;
      return 7;
    }),
    discoveryCycleCosts: vi.fn(async (cutoff: Date) => {
      void cutoff;
      return 9;
    }),
    webRequestTimings: vi.fn(async (cutoff: Date) => {
      void cutoff;
      return 8;
    })
  };
  // The resume sweep's three calls, kept addressable so a test can say what is
  // due and then assert the sweep reserved and enqueued it.
  const resumable: CharacterKey[] = [];
  const listResumable = vi.fn(async () => {
    sweepOrder.push("listResumable");
    return resumable;
  });
  const evidenceReserve = vi.fn(
    async (
      input: Record<string, unknown>
    ): Promise<{
      kind: string;
      run: { id: string; status?: string; queueJobId?: string | null } | null;
      active?: { id: string; status: string; queueJobId: string | null } | null;
    }> => {
      void input;
      return { kind: "existing", run: null };
    }
  );
  const evidenceMarkEnqueued = vi.fn(async () => {});
  // Recovery's two calls. `activeEvidenceRuns` is what the reservation gate
  // still counts as active; `settledEvidenceJobs` is what the queue says
  // nothing is working on any more.
  const activeEvidenceRuns: Array<{
    runId: string;
    key: { region: "eu"; realm: string; name: string };
    queueJobId: string | null;
    startedAt: Date | null;
    createdAt: Date;
  }> = [];
  const settledEvidenceJobs: string[] = [];
  const sweepOrder: string[] = [];
  const listActive = vi.fn(async () => {
    sweepOrder.push("listActive");
    return activeEvidenceRuns;
  });
  const releaseAbandoned = vi.fn(
    async (runIds: readonly string[]) => runIds.length
  );
  const closeCancelledRunCosts = vi.fn(async () => {
    sweepOrder.push("closeCancelledRunCosts");
    return 0;
  });
  // No stage by default, so recovery releases -- the arms these tests exercise
  // are about which runs it judges abandoned, not what it does with the scan.
  const stagedCollection = vi.fn(
    async (): Promise<StagedEvidenceCollection | null> => null
  );
  const repositories = {
    discoveryCycleCosts: {
      async record() {},
      clearExpired: cleanup.discoveryCycleCosts
    },
    webRequestTimings: {
      async record() {},
      clearExpired: cleanup.webRequestTimings
    },
    evidence: {
      clearStaleCredentials: cleanup.evidence,
      clearExpiredRunCosts: cleanup.evidenceRunCosts,
      closeCancelledRunCosts,
      pruneSupersededEvidence: cleanup.evidencePrune,
      async clearSettledCollectionStages() {
        return 0;
      },
      async find() {
        return null;
      },
      async claim() {
        return null;
      },
      async publish() {},
      async fail() {},
      stagedCollection,
      async markTerminalTiers() {},
      reserve: evidenceReserve,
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
      listResumable: listResumable,
      listActive,
      releaseAbandoned,
      markEnqueued: evidenceMarkEnqueued,
      async listStatus() {
        return [];
      }
    },
    searchReservations: {
      async listPending() {
        return [...pendingDispatches];
      },
      async markEnqueued(runId: string) {
        recoveredDispatches.push(runId);
      }
    },
    rateLimits: { cleanupExpired: cleanup.rateLimits },
    negativeCache: { cleanupExpired: cleanup.negativeCache },
    suppressions: {
      cleanupExpired: cleanup.suppressions,
      isActive: vi.fn(async () => false)
    },
    fingerprintSweeps: {
      async admitWaiting(runId: string) {
        return admittedFingerprintRuns.has(runId)
          ? { kind: "admitted" as const }
          : { kind: "waiting" as const, retryAt: new Date() };
      },
      async listWaiting(limit: number, offset = 0) {
        return waitingFingerprintRuns.slice(offset, offset + limit);
      },
      async requeueStrandedContinuations({ limit }: { limit: number }) {
        return strandedContinuationRuns.splice(0, limit);
      },
      async listAdmittedUndispatched() {
        return [...admittedUndispatchedFingerprintRuns];
      },
      async markDispatched(runId: string) {
        dispatchedFingerprintRuns.push(runId);
        const index = admittedUndispatchedFingerprintRuns.indexOf(runId);
        if (index >= 0) admittedUndispatchedFingerprintRuns.splice(index, 1);
      },
      async getResumeState() {
        return resumeState;
      },
      cleanupExpired: cleanup.fingerprintRequests
    }
  } as unknown as Repositories;
  const sleeps: number[] = [];

  return {
    dependencies: {
      createPool: () => pool,
      runMigrations: migrations,
      createRepositories: () => repositories,
      createQueue: () => queue,
      createGateway: () => ({}) as RaiderIoGateway,
      createEvidenceGateway: () =>
        ({}) as Pick<
          WarcraftLogsGateway,
          "getFirstKillReports" | "getRateLimit"
        >,
      createEvidenceHandler: (options: ApplicantEvidenceJobHandlerOptions) => {
        void options;
        return evidenceHandler;
      },
      createHandler: (options: DiscoveryJobHandlerOptions) => {
        void options;
        return handler;
      },
      sleep: async (milliseconds: number) => {
        sleeps.push(milliseconds);
      }
    },
    handler,
    evidenceHandler,
    migrations,
    cleanup,
    repositories,
    pendingDispatches,
    recoveredDispatches,
    enqueued,
    evidenceEnqueues,
    fingerprintAdmissions,
    waitingFingerprintRuns,
    strandedContinuationRuns,
    admittedFingerprintRuns,
    admittedUndispatchedFingerprintRuns,
    dispatchedFingerprintRuns,
    setResumeState: (state: typeof resumeState) => {
      resumeState = state;
    },
    queue,
    get connectionAttempts() {
      return connectionAttempts;
    },
    get ended() {
      return ended;
    },
    get workHandler() {
      return workHandler;
    },
    get maintenanceHandler() {
      return maintenanceHandler;
    },
    activeEvidenceRuns,
    settledEvidenceJobs,
    sweepOrder,
    closeCancelledRunCosts,
    listActive,
    releaseAbandoned,
    stagedCollection,
    queueDepthQueries,
    get evidenceResumeHandler() {
      return evidenceResumeHandler;
    },
    get applicantSheetTickHandler() {
      return applicantSheetTickHandler;
    },
    resumable,
    listResumable,
    evidenceReserve,
    evidenceMarkEnqueued,
    get admissionHandler() {
      return admissionHandler;
    },
    get evidenceWorkHandler() {
      return evidenceWorkHandler;
    },
    sleeps
  };
}

/**
 * The hourly maintenance cycle's own setup, built on {@link runtimeFakes}: a
 * runtime whose maintenance handler can be invoked directly, with its own
 * logger capturing every record written during the run.
 */
function maintenanceHarness(
  overrides: {
    characterConnections?: Partial<CharacterConnectionRepository>;
    clearStaleCredentials?: Repositories["evidence"]["clearStaleCredentials"];
    clock?: () => number;
  } = {}
) {
  const fakes = runtimeFakes();
  if (overrides.clock)
    Object.assign(fakes.dependencies, { clock: overrides.clock });
  if (overrides.characterConnections) {
    fakes.repositories.characterConnections =
      overrides.characterConnections as CharacterConnectionRepository;
  }
  if (overrides.clearStaleCredentials) {
    fakes.cleanup.evidence.mockImplementation(overrides.clearStaleCredentials);
  }
  const logged: Record<string, unknown>[] = [];
  const levels = new Map<Record<string, unknown>, string>();
  const at = (level: string) =>
    vi.fn((record: Record<string, unknown>) => {
      levels.set(record, level);
      logged.push(record);
    });
  const logger = { info: at("info"), warn: at("warn"), error: at("error") };
  return {
    fakes,
    logged,
    /** The level a logged record was written at (#869). */
    levelOf: (record: Record<string, unknown> | undefined) =>
      record === undefined ? undefined : levels.get(record),
    run: async () => {
      const runtime = await createWorkerRuntime(
        config,
        fakes.dependencies,
        logger
      );
      try {
        await fakes.maintenanceHandler?.();
      } finally {
        await runtime.stop();
      }
    }
  };
}

describe("worker runtime", () => {
  // Run announcements go out in the background (#875): a test sends them by
  // closing every queue it built, which waits for the deliveries.
  const queues: AnnouncementQueue[] = [];
  function announcementsFor(options: AnnouncementQueueOptions) {
    const queue = createAnnouncementQueue(options);
    queues.push(queue);
    return queue;
  }
  async function sent() {
    await Promise.all(queues.splice(0).map((queue) => queue.close(5_000)));
  }

  it("composes the worker-only Blizzard gateway and fingerprint limits", () => {
    // Break caught: worker configuration could be loaded but never reach the
    // fingerprint handler, leaving the private sweep feature dormant.
    const integration = createFingerprintIntegration(config);

    expect(integration.blizzardGateway).toMatchObject({
      getGuildRoster: expect.any(Function),
      getAchievementFingerprint: expect.any(Function)
    });
    // The pool's own reading, not a stand-in: no thread has started yet.
    expect(integration.fingerprintParserUsage?.()).toEqual({
      active: 0,
      idle: 0,
      parses: 0
    });
    expect(integration.fingerprint).toEqual({
      requestCap: 300,
      firstCycleRequestCap: 50,
      readConcurrency: 10,
      hourlyBudget: 28_800,
      cadenceMs: 604_800_000,
      minimumCommon: 200,
      minimumIdenticalPercent: 20
    });
  });

  it("leaves headroom inside Blizzard's per-second allowance for both services' limits", () => {
    // Break caught: the worker's and the web's Blizzard rate limits are set in
    // different packages and carve the same 100 a second, so raising either
    // could overrun the shared credentials with nothing to say so. Both are
    // enforced by their clients' request limiters, whatever Blizzard's
    // response time, so their sum is the most the two can start in a second.
    const blizzardPerSecond = 100;

    expect(BLIZZARD_WORKER_REQUEST_LIMITS.maxPerSecond).toBe(40);
    expect(BLIZZARD_WEB_REQUEST_LIMITS.maxPerSecond).toBe(20);
    expect(
      BLIZZARD_WORKER_REQUEST_LIMITS.maxPerSecond +
        BLIZZARD_WEB_REQUEST_LIMITS.maxPerSecond
    ).toBeLessThanOrEqual(blizzardPerSecond * 0.8);
  });

  it("sends every prepaid request before its charge is dated, with every sweep at once", () => {
    // Break caught (#842): sweeps share one limiter that admits in arrival
    // order, so each further cycle at once is ten more requests a prepaid one
    // can wait behind. Past the margin it would leave the hourly count less
    // than an hour after it was sent, and the budget could be overspent.
    const { maxConcurrent } = BLIZZARD_WORKER_REQUEST_LIMITS;
    const readConcurrency =
      createFingerprintIntegration(config).fingerprint!.readConcurrency!;
    // Evidence runs one at a time, and reads one character's achievements.
    const evidenceReads = 1;
    const outstanding =
      DISCOVERY_CYCLES_AT_ONCE * readConcurrency + evidenceReads;
    const roundsAhead = Math.floor((outstanding - 1) / maxConcurrent);

    expect(roundsAhead * BLIZZARD_REQUEST_DEADLINE_MS).toBeLessThanOrEqual(
      PREPAID_SEND_MARGIN_MS
    );
  });

  it("bounds the worker's shared Blizzard client, not each caller", async () => {
    // Break caught: the worker composition root could stop passing the request
    // limits to the one client that sweeps and evidence runs share, and every
    // caller would again be free to overrun Blizzard's per-second allowance.
    const releases: (() => void)[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request) => {
      if (String(input).endsWith("/token")) {
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      await new Promise<void>((resolve) => releases.push(resolve));
      return Response.json({ achievements: [] });
    };
    try {
      const integration = createFingerprintIntegration(config);
      const reads = Array.from({ length: 14 }, (_, index) =>
        integration.blizzardGateway!.getCompletedAchievements({
          region: "eu",
          realm: "silvermoon",
          name: `sentinel${String.fromCharCode(97 + index)}`
        })
      );
      await vi.waitFor(() => expect(releases).toHaveLength(10));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(releases).toHaveLength(10);

      for (const release of releases.splice(0)) release();
      await vi.waitFor(() => expect(releases).toHaveLength(4));
      for (const release of releases.splice(0)) release();
      await expect(Promise.all(reads)).resolves.toHaveLength(14);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("routes a throttled Blizzard response through the worker's own upstream_throttle record", async () => {
    // Break caught: the worker composition root could stop passing onThrottle
    // to the Blizzard client it constructs (or never wire it in the first
    // place) with nothing here to notice -- upstream throttling would then
    // vanish from the logs.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetchSpy = vi.fn(
      async () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": "30" }
        })
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy;
    try {
      const integration = createFingerprintIntegration(config, logger);
      await expect(
        integration.blizzardGateway!.getCompletedAchievements({
          region: "eu",
          realm: "silvermoon",
          name: "sentinel"
        })
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(logger.info).toHaveBeenCalledWith({
      event: "upstream_throttle",
      provider: "blizzard",
      retryAfterMs: 30_000
    });
  });

  it("routes a failed request from each provider's client to upstream_failure (#895)", async () => {
    // Break caught: a client built without onFailure would fail as silently
    // as before.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 502 });
    const key = {
      region: "eu",
      realm: "silvermoon",
      name: "sentinel"
    } as const;
    try {
      await createFingerprintIntegration(config, logger)
        .blizzardGateway!.getCompletedAchievements(key)
        .catch(() => undefined);
      await createRaiderIoGateway(config, logger)
        .getCharacter(key)
        .catch(() => undefined);
      await createEvidenceGateway(config, logger).getRateLimit();
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(logger.warn.mock.calls.map(([line]) => line)).toEqual(
      (
        [
          ["blizzard", "token"],
          ["raiderio", "character"],
          ["warcraftlogs", "token"]
        ] as const
      ).map(([provider, callKind]) => ({
        event: "upstream_failure",
        provider,
        keySource: "own",
        callKind,
        failureKind: "http_status",
        status: 502,
        graphqlCode: null,
        suppressed: 0
      }))
    );
  });

  it("logs why the parser pool lost a thread, by class and exit code and never by message (#871)", () => {
    // Break caught: the death record carried only pendingParses, so a pool
    // whose threads crash looked the same as one whose threads were killed,
    // and the error's message could carry a file path into the logs.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const reporters = fingerprintParserReporters(logger, () => 0);
    const failure = new RangeError("heap limit at /srv/app/report.json");

    reporters.onThreadDeath({
      reason: "thread_error",
      error: failure,
      exitCode: null,
      pendingParses: 2,
      poolThreads: 3,
      poolPendingParses: 5
    });
    reporters.onThreadDeath({
      reason: "thread_exit",
      error: undefined,
      exitCode: 134,
      pendingParses: 1,
      poolThreads: 2,
      poolPendingParses: 4
    });

    expect(logger.warn.mock.calls).toEqual([
      [
        {
          event: "fingerprint_parser_thread_died",
          reason: "thread_error",
          exitCode: null,
          pendingParses: 2,
          poolThreads: 3,
          poolPendingParses: 5,
          suppressed: 0,
          errorName: "RangeError",
          errorCode: null
        }
      ],
      [
        {
          event: "fingerprint_parser_thread_died",
          reason: "thread_exit",
          exitCode: 134,
          pendingParses: 1,
          poolThreads: 2,
          poolPendingParses: 4,
          suppressed: 0,
          errorName: null,
          errorCode: null
        }
      ]
    ]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("/srv");
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("logs a main-thread fallback once per reason an interval, counting the rest (#871)", () => {
    // Break caught: a pool that cannot start threads falls back on every body
    // a sweep reads, so a record per fallback would flood the logs.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let clock = 0;
    const reporters = fingerprintParserReporters(logger, () => clock);
    const failure = new Error("could not start");
    const spawnFailed = {
      reason: "spawn_failed" as const,
      error: failure,
      poolThreads: 0,
      poolPendingParses: 0
    };

    reporters.onFallback(spawnFailed);
    clock = 1;
    reporters.onFallback(spawnFailed);
    reporters.onFallback(spawnFailed);
    reporters.onFallback({ ...spawnFailed, reason: "post_failed" });
    expect(logger.warn).toHaveBeenCalledTimes(2);

    clock = FINGERPRINT_PARSER_LOG_INTERVAL_MS;
    reporters.onFallback(spawnFailed);
    expect(logger.warn.mock.calls.map(([record]) => record)).toEqual([
      expect.objectContaining({
        event: "fingerprint_parser_fallback",
        reason: "spawn_failed",
        suppressed: 0,
        errorName: "Error"
      }),
      expect.objectContaining({ reason: "post_failed", suppressed: 0 }),
      {
        event: "fingerprint_parser_fallback",
        reason: "spawn_failed",
        poolThreads: 0,
        poolPendingParses: 0,
        suppressed: 2,
        errorName: "Error",
        errorCode: null
      }
    ]);
  });

  it("announces a discovery run as a message Discord will accept", async () => {
    // Break caught: posting the raw alert object is rejected by Discord with
    // 400 "Cannot send an empty message", so every announcement would be lost
    // to a swallowed failure.
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const notifier = createDiscoveryRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ fetch })
    );

    await notifier.started({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "Sentinel",
      attempt: 2
    });
    await sent();

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]! as unknown as [
      string,
      RequestInit
    ];
    expect(url).toBe(
      "https://discord.com/api/webhooks/000000000000000000/token"
    );
    const body = JSON.parse(String(init.body)) as { content?: string };
    expect(body.content).toContain("Sentinel");
    expect(body.content).toContain("eu/silvermoon");
    expect(body.content).toContain("attempt 2");
  });

  it("posts nothing when no discovery webhook is configured", async () => {
    // Break caught: an unset webhook must cost no request at all, not a call
    // to an empty URL that throws on every run.
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const notifier = createDiscoveryRunNotifier(
      { ...config, discoveryWebhookUrl: undefined },
      announcementsFor({ fetch })
    );

    await notifier.started({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "Sentinel",
      attempt: 1
    });
    await sent();

    expect(fetch).not.toHaveBeenCalled();
  });

  it("swallows and logs a rejected discovery announcement", async () => {
    // Break caught: Discord rate limits a busy webhook, and a 429 that
    // propagated would fail the discovery run it was only describing.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetch = vi.fn(async () => new Response(null, { status: 429 }));
    const notifier = createDiscoveryRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ logger, fetch })
    );

    expect(() =>
      notifier.started({
        runId: "a1b2c3d4-0000-4000-8000-000000000001",
        region: "eu",
        realm: "silvermoon",
        name: "Sentinel",
        attempt: 1
      })
    ).not.toThrow();
    await sent();
    expect(logger.warn).toHaveBeenCalledWith({
      event: "discovery_announcement_delivery_failed",
      failure: "http_status",
      status: 429,
      durationMs: expect.any(Number),
      queueWaitMs: expect.any(Number)
    });
  });

  it("announces an evidence run starting as a message Discord will accept", async () => {
    // Break caught: posting the raw record is rejected by Discord with 400
    // "Cannot send an empty message", so every announcement would be lost to
    // a swallowed failure.
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const notifier = createEvidenceRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ fetch })
    );

    await notifier.started({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "Sentinel",
      attempt: 2
    });
    await sent();

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]! as unknown as [
      string,
      RequestInit
    ];
    expect(url).toBe(
      "https://discord.com/api/webhooks/000000000000000000/token"
    );
    const body = JSON.parse(String(init.body)) as { content?: string };
    expect(body.content).toContain("Sentinel");
    expect(body.content).toContain("eu/silvermoon");
    expect(body.content).toContain("attempt 2");
  });

  it("names the limitations and the points an evidence run ended on", async () => {
    // Break caught: #288's whole case is that `parse_schema_drift` and a
    // drained allowance were invisible, so an outcome message that omits them
    // announces nothing anyone needed.
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const notifier = createEvidenceRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ fetch })
    );

    await notifier.finished({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "rinn",
      attempt: 1,
      outcome: "partial",
      limitationCode: "parse_schema_drift",
      parseLimitationCode: "schema_changed",
      pointsSpent: 4_200
    });
    await sent();

    const [, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { content?: string };
    expect(body.content).toContain("rinn");
    expect(body.content).toContain("partial");
    expect(body.content).toContain("parse_schema_drift");
    expect(body.content).toContain("schema_changed");
    expect(body.content).toContain("4200 points");
  });

  it("omits the points from an evidence outcome that could not measure them", async () => {
    // Break caught: the allowance is not always readable, and rendering the
    // absent value would announce "null points" on every such run.
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const notifier = createEvidenceRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ fetch })
    );

    await notifier.finished({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "rinn",
      attempt: 1,
      outcome: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      pointsSpent: null
    });
    await sent();

    const [, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { content?: string };
    expect(body.content).toContain("complete");
    expect(body.content).not.toContain("null");
    expect(body.content).not.toContain("points");
  });

  it("posts nothing for an evidence run when no webhook is configured", async () => {
    // Break caught: an unset webhook must cost no request at all, not a call
    // to an empty URL that throws on every run.
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const notifier = createEvidenceRunNotifier(
      { ...config, discoveryWebhookUrl: undefined },
      announcementsFor({ fetch })
    );

    await notifier.started({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "rinn",
      attempt: 1
    });
    await sent();
    await notifier.finished({
      runId: "a1b2c3d4-0000-4000-8000-000000000001",
      region: "eu",
      realm: "silvermoon",
      name: "rinn",
      attempt: 1,
      outcome: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      pointsSpent: null
    });
    await sent();

    expect(fetch).not.toHaveBeenCalled();
  });

  it("swallows and logs a rejected evidence announcement", async () => {
    // Break caught: a ten-character sweep announces twice per run, which is
    // squarely inside Discord's rate limit, and a 429 that propagated would
    // fail the evidence run it was only describing.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetch = vi.fn(async () => new Response(null, { status: 429 }));
    const notifier = createEvidenceRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ logger, fetch })
    );

    expect(() =>
      notifier.finished({
        runId: "a1b2c3d4-0000-4000-8000-000000000001",
        region: "eu",
        realm: "silvermoon",
        name: "rinn",
        attempt: 1,
        outcome: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        pointsSpent: null
      })
    ).not.toThrow();
    await sent();
    expect(logger.warn).toHaveBeenCalledWith({
      event: "evidence_announcement_delivery_failed",
      failure: "http_status",
      status: 429,
      durationMs: expect.any(Number),
      queueWaitMs: expect.any(Number)
    });
  });

  it("swallows and logs an evidence announcement that never returns", async () => {
    // Break caught: a stalled webhook request would hold the evidence run
    // open behind a chat message it does not depend on.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetch = vi.fn(async () => {
      throw new Error("network down");
    });
    const notifier = createEvidenceRunNotifier(
      {
        ...config,
        discoveryWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      announcementsFor({ logger, fetch })
    );

    expect(() =>
      notifier.started({
        runId: "a1b2c3d4-0000-4000-8000-000000000001",
        region: "eu",
        realm: "silvermoon",
        name: "rinn",
        attempt: 1
      })
    ).not.toThrow();
    await sent();
    expect(logger.warn).toHaveBeenCalledWith({
      event: "evidence_announcement_delivery_failed",
      failure: "network_or_timeout",
      errorName: "Error",
      errorCode: null,
      durationMs: expect.any(Number),
      queueWaitMs: expect.any(Number)
    });
  });

  it("formats count-only maintainer alerts for a Discord channel webhook", async () => {
    const fetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toContain("discord.com/api/webhooks/");
        expect(init?.method).toBe("POST");
        return new Response(null, { status: 204 });
      }
    );
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      { fetch }
    );

    await notifier.notify({
      event: "applicant_backlog_pressure",
      details: { backlog: 80, limit: 100 }
    });

    const request = fetch.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(request.body as string)).toEqual({
      content: "⚠️ applicant_backlog_pressure — backlog: 80 · limit: 100",
      allowed_mentions: { parse: [] }
    });
  });

  it("uses an arrival icon for a new application alert", async () => {
    const fetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toContain("discord.com/api/webhooks/");
        expect(init?.method).toBe("POST");
        return new Response(null, { status: 204 });
      }
    );
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      { fetch }
    );

    await notifier.notify({
      event: "applicant_new_intents",
      details: { count: 2 }
    });

    const request = fetch.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(request.body as string)).toEqual({
      content: "📨 applicant_new_intents — count: 2",
      allowed_mentions: { parse: [] }
    });
  });

  it("renders applicant details without Discord mentions or markdown injection", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => {
        void _url;
        void _init;
        return new Response(null, { status: 204 });
      }
    );
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      { fetch }
    );
    await notifier.notify({
      event: "applicant_new_intents",
      details: { count: 1 },
      applicant: {
        battletag: "@everyone *Aria*\nDossier: https://evil.example",
        discordId: "<@123456789012345678>",
        characterName: "[Aria](https://evil.example)",
        characterUrl: "https://raider.io/characters/eu/example/aria",
        dossierUrl: "https://web-test.example.test/dossiers/eu/example/aria"
      }
    });
    const body = JSON.parse(
      (fetch.mock.calls[0]![1] as RequestInit).body as string
    ) as { content: string; allowed_mentions: unknown };
    expect(body.content).toContain("Battletag: @ everyone \\*Aria\\*");
    expect(body.content).not.toContain("\nDossier: https://evil.example");
    expect(body.content).toContain("Discord ID: < @ 123456789012345678\\>");
    expect(body.content).toContain("Character: \\[Aria\\]");
    expect(body.content).toContain(
      "Character link: https://raider.io/characters/eu/example/aria"
    );
    expect(body.content).toContain(
      "Dossier: https://web-test.example.test/dossiers/eu/example/aria"
    );
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it("renders how many other characters an application listed and whether they will be linked", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => {
        void _url;
        void _init;
        return new Response(null, { status: 204 });
      }
    );
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      { fetch }
    );
    await notifier.notify({
      event: "applicant_new_intents",
      details: { count: 1, otherCharacters: 2 },
      applicant: {
        characterUrl: "https://raider.io/characters/eu/hyjal/tropipe",
        dossierUrl: "https://slashwho.com/dossiers/eu/hyjal/tropipe",
        linking: "pending"
      }
    });
    const posted = [
      (
        JSON.parse((fetch.mock.calls[0]![1] as RequestInit).body as string) as {
          content: string;
        }
      ).content
    ];
    expect(posted[0]).toContain("otherCharacters: 2");
    expect(posted[0]).toContain(
      "Linking: they'll be linked if they pass the checks"
    );
  });

  it("renders the wording for an application whose linking is switched off", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => {
        void _url;
        void _init;
        return new Response(null, { status: 204 });
      }
    );
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://discord.com/api/webhooks/000000000000000000/token"
      },
      { fetch }
    );
    await notifier.notify({
      event: "applicant_new_intents",
      details: { count: 1, otherCharacters: 1 },
      applicant: {
        characterUrl: "https://raider.io/characters/eu/hyjal/tropipe",
        linking: "disabled"
      }
    });
    const content = (
      JSON.parse((fetch.mock.calls[0]![1] as RequestInit).body as string) as {
        content: string;
      }
    ).content;
    expect(content).toContain("Linking: automatic linking is off");
  });

  it("swallows and logs a non-successful maintainer webhook response", async () => {
    // Break caught: a provider outage could reject discovery work and cause the
    // durable job to retry after its sweep had already changed state.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://hooks.example.test/services/T000/B000/token?wait=true"
      },
      { logger, fetch }
    );

    await expect(
      notifier.notify({
        event: "fingerprint_reservation_pressure",
        details: { committedRequests: 95, hourlyBudget: 100 }
      })
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith({
      event: "maintainer_alert_delivery_failed",
      alertEvent: "fingerprint_reservation_pressure",
      failure: "http_status",
      status: 503,
      durationMs: expect.any(Number)
    });
  });

  it("times out and swallows a stalled maintainer webhook request", async () => {
    // Break caught: an unresponsive webhook could strand a sweep indefinitely
    // even though alert delivery is only an operational side effect.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let requestSignal: AbortSignal | null | undefined;
    const fetch = vi.fn(
      async (
        _input: string | URL | Request,
        init?: RequestInit
      ): Promise<Response> => {
        requestSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true }
          );
        });
      }
    );
    const notifier = createFingerprintAlertNotifier(
      {
        ...config,
        maintainerAlertWebhookUrl:
          "https://hooks.example.test/services/T000/B000/token?wait=true"
      },
      { logger, fetch, timeoutMs: 5 }
    );

    await expect(
      notifier.notify({
        event: "fingerprint_admission_blocked",
        details: { blockedForMs: 900_000 }
      })
    ).resolves.toBeUndefined();
    expect(requestSignal?.aborted).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith({
      event: "maintainer_alert_delivery_failed",
      alertEvent: "fingerprint_admission_blocked",
      failure: "network_or_timeout",
      errorName: "TimeoutError",
      errorCode: null,
      durationMs: expect.any(Number)
    });
  });

  it("retries database startup before becoming ready and registering work", async () => {
    // Break caught: an independently-started worker could exit before PostgreSQL is ready.
    const fakes = runtimeFakes();

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.connectionAttempts).toBe(3);
    expect(fakes.sleeps).toEqual([10, 20]);
    expect(fakes.migrations).toHaveBeenCalledOnce();
    expect(fakes.workHandler).toBeTypeOf("function");
    await expect(runtime.health()).resolves.toEqual({
      live: true,
      ready: true
    });
  });
  it("identifies both worker database pools to PostgreSQL", async () => {
    // Break caught: the pool and pg-boss sharing one name cannot be told
    // apart in pg_stat_activity (#897).
    const fakes = runtimeFakes();
    const pool = vi.spyOn(fakes.dependencies, "createPool");
    const queue = vi.spyOn(fakes.dependencies, "createQueue");
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );
    expect(pool).toHaveBeenCalledWith(
      config.databaseUrl,
      "slashwho-worker",
      logger
    );
    expect(queue).toHaveBeenCalledWith(
      config.databaseUrl,
      "slashwho-worker-queue",
      logger
    );
    await runtime.stop();
  });

  it("logs the worker pool's dropped idle connection instead of exiting (#868)", async () => {
    // Break caught: with no pool `error` listener, a Postgres restart became
    // worker_uncaught_exception and exit(1), abandoning in-flight jobs with
    // nothing in the logs naming the database.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const pool = defaultWorkerRuntimeDependencies.createPool(
      "postgres://worker:hunter2@db.internal/slashwho",
      "slashwho-worker",
      logger
    ) as unknown as import("pg").Pool;
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      expect(() =>
        pool.emit(
          "error",
          Object.assign(
            new Error("terminated: postgres://worker:hunter2@db.internal"),
            { code: "57P01" }
          )
        )
      ).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("uncaughtException", uncaught);
      await pool.end();
    }
    expect(uncaught).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith({
      event: "db_pool_error",
      applicationName: "slashwho-worker",
      errorName: "Error",
      errorCode: "57P01"
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /hunter2|db\.internal/
    );
  });

  it("logs the worker pg-boss's errors and warnings (#868)", () => {
    // Break caught: pg-boss re-emits its own pool's dropped connection as
    // `error`; unlogged, the worker cannot say the queue lost its database.
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const options = workerQueueOptions(
      "postgres://db",
      "slashwho-worker-queue",
      logger
    );
    expect(options).toMatchObject({
      connectionString: "postgres://db",
      applicationName: "slashwho-worker-queue"
    });
    // Break caught: with the web only enqueueing (#843), a worker that did the
    // same would leave nobody expiring dead jobs or firing cron.
    expect(options.enqueueOnly).toBeUndefined();
    options.onError?.(Object.assign(new Error("x"), { code: "57P01" }));
    options.onWarning?.("clock_skew");
    expect(logger.warn.mock.calls).toEqual([
      [
        {
          event: "queue_error",
          applicationName: "slashwho-worker-queue",
          errorName: "Error",
          errorCode: "57P01"
        }
      ],
      [
        {
          event: "queue_warning",
          applicationName: "slashwho-worker-queue",
          warningType: "clock_skew"
        }
      ]
    ]);
  });

  it("reports aggregate worker progress without run or character identity", async () => {
    // Break caught: the probe could report readiness alone, or select and
    // expose the identity-bearing rows used to calculate aggregate health.
    const fakes = runtimeFakes();

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await expect(runtime.probe()).resolves.toEqual({
      ready: true,
      lastSuccessfulRunAgeMs: 12_345,
      queueDepth: 2
    });
  });

  it("keeps a worker with no successful run distinguishable from a fresh success", async () => {
    // Break caught: PostgreSQL GREATEST ignores a NULL aggregate when another
    // argument is non-NULL, which could turn "never succeeded" into age zero.
    const fakes = runtimeFakes({ probeHasCompletedRun: false });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await expect(runtime.probe()).resolves.toEqual({
      ready: true,
      lastSuccessfulRunAgeMs: null,
      queueDepth: 2
    });
  });

  it("gives the discovery handler the redacting worker logger", async () => {
    // Break caught: discovery could run with no operational logging at all.
    const fakes = runtimeFakes();
    const logger = { info() {}, warn() {}, error() {} };
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.dependencies.createHandler = (
      options: DiscoveryJobHandlerOptions
    ) => {
      handlerOptions = options;
      return fakes.handler;
    };

    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    expect(handlerOptions?.logger).toBe(logger);
    await runtime.stop();
  });

  it("passes the evidence run notifier to the evidence handler", async () => {
    // Break caught: #288 is exactly this wiring going missing — the notifier
    // can be built correctly and still never reach the handler that spends
    // the Warcraft Logs allowance, leaving evidence runs silent.
    const fakes = runtimeFakes();
    const notifier: EvidenceRunNotifier = {
      started: () => {},
      finished: () => {}
    };
    let evidenceOptions: ApplicantEvidenceJobHandlerOptions | undefined;
    Object.assign(fakes.dependencies, {
      createEvidenceRunNotifier: () => notifier,
      createEvidenceHandler(options: ApplicantEvidenceJobHandlerOptions) {
        evidenceOptions = options;
        return fakes.evidenceHandler;
      }
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(evidenceOptions?.evidenceRunNotifier).toBe(notifier);
    await runtime.stop();
  });

  it("shares one announcement queue between run notifiers and drains it on stop (#875)", async () => {
    // Break caught: Discord's Retry-After is per webhook and both notifiers
    // post to the same one, so separate queues would each ignore the other's
    // rate limit; and a queue never closed loses the last outcomes silently.
    const fakes = runtimeFakes();
    const received: AnnouncementQueue[] = [];
    Object.assign(fakes.dependencies, {
      createDiscoveryRunNotifier: (
        _config: WorkerConfig,
        announcements: AnnouncementQueue
      ) => {
        received.push(announcements);
        return { started: () => {} };
      },
      createEvidenceRunNotifier: (
        _config: WorkerConfig,
        announcements: AnnouncementQueue
      ) => {
        received.push(announcements);
        return { started: () => {}, finished: () => {} };
      }
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    expect(received).toHaveLength(2);
    expect(received[0]).toBe(received[1]);
    const close = vi.spyOn(received[0]!, "close");

    await runtime.stop();

    expect(close).toHaveBeenCalledWith(ANNOUNCEMENT_DRAIN_TIMEOUT_MS);
  });

  it("still delivers what a run announces while the job queue drains (#875)", async () => {
    // Break caught: closing the announcement queue before, or alongside, the
    // job queue's drain drops every outcome a run finishing during shutdown
    // announces; not awaiting the close lets the pool end mid-delivery.
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const events: string[] = [];
    const delivered: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        delivered.push(
          (JSON.parse(String(init.body)) as { content: string }).content
        );
        return new Response(null, { status: 204 });
      })
    );
    let notifier: EvidenceRunNotifier | undefined;
    const createQueue = fakes.dependencies.createQueue;
    Object.assign(fakes.dependencies, {
      createEvidenceRunNotifier,
      createEvidenceHandler(options: ApplicantEvidenceJobHandlerOptions) {
        notifier = options.evidenceRunNotifier;
        return fakes.evidenceHandler;
      },
      createQueue: (...args: Parameters<typeof createQueue>) => {
        const queue = createQueue(...args);
        return {
          ...queue,
          async stop(options: Parameters<typeof queue.stop>[0]) {
            events.push("job queue draining");
            // A run settling inside the drain announces its outcome.
            await notifier?.finished({
              runId: "run-1",
              region: "eu",
              realm: "silvermoon",
              name: "rinn",
              attempt: 1,
              outcome: "complete",
              limitationCode: null,
              parseLimitationCode: null,
              pointsSpent: null
            });
            await queue.stop(options);
            events.push("job queue drained");
          }
        };
      }
    });

    try {
      const runtime = await createWorkerRuntime(
        {
          ...config,
          discoveryWebhookUrl:
            "https://discord.com/api/webhooks/000000000000000000/token"
        },
        fakes.dependencies,
        logger
      );
      await runtime.stop();
    } finally {
      vi.unstubAllGlobals();
    }

    expect(events).toEqual(["job queue draining", "job queue drained"]);
    expect(delivered).toEqual([expect.stringContaining("rinn")]);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "webhook_announcements_dropped" })
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "webhook_announcements_summary",
        delivered: 1
      })
    );
  });

  it("passes an injected fingerprint integration to the discovery handler", async () => {
    // Break caught: Task 6 composition could construct Blizzard dependencies
    // that the runtime silently drops before handler orchestration.
    const fakes = runtimeFakes();
    const blizzardGateway = {} as NonNullable<
      DiscoveryJobHandlerOptions["blizzardGateway"]
    >;
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    Object.assign(fakes.dependencies, {
      createFingerprintIntegration: () => ({
        blizzardGateway,
        fingerprint: {
          requestCap: 300,
          hourlyBudget: 28_800,
          cadenceMs: 604_800_000,
          minimumCommon: 200,
          minimumIdenticalPercent: 20
        }
      }),
      createHandler(options: DiscoveryJobHandlerOptions) {
        handlerOptions = options;
        return fakes.handler;
      }
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(handlerOptions).toMatchObject({
      blizzardGateway,
      fingerprint: {
        requestCap: 300,
        hourlyBudget: 28_800,
        cadenceMs: 604_800_000,
        minimumCommon: 200,
        minimumIdenticalPercent: 20
      }
    });
    await runtime.stop();
  });

  it("wires newly discovered fingerprint characters to a full evidence collection", async () => {
    // Break caught: discovery could publish a new connection but leave it with
    // no WCL run, so its historical guilds would never become sweep sources.
    const fakes = runtimeFakes();
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.evidenceReserve.mockResolvedValueOnce({
      kind: "reserved",
      run: { id: "evidence-run" }
    });
    fakes.dependencies.createHandler = (options) => {
      handlerOptions = options;
      return fakes.handler;
    };

    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    const root = { region: "eu", realm: "draenor", name: "ryii" } as const;
    await handlerOptions?.enqueueFullEvidence?.(
      { region: "eu", realm: "draenor", name: "mistakinus" },
      root
    );

    expect(fakes.evidenceReserve).toHaveBeenCalledWith(
      expect.objectContaining({
        key: { region: "eu", realm: "draenor", name: "mistakinus" },
        origin: "fingerprint_admission",
        root
      })
    );
    expect(fakes.evidenceEnqueues).toEqual([
      {
        runId: "evidence-run",
        meta: expect.objectContaining({ mode: "full", priority: 20 })
      }
    ]);
    expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledWith(
      "evidence-run",
      "evidence-run"
    );
    await runtime.stop();
  });

  it("records a web-started discovery's correlation id on the evidence runs it queues (#866)", async () => {
    const fakes = runtimeFakes();
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.dependencies.createHandler = (options) => {
      handlerOptions = options;
      return fakes.handler;
    };
    fakes.evidenceReserve
      .mockResolvedValueOnce({ kind: "reserved", run: { id: "linked-run" } })
      .mockResolvedValueOnce({ kind: "reserved", run: { id: "full-run" } })
      .mockResolvedValueOnce({ kind: "reserved", run: { id: "plain-run" } });
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    try {
      const root = { region: "eu", realm: "draenor", name: "ryii" } as const;
      const requestId = "0f8fad5b-d9cb-469f-a165-70867728950e";
      await handlerOptions!.enqueueLinkedEvidence!(
        { ...root, name: "skywarlock" },
        root,
        requestId
      );
      await handlerOptions!.enqueueFullEvidence!(
        { ...root, name: "mistakinus" },
        root,
        requestId
      );
      // A discovery no request queued (a scheduled sweep) records none.
      await handlerOptions!.enqueueFullEvidence!(
        { ...root, name: "plain" },
        root,
        null
      );

      expect(
        fakes.evidenceReserve.mock.calls.map(([input]) => input.correlationId)
      ).toEqual([requestId, requestId, null]);
      expect(
        fakes.evidenceEnqueues.map(({ runId, meta }) => ({
          runId,
          correlationId: (meta as { correlationId?: string }).correlationId
        }))
      ).toEqual([
        { runId: "linked-run", correlationId: requestId },
        { runId: "full-run", correlationId: requestId },
        { runId: "plain-run", correlationId: undefined }
      ]);
    } finally {
      await runtime.stop();
    }
  });

  it("wires Raider.IO linked evidence with the ordinary freshness cutoff and discovery origin", async () => {
    const fakes = runtimeFakes();
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.dependencies.createHandler = (options) => {
      handlerOptions = options;
      return fakes.handler;
    };
    fakes.evidenceReserve.mockResolvedValueOnce({
      kind: "reserved",
      run: { id: "linked-run" }
    });
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    try {
      const root = {
        region: "eu",
        realm: "draenor",
        name: "skymthree"
      } as const;
      const linked = { ...root, name: "skywarlock" };
      const before = Date.now();
      expect(handlerOptions?.enqueueLinkedEvidence).toBeTypeOf("function");
      await handlerOptions!.enqueueLinkedEvidence!(linked, root);
      const reservation = fakes.evidenceReserve.mock.calls.at(-1)![0];
      expect(reservation).toMatchObject({
        key: linked,
        root,
        origin: "discovery"
      });
      expect((reservation.at as Date).getTime()).toBeGreaterThanOrEqual(before);
      expect((reservation.freshnessCutoff as Date).getTime()).toBe(
        (reservation.at as Date).getTime() -
          config.evidenceFreshnessHours * 60 * 60_000
      );
      expect(fakes.evidenceEnqueues).toEqual([
        {
          runId: "linked-run",
          meta: expect.objectContaining({ mode: "full", priority: 10 })
        }
      ]);
      expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledWith(
        "linked-run",
        "linked-run"
      );
    } finally {
      await runtime.stop();
    }
  });

  it.each(["active", "fresh"] as const)(
    "recovers a queued undispatched linked run returned as %s",
    async (kind) => {
      const fakes = runtimeFakes();
      let handlerOptions: DiscoveryJobHandlerOptions | undefined;
      fakes.dependencies.createHandler = (options) => {
        handlerOptions = options;
        return fakes.handler;
      };
      const active = {
        id: "undispatched-run",
        status: "queued",
        queueJobId: null
      };
      fakes.evidenceReserve.mockResolvedValueOnce({
        kind: "reserved",
        run: active
      });
      fakes.evidenceReserve.mockResolvedValueOnce({
        kind,
        run:
          kind === "fresh"
            ? { id: "completed-run", status: "complete" }
            : active,
        active
      });
      vi.spyOn(fakes.queue, "enqueueCharacterEvidence").mockRejectedValueOnce(
        new Error("queue_unavailable")
      );
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      try {
        const root = {
          region: "eu",
          realm: "draenor",
          name: "skymthree"
        } as const;
        expect(handlerOptions?.enqueueLinkedEvidence).toBeTypeOf("function");
        await expect(
          handlerOptions!.enqueueLinkedEvidence!(
            { ...root, name: "skywarlock" },
            root
          )
        ).rejects.toThrow("queue_unavailable");
        expect(fakes.evidenceMarkEnqueued).not.toHaveBeenCalled();
        await handlerOptions!.enqueueLinkedEvidence!(
          { ...root, name: "skywarlock" },
          root
        );
        expect(fakes.evidenceEnqueues).toEqual([
          {
            runId: "undispatched-run",
            meta: expect.objectContaining({ mode: "full" })
          }
        ]);
        expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledWith(
          "undispatched-run",
          "undispatched-run"
        );
      } finally {
        await runtime.stop();
      }
    }
  );

  it.each(["active", "fresh"] as const)(
    "preserves an undispatched linked light refresh returned as %s",
    async (kind) => {
      const fakes = runtimeFakes();
      let handlerOptions: DiscoveryJobHandlerOptions | undefined;
      fakes.dependencies.createHandler = (options) => {
        handlerOptions = options;
        return fakes.handler;
      };
      // A dossier read reserved a cheap light run, then failed to dispatch it.
      // Discovery must repair that same run without widening its collection.
      const active = {
        id: "light-run",
        status: "queued",
        queueJobId: null,
        lightRefresh: true,
        origin: "dossier_read"
      };
      fakes.evidenceReserve.mockResolvedValueOnce({
        kind,
        run: kind === "fresh" ? { id: "completed-run" } : active,
        active
      });
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      try {
        const root = {
          region: "eu",
          realm: "draenor",
          name: "skymthree"
        } as const;
        await handlerOptions!.enqueueLinkedEvidence!(
          { ...root, name: "skywarlock" },
          root
        );
        expect(fakes.evidenceEnqueues).toEqual([
          {
            runId: "light-run",
            meta: expect.objectContaining({ mode: "light", priority: 20 })
          }
        ]);
        expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledWith(
          "light-run",
          "light-run"
        );
      } finally {
        await runtime.stop();
      }
    }
  );

  it.each([
    {
      kind: "fresh",
      run: { id: "completed-run", status: "complete", queueJobId: "old-job" },
      active: null
    },
    {
      kind: "active",
      run: { id: "live-run", status: "queued", queueJobId: "live-job" }
    },
    {
      kind: "active",
      run: { id: "live-run", status: "running", queueJobId: null }
    }
  ])(
    "reuses linked evidence without dispatching $kind/$run.status",
    async (reservation) => {
      const fakes = runtimeFakes();
      let handlerOptions: DiscoveryJobHandlerOptions | undefined;
      fakes.dependencies.createHandler = (options) => {
        handlerOptions = options;
        return fakes.handler;
      };
      fakes.evidenceReserve.mockResolvedValueOnce(reservation);
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      try {
        const root = {
          region: "eu",
          realm: "draenor",
          name: "skymthree"
        } as const;
        expect(handlerOptions?.enqueueLinkedEvidence).toBeTypeOf("function");
        await handlerOptions!.enqueueLinkedEvidence!(
          { ...root, name: "skywarlock" },
          root
        );
        expect(fakes.evidenceEnqueues).toEqual([]);
        expect(fakes.evidenceMarkEnqueued).not.toHaveBeenCalled();
      } finally {
        await runtime.stop();
      }
    }
  );

  it("rechecks linked-character suppression before reserving evidence", async () => {
    const fakes = runtimeFakes();
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.dependencies.createHandler = (options) => {
      handlerOptions = options;
      return fakes.handler;
    };
    fakes.repositories.suppressions.isActive = vi.fn(async () => true);
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    try {
      const root = {
        region: "eu",
        realm: "draenor",
        name: "skymthree"
      } as const;
      expect(handlerOptions?.enqueueLinkedEvidence).toBeTypeOf("function");
      await handlerOptions!.enqueueLinkedEvidence!(
        { ...root, name: "skywarlock" },
        root
      );
      expect(fakes.evidenceReserve).not.toHaveBeenCalled();
      expect(fakes.evidenceEnqueues).toEqual([]);
    } finally {
      await runtime.stop();
    }
  });

  it("registers worker-owned Warcraft Logs evidence collection", async () => {
    // Break caught: evidence jobs could be queued successfully but no worker
    // would ever claim them, leaving dossier history permanently stale.
    const fakes = runtimeFakes();
    let handlerOptions: ApplicantEvidenceJobHandlerOptions | undefined;
    const warcraftLogs = {} as Pick<
      WarcraftLogsGateway,
      "getFirstKillReports" | "getRateLimit"
    >;
    Object.assign(fakes.dependencies, {
      createEvidenceGateway: () => warcraftLogs,
      createEvidenceHandler(options: ApplicantEvidenceJobHandlerOptions) {
        handlerOptions = options;
        return fakes.evidenceHandler;
      }
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    const context = {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    };

    expect(handlerOptions).toMatchObject({
      warcraftLogs,
      createWarcraftLogsGateway: expect.any(Function),
      decryptionKey: config.evidenceJobCredentialEncryptionKey,
      requestCap: 500,
      parseRequestCap: 8,
      pointsReserve: config.evidencePointsReserve,
      evidence: (
        fakes.repositories as typeof fakes.repositories & {
          evidence: unknown;
        }
      ).evidence
    });
    const payload = {
      runId: "00000000-0000-4000-8000-000000000006",
      correlationId: "c1",
      enqueuedAt: "2026-09-13T12:00:00.000Z"
    };
    await fakes.evidenceWorkHandler?.(payload, context);
    expect(fakes.evidenceHandler.execute).toHaveBeenCalledWith(
      payload,
      context
    );
    await runtime.stop();
  });

  it("routes only run ids to the handler", async () => {
    // Break caught: private character lookup values could be forwarded into logs or handlers.
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    const context = {
      attempt: 3,
      maxAttempts: 5,
      signal: new AbortController().signal
    };
    const payload = {
      runId: "00000000-0000-4000-8000-000000000003",
      key: { region: "eu" as const, realm: "silvermoon", name: "private-value" }
    };
    await fakes.workHandler?.(payload, context);

    expect(fakes.handler.execute).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000003",
      { ...context, usage: expect.any(Function) },
      payload
    );
    await runtime.stop();
  });

  it("forwards the queue payload's correlation id and enqueue time to the discovery handler", async () => {
    // Break caught: Task 7 wired correlationId/enqueuedAt onto the queue
    // payload, but the work() callback here discarded them before ever
    // reaching the handler, leaving discovery_run's correlation and
    // queue-wait fields permanently null.
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    const context = {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    };
    const payload = {
      runId: "00000000-0000-4000-8000-000000000004",
      key: {
        region: "eu" as const,
        realm: "silvermoon",
        name: "private-value"
      },
      correlationId: "corr-4",
      enqueuedAt: "2026-08-05T08:00:00.000Z"
    };
    await fakes.workHandler?.(payload, context);

    expect(fakes.handler.execute).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000004",
      {
        ...context,
        correlationId: "corr-4",
        enqueuedAt: "2026-08-05T08:00:00.000Z",
        usage: expect.any(Function)
      },
      payload
    );
    await runtime.stop();
  });

  it("opens a throttle unit named for the run around each job it dispatches", async () => {
    // Break caught: the handlers only bind their scope to a unit someone else
    // opened, so a dispatch that stopped opening one would leave every
    // throttle off discovery_run and evidence_job with no error (#508).
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    const lines: Record<string, unknown>[] = [];
    vi.mocked(fakes.handler.execute).mockImplementation(async () => {
      lines.push(upstreamThrottleRecord("blizzard", { retryAfterMs: 1 }));
    });
    vi.mocked(fakes.evidenceHandler.execute).mockImplementation(async () => {
      lines.push(upstreamThrottleRecord("warcraftlogs", { retryAfterMs: 1 }));
    });
    const context = {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    };

    await fakes.workHandler?.(
      {
        runId: "00000000-0000-4000-8000-000000000011",
        key: { region: "eu", realm: "silvermoon", name: "root" }
      },
      context
    );
    await fakes.evidenceWorkHandler?.(
      { runId: "00000000-0000-4000-8000-000000000012" },
      context
    );

    expect(lines).toEqual([
      expect.objectContaining({
        runId: "00000000-0000-4000-8000-000000000011"
      }),
      expect.objectContaining({
        runId: "00000000-0000-4000-8000-000000000012"
      })
    ]);
    await runtime.stop();
  });

  it("registers maintenance cleanup through the durable queue", async () => {
    // Break caught: expired abuse and suppression policy rows could accumulate forever.
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.maintenanceHandler).toBeTypeOf("function");
    await fakes.maintenanceHandler?.();
    expect(fakes.cleanup.rateLimits).toHaveBeenCalledOnce();
    expect(fakes.cleanup.negativeCache).toHaveBeenCalledOnce();
    expect(fakes.cleanup.suppressions).toHaveBeenCalledOnce();
    expect(fakes.cleanup.fingerprintRequests).toHaveBeenCalledOnce();
    expect(fakes.cleanup.evidence).toHaveBeenCalledOnce();
    const [cutoffs] = fakes.cleanup.evidence.mock.calls[0]!;
    const settledAgeMs = Date.now() - cutoffs.settled.getTime();
    expect(settledAgeMs).toBeGreaterThanOrEqual(60 * 60_000 - 5_000);
    expect(settledAgeMs).toBeLessThan(60 * 60_000 + 5_000);
    // Break caught: a run still waiting out a points-budget deferral -- up to
    // five attempts of 1800 seconds -- would cross a one-hour cutoff while
    // live, lose its credentials, and silently spend the worker's shared
    // allowance on a visitor's dossier. The active window must outlive that
    // chain by a clear margin.
    const activeAgeMs = Date.now() - cutoffs.active.getTime();
    expect(activeAgeMs).toBeGreaterThan(5 * 1_800_000);
    await runtime.stop();
  });

  it("expires recorded run costs at four weeks", async () => {
    // Retention is weeks rather than years on purpose (#342): an older row
    // describes a configuration that no longer runs, and a budget re-derived
    // from one is the trap the table was built to close.
    const fakes = runtimeFakes();
    const logged: Array<Record<string, unknown>> = [];
    const runtime = await createWorkerRuntime(config, fakes.dependencies, {
      info: (record) => logged.push(record),
      warn: (record) => logged.push(record),
      error: (record) => logged.push(record)
    });

    await fakes.maintenanceHandler?.();

    expect(fakes.cleanup.evidenceRunCosts).toHaveBeenCalledOnce();
    const [cutoff] = fakes.cleanup.evidenceRunCosts.mock.calls[0]!;
    const ageMs = Date.now() - cutoff.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(28 * 24 * 60 * 60_000 - 5_000);
    expect(ageMs).toBeLessThan(28 * 24 * 60 * 60_000 + 5_000);
    // A discovery cycle's cost is kept exactly as long (#883).
    expect(fakes.cleanup.discoveryCycleCosts.mock.calls).toEqual([[cutoff]]);
    // A count, never a run id or a character key, like the two beside it.
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: "evidence_cache_cleanup",
        removedRunCosts: 7,
        removedDiscoveryCycleCosts: 9
      })
    );
    await runtime.stop();
  });

  it("expires the web's request timings at four weeks (#867)", async () => {
    const fakes = runtimeFakes();
    const logged: Array<Record<string, unknown>> = [];
    const runtime = await createWorkerRuntime(config, fakes.dependencies, {
      info: (record) => logged.push(record),
      warn: (record) => logged.push(record),
      error: (record) => logged.push(record)
    });

    await fakes.maintenanceHandler?.();

    expect(fakes.cleanup.webRequestTimings).toHaveBeenCalledOnce();
    const [cutoff] = fakes.cleanup.webRequestTimings.mock.calls[0]!;
    const ageMs = Date.now() - cutoff.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(28 * 24 * 60 * 60_000 - 5_000);
    expect(ageMs).toBeLessThan(28 * 24 * 60 * 60_000 + 5_000);
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: "evidence_cache_cleanup",
        removedWebRequestTimings: 8
      })
    );
    await runtime.stop();
  });

  it("drives a waiting evidence run without a reader", async () => {
    // Break caught: a run that set `retry_after_at` became eligible to resume
    // and nothing scheduled it, so collection continued only when somebody
    // happened to load the dossier -- which made the dossier nobody was
    // watching the one that quietly never finished.
    const fakes = runtimeFakes();
    fakes.resumable.push({
      region: "eu",
      realm: "silvermoon",
      name: "ryii"
    });
    fakes.evidenceReserve.mockResolvedValue({
      kind: "reserved",
      run: { id: "00000000-0000-4000-8000-000000000021" }
    });
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.evidenceResumeHandler).toBeTypeOf("function");
    await fakes.evidenceResumeHandler?.();

    expect(fakes.listResumable).toHaveBeenCalledWith(25, expect.any(Date));
    expect(fakes.evidenceReserve).toHaveBeenCalledOnce();
    // No credentials: a sweep has no visitor, so it must not reserve with a
    // stranger's Warcraft Logs key and spend their allowance.
    expect(fakes.evidenceReserve.mock.calls[0]?.[0]).not.toHaveProperty(
      "credentials"
    );
    expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledOnce();
    await runtime.stop();
  });

  it("releases an evidence run abandoned in running on the same sweep", async () => {
    // Break caught: #305. A run whose worker is killed mid-flight stays
    // `running` for ever, so `reserve` reports the character as collecting and
    // the resume sweep skips it -- the one character recovery cannot reach is
    // the one that needs it. Recovery rides the five-minute sweep rather than
    // the hourly cleanup for the same reason the resume sweep does.
    const fakes = runtimeFakes();
    fakes.activeEvidenceRuns.push({
      runId: "00000000-0000-4000-8000-000000000031",
      key: { region: "eu" as const, realm: "silvermoon", name: "adeline" },
      queueJobId: "00000000-0000-4000-8000-000000000032",
      startedAt: new Date(Date.now() - 20 * 60_000),
      createdAt: new Date(Date.now() - 21 * 60_000)
    });
    fakes.settledEvidenceJobs.push("00000000-0000-4000-8000-000000000032");
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await fakes.evidenceResumeHandler?.();

    expect(fakes.releaseAbandoned).toHaveBeenCalledWith([
      "00000000-0000-4000-8000-000000000031"
    ]);
    await runtime.stop();
  });

  it("records each queue's depth and oldest wait on every sweep", async () => {
    // #509: the probe gives depth only on demand, so nothing recorded the
    // backlog a slow run or a queueWaitMs spike could be read against. A
    // queue with nothing waiting still appears, at zero, so a gap in the
    // series means the tick did not run rather than an empty queue.
    const fakes = runtimeFakes({
      queueDepthRows: [
        {
          name: "collect-character-evidence",
          depth: "3",
          oldest_wait_ms: "90500.4",
          ready: "1",
          deferred: "2",
          active: "1",
          oldest_ready_wait_ms: "12000.6"
        }
      ]
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    await fakes.evidenceResumeHandler?.();

    const idleQueue = {
      depth: 0,
      oldestWaitMs: null,
      ready: 0,
      deferred: 0,
      active: 0,
      oldestReadyWaitMs: null
    };
    expect(fakes.queueDepthQueries).toEqual([
      [
        [
          "discover-character",
          "fingerprint-admission",
          "collect-character-evidence"
        ]
      ]
    ]);
    expect(logger.info).toHaveBeenCalledWith({
      event: "queue_depth",
      queues: {
        "discover-character": idleQueue,
        "fingerprint-admission": idleQueue,
        "collect-character-evidence": {
          depth: 3,
          oldestWaitMs: 90500,
          ready: 1,
          deferred: 2,
          active: 1,
          oldestReadyWaitMs: 12001
        }
      }
    });
    await runtime.stop();
  });

  describe("job usage (#878)", () => {
    const runId = "00000000-0000-4000-8000-000000000003";
    const payload = {
      runId,
      key: { region: "eu" as const, realm: "silvermoon", name: "private" }
    };
    const context = () => ({
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    });

    it("hands each discovery delivery a usage window that counts other jobs", async () => {
      // Break caught: a discovery_run's process-wide CPU read as the run's
      // own while an evidence job ran alongside it.
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      let finishEvidence!: () => void;
      vi.mocked(fakes.evidenceHandler.execute).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishEvidence = resolve;
          })
      );
      let usage: Record<string, number> | undefined;
      vi.mocked(fakes.handler.execute).mockImplementationOnce(
        async (_runId, workContext) => {
          usage = (
            workContext as { usage?: () => Record<string, number> }
          ).usage?.();
        }
      );

      const evidence = fakes.evidenceWorkHandler?.({ runId: "e" }, context());
      await fakes.workHandler?.(payload, context());
      finishEvidence();
      await evidence;

      expect(usage).toMatchObject({
        cpuUserMs: expect.any(Number),
        eventLoopUtilization: expect.any(Number),
        overlapping: 1
      });
      await runtime.stop();
    });

    it("measures the parser threads only for a delivery that used one (#959)", async () => {
      // Break caught: a pool left out of the tracker, or a delivery that
      // parsed nothing recorded as a measured zero.
      const fakes = runtimeFakes();
      let reading = { active: 100, idle: 900, parses: 3 };
      Object.assign(fakes.dependencies, {
        createFingerprintIntegration: () => ({
          fingerprintParserUsage: () => reading
        })
      });
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      const usages: Array<Record<string, number> | undefined> = [];
      const readUsage = (workContext: unknown) =>
        usages.push(
          (workContext as { usage?: () => Record<string, number> }).usage?.()
        );
      vi.mocked(fakes.handler.execute)
        .mockImplementationOnce(async (_runId, workContext) => {
          reading = { active: 400, idle: 1_600, parses: 8 };
          readUsage(workContext);
        })
        .mockImplementationOnce(async (_runId, workContext) => {
          reading = { active: 400, idle: 5_600, parses: 8 };
          readUsage(workContext);
        });

      await fakes.workHandler?.(payload, context());
      await fakes.workHandler?.(payload, context());

      expect(usages[0]).toMatchObject({
        parserEventLoopActiveMs: 300,
        parserEventLoopUtilization: 0.3
      });
      expect(usages[1]).toHaveProperty("cpuUserMs");
      expect(usages[1]).not.toHaveProperty("parserEventLoopActiveMs");
      expect(usages[1]).not.toHaveProperty("parserEventLoopUtilization");
      await runtime.stop();
    });

    it("counts scheduled and admission jobs as overlapping work", async () => {
      // Break caught: only the queue's own deliveries were counted, so a
      // maintenance sweep beside a discovery run went unseen.
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      let usage: Record<string, number> | undefined;
      vi.mocked(fakes.handler.execute).mockImplementationOnce(
        async (_runId, workContext) => {
          usage = (
            workContext as { usage?: () => Record<string, number> }
          ).usage?.();
        }
      );

      const cleanup = fakes.maintenanceHandler?.();
      const admission = fakes.admissionHandler?.(runId);
      await fakes.workHandler?.(payload, context());
      await Promise.allSettled([cleanup, admission]);

      expect(usage?.overlapping).toBe(2);
      await runtime.stop();
    });
  });

  describe("worker_process (#877)", () => {
    const stats = (marker: number): ProcessStats => ({
      intervalMs: marker,
      eventLoopDelayP50Ms: 21,
      eventLoopDelayP99Ms: 340,
      eventLoopDelayMaxMs: 512,
      eventLoopUtilization: 0.62,
      cpuUserMs: 41_000,
      cpuSystemMs: 3_200,
      rssBytes: 272_629_760,
      heapUsedBytes: 120_000_000,
      externalBytes: 9_000_000,
      rssPeakBytes: 477_000_000,
      heapLimitBytes: 1_124_073_472
    });
    /** Each sampler the runtime builds, in order, numbered from 1. */
    function samplers(fakes: ReturnType<typeof runtimeFakes>) {
      const built: Array<
        ProcessStatsSampler & {
          sample: Mock<() => ProcessStats>;
          stop: Mock<() => void>;
        }
      > = [];
      Object.assign(fakes.dependencies, {
        createProcessStatsSampler: () => {
          const marker = built.length + 1;
          const sampler = {
            sample: vi.fn(() => stats(marker)),
            stop: vi.fn()
          };
          built.push(sampler);
          return sampler;
        },
        createFingerprintIntegration: () => ({
          fingerprintParserPending: () => 7
        })
      });
      return built;
    }

    it("records the process on every five-minute tick", async () => {
      // Break caught: the worker logged nothing about its own CPU or loop,
      // so whether discovery is CPU-bound stayed an inference.
      const fakes = runtimeFakes();
      const built = samplers(fakes);
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        config,
        fakes.dependencies,
        logger
      );

      await fakes.evidenceResumeHandler?.();
      await fakes.evidenceResumeHandler?.();

      const records = logger.info.mock.calls
        .map(([record]) => record as Record<string, unknown>)
        .filter((record) => record.event === "worker_process");
      expect(records).toEqual([
        { event: "worker_process", ...stats(1), pendingParses: 7 },
        { event: "worker_process", ...stats(1), pendingParses: 7 }
      ]);
      // One sampler for the ticks, sampled once per tick, so each record
      // starts where the last ended.
      expect(built).toHaveLength(1);
      expect(built[0]!.sample).toHaveBeenCalledTimes(2);
      await runtime.stop();
    });

    it("records each discovery cycle on its own sampler, named by its run", async () => {
      // Break caught: a tick record mixes a cycle with everything around it,
      // so a cycle's CPU could not be read beside its Blizzard call mean.
      const fakes = runtimeFakes();
      const built = samplers(fakes);
      vi.mocked(fakes.handler.execute).mockRejectedValueOnce(
        new Error("cycle_failed")
      );
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        config,
        fakes.dependencies,
        logger
      );
      const runId = "00000000-0000-4000-8000-000000000003";
      const payload = {
        runId,
        key: { region: "eu" as const, realm: "silvermoon", name: "private" }
      };
      const context = {
        attempt: 1,
        maxAttempts: 5,
        signal: new AbortController().signal
      };

      // A cycle that throws is still recorded.
      await expect(fakes.workHandler?.(payload, context)).rejects.toThrow(
        "cycle_failed"
      );
      await fakes.workHandler?.(payload, context);

      const records = logger.info.mock.calls
        .map(([record]) => record as Record<string, unknown>)
        .filter((record) => record.event === "worker_process");
      expect(records).toEqual([
        { event: "worker_process", runId, ...stats(2), pendingParses: 7 },
        { event: "worker_process", runId, ...stats(3), pendingParses: 7 }
      ]);
      for (const record of records) expect(record).not.toHaveProperty("name");
      expect(built[1]!.stop).toHaveBeenCalledOnce();
      expect(built[2]!.stop).toHaveBeenCalledOnce();
      // The tick's sampler is not disturbed by a cycle's.
      expect(built[0]!.sample).not.toHaveBeenCalled();
      await runtime.stop();
    });

    it("still sweeps when the sample fails", async () => {
      const fakes = runtimeFakes();
      const built = samplers(fakes);
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        config,
        fakes.dependencies,
        logger
      );
      built[0]!.sample.mockImplementationOnce(() => {
        throw new Error("boom");
      });

      await fakes.evidenceResumeHandler?.();

      expect(logger.info).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "worker_process" })
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: "evidence_resume_sweep" })
      );
      await runtime.stop();
    });

    it("stops the tick's sampler on shutdown", async () => {
      // Break caught: a histogram left enabled keeps its timer running
      // after the worker has drained.
      const fakes = runtimeFakes();
      const built = samplers(fakes);
      const runtime = await createWorkerRuntime(config, fakes.dependencies);
      expect(built[0]!.stop).not.toHaveBeenCalled();

      await runtime.stop();

      expect(built[0]!.stop).toHaveBeenCalledOnce();
    });
  });

  it("still sweeps when the queue depth read fails", async () => {
    const fakes = runtimeFakes({ queueDepthRows: new RangeError("boom") });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    await fakes.evidenceResumeHandler?.();

    expect(logger.warn).toHaveBeenCalledWith({
      event: "queue_depth_failed",
      errorName: "RangeError",
      errorCode: null
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "evidence_resume_sweep" })
    );
    await runtime.stop();
  });

  it("queues a sweep chain stranded after startup on the five-minute tick", async () => {
    // Break caught: an admitted cycle deduplicated onto the job that queued it
    // never runs, and only a restart used to find its chain again.
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );
    const stranded = "00000000-0000-4000-8000-000000000500";
    fakes.strandedContinuationRuns.push(stranded);

    await fakes.evidenceResumeHandler?.();

    expect(fakes.fingerprintAdmissions).toEqual([stranded]);
    expect(logger.info).toHaveBeenCalledWith({
      event: "fingerprint_continuations_recovered",
      recovered: 1
    });
    await runtime.stop();
  });

  it("still sweeps when stranded chain recovery fails", async () => {
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );
    fakes.repositories.fingerprintSweeps.requeueStrandedContinuations =
      async () => {
        throw new RangeError("boom");
      };

    await fakes.evidenceResumeHandler?.();

    expect(logger.warn).toHaveBeenCalledWith({
      event: "fingerprint_continuation_recovery_failed",
      errorName: "RangeError",
      errorCode: null
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "evidence_resume_sweep" })
    );
    await runtime.stop();
  });

  it("releases abandoned runs before it resumes waiting ones", async () => {
    // Load-bearing ordering, not housekeeping: a character freed by recovery
    // is only resumable once its dead run is out of the active set, so
    // resuming first would always leave it to the following tick.
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await fakes.evidenceResumeHandler?.();

    expect(fakes.sweepOrder).toEqual([
      "listActive",
      "closeCancelledRunCosts",
      "listResumable"
    ]);
    await runtime.stop();
  });

  it("still resumes waiting runs when recovery throws", async () => {
    // Break caught: the resume queue retries once and then gives up, so an
    // unguarded recovery failure would stop every character being resumed and
    // show up only as a log line that quietly stopped appearing.
    const fakes = runtimeFakes();
    fakes.listActive.mockRejectedValueOnce(new RangeError("boom"));
    fakes.resumable.push({ region: "eu", realm: "silvermoon", name: "ryii" });
    fakes.evidenceReserve.mockResolvedValue({
      kind: "reserved",
      run: { id: "00000000-0000-4000-8000-000000000041" }
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    await fakes.evidenceResumeHandler?.();

    expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith({
      event: "evidence_recovery_failed",
      errorName: "RangeError",
      errorCode: null
    });
    await runtime.stop();
  });

  it("reports what each sweep released, republished and resumed", async () => {
    const fakes = runtimeFakes();
    fakes.activeEvidenceRuns.push({
      runId: "00000000-0000-4000-8000-000000000042",
      key: { region: "eu" as const, realm: "silvermoon", name: "adeline" },
      queueJobId: "00000000-0000-4000-8000-000000000043",
      startedAt: new Date(Date.now() - 20 * 60_000),
      createdAt: new Date(Date.now() - 21 * 60_000)
    });
    fakes.settledEvidenceJobs.push("00000000-0000-4000-8000-000000000043");
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    await fakes.evidenceResumeHandler?.();

    expect(logger.info).toHaveBeenCalledWith({
      event: "evidence_resume_sweep",
      resumed: 0,
      released: 1,
      republished: 0,
      republishFailed: 0,
      cancelledRunCosts: 0,
      durationMs: expect.any(Number)
    });
    await runtime.stop();
  });

  it("counts the cost rows it closed, and survives failing to (#890)", async () => {
    const fakes = runtimeFakes();
    fakes.closeCancelledRunCosts.mockResolvedValueOnce(3);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    await fakes.evidenceResumeHandler?.();
    fakes.closeCancelledRunCosts.mockRejectedValueOnce(
      new RangeError("private-value")
    );
    await fakes.evidenceResumeHandler?.();

    expect(
      written(logger, "evidence_resume_sweep").map(
        ({ record }) => record.cancelledRunCosts
      )
    ).toEqual([3, 0]);
    // The resume pass still ran on the tick whose close failed.
    expect(fakes.listResumable).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith({
      event: "evidence_run_cost_close_failed",
      errorName: "RangeError",
      errorCode: null
    });
    await runtime.stop();
  });

  // Every reading of the injected clock advances 25ms, so a cycle that reads
  // it once at the start and once for its record reports exactly 25.
  function steppingClock() {
    let now = 0;
    return () => (now += 25);
  }

  it("times each resume sweep and names the error of one that fails", async () => {
    // Break caught (#507): a slow sweep that delayed the next five-minute tick
    // was invisible, and a failed one logged nothing at all before the queue
    // retried it.
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      { ...fakes.dependencies, clock: steppingClock() },
      logger
    );

    await fakes.evidenceResumeHandler?.();
    fakes.listResumable.mockRejectedValueOnce(new TypeError("private-value"));
    await expect(fakes.evidenceResumeHandler?.()).rejects.toThrow(TypeError);

    const sweeps = written(logger, "evidence_resume_sweep");
    // A routine sweep at info, a failed one at warn (#869).
    expect(sweeps.map(({ level }) => level)).toEqual(["info", "warn"]);
    expect(sweeps.map(({ record }) => record)).toEqual([
      {
        event: "evidence_resume_sweep",
        resumed: 0,
        released: 0,
        republished: 0,
        republishFailed: 0,
        cancelledRunCosts: 0,
        durationMs: 25
      },
      {
        event: "evidence_resume_sweep",
        released: 0,
        republished: 0,
        republishFailed: 0,
        cancelledRunCosts: 0,
        durationMs: 25,
        errorName: "TypeError",
        errorCode: null
      }
    ]);
    expect(JSON.stringify(written(logger))).not.toContain("private-value");
    await runtime.stop();
  });

  it("times the hourly cleanup across the whole cycle and names a failure", async () => {
    // Break caught (#507): the cleanup record carried counts but no duration,
    // and a cycle that threw logged nothing before its retry.
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      { ...fakes.dependencies, clock: steppingClock() },
      logger
    );

    await fakes.maintenanceHandler?.();
    fakes.cleanup.evidenceRunCosts.mockRejectedValueOnce(
      new RangeError("private-value")
    );
    await expect(fakes.maintenanceHandler?.()).rejects.toThrow(RangeError);

    const cleanups = written(logger, "evidence_cache_cleanup");
    expect(cleanups.map(({ level }) => level)).toEqual(["info", "warn"]);
    expect(cleanups.map(({ record }) => record)).toEqual([
      {
        event: "evidence_cache_cleanup",
        settledRunKeysCleared: 6,
        activeRunKeysCleared: 1,
        removedCollectionStages: expect.any(Number),
        removedRunCosts: 7,
        removedDiscoveryCycleCosts: 9,
        removedWebRequestTimings: 8,
        // cleanupExpired's counts and the searches recovered (#873).
        removedRateLimits: 2,
        removedNegativeCache: 3,
        removedSuppressions: 4,
        removedFingerprintRequests: 5,
        recoveredSearches: 0,
        durationMs: 25
      },
      // What had been removed before the failure is still reported.
      expect.objectContaining({
        event: "evidence_cache_cleanup",
        settledRunKeysCleared: 6,
        activeRunKeysCleared: 1,
        removedRunCosts: undefined,
        durationMs: 25,
        errorName: "RangeError",
        errorCode: null
      })
    ]);
    expect(JSON.stringify(written(logger))).not.toContain("private-value");
    await runtime.stop();
  });

  it("never prunes evidence while the switch is off (#898)", async () => {
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );
    await fakes.maintenanceHandler?.();
    expect(fakes.cleanup.evidencePrune).not.toHaveBeenCalled();
    expect(written(logger, "evidence_prune")).toEqual([]);
    await runtime.stop();
  });

  it("prunes within its limits when on, and reports counts by table (#898)", async () => {
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      { ...config, evidencePrune: { enabled: true, walBudgetBytes: 1_024 } },
      { ...fakes.dependencies, clock: steppingClock() },
      logger
    );
    const before = Date.now();
    await fakes.maintenanceHandler?.();
    const [options] = fakes.cleanup.evidencePrune.mock.calls[0]!;
    expect(options).toMatchObject({
      walBudgetBytes: 1_024,
      timeBudgetMs: EVIDENCE_PRUNE_BUDGET_MS
    });
    const day = 24 * 60 * 60 * 1_000;
    expect(options.supersededBefore.getTime()).toBeGreaterThanOrEqual(
      before - day
    );
    expect(options.supersededBefore.getTime()).toBeLessThanOrEqual(
      Date.now() - day
    );
    expect(written(logger, "evidence_prune")).toEqual([
      {
        level: "info",
        record: {
          event: "evidence_prune",
          prunedRuns: 3,
          prunedKills: 40,
          prunedWipes: 500,
          prunedTierBests: 6,
          prunedFirstKills: 8,
          walBytes: 7_000,
          stopReason: "wal_budget",
          durationMs: 25
        }
      }
    ]);

    // A stopping worker ends the pass after the run it is on.
    expect(options.shouldStop()).toBe(false);
    const stopped = runtime.stop();
    expect(options.shouldStop()).toBe(true);
    await stopped;
  });

  it("warns when a prune pass fails, without failing the cleanup (#898)", async () => {
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      { ...config, evidencePrune: { enabled: true, walBudgetBytes: 1_024 } },
      fakes.dependencies,
      logger
    );
    fakes.cleanup.evidencePrune.mockResolvedValueOnce({
      runs: 1,
      kills: 2,
      wipes: 3,
      tierBests: 4,
      firstKills: 6,
      walBytes: 5,
      stopReason: "failed",
      error: Object.assign(new Error("private-value"), { code: "53100" })
    });
    await fakes.maintenanceHandler?.();
    expect(written(logger, "evidence_prune")).toEqual([
      {
        level: "warn",
        record: expect.objectContaining({
          prunedRuns: 1,
          stopReason: "failed",
          errorCode: "53100"
        })
      }
    ]);
    expect(JSON.stringify(written(logger))).not.toContain("private-value");
    await runtime.stop();
  });

  it("counts the searches the hourly cleanup recovers (#873)", async () => {
    // Break caught: recoverPendingSearches' count was discarded, and a
    // non-zero one is the symptom of a failed enqueue.
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      { ...fakes.dependencies, clock: steppingClock() },
      logger
    );
    fakes.pendingDispatches.push({
      runId: "00000000-0000-4000-8000-000000000021",
      key: { region: "eu", realm: "silvermoon", name: "stranded" }
    });

    await fakes.maintenanceHandler?.();

    expect(written(logger, "evidence_cache_cleanup")).toEqual([
      {
        level: "info",
        record: expect.objectContaining({ recoveredSearches: 1 })
      }
    ]);
    expect(JSON.stringify(written(logger))).not.toContain("stranded");
    await runtime.stop();
  });

  it("times each startup phase and counts what it recovered (#873, #874)", async () => {
    // Break caught: migration and fingerprint-backlog drain time at startup,
    // and the searches recovered then, were not recorded at all.
    const fakes = runtimeFakes();
    fakes.pendingDispatches.push({
      runId: "00000000-0000-4000-8000-000000000022",
      key: { region: "eu", realm: "silvermoon", name: "pending" }
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const runtime = await createWorkerRuntime(
      config,
      { ...fakes.dependencies, clock: steppingClock() },
      logger
    );

    expect(written(logger, "worker_startup")).toEqual([
      {
        level: "info",
        record: {
          event: "worker_startup",
          connectAttempts: 3,
          connectMs: 25,
          migrationMs: 25,
          queueStartMs: 25,
          backlogDrainMs: 25,
          recoveredSearches: 1
        }
      }
    ]);
    expect(JSON.stringify(written(logger))).not.toContain("pending");
    await runtime.stop();
  });

  it("warns on each database connect retry, closed (#874)", async () => {
    // Break caught: connectWithRetry slept and retried silently, so a
    // database outage at boot showed nothing until worker_start_failed.
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    expect(written(logger, "database_connect_retry")).toEqual([
      {
        level: "warn",
        record: {
          event: "database_connect_retry",
          attempt: 1,
          delayMs: 10,
          errorName: "Error",
          errorCode: null
        }
      },
      {
        level: "warn",
        record: {
          event: "database_connect_retry",
          attempt: 2,
          delayMs: 20,
          errorName: "Error",
          errorCode: null
        }
      }
    ]);
    // The error's message stays out of the record.
    expect(JSON.stringify(written(logger))).not.toContain("database_starting");
    await runtime.stop();
  });

  it("lets a failed readiness read reach the health server (#874)", async () => {
    // Break caught: /ready and /probe turned a database failure into
    // not-ready inside the runtime, so the health server had nothing to record.
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    fakes.dependencies.createPool().query = async () => {
      throw new Error("pool_failed");
    };

    await expect(runtime.health()).rejects.toThrow("pool_failed");
    await expect(runtime.probe()).rejects.toThrow("pool_failed");
    await runtime.stop();
  });

  it("recomputes character groups after the cleanup, even when the cleanup failed", async () => {
    // Break caught: a cleanup failure rethrew before the recompute ran, so
    // manual edits never reached the groups and drift failed the replay.
    const recomputePass = vi.fn(async () => ({
      groupsRecomputed: 2,
      ungroupedAssigned: 1,
      cycleCompleted: false,
      cyclesCompleted: 0,
      mergedGroups: 0
    }));
    const { run, logged } = maintenanceHarness({
      characterConnections: { recomputePass },
      clearStaleCredentials: async () => {
        throw new Error("database_unavailable");
      }
    });
    await expect(run()).rejects.toThrow("database_unavailable");
    expect(recomputePass).toHaveBeenCalledWith({ budgetMs: 30_000 });
    expect(logged).toContainEqual(
      expect.objectContaining({
        event: "character_groups_recompute",
        groupsRecomputed: 2,
        ungroupedAssigned: 1,
        cycleCompleted: false,
        cyclesCompleted: 0
      })
    );
    // Nothing merged, so no alert.
    expect(
      logged.find((record) => record.event === "character_groups_merged")
    ).toBeUndefined();
  });

  it("caps the expiry step at half the groups budget, so the cycle always keeps the rest (#903)", () => {
    expect(CHARACTER_GROUPS_EXPIRY_BUDGET_MS * 2).toBeLessThanOrEqual(
      CHARACTER_GROUPS_RECOMPUTE_BUDGET_MS
    );
  });

  it("applies expiry after a failed cleanup, then recomputes, and a failed expiry skips nothing (#903)", async () => {
    // Break caught: expiry inside the recompute's try, or ahead of the
    // finally, let one failure skip the other step.
    const calls: string[] = [];
    const expiryPass = vi.fn(async () => {
      calls.push("expiry");
      throw new RangeError("expiry_unavailable");
    });
    const recomputePass = vi.fn(async () => {
      calls.push("recompute");
      return {
        groupsRecomputed: 1,
        ungroupedAssigned: 0,
        cycleCompleted: false,
        cyclesCompleted: 0,
        mergedGroups: 0
      };
    });
    const { run, logged, levelOf } = maintenanceHarness({
      characterConnections: { expiryPass, recomputePass },
      clearStaleCredentials: async () => {
        throw new Error("database_unavailable");
      }
    });
    await expect(run()).rejects.toThrow("database_unavailable");
    expect(calls).toEqual(["expiry", "recompute"]);
    expect(expiryPass).toHaveBeenCalledWith({
      budgetMs: CHARACTER_GROUPS_EXPIRY_BUDGET_MS
    });
    expect(
      logged.find((record) => record.event === "character_groups_expiry_failed")
    ).toEqual({
      event: "character_groups_expiry_failed",
      errorName: "RangeError",
      errorCode: null,
      durationMs: expect.any(Number)
    });
    expect(
      levelOf(
        logged.find(
          (record) => record.event === "character_groups_expiry_failed"
        )
      )
    ).toBe("warn");
    expect(logged).toContainEqual(
      expect.objectContaining({ event: "character_groups_recompute" })
    );
  });

  it("gives the recompute cycle what the expiry step leaves, the step capped at its share (#903)", async () => {
    // Break caught: the cycle given the full budget whatever expiry spent.
    let now = 0;
    for (const spent of [5_000, 20_000]) {
      const recomputePass = vi.fn(async () => ({
        groupsRecomputed: 0,
        ungroupedAssigned: 0,
        cycleCompleted: false,
        cyclesCompleted: 0,
        mergedGroups: 0
      }));
      const expiryPass = vi.fn(async () => {
        now += spent;
        return { groupsRecomputed: 1, mergedGroups: 0, rejoins: 0 };
      });
      const { run } = maintenanceHarness({
        characterConnections: { expiryPass, recomputePass },
        clock: () => now
      });
      await expect(run()).resolves.toBeUndefined();
      expect(recomputePass).toHaveBeenCalledWith({
        budgetMs:
          CHARACTER_GROUPS_RECOMPUTE_BUDGET_MS -
          Math.min(spent, CHARACTER_GROUPS_EXPIRY_BUDGET_MS)
      });
    }
  });

  it("alerts on merges the expiry pass made, as the cycle does (#903)", async () => {
    const expiryPass = vi.fn(async () => ({
      groupsRecomputed: 1,
      mergedGroups: 1,
      rejoins: 0
    }));
    const recomputePass = vi.fn(async () => ({
      groupsRecomputed: 0,
      ungroupedAssigned: 0,
      cycleCompleted: false,
      cyclesCompleted: 0,
      mergedGroups: 0
    }));
    const { run, logged } = maintenanceHarness({
      characterConnections: { expiryPass, recomputePass }
    });
    await expect(run()).resolves.toBeUndefined();
    expect(
      logged.filter((record) => record.event === "character_groups_merged")
    ).toEqual([
      {
        event: "character_groups_merged",
        stage: "maintenance",
        mergedGroups: 1
      }
    ]);
  });

  it("reports a maintenance rejoin even when no multi-member groups merged (#903)", async () => {
    const recomputePass = vi.fn(async () => ({
      groupsRecomputed: 1,
      ungroupedAssigned: 0,
      cycleCompleted: false,
      cyclesCompleted: 0,
      mergedGroups: 0,
      rejoins: 1
    }));
    const { run, logged } = maintenanceHarness({
      characterConnections: { recomputePass }
    });
    await expect(run()).resolves.toBeUndefined();
    expect(
      logged.filter((record) => record.event === "character_groups_rejoined")
    ).toEqual([
      { event: "character_groups_rejoined", stage: "maintenance", rejoins: 1 }
    ]);
  });

  it("logs character_groups_merged, with counts only, when the maintenance pass merged groups", async () => {
    // Break caught: nothing reported a maintenance merge of two
    // multi-member groups, such as one a manual edit made.
    const recomputePass = vi.fn(async () => ({
      groupsRecomputed: 4,
      ungroupedAssigned: 0,
      cycleCompleted: true,
      cyclesCompleted: 1,
      mergedGroups: 3
    }));
    const { run, logged } = maintenanceHarness({
      characterConnections: { recomputePass }
    });
    await expect(run()).resolves.toBeUndefined();
    expect(
      logged.filter((record) => record.event === "character_groups_merged")
    ).toEqual([
      {
        event: "character_groups_merged",
        stage: "maintenance",
        mergedGroups: 3
      }
    ]);
  });

  it("logs character_groups_write_failed and still resolves when only the recompute fails", async () => {
    // Break caught: this branch had no coverage, so a swallowed error, a
    // wrongly-shaped record, or a rethrow that broke the cleanup's own
    // success could all have shipped unnoticed.
    const recomputePass = vi.fn(async () => {
      throw new RangeError("recompute_unavailable");
    });
    const { run, logged } = maintenanceHarness({
      characterConnections: { recomputePass }
    });

    await expect(run()).resolves.toBeUndefined();

    expect(
      logged.find((record) => record.event === "character_groups_recompute")
    ).toBeUndefined();
    expect(
      logged.find((record) => record.event === "character_groups_write_failed")
    ).toEqual({
      event: "character_groups_write_failed",
      // A maintenance failure loses no write: the next cycle heals it.
      stage: "recompute",
      errorName: "RangeError",
      errorCode: null,
      durationMs: expect.any(Number)
    });
  });

  it("logs the SQLSTATE with a failed maintenance recompute, never the message", async () => {
    // Break caught: every failure logged the same `errorName`, so a lock
    // timeout behind a rebuild looked like a real fault.
    const recomputePass = vi.fn(async () => {
      throw Object.assign(
        new Error("canceling statement due to lock timeout"),
        {
          name: "error",
          code: "55P03"
        }
      );
    });
    const { run, logged } = maintenanceHarness({
      characterConnections: { recomputePass }
    });

    await expect(run()).resolves.toBeUndefined();

    const failure = logged.find(
      (record) => record.event === "character_groups_write_failed"
    );
    expect(failure).toEqual({
      event: "character_groups_write_failed",
      stage: "recompute",
      errorName: "Error",
      errorCode: "55P03",
      durationMs: expect.any(Number)
    });
    expect(JSON.stringify(failure)).not.toContain("canceling");
  });

  it("still rejects with the cleanup's own error when the recompute also fails", async () => {
    // Break caught: a recompute failure could mask or replace the cleanup's
    // own error, hiding the failure its retry actually needs to see.
    const recomputePass = vi.fn(async () => {
      throw new RangeError("recompute_unavailable");
    });
    const { run } = maintenanceHarness({
      characterConnections: { recomputePass },
      clearStaleCredentials: async () => {
        throw new Error("database_unavailable");
      }
    });

    await expect(run()).rejects.toThrow("database_unavailable");
  });

  it("writes one timed record per fingerprint admission, however it ends", async () => {
    // Break caught (#507): a successful admission logged nothing, so the only
    // sign the cycle ran at all was a run blocked for fifteen minutes.
    const fakes = runtimeFakes();
    const waitingRunId = "00000000-0000-4000-8000-000000000051";
    const brokenRunId = "00000000-0000-4000-8000-000000000052";
    const admitWaiting = fakes.repositories.fingerprintSweeps.admitWaiting;
    fakes.repositories.fingerprintSweeps.admitWaiting = async (runId, at) => {
      if (runId === brokenRunId) throw new SyntaxError(brokenRunId);
      return admitWaiting(runId, at);
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      { ...fakes.dependencies, clock: steppingClock() },
      logger
    );

    // A waiting run throws only to schedule its retry: not a failure.
    await expect(fakes.admissionHandler?.(waitingRunId)).rejects.toMatchObject({
      retryable: true
    });
    await expect(fakes.admissionHandler?.(brokenRunId)).rejects.toThrow(
      SyntaxError
    );

    const admissions = written(logger, "fingerprint_admission");
    // Waiting is the admission working: info. A throw is a failure: warn.
    expect(admissions.map(({ level }) => level)).toEqual(["info", "warn"]);
    expect(admissions.map(({ record }) => record)).toEqual([
      { event: "fingerprint_admission", outcome: "waiting", durationMs: 25 },
      {
        event: "fingerprint_admission",
        durationMs: 25,
        errorName: "SyntaxError",
        errorCode: null
      }
    ]);
    // Neither the run id nor the error message reaches a record.
    expect(JSON.stringify(written(logger))).not.toContain(brokenRunId);
    expect(JSON.stringify(written(logger))).not.toContain(waitingRunId);
    await runtime.stop();
  });

  const applicantConfig: WorkerConfig = {
    ...config,
    applicantWatcher: {
      ...config.applicantWatcher,
      enabled: true,
      sheetId: "applicant-sheet",
      apiKey: "applicant-sheet-key"
    }
  };
  const applicantGateway = () =>
    ({
      getRateLimit: vi.fn(),
      resolveCharacterById: vi.fn()
    }) as unknown as Pick<
      WarcraftLogsGateway,
      "getFirstKillReports" | "getRateLimit" | "resolveCharacterById"
    >;
  const applicantRecords = (logger: LevelledMocks) =>
    written(logger)
      .map(({ record }) => record)
      .filter((record) => String(record.event).startsWith("applicant_sheet"));

  it("times the applicant sheet poll and drain", async () => {
    // Break caught (#507): the poll and drain logged counts but no duration,
    // so a slow Sheet read that held up the resume tick could not be seen.
    // The stepping clock is read at the tick, the poll and the
    // drain, each start and record 25ms apart.
    vi.mocked(pollApplicantSheet).mockResolvedValueOnce({
      baseline: false,
      rebaselined: false,
      created: 0,
      backlog: 0,
      invalid: 0,
      truncated: 0,
      unrecognised: 0,
      recovered: 0,
      newApplicants: [],
      applications: { recorded: 3, ambiguous: 1, overCap: 2 }
    });
    vi.mocked(drainApplicantIntents).mockResolvedValueOnce({
      admitted: 1,
      suppressed: 0,
      deferred: 0,
      deferredReasons: noDrainDeferrals,
      pointsBlocked: false,
      stopReason: "empty"
    });
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      applicantConfig,
      {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway,
        clock: steppingClock()
      },
      logger
    );

    await fakes.applicantSheetTickHandler?.();

    expect(applicantRecords(logger)).toEqual([
      {
        event: "applicant_sheet_poll",
        baseline: false,
        rebaselined: false,
        created: 0,
        backlog: 0,
        invalid: 0,
        truncated: 0,
        unrecognised: 0,
        recovered: 0,
        applications: { recorded: 3, ambiguous: 1, overCap: 2 },
        deferredReasons: noPollDeferrals,
        durationMs: 25
      },
      {
        event: "applicant_sheet_drain",
        admitted: 1,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: false,
        stopReason: "empty",
        durationMs: 25
      }
    ]);
    const pollRecord = applicantRecords(logger)[0]!;
    expect(pollRecord).not.toHaveProperty("risen");
    expect(pollRecord).not.toHaveProperty("unmarkedOccurrences");
    await runtime.stop();
  });

  it("alerts count-only when new responses had no recognised link", async () => {
    // Break caught (#933): raiderio.com links were skipped without a count
    // or an alert, and four applications went unseen for days.
    vi.mocked(pollApplicantSheet).mockResolvedValueOnce({
      baseline: false,
      rebaselined: false,
      created: 0,
      backlog: 0,
      invalid: 0,
      truncated: 0,
      unrecognised: 2,
      recovered: 0,
      newApplicants: [],
      applications: { recorded: 0, ambiguous: 0, overCap: 0 }
    });
    vi.mocked(drainApplicantIntents).mockResolvedValueOnce({
      admitted: 0,
      suppressed: 0,
      deferred: 0,
      deferredReasons: noDrainDeferrals,
      pointsBlocked: false,
      stopReason: "empty"
    });
    const notify = vi.fn<(alert: { event: string }) => Promise<undefined>>(
      async () => undefined
    );
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(applicantConfig, {
      ...fakes.dependencies,
      createEvidenceGateway: applicantGateway,
      createFingerprintAlertNotifier: () => ({ notify })
    });

    await fakes.applicantSheetTickHandler?.();

    expect(notify).toHaveBeenCalledWith({
      event: "applicant_unrecognised_links",
      details: { responses: 2 }
    });
    await runtime.stop();
  });

  it("times and names a failed applicant poll and a failed drain", async () => {
    // Break caught (#507): a failed poll said only how many times it had
    // failed, and a failed tick said nothing but that it failed -- not what
    // threw, nor how long it ran first. A failed drain is now caught on its
    // own, so settlement and linking still run, and is timed from its start.
    vi.mocked(pollApplicantSheet).mockRejectedValueOnce(
      new TypeError("private-value")
    );
    vi.mocked(drainApplicantIntents).mockRejectedValueOnce(
      new RangeError("private-value")
    );
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      applicantConfig,
      {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway,
        clock: steppingClock()
      },
      logger
    );

    await fakes.applicantSheetTickHandler?.();

    expect(applicantRecords(logger)).toEqual([
      {
        event: "applicant_sheet_poll_failed",
        failures: 1,
        durationMs: 25,
        errorName: "TypeError",
        errorCode: null
      },
      {
        event: "applicant_sheet_drain_failed",
        durationMs: 25,
        errorName: "RangeError",
        errorCode: null
      }
    ]);
    expect(
      written(logger)
        .filter(({ record }) => String(record.event).endsWith("_failed"))
        .map(({ level }) => level)
    ).toEqual(["warn", "warn"]);
    expect(JSON.stringify(written(logger))).not.toContain("private-value");
    await runtime.stop();
  });

  const linkingConfig: WorkerConfig = {
    ...applicantConfig,
    applicantWatcher: {
      ...applicantConfig.applicantWatcher,
      linkingEnabled: true
    }
  };
  const quietPoll = () => {
    vi.mocked(pollApplicantSheet).mockResolvedValue({
      baseline: false,
      rebaselined: false,
      created: 0,
      backlog: 0,
      invalid: 0,
      truncated: 0,
      unrecognised: 0,
      recovered: 0,
      newApplicants: [],
      applications: { recorded: 0, ambiguous: 0, overCap: 0 }
    });
    vi.mocked(drainApplicantIntents).mockResolvedValue({
      admitted: 0,
      suppressed: 0,
      deferred: 0,
      deferredReasons: noDrainDeferrals,
      pointsBlocked: false,
      stopReason: "empty"
    });
  };
  const resetPoll = () => {
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
  };

  it("settles applications on every tick even with linking off", async () => {
    // Break caught: settlement that ran only with linking on left a month of
    // applications unsettled, then settled and linked them in one burst.
    resetPoll();
    try {
      quietPoll();
      vi.mocked(settleApplicantApplications).mockClear();
      vi.mocked(linkApplicantApplications).mockClear();
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(applicantConfig, {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway
      });
      await fakes.applicantSheetTickHandler?.();
      expect(settleApplicantApplications).toHaveBeenCalledTimes(1);
      expect(linkApplicantApplications).not.toHaveBeenCalled();
      await runtime.stop();
    } finally {
      resetPoll();
    }
  });

  it("settles applications even while a points block skips the drain", async () => {
    // Break caught: settlement placed inside the drain's block stopped for
    // as long as the allowance was exhausted.
    resetPoll();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-13T12:00:00.000Z").getTime());
      quietPoll();
      vi.mocked(drainApplicantIntents).mockResolvedValue({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: true,
        stopReason: "points"
      });
      vi.mocked(settleApplicantApplications).mockClear();
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(applicantConfig, {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway
      });
      await fakes.applicantSheetTickHandler?.();
      await fakes.applicantSheetTickHandler?.();
      expect(drainApplicantIntents).toHaveBeenCalledTimes(1);
      expect(settleApplicantApplications).toHaveBeenCalledTimes(2);
      await runtime.stop();
    } finally {
      vi.useRealTimers();
      resetPoll();
    }
  });

  it("logs a failed settle step without failing the tick or skipping linking", async () => {
    resetPoll();
    try {
      quietPoll();
      vi.mocked(linkApplicantApplications).mockClear();
      vi.mocked(settleApplicantApplications).mockRejectedValueOnce(
        new TypeError("private-value")
      );
      const fakes = runtimeFakes();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        linkingConfig,
        { ...fakes.dependencies, createEvidenceGateway: applicantGateway },
        logger
      );
      await fakes.applicantSheetTickHandler?.();
      const records = written(logger).map(({ record }) => record);
      expect(logger.warn).toHaveBeenCalledWith({
        event: "applicant_applications_settle_failed",
        errorName: "TypeError",
        errorCode: null
      });
      expect(records.map((record) => record.event)).not.toContain(
        "applicant_sheet_tick_failed"
      );
      expect(linkApplicantApplications).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(records)).not.toContain("private-value");
      await runtime.stop();
    } finally {
      resetPoll();
    }
  });

  it("still settles and links applications when the drain throws", async () => {
    // Break caught: a drain throw jumped to the tick's outer catch, so a
    // failing drain stopped settlement and linking for as long as it failed.
    resetPoll();
    try {
      quietPoll();
      vi.mocked(drainApplicantIntents).mockRejectedValueOnce(
        new RangeError("private-value")
      );
      vi.mocked(settleApplicantApplications).mockClear();
      vi.mocked(linkApplicantApplications).mockClear();
      const fakes = runtimeFakes();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        linkingConfig,
        {
          ...fakes.dependencies,
          createEvidenceGateway: applicantGateway,
          clock: steppingClock()
        },
        logger
      );
      await fakes.applicantSheetTickHandler?.();
      const records = written(logger).map(({ record }) => record);
      expect(logger.warn).toHaveBeenCalledWith({
        event: "applicant_sheet_drain_failed",
        durationMs: 25,
        errorName: "RangeError",
        errorCode: null
      });
      expect(records.map((record) => record.event)).not.toContain(
        "applicant_sheet_tick_failed"
      );
      expect(settleApplicantApplications).toHaveBeenCalledTimes(1);
      expect(linkApplicantApplications).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(records)).not.toContain("private-value");
      await runtime.stop();
    } finally {
      resetPoll();
    }
  });

  it("links applications after the drain only when linking is enabled", async () => {
    resetPoll();
    try {
      quietPoll();
      vi.mocked(linkApplicantApplications).mockClear();
      const disabled = runtimeFakes();
      const off = await createWorkerRuntime(applicantConfig, {
        ...disabled.dependencies,
        createEvidenceGateway: applicantGateway
      });
      await disabled.applicantSheetTickHandler?.();
      expect(linkApplicantApplications).not.toHaveBeenCalled();
      await off.stop();

      const enabled = runtimeFakes();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const on = await createWorkerRuntime(
        linkingConfig,
        { ...enabled.dependencies, createEvidenceGateway: applicantGateway },
        logger
      );
      await enabled.applicantSheetTickHandler?.();
      expect(linkApplicantApplications).toHaveBeenCalledTimes(1);
      expect(
        logger.info.mock.calls
          .map(([record]) => record)
          .find(
            (record) =>
              (record as { event: string }).event === "applicant_links"
          )
      ).toMatchObject({ event: "applicant_links", linked: 1, failed: 0 });
      await on.stop();
    } finally {
      resetPoll();
    }
  });

  it("logs a failed link step without failing the tick", async () => {
    resetPoll();
    try {
      quietPoll();
      vi.mocked(linkApplicantApplications).mockRejectedValueOnce(
        new TypeError("private-value")
      );
      const fakes = runtimeFakes();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        linkingConfig,
        { ...fakes.dependencies, createEvidenceGateway: applicantGateway },
        logger
      );
      await fakes.applicantSheetTickHandler?.();
      expect(logger.warn).toHaveBeenCalledWith({
        event: "applicant_links_failed",
        durationMs: expect.any(Number),
        errorName: "TypeError",
        errorCode: null
      });
      const events = written(logger).map(({ record }) => record.event);
      expect(events).not.toContain("applicant_sheet_tick_failed");
      expect(JSON.stringify(written(logger))).not.toContain("private-value");
      await runtime.stop();
    } finally {
      resetPoll();
    }
  });

  it("closes stale applications in hourly maintenance even with linking off", async () => {
    vi.mocked(closeStaleApplicantApplications).mockClear();
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      applicantConfig,
      { ...fakes.dependencies, createEvidenceGateway: applicantGateway },
      logger
    );
    await fakes.maintenanceHandler?.();
    expect(closeStaleApplicantApplications).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls.map(([record]) => record)).toContainEqual({
      event: "applicant_applications_cleanup",
      expired: 0,
      deleted: 0
    });
    await runtime.stop();
  });

  it("closes stale applications even when the watcher is off", async () => {
    // Break caught: switching the watcher off stopped retention, so open
    // applications kept their member rows past the 7- and 30-day limits.
    vi.mocked(closeStaleApplicantApplications).mockClear();
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    await fakes.maintenanceHandler?.();
    expect(closeStaleApplicantApplications).toHaveBeenCalledTimes(1);
    await runtime.stop();
  });

  it("a failed stale close never skips the character groups recompute", async () => {
    vi.mocked(closeStaleApplicantApplications).mockRejectedValueOnce(
      new TypeError("private-value")
    );
    const fakes = runtimeFakes();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      applicantConfig,
      { ...fakes.dependencies, createEvidenceGateway: applicantGateway },
      logger
    );
    await fakes.maintenanceHandler?.();
    const records = written(logger).map(({ record }) => record);
    expect(logger.warn).toHaveBeenCalledWith({
      event: "applicant_applications_cleanup_failed",
      errorName: "TypeError",
      errorCode: null
    });
    expect(records.map((record) => record.event)).toContain(
      "evidence_cache_cleanup"
    );
    expect(JSON.stringify(records)).not.toContain("private-value");
    await runtime.stop();
  });

  it("runs the applicant watcher on its own schedule, not the evidence resume sweep", async () => {
    // Break caught: inside the five-minute resume cron, no cadence setting
    // could poll more often than every five minutes.
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    try {
      vi.mocked(drainApplicantIntents).mockResolvedValue({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: false,
        stopReason: "empty"
      });
      vi.mocked(pollApplicantSheet).mockResolvedValue({
        baseline: false,
        rebaselined: false,
        created: 0,
        backlog: 0,
        invalid: 0,
        truncated: 0,
        unrecognised: 0,
        recovered: 0,
        newApplicants: [],
        applications: { recorded: 0, ambiguous: 0, overCap: 0 }
      });
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(applicantConfig, {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway
      });

      await fakes.evidenceResumeHandler?.();
      expect(pollApplicantSheet).not.toHaveBeenCalled();

      await fakes.applicantSheetTickHandler?.();
      expect(pollApplicantSheet).toHaveBeenCalledTimes(1);
      await runtime.stop();
    } finally {
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("skips the drain and its points probe for five minutes after a points block", async () => {
    // Break caught: each minute's drain probed the WCL allowance, at 1 point
    // a probe, sixty times an hour while the gate was already blocking.
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-10-13T12:00:00.000Z").getTime();
      vi.setSystemTime(start);
      vi.mocked(pollApplicantSheet).mockResolvedValue({
        baseline: false,
        rebaselined: false,
        created: 0,
        backlog: 0,
        invalid: 0,
        truncated: 0,
        unrecognised: 0,
        recovered: 0,
        newApplicants: [],
        applications: { recorded: 0, ambiguous: 0, overCap: 0 }
      });
      vi.mocked(drainApplicantIntents).mockResolvedValue({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: true,
        stopReason: "points"
      });
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(applicantConfig, {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway
      });

      await fakes.applicantSheetTickHandler?.();
      vi.setSystemTime(start + 4 * 60_000);
      await fakes.applicantSheetTickHandler?.();
      expect(drainApplicantIntents).toHaveBeenCalledTimes(1);

      vi.setSystemTime(start + 5 * 60_000);
      await fakes.applicantSheetTickHandler?.();
      expect(drainApplicantIntents).toHaveBeenCalledTimes(2);
      await runtime.stop();
    } finally {
      vi.useRealTimers();
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("alerts once polls have failed for fifteen minutes, however many attempts that took", async () => {
    // Break caught: at a one-minute cadence, three failures came about six
    // minutes in, and a short Sheets outage paged the maintainer.
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-10-13T12:00:00.000Z").getTime();
      vi.setSystemTime(start);
      vi.mocked(pollApplicantSheet).mockRejectedValue(new Error("sheet_down"));
      vi.mocked(drainApplicantIntents).mockResolvedValue({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: false,
        stopReason: "empty"
      });
      const notify = vi.fn<(alert: { event: string }) => Promise<undefined>>(
        async () => undefined
      );
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(
        {
          ...applicantConfig,
          applicantWatcher: {
            ...applicantConfig.applicantWatcher,
            cadenceMs: 60_000
          }
        },
        {
          ...fakes.dependencies,
          createEvidenceGateway: applicantGateway,
          createFingerprintAlertNotifier: () => ({ notify })
        }
      );
      const tickAt = async (minutes: number) => {
        vi.setSystemTime(start + minutes * 60_000);
        await fakes.applicantSheetTickHandler?.();
      };
      const pollAlerts = () =>
        notify.mock.calls.filter(
          ([alert]) => alert.event === "applicant_poll_failed"
        );

      // Back-off from a one-minute base: attempts land at 0, 2, 6, 14 and
      // (next) 30 minutes. The alert must not wait for that 30: it is checked
      // on every tick, so the skipped tick at 15 sends it.
      await tickAt(0);
      await tickAt(2);
      await tickAt(6);
      await tickAt(14);
      expect(pollApplicantSheet).toHaveBeenCalledTimes(4);
      expect(pollAlerts()).toEqual([]);

      await tickAt(15);
      expect(pollApplicantSheet).toHaveBeenCalledTimes(4);
      expect(pollAlerts()).toEqual([
        [
          {
            event: "applicant_poll_failed",
            details: { failures: 4, failingMinutes: 15 }
          }
        ]
      ]);

      // The hourly throttle: further ticks inside the hour send no second one.
      await tickAt(16);
      await tickAt(30);
      await tickAt(74);
      expect(pollAlerts()).toHaveLength(1);
      await runtime.stop();
    } finally {
      vi.useRealTimers();
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("restarts the failure clock after a successful poll", async () => {
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-10-13T12:00:00.000Z").getTime();
      vi.setSystemTime(start);
      const ok = {
        baseline: false,
        rebaselined: false,
        created: 0,
        backlog: 0,
        invalid: 0,
        truncated: 0,
        unrecognised: 0,
        recovered: 0,
        newApplicants: [],
        applications: { recorded: 0, ambiguous: 0, overCap: 0 }
      };
      vi.mocked(pollApplicantSheet)
        .mockRejectedValueOnce(new Error("sheet_down"))
        .mockResolvedValueOnce(ok)
        .mockRejectedValue(new Error("sheet_down"));
      vi.mocked(drainApplicantIntents).mockResolvedValue({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: false,
        stopReason: "empty"
      });
      const notify = vi.fn<(alert: { event: string }) => Promise<undefined>>(
        async () => undefined
      );
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(
        {
          ...applicantConfig,
          applicantWatcher: {
            ...applicantConfig.applicantWatcher,
            cadenceMs: 60_000
          }
        },
        {
          ...fakes.dependencies,
          createEvidenceGateway: applicantGateway,
          createFingerprintAlertNotifier: () => ({ notify })
        }
      );
      const tickAt = async (minutes: number) => {
        vi.setSystemTime(start + minutes * 60_000);
        await fakes.applicantSheetTickHandler?.();
      };

      await tickAt(0); // fails
      await tickAt(2); // succeeds, so the streak ends
      await tickAt(10); // fails: the streak starts again here
      await tickAt(20); // 10 minutes into the new streak
      expect(
        notify.mock.calls.filter(
          ([alert]) => alert.event === "applicant_poll_failed"
        )
      ).toEqual([]);
      await runtime.stop();
    } finally {
      vi.useRealTimers();
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("says why a poll deferred numeric ids, and logs one error per tick (#872)", async () => {
    // Break caught: the id check turned every error into "defer", so a broken
    // Warcraft Logs client looked the same as a check left for the next poll.
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    try {
      const decisions: unknown[] = [];
      vi.mocked(pollApplicantSheet).mockImplementation(async (input) => {
        for (const id of [1, 2, 3, 4, 5, 6])
          decisions.push(
            await input.isSuppressed?.(`warcraftlogs_id:${id}`, new Date())
          );
        return {
          baseline: false,
          rebaselined: false,
          created: 0,
          backlog: 0,
          invalid: 0,
          truncated: 0,
          unrecognised: 0,
          recovered: 0,
          newApplicants: [],
          applications: { recorded: 0, ambiguous: 0, overCap: 0 }
        };
      });
      vi.mocked(drainApplicantIntents).mockImplementation(async (input) => {
        const error = new TypeError("private-value");
        input.onDeferralError?.("raiderio_failed", error);
        input.onDeferralError?.("raiderio_failed", error);
        return {
          admitted: 0,
          suppressed: 0,
          deferred: 2,
          deferredReasons: { ...noDrainDeferrals, raiderio_failed: 2 },
          pointsBlocked: false,
          stopReason: "per_tick"
        };
      });
      const gateway = applicantGateway();
      vi.mocked(gateway.getRateLimit).mockResolvedValue({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 0,
        pointsResetInSeconds: 600
      });
      vi.mocked(gateway.resolveCharacterById)
        .mockResolvedValueOnce({ kind: "limitation", code: "unavailable" })
        .mockRejectedValue(new RangeError("private-value"));
      const fakes = runtimeFakes();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const runtime = await createWorkerRuntime(
        applicantConfig,
        { ...fakes.dependencies, createEvidenceGateway: () => gateway },
        logger
      );

      await fakes.applicantSheetTickHandler?.();

      expect(decisions).toEqual(Array(6).fill("defer"));
      expect(
        applicantRecords(logger).find(
          (record) => record.event === "applicant_sheet_poll"
        )?.deferredReasons
      ).toEqual({
        ...noPollDeferrals,
        identity_unavailable: 1,
        error: 3,
        check_limit: 2
      });
      const deferrals = () =>
        written(logger)
          .map(({ record }) => record)
          .filter((record) => record.event === "applicant_intent_deferred");
      expect(deferrals()).toEqual([
        {
          event: "applicant_intent_deferred",
          stage: "poll",
          reason: "error",
          errorName: "RangeError",
          errorCode: null
        },
        {
          event: "applicant_intent_deferred",
          stage: "drain",
          reason: "raiderio_failed",
          errorName: "TypeError",
          errorCode: null
        }
      ]);
      expect(JSON.stringify(written(logger))).not.toContain("private-value");

      // Once per tick, not once per process: the drain runs again here.
      await fakes.applicantSheetTickHandler?.();
      expect(
        deferrals().filter((record) => record.stage === "drain")
      ).toHaveLength(2);
      await runtime.stop();
    } finally {
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("defers a numeric Warcraft Logs id on a low allowance and pauses the drain for five minutes", async () => {
    // Break caught: the poll's own id check set no block, so each minute's
    // poll probed the allowance again and the drain ran straight after it.
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-10-13T12:00:00.000Z").getTime();
      vi.setSystemTime(start);
      const decisions: unknown[] = [];
      vi.mocked(pollApplicantSheet).mockImplementation(async (input) => {
        decisions.push(
          await input.isSuppressed?.("warcraftlogs_id:42", new Date())
        );
        return {
          baseline: false,
          rebaselined: false,
          created: 0,
          backlog: 0,
          invalid: 0,
          truncated: 0,
          unrecognised: 0,
          recovered: 0,
          newApplicants: [],
          applications: { recorded: 0, ambiguous: 0, overCap: 0 }
        };
      });
      vi.mocked(drainApplicantIntents).mockResolvedValue({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: false,
        stopReason: "empty"
      });
      const gateway = applicantGateway();
      vi.mocked(gateway.getRateLimit).mockResolvedValue({
        kind: "rate_limit",
        limitPerHour: 3_600,
        pointsSpentThisHour: 3_000,
        pointsResetInSeconds: 600
      });
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(applicantConfig, {
        ...fakes.dependencies,
        createEvidenceGateway: () => gateway
      });

      await fakes.applicantSheetTickHandler?.();
      expect(decisions).toEqual(["defer"]);
      expect(gateway.getRateLimit).toHaveBeenCalledTimes(1);
      expect(gateway.resolveCharacterById).not.toHaveBeenCalled();
      expect(drainApplicantIntents).not.toHaveBeenCalled();

      // Inside the block: the id check defers without another probe, and
      // the drain stays paused.
      vi.setSystemTime(start + 60_000);
      await fakes.applicantSheetTickHandler?.();
      expect(decisions).toEqual(["defer", "defer"]);
      expect(gateway.getRateLimit).toHaveBeenCalledTimes(1);
      expect(drainApplicantIntents).not.toHaveBeenCalled();

      // The block has lapsed, so the poll probes again; the allowance is
      // still low, so it blocks again and the drain stays paused.
      vi.setSystemTime(start + 5 * 60_000);
      await fakes.applicantSheetTickHandler?.();
      expect(gateway.getRateLimit).toHaveBeenCalledTimes(2);
      expect(drainApplicantIntents).not.toHaveBeenCalled();
      await runtime.stop();
    } finally {
      vi.useRealTimers();
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("registers no applicant tick while the watcher is disabled", async () => {
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.applicantSheetTickHandler).toBeUndefined();
    await runtime.stop();
  });

  it("stamps a poll with the time it started, not the time its read finished", async () => {
    // Break caught: stamping after the read made every next tick look early.
    vi.mocked(pollApplicantSheet).mockReset();
    vi.mocked(drainApplicantIntents).mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const startedAt = new Date("2026-10-13T12:00:00.000Z");
      vi.setSystemTime(startedAt);
      let stamped: Date | undefined;
      vi.mocked(pollApplicantSheet).mockImplementationOnce(async (input) => {
        vi.setSystemTime(new Date(startedAt.getTime() + 5_000));
        stamped = input.now?.();
        return {
          baseline: false,
          rebaselined: false,
          created: 0,
          backlog: 0,
          invalid: 0,
          truncated: 0,
          unrecognised: 0,
          recovered: 0,
          newApplicants: [],
          applications: { recorded: 0, ambiguous: 0, overCap: 0 }
        };
      });
      vi.mocked(drainApplicantIntents).mockResolvedValueOnce({
        admitted: 0,
        suppressed: 0,
        deferred: 0,
        deferredReasons: noDrainDeferrals,
        pointsBlocked: false,
        stopReason: "empty"
      });
      const fakes = runtimeFakes();
      const runtime = await createWorkerRuntime(applicantConfig, {
        ...fakes.dependencies,
        createEvidenceGateway: applicantGateway
      });

      await fakes.applicantSheetTickHandler?.();

      expect(stamped).toEqual(startedAt);
      await runtime.stop();
    } finally {
      vi.useRealTimers();
      vi.mocked(pollApplicantSheet).mockReset();
      vi.mocked(drainApplicantIntents).mockReset();
    }
  });

  it("completes an abandoned run from its staged scan, and says so in counts alone", async () => {
    // The whole point of #312: the stage is the finished history scan, which
    // is most of what the run cost. It is also the first thing recovery reads
    // a character key for, so the record it writes is worth pinning -- counts
    // only, never the key.
    const fakes = runtimeFakes();
    fakes.activeEvidenceRuns.push({
      runId: "00000000-0000-4000-8000-000000000044",
      key: {
        region: "eu" as const,
        realm: "silvermoon",
        name: "private-value"
      },
      queueJobId: "00000000-0000-4000-8000-000000000045",
      startedAt: new Date(Date.now() - 20 * 60_000),
      createdAt: new Date(Date.now() - 21 * 60_000)
    });
    fakes.settledEvidenceJobs.push("00000000-0000-4000-8000-000000000045");
    fakes.stagedCollection.mockResolvedValue({
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      retryAfterAt: null,
      kills: [],
      wipes: [],
      tierBests: [],
      completedAt: new Date(Date.now() - 19 * 60_000).toISOString(),
      troubledRaidIds: { parses: [], tierBests: [] }
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runtime = await createWorkerRuntime(
      config,
      fakes.dependencies,
      logger
    );

    await fakes.evidenceResumeHandler?.();

    expect(logger.info).toHaveBeenCalledWith({
      event: "evidence_resume_sweep",
      resumed: 0,
      released: 0,
      republished: 1,
      republishFailed: 0,
      cancelledRunCosts: 0,
      durationMs: expect.any(Number)
    });
    expect(fakes.releaseAbandoned).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(
      "private-value"
    );
    await runtime.stop();
  });

  it("frees a character orphaned at reservation within minutes", async () => {
    // Nothing ever touched this run, so the long backstop buys nothing and
    // would hide the character for most of a working day.
    const fakes = runtimeFakes();
    fakes.activeEvidenceRuns.push(
      {
        runId: "00000000-0000-4000-8000-000000000033",
        key: { region: "eu" as const, realm: "silvermoon", name: "adeline" },
        queueJobId: null,
        startedAt: null,
        createdAt: new Date(Date.now() - 60_000)
      },
      {
        runId: "00000000-0000-4000-8000-000000000034",
        key: { region: "eu" as const, realm: "silvermoon", name: "adeline" },
        queueJobId: null,
        startedAt: null,
        createdAt: new Date(Date.now() - 30 * 60_000)
      }
    );
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await fakes.evidenceResumeHandler?.();

    expect(fakes.releaseAbandoned).toHaveBeenCalledWith([
      "00000000-0000-4000-8000-000000000034"
    ]);
    await runtime.stop();
  });

  it("holds a claimed run whose job id was never recorded to the long backstop", async () => {
    // `markEnqueued` requires status `queued`, so a worker claiming before the
    // enqueuing process writes the id leaves a running run with no job id. The
    // orphan cutoff must not reach it: the claim guard would stop the next
    // claim, but the attempt already collecting would lose its whole scan.
    const fakes = runtimeFakes();
    fakes.activeEvidenceRuns.push(
      {
        runId: "00000000-0000-4000-8000-000000000035",
        key: { region: "eu" as const, realm: "silvermoon", name: "adeline" },
        queueJobId: null,
        startedAt: new Date(Date.now() - 40 * 60_000),
        createdAt: new Date(Date.now() - 41 * 60_000)
      },
      {
        runId: "00000000-0000-4000-8000-000000000036",
        key: { region: "eu" as const, realm: "silvermoon", name: "adeline" },
        queueJobId: null,
        startedAt: new Date(Date.now() - 9 * 60 * 60_000),
        createdAt: new Date(Date.now() - 9 * 60 * 60_000)
      }
    );
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await fakes.evidenceResumeHandler?.();

    expect(fakes.releaseAbandoned).toHaveBeenCalledWith([
      "00000000-0000-4000-8000-000000000036"
    ]);
    await runtime.stop();
  });

  it("enqueues nothing when no character is waiting", async () => {
    const fakes = runtimeFakes();
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await fakes.evidenceResumeHandler?.();

    expect(fakes.evidenceReserve).not.toHaveBeenCalled();
    expect(fakes.evidenceMarkEnqueued).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("recovers reservations left pending before registering workers", async () => {
    // Break caught: a web-process crash before enqueue could strand a charged queued run.
    const fakes = runtimeFakes();
    fakes.pendingDispatches.push({
      runId: "00000000-0000-4000-8000-000000000011",
      key: { region: "eu", realm: "silvermoon", name: "pending" }
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    // A recovered job gets a fresh enqueuedAt (not the original, since there
    // is none stored) so it measures its new wait rather than a stale one.
    expect(fakes.enqueued).toEqual([
      expect.objectContaining({
        ...fakes.pendingDispatches[0],
        enqueuedAt: expect.any(String)
      })
    ]);
    expect(fakes.recoveredDispatches).toEqual([
      "00000000-0000-4000-8000-000000000011"
    ]);
    await runtime.stop();
  });

  it("registers the private admission worker and re-enqueues only admitted discovery runs", async () => {
    // Break caught: waiting fingerprint sweeps could consume discovery delivery attempts before budget admission.
    const fakes = runtimeFakes();
    const waitingRunId = "00000000-0000-4000-8000-000000000012";
    const key = { region: "eu" as const, realm: "silvermoon", name: "waiting" };
    fakes.waitingFingerprintRuns.push(waitingRunId);
    fakes.admittedFingerprintRuns.add(waitingRunId);
    const existingRun = {
      id: waitingRunId,
      rootKey: key,
      rootCharacterId: null,
      queueJobId: null,
      status: "queued" as const,
      callerClass: "anonymous" as const,
      attempt: 0,
      nextRetryAt: null,
      errorCode: null,
      createdAt: new Date(),
      startedAt: null,
      completedAt: null,
      snapshotId: null
    };
    fakes.repositories.runs = {
      async find(runId: string) {
        return runId === waitingRunId ? existingRun : null;
      }
    } as Repositories["runs"];

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.fingerprintAdmissions).toEqual([waitingRunId]);
    expect(fakes.admissionHandler).toBeTypeOf("function");
    await fakes.admissionHandler?.(waitingRunId);
    expect(fakes.enqueued).toEqual([
      { runId: waitingRunId, key, enqueuedAt: expect.any(String) }
    ]);
    expect(fakes.handler.execute).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("dispatches a waiting run that admission settles as not due", async () => {
    // Break caught: a run deferred for budget went back to `queued` with its
    // job id kept, so when another run swept the root while it waited and
    // admission settled it as not due, nothing dispatched it. Pending-dispatch
    // recovery skips a run that has a job id, so it stayed `queued` with no
    // snapshot for good.
    const fakes = runtimeFakes();
    const waitingRunId = "00000000-0000-4000-8000-000000000014";
    const key = { region: "eu" as const, realm: "silvermoon", name: "notdue" };
    fakes.repositories.fingerprintSweeps.admitWaiting = async () => ({
      kind: "not_due" as const
    });
    // The live chain is another run's: this run must go out as an ordinary
    // job, whose not-due handling then completes it against that snapshot.
    fakes.setResumeState({
      resumeAfter: "eu/silvermoon/tail",
      snapshotId: "00000000-0000-4000-8000-000000000099",
      runId: "00000000-0000-4000-8000-000000000098",
      limitationCode: null
    });
    fakes.repositories.runs = {
      async find(runId: string) {
        return runId === waitingRunId
          ? {
              id: waitingRunId,
              rootKey: key,
              rootCharacterId: null,
              queueJobId: "00000000-0000-4000-8000-000000000097",
              status: "queued" as const,
              callerClass: "anonymous" as const,
              attempt: 0,
              nextRetryAt: null,
              errorCode: null,
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
              snapshotId: null
            }
          : null;
      }
    } as Repositories["runs"];

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await fakes.admissionHandler?.(waitingRunId);
    expect(fakes.enqueued).toEqual([
      { runId: waitingRunId, key, enqueuedAt: expect.any(String) }
    ]);
    await runtime.stop();
  });

  it("keeps a budget-blocked fingerprint run out of discovery work", async () => {
    // Break caught: a waiting admission could be redispatched into a discovery worker before capacity exists.
    const fakes = runtimeFakes();
    const waitingRunId = "00000000-0000-4000-8000-000000000013";
    fakes.waitingFingerprintRuns.push(waitingRunId);

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    await expect(fakes.admissionHandler?.(waitingRunId)).rejects.toMatchObject({
      retryable: true
    });
    expect(fakes.enqueued).toEqual([]);
    expect(fakes.handler.execute).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("recovers an admitted fingerprint run that was not durably dispatched", async () => {
    // Break caught: a process failure between admission and enqueue could strand a reserved sweep forever.
    const fakes = runtimeFakes();
    const runId = "00000000-0000-4000-8000-000000000014";
    const key = {
      region: "eu" as const,
      realm: "silvermoon",
      name: "admitted"
    };
    fakes.admittedUndispatchedFingerprintRuns.push(runId);
    fakes.repositories.runs = {
      async find(id: string) {
        return id === runId
          ? {
              id: runId,
              rootKey: key,
              rootCharacterId: null,
              queueJobId: null,
              status: "queued" as const,
              callerClass: "anonymous" as const,
              attempt: 0,
              nextRetryAt: null,
              errorCode: null,
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
              snapshotId: null
            }
          : null;
      }
    } as Repositories["runs"];

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.enqueued).toEqual([
      { runId, key, enqueuedAt: expect.any(String) }
    ]);
    expect(fakes.dispatchedFingerprintRuns).toEqual([runId]);
    await runtime.stop();
  });

  it("dispatches a run with a stored cursor as a continuation", async () => {
    // Break caught: a resumed sweep could re-dispatch as an ordinary job,
    // sending the handler down the fresh-start path instead of resuming from
    // its stored cursor.
    const fakes = runtimeFakes();
    const runId = "00000000-0000-4000-8000-000000000015";
    const key = {
      region: "eu" as const,
      realm: "draenor",
      name: "valadares"
    };
    fakes.admittedUndispatchedFingerprintRuns.push(runId);
    fakes.repositories.runs = {
      async find(id: string) {
        return id === runId
          ? {
              id: runId,
              rootKey: key,
              rootCharacterId: null,
              queueJobId: null,
              status: "queued" as const,
              callerClass: "anonymous" as const,
              attempt: 0,
              nextRetryAt: null,
              errorCode: null,
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
              snapshotId: null
            }
          : null;
      }
    } as Repositories["runs"];
    fakes.setResumeState({
      resumeAfter: JSON.stringify(["eu", "draenor", "valadares"]),
      snapshotId: "snapshot-1",
      runId,
      limitationCode: null
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.enqueued).toEqual([
      expect.objectContaining({ runId, continuation: true })
    ]);
    await runtime.stop();
  });

  it("dispatches a run with no cursor as an ordinary job", async () => {
    // Break caught: every admitted dispatch could be marked as a continuation
    // regardless of whether a cursor exists, sending fresh sweeps down the
    // resume path they have no state for.
    const fakes = runtimeFakes();
    const runId = "00000000-0000-4000-8000-000000000016";
    const key = {
      region: "eu" as const,
      realm: "silvermoon",
      name: "fresh"
    };
    fakes.admittedUndispatchedFingerprintRuns.push(runId);
    fakes.repositories.runs = {
      async find(id: string) {
        return id === runId
          ? {
              id: runId,
              rootKey: key,
              rootCharacterId: null,
              queueJobId: null,
              status: "queued" as const,
              callerClass: "anonymous" as const,
              attempt: 0,
              nextRetryAt: null,
              errorCode: null,
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
              snapshotId: null
            }
          : null;
      }
    } as Repositories["runs"];
    fakes.setResumeState(null);

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.enqueued[0]).not.toHaveProperty("continuation");
    await runtime.stop();
  });

  it("dispatches a run that does not own the cursor as an ordinary job", async () => {
    // Break caught: the dispatcher asked whether the ROOT had a cursor, never
    // whether this RUN owned it. A fresh refresh for a root with a live chain
    // went out as a continuation: it skipped Raider.IO discovery entirely,
    // amended another run's snapshot, and never completed itself, so the
    // visitor's refresh hung forever.
    const fakes = runtimeFakes();
    const runId = "00000000-0000-4000-8000-000000000018";
    const key = {
      region: "eu" as const,
      realm: "draenor",
      name: "refreshed"
    };
    fakes.admittedUndispatchedFingerprintRuns.push(runId);
    fakes.repositories.runs = {
      async find(id: string) {
        return id === runId
          ? {
              id: runId,
              rootKey: key,
              rootCharacterId: null,
              queueJobId: null,
              status: "queued" as const,
              callerClass: "anonymous" as const,
              attempt: 0,
              nextRetryAt: null,
              errorCode: null,
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
              snapshotId: null
            }
          : null;
      }
    } as Repositories["runs"];
    // The cursor belongs to an earlier run of the same root.
    fakes.setResumeState({
      resumeAfter: JSON.stringify(["eu", "draenor", "valadares"]),
      snapshotId: "snapshot-1",
      runId: "00000000-0000-4000-8000-000000000019",
      limitationCode: null
    });

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.enqueued).toEqual([
      { runId, key, enqueuedAt: expect.any(String) }
    ]);
    await runtime.stop();
  });

  it("threads the job payload through to the discovery handler", async () => {
    // Break caught: the worker could stop passing the job payload to the
    // handler, leaving a resumed handler with no cursor to resume from even
    // though the queue dispatched it as a continuation.
    const fakes = runtimeFakes();

    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    const payload = {
      runId: "00000000-0000-4000-8000-000000000017",
      key: { region: "eu" as const, realm: "draenor", name: "valadares" },
      enqueuedAt: "2026-09-13T12:00:00.000Z",
      continuation: true as const
    };
    const context = {
      attempt: 1,
      maxAttempts: 5,
      signal: new AbortController().signal
    };

    await fakes.workHandler?.(payload, context);

    expect(fakes.handler.execute).toHaveBeenCalledWith(
      payload.runId,
      {
        ...context,
        correlationId: undefined,
        enqueuedAt: payload.enqueuedAt,
        usage: expect.any(Function)
      },
      payload
    );
    await runtime.stop();
  });

  it("recovers every waiting fingerprint admission before readiness", async () => {
    // Break caught: a fixed recovery batch could strand the 101st durable admission after a restart.
    const fakes = runtimeFakes();
    fakes.waitingFingerprintRuns.push(
      ...Array.from(
        { length: 101 },
        (_unused, index) =>
          `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`
      )
    );

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.fingerprintAdmissions).toEqual(fakes.waitingFingerprintRuns);
    await runtime.stop();
  });

  it("queues every stranded sweep chain before readiness", async () => {
    // Break caught: a process that died between a failed continuation's
    // release and its re-admission left a cursor nothing would ever resume.
    const fakes = runtimeFakes();
    const stranded = Array.from(
      { length: 101 },
      (_unused, index) =>
        `00000000-0000-4000-8000-${String(index + 300).padStart(12, "0")}`
    );
    fakes.strandedContinuationRuns.push(...stranded);

    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    expect(fakes.fingerprintAdmissions).toEqual(stranded);
    await runtime.stop();
  });

  it("drops readiness before gracefully draining and closing PostgreSQL", async () => {
    // Break caught: shutdown could close storage under an in-flight job.
    const fakes = runtimeFakes();
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const stop = vi.fn(async () => {
      await drain;
    });
    fakes.queue.stop = stop;
    const runtime = await createWorkerRuntime(config, fakes.dependencies);

    const stopping = runtime.stop();
    await expect(runtime.health()).resolves.toEqual({
      live: true,
      ready: false
    });
    expect(stop).toHaveBeenCalledWith({
      graceful: true,
      timeoutMs: 12_345,
      abortGraceMs: 5_000
    });
    expect(fakes.ended).toBe(false);
    releaseDrain();
    await stopping;
    expect(fakes.ended).toBe(true);
  });

  it("propagates a queue settlement timeout without awaiting a blocked pool close", async () => {
    // Break caught: runtime could reintroduce an unbounded wait after queue timeout.
    const fakes = runtimeFakes();
    const stopError = new DiscoveryQueueStopTimeoutError();
    fakes.queue.stop = async () => {
      throw stopError;
    };
    let releasePool!: () => void;
    const blockedPool = new Promise<void>((resolve) => {
      releasePool = resolve;
    });
    fakes.dependencies.createPool = () => ({
      async query() {
        return { rows: [{ "?column?": 1 }] };
      },
      async end() {
        await blockedPool;
      }
    });
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    const stopping = runtime.stop();

    try {
      const result = await Promise.race([
        stopping.then(
          () => ({ kind: "resolved" as const }),
          (error: unknown) => ({ kind: "rejected" as const, error })
        ),
        new Promise<{ kind: "pending" }>((resolve) =>
          setTimeout(() => resolve({ kind: "pending" }), 50)
        )
      ]);
      expect(result).toEqual({ kind: "rejected", error: stopError });
    } finally {
      releasePool();
      await stopping.catch(() => undefined);
    }
  });

  it("fails after the bounded startup attempt count", async () => {
    // Break caught: startup could retry forever and stay deceptively live.
    const fakes = runtimeFakes();
    fakes.dependencies.createPool = () => ({
      async query() {
        throw new Error("database_starting");
      },
      async end() {}
    });

    await expect(
      createWorkerRuntime(config, fakes.dependencies)
    ).rejects.toThrow("database_starting");
    expect(fakes.sleeps).toEqual([10, 20]);
  });

  it("closes queue and database resources when initialization fails", async () => {
    // Break caught: a failed work registration could leak pg-boss and PostgreSQL pools.
    const fakes = runtimeFakes();
    const stop = vi.fn(async () => {});
    fakes.queue.stop = stop;
    fakes.queue.work = async () => {
      throw new Error("work_registration_failed");
    };

    await expect(
      createWorkerRuntime(config, fakes.dependencies)
    ).rejects.toThrow("work_registration_failed");

    expect(stop).toHaveBeenCalledWith({
      graceful: false,
      timeoutMs: 12_345
    });
    expect(fakes.ended).toBe(true);
  });
});

describe("createRaiderIoGateway", () => {
  function jsonFetchMock() {
    return vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ name: "Sentinel" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
  }

  it("keeps the configured access key off the worker's unofficial requests", async () => {
    // Break caught: forwarding the worker's configured key onto character-page
    // endpoints makes Raider.IO reject otherwise valid discovery requests.
    const fetchMock = jsonFetchMock();
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const gateway = createRaiderIoGateway({
        ...config,
        raiderIoAccessKey: "server-key"
      });
      await gateway
        .getCharacter({ region: "eu", realm: "silvermoon", name: "sentinel" })
        .catch(() => undefined);

      const url = new URL((fetchMock.mock.calls[0]![0] as URL).toString());
      expect(url.pathname).toBe("/api/characters/eu/silvermoon/sentinel");
      expect(url.searchParams.has("access_key")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("sends no access_key parameter when no key is configured", async () => {
    // Break caught: an unset key could be attached as an empty parameter,
    // breaking anonymous access for local dev and contributors without a key.
    const fetchMock = jsonFetchMock();
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const gateway = createRaiderIoGateway(config);
      await gateway
        .getCharacter({ region: "eu", realm: "silvermoon", name: "sentinel" })
        .catch(() => undefined);

      const url = new URL((fetchMock.mock.calls[0]![0] as URL).toString());
      expect(url.searchParams.has("access_key")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("Warcraft Logs base URL", () => {
  // Answers the token request, so the client goes on to its GraphQL request.
  function recordingFetch() {
    const urls: URL[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url);
      return url.pathname === "/oauth/token"
        ? Response.json({ access_token: "token", expires_in: 3600 })
        : Response.json({ data: {} });
    });
    return { urls, fetchMock };
  }

  async function requestedOrigins(
    gateway: Pick<WarcraftLogsGateway, "getRateLimit">,
    urls: URL[]
  ): Promise<string[]> {
    await gateway.getRateLimit().catch(() => undefined);
    expect(urls.map((url) => url.pathname)).toEqual([
      "/oauth/token",
      "/api/v2/client"
    ]);
    return urls.map((url) => url.origin);
  }

  it("sends the shared client's token and GraphQL requests to the configured origin", async () => {
    // Break caught: the worker built its shared client without a base URL, so
    // e2e evidence runs sent the inert e2e credentials to live Warcraft Logs.
    const { urls, fetchMock } = recordingFetch();
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const gateway = createEvidenceGateway({
        ...config,
        warcraftLogsBaseUrl: "http://127.0.0.1:43102"
      });

      expect(await requestedOrigins(gateway, urls)).toEqual([
        "http://127.0.0.1:43102",
        "http://127.0.0.1:43102"
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the shared client on warcraftlogs.com when no base URL is set", async () => {
    // Break caught: a default that moved production off Warcraft Logs' host.
    const { urls, fetchMock } = recordingFetch();
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const gateway = createEvidenceGateway(config);

      expect(await requestedOrigins(gateway, urls)).toEqual([
        "https://www.warcraftlogs.com",
        "https://www.warcraftlogs.com"
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("sends a visitor-credential run's requests to the configured origin", async () => {
    // Break caught: the per-run client built from a visitor's own key had no
    // base URL, so under e2e that key would have gone to live Warcraft Logs.
    const fakes = runtimeFakes();
    let evidenceOptions: ApplicantEvidenceJobHandlerOptions | undefined;
    Object.assign(fakes.dependencies, {
      createEvidenceHandler(options: ApplicantEvidenceJobHandlerOptions) {
        evidenceOptions = options;
        return fakes.evidenceHandler;
      }
    });
    const runtime = await createWorkerRuntime(
      { ...config, warcraftLogsBaseUrl: "http://127.0.0.1:43102" },
      fakes.dependencies
    );
    const { urls, fetchMock } = recordingFetch();
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
    try {
      const gateway = evidenceOptions!.createWarcraftLogsGateway!({
        clientId: "visitor-id",
        clientSecret: "visitor-secret"
      });

      expect(await requestedOrigins(gateway, urls)).toEqual([
        "http://127.0.0.1:43102",
        "http://127.0.0.1:43102"
      ]);
    } finally {
      vi.restoreAllMocks();
      await runtime.stop();
    }
  });
});

it("starts and drains configured account mail delivery alongside evidence work", async () => {
  const fake = runtimeFakes();
  const stopMail = vi.fn(async () => {
    expect(fake.ended).toBe(false);
  });
  const startAccountMailWorker = vi.fn(() => ({ stop: stopMail }));
  const accountMail = {
    resendApiKey: "secret",
    accountEmailFrom: "accounts@example.com",
    accountCredentialEncryptionKey: Buffer.alloc(32, 7)
  };
  const runtime = await createWorkerRuntime(
    { ...config, accountMail },
    { ...fake.dependencies, startAccountMailWorker }
  );
  expect(startAccountMailWorker).toHaveBeenCalledWith(
    fake.repositories.accountMail,
    accountMail,
    undefined
  );
  expect(await runtime.health()).toEqual({ live: true, ready: true });
  await runtime.stop();
  expect(stopMail).toHaveBeenCalledOnce();
});

it.each(["claim", "ack"] as const)(
  "bounds shutdown with a stalled mail %s and starts evidence shutdown promptly",
  async (stage) => {
    vi.useFakeTimers();
    const fake = runtimeFakes();
    const blocked = new Promise<never>(() => undefined);
    fake.repositories.accountMail = {
      issue: vi.fn(),
      claimDue: vi.fn(async () =>
        stage === "claim"
          ? blocked
          : {
              id: "mail",
              idempotencyKey: "mail",
              encryptedMessage: encryptAccountMail("{}", Buffer.alloc(32, 7)),
              attempt: 1,
              expiresAt: new Date(Date.now() + 60000)
            }
      ),
      markSent: vi.fn(() => blocked)
    };
    vi.stubGlobal("fetch", async () => new Response("", { status: 200 }));
    const queueStop = vi.spyOn(fake.queue, "stop");
    const runtime = await createWorkerRuntime(
      {
        ...config,
        workerDrainTimeoutMs: 100,
        accountMail: {
          resendApiKey: "key",
          accountEmailFrom: "a@example.com",
          accountCredentialEncryptionKey: Buffer.alloc(32, 7)
        }
      },
      fake.dependencies
    );
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(
        stage === "claim"
          ? fake.repositories.accountMail.claimDue
          : fake.repositories.accountMail.markSent
      ).toHaveBeenCalled();
      let result: unknown;
      const stopping = runtime.stop().catch((error) => {
        result = error;
      });
      expect(queueStop).toHaveBeenCalledOnce();
      expect(fake.ended).toBe(false);
      await vi.advanceTimersByTimeAsync(101);
      await stopping;
      expect(result).toMatchObject({ message: "account_mail_stop_timed_out" });
      expect(fake.ended).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }
);

it("fingerprint reader joins and repairs existing active background work", async () => {
  const fakes = runtimeFakes();
  let handlerOptions: DiscoveryJobHandlerOptions | undefined;
  fakes.dependencies.createHandler = (options) => {
    handlerOptions = options;
    return fakes.handler;
  };
  const run = {
    id: "joined",
    origin: "refresh",
    status: "queued",
    lightRefresh: true,
    queueJobId: "waiting-job" as string | null
  };
  fakes.evidenceReserve.mockImplementation(async () => ({
    kind: "active",
    run,
    active: run
  }));
  const promote = vi.spyOn(fakes.queue, "promoteCharacterEvidence");
  const runtime = await createWorkerRuntime(config, fakes.dependencies);
  try {
    const root = { region: "eu", realm: "draenor", name: "root" } as const;
    await handlerOptions!.enqueueFullEvidence!(
      { ...root, name: "member" },
      root
    );
    expect(promote).toHaveBeenCalledWith("waiting-job", 20);
    expect(fakes.evidenceEnqueues).toEqual([]);
    run.queueJobId = null;
    await handlerOptions!.enqueueFullEvidence!(
      { ...root, name: "member" },
      root
    );
    expect(fakes.evidenceEnqueues).toEqual([
      {
        runId: "joined",
        meta: expect.objectContaining({ priority: 20, mode: "light" })
      }
    ]);
  } finally {
    await runtime.stop();
  }
});

it.each([true, false])(
  "fingerprint admission reuses fresh evidence while promoting or repairing active work (queued job: %s)",
  async (hasQueueJob) => {
    const fakes = runtimeFakes();
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.dependencies.createHandler = (options) => {
      handlerOptions = options;
      return fakes.handler;
    };
    const completedRun = {
      id: "published",
      mode: "full",
      status: "complete",
      lightRefresh: false,
      completedAt: new Date()
    };
    const activeRun = {
      id: "active",
      origin: "refresh",
      mode: "full",
      status: "queued",
      lightRefresh: false,
      queueJobId: hasQueueJob ? "waiting-job" : null
    };
    fakes.evidenceReserve.mockResolvedValue({
      kind: "fresh",
      run: completedRun,
      completed: { run: completedRun },
      active: activeRun
    } as never);
    const promote = vi.spyOn(fakes.queue, "promoteCharacterEvidence");
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    try {
      const root = { region: "eu", realm: "draenor", name: "root" } as const;
      await handlerOptions!.enqueueFullEvidence!(
        { ...root, name: "member" },
        root
      );

      expect(fakes.evidenceReserve).toHaveBeenCalledOnce();
      if (hasQueueJob) {
        expect(promote).toHaveBeenCalledWith("waiting-job", 20);
        expect(fakes.evidenceEnqueues).toEqual([]);
        expect(fakes.evidenceMarkEnqueued).not.toHaveBeenCalled();
      } else {
        expect(promote).not.toHaveBeenCalled();
        expect(fakes.evidenceEnqueues).toEqual([
          {
            runId: "active",
            meta: expect.objectContaining({ priority: 20, mode: "full" })
          }
        ]);
        expect(fakes.evidenceMarkEnqueued).toHaveBeenCalledWith(
          "active",
          "active"
        );
      }
    } finally {
      await runtime.stop();
    }
  }
);

it("fingerprint admission reuses only fresh complete full evidence", async () => {
  const fakes = runtimeFakes();
  let handlerOptions: DiscoveryJobHandlerOptions | undefined;
  fakes.dependencies.createHandler = (options) => {
    handlerOptions = options;
    return fakes.handler;
  };
  const publishedRun = {
    id: "published",
    mode: "full",
    status: "complete",
    lightRefresh: false,
    completedAt: new Date()
  };
  fakes.evidenceReserve.mockResolvedValue({
    kind: "fresh",
    run: publishedRun,
    completed: { run: publishedRun },
    active: null
  } as never);
  const runtime = await createWorkerRuntime(config, fakes.dependencies);
  try {
    const root = { region: "eu", realm: "draenor", name: "root" } as const;
    await handlerOptions!.enqueueFullEvidence!(
      { ...root, name: "member" },
      root
    );
    expect(fakes.evidenceReserve).toHaveBeenCalledOnce();
    const request = fakes.evidenceReserve.mock.calls[0]![0];
    expect(
      (request.at as Date).getTime() -
        (request.freshnessCutoff as Date).getTime()
    ).toBe(config.evidenceFreshnessHours * 60 * 60_000);
    expect(fakes.evidenceEnqueues).toEqual([]);
  } finally {
    await runtime.stop();
  }
});

it("fingerprint admission dispatches a complete full publication outside the freshness window", async () => {
  const fakes = runtimeFakes();
  let handlerOptions: DiscoveryJobHandlerOptions | undefined;
  fakes.dependencies.createHandler = (options) => {
    handlerOptions = options;
    return fakes.handler;
  };
  const staleRun = {
    id: "stale",
    mode: "full",
    status: "complete",
    lightRefresh: false,
    completedAt: new Date(Date.now() - 48 * 60 * 60_000)
  };
  const newRun = {
    id: "new-run",
    origin: "fingerprint_admission",
    status: "queued",
    queueJobId: null,
    mode: "full",
    lightRefresh: false
  };
  fakes.evidenceReserve.mockResolvedValue({
    kind: "reserved",
    run: newRun,
    completed: { run: staleRun },
    active: newRun
  } as never);
  const runtime = await createWorkerRuntime(config, fakes.dependencies);
  try {
    const root = { region: "eu", realm: "draenor", name: "root" } as const;
    await handlerOptions!.enqueueFullEvidence!(
      { ...root, name: "member" },
      root
    );
    expect(fakes.evidenceReserve).toHaveBeenCalledOnce();
    expect(fakes.evidenceEnqueues).toEqual([
      {
        runId: "new-run",
        meta: expect.objectContaining({ priority: 20, mode: "full" })
      }
    ]);
  } finally {
    await runtime.stop();
  }
});

it.each([
  { mode: "light", status: "complete", lightRefresh: true },
  { mode: "full", status: "partial", lightRefresh: false }
] as const)(
  "fingerprint admission forces full evidence after a fresh $mode/$status publication",
  async (publication) => {
    const fakes = runtimeFakes();
    let handlerOptions: DiscoveryJobHandlerOptions | undefined;
    fakes.dependencies.createHandler = (options) => {
      handlerOptions = options;
      return fakes.handler;
    };
    const previous = {
      id: "published",
      ...publication,
      completedAt: new Date()
    };
    const newRun = {
      id: "new-run",
      origin: "fingerprint_admission",
      status: "queued",
      queueJobId: null,
      mode: "full",
      lightRefresh: false
    };
    fakes.evidenceReserve
      .mockResolvedValueOnce({
        kind: "fresh",
        run: previous,
        completed: { run: previous },
        active: null
      } as never)
      .mockResolvedValueOnce({
        kind: "reserved",
        run: newRun,
        completed: { run: previous },
        active: newRun
      } as never);
    const runtime = await createWorkerRuntime(config, fakes.dependencies);
    try {
      const root = { region: "eu", realm: "draenor", name: "root" } as const;
      await handlerOptions!.enqueueFullEvidence!(
        { ...root, name: "member" },
        root
      );
      expect(fakes.evidenceReserve).toHaveBeenCalledTimes(2);
      expect(fakes.evidenceReserve.mock.calls[1]![0].freshnessCutoff).toEqual(
        fakes.evidenceReserve.mock.calls[1]![0].at
      );
      expect(fakes.evidenceEnqueues).toEqual([
        {
          runId: "new-run",
          meta: expect.objectContaining({ priority: 20, mode: "full" })
        }
      ]);
    } finally {
      await runtime.stop();
    }
  }
);

it("sizes the worker pool from the connection budget and keeps its checkout wait", () => {
  // Break caught: a pool sized apart from the budget, or a lost timeout that
  // leaves a job holding its slot on a checkout that never comes back.
  expect(workerPoolConfig("postgres://db", "slashwho-worker")).toEqual({
    connectionString: "postgres://db",
    application_name: "slashwho-worker",
    max: WORKER_POOL_MAX,
    connectionTimeoutMillis: 10_000
  });
});
