import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadPositiveEvidenceForPartial } from "../../packages/database/src/evidence/load";
import {
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";

/**
 * Which copy of each wipe a publish carries forward (#899). The loader finds
 * the winners without sorting every copy; these tests hold it to the plain
 * statement of the rule it replaced, row for row and in the same order.
 */

const key = { region: "eu", realm: "silvermoon", name: "carried" } as const;

const NEWEST_COPY_OF_EACH_WIPE = `
  SELECT id, boss_name, fight_url
    FROM (
      SELECT DISTINCT ON (w.fight_url) w.*
        FROM character_mythic_wipes w
        JOIN character_evidence_runs r ON r.id = w.evidence_run_id
       WHERE w.evidence_run_id = ANY($1::uuid[])
       ORDER BY w.fight_url, r.completed_at DESC NULLS LAST, r.id DESC
    ) w
   ORDER BY raid_id, boss_order, attempted_at DESC, fight_url`;

/** A run id that sorts by `n`, so a test can choose who wins a tie. */
const runId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (hour: number) => new Date(Date.UTC(2026, 7, 4, hour));

let pool: Pool;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ pool, stop } = await startRepositoryDatabase());
}, 120_000);
afterAll(() => stop?.());
beforeEach(() => resetRepositoryTables(pool));

/** Stores a published run whose copy of each fight names the run it is from. */
async function storeRun(
  n: number,
  completedAt: Date | null,
  fights: readonly number[],
  status: "complete" | "partial" = "partial"
): Promise<string> {
  await pool.query(
    `INSERT INTO character_evidence_runs
       (id, region, realm_slug, normalized_name, status, limitation_code, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      runId(n),
      key.region,
      key.realm,
      key.name,
      status,
      status === "partial" ? "collection_failed" : null,
      completedAt
    ]
  );
  await pool.query(
    `INSERT INTO character_mythic_wipes
       (evidence_run_id, raid_id, raid_name, boss_id, boss_name, boss_order,
        attempted_at, report_url, fight_url)
     SELECT $1, (42 + fight % 2)::text, 'Nerub-ar Palace', '1233',
            'copy from run ' || $2::int, fight % 3,
            $3::timestamptz + (fight % 5) * interval '1 minute',
            'https://www.warcraftlogs.com/reports/wipe',
            'https://www.warcraftlogs.com/reports/wipe#fight=' || fight
       FROM unnest($4::int[]) AS fight`,
    [runId(n), n, at(0), fights]
  );
  return runId(n);
}

const carried = async () =>
  (await loadPositiveEvidenceForPartial(pool, key)).wipes.map((wipe) => ({
    id: wipe.id,
    boss_name: wipe.bossName,
    fight_url: wipe.fightUrl
  }));

/** The run each fight was carried from, having matched the rule in full. */
async function winners(
  runIds: readonly string[]
): Promise<Record<string, number>> {
  const actual = await carried();
  const expected = await pool.query(NEWEST_COPY_OF_EACH_WIPE, [runIds]);
  expect(actual).toEqual(expected.rows);
  return Object.fromEntries(
    actual.map((wipe) => [
      wipe.fight_url.split("=")[1]!,
      Number(wipe.boss_name.split(" ").at(-1))
    ])
  );
}

describe("the wipes a publish carries forward", () => {
  it("takes each fight from the newest run that holds it", async () => {
    // Ids run against completion times, so neither can stand in for the other.
    const runs = [
      await storeRun(3, at(1), [1, 2, 3, 4]),
      await storeRun(2, at(2), [2, 3, 5]),
      await storeRun(1, at(3), [3, 6])
    ];
    expect(await winners(runs)).toEqual({ 1: 3, 2: 2, 3: 1, 4: 3, 5: 2, 6: 1 });
  });

  it("breaks a completion tie by the greater run id", async () => {
    const runs = [
      await storeRun(5, at(2), [1, 2]),
      await storeRun(7, at(2), [1, 3]),
      await storeRun(6, at(2), [1, 2, 3])
    ];
    expect(await winners(runs)).toEqual({ 1: 7, 2: 6, 3: 7 });
  });

  it("takes a run with no completion time last", async () => {
    const runs = [
      await storeRun(9, null, [1, 2, 3]),
      await storeRun(8, null, [1, 2, 3, 4]),
      await storeRun(1, at(1), [1]),
      await storeRun(2, at(2), [2])
    ];
    expect(await winners(runs)).toEqual({ 1: 1, 2: 2, 3: 9, 4: 8 });
  });

  it("carries the older fights when the newest run holds none", async () => {
    const runs = [
      await storeRun(1, at(1), [1, 2]),
      await storeRun(2, at(2), [2]),
      await storeRun(3, at(3), [])
    ];
    expect(await winners(runs)).toEqual({ 1: 1, 2: 2 });
  });

  it("reads nothing older than the newest complete run", async () => {
    await storeRun(1, at(1), [1, 2]);
    const runs = [
      await storeRun(2, at(2), [2], "complete"),
      await storeRun(3, at(3), [3])
    ];
    expect(await winners(runs)).toEqual({ 2: 2, 3: 3 });
  });

  it("matches the rule over a long, mixed history", async () => {
    const runs: string[] = [];
    for (let n = 1; n <= 12; n += 1) {
      const fights = Array.from({ length: 120 }, (_, fight) => fight).filter(
        (fight) => (fight * 7 + n * n * 5) % 11 < 4
      );
      // Pairs of runs tie, and the first two have no completion time.
      runs.push(
        await storeRun(n, n <= 2 ? null : at((n * 5) % 7), fights.reverse())
      );
    }
    const chosen = Object.values(await winners(runs));
    expect(chosen.length).toBeGreaterThan(100);
    expect(new Set(chosen).size).toBeGreaterThan(2);
  });
});
