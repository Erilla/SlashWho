import type { CharacterKey } from "@slashwho/domain";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import { loadWorkerConfig } from "../../apps/worker/src/config";
import { createWorkerRuntime } from "../../apps/worker/src/runtime";
import { createDiscoveryJobHandler } from "../../packages/application/src";
import {
  CONTINUATION_MAX_YIELD_MS,
  createDiscoveryQueue,
  createPostgresRepositories,
  DISCOVERY_CYCLES_AT_ONCE,
  runMigrations,
  type DiscoveryQueue,
  type Repositories
} from "../../packages/database/src";
import { startPostgres } from "./postgres";

/** A cycle reads the roster, the root and three candidates. */
const REQUEST_CAP = 5;
const CANDIDATES_PER_CYCLE = 3;

/** So long that only a wake can start a job within a test's time limit. */
const NO_POLL_SECONDS = 600;

const root: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "handoverroot"
};
const other: CharacterKey = { ...root, name: "someoneelse" };

/** `memberaa`, `memberab`, ...: canonical order is roster order. */
function memberName(index: number): string {
  const letter = (value: number) => String.fromCharCode(97 + (value % 26));
  return `member${letter(Math.floor(index / 26))}${letter(index)}`;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * The handover between the cycles of one sweep chain, through the real
 * runtime, queue and database (#840).
 */
describe("sweep cycle handover", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;
  let repositories: Repositories;
  const cleanup: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    postgres = await startPostgres();
    await runMigrations(postgres.pool);
  });

  beforeEach(async () => {
    await postgres.pool.query(`TRUNCATE fingerprint_sweep_request_events,
      fingerprint_sweep_reservations, fingerprint_sweep_admissions,
      fingerprint_sweep_states, snapshots, discovery_runs, characters CASCADE`);
    // pg-boss's schema is created by the first runtime, not by app migrations.
    const jobs = await postgres.pool.query<{ table_name: string | null }>(
      "SELECT to_regclass('pgboss.job')::text AS table_name"
    );
    if (jobs.rows[0]?.table_name)
      await postgres.pool.query("DELETE FROM pgboss.job");
    repositories = createPostgresRepositories(postgres.pool);
  });

  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  afterAll(async () => {
    await postgres.stop();
  });

  /** What every runtime of one test shares, so a restart keeps counting. */
  function world(candidates: number, matching: readonly string[] = []) {
    const state = {
      /** Every candidate read, in order. */
      reads: [] as string[],
      /** The run each discovery delivery was for, in order. */
      deliveries: [] as string[],
      records: [] as Record<string, unknown>[],
      /** Characters with a guild to sweep; the rest publish in one cycle. */
      sweeping: new Set([root.name]),
      running: 0,
      mostRunning: 0,
      onRead: (async () => {}) as (
        name: string,
        signal?: AbortSignal
      ) => Promise<void>,
      /** Runs as each discovery delivery starts, before its cycle does. */
      onDelivery: (async () => {}) as (runId: string) => Promise<void>
    };
    const roster = Array.from({ length: candidates }, (_unused, index) => ({
      key: { ...root, name: memberName(index) },
      displayName: memberName(index),
      className: "Priest",
      level: 80,
      guild: {
        name: "Handover Guild",
        region: root.region,
        realm: root.realm
      }
    }));
    const fingerprint = new Map(
      Array.from({ length: 200 }, (_unused, index) => [index + 1, index])
    );
    return { state, roster, fingerprint, matching: new Set(matching) };
  }

  async function startRuntime(
    shared: ReturnType<typeof world>,
    options: {
      pollSeconds?: number;
      hourlyBudget?: number;
      /** Wraps the queue the runtime sees; the workers stay the real ones. */
      wrapQueue?: (queue: DiscoveryQueue) => Partial<DiscoveryQueue>;
    } = {}
  ) {
    const { state, roster, fingerprint, matching } = shared;
    const connectionString = postgres.pool.options.connectionString!;
    const queue = createDiscoveryQueue({
      connectionString,
      ...(options.pollSeconds === undefined
        ? {}
        : { sweepPollSeconds: options.pollSeconds })
    });
    let recover!: () => Promise<void>;
    const record = (event: Record<string, unknown>) => {
      if (event.event === "discovery_run") state.records.push(event);
    };
    const runtime = await createWorkerRuntime(
      loadWorkerConfig({
        DATABASE_URL: connectionString,
        BLIZZARD_CLIENT_ID: "test",
        BLIZZARD_CLIENT_SECRET: "test",
        BLIZZARD_SWEEP_REQUEST_CAP: String(REQUEST_CAP),
        WARCRAFT_LOGS_CLIENT_ID: "test",
        WARCRAFT_LOGS_CLIENT_SECRET: "test",
        EVIDENCE_JOB_CREDENTIAL_ENCRYPTION_KEY: "a".repeat(64)
      }),
      {
        createPool: () => ({
          query: (sql, values) => postgres.pool.query(sql, values),
          // The container owns this pool across simulated process restarts.
          end: async () => {}
        }),
        runMigrations: async () => {},
        createRepositories: () => repositories,
        createQueue: () =>
          ({
            ...queue,
            scheduleEvidenceResume: async (handler) => {
              recover = handler;
            },
            scheduleApplicantSheetTick: async () => {},
            scheduleMaintenanceCleanup: async () => {},
            workCharacterEvidence: async () => {},
            // As a deploy stops it, with less patience.
            stop: () =>
              queue.stop({
                graceful: true,
                timeoutMs: 6_000,
                abortGraceMs: 2_000
              }),
            ...options.wrapQueue?.(queue)
          }) satisfies DiscoveryQueue,
        createGateway: () => ({
          async getCharacter(key) {
            return {
              key,
              displayName: key.name,
              className: "Mage",
              level: 80,
              ownerId: "owner",
              profileGuess: null,
              declaredMain: null,
              guild: null
            };
          },
          async getClaimedCharacters() {
            return { characters: [] };
          },
          async resolveProfileGuess() {
            return null;
          },
          async getMythicBossRankings() {
            throw new Error("unused_fixture_gateway");
          }
        }),
        createEvidenceGateway: () => ({
          async getFirstKillReports() {
            throw new Error("unused_fixture_gateway");
          },
          async getRateLimit() {
            return {
              limitPerHour: 3600,
              pointsSpentThisHour: 0,
              kind: "rate_limit" as const,
              pointsResetInSeconds: 3600
            };
          }
        }),
        createEvidenceHandler: () => ({ async execute() {} }),
        createFingerprintIntegration: () => ({
          fingerprint: {
            requestCap: REQUEST_CAP,
            hourlyBudget: options.hourlyBudget ?? 10_000,
            cadenceMs: 7 * 24 * 60 * 60_000,
            minimumCommon: 200,
            minimumIdenticalPercent: 20,
            readConcurrency: 1
          },
          blizzardGateway: {
            async getGuildRoster(key, _signal, onProfileRequest) {
              await onProfileRequest?.();
              return state.sweeping.has(key.name) ? roster : [];
            },
            async getGuildRosterByIdentity() {
              return [];
            },
            async getAchievementFingerprint(key, signal, onProfileRequest) {
              await onProfileRequest?.();
              if (!key.name.startsWith("member")) return fingerprint;
              state.reads.push(key.name);
              await state.onRead(key.name, signal);
              return matching.has(key.name) ? fingerprint : new Map();
            },
            async getCompletedAchievements() {
              return [];
            }
          }
        }),
        createHandler: (input) => {
          const handler = createDiscoveryJobHandler(input);
          return {
            async execute(runId, context, job) {
              state.deliveries.push(runId);
              state.running += 1;
              state.mostRunning = Math.max(state.mostRunning, state.running);
              try {
                await state.onDelivery(runId);
                await handler.execute(runId, context, job);
              } finally {
                state.running -= 1;
              }
            }
          };
        },
        sleep: async () => {}
      },
      { info: record, warn: record, error() {} }
    );
    let stopped: Promise<void> | undefined;
    const stop = () => (stopped ??= runtime.stop());
    cleanup.push(stop);
    return { queue, stop, recover: () => recover() };
  }

  async function search(queue: DiscoveryQueue, key: CharacterKey) {
    const run = await repositories.runs.createOrReuse(key, "anonymous");
    const jobId = await queue.enqueue({
      runId: run.id,
      key,
      enqueuedAt: new Date().toISOString()
    });
    await repositories.searchReservations.markEnqueued(run.id, jobId);
    return run.id;
  }

  /** The chain published its last cycle and every one of its jobs ended. */
  async function expectSealed(runId: string, timeout = 15_000, key = root) {
    await expect
      .poll(
        async () => ({
          limitationCode: (await repositories.snapshots.getCurrent(key))
            ?.limitationCode,
          cursor: await repositories.fingerprintSweeps.getResumeState(key),
          unfinished: (await jobsOf(runId)).filter(
            (job) => job.state !== "completed"
          ).length,
          // Says which hop a stalled chain is stuck on.
          admission: (await admissionJob(runId))?.state
        }),
        { timeout }
      )
      .toEqual({
        limitationCode: null,
        cursor: null,
        unfinished: 0,
        admission: "completed"
      });
  }

  async function jobsOf(runId: string) {
    const result = await postgres.pool.query<{
      state: string;
      admission_id: string | null;
      started_on: Date;
      completed_on: Date;
    }>(
      `SELECT state::text AS state, data->>'admissionId' AS admission_id,
         started_on, completed_on
       FROM pgboss.job
       WHERE name = 'discover-character' AND data->>'runId' = $1
       ORDER BY created_on`,
      [runId]
    );
    return result.rows;
  }

  async function admissionJob(runId: string) {
    const result = await postgres.pool.query<{
      state: string;
      delay_ms: number;
    }>(
      `SELECT state::text AS state,
         (extract(epoch FROM start_after - now()) * 1000)::float8 AS delay_ms
       FROM pgboss.job
       WHERE name = 'fingerprint-admission' AND data->>'runId' = $1
       ORDER BY created_on DESC LIMIT 1`,
      [runId]
    );
    return result.rows[0];
  }

  function names(count: number) {
    return Array.from({ length: count }, (_unused, index) => memberName(index));
  }

  async function members(key = root) {
    const snapshot = await repositories.snapshots.getCurrent(key);
    return snapshot?.characters.map(({ key }) => key.name).sort();
  }

  /** Every cycle was delivered by one job, each for its own admission. */
  async function expectOneJobPerCycle(runId: string, cycles: number) {
    const jobs = await jobsOf(runId);
    expect(jobs).toHaveLength(cycles);
    expect(new Set(jobs.map((job) => job.admission_id)).size).toBe(cycles);
  }

  it("starts every next cycle without waiting for a poll", async () => {
    // Break caught: either hop back on its poll, which here is ten minutes.
    const shared = world(11, [memberName(1), memberName(7)]);
    const { queue } = await startRuntime(shared, {
      pollSeconds: NO_POLL_SECONDS
    });

    const runId = await search(queue, root);
    await expectSealed(runId);

    await expectOneJobPerCycle(runId, 4);
    expect(shared.state.reads).toEqual(names(11));
    expect(shared.state.mostRunning).toBe(1);
    await expect(members()).resolves.toEqual(
      [root.name, memberName(1), memberName(7)].sort()
    );
    // One record a cycle, and each says how long its own cycle waited.
    expect(shared.state.records).toHaveLength(4);
    for (const record of shared.state.records) {
      expect(record).toMatchObject({
        runId,
        outcome: "snapshot",
        queueWaitMs: expect.any(Number),
        durationMs: expect.any(Number)
      });
    }
    expect(shared.state.records.map((record) => record.state)).toEqual([
      "partial",
      "partial",
      "partial",
      "complete"
    ]);
  });

  it("measures the gap between cycles at the shipped poll interval", async () => {
    const cycles = 12;
    const shared = world(cycles * CANDIDATES_PER_CYCLE - 1);
    // Long enough that each cycle ends well after its worker last polled.
    shared.state.onRead = () =>
      new Promise((resolve) => setTimeout(resolve, 50));
    const { queue } = await startRuntime(shared);

    const runId = await search(queue, root);
    await expectSealed(runId, 30_000);

    await expectOneJobPerCycle(runId, cycles);
    const jobs = await jobsOf(runId);
    const gaps = jobs
      .slice(1)
      .map(
        (job, index) =>
          job.started_on.getTime() - jobs[index]!.completed_on.getTime()
      )
      .sort((left, right) => left - right);
    console.info(
      JSON.stringify({ measurement: "sweep_handover_gap_ms", gaps })
    );
    // No upper bound: a slow machine must not fail the test above's claim.
    expect(gaps[0]).toBeGreaterThanOrEqual(0);
  }, 45_000);

  it("leaves a cycle the budget refuses on the queue's own retry", async () => {
    // Break caught: a woken cycle that skips admission and overspends.
    const shared = world(5);
    const { queue } = await startRuntime(shared, {
      hourlyBudget: REQUEST_CAP
    });

    const runId = await search(queue, root);
    await expect
      .poll(async () => (await admissionJob(runId))?.state, { timeout: 10_000 })
      .toBe("retry");

    // It comes back when the hour's requests free, not on a tight loop.
    expect((await admissionJob(runId))!.delay_ms).toBeGreaterThan(50 * 60_000);
    expect(await jobsOf(runId)).toHaveLength(1);
    expect(shared.state.reads).toEqual(names(3));
    await expect(
      repositories.fingerprintSweeps.listWaiting(10)
    ).resolves.toEqual([runId]);
    const spent = await postgres.pool.query(
      "SELECT 1 FROM fingerprint_sweep_request_events"
    );
    expect(spent.rowCount).toBe(REQUEST_CAP);

    // The hour passes.
    await postgres.pool.query(
      `UPDATE fingerprint_sweep_request_events
       SET requested_at = requested_at - interval '61 minutes'`
    );
    await postgres.pool.query(
      `UPDATE pgboss.job SET start_after = now()
       WHERE name = 'fingerprint-admission' AND data->>'runId' = $1`,
      [runId]
    );
    await expectSealed(runId);
    expect(shared.state.reads).toEqual(names(5));
  });

  it("seals a chain while new searches keep both slots busy (#1036)", async () => {
    // Break caught: priority alone. A search is always waiting here, so the
    // chain's second cycle would never start.
    const shared = world(8);
    /** How long each search is made to look to the jobs waiting behind it. */
    const searchTakesMs = 30_000;
    const alwaysWaiting = 3;
    let sealed = false;
    let searches = 0;
    /** Searches started since the chain's next cycle was queued. */
    let passed: number | null = null;
    const passedPerCycle: number[] = [];
    const addSearch = () =>
      search(queue, { ...root, name: `search${searches++}` });
    shared.state.onDelivery = async (runId) => {
      if (runId === chain) {
        if (passed !== null) passedPerCycle.push(passed);
        passed = null;
        return;
      }
      if (sealed) return;
      if (passed !== null) passed += 1;
      await postgres.pool.query(
        `UPDATE pgboss.job SET
           created_on = created_on - $1 * interval '1 millisecond',
           start_after = start_after - $1 * interval '1 millisecond'
         WHERE name = 'discover-character' AND state IN ('created', 'retry')`,
        [searchTakesMs]
      );
      await addSearch();
    };
    const { queue } = await startRuntime(shared, {
      wrapQueue: (real) => ({
        enqueue: async (payload) => {
          const id = await real.enqueue(payload);
          if (payload.continuation) passed = 0;
          return id;
        }
      })
    });
    cleanup.push(() => {
      sealed = true;
    });

    const chain = await search(queue, root);
    for (let index = 0; index < alwaysWaiting; index += 1) await addSearch();
    await expectSealed(chain, 30_000);
    sealed = true;

    expect(shared.state.reads).toEqual(names(8));
    expect(passedPerCycle).toHaveLength(2);
    // Searches queued before the cycle, those that arrive while it yields, and
    // one starting on each slot as it does.
    const bound =
      alwaysWaiting +
      CONTINUATION_MAX_YIELD_MS / searchTakesMs +
      DISCOVERY_CYCLES_AT_ONCE;
    for (const count of passedPerCycle) {
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(bound);
    }
  }, 45_000);

  it("runs another character beside a cycle, not after it", async () => {
    // Break caught: one slot, where the second of two characters refreshing
    // together waits for the first one's cycle to end (#842).
    const shared = world(8);
    const reading = gate();
    const release = gate();
    cleanup.push(release.open);
    shared.state.onRead = async (name) => {
      if (name !== memberName(1)) return;
      reading.open();
      await release.opened;
    };
    // Only a wake can start the other character here, so it must reach the
    // free slot, not just the busy one.
    const { queue } = await startRuntime(shared, {
      pollSeconds: NO_POLL_SECONDS
    });

    const runId = await search(queue, root);
    await reading.opened;
    const otherRunId = await search(queue, other);
    await expect
      .poll(async () => (await repositories.runs.find(otherRunId))?.status, {
        timeout: 10_000
      })
      .toBe("complete");
    expect((await jobsOf(runId)).map((job) => job.state)).toEqual(["active"]);
    release.open();
    await expectSealed(runId);

    expect(shared.state.deliveries).toEqual([runId, otherRunId, runId, runId]);
    expect(shared.state.mostRunning).toBe(2);
  });

  it("seals two chains that sweep the same characters side by side", async () => {
    // Break caught: chains that deadlock or lose members when both publish
    // the same characters, or that spend past what either was admitted.
    const matching = [memberName(1), memberName(7)];
    const shared = world(11, matching);
    shared.state.sweeping.add(other.name);
    // Holds each chain's first read until both are reading.
    const bothReading = gate();
    cleanup.push(bothReading.open);
    let first = 0;
    shared.state.onRead = async (name) => {
      if (name !== memberName(0)) return;
      first += 1;
      if (first === 2) bothReading.open();
      await bothReading.opened;
    };
    const { queue } = await startRuntime(shared);

    const runId = await search(queue, root);
    const otherRunId = await search(queue, other);
    await expectSealed(runId, 20_000);
    await expectSealed(otherRunId, 20_000, other);

    expect(shared.state.mostRunning).toBe(2);
    await expectOneJobPerCycle(runId, 4);
    await expectOneJobPerCycle(otherRunId, 4);
    await expect(members()).resolves.toEqual([root.name, ...matching].sort());
    await expect(members(other)).resolves.toEqual(
      [other.name, ...matching].sort()
    );
    // Every candidate once a chain, and nothing charged beyond the caps.
    expect([...shared.state.reads].sort()).toEqual(
      names(11)
        .flatMap((name) => [name, name])
        .sort()
    );
    const overspent = await postgres.pool.query(
      `SELECT 1 FROM fingerprint_sweep_reservations
       WHERE used_count > request_cap OR released_at IS NULL`
    );
    expect(overspent.rowCount).toBe(0);
  }, 45_000);

  it("holds a chain's next cycle until the last one has wholly ended", async () => {
    // Break caught: a second slot that starts the next cycle as soon as it is
    // queued, while the last is still writing its connections. Their jobs
    // have different singleton keys, so only the group keeps them apart.
    const shared = world(8);
    const writing = gate();
    const release = gate();
    cleanup.push(release.open);
    const connections = repositories.characterConnections!;
    const writeObservations = connections.writeObservations.bind(connections);
    let writes = 0;
    connections.writeObservations = async (input) => {
      writes += 1;
      if (writes === 1) {
        writing.open();
        await release.opened;
      }
      return writeObservations(input);
    };
    const { queue } = await startRuntime(shared);

    const runId = await search(queue, root);
    await writing.opened;
    await expect
      .poll(async () => (await jobsOf(runId)).length, { timeout: 10_000 })
      .toBe(2);
    // The other slot is free and looking: it takes the next job of anyone else.
    const otherRunId = await search(queue, other);
    await expect
      .poll(async () => (await repositories.runs.find(otherRunId))?.status, {
        timeout: 10_000
      })
      .toBe("complete");
    expect((await jobsOf(runId)).map((job) => job.state)).toEqual([
      "active",
      "created"
    ]);
    expect(shared.state.deliveries).toEqual([runId, otherRunId]);

    release.open();
    await expectSealed(runId);
    await expectOneJobPerCycle(runId, 3);
    expect(shared.state.reads).toEqual(names(8));
  });

  it("finishes a chain whose process died before queueing the next cycle", async () => {
    const shared = world(8);
    const crashed = gate();
    const first = await startRuntime(shared, {
      pollSeconds: NO_POLL_SECONDS,
      wrapQueue: () => ({
        enqueueFingerprintAdmission: async () => {
          crashed.open();
          throw new Error("controlled_crash");
        }
      })
    });
    const runId = await search(first.queue, root);
    await crashed.opened;
    await first.stop();
    const cursor = await repositories.fingerprintSweeps.getResumeState(root);
    expect(cursor?.resumeAfter).toContain(memberName(2));
    expect(shared.state.reads).toEqual(names(3));

    await startRuntime(shared);
    await expectSealed(runId);

    // It carried on from the cursor: nothing read twice, nothing at once.
    expect(shared.state.reads).toEqual(names(8));
    expect(shared.state.mostRunning).toBe(1);
    await expectOneJobPerCycle(runId, 3);
  });

  it("finishes a chain stopped before the next cycle is admitted", async () => {
    // A deploy lands as one cycle ends and the next is being handed over.
    const shared = world(8);
    const first = await startRuntime(shared, {
      pollSeconds: NO_POLL_SECONDS,
      // The process stops before its admission worker takes the job.
      wrapQueue: () => ({ workFingerprintAdmissions: async () => {} })
    });
    const runId = await search(first.queue, root);
    await expect
      .poll(async () => (await jobsOf(runId))[0]?.state, { timeout: 10_000 })
      .toBe("completed");
    await first.stop();
    expect((await admissionJob(runId))?.state).toBe("created");

    await startRuntime(shared);
    await expectSealed(runId);

    expect(shared.state.reads).toEqual(names(8));
    expect(shared.state.mostRunning).toBe(1);
    await expectOneJobPerCycle(runId, 3);
  });

  it("finishes a chain stopped after the next cycle is admitted but before it is dispatched", async () => {
    // The stopped process's admission job cannot queue the cycle it admitted,
    // so it fails into a 60 s retry. Admission jobs are unique per run, so
    // until that retry the chain can run the admitted cycle and no more.
    const shared = world(8);
    const admitted = gate();
    const release = gate();
    cleanup.push(release.open);
    const sweeps = repositories.fingerprintSweeps;
    const admitWaiting = sweeps.admitWaiting.bind(sweeps);
    sweeps.admitWaiting = async (runId, at) => {
      const admission = await admitWaiting(runId, at);
      admitted.open();
      await release.opened;
      return admission;
    };
    const first = await startRuntime(shared, {
      pollSeconds: NO_POLL_SECONDS
    });
    const runId = await search(first.queue, root);
    await admitted.opened;
    const stopping = first.stop();
    release.open();
    await stopping;
    sweeps.admitWaiting = admitWaiting;

    const retry = await admissionJob(runId);
    expect(retry?.state).toBe("retry");
    expect(retry!.delay_ms).toBeGreaterThan(30_000);
    expect(retry!.delay_ms).toBeLessThanOrEqual(60_000);

    // The new process dispatches the admitted cycle itself, and that cycle's
    // own admission is then refused.
    const { recover } = await startRuntime(shared);
    await expect
      .poll(async () => (await jobsOf(runId)).map((job) => job.state).join(), {
        timeout: 10_000
      })
      .toBe("completed,completed");
    await expect(
      repositories.fingerprintSweeps.listWaiting(10)
    ).resolves.toEqual([runId]);
    const cursor = await repositories.fingerprintSweeps.getResumeState(root);
    expect(cursor?.resumeAfter).toContain(memberName(5));

    // The five-minute recovery is refused as well: only the retry clears it.
    await recover();
    expect((await admissionJob(runId))?.state).toBe("retry");
    expect(await jobsOf(runId)).toHaveLength(2);

    // The 60 s pass.
    await postgres.pool.query(
      `UPDATE pgboss.job SET start_after = now()
       WHERE name = 'fingerprint-admission' AND data->>'runId' = $1`,
      [runId]
    );
    await expectSealed(runId);

    expect(shared.state.reads).toEqual(names(8));
    expect(shared.state.mostRunning).toBe(1);
    await expectOneJobPerCycle(runId, 3);
  });

  it("resumes a cycle cancelled part way from the last cursor", async () => {
    const shared = world(8);
    const reading = gate();
    let hold = true;
    shared.state.onRead = async (name, signal) => {
      if (!hold || name !== memberName(4)) return;
      reading.open();
      await new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason as Error));
      });
    };
    const first = await startRuntime(shared, {
      pollSeconds: NO_POLL_SECONDS
    });
    const runId = await search(first.queue, root);
    await reading.opened;
    const cursor = await repositories.fingerprintSweeps.getResumeState(root);
    await first.stop();
    hold = false;

    expect(shared.state.records.at(-1)).toMatchObject({ outcome: "cancelled" });
    await expect(
      repositories.fingerprintSweeps.getResumeState(root)
    ).resolves.toEqual(cursor);
    const held = await postgres.pool.query(
      `SELECT 1 FROM fingerprint_sweep_reservations WHERE released_at IS NULL`
    );
    expect(held.rowCount).toBe(0);

    await startRuntime(shared);
    await expectSealed(runId, 25_000);

    // Only the cancelled cycle's two reads are repeated.
    expect(shared.state.reads).toEqual([
      ...names(5),
      ...names(8).slice(CANDIDATES_PER_CYCLE)
    ]);
    expect(shared.state.mostRunning).toBe(1);
  }, 45_000);

  describe("when the cycle outruns the record of its dispatch", () => {
    /** Holds `markDispatched` for the chain's second cycle. */
    function holdDispatchRecord() {
      const dispatched = gate();
      const release = gate();
      cleanup.push(release.open);
      const deliveries = repositories.fingerprintDeliveries!;
      const mark = deliveries.markDispatched.bind(deliveries);
      let calls = 0;
      deliveries.markDispatched = async (admissionId, at) => {
        calls += 1;
        if (calls === 1) {
          dispatched.open();
          await release.opened;
        }
        await mark(admissionId, at);
      };
      return { dispatched, release };
    }

    async function expectNothingLeftToDispatch(recover: () => Promise<void>) {
      await recover();
      await expect(
        repositories.fingerprintSweeps.listAdmittedUndispatched(10)
      ).resolves.toEqual([]);
    }

    it("delivers once a cycle accepted before it was recorded", async () => {
      const shared = world(8);
      const accepted = gate();
      const finish = gate();
      cleanup.push(finish.open);
      shared.state.onRead = async (name) => {
        if (name !== memberName(4)) return;
        accepted.open();
        await finish.opened;
      };
      const { release } = holdDispatchRecord();
      const { queue, recover } = await startRuntime(shared, {
        pollSeconds: NO_POLL_SECONDS
      });

      const runId = await search(queue, root);
      await accepted.opened;
      expect((await admissionJob(runId))?.state).toBe("active");
      // Recovery sees the accepted cycle and leaves it alone.
      await expectNothingLeftToDispatch(recover);
      release.open();
      await expect
        .poll(async () => (await admissionJob(runId))?.state)
        .toBe("completed");
      await expectNothingLeftToDispatch(recover);
      finish.open();
      await expectSealed(runId);

      await expectOneJobPerCycle(runId, 3);
      expect(shared.state.reads).toEqual(names(8));
    });

    it("delivers once a cycle finished before it was recorded", async () => {
      const shared = world(8);
      const { release } = holdDispatchRecord();
      const { queue, recover } = await startRuntime(shared, {
        pollSeconds: NO_POLL_SECONDS
      });

      const runId = await search(queue, root);
      await expect
        .poll(
          async () =>
            (await jobsOf(runId)).filter((job) => job.state === "completed")
              .length,
          { timeout: 10_000 }
        )
        .toBe(2);
      release.open();
      await expect
        .poll(async () => (await admissionJob(runId))?.state)
        .toBe("completed");

      // Admission jobs are unique per run, so the third cycle's was refused
      // while the second's was still active. Its waiting row survives, and
      // the five-minute recovery queues it again.
      expect(await jobsOf(runId)).toHaveLength(2);
      await recover();
      await expectSealed(runId);

      await expectOneJobPerCycle(runId, 3);
      expect(shared.state.reads).toEqual(names(8));
      await expectNothingLeftToDispatch(recover);
      expect(await jobsOf(runId)).toHaveLength(3);
    });
  });
});
