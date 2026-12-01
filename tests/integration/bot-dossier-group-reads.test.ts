import type { CharacterKey } from "@slashwho/domain";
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
  botDossierStatusOf,
  botDossierSummaryOf,
  createApplicantDossierService
} from "../../packages/application/src";
import {
  observation,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * The bot API's stored reads resolve from the group read (#932). A group
 * member nobody requested evidence for is left out until it has evidence or
 * an active run, so group growth never holds the bot at "collecting". The
 * root, the root's own snapshot and the root's declared characters keep
 * today's rules (a user decision, 2026-12-01).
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
const COLLECTED_AT = "2026-11-01T12:00:00.000Z";

describe("bot dossier reads from the group (#932)", () => {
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

  /** Publishes `root`'s snapshot, writes its observations and recomputes. */
  async function publish(root: string, members: readonly string[]) {
    const run = await repositories.runs.createOrReuse(key(root), "anonymous");
    await repositories.runs.markRunning(run.id);
    const snapshot = await repositories.snapshots.create({
      runId: run.id,
      rootKey: key(root),
      state: "complete",
      limitationCode: null,
      refreshedAt: new Date("2026-11-01T09:00:00.000Z"),
      characters: [
        observation(key(root), root),
        ...members.map((member) => observation(key(member), member, "claimed"))
      ]
    });
    const written = await connections().writeObservations({
      runId: run.id,
      observerKey: key(root),
      families: [
        {
          family: "raiderio",
          decision: "replaced",
          reason: "raiderio_complete",
          sweepReservationId: null,
          observed: members.map((member) => ({
            key: key(member),
            source: "claimed" as const
          }))
        }
      ]
    });
    await connections().recomputeGroupsOf(written.changedCharacterIds);
    return snapshot.id;
  }

  async function evidence(
    name: string,
    status: "complete" | "running" = "complete"
  ): Promise<void> {
    await pool.query(
      `INSERT INTO character_evidence_runs
         (region, realm_slug, normalized_name, status, completed_at, evidence_version)
       VALUES ('eu', 'silvermoon', $1, $2, $3, 2)`,
      [name, status, status === "complete" ? COLLECTED_AT : null]
    );
  }

  async function manual(maker: string, target: string): Promise<void> {
    await pool.query(
      `INSERT INTO manual_dossier_connections
         (root_character_id, connected_region, connected_realm_slug, connected_normalized_name, origin)
       VALUES ($1, 'eu', 'silvermoon', $2, 'bot')`,
      [await idOf(key(maker)), target]
    );
  }

  async function suppress(name: string): Promise<void> {
    await repositories.suppressions.suppress(key(name), "removal", null);
  }

  function dossiers() {
    return createApplicantDossierService({
      repositories,
      search: { create: vi.fn(), scheduleConnectedCharacterSweep: vi.fn() },
      queue: {
        enqueueCharacterEvidence: vi.fn(),
        promoteCharacterEvidence: vi.fn(),
        enqueueGroupRejoinNotice: vi.fn()
      },
      blizzard: { getCompletedAchievements: vi.fn() },
      raiderio: { getCharacter: vi.fn(), getMythicBossRankings: vi.fn() },
      config,
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
    });
  }

  /** The bot's status and summary for O: state and character names. */
  async function bot(root = "o") {
    const service = dossiers();
    const status = await service.readStatus(key(root));
    const summary = await service.readStored(key(root));
    const statusBody = status.kind === "ok" ? botDossierStatusOf(status) : null;
    const summaryBody =
      summary.kind === "not_found" ? null : botDossierSummaryOf(summary);
    if (!statusBody || !summaryBody) throw new Error("expected a dossier");
    return {
      state: statusBody.state,
      summaryState: summaryBody.state,
      status:
        status.kind === "ok" ? status.evidence.map((e) => e.key.name) : [],
      characters: summaryBody.characters.map((c) => ({
        name: c.key.name,
        evidenceState: c.evidenceState,
        pending: c.pending
      }))
    };
  }

  it("keeps the summary and status JSON byte-identical where the old and group reads agree", async () => {
    await ensure("o", "a");
    const snapshotId = await publish("o", ["a"]);
    await manual("o", "t");
    await evidence("o");
    await evidence("a");
    const service = dossiers();
    const status = await service.readStatus(key("o"));
    const summary = await service.readStored(key("o"));
    if (status.kind !== "ok" || summary.kind === "not_found")
      throw new Error("expected a dossier");
    const frozen = (value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll(snapshotId, "<snapshot>"));
    expect(frozen(botDossierStatusOf(status))).toMatchInlineSnapshot(`
      {
        "evidenceRunIds": [],
        "lastCollectedAt": "2026-11-01T12:00:00.000Z",
        "snapshotId": "<snapshot>",
        "state": "collecting",
      }
    `);
    expect(frozen(botDossierSummaryOf(summary))).toMatchInlineSnapshot(`
      {
        "characters": [
          {
            "className": "Mage",
            "confidence": null,
            "displayName": "O",
            "evidenceState": "complete",
            "guild": null,
            "key": {
              "name": "o",
              "realm": "silvermoon",
              "region": "eu",
            },
            "pending": false,
            "source": "raiderio_declared",
          },
          {
            "className": "Mage",
            "confidence": null,
            "displayName": "A",
            "evidenceState": "complete",
            "guild": null,
            "key": {
              "name": "a",
              "realm": "silvermoon",
              "region": "eu",
            },
            "pending": false,
            "source": "raiderio_declared",
          },
          {
            "className": null,
            "confidence": null,
            "displayName": "T",
            "evidenceState": "waiting",
            "guild": null,
            "key": {
              "name": "t",
              "realm": "silvermoon",
              "region": "eu",
            },
            "pending": true,
            "source": "manually_added",
          },
        ],
        "cuttingEdges": [],
        "cuttingEdgesRestored": false,
        "guildHistory": [],
        "lastCollectedAt": "2026-11-01T12:00:00.000Z",
        "limitations": [],
        "raids": [],
        "raidsTruncated": false,
        "root": {
          "name": "o",
          "realm": "silvermoon",
          "region": "eu",
        },
        "snapshotId": "<snapshot>",
        "state": "collecting",
      }
    `);
  });

  it("leaves out a group member nobody requested, so the bot is not held at collecting", async () => {
    await ensure("o", "a", "c");
    await publish("o", ["a"]);
    // C joins O's group only through A's snapshot: group growth.
    await publish("a", ["c"]);
    await evidence("o");
    await evidence("a");

    const read = await bot();
    expect(read.status.sort()).toEqual(["a", "o"]);
    expect(read.characters.map((c) => c.name).sort()).toEqual(["a", "o"]);
    expect(read.state).toBe("ready");
    expect(read.summaryState).toBe("ready");
  });

  it("shows that member once its evidence completes", async () => {
    await ensure("o", "a", "c");
    await publish("o", ["a"]);
    await publish("a", ["c"]);
    await evidence("o");
    await evidence("a");
    await evidence("c");

    const read = await bot();
    expect(read.status.sort()).toEqual(["a", "c", "o"]);
    expect(read.characters).toContainEqual({
      name: "c",
      evidenceState: "complete",
      pending: false
    });
    expect(read.state).toBe("ready");
  });

  it("shows that member as scanning, and collects, while its evidence runs", async () => {
    await ensure("o", "a", "c");
    await publish("o", ["a"]);
    await publish("a", ["c"]);
    await evidence("o");
    await evidence("a");
    await evidence("c", "running");

    const read = await bot();
    expect(read.characters).toContainEqual({
      name: "c",
      evidenceState: "scanning",
      pending: false
    });
    expect(read.state).toBe("collecting");
    expect(read.summaryState).toBe("collecting");
  });

  it("shows that member, and collects, while its own discovery runs", async () => {
    await ensure("o", "a", "c");
    await publish("o", ["a"]);
    await publish("a", ["c"]);
    await evidence("o");
    await evidence("a");
    await repositories.runs.createOrReuse(key("c"), "anonymous");

    const read = await bot();
    expect(read.status.sort()).toEqual(["a", "c", "o"]);
    expect(read.state).toBe("collecting");
  });

  it("keeps an own-snapshot member with no run, so a lost enqueue still collects", async () => {
    await ensure("o", "a");
    await publish("o", ["a"]);
    await evidence("o");

    const read = await bot();
    expect(read.characters).toContainEqual({
      name: "a",
      evidenceState: "waiting",
      pending: false
    });
    expect(read.state).toBe("collecting");
  });

  it("keeps the root's declared characters, discovered or pending, until they settle", async () => {
    await ensure("o", "d");
    await publish("o", []);
    await evidence("o");
    // D has a character row but no evidence or run; P has no row yet.
    await manual("o", "d");
    await manual("o", "p");
    await connections().recomputeGroupsOf([await idOf(key("o"))]);

    const read = await bot();
    expect(read.characters).toContainEqual({
      name: "d",
      evidenceState: "waiting",
      pending: false
    });
    expect(read.characters).toContainEqual({
      name: "p",
      evidenceState: "waiting",
      pending: true
    });
    expect(read.state).toBe("collecting");
  });

  it("keeps a pending target another page member declared, until it settles", async () => {
    // A, not the root, linked Q by hand before Q had a character row. Q is
    // pending wherever it is shown, so it holds the bot at collecting.
    await ensure("o", "a");
    await publish("o", ["a"]);
    await evidence("o");
    await evidence("a");
    await manual("a", "q");

    const read = await bot();
    expect(read.characters).toContainEqual({
      name: "q",
      evidenceState: "waiting",
      pending: true
    });
    expect(read.state).toBe("collecting");
  });

  it("never shows a suppressed character through any clause", async () => {
    await ensure("o", "a", "c", "d");
    await publish("o", ["a"]);
    await publish("a", ["c"]);
    await manual("o", "d");
    await manual("o", "p");
    await connections().recomputeGroupsOf([await idOf(key("o"))]);
    await evidence("o");
    await evidence("a");
    // Each clause that could admit a character: own snapshot (A), group
    // growth with evidence (C), a declared discovered target (D) and a
    // declared pending target (P).
    await evidence("c");
    await evidence("d");
    await evidence("p");
    for (const name of ["a", "c", "d", "p"]) await suppress(name);

    const read = await bot();
    expect(read.status).toEqual(["o"]);
    expect(read.characters.map((c) => c.name)).toEqual(["o"]);
  });

  it("leaves unrequested members out before the display ceiling, so they cannot cost a slot (#939)", async () => {
    // Break caught: the 50-character ceiling was cut before the bot's
    // derive filter. Fifty-five members nobody requested sorted ahead of
    // five with evidence, took the ceiling's slots, were then dropped, and
    // the evidenced five were pushed past the ceiling: hidden, and their
    // request_cap shortfall turned a settled dossier "partial".
    expect(config.DOSSIER_CHARACTER_CEILING).toBe(50);
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const named = (prefix: string, count: number) =>
      Array.from(
        { length: count },
        (_, index) =>
          `${prefix}${letters[Math.floor(index / 26)]}${letters[index % 26]}`
      );
    const unrequested = named("b", 55);
    const evidenced = named("z", 5);
    await ensure("o", "a", ...unrequested, ...evidenced);
    await publish("o", ["a"]);
    await publish("a", [...unrequested, ...evidenced]);
    for (const name of ["o", "a", ...evidenced]) await evidence(name);

    const read = await bot();
    expect(read.characters.map((c) => c.name).sort()).toEqual(
      ["a", "o", ...evidenced].sort()
    );
    expect(read.status.sort()).toEqual(["a", "o", ...evidenced].sort());
    expect(read.state).toBe("ready");
    expect(read.summaryState).toBe("ready");
  });

  it("still caps the members it shows at the display ceiling (#939)", async () => {
    // Break caught: moving the filter ahead of the ceiling must not drop
    // the ceiling itself; 52 evidenced members still show 50 and read
    // partial for the two past it.
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const members = Array.from(
      { length: 51 },
      (_, index) => `m${letters[Math.floor(index / 26)]}${letters[index % 26]}`
    );
    await ensure("o", ...members);
    await publish("o", members);
    for (const name of ["o", ...members]) await evidence(name);

    const read = await bot();
    expect(read.characters).toHaveLength(50);
    expect(read.status).toHaveLength(50);
    expect(read.state).toBe("partial");
  });

  it("reports only the shown members' runs when a running member is past the ceiling (#939)", async () => {
    // Break caught: reading every member's runs to apply the filter first
    // let a member past the ceiling put its run id in the status, which
    // the bot would then poll for a character it never shows, and its
    // discovery run read the dossier as collecting.
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const members = Array.from(
      { length: 50 },
      (_, index) => `m${letters[Math.floor(index / 26)]}${letters[index % 26]}`
    );
    await ensure("o", ...members, "zz");
    await publish("o", [...members, "zz"]);
    for (const name of ["o", ...members]) await evidence(name);
    await evidence("zz", "running");
    // And its own discovery: past the ceiling, it must not hold the bot at
    // collecting either.
    await repositories.runs.createOrReuse(key("zz"), "anonymous");

    const status = await dossiers().readStatus(key("o"));
    if (status.kind !== "ok") throw new Error("expected a dossier");
    expect(status.evidence.map((e) => e.key.name)).not.toContain("zz");
    expect(botDossierStatusOf(status)).toMatchObject({
      evidenceRunIds: [],
      state: "partial"
    });
  });
});
