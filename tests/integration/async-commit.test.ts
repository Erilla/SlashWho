import { randomUUID } from "node:crypto";

import type { CharacterKey } from "@slashwho/domain";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createPostgresRepositories,
  runMigrations,
  type Repositories
} from "../../packages/database/src";
import { commitWithoutWaiting } from "../../packages/database/src/sql";
import { startPostgres } from "./postgres";

const root: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "asyncroot"
};
const at = new Date();

/**
 * Which writes commit without waiting for the disk (#1029). The suites'
 * database commits asynchronously everywhere, for speed, so these run on one
 * connection with the setting on, as a deployed one has it.
 */
describe("commits that do not wait for the disk", () => {
  let postgres: Awaited<ReturnType<typeof startPostgres>>;
  let durable: Pool;
  let repositories: Repositories;

  beforeAll(async () => {
    postgres = await startPostgres();
    await runMigrations(postgres.pool);
    // A deferred trigger runs as its transaction commits, so what it reads is
    // the setting that commit uses, whether or not BEGIN was ever sent.
    await postgres.pool.query(`
      CREATE TABLE commit_settings (
        id bigint GENERATED ALWAYS AS IDENTITY,
        transaction_id bigint NOT NULL,
        written text NOT NULL,
        setting text NOT NULL
      );
      CREATE FUNCTION note_commit_setting() RETURNS trigger AS $$
      BEGIN
        INSERT INTO commit_settings (transaction_id, written, setting)
        VALUES (txid_current(), TG_TABLE_NAME,
                current_setting('synchronous_commit'));
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql;
      DO $$
      DECLARE name text;
      BEGIN
        FOR name IN SELECT tablename FROM pg_tables
          WHERE schemaname = 'public' AND tablename <> 'commit_settings'
        LOOP
          EXECUTE format(
            'CREATE CONSTRAINT TRIGGER note_commit AFTER INSERT OR UPDATE OR DELETE
               ON public.%I DEFERRABLE INITIALLY DEFERRED
               FOR EACH ROW EXECUTE FUNCTION note_commit_setting()', name);
        END LOOP;
      END $$;
    `);
    durable = new Pool({
      connectionString: postgres.pool.options.connectionString,
      max: 1,
      options: "-c synchronous_commit=on"
    });
    repositories = createPostgresRepositories(durable);
  });

  beforeEach(async () => {
    await postgres.pool.query(`
      TRUNCATE commit_settings, fingerprint_sweep_request_events,
        fingerprint_sweep_reservations, fingerprint_sweep_admissions,
        fingerprint_sweep_states, snapshot_characters, snapshots,
        discovery_runs, characters, character_evidence_runs,
        character_terminal_tiers, character_raiderio_tier_reads,
        character_attendance_searches CASCADE
    `);
  });

  afterAll(async () => {
    await durable?.end();
    await postgres?.stop();
  });

  const sessionSetting = async () =>
    (
      await durable.query<{ synchronous_commit: string }>(
        "SHOW synchronous_commit"
      )
    ).rows[0]!.synchronous_commit;

  /** Each transaction `work` committed: its setting and the tables it wrote. */
  async function commitsOf(work: () => Promise<unknown>) {
    await postgres.pool.query("TRUNCATE commit_settings");
    await work();
    // The connection the next caller gets is as it was.
    expect(await sessionSetting()).toBe("on");
    const result = await postgres.pool.query<{
      setting: string;
      written: string[];
    }>(
      `SELECT string_agg(DISTINCT setting, ',') AS setting,
              array_agg(DISTINCT written ORDER BY written) AS written
         FROM commit_settings GROUP BY transaction_id ORDER BY min(id)`
    );
    return result.rows;
  }

  async function admitted(requestCap = 5) {
    const run = await repositories.runs.createOrReuse(root, "anonymous");
    await repositories.runs.claim(run.id, 1);
    const admission = await repositories.fingerprintSweeps.requestAdmission({
      runId: run.id,
      key: root,
      requestCap,
      hourlyBudget: 100,
      cadenceCutoff: new Date(0),
      at
    });
    if (admission.kind !== "admitted") throw new Error("fixture_not_admitted");
    return { runId: run.id, reservationId: admission.reservationId };
  }

  async function reserved(
    phasePlan = ["warcraft_logs_history", "publication"]
  ) {
    const reservation = await repositories.evidence.reserve({
      origin: "dossier_read",
      key: root,
      freshnessCutoff: new Date(0),
      at,
      phasePlan
    });
    if (reservation.kind !== "reserved")
      throw new Error("fixture_not_reserved");
    return reservation.run.id;
  }

  const phaseMove = (runId: string, state: "active" | "completed") =>
    repositories.evidence.recordPhaseTransitions!(runId, [
      {
        id: "warcraft_logs_history",
        state,
        startedAt: at,
        completedAt: state === "active" ? null : at,
        limitationCode: null
      }
    ]);

  const used = async () =>
    (
      await postgres.pool.query<{ used: number; events: number }>(
        `SELECT (SELECT sum(used_count)::int FROM fingerprint_sweep_reservations) AS used,
                (SELECT count(*)::int FROM fingerprint_sweep_request_events) AS events`
      )
    ).rows[0];

  it("charges a sweep's requests without waiting", async () => {
    const { reservationId } = await admitted();
    expect(
      await commitsOf(() =>
        repositories.fingerprintSweeps.recordRequest(reservationId, 3, at)
      )
    ).toEqual([
      {
        setting: "off",
        written: [
          "fingerprint_sweep_request_events",
          "fingerprint_sweep_reservations"
        ]
      }
    ]);
    expect(await used()).toEqual({ used: 3, events: 3 });
  });

  it("writes nothing and leaves the connection waiting when a charge is refused", async () => {
    const { reservationId } = await admitted(5);
    expect(
      await commitsOf(() =>
        expect(
          repositories.fingerprintSweeps.recordRequest(reservationId, 6, at)
        ).rejects.toThrow("fingerprint_reservation_not_active")
      )
    ).toEqual([]);
    expect(await used()).toEqual({ used: 0, events: 0 });
  });

  it("keeps concurrent charges within the cap", async () => {
    // Break caught: committing early must not let a second connection miss a
    // charge the first has made. Locks go only once it is visible.
    const { reservationId } = await admitted(5);
    const wide = new Pool({
      connectionString: postgres.pool.options.connectionString,
      max: 4,
      options: "-c synchronous_commit=on"
    });
    try {
      const { fingerprintSweeps } = createPostgresRepositories(wide);
      const charges = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          fingerprintSweeps.recordRequest(reservationId, 1, at)
        )
      );
      expect(
        charges.filter((charge) => charge.status === "fulfilled")
      ).toHaveLength(5);
      expect(await used()).toEqual({ used: 5, events: 5 });
    } finally {
      await wide.end();
    }
  });

  it("marks a dispatch without waiting", async () => {
    const first = await admitted();
    expect(
      await commitsOf(() =>
        repositories.fingerprintSweeps.markDispatched(first.runId, at)
      )
    ).toEqual([{ setting: "off", written: ["fingerprint_sweep_admissions"] }]);

    await postgres.pool.query(
      "UPDATE fingerprint_sweep_admissions SET dispatched_at = NULL"
    );
    const delivery = (await repositories.fingerprintDeliveries!.descriptor(
      first.runId
    ))!;
    expect(
      await commitsOf(() =>
        repositories.fingerprintDeliveries!.markDispatched(
          delivery.admissionId,
          at
        )
      )
    ).toEqual([{ setting: "off", written: ["fingerprint_sweep_admissions"] }]);
  });

  it("records that a page saw a run finish without waiting, once", async () => {
    const run = await repositories.runs.createOrReuse(root, "anonymous");
    const mark = () =>
      commitsOf(() => repositories.runs.markCompletionSeen(run.id));
    expect(await mark()).toEqual([]);
    await repositories.runs.fail(run.id, "search_failed");
    expect(await mark()).toEqual([
      { setting: "off", written: ["discovery_runs"] }
    ]);
    expect(await mark()).toEqual([]);
  });

  it("records that a page joined a sweep's run without waiting, once", async () => {
    // The reservation itself must wait: the job is queued straight after it.
    const reserve = (startedFrom: "sweep" | "search") =>
      commitsOf(() =>
        repositories.searchReservations.reserve({
          key: root,
          callerClass: "anonymous",
          callerBucketHash: "join",
          limit: 10,
          at,
          expiresAt: new Date(at.getTime() + 60_000),
          freshnessCutoff: at,
          startedFrom
        })
      );
    expect(await reserve("sweep")).toEqual([
      { setting: "on", written: ["discovery_runs", "rate_limit_events"] }
    ]);
    expect(await reserve("search")).toEqual([
      { setting: "off", written: ["discovery_runs"] }
    ]);
    expect(await reserve("search")).toEqual([]);
  });

  it("records an evidence run's progress without waiting", async () => {
    const runId = await reserved();
    expect(await commitsOf(() => phaseMove(runId, "active"))).toEqual([
      { setting: "off", written: ["character_evidence_run_phases"] }
    ]);
    expect(
      await commitsOf(() =>
        repositories.evidence.openRunCost({
          runId,
          attempt: 1,
          credentials: "own",
          pointsLimitPerHour: null,
          pointsRemainingBefore: null,
          pointsResetInSecondsBefore: null,
          requestCapUsed: 1,
          parseRequestCapUsed: 1,
          mode: "full",
          origin: "dossier_read",
          tierSearchRaidId: null,
          queueWaitMs: null,
          slotWaitMs: null
        })
      )
    ).toEqual([{ setting: "off", written: ["character_evidence_run_costs"] }]);
  });

  it("records what a discovery cycle cost without waiting", async () => {
    const { runId, reservationId } = await admitted();
    expect(
      await commitsOf(() =>
        repositories.discoveryCycleCosts!.record({
          runId,
          reservationId,
          attempt: 1,
          continuation: false,
          cycleIndex: 1,
          outcome: "snapshot",
          failure: null,
          failureStatus: null,
          requestsUsed: 1,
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
          dbMs: null
        })
      )
    ).toEqual([{ setting: "off", written: ["discovery_cycle_costs"] }]);
  });

  it("waits when Cutting Edges are read, alone or beside other moves", async () => {
    // Break caught: the dossier takes "Cutting Edges collected" from this
    // stored step for as long as the run is the newest, and nothing after it
    // would show that a crash forgot it.
    const batches = [
      ["blizzard_achievements"],
      ["warcraft_logs_history", "blizzard_achievements"],
      ["blizzard_achievements", "warcraft_logs_history"]
    ];
    for (const ids of batches) {
      await postgres.pool.query("TRUNCATE character_evidence_runs CASCADE");
      const runId = await reserved([
        "warcraft_logs_history",
        "blizzard_achievements",
        "publication"
      ]);
      const moveAll = (state: "active" | "completed") =>
        repositories.evidence.recordPhaseTransitions!(
          runId,
          ids.map((id) => ({
            id,
            state,
            startedAt: at,
            completedAt: state === "active" ? null : at,
            limitationCode: null
          }))
        );
      expect(await commitsOf(() => moveAll("active"))).toMatchObject([
        { setting: "off" }
      ]);
      expect(await commitsOf(() => moveAll("completed"))).toEqual([
        { setting: "on", written: ["character_evidence_run_phases"] }
      ]);
    }
  });

  it("stores the web's request timings without waiting (#867)", async () => {
    const totals = (requestCount: number) => ({
      bucketStart: new Date(Date.UTC(2026, 11, 26, 14)),
      endpoint: "dossier",
      status: 200,
      readKind: "full" as const,
      writerId: randomUUID(),
      requestCount,
      durationMsSum: requestCount,
      durationMsMax: 1,
      durationCounts: new Array<number>(47).fill(0),
      measures: {}
    });
    expect(
      await commitsOf(() =>
        repositories.webRequestTimings!.record([totals(1), totals(2)])
      )
    ).toEqual([{ setting: "off", written: ["web_request_timings"] }]);
  });

  it("refuses an illegal phase move with nothing written", async () => {
    const runId = await reserved();
    expect(
      await commitsOf(() =>
        expect(phaseMove(runId, "completed")).rejects.toThrow(
          "character_evidence_phase_not_found"
        )
      )
    ).toEqual([]);
  });

  it("marks what need not be asked again without waiting", async () => {
    expect(
      await commitsOf(async () => {
        await repositories.evidence.markTerminalTiers(
          root,
          [{ raidId: "1", domain: "kills" }],
          at
        );
        await repositories.evidence.markRaiderIoTierReads!(root, [1, 2], at);
        await repositories.evidence.recordEmptyAttendanceSearches(
          root,
          [
            {
              at: at.toISOString(),
              guild: { name: "Guild", realm: "silvermoon", region: "eu" }
            }
          ],
          at
        );
      })
    ).toEqual([
      { setting: "off", written: ["character_terminal_tiers"] },
      { setting: "off", written: ["character_raiderio_tier_reads"] },
      { setting: "off", written: ["character_attendance_searches"] }
    ]);
  });

  it("waits to admit, claim, release and publish, on a connection that has just not waited", async () => {
    // Break caught: a setting left on the connection, or set in one of these
    // transactions, would let a publication be told of and then forgotten.
    const commits = await commitsOf(async () => {
      const { reservationId } = await admitted();
      await repositories.fingerprintSweeps.recordRequest(reservationId, 1, at);
      await repositories.fingerprintSweeps.release(
        reservationId,
        at,
        "sweep_failed"
      );
      const runId = await reserved();
      await repositories.evidence.claim(runId, 1);
      await phaseMove(runId, "active");
      await repositories.evidence.publish(runId, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: at
      });
    });
    const notWaiting = commits.filter((commit) => commit.setting !== "on");
    expect(notWaiting.map((commit) => commit.written)).toEqual([
      ["fingerprint_sweep_request_events", "fingerprint_sweep_reservations"],
      ["character_evidence_run_phases"]
    ]);
    expect(
      commits.filter(
        (commit) =>
          commit.setting === "on" &&
          commit.written.includes("character_evidence_runs")
      ).length
    ).toBeGreaterThanOrEqual(3);
  });

  it("waits when a delivery's charge also retires its admission", async () => {
    // Break caught: a fenced charge shares its transaction with the end of the
    // delivery, which may consume the admission and release its reservation.
    const { runId, reservationId } = await admitted();
    const deliveries = repositories.fingerprintDeliveries!;
    const { admissionId } = (await deliveries.descriptor(runId))!;
    const charge = (sweeps: Repositories["fingerprintSweeps"]) =>
      sweeps.recordRequest(reservationId, 1, at);
    let ordinary: Awaited<ReturnType<typeof commitsOf>> = [];
    let retiring: Awaited<ReturnType<typeof commitsOf>> = [];
    await deliveries.execute(
      { runId, admissionId, jobId: randomUUID(), attempt: 1, maxAttempts: 5 },
      async ({ repositories: { fingerprintSweeps } }) => {
        ordinary = await commitsOf(() => charge(fingerprintSweeps));
        await postgres.pool.query(
          "UPDATE discovery_runs SET status = 'complete' WHERE id = $1",
          [runId]
        );
        retiring = await commitsOf(() => charge(fingerprintSweeps));
      }
    );
    expect(ordinary).toMatchObject([{ setting: "off" }]);
    expect(retiring).toEqual([
      {
        setting: "on",
        written: [
          "fingerprint_sweep_admissions",
          "fingerprint_sweep_request_events",
          "fingerprint_sweep_reservations"
        ]
      }
    ]);
  });

  it("stays waiting when the write is refused and the transaction goes on", async () => {
    // Break caught: a setting made before the row is matched would cover
    // whatever the transaction does next.
    const { runId } = await admitted();
    const attempts = (id: string) =>
      commitsOf(async () => {
        const client = await durable.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            `UPDATE fingerprint_sweep_admissions SET dispatched_at = now()
              WHERE discovery_run_id = $1 RETURNING ${commitWithoutWaiting}`,
            [id]
          );
          await client.query("UPDATE discovery_runs SET attempt = attempt + 1");
          await client.query("COMMIT");
        } finally {
          client.release();
        }
      });
    expect(await attempts(randomUUID())).toEqual([
      { setting: "on", written: ["discovery_runs"] }
    ]);
    // The same transaction with the row matched, so the case above is a proof.
    expect(await attempts(runId)).toMatchObject([{ setting: "off" }]);
  });

  it("returns a single statement's commit before its WAL is flushed", async () => {
    // Break caught: outside BEGIN, a setting the statement itself makes has to
    // reach that statement's own commit.
    let unflushed = 0;
    for (let index = 0; index < 20; index++) {
      await repositories.evidence.markRaiderIoTierReads!(root, [index], at);
      const wal = await durable.query<{ behind: boolean }>(
        "SELECT pg_current_wal_flush_lsn() < pg_current_wal_insert_lsn() AS behind"
      );
      if (wal.rows[0]!.behind) unflushed++;
    }
    // The WAL writer runs on its own timer, so it may catch up with some.
    expect(unflushed).toBeGreaterThan(0);
  });
});
