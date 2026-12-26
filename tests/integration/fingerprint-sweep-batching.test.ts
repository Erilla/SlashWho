import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDiscoveryJobHandler } from "../../packages/application/src";
import type {
  BlizzardGateway,
  BlizzardRosterCharacter
} from "../../packages/blizzard/src";
import {
  createPostgresRepositories,
  runMigrations,
  type Repositories
} from "../../packages/database/src";
import { startPostgres } from "./postgres";

const REQUEST_CAP = 300;

const rootKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "batchroot"
};

/** `memberaaa`, `memberaab`, ...: canonical order is roster order. */
function memberName(index: number): string {
  const letter = (value: number) => String.fromCharCode(97 + (value % 26));
  return `member${letter(Math.floor(index / 676))}${letter(Math.floor(index / 26))}${letter(index)}`;
}

function rosterOf(length: number): BlizzardRosterCharacter[] {
  return Array.from({ length }, (_unused, index) => ({
    key: { region: "eu", realm: "silvermoon", name: memberName(index) },
    displayName: memberName(index),
    className: "Priest",
    level: 80,
    guild: { name: "Batch Guild", region: "eu", realm: "silvermoon" }
  }));
}

const raiderIo: RaiderIoGateway = {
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
  }
};

/**
 * `sent` holds every request as it goes out. `onRead` runs once a candidate's
 * request has gone out and before it is answered, so it can hold the answer.
 */
function blizzard(
  roster: readonly BlizzardRosterCharacter[],
  matching: ReadonlySet<string>,
  onRead: (name: string) => Promise<void> = async () => {}
) {
  const sent: string[] = [];
  const fingerprint = new Map(
    Array.from({ length: 200 }, (_unused, index) => [index + 1, index])
  );
  const gateway: BlizzardGateway = {
    // The real client reads the root's profile and then the roster.
    async getGuildRoster(_root, _signal, onProfileRequest) {
      await onProfileRequest?.();
      sent.push("profile");
      await onProfileRequest?.();
      sent.push("roster");
      return roster;
    },
    async getGuildRosterByIdentity() {
      return [];
    },
    async getAchievementFingerprint(key, _signal, onProfileRequest) {
      await onProfileRequest?.();
      sent.push(key.name);
      if (!key.name.startsWith("member")) return fingerprint;
      await new Promise((resolve) => setTimeout(resolve, 2));
      await onRead(key.name);
      return matching.has(key.name) ? fingerprint : new Map();
    },
    async getCompletedAchievements() {
      return [];
    }
  };
  return { gateway, sent };
}

/**
 * The sweep's database work, driven through the real handler inside a fenced
 * delivery, which is how the worker runs it (#841).
 */
describe("fingerprint sweep batching", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;

  beforeAll(async () => {
    postgres = await startPostgres();
    await runMigrations(postgres.pool);
  });

  beforeEach(async () => {
    await postgres.pool.query(`
      TRUNCATE TABLE fingerprint_sweep_request_events,
        fingerprint_sweep_reservations, fingerprint_sweep_admissions,
        fingerprint_sweep_states, snapshot_characters, snapshots,
        discovery_runs, characters, suppressed_characters CASCADE;
    `);
  });

  afterAll(async () => {
    await postgres.stop();
  });

  function handlerFor(
    repositories: Repositories,
    blizzardGateway: BlizzardGateway,
    records: Record<string, unknown>[],
    limits: {
      requestCap?: number;
      firstCycleRequestCap?: number;
      hourlyBudget?: number;
    } = {}
  ) {
    const record = (event: Record<string, unknown>) => {
      if (event.event === "discovery_run") records.push(event);
    };
    return createDiscoveryJobHandler({
      repositories,
      gateway: raiderIo,
      blizzardGateway,
      fingerprint: {
        requestCap: limits.requestCap ?? REQUEST_CAP,
        ...(limits.firstCycleRequestCap === undefined
          ? {}
          : { firstCycleRequestCap: limits.firstCycleRequestCap }),
        readConcurrency: 10,
        hourlyBudget: limits.hourlyBudget ?? 28_800,
        cadenceMs: 7 * 24 * 60 * 60 * 1_000,
        minimumCommon: 200,
        minimumIdenticalPercent: 20
      },
      enqueueFingerprintAdmission: async () => {},
      requestCap: 12,
      logger: { info: record, warn: record, error() {} }
    });
  }

  function delivery(signal = new AbortController().signal) {
    return { jobId: randomUUID(), attempt: 1, maxAttempts: 5, signal };
  }

  async function chargedEvents() {
    const events = await postgres.pool.query<{ requested_at: Date }>(
      "SELECT requested_at FROM fingerprint_sweep_request_events"
    );
    const reservations = await postgres.pool.query<{
      used_count: number;
      release_reason: string | null;
    }>(
      `SELECT used_count, release_reason FROM fingerprint_sweep_reservations
       ORDER BY admitted_at`
    );
    return { events: events.rows, reservations: reservations.rows };
  }

  function storedMembers() {
    return postgres.pool
      .query<{ name: string }>(
        `SELECT character.normalized_name AS name
         FROM snapshot_characters membership
         JOIN characters character ON character.id = membership.character_id
         ORDER BY name`
      )
      .then((result) => result.rows.map((row) => row.name));
  }

  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  }

  it("counts the database work of one full 300-request cycle", async () => {
    const pool = new Pool({
      connectionString: postgres.pool.options.connectionString,
      max: 10
    });
    let statements = 0;
    pool.on("connect", (client: PoolClient) => {
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      client.query = ((...args: unknown[]) => {
        statements += 1;
        return query(...args);
      }) as typeof client.query;
    });
    try {
      const repositories = createPostgresRepositories(pool);
      const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
      const matching = new Set([10, 90, 170, 250].map(memberName));
      const upstream = blizzard(rosterOf(400), matching);
      const records: Record<string, unknown>[] = [];
      statements = 0;
      const startedAt = performance.now();

      await handlerFor(repositories, upstream.gateway, records).execute(
        run.id,
        delivery()
      );

      const elapsedMs = Math.round(performance.now() - startedAt);
      expect(upstream.sent).toHaveLength(REQUEST_CAP);
      expect(records).toEqual([
        expect.objectContaining({
          outcome: "snapshot",
          limitationCode: "fingerprint_sweep_capped",
          fingerprintUsedRequests: REQUEST_CAP,
          fingerprintChargedRequests: REQUEST_CAP,
          characterCount: 5
        })
      ]);
      console.info(
        JSON.stringify({
          measurement: "sweep_cycle_database_work",
          dbCalls: records[0]!.dbCalls,
          statements,
          elapsedMs
        })
      );
      // On main at 4507e258 this cycle took 618 calls and
      // 3,412 statements. The bounds leave room for a few more of
      // either, not for one per request.
      expect(records[0]!.dbCalls).toBeLessThan(70);
      expect(statements).toBeLessThan(400);
      const { events, reservations } = await chargedEvents();
      expect(events).toHaveLength(REQUEST_CAP);
      expect(reservations).toEqual([
        { used_count: REQUEST_CAP, release_reason: null }
      ]);
    } finally {
      await pool.end();
    }
  });

  it("publishes a new root after a short first cycle and queues full ones after it", async () => {
    const repositories = createPostgresRepositories(postgres.pool);
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const upstream = blizzard(
      rosterOf(400),
      new Set([memberName(10), memberName(250)])
    );
    const caps = () =>
      postgres.pool
        .query<{ status: string; request_cap: number }>(
          `SELECT status, request_cap FROM fingerprint_sweep_admissions
           ORDER BY queue_order`
        )
        .then((result) =>
          result.rows.map((row) => [row.status, row.request_cap])
        );
    await expect(repositories.snapshots.hasPublished(rootKey)).resolves.toBe(
      false
    );

    await handlerFor(repositories, upstream.gateway, [], {
      firstCycleRequestCap: 50
    }).execute(run.id, delivery());

    expect(upstream.sent).toHaveLength(50);
    await expect(storedMembers()).resolves.toEqual([
      rootKey.name,
      memberName(10)
    ]);
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.toMatchObject({
      state: "partial",
      limitationCode: "fingerprint_sweep_capped"
    });
    await expect(repositories.snapshots.hasPublished(rootKey)).resolves.toBe(
      true
    );
    await expect(caps()).resolves.toEqual([
      ["finished", 50],
      ["waiting", REQUEST_CAP]
    ]);

    // Break caught: a requeued cycle copies the cap of the chain's last
    // admission, which must not be the first cycle's.
    await expect(
      repositories.fingerprintSweeps.admitWaiting(run.id, new Date())
    ).resolves.toEqual({ kind: "admitted" });
    const at = new Date();
    await repositories.fingerprintSweeps.requeueContinuation(run.id, {
      at,
      notBefore: at
    });
    await expect(caps()).resolves.toEqual([
      ["finished", 50],
      ["released", REQUEST_CAP],
      ["waiting", REQUEST_CAP]
    ]);
  });

  it("lists only the active suppressions among the keys asked for", async () => {
    const repositories = createPostgresRepositories(postgres.pool);
    const key = (name: string): CharacterKey => ({ ...rootKey, name });
    const at = new Date("2026-12-24T12:00:00.000Z");
    const { suppressions } = repositories;
    await suppressions.suppress(key("permanent"), "test", null);
    await suppressions.suppress(
      key("current"),
      "test",
      new Date(at.getTime() + 1)
    );
    await suppressions.suppress(key("expired"), "test", at);
    await suppressions.suppress(key("unasked"), "test", null);
    await suppressions.suppress(
      { ...key("elsewhere"), realm: "draenor" },
      "test",
      null
    );

    const listed = await suppressions.listActive(
      ["permanent", "current", "expired", "elsewhere", "never"].map(key),
      at
    );

    expect(listed.map((item) => item.name).sort()).toEqual([
      "current",
      "permanent"
    ]);
    expect(listed).toContainEqual(key("permanent"));
    await expect(suppressions.listActive([], at)).resolves.toEqual([]);
  });

  it("neither fetches nor stores a character suppressed mid-sweep", async () => {
    // Break caught: a check made once for the whole cycle, or a match stored on
    // the strength of the check made before it was read.
    const repositories = createPostgresRepositories(postgres.pool);
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const roster = rosterOf(60);
    const removals = gate();
    const [matched, upcoming, kept] = [5, 55, 7].map(memberName) as [
      string,
      string,
      string
    ];
    const upstream = blizzard(
      roster,
      new Set([matched, upcoming, kept]),
      async (name) => {
        // Later reads wait, so the removals land before the next batch.
        if (name > memberName(25)) await removals.opened;
        if (name !== memberName(25)) return;
        for (const removed of [matched, upcoming]) {
          await repositories.suppressions.suppress(
            { ...rootKey, name: removed },
            "removal",
            null
          );
        }
        removals.open();
      }
    );

    await handlerFor(repositories, upstream.gateway, []).execute(
      run.id,
      delivery()
    );

    expect(upstream.sent).toContain(matched);
    expect(upstream.sent).not.toContain(upcoming);
    await expect(storedMembers()).resolves.toEqual([rootKey.name, kept]);
  });

  it("keeps concurrent sweeps within one hourly budget", async () => {
    // Break caught: blocks charged outside the reservation the admission
    // counted, letting sweeps that overlap spend more than the budget.
    const limits = { requestCap: 40, hourlyBudget: 100 };
    const upstreams = await Promise.all(
      ["rootone", "roottwo", "rootthree"].map(async (name) => {
        const repositories = createPostgresRepositories(postgres.pool);
        const run = await repositories.runs.createOrReuse(
          { ...rootKey, name },
          "anonymous"
        );
        const upstream = blizzard(rosterOf(200), new Set());
        const records: Record<string, unknown>[] = [];
        return {
          upstream,
          records,
          execute: () =>
            handlerFor(repositories, upstream.gateway, records, limits).execute(
              run.id,
              delivery()
            )
        };
      })
    );

    await Promise.all(upstreams.map(({ execute }) => execute()));

    expect(upstreams.map(({ records }) => records[0]?.outcome).sort()).toEqual([
      "fingerprint_admission_waiting",
      "snapshot",
      "snapshot"
    ]);
    const sent = upstreams.flatMap(({ upstream }) => upstream.sent);
    expect(sent).toHaveLength(80);
    expect((await chargedEvents()).events).toHaveLength(80);
  });

  it("keeps a cancelled sweep's unsent requests counted, and publishes nothing", async () => {
    const repositories = createPostgresRepositories(postgres.pool);
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const controller = new AbortController();
    const reason = new DOMException("drain timeout", "AbortError");
    let lastSentAt = 0;
    const upstream = blizzard(
      rosterOf(200),
      new Set([memberName(0)]),
      async (name) => {
        lastSentAt = Date.now();
        if (name === memberName(4)) controller.abort(reason);
      }
    );

    await expect(
      handlerFor(repositories, upstream.gateway, [], {
        requestCap: 40
      }).execute(run.id, delivery(controller.signal))
    ).rejects.toBe(reason);

    const { events, reservations } = await chargedEvents();
    expect(reservations).toEqual([
      { used_count: 23, release_reason: "cancelled" }
    ]);
    expect(events).toHaveLength(23);
    expect(upstream.sent.length).toBeLessThan(events.length);
    // No request leaves the rolling hour before it has been sent for an hour.
    for (const event of events) {
      expect(event.requested_at.getTime()).toBeGreaterThan(lastSentAt);
    }
    await expect(storedMembers()).resolves.toEqual([]);

    // Admission still sees all 23: one short of room for them is refused.
    const next = { ...rootKey, name: "nextroot" };
    const nextRun = await repositories.runs.createOrReuse(next, "anonymous");
    const admission = (hourlyBudget: number) =>
      repositories.fingerprintSweeps.requestAdmission({
        runId: nextRun.id,
        key: next,
        requestCap: 10,
        hourlyBudget,
        cadenceCutoff: new Date(0),
        at: new Date()
      });
    await expect(admission(32)).resolves.toMatchObject({ kind: "waiting" });
    await expect(admission(33)).resolves.toMatchObject({ kind: "admitted" });
  });

  it("counts every request a crashed delivery sent, and refuses it another block", async () => {
    // Break caught: a crash part-way through a block under-counting what was
    // sent, or the superseded process charging and sending on without limit.
    const repositories = createPostgresRepositories(postgres.pool);
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    const stuck = gate();
    const reached = gate();
    // The first process stops answering mid-block and never releases anything.
    const crashed = blizzard(rosterOf(60), new Set(), async (name) => {
      if (name === memberName(4)) reached.open();
      await stuck.opened;
    });
    const first = delivery();
    const crashedExecution = handlerFor(
      repositories,
      crashed.gateway,
      []
    ).execute(run.id, first);
    await reached.opened;

    const atCrash = await chargedEvents();
    expect(atCrash.events).toHaveLength(23);
    expect(crashed.sent.length).toBeLessThanOrEqual(atCrash.events.length);

    const retry = blizzard(rosterOf(60), new Set([memberName(50)]));
    const records: Record<string, unknown>[] = [];
    await handlerFor(repositories, retry.gateway, records).execute(run.id, {
      ...first,
      attempt: 2
    });
    expect(records).toEqual([expect.objectContaining({ outcome: "snapshot" })]);
    expect(retry.sent).toHaveLength(63);

    // The first process was only stalled. It may finish the block it had
    // charged, and nothing beyond that.
    stuck.open();
    await crashedExecution;
    expect(crashed.sent.length).toBeLessThanOrEqual(23);

    const { events } = await chargedEvents();
    expect(events).toHaveLength(23 + 63);
    expect(events.length).toBeGreaterThanOrEqual(
      crashed.sent.length + retry.sent.length
    );
    await expect(storedMembers()).resolves.toEqual([
      rootKey.name,
      memberName(50)
    ]);
  });
});
