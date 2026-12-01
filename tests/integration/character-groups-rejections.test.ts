import type { CharacterKey, ObservationSource } from "@slashwho/domain";
import { components } from "@slashwho/domain";
import type { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  applicationConfigSchema,
  createApplicantDossierService,
  createBotDossierService
} from "../../packages/application/src";
import { resolveSubjects } from "../../packages/application/src/dossier-subjects";
import {
  RejectionDidNotSplitError,
  countingComponents,
  rejectedBetweenIds,
  loadCharacterGroupsAudit
} from "../../packages/database/src";
import {
  observation,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * Character groups phase 3 (#903): rejections. The shared counting
 * predicate, the fold-in's rejection skip and the bot's reads and writes.
 */

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});
const config = applicationConfigSchema.parse({
  BOT_API_KEY: "b".repeat(32),
  RATE_LIMIT_HASH_SECRET: "r".repeat(32)
});

describe("character groups: rejections (#903)", () => {
  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
    await pool.query("TRUNCATE applicant_source_applications CASCADE");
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

  /**
   * Publishes `root`'s snapshot holding `members`, then runs the same
   * post-commit steps the discovery handler runs: the observation write and
   * the recompute of every character it changed.
   */
  async function publish(
    root: CharacterKey,
    members: readonly CharacterKey[],
    source: ObservationSource = "claimed"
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
        ...members.map((member) =>
          observation(
            member,
            member.name,
            source === "fingerprint" ? "fingerprint" : source
          )
        )
      ]
    });
    const written = await connections().writeObservations({
      runId: run.id,
      observerKey: root,
      families: [
        {
          family: source === "fingerprint" ? "fingerprint" : "raiderio",
          decision: "replaced",
          reason: source === "fingerprint" ? "matched" : "raiderio_complete",
          sweepReservationId: null,
          observed: members.map((member) => ({ key: member, source }))
        }
      ]
    });
    await connections().recomputeGroupsOf(written.changedCharacterIds);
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

  async function manual(
    maker: string,
    target: string,
    origin: "dossier" | "applicant_sheet" | "bot" = "dossier"
  ): Promise<void> {
    await pool.query(
      `INSERT INTO manual_dossier_connections
         (root_character_id, connected_region, connected_realm_slug, connected_normalized_name, origin)
       VALUES ($1, 'eu', 'silvermoon', $2, $3)`,
      [await idOf(key(maker)), target, origin]
    );
  }

  /**
   * One rejection row, written as "Not the same person" writes it: `a` is
   * the character the reviewer cut, on `from`'s page.
   */
  async function reject(a: string, b: string, from: string): Promise<void> {
    const [x, y] = [await idOf(key(a)), await idOf(key(b))];
    await pool.query(
      `INSERT INTO character_connections
         (character_low_id, character_high_id, kind, rejection_id, rejected_from_character_id, rejected_character_id, observed_at)
       VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid), 'rejected', gen_random_uuid(), $3, $1, now())`,
      [x, y, await idOf(key(from))]
    );
  }

  /** The stored groups, as sorted sets of names. */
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

  async function names(): Promise<Map<string, string>> {
    const rows = await pool.query<{ id: string; name: string }>(
      `SELECT id, normalized_name AS name FROM characters`
    );
    return new Map(rows.rows.map((row) => [row.id, row.name]));
  }

  it("recompute, rebuild, the audit loader and the link step agree over rejected manual and applicant links", async () => {
    // o-a observed; o->m a reviewer link, rejected; a->p an applicant link,
    // rejected; o->c a reviewer link that stays as the control.
    await ensure("o", "a", "m", "p", "c");
    await publish(key("o"), [key("a")]);
    await manual("o", "m");
    await manual("a", "p", "applicant_sheet");
    await manual("o", "c");
    await reject("o", "m", "o");
    await reject("a", "p", "o");
    const expected = [["a", "c", "o"], ["m"], ["p"]];

    const everyone = [...(await names()).keys()];
    await connections().recomputeGroupsOf(everyone);
    expect(await storedComponents()).toEqual(expected);

    await connections().rebuild();
    expect(await storedComponents()).toEqual(expected);

    const audit = await loadCharacterGroupsAudit(pool);
    const byId = await names();
    const audited = components(
      new Set(everyone),
      audit.graph.links.map((link) => ({ a: link.a, b: link.b }))
    )
      .map((part) => part.map((id) => byId.get(id)!).sort())
      .sort((l, r) => (l[0]! < r[0]! ? -1 : 1));
    expect(audited).toEqual(expected);

    // #813's cross-group check walks the same links: "same" for exactly the
    // pairs that share a component.
    const together = (x: string, y: string) =>
      expected.some((part) => part.includes(x) && part.includes(y));
    for (const x of ["o", "a", "m", "p", "c"])
      for (const y of ["o", "a", "m", "p", "c"]) {
        if (x >= y) continue;
        const walked = await countingComponents(
          pool,
          await idOf(key(x)),
          await idOf(key(y))
        );
        expect([x, y, walked.same]).toEqual([x, y, together(x, y)]);
      }
  });

  it("keeps a rejected character off its page when the page's own snapshot still holds it", async () => {
    await ensure("o", "a", "x");
    await publish(key("o"), [key("a"), key("x")]);
    expect(
      (
        await resolveSubjects(key("o"), repositories, {
          DOSSIER_CHARACTER_CEILING: 50
        })
      )?.selected
        .map((subject) => subject.key.name)
        .sort()
    ).toEqual(["a", "o", "x"]);

    // "Not the same person" on O's page: X's direct links to what O still
    // reaches, O itself included.
    await reject("x", "o", "o");
    const page = async () =>
      (
        await resolveSubjects(key("o"), repositories, {
          DOSSIER_CHARACTER_CEILING: 50
        })
      )?.selected
        .map((subject) => subject.key.name)
        .sort();

    // O republishes a snapshot that still contains X. Before its recompute
    // lands, only the fold-in could bring X back.
    const run = await repositories.runs.createOrReuse(key("o"), "anonymous");
    await repositories.runs.markRunning(run.id);
    await repositories.snapshots.create({
      runId: run.id,
      rootKey: key("o"),
      state: "complete",
      limitationCode: null,
      refreshedAt: new Date(),
      characters: [
        observation(key("o"), "o"),
        observation(key("a"), "a", "claimed"),
        observation(key("x"), "x", "claimed")
      ]
    });
    expect(await page()).toEqual(["a", "o"]);

    const written = await connections().writeObservations({
      runId: run.id,
      observerKey: key("o"),
      families: [
        {
          family: "raiderio",
          decision: "replaced",
          reason: "raiderio_complete",
          sweepReservationId: null,
          observed: [
            { key: key("a"), source: "claimed" },
            { key: key("x"), source: "claimed" }
          ]
        }
      ]
    });
    await connections().recomputeGroupsOf(written.changedCharacterIds);
    expect(await page()).toEqual(["a", "o"]);
    expect(await storedComponents()).toEqual([["a", "o"], ["x"]]);
  });

  describe("the bot API", () => {
    function services(search = vi.fn()) {
      const dossiers = createApplicantDossierService({
        repositories,
        search: {
          create: vi.fn(),
          scheduleConnectedCharacterSweep: vi.fn()
        },
        queue: {
          enqueueCharacterEvidence: vi.fn(),
          promoteCharacterEvidence: vi.fn()
        },
        blizzard: { getCompletedAchievements: vi.fn() },
        raiderio: { getCharacter: vi.fn(), getMythicBossRankings: vi.fn() },
        config,
        evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
      });
      const bot = createBotDossierService({
        repositories,
        search: {
          create: search,
          authorizeSearchAllowance: vi.fn(async () => ({
            allowed: true as const
          }))
        },
        dossiers,
        config
      });
      return { dossiers, bot };
    }

    it("reads no character cut from the page, in the summary or the status", async () => {
      await ensure("o", "a", "x");
      await publish(key("o"), [key("a"), key("x")]);
      const { dossiers } = services();
      const subjects = async () => {
        const summary = await dossiers.readStored(key("o"));
        const status = await dossiers.readStatus(key("o"));
        return {
          summary:
            summary.kind === "not_found"
              ? summary.kind
              : summary.evidence.map((item) => item.key.name).sort(),
          status:
            status.kind === "ok"
              ? status.evidence.map((item) => item.key.name).sort()
              : status.kind
        };
      };
      expect(await subjects()).toEqual({
        summary: ["a", "o", "x"],
        status: ["a", "o", "x"]
      });
      await reject("x", "o", "o");
      expect(await subjects()).toEqual({
        summary: ["a", "o"],
        status: ["a", "o"]
      });
    });

    it("drops what only a cut manual target's snapshot reached from the bot reads", async () => {
      // O adds X by hand; X's own snapshot holds B. Cutting X must take B
      // off the bot's reads too, as it leaves the page.
      await ensure("o", "a", "x", "b");
      await publish(key("o"), [key("a")]);
      await publish(key("x"), [key("b")]);
      await manual("o", "x");
      await connections().recomputeGroupsOf([
        await idOf(key("o")),
        await idOf(key("x"))
      ]);
      // B reaches O's page only through X's snapshot, so the bot shows it
      // only once it has evidence (#932). Give it some, so the cut is what
      // takes it away.
      await pool.query(
        `INSERT INTO character_evidence_runs
           (region, realm_slug, normalized_name, status, completed_at, evidence_version)
         VALUES ('eu', 'silvermoon', 'b', 'complete', now(), 2)`
      );
      const { dossiers } = services();
      const names = async () => {
        const summary = await dossiers.readStored(key("o"));
        const status = await dossiers.readStatus(key("o"));
        return [
          summary.kind === "not_found"
            ? []
            : summary.evidence.map((item) => item.key.name).sort(),
          status.kind === "ok"
            ? status.evidence.map((item) => item.key.name).sort()
            : []
        ];
      };
      expect(await names()).toEqual([
        ["a", "b", "o", "x"],
        ["a", "b", "o", "x"]
      ]);
      // The cut's row: X's only link to the page is O's manual one. Then
      // the recompute the cut makes, so X and B leave O's stored group and
      // B is no longer among the read's ids: the case where an unloaded
      // subject used to be kept.
      await reject("x", "o", "o");
      await connections().recomputeGroupsOf([
        await idOf(key("o")),
        await idOf(key("x"))
      ]);
      expect(await storedComponents()).toEqual([
        ["a", "o"],
        ["b", "x"]
      ]);
      expect(await names()).toEqual([
        ["a", "o"],
        ["a", "o"]
      ]);
    });

    it("refuses to link a character whose group holds a rejected pair with the root's", async () => {
      await ensure("o", "a", "x", "y");
      await publish(key("o"), [key("a")]);
      await publish(key("x"), [key("y")]);
      // A pair between the two groups, not involving the root or the target.
      await reject("a", "y", "o");
      const search = vi.fn(async () => ({
        kind: "group_ready" as const,
        key: key("x")
      }));
      const { bot } = services(search);

      const added = await bot.addCharacter(key("o"), {
        characterUrl: "https://raider.io/characters/eu/silvermoon/x",
        headers: new Headers()
      });
      expect(added).toEqual({ kind: "rejected", code: "connection_rejected" });

      const created = await bot.create({
        characters: [
          "https://raider.io/characters/eu/silvermoon/o",
          "https://raider.io/characters/eu/silvermoon/x"
        ],
        headers: new Headers()
      });
      expect(created.kind).toBe("created");
      if (created.kind !== "created") return;
      expect(created.body.outcomes.map((outcome) => outcome.outcome)).toEqual([
        "existing",
        "rejected"
      ]);
      // Settled, not failed: never a 503, so clients do not retry.
      expect(created.status).toBe(200);
      // Only the root was searched: a rejected character spends nothing.
      expect(search).toHaveBeenCalledTimes(1);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM manual_dossier_connections WHERE connected_normalized_name = 'x'`
          )
        ).rowCount
      ).toBe(0);
    });
  });

  describe("Not the same person", () => {
    const edits = () => repositories.manualConnections;

    async function page(origin = "o"): Promise<string[]> {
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

    async function rejections(): Promise<string[]> {
      const rows = await pool.query<{ pair: string }>(
        `SELECT subject.normalized_name || ':' ||
                (CASE WHEN r.character_low_id = r.rejected_character_id
                      THEN high.normalized_name ELSE low.normalized_name END) AS pair
         FROM character_connections r
         JOIN characters subject ON subject.id = r.rejected_character_id
         JOIN characters low ON low.id = r.character_low_id
         JOIN characters high ON high.id = r.character_high_id
         WHERE r.kind = 'rejected'`
      );
      return rows.rows.map((row) => row.pair).sort();
    }

    async function observe(a: string, b: string, observer = a): Promise<void> {
      const [x, y] = [await idOf(key(a)), await idOf(key(b))];
      await pool.query(
        `INSERT INTO character_connections
           (character_low_id, character_high_id, kind, source, observed_from_character_id, discovery_run_id, observed_at)
         VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid), 'observed', 'claimed', $3, gen_random_uuid(), now())`,
        [x, y, await idOf(key(observer))]
      );
    }

    async function suppress(name: string): Promise<void> {
      await pool.query(
        `INSERT INTO suppressed_characters (region, realm_slug, normalized_name, reason)
         VALUES ('eu', 'silvermoon', $1, 'test')`,
        [name]
      );
    }

    it("cuts a directly linked character and keeps the rest", async () => {
      await ensure("o", "a", "x");
      await publish(key("o"), [key("a"), key("x")]);
      expect(await edits().rejectFromGroup!(key("o"), key("x"))).toBe(
        "rejected"
      );
      expect(await rejections()).toEqual(["x:o"]);
      expect(await page()).toEqual(["a", "o"]);
      expect(await storedComponents()).toEqual([["a", "o"], ["x"]]);
    });

    it("cuts through a third character, taking what only the cut character reached", async () => {
      await ensure("o", "a", "x", "beyond");
      await publish(key("o"), [key("a")]);
      await publish(key("a"), [key("x")]);
      await publish(key("x"), [key("beyond")]);
      expect(await page()).toEqual(["a", "beyond", "o", "x"]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      expect(await rejections()).toEqual(["x:a"]);
      expect(await page()).toEqual(["a", "o"]);
      expect(await storedComponents()).toEqual([
        ["a", "o"],
        ["beyond", "x"]
      ]);
    });

    it("cuts a manual and an applicant link alike", async () => {
      await ensure("o", "x", "y");
      await publish(key("o"), []);
      await manual("o", "x");
      await manual("o", "y", "applicant_sheet");
      await connections().recomputeGroupsOf([
        await idOf(key("o")),
        await idOf(key("x")),
        await idOf(key("y"))
      ]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      await edits().rejectFromGroup!(key("o"), key("y"));
      expect(await rejections()).toEqual(["x:o", "y:o"]);
      expect(await page()).toEqual(["o"]);
      expect(await storedComponents()).toEqual([["o"], ["x"], ["y"]]);
    });

    it("rejects through a suppressed member, so lifting the suppression rejoins nothing", async () => {
      // o-a-x and o-s-x, with s suppressed: the page reaches x through a, and
      // the cut must also reject s-x, or x rejoins when s's suppression lifts.
      await ensure("o", "a", "s", "x");
      await publish(key("o"), [key("a"), key("s")]);
      await publish(key("a"), [key("x")]);
      await publish(key("s"), [key("x")]);
      await suppress("s");
      await edits().rejectFromGroup!(key("o"), key("x"));
      expect(await rejections()).toEqual(["x:a", "x:s"]);
      await pool.query("DELETE FROM suppressed_characters");
      await connections().recomputeGroupsOf([await idOf(key("o"))]);
      expect(await page()).toEqual(["a", "o", "s"]);
    });

    it("walks the counting links, not a stored group that lags them", async () => {
      // o-d and d-x are written but not yet recomputed: the stored group
      // knows nothing of d, and a cut made from it would leave d-x standing.
      await ensure("o", "a", "x", "d");
      await publish(key("o"), [key("a"), key("x")]);
      await observe("o", "d");
      await observe("d", "x");
      expect(await edits().rejectFromGroup!(key("o"), key("x"))).toBe(
        "rejected"
      );
      expect(await rejections()).toEqual(["x:d", "x:o"]);
      expect(await page()).toEqual(["a", "d", "o"]);
    });

    it("rolls the whole cut back when its rows did not split the page", async () => {
      // A test seam for the assertion: a trigger adds a bridge o-z-x as the
      // rejection rows land, as a concurrent writer might.
      await ensure("o", "a", "x", "z");
      await publish(key("o"), [key("a"), key("x")]);
      const [o, x, z] = [
        await idOf(key("o")),
        await idOf(key("x")),
        await idOf(key("z"))
      ];
      await pool.query(`
        CREATE OR REPLACE FUNCTION test_bridge() RETURNS trigger AS $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM character_connections WHERE kind = 'observed' AND source = 'fingerprint') THEN
            INSERT INTO character_connections (character_low_id, character_high_id, kind, source, observed_from_character_id, discovery_run_id, observed_at)
            VALUES (LEAST('${o}'::uuid, '${z}'::uuid), GREATEST('${o}'::uuid, '${z}'::uuid), 'observed', 'fingerprint', '${z}', gen_random_uuid(), now()),
                   (LEAST('${x}'::uuid, '${z}'::uuid), GREATEST('${x}'::uuid, '${z}'::uuid), 'observed', 'fingerprint', '${z}', gen_random_uuid(), now());
          END IF;
          RETURN NULL;
        END $$ LANGUAGE plpgsql;
        CREATE TRIGGER test_bridge AFTER INSERT ON character_connections
          FOR EACH ROW WHEN (NEW.kind = 'rejected') EXECUTE FUNCTION test_bridge();`);
      try {
        await expect(
          edits().rejectFromGroup!(key("o"), key("x"))
        ).rejects.toBeInstanceOf(RejectionDidNotSplitError);
      } finally {
        await pool.query(
          "DROP TRIGGER test_bridge ON character_connections; DROP FUNCTION test_bridge()"
        );
      }
      expect(await rejections()).toEqual([]);
      expect(await page()).toEqual(["a", "o", "x"]);
    });

    it("undoes only its own action: an earlier cut whose rows name the same pair stays", async () => {
      await ensure("o", "a", "x");
      await publish(key("o"), [key("a"), key("x")]);
      await publish(key("a"), [key("x")]);
      await edits().rejectFromGroup!(key("o"), key("a"));
      expect(await rejections()).toEqual(["a:o", "a:x"]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      expect(await rejections()).toEqual(["a:o", "a:x", "x:o"]);
      expect(await page()).toEqual(["o"]);

      expect(await edits().undoRejection!(key("o"), key("x"))).toBe("undone");
      expect(await rejections()).toEqual(["a:o", "a:x"]);
      expect(await page()).toEqual(["o", "x"]);
    });

    it("lists the rejection on its page only, hides a suppressed one, and answers an undo of it as missing", async () => {
      await ensure("o", "a", "x");
      await publish(key("o"), [key("a"), key("x")]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      const rejected = async (origin: string) =>
        (
          await repositories.groupReads.read(key(origin), new Date())
        )?.rejected.map((entry) => entry.displayName) ?? [];
      expect(await rejected("o")).toEqual(["x"]);
      expect(await rejected("a")).toEqual([]);
      await suppress("x");
      expect(await rejected("o")).toEqual([]);
      expect(await edits().undoRejection!(key("o"), key("x"))).toBe("missing");
      expect(await edits().undoRejection!(key("o"), key("nobody"))).toBe(
        "missing"
      );
      expect(await edits().undoRejection!(key("a"), key("x"))).toBe("missing");
      expect(await rejections()).toEqual(["x:o"]);
    });

    it("refuses to cut the page's own character or one not on the page", async () => {
      await ensure("o", "a", "stranger");
      await publish(key("o"), [key("a")]);
      expect(await edits().rejectFromGroup!(key("o"), key("o"))).toBe(
        "missing"
      );
      expect(await edits().rejectFromGroup!(key("o"), key("stranger"))).toBe(
        "missing"
      );
      expect(await rejections()).toEqual([]);
    });

    it("counts a singleton's rejoin by a later observation, and a web edit's", async () => {
      await ensure("o", "a", "x", "n", "m");
      await publish(key("o"), [key("a"), key("x")]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      // A later discovery from n claims both o and x: x is a singleton, so no
      // multi-member merge happens, but a rejected pair is back together.
      const run = await repositories.runs.createOrReuse(key("n"), "anonymous");
      await repositories.runs.markRunning(run.id);
      await repositories.snapshots.create({
        runId: run.id,
        rootKey: key("n"),
        state: "complete",
        limitationCode: null,
        refreshedAt: new Date(),
        characters: [
          observation(key("n"), "n"),
          observation(key("o"), "o", "claimed"),
          observation(key("x"), "x", "claimed")
        ]
      });
      const written = await connections().writeObservations({
        runId: run.id,
        observerKey: key("n"),
        families: [
          {
            family: "raiderio",
            decision: "replaced",
            reason: "raiderio_complete",
            sweepReservationId: null,
            observed: [
              { key: key("o"), source: "claimed" },
              { key: key("x"), source: "claimed" }
            ]
          }
        ]
      });
      const recomputed = await connections().recomputeGroupsOf(
        written.changedCharacterIds
      );
      expect(recomputed.rejoins).toBe(1);
      // Already together: a second recompute is no new rejoin.
      expect(
        (await connections().recomputeGroupsOf([await idOf(key("o"))])).rejoins
      ).toBe(0);

      // A web edit's recompute picks up a pending link that rejoins, and
      // hands the count to its callback once it commits.
      await edits().rejectFromGroup!(key("o"), key("x"));
      await observe("m", "x");
      await observe("m", "o");
      const seen: number[] = [];
      await edits().addGroupConnection!(key("o"), key("a"), (_m, rejoins) => {
        seen.push(rejoins);
      });
      // Both of the second cut's pairs, x-o and x-n, are together again.
      expect(seen).toEqual([2]);
    });

    it("lets a reviewer link inside a rejoined group, but never a bot or #813, whose rows would make the rejoin permanent", async () => {
      await ensure("o", "x", "n", "z");
      await publish(key("o"), [key("x")]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      await publish(key("x"), [key("z")]);
      // A later discovery claims both: a transient rejoin over one link.
      await publish(key("n"), [key("o"), key("x")]);
      expect(await storedComponents()).toEqual([["n", "o", "x", "z"]]);
      // The reviewer is looking at that group; a link inside it merges
      // nothing.
      expect(await edits().canAddGroupConnection!(key("o"), key("z"))).toBe(
        true
      );
      // A bot's or an applicant's row never expires, so the strict rule.
      expect(
        await edits().canAddGroupConnection!(key("o"), key("z"), {
          origin: "bot"
        })
      ).toBe(false);
      expect(
        await edits().addGroupConnection!(key("o"), key("z"), undefined, {
          origin: "bot"
        })
      ).toBe("rejected");
      expect(
        await rejectedBetweenIds(
          pool,
          await idOf(key("o")),
          await idOf(key("z"))
        )
      ).toBe(true);
      expect(await edits().addGroupConnection!(key("o"), key("z"))).toBe(
        "added"
      );
    });

    it("writes (X, O) when the page shows X with no direct link to it, so the cut holds", async () => {
      // X is on O's page through the fold-in alone, as after a lost
      // observation write: the cut must still write a row and hold.
      await ensure("o", "a", "x");
      await publish(key("o"), [key("a"), key("x")]);
      await pool.query(
        `DELETE FROM character_connections
         WHERE kind = 'observed' AND (character_low_id = $1 OR character_high_id = $1)`,
        [await idOf(key("x"))]
      );
      await connections().recomputeGroupsOf([
        await idOf(key("o")),
        await idOf(key("x"))
      ]);
      expect(await page()).toEqual(["a", "o", "x"]);
      expect(await edits().rejectFromGroup!(key("o"), key("x"))).toBe(
        "rejected"
      );
      expect(await rejections()).toEqual(["x:o"]);
      expect(await page()).toEqual(["a", "o"]);
      expect(await edits().undoRejection!(key("o"), key("x"))).toBe("undone");
    });

    it("counts the rejoins a rebuild makes", async () => {
      await ensure("o", "x", "n");
      await publish(key("o"), [key("x")]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      // n's snapshot claims both, but its observation write was lost: only
      // the rebuild, from the snapshots, joins them.
      const run = await repositories.runs.createOrReuse(key("n"), "anonymous");
      await repositories.runs.markRunning(run.id);
      await repositories.snapshots.create({
        runId: run.id,
        rootKey: key("n"),
        state: "complete",
        limitationCode: null,
        refreshedAt: new Date(),
        characters: [
          observation(key("n"), "n"),
          observation(key("o"), "o", "claimed"),
          observation(key("x"), "x", "claimed")
        ]
      });
      expect((await connections().rebuild()).rejoins).toBe(1);
      expect((await connections().rebuild()).rejoins).toBe(0);
    });

    it("refuses a manual add between groups holding a rejected pair", async () => {
      await ensure("o", "a", "x");
      await publish(key("o"), [key("a"), key("x")]);
      await edits().rejectFromGroup!(key("o"), key("x"));
      expect(await edits().canAddGroupConnection!(key("a"), key("x"))).toBe(
        false
      );
      expect(await edits().addGroupConnection!(key("a"), key("x"))).toBe(
        "rejected"
      );
      expect(await page()).toEqual(["a", "o"]);
    });
  });
});
