import type { CharacterKey } from "@slashwho/domain";
import { Client, type Pool } from "pg";
import {
  afterAll,
  afterEach,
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
  createMeasurementScope
} from "../../packages/application/src";
import { loadSnapshots } from "../../packages/database/src/snapshots";
import {
  mythicKill,
  observation,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * The reads a dossier makes besides each character's evidence (#821): the
 * group read's snapshots and the declared former names. Each is one set-based
 * query, so none of them grows with the number of characters.
 */

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});
const root = key("opened");

describe("a dossier's side reads (#821)", () => {
  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await stop();
  });

  /** Every statement sent while `work` runs, in or out of a transaction. */
  async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
    const query = vi.spyOn(Client.prototype, "query");
    try {
      await work();
      return query.mock.calls.map(([sent]) => {
        const statement: unknown = sent;
        return typeof statement === "string"
          ? statement
          : (statement as { text: string }).text;
      });
    } finally {
      query.mockRestore();
    }
  }

  async function publishSnapshot(
    owner: CharacterKey,
    others: readonly string[] = []
  ): Promise<string> {
    const run = await repositories.runs.createOrReuse(owner, "anonymous");
    await repositories.runs.markRunning(run.id);
    const snapshot = await repositories.snapshots.create({
      runId: run.id,
      rootKey: owner,
      state: "complete",
      limitationCode: null,
      refreshedAt: new Date(),
      characters: [
        observation(owner, owner.name),
        ...others.map((name) => observation(key(name), name, "claimed"))
      ]
    });
    return snapshot.id;
  }

  async function publishEvidence(owner: CharacterKey, fight: number) {
    const at = new Date();
    const reservation = await repositories.evidence.reserve({
      origin: "dossier_read",
      key: owner,
      freshnessCutoff: new Date(at.getTime() + 1),
      at
    });
    if (reservation.kind !== "reserved") throw new Error(reservation.kind);
    await repositories.evidence.publish(reservation.run.id, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [
        mythicKill({
          fightUrl: `https://www.warcraftlogs.com/reports/example#fight=${fight}`,
          killedAt: `2026-08-0${fight}T12:00:00.000Z`,
          historicWorldRank: 10 + fight
        })
      ],
      wipes: [],
      tierBests: [],
      cuttingEdges: [],
      completedAt: at
    });
  }

  const dossiers = () =>
    createApplicantDossierService({
      repositories,
      search: { create: vi.fn(), scheduleConnectedCharacterSweep: vi.fn() },
      queue: {
        enqueueCharacterEvidence: vi.fn().mockResolvedValue("evidence-job"),
        promoteCharacterEvidence: vi.fn(),
        enqueueGroupRejoinNotice: vi.fn()
      },
      blizzard: { getCompletedAchievements: vi.fn().mockResolvedValue([]) },
      raiderio: {
        getCharacter: vi.fn().mockRejectedValue(new Error("not_expected")),
        getMythicBossRankings: vi
          .fn()
          .mockResolvedValue({ kind: "rankings", rows: [] })
      },
      config: applicationConfigSchema.parse({
        BOT_API_KEY: "b".repeat(32),
        RATE_LIMIT_HASH_SECRET: "r".repeat(32)
      }),
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
    });

  it("shows hidden, excluded and manually connected characters with their own former names", async () => {
    await publishSnapshot(root, ["member", "zorblax", "excluded"]);
    await publishSnapshot(key("member"));
    await publishSnapshot(key("manual"));
    await publishSnapshot(key("zorblax"), ["quibblewort"]);
    await expect(
      repositories.manualConnections.addGroupConnection!(root, key("manual"))
    ).resolves.toBe("added");
    await expect(
      repositories.manualConnections.add(root, key("undiscovered"))
    ).resolves.toBe("added");
    await expect(
      repositories.manualConnections.setGroupExcluded!(
        root,
        [key("excluded")],
        true
      )
    ).resolves.toBe("updated");
    for (const [owner, alias] of [
      ["opened", "zebra"],
      ["opened", "aardvark"],
      ["opened", "snorkwhistle"],
      ["excluded", "formerexcluded"],
      ["manual", "formermanual"],
      ["zorblax", "wyrmfizzle"]
    ] as const)
      await expect(
        repositories.evidence.addHistoricAlias!(key(owner), key(alias))
      ).resolves.toBe("added");
    for (const [index, name] of ["opened", "member", "manual"].entries())
      await publishEvidence(key(name), index + 1);
    for (const name of ["zorblax", "snorkwhistle"])
      await repositories.suppressions.suppress(key(name), "privacy", null);

    const result = await dossiers().read(root);

    if (result.kind !== "ready") throw new Error(result.kind);
    expect(
      Object.fromEntries(
        result.dossier.characters.map((character) => [
          character.key.name,
          {
            source: character.source,
            excluded: character.excluded ?? false,
            formerly: (character.historicAliases ?? []).map(({ name }) => name)
          }
        ])
      )
    ).toEqual({
      // Oldest first, not by name.
      opened: {
        source: "raiderio_declared",
        excluded: false,
        formerly: ["zebra", "aardvark"]
      },
      member: { source: "raiderio_declared", excluded: false, formerly: [] },
      manual: {
        source: "manually_added",
        excluded: false,
        formerly: ["formermanual"]
      },
      undiscovered: { source: "manually_added", excluded: false, formerly: [] },
      excluded: {
        source: "raiderio_declared",
        excluded: true,
        formerly: ["formerexcluded"]
      }
    });
    // The suppressed character, a suppressed former name, the one only its snapshot names, and its
    // former name: words no response holds otherwise, in any case.
    const body = JSON.stringify(result.dossier).toLowerCase();
    expect(body).toContain(root.name);
    for (const name of ["zorblax", "snorkwhistle", "quibblewort", "wyrmfizzle"])
      expect(body, name).not.toContain(name);
  });

  describe("historicAliasesOf", () => {
    beforeEach(async () => {
      await publishSnapshot(root, ["one", "none"]);
      for (const [owner, alias] of [
        ["opened", "zebra"],
        ["opened", "aardvark"],
        ["one", "former"]
      ] as const)
        await repositories.evidence.addHistoricAlias!(key(owner), key(alias));
    });

    const byName = (
      rows: Awaited<
        ReturnType<TestRepositories["evidence"]["historicAliasesOf"]>
      >
    ) => new Map(rows.map((row) => [row.key.name, row.aliases]));

    it("groups each character's names under it, oldest first", async () => {
      const rows = await repositories.evidence.historicAliasesOf([
        key("one"),
        key("none"),
        key("unknown"),
        root
      ]);

      expect(byName(rows)).toEqual(
        new Map([
          ["opened", [key("zebra"), key("aardvark")]],
          ["one", [key("former")]]
        ])
      );
      expect(await repositories.evidence.historicAliases!(root)).toEqual([
        key("zebra"),
        key("aardvark")
      ]);
      expect(await repositories.evidence.historicAliases!(key("none"))).toEqual(
        []
      );
    });

    it("answers a repeated key once, and the same name elsewhere not at all", async () => {
      const rows = await repositories.evidence.historicAliasesOf([
        key("one"),
        key("one"),
        { ...root, realm: "draenor" }
      ]);

      expect(rows).toEqual([{ key: key("one"), aliases: [key("former")] }]);
    });

    it("sends one statement for any number of keys, and none for no keys", async () => {
      expect(
        await statementsOf(() =>
          repositories.evidence.historicAliasesOf([root, key("one")])
        )
      ).toHaveLength(1);
      expect(
        await statementsOf(() => repositories.evidence.historicAliasesOf([]))
      ).toEqual([]);
    });
  });

  describe("loadSnapshots", () => {
    it("returns each snapshot in the order asked for, with its members in stored order", async () => {
      const first = await publishSnapshot(root, ["zeta", "alpha"]);
      const second = await publishSnapshot(key("alpha"), ["zeta", "mid"]);
      const missing = "10000000-0000-4000-8000-00000000dead";

      const loaded = await loadSnapshots(pool, [second, missing, first]);

      expect(
        loaded.map((snapshot) => [
          snapshot.id,
          snapshot.rootKey.name,
          snapshot.characterCount,
          snapshot.characters.map((character) => character.key.name)
        ])
      ).toEqual([
        [second, "alpha", 3, ["alpha", "zeta", "mid"]],
        [first, "opened", 3, ["opened", "zeta", "alpha"]]
      ]);
      expect(await repositories.snapshots.find(first)).toEqual(loaded[1]);
      expect(await repositories.snapshots.find(missing)).toBeNull();
    });

    it("leaves out a suppressed root and a suppressed member", async () => {
      const opened = await publishSnapshot(root, ["hidden", "seen"]);
      const hidden = await publishSnapshot(key("hidden"), ["seen"]);
      await repositories.suppressions.suppress(key("hidden"), "privacy", null);

      const loaded = await loadSnapshots(pool, [hidden, opened]);

      expect(
        loaded.map((snapshot) => [
          snapshot.id,
          snapshot.characterCount,
          snapshot.characters.map((character) => character.key.name)
        ])
      ).toEqual([[opened, 2, ["opened", "seen"]]]);
      expect(await repositories.snapshots.find(hidden)).toBeNull();
    });
  });

  it("sends the same statements for a group of three as for fifteen", async () => {
    // Break caught: loading each member's own snapshot in turn, two
    // statements at a time.
    const counts: number[] = [];
    for (const size of [3, 15]) {
      await resetRepositoryTables(pool);
      const names = Array.from({ length: size - 1 }, (_, index) =>
        "member".concat(String.fromCharCode(97 + index))
      );
      await publishSnapshot(root, names);
      for (const name of names) await publishSnapshot(key(name));

      const sent = await statementsOf(async () => {
        const read = await repositories.groupReads.read(root, new Date());
        expect(read?.snapshots).toHaveLength(size);
        expect(read?.graph.characters.size).toBe(size);
      });

      expect(
        sent.filter((statement) =>
          statement.includes("FROM snapshot_characters")
        )
      ).toHaveLength(2);
      counts.push(sent.length);
    }
    expect(counts[1]).toBe(counts[0]);
  });

  it("adds only each character's own evidence calls to a larger dossier", async () => {
    // Break caught: any side read made once per character.
    const calls: number[] = [];
    for (const size of [3, 15]) {
      await resetRepositoryTables(pool);
      const names = Array.from({ length: size - 1 }, (_, index) =>
        "member".concat(String.fromCharCode(97 + index))
      );
      await publishSnapshot(root, names);
      for (const name of [root.name, ...names])
        await publishEvidence(key(name), 1);
      const scope = createMeasurementScope();

      const result = await dossiers().read(root, undefined, undefined, scope);

      expect(result.kind).toBe("ready");
      // One reservation and one load for each character.
      calls.push((scope.totals().dbCalls as number) - 2 * size);
      expect(scope.totals().dbGroupReadCalls).toBe(1);
    }
    // The group read, the former names and the two tier-search reads.
    expect(calls).toEqual([4, 4]);
  });
});
