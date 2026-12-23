import { readFileSync } from "node:fs";
import type { CharacterKey } from "@slashwho/domain";
import type { Pool, PoolClient, QueryResult } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type {
  CharacterMythicKillInput,
  CharacterMythicWipeInput,
  CharacterRaiderIoFirstKillInput,
  CharacterTierBestParseInput
} from "../../packages/database/src";
import {
  mythicKill,
  mythicWipe,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * Pruning superseded evidence copies (#898). Every test that claims "nothing
 * changed" builds two characters with one history, prunes only one of them,
 * and compares what the loaders and the next publish make of each.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TABLES = [
  "character_mythic_kills",
  "character_mythic_wipes",
  "character_tier_best_parses",
  "character_raiderio_first_kills"
] as const;
/** The Journal id `lookupRaidForEvidence` gives the fixtures' raid. */
const RAID = "1273";

const pruned: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "pruned"
};
const control: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "control"
};

const operations = (name: string) =>
  readFileSync(
    new URL(`../../docs/operations/${name}`, import.meta.url),
    "utf8"
  );

const kill = (
  fight: number,
  damage?: number,
  overrides: Partial<CharacterMythicKillInput> = {}
) =>
  mythicKill({
    bossId: String(1000 + fight),
    fightUrl: `https://www.warcraftlogs.com/reports/kill#fight=${fight}`,
    killedAt: new Date(Date.UTC(2026, 7, 4, 12, fight)).toISOString(),
    performance: {
      spec:
        damage === undefined
          ? null
          : { name: "Arcane", iconUrl: "https://example.test/arcane.jpg" },
      damage:
        damage === undefined
          ? { state: "unavailable" }
          : { state: "available", percentile: damage },
      healing: { state: "not_applicable" },
      bossDamage: { state: "unavailable" }
    },
    ...overrides
  });

const wipe = (fight: number): CharacterMythicWipeInput =>
  mythicWipe({
    fightUrl: `https://www.warcraftlogs.com/reports/wipe#fight=${fight}`,
    attemptedAt: new Date(Date.UTC(2026, 7, 4, 11, fight)).toISOString()
  });

const tierBest = (
  raidId: string,
  boss: number,
  damage: number
): CharacterTierBestParseInput => ({
  raidId,
  raidName: "Nerub-ar Palace",
  bossId: String(boss),
  bossName: `Boss ${boss}`,
  rankingsUrl: `https://www.warcraftlogs.com/character/eu/silvermoon/x#zone=${raidId}`,
  performance: {
    spec: { name: "Arcane", iconUrl: "https://example.test/arcane.jpg" },
    damage: { state: "available", percentile: damage },
    healing: { state: "not_applicable" },
    bossDamage: { state: "unavailable" }
  }
});

const FIRST_KILL_RAID = "tier-mn-1";
const firstKill = (
  boss: number,
  overrides: Partial<CharacterRaiderIoFirstKillInput> = {}
): CharacterRaiderIoFirstKillInput => ({
  raidSlug: FIRST_KILL_RAID,
  bossSlug: `boss-${boss}`,
  killedAt: new Date(Date.UTC(2026, 6, 20, 17, boss)).toISOString(),
  guild: { name: "Fixture Guild Alfa", realm: "draenor", region: "eu" },
  loggedEncounterId: 700_000 + boss,
  encounterState: "read",
  encounterLimitationCode: null,
  historicWorldRank: null,
  historicRankCheckedAt: "2026-08-05T00:00:00.000Z",
  presenceChecked: true,
  ...overrides
});

interface Publication {
  state?: "complete" | "partial";
  mode?: "full" | "tier_search";
  kills?: CharacterMythicKillInput[];
  wipes?: CharacterMythicWipeInput[];
  tierBests?: CharacterTierBestParseInput[];
  parsedFightUrls?: string[];
  /** Absent: the run did not read the kill list. Present: it asked the raid. */
  firstKills?: CharacterRaiderIoFirstKillInput[];
}

describe("pruning superseded evidence copies (#898)", () => {
  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;
  let start: number;

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
    start = Date.now() - 60 * DAY;
  });
  afterAll(async () => {
    await stop();
  });

  async function reserve(
    key: CharacterKey,
    at: Date,
    mode: Publication["mode"] = "full"
  ): Promise<string> {
    const reservation =
      mode === "tier_search"
        ? await repositories.evidence.reserveTierSearch({
            key,
            raidId: RAID,
            at,
            // Past every earlier search, so none counts as recent.
            searchedSince: new Date(Date.now() + DAY)
          })
        : await repositories.evidence.reserve({
            origin: "dossier_read",
            key,
            freshnessCutoff: new Date(at.getTime() + 1),
            at
          });
    if (reservation.kind !== "reserved") throw new Error(reservation.kind);
    return reservation.run.id;
  }

  const publishRun = (runId: string, at: Date, input: Publication) =>
    repositories.evidence.publish(runId, {
      state: input.state ?? "partial",
      limitationCode:
        (input.state ?? "partial") === "partial" ? "history_limit" : null,
      parseLimitationCode: null,
      kills: input.kills ?? [],
      wipes: input.wipes ?? [],
      tierBests: input.tierBests ?? [],
      ...(input.parsedFightUrls
        ? { parsedFightUrls: input.parsedFightUrls }
        : {}),
      ...(input.firstKills
        ? {
            raiderIoFirstKills: {
              kills: input.firstKills,
              askedRaidSlugs: [FIRST_KILL_RAID],
              limitationCode: null
            }
          }
        : {}),
      completedAt: at
    });

  async function publish(key: CharacterKey, at: Date, input: Publication) {
    const runId = await reserve(key, at, input.mode);
    await publishRun(runId, at, input);
    return runId;
  }

  /** One publication a day, for both characters, from sixty days ago. */
  async function history(publications: readonly Publication[]) {
    const ids: string[] = [];
    for (const [index, input] of publications.entries()) {
      const at = new Date(start + index * DAY);
      ids.push(await publish(pruned, at, input));
      await publish(control, at, input);
    }
    return ids;
  }

  const prune = (
    options: Partial<
      Parameters<TestRepositories["evidence"]["pruneSupersededEvidence"]>[0]
    > = {}
  ) =>
    repositories.evidence.pruneSupersededEvidence({
      supersededBefore: new Date(Date.now() - DAY),
      walBudgetBytes: Number.MAX_SAFE_INTEGER,
      timeBudgetMs: 60_000,
      shouldStop: () => false,
      ...options
    });

  /**
   * Marks the control's runs done, so a pass prunes `pruned` alone. A marked
   * run still gives up its first kills, so those are taken out of the table
   * until the function returned puts them back.
   */
  async function spareControl() {
    await pool.query(
      `UPDATE character_evidence_runs SET superseded_evidence_pruned_at = now()
        WHERE normalized_name = $1`,
      [control.name]
    );
    const saved = await pool.query<{ row: unknown }>(
      `DELETE FROM character_raiderio_first_kills kill
        USING character_evidence_runs run
        WHERE run.id = kill.evidence_run_id AND run.normalized_name = $1
        RETURNING to_jsonb(kill) AS row`,
      [control.name]
    );
    return () =>
      pool.query(
        `INSERT INTO character_raiderio_first_kills
           SELECT * FROM jsonb_populate_recordset(
             NULL::character_raiderio_first_kills, $1::jsonb)`,
        [JSON.stringify(saved.rows.map(({ row }) => row))]
      );
  }

  async function prunePruned() {
    const restoreControl = await spareControl();
    const result = await prune();
    await restoreControl();
    expect(result).toMatchObject({ stopReason: "complete" });
    return result;
  }

  async function count(table: string, runId?: string): Promise<number> {
    const result = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ${table}
        WHERE $1::uuid IS NULL OR evidence_run_id = $1`,
      [runId ?? null]
    );
    return result.rows[0]!.count;
  }

  /** A run's rows without the ids that differ between two characters. */
  async function rowsOf(runId: string) {
    const rows: Record<string, unknown[]> = {};
    for (const table of TABLES) {
      const result = await pool.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(t) - 'id' - 'evidence_run_id' AS row FROM ${table} t
          WHERE evidence_run_id = $1
          ORDER BY (to_jsonb(t) - 'id' - 'evidence_run_id')::text`,
        [runId]
      );
      rows[table] = result.rows.map(({ row }) => row);
    }
    return rows;
  }

  /** Everything a dossier, a scan or the scheduler reads for a character. */
  async function reads(key: CharacterKey) {
    const completed = (await repositories.evidence.getCompleted(key))!;
    let scheduling: unknown;
    const at = new Date();
    const reservation = await repositories.evidence.reserveForScheduling!(
      {
        origin: "dossier_read",
        key,
        // Ahead of the newest run, so the scheduling reads always happen.
        freshnessCutoff: new Date(at.getTime() + DAY),
        at
      },
      async ({ completed: selection, reads: scheduled }) => {
        scheduling = {
          settlement: selection
            ? [...(await scheduled.completedSettlementKills(selection))].sort(
                (a, b) => a.fightUrl.localeCompare(b.fightUrl)
              )
            : [],
          hydrated: await scheduled.hydratedFightUrls(key, at),
          tiers: await scheduled.storedEvidenceTiers(key),
          zones: await scheduled.collectedTierZones(key)
        };
        return false;
      }
    );
    if (reservation.kind === "reserved")
      await repositories.evidence.fail(reservation.run.id, "test_read_only");
    const all = {
      kills: completed.kills,
      wipes: completed.wipes,
      tierBests: completed.tierBests,
      firstKills: completed.raiderIoFirstKills,
      storedFirstKills:
        await repositories.evidence.storedRaiderIoFirstKills!(key),
      wipeCapable: completed.wipeCapable,
      evidenceVersion: completed.evidenceVersion,
      completedAt: completed.run.completedAt,
      limitationCode: completed.run.limitationCode,
      hydrated: await repositories.evidence.hydratedFightUrls(key, at),
      tiers: await repositories.evidence.storedEvidenceTiers(key),
      zones: await repositories.evidence.collectedTierZones(key),
      scheduling
    };
    // Row ids are the one thing two characters with one history differ in.
    return JSON.parse(
      JSON.stringify(all, (name, value: unknown) =>
        name === "id" ? undefined : value
      )
    ) as typeof all;
  }

  /** The same dossier now, and the same rows from the same next publish. */
  async function expectNoDifference(next: Publication) {
    expect(await reads(pruned)).toEqual(await reads(control));
    const at = new Date();
    const mine = await publish(pruned, at, next);
    const theirs = await publish(control, at, next);
    expect(await rowsOf(mine)).toEqual(await rowsOf(theirs));
    expect(await reads(pruned)).toEqual(await reads(control));
  }

  const nextPublications: [string, Publication][] = [
    [
      "partial",
      {
        kills: [kill(9, 40)],
        wipes: [wipe(9)],
        // Finds one kill again unread, and one more: the rest are carried.
        firstKills: [
          firstKill(1, {
            encounterState: "unavailable",
            loggedEncounterId: null,
            historicRankCheckedAt: null
          }),
          firstKill(9)
        ]
      }
    ],
    [
      "complete",
      {
        state: "complete",
        // Re-finds fights every history below stored or lost, with nothing
        // attached, so whatever they carry can only come from storage.
        kills: [kill(1), kill(2), kill(3)],
        wipes: [wipe(1)],
        firstKills: [firstKill(2, { historicRankCheckedAt: null })]
      }
    ],
    // A complete run drops what it does not find again, except a kill the
    // newest tier search confirmed: only that search's own run says so, even
    // when newer runs hold copies of it.
    [
      "complete, finding less,",
      { state: "complete", kills: [kill(1)], wipes: [] }
    ],
    ["tier search", { mode: "tier_search", kills: [kill(8, 70)] }]
  ];

  describe.each(nextPublications)("before a %s publish", (_name, next) => {
    it("changes nothing after a long chain of partial runs", async () => {
      await history(
        Array.from({ length: 12 }, (_unused, index) => ({
          kills: [kill(1 + (index % 4), index % 2 ? 60 + index : undefined)],
          wipes: [wipe(index), wipe(index + 1)],
          tierBests: [tierBest("42", index % 3, index)],
          parsedFightUrls: [kill(1 + (index % 4)).fightUrl],
          firstKills: [firstKill(index % 5)]
        }))
      );
      const before = await count("character_mythic_wipes");
      const result = await prunePruned();
      expect(result.runs).toBe(11);
      expect(result.wipes).toBeGreaterThan(50);
      expect(result.firstKills).toBeGreaterThan(20);
      expect(await count("character_mythic_wipes")).toBe(before - result.wipes);
      await expectNoDifference(next);
    });

    it("changes nothing after a complete run between partial ones", async () => {
      await history([
        {
          kills: [kill(1, 50), kill(2, 0)],
          wipes: [wipe(1)],
          firstKills: [firstKill(1), firstKill(2), firstKill(3)]
        },
        { kills: [kill(3)], wipes: [wipe(2)] },
        {
          state: "complete",
          kills: [kill(1), kill(2)],
          wipes: [wipe(2)],
          tierBests: [tierBest("42", 1, 0)],
          // Drops first kill 3.
          firstKills: [firstKill(1), firstKill(2)]
        },
        { kills: [kill(4, 99)], wipes: [wipe(3)] },
        { kills: [kill(5)] }
      ]);
      const result = await prunePruned();
      expect(result.kills).toBeGreaterThan(0);
      await expectNoDifference(next);
    });

    it("changes nothing when only tier searches followed", async () => {
      await history([
        {
          state: "complete",
          kills: [kill(1, 50)],
          wipes: [wipe(1)],
          tierBests: [tierBest("42", 1, 30)],
          firstKills: [firstKill(1), firstKill(2)]
        },
        { mode: "tier_search", kills: [kill(2, 61)] },
        { mode: "tier_search", kills: [kill(3)] },
        { mode: "tier_search", kills: [kill(4, 0)] }
      ]);
      const result = await prunePruned();
      // Two older searches; the full run and the newest search are kept.
      expect(result.runs).toBe(2);
      await expectNoDifference(next);
    });

    it("changes nothing when a complete run hides a tier search's kills", async () => {
      // The search's kill is on no later scan, so only its own run holds it.
      await history([
        { state: "complete", kills: [kill(1, 50)] },
        { mode: "tier_search", kills: [kill(2, 61)] },
        { state: "complete", kills: [kill(1)] },
        { state: "complete", kills: [kill(1)] }
      ]);
      await prunePruned();
      await expectNoDifference(next);
    });

    it("keeps the parse, rank and read time of a fight that disappears", async () => {
      const [first] = await history([
        {
          kills: [
            kill(1, 0),
            kill(3, 88, {
              historicWorldRank: 12,
              historicRankCheckedAt: "2026-08-05T00:00:00.000Z"
            })
          ],
          wipes: [wipe(5)],
          parsedFightUrls: [kill(3).fightUrl]
        },
        { state: "complete", kills: [kill(1)] },
        { state: "complete", kills: [kill(1)] },
        { state: "complete", kills: [kill(1)] }
      ]);
      await prunePruned();
      // Fight 3 and wipe 5 are on no newer run; fight 1 is.
      expect(await count("character_mythic_kills", first)).toBe(1);
      expect(await count("character_mythic_wipes", first)).toBe(1);
      await expectNoDifference(next);
    });
  });

  it("carries a reappearing fight's stored parse through a complete publish", async () => {
    await history([
      { kills: [kill(1), kill(3, 0)], parsedFightUrls: [kill(3).fightUrl] },
      { state: "complete", kills: [kill(1)] },
      { state: "complete", kills: [kill(1)] }
    ]);
    await prunePruned();
    const runId = await publish(pruned, new Date(), {
      state: "complete",
      kills: [kill(1), kill(3)]
    });
    const rows = (await rowsOf(runId)).character_mythic_kills as Record<
      string,
      unknown
    >[];
    expect(rows.find((row) => row.fight_url === kill(3).fightUrl)).toEqual(
      expect.objectContaining({
        damage_parse_state: "available",
        damage_percentile: 0,
        parses_read_at: expect.any(String)
      })
    );
  });

  describe("what a newer copy must match", () => {
    /** Two complete runs of one kill, a newest one, and one column edited. */
    async function edited(sql: string) {
      const ids = await history([
        { state: "complete", kills: [kill(1, 50)] },
        { state: "complete", kills: [kill(1, 50)] },
        { state: "complete", kills: [kill(1, 50)] }
      ]);
      await pool.query(
        `UPDATE character_mythic_kills SET ${sql} WHERE evidence_run_id = $1`,
        [ids[0]]
      );
      await prune();
      return {
        old: await count("character_mythic_kills", ids[0]),
        middle: await count("character_mythic_kills", ids[1])
      };
    }

    it("deletes an older copy that matches", async () => {
      expect(await edited("boss_name = 'Renamed'")).toEqual({
        old: 0,
        middle: 0
      });
    });

    it.each([
      ["a later collected_at", "collected_at = now()"],
      ["a parses_read_at", "parses_read_at = now()"],
      [
        "a healing parse of zero",
        "healing_parse_state = 'available', healing_percentile = 0"
      ],
      [
        "a boss damage parse",
        "boss_damage_parse_state = 'available', boss_damage_percentile = 7"
      ],
      ["a historic rank", "historic_world_rank = 5"],
      ["a rank lookup time", "historic_rank_checked_at = now()"]
    ])("keeps an older copy that alone has %s", async (_name, sql) => {
      expect(await edited(sql)).toEqual({ old: 1, middle: 0 });
    });

    it.each([
      [
        "a damage parse",
        "damage_parse_state = 'unavailable', damage_percentile = NULL"
      ],
      ["a spec", "spec_name = NULL, spec_icon_url = NULL"]
    ])("keeps an older copy when newer ones lack %s", async (_name, sql) => {
      const ids = await history([
        { state: "complete", kills: [kill(1, 50)] },
        { state: "complete", kills: [kill(1, 50)] },
        { state: "complete", kills: [kill(1, 50)] }
      ]);
      await pool.query(
        `UPDATE character_mythic_kills SET ${sql}
          WHERE evidence_run_id = ANY($1::uuid[])`,
        [ids.slice(1)]
      );
      await prune();
      expect(await count("character_mythic_kills", ids[0])).toBe(1);
      expect(await count("character_mythic_kills", ids[1])).toBe(0);
    });

    it("keeps an older tier best with a later read or a parse newer ones lack", async () => {
      const ids = await history([
        {
          tierBests: [
            tierBest("42", 1, 10),
            tierBest("42", 2, 20),
            tierBest("42", 3, 30)
          ]
        },
        {},
        {}
      ]);
      await pool.query(
        `UPDATE character_tier_best_parses SET collected_at = now()
          WHERE evidence_run_id = $1 AND boss_id = '1'`,
        [ids[0]]
      );
      await pool.query(
        `UPDATE character_tier_best_parses
            SET damage_parse_state = 'unavailable', damage_percentile = NULL
          WHERE evidence_run_id = ANY($1::uuid[]) AND boss_id = '2'`,
        [ids.slice(1)]
      );
      expect(await prunePruned()).toMatchObject({ tierBests: 4 });
      expect(await count("character_tier_best_parses", ids[0])).toBe(2);
    });

    it("never treats a rankings zone and an in-game id as one tier best", async () => {
      // #975 stores zone 53 beside older rows under 3004.
      const ids = await history([
        { tierBests: [tierBest("3004", 1, 10)] },
        {},
        {}
      ]);
      await pool.query(
        `UPDATE character_tier_best_parses SET raid_id = '53'
          WHERE evidence_run_id = ANY($1::uuid[])`,
        [ids.slice(1)]
      );
      await prune();
      expect(await count("character_tier_best_parses", ids[0])).toBe(1);
    });
  });

  describe("Raider.IO first kills (#976)", () => {
    const FIRST_KILLS = "character_raiderio_first_kills";
    const three = (): Publication[] => [
      { firstKills: [firstKill(1, { historicWorldRank: 9 })] },
      {},
      {}
    ];
    const edit = (sql: string, runIds: string[]) =>
      pool.query(
        `UPDATE ${FIRST_KILLS} SET ${sql} WHERE evidence_run_id = ANY($1::uuid[])`,
        [runIds]
      );

    it("deletes older copies that a newer list holds in full", async () => {
      const ids = await history(three());
      // The control has the same history, so each count is doubled.
      expect(await prune()).toMatchObject({ runs: 4, firstKills: 4 });
      expect(await count(FIRST_KILLS, ids[0])).toBe(0);
      expect(await count(FIRST_KILLS, ids[1])).toBe(0);
      expect(await count(FIRST_KILLS, ids[2])).toBe(1);
    });

    it.each([
      [
        "a read encounter",
        "encounter_state = 'unavailable', encounter_limitation_code = 'timeout'"
      ],
      ["a guild", "guild_name = NULL, guild_realm = NULL, guild_region = NULL"],
      ["a historic rank", "historic_world_rank = NULL"],
      ["a rank lookup time", "historic_rank_checked_at = NULL"],
      ["a passed presence check", "presence_checked = false"],
      ["the same kill time", "killed_at = killed_at + interval '1 second'"]
    ])("keeps an older copy when newer ones lack %s", async (_name, sql) => {
      const ids = await history(three());
      await edit(sql, ids.slice(1));
      await prunePruned();
      expect(await count(FIRST_KILLS, ids[0])).toBe(1);
      expect(await count(FIRST_KILLS, ids[1])).toBe(0);
    });

    it("keeps an older copy that alone names an unread encounter", async () => {
      const ids = await history(three());
      const unread = "encounter_state = 'unavailable'";
      await edit(`${unread}, encounter_limitation_code = 'timeout'`, [ids[0]!]);
      await edit(`${unread}, logged_encounter_id = NULL`, ids.slice(1));
      await prunePruned();
      expect(await count(FIRST_KILLS, ids[0])).toBe(1);
      expect(await count(FIRST_KILLS, ids[1])).toBe(0);
    });

    it("keeps the last copy of a first kill a complete run dropped", async () => {
      const ids = await history([
        { firstKills: [firstKill(1), firstKill(2)] },
        { state: "complete", firstKills: [firstKill(1)] },
        {}
      ]);
      expect(await prunePruned()).toMatchObject({ firstKills: 2 });
      expect(await count(FIRST_KILLS, ids[0])).toBe(1);
      await expectNoDifference({ firstKills: [firstKill(2)] });
    });

    /** As a run pruned before first kills were: marked, with every row. */
    const markAll = () =>
      pool.query(
        "UPDATE character_evidence_runs SET superseded_evidence_pruned_at = '2026-12-23T15:00:00Z'"
      );

    it("takes the first kills of a run already pruned, once, and nothing else", async () => {
      const ids = await history([
        { kills: [kill(1)], wipes: [wipe(1)], firstKills: [firstKill(1)] },
        // Drops first kill 1, so run 2 keeps the last copy of it.
        {},
        { state: "complete", kills: [kill(1)], firstKills: [firstKill(2)] },
        { kills: [kill(1)] }
      ]);
      await markAll();
      const kills = await count("character_mythic_kills");
      const wipes = await count("character_mythic_wipes");
      const expected = await reads(pruned);

      // Runs 1 and 3 of each character. Run 2 has only a row that must stay.
      expect(await prune()).toMatchObject({
        runs: 4,
        kills: 0,
        wipes: 0,
        tierBests: 0,
        firstKills: 4,
        stopReason: "complete"
      });
      expect(await count(FIRST_KILLS, ids[1])).toBe(1);
      expect(await count("character_mythic_kills")).toBe(kills);
      expect(await count("character_mythic_wipes")).toBe(wipes);
      expect(await reads(pruned)).toEqual(expected);
      const remarked = await pool.query(
        `SELECT 1 FROM character_evidence_runs
          WHERE superseded_evidence_pruned_at <> '2026-12-23T15:00:00Z'`
      );
      expect(remarked.rowCount).toBe(0);
      expect(await prune()).toMatchObject({ runs: 0, firstKills: 0 });
    });

    it("leaves marked runs that are kept whole or in the grace period", async () => {
      const now = Date.now();
      const oldest = await publish(pruned, new Date(now - 10 * DAY), {
        mode: "full",
        firstKills: [firstKill(1)]
      });
      const tier = await publish(pruned, new Date(now - 9 * DAY), {
        mode: "tier_search"
      });
      const full = await publish(pruned, new Date(now - 8 * DAY), {});
      const tierOnly = await publish(pruned, new Date(now - 7 * DAY), {
        mode: "tier_search"
      });
      const newest = await publish(pruned, new Date(now - HOUR), {
        mode: "tier_search"
      });
      await markAll();
      // `tierOnly` was the newest until an hour ago.
      expect(await prune()).toMatchObject({ runs: 2, firstKills: 2 });
      expect(await count(FIRST_KILLS, oldest)).toBe(0);
      expect(await count(FIRST_KILLS, tier)).toBe(0);
      for (const kept of [full, tierOnly, newest])
        expect(await count(FIRST_KILLS, kept)).toBe(1);
    });

    it("turns to marked runs only after every unmarked one", async () => {
      const ids = await history([{ firstKills: [firstKill(1)] }, {}, {}, {}]);
      await pool.query(
        `UPDATE character_evidence_runs SET superseded_evidence_pruned_at = now()
          WHERE id = $1`,
        [ids[0]]
      );
      // Five unmarked runs between the two characters, then the oldest one.
      let asked = 0;
      const stopAfter = (runs: number) => () => (asked += 1) > runs;
      expect(await prune({ shouldStop: stopAfter(5) })).toMatchObject({
        runs: 5,
        stopReason: "stopped"
      });
      expect(await count(FIRST_KILLS, ids[0])).toBe(1);
      expect(await prune()).toMatchObject({ runs: 1, firstKills: 1 });
      expect(await count(FIRST_KILLS, ids[0])).toBe(0);
    });
  });

  describe("which runs a reader can see", () => {
    it("ignores a copy on a run that is not published", async () => {
      // Every loader reads complete and partial runs only, so a failed run's
      // rows replace nothing; and they are not the prune's to delete.
      const ids = await history([
        { state: "complete", kills: [kill(1), kill(2)] },
        { state: "complete", kills: [kill(1)] },
        { state: "complete", kills: [kill(1)] }
      ]);
      const failed = await reserve(pruned, new Date());
      await repositories.evidence.fail(failed, "unavailable");
      await pool.query(
        `INSERT INTO character_mythic_kills
           SELECT (jsonb_populate_record(k, jsonb_build_object(
                    'id', gen_random_uuid(), 'evidence_run_id', $2::text))).*
             FROM character_mythic_kills k WHERE evidence_run_id = $1`,
        [ids[0], failed]
      );
      await prune();
      expect(await count("character_mythic_kills", ids[0])).toBe(1);
      expect(await count("character_mythic_kills", failed)).toBe(2);
    });

    it("counts a copy on a tier-only publication, as every row loader does", async () => {
      await history([
        { kills: [kill(1, 50), kill(2)], wipes: [wipe(1)] },
        { kills: [kill(3)] },
        { mode: "tier_search", kills: [kill(4)] }
      ]);
      // Run 1 is superseded; run 2 is the newest full one, kept whole.
      expect(await prunePruned()).toMatchObject({ runs: 1, kills: 2 });
      // Now the only surviving copies newer than the full run are tier-scope.
      await expectNoDifference({ kills: [kill(1)] });
    });

    it("counts a copy on a run of an older evidence version", async () => {
      // Only the snapshot's own version is ever read (`wipeCapable`); no row
      // loader filters by it, so an older-version newer run still speaks.
      const ids = await history([
        { kills: [kill(1, 50)], wipes: [wipe(1)] },
        { kills: [kill(2)] },
        { kills: [kill(3)] }
      ]);
      await pool.query(
        `UPDATE character_evidence_runs SET evidence_version = 1
          WHERE completed_at > $1`,
        [new Date(start)]
      );
      await prunePruned();
      expect(await count("character_mythic_wipes", ids[0])).toBe(0);
      expect((await reads(pruned)).wipeCapable).toBe(false);
      await expectNoDifference({ kills: [kill(1)], wipes: [wipe(2)] });
    });

    it("never lets another character's copy replace one", async () => {
      const [old] = await history([
        { state: "complete", kills: [kill(1), kill(2)] },
        { state: "complete", kills: [kill(1)] }
      ]);
      await publish(
        { ...pruned, realm: "draenor" },
        new Date(start + 5 * DAY),
        { state: "complete", kills: [kill(2)] }
      );
      await prune();
      expect(await count("character_mythic_kills", old)).toBe(1);
    });

    it("breaks a tied completed_at by id, as the loaders do", async () => {
      const at = new Date(start);
      const first = await publish(pruned, at, { kills: [kill(1, 50)] });
      const second = await publish(pruned, at, { kills: [kill(1, 60)] });
      const [older, newest] = [first, second].sort();
      expect(await prune()).toMatchObject({ runs: 1, kills: 1 });
      expect(await count("character_mythic_kills", older)).toBe(0);
      expect(await count("character_mythic_kills", newest)).toBe(1);
    });
  });

  it("leaves a run alone until its successor is past the grace period", async () => {
    const now = Date.now();
    const old = await publish(pruned, new Date(now - 10 * DAY), {
      kills: [kill(1)]
    });
    // The run is ten days old, but was the newest until an hour ago: a read
    // that chose it then may still be loading its rows.
    await publish(pruned, new Date(now - HOUR), { kills: [kill(1)] });
    expect(await prune()).toMatchObject({ runs: 0, kills: 0 });
    expect(await count("character_mythic_kills", old)).toBe(1);
    expect(
      await prune({ supersededBefore: new Date(now - HOUR + 1) })
    ).toMatchObject({ runs: 1, kills: 1 });
  });

  it("marks only the runs it pruned, keeps their rows, and finishes them once", async () => {
    const ids = await history([
      { state: "complete", kills: [kill(1)] },
      { state: "complete", kills: [kill(1)] },
      { mode: "tier_search", kills: [kill(2)] },
      { state: "complete", kills: [kill(1)] },
      { state: "complete", kills: [kill(1)] }
    ]);
    const runs = await pool.query("SELECT id FROM character_evidence_runs");
    await prune();
    const marked = await pool.query<{ id: string }>(
      `SELECT id FROM character_evidence_runs
        WHERE superseded_evidence_pruned_at IS NOT NULL
          AND normalized_name = $1 ORDER BY completed_at`,
      [pruned.name]
    );
    // Not the newest search (index 2), which is kept whole.
    expect(marked.rows.map(({ id }) => id)).toEqual([ids[0], ids[1], ids[3]]);
    expect(
      (await pool.query("SELECT id FROM character_evidence_runs")).rowCount
    ).toBe(runs.rowCount);
    expect(await prune()).toEqual({
      runs: 0,
      kills: 0,
      wipes: 0,
      tierBests: 0,
      firstKills: 0,
      walBytes: expect.any(Number),
      stopReason: "complete"
    });

    // A later search supersedes the one that was kept: it is pruned then.
    await publish(pruned, new Date(Date.now() - 2 * DAY), {
      mode: "tier_search",
      kills: [kill(2)]
    });
    await publish(pruned, new Date(Date.now() - 1.5 * DAY), {
      kills: [kill(1)]
    });
    await prune();
    expect(await count("character_mythic_kills", ids[2])).toBe(0);
  });

  describe("stopping", () => {
    const chain = () =>
      history(Array.from({ length: 5 }, () => ({ kills: [kill(1)] })));

    it("checks the WAL budget after every run, and resumes", async () => {
      await chain();
      const first = await prune({ walBudgetBytes: 1 });
      expect(first).toMatchObject({ runs: 1, stopReason: "wal_budget" });
      expect(first.walBytes).toBeGreaterThan(0);
      // One run is the most a pass can go over by.
      expect(await prune({ walBudgetBytes: 1 })).toMatchObject({ runs: 1 });
      expect(await prune()).toMatchObject({ runs: 6, stopReason: "complete" });
    });

    it("checks the time budget between runs", async () => {
      await chain();
      expect(await prune({ timeBudgetMs: 0 })).toMatchObject({
        runs: 0,
        stopReason: "time_budget"
      });
    });

    it("finishes the current run when the worker stops, and no other", async () => {
      await chain();
      const shouldStop = vi
        .fn<() => boolean>()
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      expect(await prune({ shouldStop })).toMatchObject({
        runs: 2,
        kills: 2,
        stopReason: "stopped"
      });
    });

    it("lets a second prune give way", async () => {
      await chain();
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('evidence-prune', 0))"
        );
        expect(await prune()).toMatchObject({ runs: 0, stopReason: "locked" });
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect(await prune()).toMatchObject({ stopReason: "complete" });
    });

    it("rolls back the run a full disk interrupts, reports it, and resumes", async () => {
      const ids = await chain();
      await pool.query(`
        CREATE FUNCTION test_disk_full() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'no space left' USING ERRCODE = '53100'; END $$;
        CREATE TRIGGER test_disk_full BEFORE DELETE ON character_mythic_kills
          FOR EACH ROW WHEN (OLD.evidence_run_id = '${ids[1]}')
          EXECUTE FUNCTION test_disk_full();`);
      try {
        const result = await prune();
        expect(result).toMatchObject({
          stopReason: "failed",
          error: expect.objectContaining({ code: "53100" })
        });
        expect(await count("character_mythic_kills", ids[1])).toBe(1);
        const mark = await pool.query(
          `SELECT 1 FROM character_evidence_runs
            WHERE id = $1 AND superseded_evidence_pruned_at IS NULL`,
          [ids[1]]
        );
        expect(mark.rowCount).toBe(1);
      } finally {
        await pool.query("DROP FUNCTION test_disk_full CASCADE");
      }
      expect(await prune()).toMatchObject({ stopReason: "complete" });
      expect(await count("character_mythic_kills", ids[1])).toBe(0);
    });
  });

  describe("overlapping a publish", () => {
    const overlapping: Publication[] = [
      {
        kills: [kill(1, 0), kill(2, 77), kill(3, 88)],
        wipes: [wipe(1)],
        tierBests: [tierBest("42", 1, 5)],
        parsedFightUrls: [kill(3).fightUrl],
        firstKills: [firstKill(1), firstKill(2), firstKill(3)]
      },
      { state: "complete", kills: [kill(1)], wipes: [wipe(2)] },
      { kills: [kill(2)], wipes: [wipe(3)] },
      { kills: [kill(4)] },
      { kills: [kill(4)] }
    ];

    it.each(nextPublications)(
      "changes nothing when a whole prune commits between a %s publish's reads",
      async (_name, next) => {
        await history(overlapping);
        const at = new Date();
        const expected = await rowsOf(await publish(control, at, next));
        const restoreControl = await spareControl();
        const runId = await reserve(pruned, at, next.mode);

        // Run one whole prune pass before each statement of the publish that
        // reads stored evidence, on other connections, so each commits
        // between two of its reads.
        const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
        let passes = 0;
        const spy = vi.spyOn(pool, "connect");
        spy.mockImplementationOnce((async () => {
          const client = await connect();
          const query = client.query.bind(client) as (
            ...args: unknown[]
          ) => Promise<QueryResult>;
          const release = client.release.bind(client);
          client.query = (async (...args: unknown[]) => {
            if (
              typeof args[0] === "string" &&
              /(FROM|JOIN) character_(mythic|tier_best|raiderio_first)/.test(
                args[0]
              )
            ) {
              passes += 1;
              // Unmarked, so every pass looks at every superseded run again.
              await pool.query(
                `UPDATE character_evidence_runs
                    SET superseded_evidence_pruned_at = NULL
                  WHERE normalized_name = $1 AND id <> $2`,
                [pruned.name, runId]
              );
              expect(await prune()).toMatchObject({ stopReason: "complete" });
            }
            return query(...args);
          }) as typeof client.query;
          client.release = (error) => {
            client.query = query as typeof client.query;
            release(error);
          };
          return client;
        }) as typeof pool.connect);
        await publishRun(runId, at, next);
        spy.mockRestore();
        await restoreControl();

        expect(passes).toBeGreaterThan(5);
        expect(await rowsOf(runId)).toEqual(expected);
        expect(await reads(pruned)).toEqual(await reads(control));
      }
    );

    it("changes nothing when a publish commits in the middle of a pass", async () => {
      await history(overlapping);
      const at = new Date();
      const next: Publication = { state: "complete", kills: [kill(3)] };
      const restoreControl = await spareControl();
      const runId = await reserve(pruned, at);
      let asked = 0;
      let publishing: Promise<void> | undefined;
      const result = await prune({
        // Asked between runs: publish from the middle of the pass.
        shouldStop: () => {
          asked += 1;
          if (asked === 2) publishing = publishRun(runId, at, next);
          return false;
        }
      });
      await publishing;
      await restoreControl();
      expect(result).toMatchObject({ runs: 4, stopReason: "complete" });
      const theirs = await publish(control, at, next);
      expect(await rowsOf(runId)).toEqual(await rowsOf(theirs));
    });
  });

  it("matches the dry run and leaves the loader check unchanged", async () => {
    // The operator reads these files' output before approving a deletion, so
    // they must describe exactly what the prune does.
    const [first] = await history([
      {
        kills: [kill(1, 0), kill(3, 88)],
        wipes: [wipe(1), wipe(5)],
        tierBests: [tierBest("42", 1, 5)],
        firstKills: [firstKill(1), firstKill(2), firstKill(3)]
      },
      {
        state: "complete",
        kills: [kill(1)],
        wipes: [wipe(1)],
        firstKills: [firstKill(1), firstKill(2)]
      },
      { mode: "tier_search", kills: [kill(2)] },
      { kills: [kill(4)], wipes: [wipe(2)] },
      { kills: [kill(4)] },
      { kills: [kill(4)] }
    ]);
    await publish(pruned, new Date(Date.now() - HOUR), { kills: [kill(4)] });
    // One run was pruned before first kills were (#976): only those count.
    await pool.query(
      `UPDATE character_evidence_runs SET superseded_evidence_pruned_at = now()
        WHERE id = $1`,
      [first]
    );
    const failed = await reserve(control, new Date());
    await pool.query(
      `INSERT INTO character_mythic_wipes
         SELECT (jsonb_populate_record(w, jsonb_build_object(
                  'id', gen_random_uuid(), 'evidence_run_id', $1::text))).*
           FROM character_mythic_wipes w LIMIT 1`,
      [failed]
    );
    await repositories.evidence.fail(failed, "unavailable");

    const run = async (file: string) =>
      (
        (await pool.query(operations(file))) as unknown as QueryResult<
          Record<string, unknown>
        >[]
      ).filter((result) => result.rows.length > 0);
    const evidenceRows = async () =>
      (await run("evidence-prune-dry-run.sql")).find((result) =>
        Object.hasOwn(result.rows[0]!, "deletable_rows")
      )!.rows;
    const deletable = (rows: Record<string, unknown>[], table: string) =>
      rows
        .filter((row) => row.table_name === table)
        .reduce((sum, row) => sum + Number(row.deletable_rows), 0);

    const dry = await evidenceRows();
    const loaders = (await run("evidence-prune-loader-check.sql")).map(
      (result) => result.rows
    );
    expect(dry).toContainEqual(
      expect.objectContaining({
        table_name: "character_mythic_wipes",
        run_state: "not_published",
        evidence_rows: "1",
        deletable_rows: "0"
      })
    );

    const result = await prune();
    expect(result.kills).toBeGreaterThan(0);
    expect({
      kills: deletable(dry, "character_mythic_kills"),
      wipes: deletable(dry, "character_mythic_wipes"),
      tierBests: deletable(dry, "character_tier_best_parses"),
      firstKills: deletable(dry, "character_raiderio_first_kills")
    }).toEqual({
      kills: result.kills,
      wipes: result.wipes,
      tierBests: result.tierBests,
      firstKills: result.firstKills
    });
    expect(dry).toContainEqual({
      table_name: "character_raiderio_first_kills",
      run_state: "pruned",
      evidence_rows: "3",
      deletable_rows: "2"
    });
    const after = await evidenceRows();
    for (const table of TABLES) expect(deletable(after, table)).toBe(0);
    expect(
      (await run("evidence-prune-loader-check.sql")).map(({ rows }) => rows)
    ).toEqual(loaders);
  });
});
