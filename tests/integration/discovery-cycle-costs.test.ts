import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import type { CharacterKey, RaiderIoGateway } from "@slashwho/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createDiscoveryJobHandler } from "../../packages/application/src";
import type {
  BlizzardGateway,
  BlizzardRosterCharacter
} from "../../packages/blizzard/src";
import {
  createPostgresRepositories,
  discoveryCycleOutcomes,
  runMigrations,
  type DiscoveryCycleCost,
  type Repositories
} from "../../packages/database/src";
import { lockFingerprintSweeps } from "../../packages/database/src/locks";
import { startPostgres } from "./postgres";

const rootKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "costroot"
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

const roster: BlizzardRosterCharacter[] = Array.from(
  { length: 6 },
  (_unused, index) => {
    const name = `member${String.fromCharCode(97 + index)}`;
    return {
      key: { region: "eu", realm: "silvermoon", name },
      displayName: name,
      className: "Priest",
      level: 80,
      guild: { name: "Cost Guild", region: "eu", realm: "silvermoon" }
    };
  }
);

type Row = Record<string, unknown>;

/** What a discovery run's cycles cost, through the handler as the worker runs it (#883). */
describe("discovery cycle costs", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;
  let repositories: Repositories;
  let failing = false;
  let records: Row[] = [];

  beforeAll(async () => {
    postgres = await startPostgres();
    await runMigrations(postgres.pool);
    repositories = createPostgresRepositories(postgres.pool);
  });

  beforeEach(async () => {
    failing = false;
    records = [];
    await postgres.pool.query(
      "TRUNCATE TABLE discovery_runs, fingerprint_sweep_states, characters CASCADE"
    );
  });

  afterAll(async () => {
    await postgres?.stop();
  });

  const blizzardGateway: BlizzardGateway = {
    async getGuildRoster(_root, _signal, onProfileRequest) {
      await onProfileRequest?.();
      if (failing)
        throw Object.assign(new Error("blizzard_transient"), {
          kind: "transient",
          status: 503,
          retryAfterMs: 1_000
        });
      return roster;
    },
    async getGuildRosterByIdentity() {
      return [];
    },
    async getAchievementFingerprint(
      _key,
      _signal,
      onProfileRequest,
      _waitForSlot,
      onRead
    ) {
      await onProfileRequest?.();
      onRead?.sent();
      onRead?.received();
      onRead?.parsing();
      onRead?.queued(2);
      onRead?.settled();
      return new Map();
    },
    async getCompletedAchievements() {
      return [];
    }
  };

  function handler(store: Repositories = repositories) {
    const record = (event: Row) => void records.push(event);
    return createDiscoveryJobHandler({
      repositories: store,
      gateway: raiderIo,
      blizzardGateway,
      fingerprint: {
        requestCap: 5,
        hourlyBudget: 1_000,
        cadenceMs: 7 * 24 * 60 * 60 * 1_000,
        minimumCommon: 200,
        minimumIdenticalPercent: 20
      },
      enqueueFingerprintAdmission: async () => {},
      requestCap: 12,
      logger: { info: record, warn: record, error() {} }
    });
  }

  const delivery = (attempt = 1, jobId = randomUUID()) => ({
    jobId,
    attempt,
    maxAttempts: 5,
    signal: new AbortController().signal,
    enqueuedAt: new Date().toISOString()
  });

  /** Runs the chain's next cycle as the admission job would dispatch it. */
  async function continueChain(runId: string) {
    await expect(
      repositories.fingerprintSweeps.admitWaiting(runId, new Date())
    ).resolves.toEqual({ kind: "admitted" });
    const { admissionId } =
      (await repositories.fingerprintDeliveries!.descriptor(runId))!;
    await handler().execute(runId, delivery(), { admissionId });
  }

  const rows = async (): Promise<Row[]> =>
    (
      await postgres.pool.query<Row>(
        "SELECT * FROM discovery_cycle_costs ORDER BY id"
      )
    ).rows;

  const createRun = () => repositories.runs.createOrReuse(rootKey, "anonymous");

  function cost(
    runId: string,
    overrides: Partial<DiscoveryCycleCost> = {}
  ): DiscoveryCycleCost {
    return {
      runId,
      reservationId: null,
      attempt: 1,
      continuation: false,
      cycleIndex: 1,
      outcome: "snapshot",
      failure: null,
      failureStatus: null,
      requestsUsed: 0,
      historicalGuilds: null,
      eligibleCandidates: null,
      remainingCandidates: null,
      durationMs: 1,
      queueWaitMs: null,
      setupMs: null,
      sweepMs: null,
      blizzardCalls: null,
      blizzardCallMs: null,
      blizzardMaxCallMs: null,
      blizzardLimiterWaitMs: null,
      blizzardFingerprintRequests: null,
      blizzardFingerprintResponseMs: null,
      blizzardFingerprintBodyMs: null,
      blizzardFingerprintParses: null,
      blizzardFingerprintParseMs: null,
      blizzardFingerprintMaxPendingParses: null,
      dbCalls: null,
      dbMs: null,
      ...overrides
    };
  }

  it("stores each cycle of a chain, matching its log record", async () => {
    const run = await createRun();
    await handler().execute(run.id, delivery());
    await continueChain(run.id);

    const stored = await rows();
    expect(stored).toMatchObject([
      {
        discovery_run_id: run.id,
        attempt: 1,
        continuation: false,
        cycle_index: 1,
        outcome: "snapshot",
        failure: null,
        requests_used: 5,
        historical_guilds: 0,
        eligible_candidates: 6,
        remaining_candidates: 3,
        // The root and the three candidates; the roster read is not one.
        blizzard_fingerprint_requests: 4,
        blizzard_fingerprint_parses: 4,
        blizzard_fingerprint_max_pending_parses: 2,
        // The fake gateway has no limiter to wait for: unknown, not zero.
        blizzard_limiter_wait_ms: null
      },
      {
        discovery_run_id: run.id,
        continuation: true,
        cycle_index: 2,
        outcome: "snapshot",
        eligible_candidates: 3,
        remaining_candidates: 0
      }
    ]);
    const lines = records.filter((record) => record.event === "discovery_run");
    expect(
      stored.map((row) => [
        row.reservation_id,
        row.cycle_index,
        row.requests_used,
        row.duration_ms,
        row.setup_ms,
        row.sweep_ms,
        row.queue_wait_ms,
        row.blizzard_calls,
        row.blizzard_call_ms,
        row.blizzard_max_call_ms,
        row.blizzard_fingerprint_response_ms,
        row.blizzard_fingerprint_body_ms,
        row.blizzard_fingerprint_parse_ms,
        row.db_calls,
        row.db_ms
      ])
    ).toEqual(
      lines.map((line) => [
        line.fingerprintReservationId,
        line.fingerprintCycleIndex,
        line.fingerprintUsedRequests,
        line.durationMs,
        line.fingerprintSetupMs,
        line.fingerprintSweepMs,
        line.queueWaitMs,
        line.blizzardCalls,
        line.blizzardCallMs,
        line.blizzardMaxCallMs,
        line.blizzardFingerprintResponseMs,
        line.blizzardFingerprintBodyMs,
        line.blizzardFingerprintParseMs,
        line.dbCalls,
        line.dbMs
      ])
    );
    const reservations = await postgres.pool.query<{ id: string }>(
      "SELECT id FROM fingerprint_sweep_reservations ORDER BY admitted_at"
    );
    expect(stored.map((row) => row.reservation_id)).toEqual(
      reservations.rows.map((row) => row.id)
    );
  });

  it("keeps a failed attempt's row beside its retry's", async () => {
    const run = await createRun();
    const jobId = randomUUID();
    failing = true;
    await expect(
      handler().execute(run.id, delivery(1, jobId))
    ).rejects.toMatchObject({ retryable: true });
    failing = false;
    await handler().execute(run.id, delivery(2, jobId));

    const stored = await rows();
    expect(stored).toMatchObject([
      {
        attempt: 1,
        cycle_index: 1,
        outcome: "retrying",
        failure: "transient",
        failure_status: "5xx",
        requests_used: 1,
        eligible_candidates: null,
        remaining_candidates: null,
        sweep_ms: null,
        // It failed at the roster, so no fingerprint was read.
        blizzard_fingerprint_requests: null,
        blizzard_fingerprint_response_ms: null
      },
      { attempt: 2, cycle_index: 1, outcome: "snapshot", failure: null }
    ]);
  });

  it("adds a chain up with the documented queries", async () => {
    // Break caught: a column renamed here but not in the queries people run.
    const document = readFileSync(
      new URL("../../docs/operations/discovery-cycle-cost.md", import.meta.url),
      "utf8"
    );
    const queries = [...document.matchAll(/```sql\n([^`]*)```/g)].map(
      ([, sql]) => sql!
    );
    expect(queries).toHaveLength(4);
    const [cycles, chains, parts, missing] = queries as [
      string,
      string,
      string,
      string
    ];

    const run = await createRun();
    const jobId = randomUUID();
    failing = true;
    await expect(
      handler().execute(run.id, delivery(1, jobId))
    ).rejects.toMatchObject({ retryable: true });
    failing = false;
    await handler().execute(run.id, delivery(2, jobId));
    await continueChain(run.id);

    const ask = async (sql: string) =>
      (await postgres.pool.query<Row>(sql.replaceAll("<runId>", run.id))).rows;
    expect(await ask(cycles)).toMatchObject([
      { cycle: 1, cont: false, outcome: "retrying", used: 1, cap: 5 },
      { cycle: 1, cont: false, outcome: "snapshot", eligible: 6 },
      { cycle: 2, cont: true, outcome: "snapshot", remaining: 0 }
    ]);
    const stored = await rows();
    const total = (column: string) =>
      String(stored.reduce((sum, row) => sum + Number(row[column]), 0));
    expect(await ask(chains)).toMatchObject([
      {
        run_id: run.id,
        status: "complete",
        attempts: "3",
        published_cycles: "2",
        with_failure: "1",
        candidates: 6,
        remaining: 0,
        requests_used: total("requests_used"),
        working_ms: total("duration_ms"),
        blizzard_calls: total("blizzard_calls"),
        // Nothing measured a wait, and adding that up is still not zero.
        blizzard_limiter_wait_ms: null,
        sealed_s: expect.any(String)
      }
    ]);
    // The attempt that failed at the roster read none, so it is not listed.
    expect(await ask(parts)).toMatchObject([
      { cycle: 1, requests: 4, parses: 4, deepest: 2 },
      { cycle: 2, requests: 4, parses: 4, deepest: 2 }
    ]);
    expect(await ask(missing)).toEqual([]);
    await postgres.pool.query("DELETE FROM discovery_cycle_costs");
    expect(await ask(missing)).toHaveLength(3);
  });

  it("publishes as before when the cost cannot be stored", async () => {
    // Break caught: a missing table, as while an older database is migrating,
    // must cost the figures alone.
    const run = await createRun();
    await postgres.pool.query(
      "ALTER TABLE discovery_cycle_costs RENAME TO discovery_cycle_costs_away"
    );
    try {
      await handler().execute(run.id, delivery());
    } finally {
      await postgres.pool.query(
        "ALTER TABLE discovery_cycle_costs_away RENAME TO discovery_cycle_costs"
      );
    }
    await expect(repositories.runs.find(run.id)).resolves.toMatchObject({
      status: "complete",
      attempt: 1
    });
    await expect(
      repositories.snapshots.getCurrent(rootKey)
    ).resolves.not.toBeNull();
    expect(records.at(-1)).toMatchObject({
      event: "discovery_cycle_cost_record_failed",
      errorCode: "42P01"
    });
    expect(await rows()).toEqual([]);
  });

  it("never waits for the sweep lock another transaction holds", async () => {
    // Break caught: written through a delivery's fenced repositories, a cost
    // would queue behind every admission and charge.
    const run = await createRun();
    const client = await postgres.pool.connect();
    try {
      await client.query("BEGIN");
      await lockFingerprintSweeps(client);
      await repositories.discoveryCycleCosts!.record(cost(run.id));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await rows()).toHaveLength(1);
  });

  it("keeps the first cost recorded for a reservation's attempt", async () => {
    const run = await createRun();
    const admission = await repositories.fingerprintSweeps.requestAdmission({
      runId: run.id,
      key: rootKey,
      requestCap: 5,
      hourlyBudget: 100,
      cadenceCutoff: new Date(0),
      at: new Date()
    });
    if (admission.kind !== "admitted") throw new Error("not_admitted");
    const { reservationId } = admission;
    const costs = repositories.discoveryCycleCosts!;
    await costs.record(cost(run.id, { reservationId, durationMs: 1 }));
    await costs.record(cost(run.id, { reservationId, durationMs: 2 }));
    // A second attempt on a reservation the first could not release.
    await costs.record(
      cost(run.id, { reservationId, attempt: 2, durationMs: 3 })
    );
    expect((await rows()).map((row) => row.duration_ms)).toEqual([1, 3]);
  });

  it("takes every outcome the handler can report, and no other text", async () => {
    const run = await createRun();
    const costs = repositories.discoveryCycleCosts!;
    for (const outcome of discoveryCycleOutcomes)
      await costs.record(cost(run.id, { outcome }));
    expect(await rows()).toHaveLength(discoveryCycleOutcomes.length);
    for (const column of ["outcome", "failure", "failure_status"])
      await expect(
        postgres.pool.query(
          `UPDATE discovery_cycle_costs SET ${column} = 'Fakename#1234'`
        )
      ).rejects.toThrow(`discovery_cycle_costs_${column}_check`);
  });

  it("drops costs recorded before the cutoff", async () => {
    const run = await createRun();
    const costs = repositories.discoveryCycleCosts!;
    await costs.record(cost(run.id, { attempt: 1 }));
    await costs.record(cost(run.id, { attempt: 2 }));
    await postgres.pool.query(
      `UPDATE discovery_cycle_costs SET recorded_at = now() - interval '29 days'
        WHERE attempt = 1`
    );
    await expect(
      costs.clearExpired(new Date(Date.now() - 28 * 24 * 60 * 60_000))
    ).resolves.toBe(1);
    expect((await rows()).map((row) => row.attempt)).toEqual([2]);
    await expect(costs.clearExpired(new Date(NaN))).rejects.toThrow(
      "discovery_cycle_cost_cutoff_invalid"
    );
  });
});
