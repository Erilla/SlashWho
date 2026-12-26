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
import type { TestRepositories } from "./test-repositories";

const botApiKey = "bot-secret-that-is-at-least-32-characters";
const config = applicationConfigSchema.parse({
  BOT_API_KEY: botApiKey,
  RATE_LIMIT_HASH_SECRET: "rate-secret-that-is-at-least-32-characters"
});
const byPage = { seenByPage: true };

/**
 * Whether the visitor who started a search ever saw it end, and what started
 * each run (#886).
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

  it("records what started each run, and leaves the bot's to its caller class", async () => {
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
    // Joining a run does not change what started it.
    await press("d");
    await startApplicantCollection({
      key: { region: "eu", realm: "silvermoon", name: "e" },
      observedAt: new Date(),
      discoveryFreshnessHours: 24,
      evidenceFreshnessHours: 24,
      repositories,
      queue,
      raiderio: raiderio as never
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
      { name: "d", caller: "bot", started_from: null },
      { name: "e", caller: "bot", started_from: null },
      { name: "f", caller: "anonymous", started_from: "sweep" }
    ]);
    await expect(
      pool.query("UPDATE discovery_runs SET started_from = 'free text'")
    ).rejects.toThrow("discovery_runs_started_from_check");
  });

  it("runs the documented query", async () => {
    // Run verbatim from the document, so it cannot drift from the columns.
    const queries = [
      ...readFileSync(
        new URL("../../docs/operations/following-a-search.md", import.meta.url),
        "utf8"
      ).matchAll(/```sql\n([\s\S]*?)```/g)
    ].map((match) => match[1]!);
    expect(queries).toHaveLength(1);

    const insert = (row: {
      from: string | null;
      status?: string;
      seen?: number | null;
      endedMinutesAgo?: number;
      queued?: boolean;
      createdDaysAgo?: number;
    }) =>
      pool.query(
        `WITH run AS (
           SELECT now() - make_interval(mins => $3, secs => 10, days => $6)
             AS created_at
         )
         INSERT INTO discovery_runs
           (root_region, root_realm_slug, root_normalized_name, caller_class,
            started_from, status, created_at, completed_at,
            completion_seen_at, queue_job_id)
         SELECT 'eu', 'silvermoon', 'query', 'anonymous', $1,
                $2::discovery_run_status, created_at,
                created_at + interval '10 seconds',
                created_at + make_interval(secs => $4::float8), $5
           FROM run`,
        [
          row.from,
          row.status ?? "complete",
          row.endedMinutesAgo ?? 120,
          row.seen ?? null,
          row.queued === false ? null : "job",
          row.createdDaysAgo ?? 0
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
    await insert({ from: "connection" });
    await insert({ from: "search", queued: false, status: "failed" });
    await insert({ from: "search", endedMinutesAgo: 5 });
    await insert({ from: "search", createdDaysAgo: 40 });
    await repositories.runs.createOrReuse(altKey, "anonymous");

    const { rows } = await pool.query(queries[0]!);
    expect(rows).toEqual([
      {
        started_from: "page",
        status: "complete",
        finished: "1",
        seen: "0",
        never_seen: "1",
        never_seen_percent: "100.0",
        run_p50_s: "10.0",
        seen_p50_s: null,
        seen_p95_s: null
      },
      {
        started_from: "search",
        status: "complete",
        finished: "3",
        seen: "2",
        never_seen: "1",
        never_seen_percent: "33.3",
        run_p50_s: "10.0",
        seen_p50_s: "13.0",
        seen_p95_s: "13.9"
      },
      {
        started_from: "search",
        status: "failed",
        finished: "1",
        seen: "1",
        never_seen: "0",
        never_seen_percent: "0.0",
        run_p50_s: "10.0",
        seen_p50_s: "11.0",
        seen_p95_s: "11.0"
      }
    ]);
  });
});
