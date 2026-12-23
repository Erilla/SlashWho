import { groupMemberFacts, type CharacterKey } from "@slashwho/domain";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  observation,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});

/** Every character the world below creates. */
const CREATED = [
  "chaina",
  "chainb",
  "chainc",
  "manuala",
  "manualb",
  "alone",
  "snaproot",
  "snapmember",
  "bridgea",
  "bridgehidden",
  "bridgeb",
  "cutroot",
  "cutmember",
  "expiredroot",
  "expiredfar",
  "oldname",
  "newname"
] as const;

/** Listed too, but discovery has not created it. */
const UNCREATED = "uncreated";

/**
 * The landing page's `inProgress` flags come from one batched read (#971).
 * They must equal what the group read the dossier itself uses says, for each
 * character, with every one of them listed at once.
 */
describe("recent searches' in-progress flags", () => {
  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;
  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
    await pool.query("TRUNCATE warcraft_logs_character_ids");
  });
  afterAll(async () => {
    await stop();
  });

  /** A completed run with a snapshot of `members`, linking the `linked`. */
  async function publish(
    root: string,
    members: readonly string[] = [],
    linked: readonly string[] = members
  ) {
    const run = await repositories.runs.createOrReuse(key(root), "anonymous");
    await repositories.runs.markRunning(run.id);
    await repositories.snapshots.create({
      runId: run.id,
      rootKey: key(root),
      state: "complete",
      limitationCode: null,
      refreshedAt: new Date(),
      characters: [
        observation(key(root), root),
        ...members.map((name) => observation(key(name), name, "claimed"))
      ]
    });
    await repositories.characterConnections!.writeObservations({
      runId: run.id,
      observerKey: key(root),
      families: [
        {
          family: "raiderio",
          decision: "replaced",
          reason: "raiderio_complete",
          sweepReservationId: null,
          observed: linked.map((name) => ({
            key: key(name),
            source: "claimed" as const
          }))
        }
      ]
    });
  }

  async function idOf(name: string): Promise<string> {
    const result = await pool.query<{ id: string }>(
      "SELECT id FROM characters WHERE normalized_name = $1",
      [name]
    );
    return result.rows[0]!.id;
  }

  async function world() {
    for (const name of CREATED) await publish(name);
    // chaina - chainb - chainc: chaina and chainc share a page only by a walk.
    await publish("chainb", ["chaina", "chainc"]);
    await repositories.manualConnections.add(key("manuala"), key("manualb"));
    // In its opened snapshot, with no link and so no shared group.
    await publish("snaproot", ["snapmember"], []);
    // The bridge is suppressed below, so neither end reaches the other.
    await publish("bridgea", ["bridgehidden"]);
    await publish("bridgeb", ["bridgehidden"]);
    await publish("cutroot", ["cutmember"]);
    await pool.query(
      `INSERT INTO character_connections (character_low_id, character_high_id, kind, rejection_id, rejected_from_character_id, rejected_character_id, observed_at)
       VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid), 'rejected', gen_random_uuid(), $1, $2, now())`,
      [await idOf("cutroot"), await idOf("cutmember")]
    );
    // An expired link keeps its far end on its observer's page only. The
    // later snapshot leaves it out, so nothing but the link can.
    await publish("expiredroot", [], ["expiredfar"]);
    await pool.query(
      `UPDATE character_connections SET observed_at = now() - interval '200 days'
       WHERE observed_from_character_id = $1`,
      [await idOf("expiredroot")]
    );
    // The same character under a former name, not linked to it.
    await pool.query(
      `INSERT INTO warcraft_logs_character_ids (region, realm_slug, normalized_name, character_id, resolved_at)
       VALUES ('eu', 'silvermoon', 'oldname', 55, now()), ('eu', 'silvermoon', 'newname', 55, now())`
    );
    await repositories.characterConnections!.recomputeGroupsOf(
      (await pool.query<{ id: string }>("SELECT id FROM characters")).rows.map(
        (row) => row.id
      )
    );
    await repositories.suppressions.suppress(
      key("bridgehidden"),
      "privacy",
      null
    );
    for (const name of [...CREATED, UNCREATED])
      await repositories.recentSearches!.record(key(name));
  }

  /** What the dossier's own group read says, one character at a time. */
  async function perCharacter(name: string): Promise<boolean | null> {
    const group = await repositories.groupReads.read(key(name), new Date());
    if (!group) return null;
    const facts = groupMemberFacts(group, key(name));
    return (
      facts.runs.some((run) =>
        ["queued", "running", "retrying"].includes(run.status)
      ) ||
      group.activeEvidenceKeys.some((active) => {
        const id = group.graph.idOf(active);
        return id !== undefined && facts.ids.has(id);
      })
    );
  }

  async function listed(): Promise<Map<string, boolean>> {
    const recent = await repositories.recentSearches!.listRecent(50);
    return new Map(recent.map((row) => [row.key.name, row.inProgress]));
  }

  const activeIn = (flags: ReadonlyMap<string, boolean>) =>
    [...flags].flatMap(([name, active]) => (active ? [name] : [])).sort();

  /** The pages each active character puts in progress; else only its own. */
  const PAGES: Partial<Record<string, readonly string[]>> = {
    chaina: ["chaina", "chainb", "chainc"],
    chainb: ["chaina", "chainb", "chainc"],
    chainc: ["chaina", "chainb", "chainc"],
    manuala: ["manuala", "manualb"],
    manualb: ["manuala", "manualb"],
    snapmember: ["snapmember", "snaproot"],
    bridgehidden: [],
    expiredfar: ["expiredfar", "expiredroot"]
  };

  it.each(["discovery_runs", "character_evidence_runs"] as const)(
    "match the per-character group read whichever character's %s row is active",
    async (table) => {
      // Break caught: a batched read that walked links across groups, lost a
      // snapshot-only or expired far end, or let a suppressed or rejected
      // character back in would show a spinner the dossier does not.
      await world();
      const names = CREATED.filter((name) => name !== "bridgehidden");
      expect([...(await listed()).keys()].sort()).toEqual(
        [...names, UNCREATED].sort()
      );
      expect(activeIn(await listed())).toEqual([]);

      for (const active of CREATED) {
        const { rows } = await pool.query<{ id: string }>(
          table === "discovery_runs"
            ? `INSERT INTO discovery_runs (root_region, root_realm_slug, root_normalized_name, status, caller_class)
               VALUES ('eu', 'silvermoon', $1, 'queued', 'anonymous') RETURNING id`
            : `INSERT INTO character_evidence_runs (region, realm_slug, normalized_name, status, origin)
               VALUES ('eu', 'silvermoon', $1, 'queued', 'dossier_read') RETURNING id`,
          [active]
        );
        const flags = await listed();
        expect(activeIn(flags), active).toEqual(PAGES[active] ?? [active]);
        for (const name of names)
          expect(flags.get(name), `${name} while ${active} is active`).toBe(
            await perCharacter(name)
          );
        await pool.query(`DELETE FROM ${table} WHERE id = $1`, [rows[0]!.id]);
      }
    },
    60_000
  );

  it("follow a character discovery has not created by its own runs", async () => {
    await repositories.recentSearches!.record(key(UNCREATED));
    expect(await perCharacter(UNCREATED)).toBeNull();
    expect((await listed()).get(UNCREATED)).toBe(false);
    await repositories.runs.createOrReuse(key(UNCREATED), "anonymous");
    expect((await listed()).get(UNCREATED)).toBe(true);
  });

  it("take the same queries on one connection however many characters are listed", async () => {
    // Break caught: one group read per listed character took 10 of the web
    // pool's 12 connections for one landing-page request (#971).
    await world();
    // Searched last, so the one-row list holds a character with a page.
    await repositories.recentSearches!.record(
      key("alone"),
      new Date(Date.now() + 60_000)
    );
    const statements: string[] = [];
    let connections = 0;
    const client = await pool.connect();
    const counted = Object.assign(Object.create(client) as typeof client, {
      query: (...args: unknown[]) => {
        statements.push(String(args[0]));
        return (client.query as (...inner: unknown[]) => unknown)(...args);
      },
      release: () => undefined
    });
    const { createPostgresRepositories } =
      await import("../../packages/database/src");
    const recent = createPostgresRepositories({
      connect: async () => {
        connections++;
        return counted;
      }
    } as unknown as Pool).recentSearches!;
    try {
      const count = async (limit: number) => {
        statements.length = 0;
        connections = 0;
        const rows = await recent.listRecent(limit);
        return {
          rows: rows.length,
          statements: statements.length,
          connections
        };
      };
      const one = await count(1);
      const many = await count(50);
      expect(one.rows).toBe(1);
      expect(many.rows).toBe(CREATED.length);
      expect(many.statements).toBe(one.statements);
      expect(many.statements).toBeLessThanOrEqual(10);
      expect([one.connections, many.connections]).toEqual([1, 1]);
    } finally {
      client.release();
    }
  });
});
