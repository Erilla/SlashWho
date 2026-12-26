import { readFileSync } from "node:fs";

import type { CharacterKey } from "@slashwho/domain";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  applicationConfigSchema,
  createSearchService,
  startApplicantCollection
} from "../../packages/application/src";
import {
  altKey,
  eventually,
  resetRepositoryTables,
  rootKey,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { DiscoveryStart } from "../../packages/database/src";
import type { TestRepositories } from "./test-repositories";

const botApiKey = "bot-secret-that-is-at-least-32-characters";
const config = applicationConfigSchema.parse({
  BOT_API_KEY: botApiKey,
  RATE_LIMIT_HASH_SECRET: "rate-secret-that-is-at-least-32-characters"
});
const byPage = { seenByPage: true };

/**
 * Whether the visitor who started a search ever saw it end (#886), and what
 * started each run (#886, #881).
 */
describe("a search's completion, as its page saw it", () => {
  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
  });
  afterAll(async () => {
    await stop();
  });

  const raiderio = {
    async getCharacter(key: CharacterKey) {
      return {
        key,
        displayName: "Fresh",
        className: "Mage",
        level: 80,
        guild: null,
        ownerId: null,
        profileGuess: null,
        declaredMain: null
      };
    }
  };
  const queue = {
    enqueue: async (job: { runId: string }) => job.runId,
    enqueueCharacterEvidence: async () => "evidence-job",
    promoteCharacterEvidence: async () => undefined
  };
  const service = () =>
    createSearchService({ repositories, config, queue, raiderio });

  const seenAt = async (id: string) =>
    (
      await pool.query<{ at: Date | null }>(
        "SELECT completion_seen_at AS at FROM discovery_runs WHERE id = $1",
        [id]
      )
    ).rows[0]!.at;

  async function activeRun(): Promise<string> {
    const run = await repositories.runs.createOrReuse(rootKey, "anonymous");
    await repositories.runs.claim(run.id, 1);
    return run.id;
  }

  it.each(["complete", "failed"] as const)(
    "records the first page told that a run ended %s, and keeps that time",
    async (status) => {
      const id = await activeRun();
      const search = service();
      // Refused by the statement too, so a stale read cannot mark a live run.
      await search.getRun(id, undefined, byPage);
      await repositories.runs.markCompletionSeen(id);
      expect(await seenAt(id)).toBeNull();

      await pool.query(
        "UPDATE discovery_runs SET status = $2, completed_at = now() WHERE id = $1",
        [id, status]
      );
      await expect(search.getRun(id)).resolves.toMatchObject({ status });
      expect(await seenAt(id)).toBeNull();

      await search.getRun(id, undefined, byPage);
      await eventually(async () => (await seenAt(id)) !== null);
      const first = await seenAt(id);
      await repositories.runs.markCompletionSeen(id);
      expect(await seenAt(id)).toEqual(first);
      expect((await repositories.runs.find(id))?.completionSeenAt).toEqual(
        first
      );
    }
  );

  it("records what started each run", async () => {
    const search = service();
    const press = (
      name: string,
      extra: { startedFrom?: "page" | "connection"; bot?: boolean } = {}
    ) =>
      search.create({
        characterUrl: `https://raider.io/characters/eu/silvermoon/${name}`,
        headers: new Headers(
          extra.bot
            ? { authorization: `Bearer ${botApiKey}` }
            : { "x-real-ip": "203.0.113.81" }
        ),
        startedFrom: extra.startedFrom
      });
    await press("a");
    await press("b", { startedFrom: "page" });
    await press("c", { startedFrom: "connection" });
    await press("d", { bot: true });
    await startApplicantCollection({
      key: { region: "eu", realm: "silvermoon", name: "e" },
      observedAt: new Date(),
      discoveryFreshnessHours: 24,
      evidenceFreshnessHours: 24,
      repositories,
      queue,
      raiderio: raiderio
    });
    await repositories.searchReservations.reserve({
      key: { region: "eu", realm: "silvermoon", name: "f" },
      callerClass: "anonymous",
      callerBucketHash: "sweep",
      limit: 1,
      at: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      freshnessCutoff: new Date(),
      startedFrom: "sweep"
    });

    const { rows } = await pool.query(
      `SELECT root_normalized_name AS name, caller_class::text AS caller,
              started_from
         FROM discovery_runs ORDER BY 1`
    );
    expect(rows).toEqual([
      { name: "a", caller: "anonymous", started_from: "search" },
      { name: "b", caller: "anonymous", started_from: "page" },
      { name: "c", caller: "anonymous", started_from: "connection" },
      { name: "d", caller: "bot", started_from: "bot" },
      { name: "e", caller: "bot", started_from: "applicant_sheet" },
      { name: "f", caller: "anonymous", started_from: "sweep" }
    ]);
    await expect(
      pool.query("UPDATE discovery_runs SET started_from = 'free text'")
    ).rejects.toThrow("discovery_runs_started_from_check");
  });

  const anonymousPress = (name: string, startedFrom?: "page" | "connection") =>
    service().create({
      characterUrl: `https://raider.io/characters/eu/silvermoon/${name}`,
      headers: new Headers({ "x-real-ip": "203.0.113.82" }),
      startedFrom
    });

  const reserveFrom = (name: string, startedFrom?: DiscoveryStart) =>
    repositories.searchReservations.reserve({
      key: { region: "eu", realm: "silvermoon", name },
      callerClass: "anonymous",
      callerBucketHash: "joined",
      limit: 100,
      at: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      freshnessCutoff: new Date(),
      startedFrom
    });

  const joins = async () =>
    (
      await pool.query<{
        started_from: string | null;
        joined_from: string | null;
        joined_at: Date | null;
      }>("SELECT started_from, joined_from, joined_at FROM discovery_runs")
    ).rows;

  it.each([
    undefined,
    "sweep",
    "bot",
    "applicant_sheet",
    "connection"
  ] as const)(
    "keeps the start of a run started from %s, and records the first page to join it",
    async (startedFrom) => {
      // The gap in #886: a visitor's page follows a run it did not start.
      const run = await reserveFrom("joined", startedFrom);
      if (run.kind !== "reserved") throw new Error("fixture_not_reserved");
      const start = startedFrom ?? null;

      // Neither of these is a page that will follow the run.
      await reserveFrom("joined", "sweep");
      await anonymousPress("joined", "connection");
      expect(await joins()).toEqual([
        { started_from: start, joined_from: null, joined_at: null }
      ]);

      await expect(anonymousPress("joined")).resolves.toMatchObject({
        kind: "job",
        jobId: run.run.id,
        joinedExistingRun: true
      });
      const first = await joins();
      expect(first).toEqual([
        {
          started_from: start,
          joined_from: "search",
          joined_at: expect.any(Date)
        }
      ]);

      await anonymousPress("joined", "page");
      expect(await joins()).toEqual(first);
    }
  );

  it.each(["search", "page"] as const)(
    "records no join on a run a visitor's own %s started",
    async (startedFrom) => {
      await reserveFrom("joined", startedFrom);
      await anonymousPress("joined");
      expect(await joins()).toEqual([
        { started_from: startedFrom, joined_from: null, joined_at: null }
      ]);
    }
  );

  it("keeps a run's start when createOrReuse reuses it", async () => {
    await reserveFrom("joined", "search");
    await repositories.runs.createOrReuse(
      { region: "eu", realm: "silvermoon", name: "joined" },
      "bot"
    );
    expect(await joins()).toEqual([
      { started_from: "search", joined_from: null, joined_at: null }
    ]);
  });

  it("reads a run's start back, for the run and for the monitor", async () => {
    await reserveFrom("joined", "sweep");
    const [recent] = await repositories.runs.listRecent(1);
    expect(recent).toMatchObject({ startedFrom: "sweep" });
    expect(await repositories.runs.find(recent!.id)).toMatchObject({
      startedFrom: "sweep"
    });
    const old = await repositories.runs.createOrReuse(altKey, "anonymous");
    expect(old.startedFrom).toBeNull();
  });

  // Run verbatim from the document, so they cannot drift from the columns.
  const documentedQueries = () =>
    [
      ...readFileSync(
        new URL("../../docs/operations/following-a-search.md", import.meta.url),
        "utf8"
      ).matchAll(/```sql\n([\s\S]*?)```/g)
    ].map((match) => match[1]!);

  it("runs the documented split by start", async () => {
    const insert = (row: {
      from: string | null;
      name: string;
      joined?: string;
      seconds?: number;
      status?: string;
      createdDaysAgo?: number;
    }) =>
      pool.query(
        `INSERT INTO discovery_runs
           (root_region, root_realm_slug, root_normalized_name, caller_class,
            started_from, joined_from, joined_at, status, created_at,
            completed_at)
         SELECT 'eu', 'silvermoon', $1, 'anonymous', $2, $3,
                CASE WHEN $3::text IS NOT NULL THEN at END,
                $4::discovery_run_status, at,
                at + make_interval(secs => $5::float8)
           FROM (SELECT now() - make_interval(days => $6) AS at) created`,
        [
          row.name,
          row.from,
          row.joined ?? null,
          row.status ?? "complete",
          row.seconds ?? null,
          row.createdDaysAgo ?? 1
        ]
      );
    await pool.query("TRUNCATE fingerprint_sweep_states CASCADE");
    await insert({ from: "sweep", name: "a", seconds: 10 });
    await insert({ from: "sweep", name: "a", seconds: 20, joined: "search" });
    await insert({ from: "sweep", name: "b", seconds: 30, joined: "page" });
    await insert({ from: "sweep", name: "c", status: "running" });
    await insert({ from: "search", name: "b", seconds: 5, status: "failed" });
    await insert({ from: null, name: "d", seconds: 7 });
    await insert({ from: "bot", name: "e", seconds: 7, createdDaysAgo: 8 });
    await pool.query(
      `INSERT INTO fingerprint_sweep_states (region, realm_slug, normalized_name)
       VALUES ('eu', 'silvermoon', 'b')`
    );

    const { rows } = await pool.query(documentedQueries()[1]!);
    expect(rows).toEqual([
      {
        started_from: "sweep",
        runs: "4",
        characters: "3",
        joined_by_search: "1",
        joined_by_page: "1",
        failed: "0",
        run_p50_s: "20.0",
        run_p95_s: "29.0",
        no_sweep_state: "3"
      },
      {
        started_from: "not recorded",
        runs: "1",
        characters: "1",
        joined_by_search: "0",
        joined_by_page: "0",
        failed: "0",
        run_p50_s: "7.0",
        run_p95_s: "7.0",
        no_sweep_state: "1"
      },
      {
        started_from: "search",
        runs: "1",
        characters: "1",
        joined_by_search: "0",
        joined_by_page: "0",
        failed: "1",
        run_p50_s: "5.0",
        run_p95_s: "5.0",
        no_sweep_state: "0"
      }
    ]);
  });

  it("runs the documented query", async () => {
    const queries = documentedQueries();
    expect(queries).toHaveLength(2);

    const insert = (row: {
      from: string | null;
      status?: string;
      seen?: number | null;
      endedMinutesAgo?: number;
      queued?: boolean;
      createdDaysAgo?: number;
      /** The page that joined it, 4 s after it was created. */
      joined?: "search" | "page";
    }) =>
      pool.query(
        `WITH run AS (
           SELECT now() - make_interval(mins => $3, secs => 10, days => $6)
             AS created_at
         )
         INSERT INTO discovery_runs
           (root_region, root_realm_slug, root_normalized_name, caller_class,
            started_from, status, created_at, completed_at,
            completion_seen_at, queue_job_id, joined_from, joined_at)
         SELECT 'eu', 'silvermoon', 'query', 'anonymous', $1,
                $2::discovery_run_status, created_at,
                created_at + interval '10 seconds',
                created_at + make_interval(secs => $4::float8), $5,
                $7, CASE WHEN $7::text IS NOT NULL
                      THEN created_at + interval '4 seconds' END
           FROM run`,
        [
          row.from,
          row.status ?? "complete",
          row.endedMinutesAgo ?? 120,
          row.seen ?? null,
          row.queued === false ? null : "job",
          row.createdDaysAgo ?? 0,
          row.joined ?? null
        ]
      );
    await insert({ from: "search", seen: 12 });
    await insert({ from: "search", seen: 14 });
    await insert({ from: "search" });
    await insert({ from: "search", status: "failed", seen: 11 });
    await insert({ from: "page" });
    // None of these is a finished search whose page could have seen it.
    await insert({ from: null, seen: 1 });
    await insert({ from: "sweep" });
    await insert({ from: "sweep", seen: 12 });
    await insert({ from: "connection" });
    await insert({ from: "bot", seen: 12 });
    await insert({ from: "search", queued: false, status: "failed" });
    await insert({ from: "search", endedMinutesAgo: 5 });
    await insert({ from: "search", createdDaysAgo: 40 });
    await repositories.runs.createOrReuse(altKey, "anonymous");
    // A visitor was waiting on each of these, timed from when they joined.
    await insert({ from: "sweep", joined: "search", seen: 12 });
    await insert({ from: "sweep", joined: "search" });
    await insert({ from: null, joined: "search", seen: 13 });
    await insert({ from: "sweep", joined: "page", seen: 15 });

    const { rows } = await pool.query(queries[0]!);
    const row = (
      visitor: string,
      started_from: string,
      status: string,
      figures: [number, number, string, string | null, string | null]
    ) => ({
      visitor,
      started_from,
      status,
      finished: `${figures[0]}`,
      seen: `${figures[1]}`,
      never_seen: `${figures[0] - figures[1]}`,
      never_seen_percent: figures[2],
      run_p50_s: "10.0",
      seen_p50_s: figures[3],
      seen_p95_s: figures[4]
    });
    expect(rows).toEqual([
      row("page", "page", "complete", [1, 0, "100.0", null, null]),
      row("page", "sweep", "complete", [1, 1, "0.0", "11.0", "11.0"]),
      row("search", "not recorded", "complete", [1, 1, "0.0", "9.0", "9.0"]),
      row("search", "search", "complete", [3, 2, "33.3", "13.0", "13.9"]),
      row("search", "search", "failed", [1, 1, "0.0", "11.0", "11.0"]),
      row("search", "sweep", "complete", [2, 1, "50.0", "8.0", "8.0"])
    ]);
  });
});
