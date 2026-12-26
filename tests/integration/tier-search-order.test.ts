import { readFileSync } from "node:fs";

import { type CharacterKey, supportedRaidCatalogue } from "@slashwho/domain";
import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import {
  searchDossierTier,
  type SearchDossierTierResult
} from "../../packages/application/src";
import {
  createDiscoveryQueue,
  evidenceRunPriority,
  type CharacterMythicKillInput,
  type DiscoveryQueue
} from "../../packages/database/src";
import {
  eventually,
  mythicKill,
  mythicWipe,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

const HOUR = 60 * 60 * 1_000;
const queueName = "collect-character-evidence";

/** A press's order, and what it settles, on the real store and queue (#851). */
describe("ordering and settling a tier search press", () => {
  const tier = supportedRaidCatalogue().find(
    (raid) => raid.raidName === "The Eternal Palace"
  )!.raidId;
  const at = new Date("2026-12-24T12:00:00.000Z");
  const ago = (hours: number) => new Date(at.getTime() - hours * HOUR);
  const palaceKill = mythicKill({
    raidId: "2164",
    raidName: "The Eternal Palace",
    bossName: "Queen Azshara",
    journalBossId: null
  });

  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;
  let queue: DiscoveryQueue;

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
    queue = createDiscoveryQueue({
      connectionString: pool.options.connectionString!
    });
    await queue.start();
  });
  afterEach(async () => {
    await queue.stop({ graceful: false, timeoutMs: 1_000 });
    await pool.query("DELETE FROM pgboss.job WHERE name = $1", [queueName]);
  });
  afterAll(async () => {
    await stop();
  });

  const character = (name: string): CharacterKey => ({
    region: "eu",
    realm: "silvermoon",
    name
  });

  async function collected(
    name: string,
    kills: readonly CharacterMythicKillInput[] = [],
    completedAt = ago(100),
    wipes: Parameters<TestRepositories["evidence"]["publish"]>[1]["wipes"] = []
  ): Promise<CharacterKey> {
    const key = character(name);
    const { run } = await repositories.evidence.reserve({
      key,
      origin: "dossier_read",
      at: completedAt,
      freshnessCutoff: completedAt
    });
    await repositories.evidence.claim(run.id, 1);
    await repositories.evidence.publish(run.id, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills,
      wipes,
      tierBests: [],
      completedAt
    });
    return key;
  }

  /** One finished tier search, stored as the worker stores it. */
  async function searchedBefore(
    key: CharacterKey,
    options: {
      hoursAgo?: number;
      requests?: number;
      outcome?: string;
      cursor?: boolean;
      zoneRankings?: number;
    } = {}
  ): Promise<void> {
    const createdAt = ago(options.hoursAgo ?? 48);
    const reservation = await repositories.evidence.reserveTierSearch({
      key,
      raidId: tier,
      at: createdAt,
      searchedSince: createdAt
    });
    if (reservation.kind !== "reserved") throw new Error("not_reserved");
    const runId = reservation.run.id;
    await repositories.evidence.claim(runId, 1);
    await repositories.evidence.publish(runId, {
      state: options.cursor ? "partial" : "complete",
      limitationCode: options.cursor ? "request_cap" : null,
      parseLimitationCode: null,
      scanSkipped: true,
      rankedBackfillCursor: options.cursor
        ? {
            journalRaidId: tier,
            zoneIds: [23],
            zonesLoaded: true,
            zoneIndex: 0,
            encounterIds: [],
            encountersLoaded: false,
            encounterIndex: 0,
            metricIndex: 0,
            reportIndex: 0
          }
        : null,
      kills: [],
      wipes: [],
      tierBests: [],
      completedAt: new Date(createdAt.getTime() + 2_000)
    });
    const requests = options.requests ?? 0;
    await repositories.evidence.recordRunCost({
      runId,
      attempt: 1,
      outcome: options.cursor ? "partial" : "complete",
      credentials: "own",
      mode: "tier_search",
      limitationCode: options.cursor ? "request_cap" : null,
      parseLimitationCode: null,
      raiderIoLimitationCode: null,
      limitationQuery: null,
      pointsSpent: 30,
      pointsLimitPerHour: 18_000,
      pointsRemainingBefore: 17_000,
      pointsRemainingAfter: 16_970,
      requestCapUsed: 0,
      parseRequestCapUsed: 0,
      requests: {
        historyScan: 0,
        guildAttendance: requests,
        reportHydration: 0,
        zoneRankings: options.zoneRankings ?? 6,
        fightParses: 0,
        rankingIdentities: 0
      },
      recovery: {
        raiderIoOutcome: null,
        raiderIoMs: null,
        verifiedKillsSearched: null,
        verifiedKillsSkippedEmpty: null,
        recoveredKills: null
      },
      tierSearch: {
        raidId: tier,
        outcome: (options.outcome ?? "complete") as "complete",
        requests,
        guilds: requests > 0 ? 1 : 0,
        reportsHydrated: 0,
        recoveredKills: 0,
        recoveredWipes: 0
      }
    });
  }

  const press = (
    keys: readonly CharacterKey[]
  ): Promise<SearchDossierTierResult> =>
    searchDossierTier({
      root: keys[0]!,
      subjects: keys.map((key) => ({ key, displayName: key.name })),
      raidId: tier,
      at,
      repositories,
      queue,
      charge: {
        callerBucketHash: "tier-search:press",
        limit: 100,
        expiresAt: ago(-1)
      }
    });
  const outcomes = (result: SearchDossierTierResult) =>
    result.kind === "searched"
      ? result.characters.map((item) => item.outcome.kind)
      : result.kind;

  /** Runs everything queued, one at a time as the worker does. */
  async function delivered(count: number): Promise<string[]> {
    const names: string[] = [];
    await queue.workCharacterEvidence(async (job) => {
      const run = await repositories.evidence.find(job.runId);
      names.push(run!.key.name);
    });
    await eventually(async () => names.length === count, 20_000);
    return names;
  }

  async function charges(): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM rate_limit_events"
    );
    return rows[0]!.n;
  }

  it("runs a mixed press's short searches before its long ones", async () => {
    const heavy = await collected("heavy", [palaceKill]);
    await searchedBefore(heavy, { requests: 58 });
    const unknown = await collected("unknown");
    const cheap = await collected("cheap");
    // Too old to answer for a search now, and still a measure of one.
    await searchedBefore(cheap, { hoursAgo: 24 * 8 });

    expect(outcomes(await press([heavy, unknown, cheap]))).toEqual([
      "queued",
      "queued",
      "queued"
    ]);

    expect(await delivered(3)).toEqual(["cheap", "unknown", "heavy"]);
  }, 40_000);

  it("passes no waiting reader's run, and lets no later press pass its long one", async () => {
    // A visitor's read queued first, and another press sent afterwards.
    const reader = await collected("reader");
    const read = await repositories.evidence.reserve({
      key: reader,
      origin: "dossier_read",
      at,
      freshnessCutoff: at
    });
    await queue.enqueueCharacterEvidence(read.run.id, {
      priority: evidenceRunPriority("dossier_read")
    });
    const heavy = await collected("heavy", [palaceKill]);
    await searchedBefore(heavy, { requests: 58 });
    const cheap = await collected("cheap");
    const later = await collected("later");
    await press([heavy, cheap]);
    await press([later]);
    // A visitor waiting for a first dossier still goes ahead of all of them.
    const first = await collected("first");
    const initial = await repositories.evidence.reserve({
      key: first,
      origin: "dossier_initial",
      at,
      freshnessCutoff: at
    });
    await queue.enqueueCharacterEvidence(initial.run.id, {
      priority: evidenceRunPriority("dossier_initial")
    });

    expect(await delivered(5)).toEqual([
      "first",
      "reader",
      "cheap",
      "heavy",
      "later"
    ]);
  }, 40_000);

  it("creates one run for each character when two presses race", async () => {
    const heavy = await collected("heavy", [palaceKill]);
    const cheap = await collected("cheap");
    const empty = await collected("empty");
    await searchedBefore(empty);

    const results = await Promise.all([
      press([heavy, cheap, empty]),
      press([cheap, empty, heavy])
    ]);

    const kinds = results.flatMap((result) =>
      result.kind === "searched"
        ? result.characters.map((item) => [item.key.name, item.outcome.kind])
        : []
    );
    for (const name of ["heavy", "cheap"]) {
      expect(
        kinds
          .filter(([key]) => key === name)
          .map(([, kind]) => kind)
          .sort()
      ).toEqual(["busy", "queued"]);
    }
    expect(kinds.filter(([key]) => key === "empty")).toEqual([
      ["empty", "settled"],
      ["empty", "settled"]
    ]);
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1",
      [queueName]
    );
    expect(rows[0]!.n).toBe(2);
  }, 40_000);

  it("queues, stores and charges nothing when every character is settled", async () => {
    const keys = [
      await collected("one"),
      await collected("two", [mythicKill()])
    ];
    for (const key of keys) await searchedBefore(key);
    const runs = async () =>
      (await pool.query("SELECT id FROM character_evidence_runs")).rowCount;
    const before = await runs();

    expect(await press(keys)).toEqual({
      kind: "searched",
      characters: keys.map((key) => ({
        key,
        displayName: key.name,
        outcome: {
          kind: "settled",
          searchedAt: ago(48),
          searchableAgainAt: ago(48 - 7 * 24)
        }
      }))
    });

    expect(await runs()).toBe(before);
    expect(await charges()).toBe(0);
  });

  describe("a character that only looks settled is searched again", () => {
    it.each<[string, (key: CharacterKey) => Promise<unknown>]>([
      ["guilds were walked", (key) => searchedBefore(key, { requests: 9 })],
      [
        "reports were left unread",
        (key) => searchedBefore(key, { outcome: "unprovable" })
      ],
      [
        "its attendance is complete but its ranked walk is not",
        (key) => searchedBefore(key, { cursor: true })
      ],
      [
        "its ranked walk was finished by a later run",
        async (key) => {
          await searchedBefore(key, { hoursAgo: 72, cursor: true });
          await searchedBefore(key, { hoursAgo: 48 });
        }
      ],
      [
        "a newer search of it failed",
        async (key) => {
          await searchedBefore(key, { hoursAgo: 72 });
          const newer = await repositories.evidence.reserveTierSearch({
            key,
            raidId: tier,
            at: ago(30),
            searchedSince: ago(30)
          });
          if (newer.kind !== "reserved") throw new Error("not_reserved");
          await repositories.evidence.claim(newer.run.id, 1);
          await repositories.evidence.fail(newer.run.id, "unavailable");
        }
      ],
      [
        "its cost was not recorded",
        async (key) => {
          await searchedBefore(key);
          await pool.query("DELETE FROM character_evidence_run_costs");
        }
      ],
      [
        "older evidence rules made the search",
        async (key) => {
          await searchedBefore(key);
          await pool.query(
            "UPDATE character_evidence_runs SET evidence_version = evidence_version - 1"
          );
        }
      ],
      [
        "a kill of the tier has been stored since",
        async (key) => {
          await searchedBefore(key);
          await collected(key.name, [palaceKill], ago(5));
        }
      ],
      [
        "a wipe in the tier has been stored since",
        async (key) => {
          await searchedBefore(key);
          await collected(key.name, [], ago(5), [
            mythicWipe({
              raidName: "The Eternal Palace",
              bossName: "Queen Azshara",
              journalBossId: null
            })
          ]);
        }
      ],
      [
        "a former name has been linked since",
        async (key) => {
          await searchedBefore(key);
          await pool.query(
            `WITH root AS (
               INSERT INTO characters
                 (region, realm_slug, normalized_name, display_name, class_name, level, raider_io_url)
               VALUES ($1, $2, $3, $3, 'Mage', 80, 'https://raider.io/characters/eu/silvermoon/x')
               RETURNING id)
             INSERT INTO character_historic_aliases
               (character_id, region, realm_slug, normalized_name, created_at)
             SELECT id, $1, $2, 'former', $4 FROM root`,
            [key.region, key.realm, key.name, ago(5)]
          );
        }
      ]
    ])("%s", async (_what, prepare) => {
      const key = await collected("ryii");
      await prepare(key);

      expect(outcomes(await press([key]))).toEqual(["queued"]);
      expect(await charges()).toBe(1);
    });
  });

  it("runs the document's queries, which name no character", async () => {
    const queries = [
      ...readFileSync(
        new URL("../../docs/operations/tier-search-press.md", import.meta.url),
        "utf8"
      ).matchAll(/```sql\n([\s\S]*?)```/g)
    ].map((match) => match[1]!);
    expect(queries).toHaveLength(3);
    const keys = [
      await collected("shortsearch"),
      await collected("longsearch", [palaceKill])
    ];
    await searchedBefore(keys[0]!, { hoursAgo: 72 });
    await searchedBefore(keys[0]!, { hoursAgo: 24 });
    await searchedBefore(keys[1]!, { hoursAgo: 24, requests: 58 });
    // The queries look back from today, and the fixtures have a fixed date.
    // The first run waited 1 s and the second 30 s.
    await pool.query(
      `UPDATE character_evidence_runs SET
         started_at = created_at + CASE normalized_name
           WHEN 'shortsearch' THEN interval '1 second'
           ELSE interval '30 seconds' END,
         completed_at = created_at + interval '40 seconds'
       WHERE origin = 'tier_search'`
    );
    await pool.query(
      `UPDATE character_evidence_runs SET
         created_at = created_at + (now() - $1::timestamptz),
         started_at = started_at + (now() - $1::timestamptz),
         completed_at = completed_at + (now() - $1::timestamptz)`,
      [at]
    );

    const [runs, presses, repeats] = await Promise.all(
      queries.map((query) => pool.query(query))
    );

    expect(
      runs!.rows.map((row) => [
        Number(row.press),
        Number(row.ran),
        Number(row.wait_s),
        row.tier_search_requests
      ])
    ).toEqual([
      [1, 1, 1, 0],
      [1, 2, 30, 58],
      [2, 1, 1, 0]
    ]);
    expect(presses!.rows).toEqual([
      expect.objectContaining({
        runs: "2",
        median_done_s: "40.0",
        last_done_s: "40.0",
        total_run_s: "49.0"
      })
    ]);
    expect(repeats!.rows).toEqual([
      expect.objectContaining({ repeats: "1", points: "30.0", measured: "1" })
    ]);
    for (const result of [runs, presses, repeats])
      expect(JSON.stringify(result!.rows)).not.toMatch(
        /shortsearch|longsearch/
      );
  });

  it("joins a collection in flight rather than settling over it", async () => {
    const key = await collected("ryii");
    await searchedBefore(key);
    await repositories.evidence.reserve({
      key,
      origin: "dossier_read",
      at,
      freshnessCutoff: at
    });

    expect(outcomes(await press([key]))).toEqual(["busy"]);
  });

  it("answers a search inside the day as recent, not settled", async () => {
    const key = await collected("ryii");
    await searchedBefore(key, { hoursAgo: 3 });

    expect(outcomes(await press([key]))).toEqual(["recent"]);
    expect(await charges()).toBe(0);
  });
});
