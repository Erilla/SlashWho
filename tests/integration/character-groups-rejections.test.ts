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
  countingComponents,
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
});
