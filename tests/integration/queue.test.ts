import type { CharacterKey } from "@slashwho/domain";
import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createDiscoveryJobHandler } from "../../packages/application/src";
import {
  CONTINUATION_MAX_YIELD_MS,
  createDiscoveryQueue,
  createPostgresRepositories,
  runMigrations
} from "../../packages/database/src";
import { readQueueDepths } from "../../apps/worker/src/runtime";
import { startPostgres } from "./postgres";

const queueName = "discover-character";
const maintenanceQueueName = "maintenance-cleanup";
const fingerprintAdmissionQueueName = "fingerprint-admission";
const characterEvidenceQueueName = "collect-character-evidence";
const key: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "safe-character"
};

async function eventually(
  predicate: () => Promise<boolean>,
  timeoutMs = 20_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("eventually_timeout");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("durable discovery queue", () => {
  let connectionString: string;
  let applicationPool: Pool;
  let stopPostgres: () => Promise<void>;
  const cleanup: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    const postgres = await startPostgres();
    applicationPool = postgres.pool;
    connectionString = postgres.pool.options.connectionString!;
    stopPostgres = postgres.stop;
    await runMigrations(applicationPool);
  });

  afterEach(async () => {
    await Promise.allSettled(cleanup.splice(0).map((stop) => stop()));
    await applicationPool.query("DELETE FROM pgboss.job WHERE name = ANY($1)", [
      [queueName, fingerprintAdmissionQueueName, characterEvidenceQueueName]
    ]);
  });

  afterAll(async () => {
    await stopPostgres();
  });

  it("promotes waiting pg-boss 12.27.0 jobs without changing active or completed jobs", async () => {
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const ids = await Promise.all(
      ["created", "retry", "active", "completed"].map((state) =>
        queue.enqueueCharacterEvidence(`promote-${state}`, { priority: 0 })
      )
    );
    for (let index = 0; index < ids.length; index++) {
      const state = ["created", "retry", "active", "completed"][index];
      await applicationPool.query(
        "UPDATE pgboss.job SET state = $2::pgboss.job_state, start_after = now() + interval '1 hour' WHERE id = $1",
        [ids[index], state]
      );
    }
    expect(queue.promoteCharacterEvidence).toBeTypeOf("function");
    for (const id of ids) {
      await Promise.all([
        queue.promoteCharacterEvidence(id, 30),
        queue.promoteCharacterEvidence(id, 10)
      ]);
    }
    const { rows } = await applicationPool.query(
      "SELECT state, priority, start_after > now() AS deferred, data FROM pgboss.job WHERE id = ANY($1::uuid[]) ORDER BY data->>'runId'",
      [ids]
    );
    expect(rows).toEqual([
      {
        state: "active",
        priority: 0,
        deferred: true,
        data: { runId: "promote-active" }
      },
      {
        state: "completed",
        priority: 0,
        deferred: true,
        data: { runId: "promote-completed" }
      },
      {
        state: "created",
        priority: 30,
        deferred: true,
        data: { runId: "promote-created" }
      },
      {
        state: "retry",
        priority: 30,
        deferred: true,
        data: { runId: "promote-retry" }
      }
    ]);
  });

  it("promotes an exclusive-send repair without explicit promotion or duplication", async () => {
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const id = await queue.enqueueCharacterEvidence("repair-priority", {
      priority: 0
    });
    for (const priority of [20, 10]) {
      expect(
        await queue.enqueueCharacterEvidence("repair-priority", { priority })
      ).toBe(id);
      const { rows } = await applicationPool.query(
        "SELECT id, priority FROM pgboss.job WHERE name = $1 AND singleton_key = $2",
        [characterEvidenceQueueName, "repair-priority"]
      );
      expect(rows).toEqual([{ id, priority: 20 }]);
    }
  });

  it("runs a reader-joined background job ahead of the backlog without duplication", async () => {
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const first = await queue.enqueueCharacterEvidence("background-a", {
      priority: 0
    });
    const joined = await queue.enqueueCharacterEvidence("background-b", {
      priority: 0
    });
    expect(queue.promoteCharacterEvidence).toBeTypeOf("function");
    await queue.promoteCharacterEvidence(joined, 20);
    expect(
      await queue.enqueueCharacterEvidence("background-b", { priority: 20 })
    ).toBe(joined);
    const delivered: string[] = [];
    await queue.workCharacterEvidence(async (job) => {
      delivered.push(job.runId);
    });
    await eventually(async () => delivered.length === 2);
    expect(delivered).toEqual(["background-b", "background-a"]);
    const { rows } = await applicationPool.query(
      "SELECT count(*)::int AS jobs FROM pgboss.job WHERE id = ANY($1::uuid[])",
      [[first, joined]]
    );
    expect(rows).toEqual([{ jobs: 2 }]);
  });

  it("fetches newer reader jobs first, preserving FIFO within a band and serial execution", async () => {
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    await queue.enqueueCharacterEvidence("older-background", { priority: 0 });
    await queue.enqueueCharacterEvidence("reader-first", { priority: 30 });
    await queue.enqueueCharacterEvidence("reader-second", { priority: 30 });
    const delivered: string[] = [];
    let active = 0;
    let peak = 0;
    await queue.workCharacterEvidence(async (job) => {
      active += 1;
      peak = Math.max(peak, active);
      delivered.push(job.runId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    });
    await eventually(async () => delivered.length === 3 && active === 0);
    expect(delivered).toEqual([
      "reader-first",
      "reader-second",
      "older-background"
    ]);
    expect(peak).toBe(1);
  });

  it("persists only explicit public job fields for every collection delivery", async () => {
    // Break caught: private identity or wider metadata could survive in job JSON.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const widerKey = {
      ...key,
      ownerId: "nested-owner",
      profileGuess: "nested-profile"
    };
    const privateFields = {
      rootCharacter: { ownerId: "root-owner", profileGuess: "root-profile" },
      ownerId: "private-owner",
      profileGuess: "private-profile"
    };
    const discoveryJobId = await queue.enqueue({
      ...privateFields,
      runId: "privacy-discovery",
      key: widerKey
    });
    const continuationJobId = await queue.enqueue({
      ...privateFields,
      runId: "privacy-discovery",
      key: widerKey,
      continuation: true
    });
    const fingerprintJobId = await queue.enqueueFingerprintAdmission(
      "privacy-fingerprint"
    );
    const meta = {
      ...privateFields,
      runId: "wrong-run",
      mode: "full" as const,
      correlationId: "safe-correlation",
      enqueuedAt: "2026-10-01T12:00:00.000Z"
    };
    const evidenceJobId = await queue.enqueueCharacterEvidence(
      "privacy-evidence",
      meta
    );
    const { rows } = await applicationPool.query<{ id: string; data: unknown }>(
      "SELECT id::text, data FROM pgboss.job WHERE id = ANY($1::uuid[])",
      [[discoveryJobId, continuationJobId, fingerprintJobId, evidenceJobId]]
    );
    const payloads = new Map(rows.map(({ id, data }) => [id, data]));
    expect(payloads.size).toBe(4);
    expect(payloads.get(discoveryJobId)).toEqual({
      runId: "privacy-discovery",
      key
    });
    expect(payloads.get(continuationJobId)).toEqual({
      runId: "privacy-discovery",
      key,
      continuation: true
    });
    expect(payloads.get(fingerprintJobId)).toEqual({
      runId: "privacy-fingerprint"
    });
    expect(payloads.get(evidenceJobId)).toEqual({
      runId: "privacy-evidence",
      mode: "full",
      correlationId: "safe-correlation",
      enqueuedAt: "2026-10-01T12:00:00.000Z"
    });
  });

  it("upgrades deployed standard and stately queues to exclusive without losing work", async () => {
    // Break caught: createQueue is a no-op for deployed queues and updateQueue
    // cannot change policy, leaving singleton-key enqueue retries duplicated.
    const runId = "00000000-0000-4000-8000-000000000020";
    const admissionRunId = "00000000-0000-4000-8000-000000000021";
    const legacy = new PgBoss(connectionString);
    cleanup.push(() => legacy.stop({ graceful: false, timeout: 1_000 }));
    await legacy.start();
    await legacy.createQueue(queueName, { policy: "standard" });
    await legacy.createQueue(fingerprintAdmissionQueueName, {
      policy: "stately"
    });
    const legacyJobIds = await Promise.all([
      legacy.send(queueName, { runId, key }, { singletonKey: runId }),
      legacy.send(queueName, { runId, key }, { singletonKey: runId })
    ]);
    expect(new Set(legacyJobIds).size).toBe(2);
    const legacyAdmissionId = await legacy.send(
      fingerprintAdmissionQueueName,
      { runId: admissionRunId },
      { singletonKey: admissionRunId }
    );
    await legacy.stop({ graceful: false, timeout: 1_000 });

    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();

    const deployedQueues = await applicationPool.query<{
      name: string;
      policy: string;
    }>(
      `SELECT name, policy
       FROM pgboss.queue
       WHERE name = ANY($1)
       ORDER BY name`,
      [[queueName, fingerprintAdmissionQueueName]]
    );
    expect(deployedQueues.rows).toEqual([
      { name: queueName, policy: "exclusive" },
      { name: fingerprintAdmissionQueueName, policy: "exclusive" }
    ]);

    const runnableJobs = await applicationPool.query<{
      id: string;
      name: string;
      policy: string;
    }>(
      `SELECT id::text, name, policy
       FROM pgboss.job
       WHERE name = ANY($1)
         AND state IN ('created', 'retry', 'active')
       ORDER BY name`,
      [[queueName, fingerprintAdmissionQueueName]]
    );
    expect(runnableJobs.rows).toEqual([
      {
        id: expect.any(String),
        name: queueName,
        policy: "exclusive"
      },
      {
        id: legacyAdmissionId,
        name: fingerprintAdmissionQueueName,
        policy: "exclusive"
      }
    ]);

    const recoveredId = await queue.enqueue({ runId, key });
    expect(legacyJobIds).toContain(recoveredId);
    const duplicateCount = await applicationPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pgboss.job
       WHERE name = $1 AND singleton_key = $2
         AND state IN ('created', 'retry', 'active')`,
      [queueName, runId]
    );
    expect(duplicateCount.rows[0]?.count).toBe("1");
  });

  it("reads each queue's waiting depth and oldest age from pg-boss itself", async () => {
    // The fakes cannot say whether this SQL runs against pg-boss's real
    // schema; a renamed column or state would otherwise surface only as a
    // queue_depth_failed line in production.
    const boss = new PgBoss(connectionString);
    cleanup.push(() => boss.stop({ graceful: false, timeout: 1_000 }));
    await boss.start();
    await boss.createQueue(queueName);
    // Distinct singleton keys: the queue is exclusive once an earlier test
    // has upgraded it, and exclusive admits one waiting job per key.
    await boss.send(queueName, { runId: "a", key }, { singletonKey: "a" });
    await boss.send(queueName, { runId: "b", key }, { singletonKey: "b" });
    await applicationPool.query(
      "UPDATE pgboss.job SET created_on = now() - interval '90 seconds' WHERE name = $1 AND data->>'runId' = 'a'",
      [queueName]
    );

    const queues = await readQueueDepths(applicationPool);

    expect(queues[queueName]?.depth).toBe(2);
    expect(queues[queueName]?.oldestWaitMs).toBeGreaterThanOrEqual(90_000);
    expect(queues[queueName]?.oldestWaitMs).toBeLessThan(120_000);
    expect(queues[characterEvidenceQueueName]).toEqual({
      depth: 0,
      oldestWaitMs: null,
      ready: 0,
      deferred: 0,
      active: 0,
      oldestReadyWaitMs: null
    });
    expect(JSON.stringify(queues)).not.toContain(key.name);
  });

  it("splits the waiting depth into ready, deferred and active jobs (#876)", async () => {
    // Break caught: a job deferred by a points refusal (start_after in the
    // future) counted as runnable backlog, its wait ran from enqueue, and
    // nothing said whether the single evidence slot was busy.
    const boss = new PgBoss(connectionString);
    cleanup.push(() => boss.stop({ graceful: false, timeout: 1_000 }));
    await boss.start();
    await boss.createQueue(characterEvidenceQueueName);
    const ids: Record<string, string> = {};
    for (const job of ["ready", "deferred", "active"]) {
      const id = await boss.send(
        characterEvidenceQueueName,
        { runId: job, key },
        { singletonKey: `singleton-${job}` }
      );
      ids[job] = id!;
    }
    // Enqueued two hours ago, runnable for 45 s: the ready wait counts from
    // start_after, not from enqueue.
    await applicationPool.query(
      `UPDATE pgboss.job
       SET created_on = now() - interval '2 hours',
           start_after = now() - interval '45 seconds'
       WHERE id = $1`,
      [ids.ready]
    );
    // Older still, but retried an hour ahead the way a points refusal defers
    // it: waiting, yet neither ready nor the oldest ready wait.
    await applicationPool.query(
      `UPDATE pgboss.job
       SET state = 'retry',
           created_on = now() - interval '3 hours',
           start_after = now() + interval '1 hour'
       WHERE id = $1`,
      [ids.deferred]
    );
    await applicationPool.query(
      "UPDATE pgboss.job SET state = 'active', started_on = now() WHERE id = $1",
      [ids.active]
    );

    const queues = await readQueueDepths(applicationPool);
    const evidence = queues[characterEvidenceQueueName]!;

    expect(evidence).toMatchObject({
      depth: 2,
      ready: 1,
      deferred: 1,
      active: 1
    });
    expect(evidence.oldestWaitMs).toBeGreaterThanOrEqual(3 * 3_600_000);
    expect(evidence.oldestReadyWaitMs).toBeGreaterThanOrEqual(45_000);
    expect(evidence.oldestReadyWaitMs).toBeLessThan(120_000);

    // Only the active job left: the slot is busy, nothing waits, and both
    // ages are absent rather than 0 (SQL GREATEST would have made them 0).
    await applicationPool.query(
      "DELETE FROM pgboss.job WHERE id = ANY($1::uuid[])",
      [[ids.ready, ids.deferred]]
    );
    expect(
      (await readQueueDepths(applicationPool))[characterEvidenceQueueName]
    ).toEqual({
      depth: 0,
      oldestWaitMs: null,
      ready: 0,
      deferred: 0,
      active: 1,
      oldestReadyWaitMs: null
    });
    const serialized = JSON.stringify(queues);
    expect(serialized).not.toContain(key.name);
    expect(serialized).not.toContain("singleton-");
  });

  it("delivers one job once across two concurrent worker processes", async () => {
    // Break caught: separate workers could both execute the same durable job.
    const first = createDiscoveryQueue({ connectionString });
    const second = createDiscoveryQueue({ connectionString });
    cleanup.push(
      () => first.stop({ graceful: false, timeoutMs: 1_000 }),
      () => second.stop({ graceful: false, timeoutMs: 1_000 })
    );
    await Promise.all([first.start(), second.start()]);

    let invocationCount = 0;
    let resolveHandled!: () => void;
    const handled = new Promise<void>((resolve) => {
      resolveHandled = resolve;
    });
    const consume = async () => {
      invocationCount += 1;
      resolveHandled();
    };
    await Promise.all([first.work(consume), second.work(consume)]);

    const jobId = await first.enqueue({
      runId: "00000000-0000-4000-8000-000000000001",
      key
    });
    await handled;

    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();
    await eventually(async () => {
      const [job] = await inspector.findJobs(queueName, { id: jobId });
      return job?.state === "completed";
    });

    expect(invocationCount).toBe(1);
  });

  it("runs two characters' cycles at once, and one character's one at a time (#842)", async () => {
    // Break caught: a third slot, a slot shared by one character's runs, or a
    // run left out for good because its group was busy when it was queued.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    cleanup.push(async () => releases.forEach((release) => release()));
    await queue.work(async ({ runId }) => {
      started.push(runId);
      await new Promise<void>((resolve) => releases.set(runId, resolve));
    });
    const runIdOf = (index: number) =>
      `00000000-0000-4000-8000-00000000842${index}`;
    const [first, sameCharacter, second, third] = [1, 2, 3, 4].map(runIdOf) as [
      string,
      string,
      string,
      string
    ];

    await queue.enqueue({ runId: first, key });
    await eventually(async () => started.length === 1);
    await queue.enqueue({ runId: sameCharacter, key });
    await queue.enqueue({ runId: second, key: { ...key, name: "second" } });
    await eventually(async () => started.length === 2);
    await queue.enqueue({ runId: third, key: { ...key, name: "third" } });
    // Two polls of a slot, were one free.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(started).toEqual([first, second]);

    // The second slot frees, but not the character the oldest job is for.
    releases.get(second)!();
    await eventually(async () => started.length === 3);
    expect(started).toEqual([first, second, third]);
    releases.get(first)!();
    await eventually(async () => started.length === 4);
    expect(started.at(-1)).toBe(sameCharacter);
    releases.get(third)!();
    releases.get(sameCharacter)!();
  });

  it("starts a waiting search before older continuations, but not past their limit (#1036)", async () => {
    // Break caught: a new search queued behind other characters' follow-up
    // cycles; a continuation that never gets its turn back; and a limit that
    // counts a retry's backoff, or reaches a job already claimed.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const runIdOf = (index: number) =>
      `00000000-0000-4000-8000-00000001036${index}`;
    const add = (index: number, continuation: boolean) =>
      queue.enqueue({
        runId: runIdOf(index),
        key: { ...key, name: `waiting${index}` },
        ...(continuation ? { continuation: true as const } : {})
      });
    const aged = await add(1, true);
    const recent = await add(2, true);
    const backedOff = await add(3, true);
    const claimed = await add(4, true);
    const queued = async () =>
      (
        await applicationPool.query<{ id: string; priority: number }>(
          `SELECT id, priority FROM pgboss.job WHERE name = $1
           ORDER BY priority DESC, created_on, id`,
          [queueName]
        )
      ).rows;
    const search = await add(5, false);
    expect((await queued())[0]).toEqual({ id: search, priority: 10 });

    await applicationPool.query(
      `UPDATE pgboss.job SET
         created_on = created_on - interval '1 hour',
         start_after = CASE id
           WHEN $1::uuid THEN now() - $4 * interval '1 millisecond'
           WHEN $2::uuid THEN now() - $4 * interval '1 millisecond'
           ELSE now() - ($4 - 30000) * interval '1 millisecond' END,
         state = (CASE id WHEN $2::uuid THEN 'active'
           WHEN $3::uuid THEN 'retry' ELSE 'created' END)::pgboss.job_state
       WHERE name = $5 AND id <> $6::uuid`,
      [aged, claimed, backedOff, CONTINUATION_MAX_YIELD_MS, queueName, search]
    );
    const nextSearch = await add(6, false);
    expect((await queued()).map(({ id }) => id)).toEqual([
      aged,
      search,
      nextSearch,
      ...[recent, backedOff, claimed]
    ]);
  });

  it("aborts both discovery cycles on shutdown and waits for each to unwind (#842)", async () => {
    // Break caught: a stop that tracks one cycle, and lets the runtime close
    // its pool while the other is still releasing its reservation.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let claimed = 0;
    const unwound: string[] = [];
    await queue.work(
      async ({ runId }, context) =>
        new Promise<void>((resolve) => {
          claimed += 1;
          context.signal.addEventListener(
            "abort",
            () =>
              setTimeout(() => {
                unwound.push(runId);
                resolve();
              }, 250),
            { once: true }
          );
        })
    );
    const runIds = ["1", "2"].map(
      (suffix) => `00000000-0000-4000-8000-00000008420${suffix}`
    );
    for (const [index, runId] of runIds.entries())
      await queue.enqueue({
        runId,
        key: { ...key, name: index === 0 ? "drainone" : "draintwo" }
      });
    await eventually(async () => claimed === 2);

    await queue.stop({ graceful: true, timeoutMs: 8_000, abortGraceMs: 100 });

    expect(unwound.sort()).toEqual(runIds);
  });

  it("deduplicates repeated enqueue for one public run id", async () => {
    // Break caught: enqueue retries could create multiple durable deliveries for one run.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const payload = {
      runId: "00000000-0000-4000-8000-000000000006",
      key
    };

    const [first, second] = await Promise.all([
      queue.enqueue(payload),
      queue.enqueue(payload)
    ]);

    expect(first).toBe(second);
    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();
    await expect(
      inspector.findJobs(queueName, { id: first })
    ).resolves.toHaveLength(1);
  });

  it("keeps one private admission job across concurrent restarted queues", async () => {
    // Break caught: startup recovery could create an extra private admission
    // delivery after another worker already persisted the same singleton key.
    const runId = "00000000-0000-4000-8000-000000000010";
    const first = createDiscoveryQueue({ connectionString });
    cleanup.push(() => first.stop({ graceful: false, timeoutMs: 1_000 }));
    await first.start();
    await first.enqueueFingerprintAdmission(runId);
    await first.stop({ graceful: false, timeoutMs: 1_000 });

    const restarted = createDiscoveryQueue({ connectionString });
    const replica = createDiscoveryQueue({ connectionString });
    cleanup.push(
      () => restarted.stop({ graceful: false, timeoutMs: 1_000 }),
      () => replica.stop({ graceful: false, timeoutMs: 1_000 })
    );
    await Promise.all([restarted.start(), replica.start()]);
    await Promise.all([
      restarted.enqueueFingerprintAdmission(runId),
      replica.enqueueFingerprintAdmission(runId)
    ]);

    const rows = await applicationPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pgboss.job
       WHERE name = $1 AND singleton_key = $2 AND state IN ('created', 'active')`,
      [fingerprintAdmissionQueueName, runId]
    );
    expect(rows.rows[0]?.count).toBe("1");
  });

  it("keeps repeated maintenance scheduling idempotent", async () => {
    // Break caught: restarts or replicas could create duplicate cleanup schedules.
    const queue = createDiscoveryQueue({ connectionString });
    const replica = createDiscoveryQueue({ connectionString });
    cleanup.push(
      () => queue.stop({ graceful: false, timeoutMs: 1_000 }),
      () => replica.stop({ graceful: false, timeoutMs: 1_000 })
    );
    await Promise.all([queue.start(), replica.start()]);

    await queue.scheduleMaintenanceCleanup(async () => {});
    await replica.scheduleMaintenanceCleanup(async () => {});

    const schedules = await applicationPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pgboss.schedule WHERE name = $1",
      [maintenanceQueueName]
    );
    expect(schedules.rows[0]?.count).toBe("1");
  });

  it.each(["web", "worker"] as const)(
    "enqueues from the web and runs cron on the worker when the %s starts first",
    async (first) => {
      // Break caught: an enqueue-only web that needed the worker's internal
      // cron queue, or that left the schema half built for it, would fail
      // whichever service lost the deploy race.
      const database = `start_order_${first}`;
      await applicationPool.query(`CREATE DATABASE ${database}`);
      const url = new URL(connectionString);
      url.pathname = `/${database}`;
      const pool = new Pool({ connectionString: url.toString() });
      cleanup.push(() => pool.end());
      const cronState = async () =>
        (
          await pool.query<{ fired: boolean; cronQueue: boolean }>(
            `SELECT (SELECT cron_on IS NOT NULL FROM pgboss.version) AS fired,
               EXISTS (
                 SELECT 1 FROM pgboss.queue WHERE name = '__pgboss__send-it'
               ) AS "cronQueue"`
          )
        ).rows[0];

      const web = createDiscoveryQueue({
        connectionString: url.toString(),
        enqueueOnly: true
      });
      const worker = createDiscoveryQueue({ connectionString: url.toString() });
      cleanup.push(
        () => web.stop({ graceful: false, timeoutMs: 1_000 }),
        () => worker.stop({ graceful: false, timeoutMs: 1_000 })
      );
      const handled: string[] = [];
      const startWorker = async () => {
        await worker.start();
        await worker.scheduleMaintenanceCleanup(async () => {});
        await worker.work(async ({ runId }) => {
          handled.push(runId);
        });
      };

      if (first === "worker") await startWorker();
      await web.start();
      if (first === "web")
        expect(await cronState()).toEqual({ fired: false, cronQueue: false });
      await web.enqueue({ runId: "from-the-web", key });
      if (first === "web") await startWorker();

      await eventually(async () => handled.length === 1);
      expect(handled).toEqual(["from-the-web"]);
      await eventually(async () => (await cronState())?.fired === true);
    }
  );

  it("moves a job through created, active, retry, and failed states", async () => {
    // Break caught: failed work could bypass retry or exceed the five-attempt bound.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();

    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();
    const jobId = await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000002",
      key
    });
    await expect(inspector.findJobs(queueName, { id: jobId })).resolves.toEqual(
      [expect.objectContaining({ state: "created", retryLimit: 4 })]
    );

    let attempts = 0;
    let releaseFirst!: () => void;
    const firstClaimed = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const firstBlock = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });
    cleanup.push(async () => unblockFirst());
    await queue.work(async () => {
      attempts += 1;
      if (attempts === 1) {
        releaseFirst();
        await firstBlock;
      }
      throw new Error("controlled_failure");
    });
    await firstClaimed;
    await expect(inspector.findJobs(queueName, { id: jobId })).resolves.toEqual(
      [expect.objectContaining({ state: "active" })]
    );
    unblockFirst();

    await eventually(async () => {
      const [job] = await inspector.findJobs(queueName, { id: jobId });
      return job?.state === "retry";
    });
    // The backoff would wait 1, 2, 4 and then 8 seconds between attempts.
    // Bring each scheduled retry forward instead of sleeping through it: this
    // test is about the states and the attempt bound, and the stored backoff
    // options are asserted below.
    await eventually(async () => {
      await applicationPool.query(
        `UPDATE pgboss.job SET start_after = now()
         WHERE name = $1 AND id = $2 AND state = 'retry'`,
        [queueName, jobId]
      );
      const [job] = await inspector.findJobs(queueName, { id: jobId });
      return job?.state === "failed";
    });

    const [failed] = await inspector.findJobs(queueName, { id: jobId });
    expect(failed).toMatchObject({
      state: "failed",
      retryCount: 4,
      retryLimit: 4,
      expireInSeconds: 1_800,
      retryBackoff: true,
      retryDelayMax: 1_800
    });
    expect(attempts).toBe(5);
  });

  it("provides durable attempt metadata and cancellation to work", async () => {
    // Break caught: the handler could not distinguish a final delivery or observe shutdown.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let observed:
      { attempt: number; maxAttempts: number; aborted: boolean } | undefined;
    let handled!: () => void;
    const complete = new Promise<void>((resolve) => {
      handled = resolve;
    });
    await queue.work(async (_payload, context) => {
      if (!context) {
        observed = { attempt: 0, maxAttempts: 0, aborted: false };
        handled();
        return;
      }
      observed = {
        attempt: context.attempt,
        maxAttempts: context.maxAttempts,
        aborted: context.signal.aborted
      };
      handled();
    });

    await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000007",
      key
    });
    await complete;

    expect(observed).toEqual({ attempt: 1, maxAttempts: 5, aborted: false });
  });

  it("schedules retry no earlier than a longer upstream Retry-After", async () => {
    // Break caught: pg-boss backoff could retry before the application-owned upstream delay.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();

    let failedAt = 0;
    await queue.work(async () => {
      failedAt = Date.now();
      throw Object.assign(new Error("discovery_retryable"), {
        retryable: true,
        retryAfterMs: 5_000
      });
    });
    const jobId = await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000004",
      key
    });

    await eventually(async () => {
      const [job] = await inspector.findJobs(queueName, { id: jobId });
      return job?.state === "retry";
    });
    const [retrying] = await inspector.findJobs(queueName, { id: jobId });
    expect(retrying!.startAfter.getTime()).toBeGreaterThanOrEqual(
      failedAt + 4_900
    );
  });

  it("schedules an evidence retry no earlier than the requested delay", async () => {
    // Break caught: workCharacterEvidence ignored retryAfterMs entirely, so a
    // points-budget refusal retried on the 1-second backoff, straight into
    // another refusal, and burned every attempt in seconds.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();

    let failedAt = 0;
    await queue.workCharacterEvidence(async () => {
      failedAt = Date.now();
      throw Object.assign(new Error("evidence_points_budget_low"), {
        retryable: true,
        retryAfterMs: 5_000
      });
    });
    const jobId = await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000009",
      { priority: 30 }
    );

    await eventually(async () => {
      const [job] = await inspector.findJobs(characterEvidenceQueueName, {
        id: jobId
      });
      return job?.state === "retry";
    });
    const [retrying] = await inspector.findJobs(characterEvidenceQueueName, {
      id: jobId
    });
    expect(retrying!.priority).toBe(30);
    expect(retrying!.startAfter.getTime()).toBeGreaterThanOrEqual(
      failedAt + 4_900
    );
  });

  it("leaves retry backoff and a points deferral out of an evidence attempt's slot wait", async () => {
    // Break caught: a wait counted from the first enqueue makes a planned
    // deferral look like a busy worker (#889). Run on real pg-boss, because
    // the figure rests on how it moves start_after when a job is retried.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();

    const deferralMs = 3_000;
    const attempts: Array<{ slotWaitMs: unknown; start: number; end: number }> =
      [];
    await queue.workCharacterEvidence(async (_payload, context) => {
      const start = performance.now();
      const { slotWaitMs } = context;
      if (context.attempt < 3) {
        // Longer than the tolerance below, so counting an earlier attempt's
        // own work would fail too.
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      attempts.push({ slotWaitMs, start, end: performance.now() });
      if (context.attempt === 1) throw new Error("plain_failure");
      if (context.attempt === 2) {
        throw Object.assign(new Error("evidence_points_budget_low"), {
          retryable: true,
          retryAfterMs: deferralMs
        });
      }
    });
    const enqueuedAt = performance.now();
    await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000889"
    );
    await eventually(async () => attempts.length === 3);

    const [first, afterBackoff, afterDeferral] = attempts;
    for (const { slotWaitMs } of attempts) {
      expect(slotWaitMs).toEqual(expect.any(Number));
      expect(slotWaitMs).toBeGreaterThanOrEqual(0);
    }
    // Bounded by what this process saw, less the planned delay, so a slow
    // machine widens the bound with the wait. 50 ms covers rounding.
    expect(first!.slotWaitMs).toBeLessThanOrEqual(
      first!.start - enqueuedAt + 50
    );
    // The first backoff is at least the queue's one-second retry delay.
    expect(afterBackoff!.slotWaitMs).toBeLessThanOrEqual(
      afterBackoff!.start - first!.end - 1_000 + 50
    );
    expect(afterDeferral!.slotWaitMs).toBeLessThanOrEqual(
      afterDeferral!.start - afterBackoff!.end - deferralMs + 50
    );
  });

  it("counts the time an evidence job waits behind a busy slot", async () => {
    // Break caught: reading the wait from the wrong pair of times would hide
    // real contention, which is what the figure is for (#889).
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.push(async () => release());
    const waits = new Map<string, unknown>();
    await queue.workCharacterEvidence(async (payload, context) => {
      waits.set(payload.runId, context.slotWaitMs);
      if (payload.runId === "slot-holder") await blocked;
    });
    await queue.enqueueCharacterEvidence("slot-holder");
    await eventually(async () => waits.has("slot-holder"));

    await queue.enqueueCharacterEvidence("slot-waiter");
    const queuedAt = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const heldForMs = performance.now() - queuedAt;
    release();
    await eventually(async () => waits.has("slot-waiter"));

    expect(waits.get("slot-waiter")).toBeGreaterThanOrEqual(heldForMs - 50);
  });

  it("does not round a fractional application retry directive", async () => {
    // Break caught: the adapter could independently round milliseconds and change the schedule.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();

    await queue.work(async () => {
      throw Object.assign(new Error("invalid_fractional_retry_directive"), {
        retryable: true,
        retryAfterMs: 1_500
      });
    });
    const jobId = await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000008",
      key
    });

    await eventually(async () => {
      const [job] = await inspector.findJobs(queueName, { id: jobId });
      return job?.state === "retry";
    });
    const [retrying] = await inspector.findJobs(queueName, { id: jobId });
    expect(retrying).toMatchObject({
      retryDelay: 1,
      retryBackoff: true,
      retryDelayMax: 1_800
    });
  });

  it("gracefully drains claimed work before stopping", async () => {
    // Break caught: shutdown could return an in-flight job to the queue before its drain window.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.push(async () => release());
    let claimed!: () => void;
    const started = new Promise<void>((resolve) => {
      claimed = resolve;
    });
    await queue.work(async () => {
      claimed();
      await blocked;
    });
    const jobId = await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000005",
      key
    });
    await started;

    let stopped = false;
    const stopping = queue
      .stop({ graceful: true, timeoutMs: 5_000 })
      .then(() => {
        stopped = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    release();
    await stopping;

    const inspector = new PgBoss(connectionString);
    cleanup.push(() => inspector.stop({ graceful: false, timeout: 1_000 }));
    await inspector.start();
    await expect(inspector.findJobs(queueName, { id: jobId })).resolves.toEqual(
      [expect.objectContaining({ state: "completed" })]
    );
  });

  it("waits for an aborted handler after the drain timeout", async () => {
    // Break caught: runtime could close its pool while aborted work still unwinds.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let started!: () => void;
    const claimed = new Promise<void>((resolve) => {
      started = resolve;
    });
    let abortObserved = false;
    let handlerFinished = false;
    let persistenceError: unknown;
    const repositories = createPostgresRepositories(applicationPool);
    const run = await repositories.runs.createOrReuse(
      { region: "eu", realm: "silvermoon", name: "abort-root" },
      "anonymous"
    );
    const handler = createDiscoveryJobHandler({
      repositories,
      requestCap: 12,
      gateway: {
        async getCharacter(_key, signal) {
          started();
          await new Promise<void>((resolve) => {
            signal?.addEventListener(
              "abort",
              () => {
                abortObserved = true;
                setTimeout(resolve, 250);
              },
              { once: true }
            );
          });
          try {
            await applicationPool.query("SELECT pg_sleep(0.1)");
          } catch (error) {
            persistenceError = error;
          }
          return {
            key: { region: "eu", realm: "silvermoon", name: "abort-root" },
            displayName: "Abort Root",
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
        }
      }
    });
    await queue.work(async (payload, context) => {
      try {
        await handler.execute(payload.runId, context);
      } finally {
        handlerFinished = true;
      }
    });
    await queue.enqueue({
      runId: run.id,
      key
    });
    await claimed;

    await queue.stop({ graceful: true, timeoutMs: 1_000 });

    expect(abortObserved).toBe(true);
    expect(handlerFinished).toBe(true);
    expect(persistenceError).toBeUndefined();
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "running",
      snapshotId: null,
      errorCode: null
    });
    await expect(
      repositories.snapshots.getCurrent(run.rootKey)
    ).resolves.toBeNull();
    await expect(
      repositories.negativeCache.find(run.rootKey)
    ).resolves.toBeNull();
  });

  it("aborts claimed work early instead of at the end of the drain budget", async () => {
    // Break caught: #306. The abort only ever landed as the drain budget
    // expired, by which time the platform's own kill was due, so the handler's
    // release path never ran on a deploy. The grace is what it may spend
    // waiting; everything after it belongs to the release.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let claim!: () => void;
    const claimed = new Promise<void>((resolve) => {
      claim = resolve;
    });
    let stopRequestedAt = 0;
    let abortedAfterMs: number | null = null;
    await queue.work(
      async (_payload, context) =>
        new Promise<void>((resolve) => {
          claim();
          context.signal.addEventListener(
            "abort",
            () => {
              abortedAfterMs = Date.now() - stopRequestedAt;
              resolve();
            },
            { once: true }
          );
        })
    );
    await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000030",
      key
    });
    await claimed;

    stopRequestedAt = Date.now();
    await queue.stop({ graceful: true, timeoutMs: 8_000, abortGraceMs: 100 });

    expect(abortedAfterMs).not.toBeNull();
    // pg-boss floors its own stop timeout at a second, so the grace cannot be
    // shorter than that. The budget it must not consume is the other 7.
    expect(abortedAfterMs!).toBeLessThan(4_000);
  });

  it("fails within a second bounded window when aborted work does not settle", async () => {
    // Break caught: a non-cooperative handler could make shutdown wait forever.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();
    let claimed!: () => void;
    const started = new Promise<void>((resolve) => {
      claimed = resolve;
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished!: () => void;
    const handlerFinished = new Promise<void>((resolve) => {
      finished = resolve;
    });
    await queue.work(async () => {
      claimed();
      await blocked;
      finished();
    });
    await queue.enqueue({
      runId: "00000000-0000-4000-8000-000000000009",
      key
    });
    await started;
    const watchdog = setTimeout(release, 4_000);
    const startedAt = Date.now();
    let failure: unknown;

    try {
      await queue.stop({ graceful: true, timeoutMs: 1_000 });
    } catch (error) {
      failure = error;
    } finally {
      release();
      await handlerFinished;
      clearTimeout(watchdog);
    }

    expect(failure).toMatchObject({
      name: "DiscoveryQueueStopTimeoutError",
      code: "discovery_queue_stop_timeout"
    });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it("tells an evidence job still in flight from one nothing will run again", async () => {
    // Break caught: #305. A run whose worker is killed stays `running` for
    // ever, and only the job behind it can say whether anything is still
    // working on it. A completed, cancelled or archived job means nothing is.
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: false, timeoutMs: 1_000 }));
    await queue.start();

    const waiting = await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000030"
    );
    // A worker holds this one right now. It is also what a killed worker
    // leaves behind until `expireInSeconds` elapses, which is why recovery
    // must not treat `active` as settled.
    const claimed = await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000031"
    );
    const failed = await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000032"
    );
    const cancelled = await queue.enqueueCharacterEvidence(
      "00000000-0000-4000-8000-000000000033"
    );
    await applicationPool.query(
      `UPDATE pgboss.job SET state = 'active', started_on = now()
       WHERE name = $1 AND id = $2::uuid`,
      [characterEvidenceQueueName, claimed]
    );
    await applicationPool.query(
      `UPDATE pgboss.job SET state = 'failed', completed_on = now()
       WHERE name = $1 AND id = $2::uuid`,
      [characterEvidenceQueueName, failed]
    );
    await applicationPool.query(
      `UPDATE pgboss.job SET state = 'cancelled', completed_on = now()
       WHERE name = $1 AND id = $2::uuid`,
      [characterEvidenceQueueName, cancelled]
    );
    // Never enqueued at all: what an archived or purged job looks like.
    const archived = "00000000-0000-4000-8000-000000000034";

    await expect(
      queue.settledEvidenceJobIds([
        waiting,
        claimed,
        failed,
        cancelled,
        archived
      ])
    ).resolves.toEqual([failed, cancelled, archived]);
  });

  it("reads when a run deferred for the hourly allowance may start again (#853)", async () => {
    // Pins the pg-boss contract the page's wait time rests on: the real
    // refusal path sets the delay, and `start_after` is where it lands.
    const repositories = createPostgresRepositories(applicationPool);
    const run = async (
      name: string,
      limitation: string | null,
      mode: "tier_search" | "full" = "tier_search"
    ) => {
      const result = await applicationPool.query<{ id: string }>(
        `INSERT INTO character_evidence_runs
           (region, realm_slug, normalized_name, mode, status, origin,
            limitation_code, tier_search_raid_id)
         VALUES ('eu', 'silvermoon', $1, $3, 'queued', 'tier_search', $2, $4)
         RETURNING id`,
        [name, limitation, mode, mode === "tier_search" ? "raid" : null]
      );
      return result.rows[0]!.id;
    };
    const queue = createDiscoveryQueue({ connectionString });
    cleanup.push(() => queue.stop({ graceful: true, timeoutMs: 5_000 }));
    await queue.start();
    const deferred = await run("waitdeferred", null);
    const jobId = await queue.enqueueCharacterEvidence(deferred);
    await repositories.evidence.markEnqueued(deferred, jobId);
    const collecting = await run("waitcollecting", null);
    const jobless = await run("waitjobless", "points_budget_low");
    const ordinary = await run("waitordinary", "points_budget_low", "full");
    await repositories.evidence.markEnqueued(
      ordinary,
      await queue.enqueueCharacterEvidence(ordinary)
    );
    const malformed = await run("waitmalformed", "points_budget_low");
    await applicationPool.query(
      "UPDATE character_evidence_runs SET queue_job_id = 'not-a-uuid' WHERE id = $1",
      [malformed]
    );
    const ended = await run("waitended", "points_budget_low");
    await applicationPool.query(
      "UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1",
      [ended]
    );

    const waits = () =>
      repositories.evidenceWaits!.allowanceWaits([
        deferred,
        collecting,
        jobless,
        malformed,
        ended,
        ordinary
      ]);
    // While the refused attempt still holds the job, it has not been put off.
    let whileActive: readonly unknown[] | undefined;
    let before = 0;
    await queue.workCharacterEvidence(async ({ runId }) => {
      if (runId !== deferred) return;
      await repositories.evidence.recordLimitation(
        deferred,
        "points_budget_low"
      );
      whileActive = await waits();
      before = Date.now();
      throw Object.assign(new Error("evidence_points_budget_low"), {
        retryable: true,
        retryAfterMs: 1_200_000
      });
    });
    await eventually(async () => (await waits()).length > 0);

    expect(whileActive).toEqual([]);
    const found = await waits();
    // Only the search a retry is queued for: one malformed job id costs the
    // others nothing.
    expect(found.map((wait) => wait.runId)).toEqual([deferred]);
    const delay = found[0]!.retryAt!.getTime() - before;
    expect(delay).toBeGreaterThan(1_190_000);
    expect(delay).toBeLessThan(1_230_000);

    // Claimed again: searching from that moment, though the run still carries
    // the refusal until its handler clears it.
    await applicationPool.query(
      "UPDATE pgboss.job SET state = 'active' WHERE name = $1 AND id = $2::uuid",
      [characterEvidenceQueueName, jobId]
    );
    await expect(waits()).resolves.toEqual([]);
    await expect(
      repositories.evidenceWaits!.allowanceWaits([])
    ).resolves.toEqual([]);
  });
});
