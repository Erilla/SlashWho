import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDiscoveryJobHandler } from "../../packages/application/src";
import type { BlizzardGateway } from "../../packages/blizzard/src";
import {
  createPostgresRepositories,
  runMigrations,
  type Repositories
} from "../../packages/database/src";
import { startPostgres } from "./postgres";

/**
 * When a sweep chain sealed, and what the monitor reads for every way a chain
 * can end or pause (#884). The real handler runs against PostgreSQL: a run is
 * complete from its first cycle, so only the stored rows tell the two apart.
 */
describe("sweep chain seal", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;
  let repositories: Repositories;

  beforeAll(async () => {
    postgres = await startPostgres();
    await runMigrations(postgres.pool);
    repositories = createPostgresRepositories(postgres.pool);
  });

  beforeEach(async () => {
    await postgres.pool.query(`
      TRUNCATE TABLE fingerprint_sweep_request_events,
        fingerprint_sweep_reservations, fingerprint_sweep_admissions,
        fingerprint_sweep_states, snapshot_characters, snapshots,
        discovery_runs, characters CASCADE;
    `);
  });

  afterAll(async () => {
    await postgres.stop();
  });

  const rootKey: CharacterKey = {
    region: "eu",
    realm: "silvermoon",
    name: "sealroot"
  };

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

  /** A cycle reads the roster and the root, then candidates up to its cap. */
  function blizzard(rosterSize: number, onCandidate?: () => void) {
    const state = { failing: false };
    const transient = () =>
      Object.assign(new Error("transient"), { kind: "transient" });
    const gateway: BlizzardGateway = {
      async getGuildRoster(_root, _signal, onProfileRequest) {
        if (state.failing) throw transient();
        await onProfileRequest?.();
        return Array.from({ length: rosterSize }, (_unused, index) => ({
          key: {
            region: "eu" as const,
            realm: "silvermoon",
            name: `member${String.fromCharCode(97 + index)}`
          },
          displayName: `member${index}`,
          className: "Priest",
          level: 80,
          guild: { name: "Seal Guild", region: "eu", realm: "silvermoon" }
        }));
      },
      async getGuildRosterByIdentity() {
        return [];
      },
      async getAchievementFingerprint(key, signal, onProfileRequest) {
        await onProfileRequest?.();
        if (key.name === rootKey.name)
          return new Map(
            Array.from({ length: 200 }, (_unused, index) => [index + 1, index])
          );
        onCandidate?.();
        signal?.throwIfAborted();
        return new Map();
      },
      async getCompletedAchievements() {
        return [];
      }
    };
    return { state, gateway };
  }

  const week = 7 * 24 * 60 * 60 * 1_000;

  function handler(
    gateway: BlizzardGateway,
    options: {
      requestCap?: number;
      hourlyBudget?: number;
      cadenceMs?: number;
      repositories?: Repositories;
    } = {}
  ) {
    return createDiscoveryJobHandler({
      repositories: options.repositories ?? repositories,
      gateway: raiderIo,
      blizzardGateway: gateway,
      fingerprint: {
        requestCap: options.requestCap ?? 5,
        hourlyBudget: options.hourlyBudget ?? 1_000,
        cadenceMs: options.cadenceMs ?? week,
        minimumCommon: 200,
        minimumIdenticalPercent: 20
      },
      enqueueFingerprintAdmission: async () => {},
      requestCap: 12
    });
  }

  async function firstCycle(...args: Parameters<typeof handler>) {
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await handler(...args).execute(run.id);
    return run.id;
  }

  async function admit(runId: string, at = new Date()) {
    await expect(
      repositories.fingerprintSweeps.admitWaiting(runId, at)
    ).resolves.toEqual({ kind: "admitted" });
  }

  async function nextCycle(
    runId: string,
    signal?: AbortSignal,
    ...args: Parameters<typeof handler>
  ) {
    await handler(...args).execute(
      runId,
      signal ? { attempt: 1, maxAttempts: 5, signal } : undefined,
      {
        runId,
        key: rootKey,
        enqueuedAt: new Date().toISOString(),
        continuation: true
      }
    );
  }

  async function monitorRun(runId: string) {
    const run = (await repositories.runs.listRecent(50)).find(
      ({ id }) => id === runId
    );
    if (!run) throw new Error("run_not_listed");
    return run;
  }

  const sweepOf = async (runId: string) => (await monitorRun(runId)).sweep;

  async function sealedAt(runId: string): Promise<Date | null> {
    const { rows } = await postgres.pool.query<{ at: Date | null }>(
      "SELECT sweep_sealed_at AS at FROM discovery_runs WHERE id = $1",
      [runId]
    );
    return rows[0]!.at;
  }

  it("seals a single-cycle chain when its only cycle publishes", async () => {
    const runId = await firstCycle(blizzard(2).gateway);

    const run = await monitorRun(runId);
    expect(run.status).toBe("complete");
    // One transaction, so one `now()`.
    expect(run.sweep).toEqual({
      state: "sealed",
      since: null,
      retryAt: null,
      sealedAt: run.completedAt,
      publishedCycles: 1,
      chargedRequests: expect.any(Number) as number
    });
  });

  it("seals a longer chain only when its last cycle publishes, leaving completed_at alone", async () => {
    // Break caught: the run read complete, with cycle 1's time, for as long
    // as the chain kept sweeping.
    const upstream = blizzard(5);
    const runId = await firstCycle(upstream.gateway);
    const afterFirst = await monitorRun(runId);
    expect(afterFirst.status).toBe("complete");
    expect(afterFirst.completedAt).not.toBeNull();
    // Queued with room in the budget: also how #840's pause after a badly
    // timed restart reads until the admission job's retry.
    expect(afterFirst.sweep).toMatchObject({
      state: "waiting_turn",
      since: expect.any(Date) as Date,
      sealedAt: null,
      publishedCycles: 1
    });

    await admit(runId);
    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "sweeping",
      since: expect.any(Date) as Date,
      sealedAt: null,
      publishedCycles: 1
    });

    await nextCycle(runId, undefined, upstream.gateway);
    const sealed = await monitorRun(runId);
    expect(sealed.sweep).toMatchObject({
      state: "sealed",
      since: null,
      publishedCycles: 2
    });
    expect(sealed.sweep.sealedAt!.getTime()).toBeGreaterThan(
      sealed.completedAt!.getTime()
    );
    expect(sealed.completedAt).toEqual(afterFirst.completedAt);
    const { rows } = await postgres.pool.query<{ used: number }>(
      "SELECT sum(used_count)::integer AS used FROM fingerprint_sweep_reservations"
    );
    expect(sealed.sweep.chargedRequests).toBe(rows[0]!.used);
  });

  it("does not seal when the last cycle's transaction rolls back", async () => {
    const upstream = blizzard(5);
    const runId = await firstCycle(upstream.gateway);
    await admit(runId);
    // The last check before the commit, after the seal was written.
    let checks = 0;
    const signal = {
      throwIfAborted() {
        checks += 1;
        if (checks > 1) throw new Error("controlled_late_abort");
      }
    } as AbortSignal;
    await nextCycle(runId, undefined, upstream.gateway, {
      repositories: {
        ...repositories,
        snapshots: {
          ...repositories.snapshots,
          amendAndFinishFingerprintSweep: (id, characters, sweep, cursor) =>
            repositories.snapshots.amendAndFinishFingerprintSweep(
              id,
              characters,
              sweep,
              cursor,
              { signal }
            )
        }
      }
    });

    expect(checks).toBe(2);
    await expect(sealedAt(runId)).resolves.toBeNull();
    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "retrying",
      sealedAt: null,
      publishedCycles: 1
    });
  });

  it("shows a chain held by the hourly budget as waiting for it", async () => {
    const runId = await firstCycle(blizzard(5).gateway, { hourlyBudget: 9 });
    const { rows } = await postgres.pool.query<{ requested_at: Date }>(
      `SELECT requested_at FROM fingerprint_sweep_admissions
       WHERE status = 'waiting'`
    );

    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "waiting_budget",
      since: rows[0]!.requested_at,
      sealedAt: null
    });
  });

  it("shows a failed cycle backing off, then the chain abandoned", async () => {
    const upstream = blizzard(5);
    const runId = await firstCycle(upstream.gateway);
    const before = await sweepOf(runId);
    upstream.state.failing = true;

    await admit(runId);
    await nextCycle(runId, undefined, upstream.gateway);
    const retrying = await sweepOf(runId);
    expect(retrying).toMatchObject({
      state: "retrying",
      since: null,
      sealedAt: null,
      publishedCycles: 1
    });
    expect(retrying.retryAt!.getTime()).toBeGreaterThan(Date.now());

    for (let cycle = 2; cycle <= 5; cycle += 1) {
      await admit(runId, new Date(Date.now() + 30 * 60_000));
      await nextCycle(runId, undefined, upstream.gateway);
    }
    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "abandoned",
      since: null,
      retryAt: null,
      sealedAt: null,
      publishedCycles: 1
    });
    expect(before.sealedAt).toBeNull();
  });

  it("shows a cycle cancelled by a deploy as interrupted, not sealed", async () => {
    const runId = await firstCycle(blizzard(5).gateway);
    await admit(runId);
    const controller = new AbortController();
    const stopping = blizzard(5, () =>
      controller.abort(new Error("worker_stopping"))
    );

    await expect(
      nextCycle(runId, controller.signal, stopping.gateway)
    ).rejects.toThrow("worker_stopping");

    const run = await monitorRun(runId);
    expect(run.fingerprintReleaseReason).toBe("cancelled");
    expect(run.sweep).toMatchObject({
      state: "interrupted",
      since: expect.any(Date) as Date,
      sealedAt: null,
      publishedCycles: 1
    });
  });

  it("shows a crashed cycle as interrupted once its reservation expires", async () => {
    const runId = await firstCycle(blizzard(5).gateway);
    await admit(runId);
    const { rows } = await postgres.pool.query<{ expires_at: Date }>(
      `UPDATE fingerprint_sweep_reservations
       SET admitted_at = now() - interval '2 hours',
           expires_at = now() - interval '1 hour'
       WHERE released_at IS NULL RETURNING expires_at`
    );

    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "interrupted",
      since: rows[0]!.expires_at,
      sealedAt: null
    });
  });

  it("shows a chain a newer run took over as replaced, and counts each run's own cycles", async () => {
    const upstream = blizzard(5);
    const older = await firstCycle(upstream.gateway);
    const olderBefore = await sweepOf(older);
    const newer = await firstCycle(upstream.gateway, { cadenceMs: 0 });
    expect(newer).not.toBe(older);
    await admit(newer);
    await nextCycle(newer, undefined, upstream.gateway);

    await expect(sweepOf(older)).resolves.toMatchObject({
      state: "replaced",
      since: null,
      sealedAt: null,
      publishedCycles: 1,
      chargedRequests: olderBefore.chargedRequests
    });
    await expect(sweepOf(newer)).resolves.toMatchObject({
      state: "sealed",
      publishedCycles: 2
    });
    await expect(sealedAt(older)).resolves.toBeNull();
  });

  it("does not call a first cycle capped before any candidate sealed", async () => {
    const runId = await firstCycle(blizzard(5).gateway, { requestCap: 1 });

    await expect(sealedAt(runId)).resolves.toBeNull();
    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "ended_early",
      sealedAt: null,
      publishedCycles: 1
    });
  });

  it("reads a chain sealed before the time was recorded as unknown", async () => {
    // Break caught: an old run read as sealed when cycle 1 published.
    const upstream = blizzard(5);
    const runId = await firstCycle(upstream.gateway);
    await admit(runId);
    await nextCycle(runId, undefined, upstream.gateway);
    await postgres.pool.query(
      "UPDATE discovery_runs SET sweep_sealed_at = NULL"
    );

    await expect(sweepOf(runId)).resolves.toMatchObject({
      state: "sealed_time_unknown",
      sealedAt: null,
      publishedCycles: 2
    });
  });

  it("says a run without a sweep of its own made none", async () => {
    // Both publish inside the cadence: one while another run's chain is live,
    // which it shares, and one after that chain sealed.
    const upstream = blizzard(5);
    const owner = await firstCycle(upstream.gateway);
    const sharing = await firstCycle(upstream.gateway);
    await admit(owner);
    await nextCycle(owner, undefined, upstream.gateway);
    const notDue = await firstCycle(upstream.gateway);

    for (const runId of [sharing, notDue]) {
      const run = await monitorRun(runId);
      expect(run.status).toBe("complete");
      expect(run.sweep).toEqual({
        state: "none",
        since: null,
        retryAt: null,
        sealedAt: null,
        publishedCycles: 0,
        chargedRequests: null
      });
    }
    await expect(sweepOf(owner)).resolves.toMatchObject({ state: "sealed" });
  });

  it("tells a run that has not swept yet from one that failed", async () => {
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await expect(sweepOf(run.id)).resolves.toMatchObject({
      state: "not_started"
    });
    await repositories.runs.fail(run.id, "upstream_unavailable");
    await expect(sweepOf(run.id)).resolves.toMatchObject({
      state: "failed",
      sealedAt: null
    });
  });
});
