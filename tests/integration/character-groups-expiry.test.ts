import type { CharacterKey } from "@slashwho/domain";
import { CONNECTION_MERGE_TTL_DAYS } from "@slashwho/domain";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { resolveSubjects } from "../../packages/application/src/dossier-subjects";
import {
  observation,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * Character groups phase 3 (#903): observed links stop counting 90 days
 * after they were last observed. Manual links, applicant links and
 * rejections never expire. An expired link's far end stays on its
 * observer's page only.
 */

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});
const EXPIRED = `${CONNECTION_MERGE_TTL_DAYS + 1} days`;

describe("character groups: link expiry (#903)", () => {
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

  const connections = () => repositories.characterConnections!;

  async function idOf(character: CharacterKey): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `SELECT id FROM characters WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3`,
      [character.region, character.realm, character.name]
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error(`no character ${character.name}`);
    return id;
  }

  async function publish(
    root: CharacterKey,
    members: readonly CharacterKey[]
  ): Promise<void> {
    const run = await repositories.runs.createOrReuse(root, "anonymous");
    await repositories.runs.markRunning(run.id);
    await repositories.snapshots.create({
      runId: run.id,
      rootKey: root,
      state: "complete",
      limitationCode: null,
      refreshedAt: new Date(),
      characters: [
        observation(root, root.name),
        ...members.map((member) => observation(member, member.name, "claimed"))
      ]
    });
    const written = await connections().writeObservations({
      runId: run.id,
      observerKey: root,
      families: [
        {
          family: "raiderio",
          decision: "replaced",
          reason: "raiderio_complete",
          sweepReservationId: null,
          observed: members.map((member) => ({
            key: member,
            source: "claimed" as const
          }))
        }
      ]
    });
    await connections().recomputeGroupsOf(written.changedCharacterIds);
  }

  /** Ages every observation `observer` made, as though it was never re-observed. */
  async function age(observer: string, by = EXPIRED): Promise<void> {
    await pool.query(
      `UPDATE character_connections SET observed_at = now() - $2::interval
       WHERE kind = 'observed' AND observed_from_character_id = $1`,
      [await idOf(key(observer)), by]
    );
  }

  async function page(origin: string): Promise<string[]> {
    return (
      (
        await resolveSubjects(key(origin), repositories, {
          DOSSIER_CHARACTER_CEILING: 50
        })
      )?.selected
        .map((subject) => subject.key.name)
        .sort() ?? []
    );
  }

  async function storedComponents(): Promise<string[][]> {
    const rows = await pool.query<{ names: string[] }>(
      `SELECT array_agg(c.normalized_name ORDER BY c.normalized_name) AS names
       FROM character_group_members m JOIN characters c ON c.id = m.character_id
       GROUP BY m.group_id`
    );
    return rows.rows
      .map((row) => row.names)
      .sort((l, r) => (l[0]! < r[0]! ? -1 : 1));
  }

  async function ensure(...names: string[]): Promise<void> {
    for (const name of names)
      await repositories.characters.ensure({
        key: key(name),
        displayName: name,
        className: "Mage",
        level: 80,
        raiderIoUrl: `https://raider.io/characters/eu/silvermoon/${name}`
      });
  }

  async function everyone(): Promise<string[]> {
    return (
      await pool.query<{ id: string }>(`SELECT id FROM characters`)
    ).rows.map((row) => row.id);
  }

  it("stops counting an observed link after the TTL, keeps it on its observer's page only, and renews it", async () => {
    await ensure("o", "a", "k");
    await publish(key("o"), [key("a")]);
    await publish(key("a"), [key("k")]);
    expect(await page("o")).toEqual(["a", "k", "o"]);
    await age("a");
    await connections().recomputeGroupsOf(await everyone());
    expect(await storedComponents()).toEqual([["a", "o"], ["k"]]);
    // a observed k: k stays on a's page, and leaves o's.
    expect(await page("a")).toEqual(["a", "k", "o"]);
    expect(await page("o")).toEqual(["a", "o"]);
    // Re-observed: counting again, on every page.
    await publish(key("a"), [key("k")]);
    expect(await storedComponents()).toEqual([["a", "k", "o"]]);
    expect(await page("o")).toEqual(["a", "k", "o"]);
  });

  it("never expires a manual or an applicant link", async () => {
    await ensure("o", "m", "p");
    await publish(key("o"), []);
    await pool.query(
      `INSERT INTO manual_dossier_connections
         (root_character_id, connected_region, connected_realm_slug, connected_normalized_name, origin, created_at)
       VALUES ($1, 'eu', 'silvermoon', 'm', 'dossier', now() - interval '400 days'),
              ($1, 'eu', 'silvermoon', 'p', 'applicant_sheet', now() - interval '400 days')`,
      [await idOf(key("o"))]
    );
    await connections().recomputeGroupsOf(await everyone());
    expect(await storedComponents()).toEqual([["m", "o", "p"]]);
    expect(await page("o")).toEqual(["m", "o", "p"]);
  });

  it("writes links_valid_until on every recompute, always later than now or null", async () => {
    await ensure("o", "a", "b", "lone");
    await publish(key("o"), [key("a")]);
    await publish(key("a"), [key("b")]);
    await age("o", "80 days");
    await connections().recomputeGroupsOf(await everyone());
    const groups = await pool.query<{
      names: string[];
      until: Date | null;
      later: boolean | null;
      expected: Date;
    }>(
      `SELECT array_agg(c.normalized_name ORDER BY c.normalized_name) AS names,
              g.links_valid_until AS until, g.links_valid_until > now() AS later,
              (SELECT min(observed_at) FROM character_connections WHERE kind = 'observed')
                + make_interval(days => ${CONNECTION_MERGE_TTL_DAYS}) AS expected
       FROM character_groups g
       JOIN character_group_members m ON m.group_id = g.id
       JOIN characters c ON c.id = m.character_id
       GROUP BY g.id ORDER BY 1`
    );
    const [joined, lone] = groups.rows;
    expect(joined!.names).toEqual(["a", "b", "o"]);
    expect(joined!.later).toBe(true);
    // The oldest counting pair's observation (o-a, 80 days old), plus 90.
    expect(joined!.until?.getTime()).toBe(joined!.expected.getTime());
    expect(lone).toMatchObject({ names: ["lone"], until: null });
  });

  it("reads only live pairs for links_valid_until, so an expired pair a live path holds together never makes it due (#903)", async () => {
    // o-k has expired, but o-a-k keeps all three together: were the expired
    // pair read, the group would be due in the past and never settle.
    await ensure("o", "a", "k");
    await publish(key("o"), [key("a"), key("k")]);
    await publish(key("a"), [key("k")]);
    await pool.query(
      `UPDATE character_connections SET observed_at = now() - $3::interval
       WHERE kind = 'observed' AND observed_from_character_id = $1
         AND (character_low_id = $2 OR character_high_id = $2)`,
      [await idOf(key("o")), await idOf(key("k")), EXPIRED]
    );
    await connections().recomputeGroupsOf(await everyone());
    expect(await storedComponents()).toEqual([["a", "k", "o"]]);
    const due = await pool.query<{ later: boolean }>(
      `SELECT links_valid_until > now() AS later FROM character_groups`
    );
    expect(due.rows).toEqual([{ later: true }]);
  });

  it("stops the expiry pass at its budget with groups still due (#903)", async () => {
    await ensure("o1", "o2", "o3", "k1", "k2", "k3");
    for (const n of ["1", "2", "3"]) {
      await publish(key(`o${n}`), [key(`k${n}`)]);
      await age(`o${n}`);
    }
    await pool.query(
      `UPDATE character_groups SET links_valid_until = now() - interval '1 minute'`
    );
    const pass = await connections().expiryPass!({ budgetMs: 1 });
    expect(pass.groupsRecomputed).toBe(1);
    expect(
      (
        await pool.query(
          `SELECT 1 FROM character_groups WHERE links_valid_until <= now()`
        )
      ).rowCount
    ).toBe(2);
  });

  it("recomputes due groups in the expiry pass, and a second pass finds none due", async () => {
    await ensure("o", "a", "k");
    await publish(key("o"), [key("a")]);
    await publish(key("a"), [key("k")]);
    await age("a");
    // Due: the stored group still holds k, and its time has passed.
    await pool.query(
      `UPDATE character_groups SET links_valid_until = now() - interval '1 minute'`
    );
    const [first, second] = await Promise.all([
      connections().expiryPass!({ budgetMs: 10_000 }),
      connections().expiryPass!({ budgetMs: 10_000 })
    ]);
    // Overlapping passes serialise on the groups lock: one group, once.
    expect(first.groupsRecomputed + second.groupsRecomputed).toBe(1);
    expect(await storedComponents()).toEqual([["a", "o"], ["k"]]);
    expect(
      (
        await pool.query(
          `SELECT 1 FROM character_groups WHERE links_valid_until <= now()`
        )
      ).rowCount
    ).toBe(0);
    expect(
      (await connections().expiryPass!({ budgetMs: 10_000 })).groupsRecomputed
    ).toBe(0);
  });

  it("lets a far end be excluded from its observer's page, and Remove or Include there leave the far end's own rows alone", async () => {
    await ensure("o", "a", "k", "t");
    await publish(key("o"), [key("a"), key("k")]);
    // k's own reviewer row, made on k's page.
    await pool.query(
      `INSERT INTO manual_dossier_connections
         (root_character_id, connected_region, connected_realm_slug, connected_normalized_name, excluded_at)
       VALUES ($1, 'eu', 'silvermoon', 't', now())`,
      [await idOf(key("k"))]
    );
    // Only o's link to k expires.
    await pool.query(
      `UPDATE character_connections SET observed_at = now() - $2::interval
       WHERE kind = 'observed' AND (character_low_id = $1 OR character_high_id = $1)`,
      [await idOf(key("k")), EXPIRED]
    );
    // o's latest snapshot no longer holds k (a limited run that retracted
    // nothing), so only the expired link keeps k on o's page.
    const run = await repositories.runs.createOrReuse(key("o"), "anonymous");
    await repositories.runs.markRunning(run.id);
    await repositories.snapshots.create({
      runId: run.id,
      rootKey: key("o"),
      state: "partial",
      limitationCode: "request_cap",
      refreshedAt: new Date(),
      characters: [
        observation(key("o"), "o"),
        observation(key("a"), "a", "claimed")
      ]
    });
    await connections().writeObservations({
      runId: run.id,
      observerKey: key("o"),
      families: [
        {
          family: "raiderio",
          decision: "added_only",
          reason: "raiderio_limited",
          sweepReservationId: null,
          observed: [{ key: key("a"), source: "claimed" }]
        }
      ]
    });
    await connections().recomputeGroupsOf(await everyone());
    expect(await page("o")).toContain("k");
    expect(await page("a")).not.toContain("k");
    const edits = repositories.manualConnections;
    expect(await edits.setGroupExcluded!(key("o"), [key("k")], true)).toBe(
      "updated"
    );
    expect(await edits.setGroupExcluded!(key("o"), [key("t")], false)).toBe(
      "missing"
    );
    expect(await edits.removeGroupConnection!(key("o"), key("t"))).toBe(
      "missing"
    );
    const kRows = await pool.query<{ excluded: boolean }>(
      `SELECT excluded_at IS NOT NULL AS excluded FROM manual_dossier_connections
       WHERE connected_normalized_name = 't'`
    );
    expect(kRows.rows).toEqual([{ excluded: true }]);
  });

  it("rejects an expired direct link in a cut, so its re-observation cannot rejoin", async () => {
    await ensure("o", "d", "x");
    await publish(key("o"), [key("d"), key("x")]);
    await publish(key("d"), [key("x")]);
    // d's link to x has expired, o's to x has not.
    await age("d");
    await publish(key("o"), [key("d"), key("x")]);
    expect(
      await repositories.manualConnections.rejectFromGroup!(key("o"), key("x"))
    ).toBe("rejected");
    const rows = await pool.query<{ other: string }>(
      `SELECT c.normalized_name AS other FROM character_connections r
       JOIN characters c ON c.id = CASE WHEN r.character_low_id = r.rejected_character_id
         THEN r.character_high_id ELSE r.character_low_id END
       WHERE r.kind = 'rejected' ORDER BY 1`
    );
    expect(rows.rows.map((row) => row.other)).toEqual(["d", "o"]);
    // d re-observes x: the pair is rejected, so x stays off o's page.
    await publish(key("d"), [key("x")]);
    expect(await page("o")).toEqual(["d", "o"]);
  });
});
