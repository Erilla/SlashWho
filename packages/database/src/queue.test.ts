import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const queueFakes = vi.hoisted(() => {
  const workers: Array<{
    name: string;
    options: { pollingIntervalSeconds?: number };
    handler: (jobs: Array<{ data: { runId: string } }>) => Promise<void>;
  }> = [];
  const db = {
    executeSql: vi.fn(async () => ({ rows: [] }))
  };
  return {
    createQueue: vi.fn(async () => {}),
    updateQueue: vi.fn(async () => {}),
    schedule: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    send: vi.fn<(...args: unknown[]) => Promise<string>>(async () => "job-id"),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    work: vi.fn(async (name, options, handler) => {
      workers.push({ name, options, handler });
      return `${name}-worker`;
    }),
    notifyWorker: vi.fn<(workerId: string) => void>(),
    getDb: vi.fn(() => db),
    db,
    workers,
    constructed: [] as unknown[],
    instances: [] as Array<import("node:events").EventEmitter>
  };
});

vi.mock("pg-boss", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    PgBoss: class extends EventEmitter {
      constructor(options: unknown) {
        super();
        queueFakes.constructed.push(options);
        queueFakes.instances.push(this);
      }
      start = queueFakes.start;
      stop = queueFakes.stop;
      createQueue = queueFakes.createQueue;
      updateQueue = queueFakes.updateQueue;
      schedule = queueFakes.schedule;
      send = queueFakes.send;
      work = queueFakes.work;
      notifyWorker = queueFakes.notifyWorker;
      getDb = queueFakes.getDb;
    }
  };
});

import { discoveryJobPriority } from "./discovery-priority";
import {
  applicantSheetTickQueueName,
  createDiscoveryQueue,
  DiscoveryQueueStopTimeoutError,
  collectCharacterEvidenceQueueName,
  discoverCharacterQueueName,
  DISCOVERY_CYCLES_AT_ONCE,
  fingerprintAdmissionQueueName,
  evidenceRunPriority,
  updateActiveRetryDelay
} from "./queue";

describe("pg-boss retry delay update", () => {
  it("fails safely when the active pg-boss row is not updated", async () => {
    // Break caught: a pg-boss schema/state drift could silently ignore Retry-After.
    const db = {
      async executeSql() {
        return { rows: [] };
      }
    };

    await expect(
      updateActiveRetryDelay(db, "00000000-0000-4000-8000-000000000001", 5)
    ).rejects.toThrow("retry_delay_update_failed");
  });
});

describe("fingerprint admission queue", () => {
  it("uses separate generated job ids while retaining a per-run singleton key", async () => {
    // Break caught: admission work could be duplicated or leak a discovery payload into the private queue.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    const runId = "00000000-0000-4000-8000-000000000004";
    const delivered: string[] = [];

    await queue.start();
    await queue.enqueue({
      runId,
      key: { region: "eu", realm: "silvermoon", name: "root" }
    });
    await queue.enqueueFingerprintAdmission(runId);
    await queue.workFingerprintAdmissions(async (deliveredRunId) => {
      delivered.push(deliveredRunId);
    });

    const worker = queueFakes.workers.find(
      ({ name }) => name === fingerprintAdmissionQueueName
    );
    await worker?.handler([
      {
        data: { runId },
        retryCount: 0,
        retryLimit: 4,
        signal: new AbortController().signal
      } as never
    ]);

    expect(queueFakes.createQueue).toHaveBeenCalledWith(
      fingerprintAdmissionQueueName,
      expect.any(Object)
    );
    expect(queueFakes.send).toHaveBeenCalledWith(
      fingerprintAdmissionQueueName,
      { runId },
      { singletonKey: runId }
    );
    expect(queueFakes.send).toHaveBeenCalledWith(
      discoverCharacterQueueName,
      expect.objectContaining({ runId }),
      {
        singletonKey: runId,
        priority: discoveryJobPriority({}),
        group: { id: JSON.stringify(["eu", "silvermoon", "root"]) }
      }
    );
    expect(delivered).toEqual([runId]);

    await queue.stop({ graceful: true, timeoutMs: 1 });
    await worker?.handler([
      {
        data: { runId },
        retryCount: 0,
        retryLimit: 4,
        signal: new AbortController().signal
      } as never
    ]);
    expect(delivered).toEqual([runId]);
  });
});

describe("character evidence queue", () => {
  it("gives foreground origins precedence without promoting discovery sweeps", () => {
    expect(
      [
        "dossier_initial",
        "applicant_sheet",
        "dossier_read",
        "fingerprint_admission",
        "tier_search",
        "discovery",
        "resume_sweep",
        "refresh",
        "rebuild",
        "historic_alias",
        "unknown"
      ].map((origin) => evidenceRunPriority(origin as never))
    ).toEqual([30, 30, 20, 20, 20, 10, 10, 0, 0, 0, 0]);
  });

  it("sends priority as scheduling metadata, never as job JSON", async () => {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://local/test"
    });
    await queue.start();
    await queue.enqueueCharacterEvidence("priority-run", {
      priority: 30,
      mode: "light"
    });
    expect(queueFakes.send).toHaveBeenCalledWith(
      collectCharacterEvidenceQueueName,
      { runId: "priority-run", mode: "light" },
      { singletonKey: "priority-run", priority: 30 }
    );
    await queue.stop({ graceful: false, timeoutMs: 100 });
  });

  it("delivers one singleton evidence scan per evidence run", async () => {
    // Break caught: duplicate dossier reads could fan out into concurrent WCL
    // scans for the same durable evidence run.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    const runId = "00000000-0000-4000-8000-000000000005";
    const delivered: Array<{ runId: string; attempt: number }> = [];

    await queue.start();
    await queue.enqueueCharacterEvidence(runId);
    await queue.workCharacterEvidence(async (payload, context) => {
      delivered.push({ runId: payload.runId, attempt: context.attempt });
    });

    const worker = queueFakes.workers.find(
      ({ name }) => name === collectCharacterEvidenceQueueName
    );
    await worker?.handler([
      {
        data: { runId },
        retryCount: 0,
        retryLimit: 4,
        signal: new AbortController().signal
      } as never
    ]);

    expect(queueFakes.createQueue).toHaveBeenCalledWith(
      collectCharacterEvidenceQueueName,
      expect.objectContaining({ policy: "exclusive" })
    );
    expect(queueFakes.work).toHaveBeenCalledWith(
      collectCharacterEvidenceQueueName,
      expect.objectContaining({ localConcurrency: 1 }),
      expect.any(Function)
    );
    expect(queueFakes.send).toHaveBeenCalledWith(
      collectCharacterEvidenceQueueName,
      { runId },
      { singletonKey: runId }
    );
    expect(delivered).toEqual([{ runId, attempt: 1 }]);
  });

  it.each([
    {
      attempt: "first attempt",
      startAfter: new Date("2026-12-23T12:00:00.000Z"),
      startedOn: new Date("2026-12-23T12:00:04.250Z"),
      expected: 4_250
    },
    {
      attempt: "wait of nothing",
      startAfter: new Date("2026-12-23T12:00:00.000Z"),
      startedOn: new Date("2026-12-23T12:00:00.000Z"),
      expected: 0
    },
    {
      attempt: "missing available time",
      startAfter: undefined,
      startedOn: new Date("2026-12-23T12:00:00.000Z"),
      expected: null
    },
    {
      attempt: "missing start time",
      startAfter: new Date("2026-12-23T12:00:00.000Z"),
      startedOn: null,
      expected: null
    },
    {
      attempt: "invalid time",
      startAfter: new Date("not-a-date"),
      startedOn: new Date("2026-12-23T12:00:00.000Z"),
      expected: null
    },
    {
      attempt: "start before the job was available",
      startAfter: new Date("2026-12-23T12:00:01.000Z"),
      startedOn: new Date("2026-12-23T12:00:00.000Z"),
      expected: null
    }
  ])(
    "reports an evidence attempt's slot wait: $attempt",
    async ({ startAfter, startedOn, expected }) => {
      // Break caught: a wait that could not be measured reported as zero
      // would read as an idle worker (#889).
      const queue = createDiscoveryQueue({
        connectionString: "postgres://worker:secret@database/slashwho"
      });
      const waits: unknown[] = [];
      await queue.start();
      await queue.workCharacterEvidence(async (_payload, context) => {
        waits.push(context.slotWaitMs);
      });

      await queueFakes.workers.at(-1)!.handler([
        {
          data: { runId: "00000000-0000-4000-8000-000000000001" },
          retryCount: 0,
          retryLimit: 4,
          startAfter,
          startedOn,
          signal: new AbortController().signal
        } as never
      ]);

      expect(waits).toEqual([expected]);
    }
  );

  it("collects evidence one run at a time", async () => {
    // Break caught: #291. Three runs started within a second of each other on
    // 2026-09-18, each sampled a near-full allowance before any of them had
    // spent anything, and all three were admitted. The #283 admission check
    // reads the budget then acts on it, which only holds while runs are
    // serial. It also makes `pointsSpentByRun` attributable: overlapping runs
    // put each other's spend in every delta, which is how twelve deltas summed
    // to 33,000 against an 18,000 allowance.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });

    await queue.start();
    await queue.workCharacterEvidence(async () => {});

    expect(queueFakes.work).toHaveBeenCalledWith(
      collectCharacterEvidenceQueueName,
      expect.objectContaining({ localConcurrency: 1 }),
      expect.any(Function)
    );
  });

  it("reports the evidence jobs no worker will run again", async () => {
    // Break caught: a run abandoned in `running` is only recoverable if
    // something can tell a job still in flight from one the queue has
    // finished with -- including one archived out of the job table.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    const runnable = "00000000-0000-4000-8000-000000000010";
    const settled = "00000000-0000-4000-8000-000000000011";
    const archived = "00000000-0000-4000-8000-000000000012";
    await queue.start();
    queueFakes.db.executeSql.mockResolvedValueOnce({
      rows: [{ id: runnable }]
    } as never);
    const result = await queue.settledEvidenceJobIds([
      runnable,
      settled,
      archived
    ]);

    expect(result).toEqual([settled, archived]);
    const [sql, params] = queueFakes.db.executeSql.mock.lastCall as unknown as [
      string,
      unknown[]
    ];
    expect(sql).toContain("state < 'completed'");
    expect(params).toEqual([
      collectCharacterEvidenceQueueName,
      [runnable, settled, archived]
    ]);
  });

  it("asks the database nothing when no run has a job id", async () => {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });

    await queue.start();
    queueFakes.db.executeSql.mockClear();
    const result = await queue.settledEvidenceJobIds([]);

    expect(result).toEqual([]);
    expect(queueFakes.db.executeSql).not.toHaveBeenCalled();
  });

  it("treats a job id that is not a uuid as still runnable", async () => {
    // A malformed id would fail the uuid cast and take the whole sweep with
    // it. Excluding it leaves that one run to the time cutoff instead.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    await queue.start();
    queueFakes.db.executeSql.mockClear();
    const result = await queue.settledEvidenceJobIds(["not-a-uuid"]);

    expect(result).toEqual([]);
    expect(queueFakes.db.executeSql).not.toHaveBeenCalledWith(
      expect.anything(),
      [collectCharacterEvidenceQueueName, ["not-a-uuid"]]
    );
  });
});

describe("job telemetry", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true]
  ])(
    "strips wider discovery inputs, continuation=%s, identified=%s",
    async (continuation, identified) => {
      // Break caught: TypeScript structural typing cannot protect persisted JSON.
      const queue = createDiscoveryQueue({
        connectionString: "postgres://worker:secret@database/slashwho"
      });
      await queue.start();
      queueFakes.send.mockClear();
      const payload = {
        runId: "private-payload-run",
        key: {
          region: "eu" as const,
          realm: "silvermoon",
          name: "root",
          ownerId: "nested-owner",
          profileGuess: "nested-profile"
        },
        rootCharacter: { ownerId: "root-owner", profileGuess: "root-profile" },
        ownerId: "private-owner",
        profileGuess: "private-profile",
        correlationId: "c1",
        enqueuedAt: "2026-09-15T10:00:00.000Z",
        ...(continuation ? { continuation: true as const } : {}),
        ...(identified
          ? { admissionId: "private-admission", attemptBase: 3 }
          : {})
      };
      await queue.enqueue(payload);
      expect(queueFakes.send.mock.calls).toEqual([
        [
          discoverCharacterQueueName,
          {
            runId: "private-payload-run",
            key: { region: "eu", realm: "silvermoon", name: "root" },
            correlationId: "c1",
            enqueuedAt: "2026-09-15T10:00:00.000Z",
            ...(continuation ? { continuation: true } : {}),
            ...(identified
              ? { admissionId: "private-admission", attemptBase: 3 }
              : {})
          },
          {
            singletonKey: identified
              ? "private-payload-run:admission:private-admission"
              : continuation
                ? "private-payload-run:continuation"
                : "private-payload-run",
            // Break caught: a continuation that jumps ahead of new searches.
            priority: continuation ? 0 : 10,
            group: { id: JSON.stringify(["eu", "silvermoon", "root"]) }
          }
        ]
      ]);
    }
  );

  it("strips private fields and a run id override from evidence metadata", async () => {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    await queue.start();
    queueFakes.send.mockClear();
    const meta = {
      runId: "wrong-run",
      correlationId: "c2",
      enqueuedAt: "2026-09-15T10:00:01.000Z",
      mode: "light" as const,
      ownerId: "private-owner",
      profileGuess: "private-profile",
      rootCharacter: { ownerId: "root-owner" }
    };
    await queue.enqueueCharacterEvidence("evidence-run", meta);
    await queue.enqueueFingerprintAdmission("fingerprint-run");
    expect(queueFakes.send.mock.calls).toEqual([
      [
        collectCharacterEvidenceQueueName,
        {
          runId: "evidence-run",
          correlationId: "c2",
          enqueuedAt: "2026-09-15T10:00:01.000Z",
          mode: "light"
        },
        { singletonKey: "evidence-run" }
      ],
      [
        fingerprintAdmissionQueueName,
        { runId: "fingerprint-run" },
        { singletonKey: "fingerprint-run" }
      ]
    ]);
  });

  it("carries correlation and enqueue time on the discovery payload", async () => {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    await queue.start();
    queueFakes.send.mockClear();

    await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000010",
      key: { region: "eu", realm: "silvermoon", name: "root" },
      correlationId: "c1",
      enqueuedAt: "2026-09-15T10:00:00.000Z"
    });

    expect(queueFakes.send.mock.calls[0]?.[1]).toMatchObject({
      correlationId: "c1",
      enqueuedAt: "2026-09-15T10:00:00.000Z"
    });
  });

  it("keeps the singleton key on the run id alone", async () => {
    // Break caught: keying deduplication on the correlation id would let one
    // character be discovered once per requester.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    const runId = "00000000-0000-4000-8000-000000000011";
    await queue.start();
    queueFakes.send.mockClear();

    await queue.enqueue({
      runId,
      key: { region: "eu", realm: "silvermoon", name: "root" },
      correlationId: "c1"
    });

    expect(queueFakes.send.mock.calls[0]?.[2]).toMatchObject({
      singletonKey: runId
    });
  });

  it("carries correlation and enqueue time on the evidence payload", async () => {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    await queue.start();
    queueFakes.send.mockClear();

    await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000012",
      { correlationId: "c2", enqueuedAt: "2026-09-15T10:00:01.000Z" }
    );

    expect(queueFakes.send.mock.calls[0]?.[1]).toMatchObject({
      correlationId: "c2",
      enqueuedAt: "2026-09-15T10:00:01.000Z"
    });
  });

  it("scopes the singleton key so a continuation does not collide", async () => {
    // Break caught: a continuation job keyed on the bare runId would collide
    // with the already-completed cycle-1 job for the same run and be
    // silently dropped by pg-boss's singleton policy.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    const runId = "00000000-0000-4000-8000-000000000014";
    await queue.start();
    queueFakes.send.mockClear();

    await queue.enqueue({
      runId,
      key: { region: "eu", realm: "silvermoon", name: "root" }
    });
    await queue.enqueue({
      runId,
      key: { region: "eu", realm: "silvermoon", name: "root" },
      continuation: true
    });

    expect(
      queueFakes.send.mock.calls.map(
        (call) =>
          (call[2] as { singletonKey?: string } | undefined)?.singletonKey
      )
    ).toEqual([runId, `${runId}:continuation`]);
  });

  it("enqueues evidence without metadata", async () => {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    await queue.start();
    queueFakes.send.mockClear();

    await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000013"
    );

    expect(queueFakes.send.mock.calls[0]?.[1]).toEqual({
      runId: "00000000-0000-4000-8000-000000000013"
    });
  });
});

describe("shutdown", () => {
  const connectionString = "postgres://worker:secret@database/slashwho";
  const runId = "00000000-0000-4000-8000-000000000020";

  /**
   * The evidence worker most recently registered. `queueFakes.workers`
   * accumulates across this file, so the first match belongs to an earlier
   * test's closure.
   */
  function latestEvidenceWorker() {
    return queueFakes.workers
      .filter(({ name }) => name === collectCharacterEvidenceQueueName)
      .at(-1);
  }

  function deliver(
    worker: ReturnType<typeof latestEvidenceWorker>,
    signal = new AbortController().signal
  ) {
    return worker?.handler([
      { data: { runId }, retryCount: 0, retryLimit: 4, signal } as never
    ]);
  }

  it("aborts in-flight work instead of spending the whole budget waiting", async () => {
    // Break caught: #306. `stop` waited out its entire drain budget on an
    // evidence run that takes 199-591 seconds, so the handler's abort path --
    // the one thing that releases the run -- never ran on a deploy.
    const queue = createDiscoveryQueue({ connectionString });
    let released = false;

    await queue.start();
    await queue.workCharacterEvidence(
      async (_payload, context) =>
        new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            released = true;
            resolve();
          });
        })
    );
    const execution = deliver(latestEvidenceWorker());

    await queue.stop({ graceful: true, timeoutMs: 1_000, abortGraceMs: 10 });
    await execution;

    expect(released).toBe(true);
  });

  it("spends only the grace on waiting and keeps the rest for the release", async () => {
    // Break caught: handing pg-boss the whole budget leaves nothing for the
    // handler's release write, which is what the abort exists to allow.
    const queue = createDiscoveryQueue({ connectionString });
    await queue.start();
    queueFakes.stop.mockClear();

    await queue.stop({ graceful: true, timeoutMs: 1_000, abortGraceMs: 200 });

    expect(queueFakes.stop).toHaveBeenCalledWith({
      graceful: true,
      timeout: 200
    });
  });

  it("caps the grace at half the budget so a release always has time", async () => {
    // Break caught: a grace configured wider than the drain budget would
    // reproduce #306 exactly -- all waiting, no abort.
    const queue = createDiscoveryQueue({ connectionString });
    await queue.start();
    queueFakes.stop.mockClear();

    await queue.stop({ graceful: true, timeoutMs: 1_000, abortGraceMs: 9_000 });

    expect(queueFakes.stop).toHaveBeenCalledWith({
      graceful: true,
      timeout: 500
    });
  });

  it("aborts at once when the stop is not graceful", async () => {
    // Break caught: the initialization-failure path has no reason to wait, and
    // a job left running there holds a database pool that is about to close.
    const queue = createDiscoveryQueue({ connectionString });
    let released = false;

    await queue.start();
    await queue.workCharacterEvidence(
      async (_payload, context) =>
        new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            released = true;
            resolve();
          });
        })
    );
    const execution = deliver(latestEvidenceWorker());
    queueFakes.stop.mockClear();

    await queue.stop({ graceful: false, timeoutMs: 1_000 });
    await execution;

    expect(queueFakes.stop).toHaveBeenCalledWith({
      graceful: false,
      timeout: 1_000
    });
    expect(released).toBe(true);
  });

  it("still reports a timeout when an aborted job does not settle", async () => {
    // Break caught: swallowing the timeout would report a clean shutdown for a
    // process that is about to be killed mid-run.
    const queue = createDiscoveryQueue({ connectionString });

    await queue.start();
    await queue.workCharacterEvidence(
      async () => new Promise<void>(() => undefined)
    );
    void deliver(latestEvidenceWorker());

    await expect(
      queue.stop({ graceful: true, timeoutMs: 40, abortGraceMs: 10 })
    ).rejects.toBeInstanceOf(DiscoveryQueueStopTimeoutError);
  });

  it("keeps honouring the job's own abort signal", async () => {
    // Break caught: the shutdown signal replacing pg-boss's own would lose the
    // job-expiry and heartbeat-failure aborts it carries.
    const queue = createDiscoveryQueue({ connectionString });
    const expiry = new AbortController();
    let released = false;

    await queue.start();
    await queue.workCharacterEvidence(
      async (_payload, context) =>
        new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            released = true;
            resolve();
          });
        })
    );
    const execution = deliver(latestEvidenceWorker(), expiry.signal);

    expiry.abort(new Error("job_expired"));
    await execution;

    expect(released).toBe(true);
    await queue.stop({ graceful: false, timeoutMs: 10 });
  });
});

describe("applicant sheet tick queue", () => {
  it("runs the watcher every minute, never two at once, without retries", async () => {
    // Break caught: the watcher only ran inside the five-minute evidence
    // resume cron, so no cadence setting could poll more often than that.
    const queue = createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho"
    });
    const ticks: string[] = [];
    await queue.start();
    await queue.scheduleApplicantSheetTick(async () => {
      ticks.push("tick");
    });
    await queue.scheduleApplicantSheetTick(async () => {
      ticks.push("second registration");
    });

    expect(queueFakes.createQueue).toHaveBeenCalledWith(
      applicantSheetTickQueueName,
      { policy: "exclusive", retryLimit: 0, expireInSeconds: 300 }
    );
    expect(
      queueFakes.schedule.mock.calls.filter(
        ([name]) => name === applicantSheetTickQueueName
      )
    ).toEqual([[applicantSheetTickQueueName, "* * * * *", {}, { tz: "UTC" }]]);
    const worker = queueFakes.workers.filter(
      ({ name }) => name === applicantSheetTickQueueName
    );
    expect(worker).toHaveLength(1);
    await worker[0]?.handler([]);
    expect(ticks).toEqual(["tick"]);
  });
});

describe("discovery cycles at once (#842)", () => {
  const key = { region: "eu", realm: "silvermoon", name: "slots" } as const;

  it("gives discovery two slots and never two cycles of one character", async () => {
    // Break caught: one slot makes two characters refreshing together take
    // turns; two without the group limit run a chain's next cycle beside the
    // tail of the last. Both limits are per registration, the group count is
    // the queue's.
    queueFakes.workers.length = 0;
    const queue = createDiscoveryQueue({ connectionString: "postgres://db/x" });
    await queue.start();
    await queue.work(async () => {});

    expect(DISCOVERY_CYCLES_AT_ONCE).toBe(2);
    expect(
      queueFakes.workers.map(({ name, options }) => ({ name, options }))
    ).toEqual(
      Array.from({ length: DISCOVERY_CYCLES_AT_ONCE }, () => ({
        name: discoverCharacterQueueName,
        options: {
          pollingIntervalSeconds: 0.5,
          includeMetadata: true,
          localConcurrency: 1,
          localGroupConcurrency: 1
        }
      }))
    );
  });

  it("groups every cycle by its character, whichever run it belongs to", async () => {
    // Break caught: grouping by run would let a new refresh sweep beside the
    // chain it may replace, on the one cursor they share.
    const queue = createDiscoveryQueue({ connectionString: "postgres://db/x" });
    await queue.start();
    queueFakes.send.mockClear();
    await queue.enqueue({ runId: "first-run", key });
    await queue.enqueue({ runId: "first-run", key, admissionId: "cycle-2" });
    await queue.enqueue({ runId: "first-run", key, continuation: true });
    await queue.enqueue({ runId: "second-run", key });
    await queue.enqueue({ runId: "third-run", key: { ...key, name: "other" } });

    const sent = queueFakes.send.mock.calls.map(
      ([, , options]) =>
        options as { singletonKey: string; group: { id: string } }
    );
    expect(new Set(sent.map(({ singletonKey }) => singletonKey)).size).toBe(5);
    expect(sent.map(({ group }) => group.id)).toEqual([
      ...Array.from({ length: 4 }, () =>
        JSON.stringify(["eu", "silvermoon", "slots"])
      ),
      JSON.stringify(["eu", "silvermoon", "other"])
    ]);
  });
});

describe("polling intervals (#843)", () => {
  it("polls only the queues nobody waits on slowly", async () => {
    // Break caught: a slow poll copied onto discovery, admission or evidence
    // collection would add seconds to every hop a reader waits on, and a fast
    // one put back on the hourly and five-minute queues would return two
    // fetches a second each for jobs their schedule already times.
    queueFakes.workers.length = 0;
    const queue = createDiscoveryQueue({ connectionString: "postgres://db/x" });
    await queue.start();
    await queue.work(async () => {});
    await queue.workFingerprintAdmissions(async () => {});
    await queue.workCharacterEvidence(async () => {});
    await queue.workGroupRejoinNotices?.(async () => {});
    await queue.scheduleApplicantSheetTick(async () => {});
    await queue.scheduleEvidenceResume(async () => {});
    await queue.scheduleMaintenanceCleanup(async () => {});

    expect(
      Object.fromEntries(
        queueFakes.workers.map(({ name, options }) => [
          name,
          options.pollingIntervalSeconds
        ])
      )
    ).toEqual({
      "discover-character": 0.5,
      "fingerprint-admission": 0.5,
      "collect-character-evidence": 0.5,
      "applicant-sheet-tick": 0.5,
      "group-rejoin-notice": 5,
      "evidence-resume": 20,
      "maintenance-cleanup": 20
    });
  });
});

describe("waking workers for a queued job (#840)", () => {
  const runId = "00000000-0000-4000-8000-000000000840";
  const key = { region: "eu", realm: "silvermoon", name: "wakeroot" } as const;

  beforeEach(() => {
    queueFakes.notifyWorker.mockReset();
  });

  async function startedQueue() {
    const queue = createDiscoveryQueue({
      connectionString: "postgres://local/test"
    });
    await queue.start();
    return queue;
  }

  it("wakes the worker of the queue the job went to, once it is stored", async () => {
    // Break caught (#842): pg-boss wakes only the worker it is named, so
    // waking one of discovery's two slots wakes nobody when it is the busy one.
    queueFakes.work
      .mockResolvedValueOnce("discovery-slot-1")
      .mockResolvedValueOnce("discovery-slot-2");
    const queue = await startedQueue();
    await queue.work(async () => {});
    await queue.workFingerprintAdmissions(async () => {});
    const sent = queueFakes.send.mock.invocationCallOrder.length;

    await queue.enqueueFingerprintAdmission(runId);
    expect(queueFakes.notifyWorker.mock.calls).toEqual([
      [`${fingerprintAdmissionQueueName}-worker`]
    ]);
    await queue.enqueue({ runId, key });
    expect(queueFakes.notifyWorker.mock.calls).toEqual([
      [`${fingerprintAdmissionQueueName}-worker`],
      ["discovery-slot-1"],
      ["discovery-slot-2"]
    ]);
    // Break caught: a wake before the send finds nothing and is spent.
    const sends = queueFakes.send.mock.invocationCallOrder.slice(sent);
    const wakes = queueFakes.notifyWorker.mock.invocationCallOrder;
    expect(sends).toHaveLength(2);
    expect(sends[0]).toBeLessThan(wakes[0]!);
    expect(sends[1]).toBeLessThan(wakes[1]!);
  });

  it("wakes nothing in a process that only enqueues", async () => {
    const queue = await startedQueue();
    await queue.enqueueFingerprintAdmission(runId);
    await queue.enqueue({ runId, key });
    expect(queueFakes.notifyWorker).not.toHaveBeenCalled();
  });

  it("wakes nothing for a job that already existed", async () => {
    const queue = await startedQueue();
    await queue.work(async () => {});
    await queue.workFingerprintAdmissions(async () => {});
    queueFakes.send
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(null as never);
    queueFakes.db.executeSql
      .mockResolvedValueOnce({ rows: [{ id: "existing-job" }] } as never)
      // A search first lifts the continuations that have waited too long.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: "existing-job" }] } as never);

    await expect(queue.enqueueFingerprintAdmission(runId)).resolves.toBe(
      "existing-job"
    );
    await expect(queue.enqueue({ runId, key })).resolves.toBe("existing-job");
    expect(queueFakes.notifyWorker).not.toHaveBeenCalled();
  });

  it("never fails a stored job because its wake failed", async () => {
    const queue = await startedQueue();
    await queue.work(async () => {});
    await queue.workFingerprintAdmissions(async () => {});
    queueFakes.notifyWorker.mockImplementation(() => {
      throw new Error("wake_failed");
    });

    await expect(queue.enqueueFingerprintAdmission(runId)).resolves.toBe(
      "job-id"
    );
    await expect(queue.enqueue({ runId, key })).resolves.toBe("job-id");
  });
});

describe("pg-boss supervision and cron (#843)", () => {
  function builtWith(options: { enqueueOnly?: boolean }) {
    queueFakes.constructed.length = 0;
    createDiscoveryQueue({ connectionString: "postgres://db/x", ...options });
    return queueFakes.constructed[0];
  }

  it("leaves supervision and cron to the worker when only enqueueing", () => {
    // Break caught: the web would go back to expiring jobs and firing cron
    // beside the worker, which already does both.
    expect(builtWith({ enqueueOnly: true })).toMatchObject({
      supervise: false,
      schedule: false
    });
  });

  it("supervises and fires cron by default, checking inside the lookback", () => {
    // Break caught: a worker that did neither would never expire a dead job
    // or run a cleanup. pg-boss sends a cron tick only within 60 s of its
    // time, and a lone instance's checks can skip one interval when its timer
    // lands a hair early, so two intervals must fit inside that minute.
    const options = builtWith({}) as {
      supervise: boolean;
      schedule: boolean;
      cronMonitorIntervalSeconds: number;
    };
    expect(options).toMatchObject({ supervise: true, schedule: true });
    expect(options.cronMonitorIntervalSeconds * 2).toBeLessThan(60);
  });

  it("checks for jobs that depend on others hourly, as none are sent (#1029)", () => {
    // Break caught: at pg-boss's default of 5 s each check commits, so an idle
    // database writes to disk twelve times a minute for a feature nobody uses.
    for (const enqueueOnly of [false, true]) {
      expect(builtWith({ enqueueOnly })).toMatchObject({
        flowIntervalSeconds: 3_600
      });
    }
  });

  it("sends no job that depends on another while that check is hourly", () => {
    // Break caught: a dependent job is released only by that check, so one
    // sent today would wait up to an hour. `flow` is pg-boss 12's only way to
    // send one. Shorten FLOW_CHECK_INTERVAL_SECONDS before using it.
    const root = resolve(import.meta.dirname, "../../..");
    const senders: string[] = [];
    let scanned = 0;
    const scan = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!/^(node_modules|dist|\..*)$/.test(entry.name)) scan(path);
        } else if (
          /\.m?tsx?$/.test(entry.name) &&
          !/\.test\.m?tsx?$/.test(entry.name)
        ) {
          scanned += 1;
          if (/\.flow\s*\(|\bdependsOn\b/.test(readFileSync(path, "utf8")))
            senders.push(path);
        }
      }
    };
    for (const directory of ["packages", "apps", "scripts"])
      scan(join(root, directory));

    expect(scanned).toBeGreaterThan(100);
    expect(senders).toEqual([]);
  });
});

describe("discovery queue pool size (#819)", () => {
  it("builds pg-boss with the budgeted pool max, not pg's default", async () => {
    // Break caught: dropping `max` falls back to pg's 10, which matches the
    // budget only by coincidence, so a later budget change would go unseen.
    const { createDiscoveryQueue } = await import("./queue");
    const { QUEUE_POOL_MAX } = await import("./connection-budget");
    queueFakes.constructed.length = 0;
    createDiscoveryQueue({
      connectionString: "postgres://db",
      applicationName: "slashwho-worker"
    });
    expect(queueFakes.constructed).toEqual([
      {
        connectionString: "postgres://db",
        max: QUEUE_POOL_MAX,
        application_name: "slashwho-worker",
        supervise: true,
        schedule: true,
        cronMonitorIntervalSeconds: 20,
        flowIntervalSeconds: 3_600
      }
    ]);
  });
});

describe("pg-boss events (#868)", () => {
  function latestBoss() {
    const boss = queueFakes.instances.at(-1);
    if (!boss) throw new Error("no pg-boss constructed");
    return boss;
  }

  it("reports pg-boss errors and warnings without throwing", () => {
    // Break caught: pg-boss re-emits its pool's dropped idle connection as
    // `error`; with no listener that is an uncaught exception that exits the
    // worker mid-job.
    const onError = vi.fn();
    const onWarning = vi.fn();
    createDiscoveryQueue({
      connectionString: "postgres://worker:secret@database/slashwho",
      onError,
      onWarning
    });
    const boss = latestBoss();
    const dropped = Object.assign(
      new Error("Connection terminated: postgres://worker:secret@database"),
      { code: "57P01" }
    );

    expect(() => boss.emit("error", dropped)).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith(dropped);
    expect(() =>
      boss.emit("warning", {
        message:
          "Warning: slow query. Your queues and/or database server should be reviewed",
        data: { sql: "SELECT secret", values: ["Ryii"] }
      })
    ).not.toThrow();
    expect(onWarning).toHaveBeenCalledExactlyOnceWith("slow_query");
  });

  it("listens even when nothing asked to be told", () => {
    // Break caught: a queue built without observers, as the tests and any
    // future caller may, would still throw on a pg-boss `error`.
    createDiscoveryQueue({ connectionString: "postgres://db/slashwho" });
    expect(() =>
      latestBoss().emit("error", new Error("dropped"))
    ).not.toThrow();
  });

  it("hands a spread pg-boss error over as an Error with its code", () => {
    // Break caught: pg-boss spreads a worker's fetch failure into a plain
    // object, which would be logged as errorName "object" with no SQLSTATE.
    const onError = vi.fn();
    createDiscoveryQueue({ connectionString: "postgres://db/x", onError });
    latestBoss().emit("error", {
      code: "57P01",
      message: "terminating connection",
      queue: "discover-character"
    });
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      name: "PgBossError",
      code: "57P01",
      message: "pg_boss_error"
    });
  });

  it("contains an observer that throws", () => {
    // Break caught: a failing logger would re-raise the exception the
    // listener is there to stop.
    createDiscoveryQueue({
      connectionString: "postgres://db/x",
      onError: () => {
        throw new Error("logger_failed");
      },
      onWarning: () => {
        throw new Error("logger_failed");
      }
    });
    const boss = latestBoss();
    expect(() => boss.emit("error", new Error("dropped"))).not.toThrow();
    expect(() => boss.emit("warning", { message: "x" })).not.toThrow();
  });
});
