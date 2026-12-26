import type { CharacterKey } from "@slashwho/domain";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  mythicKill,
  resetRepositoryTables,
  rootKey,
  seedCompleteSnapshot,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/** Former names follow the same removal rules as connected characters. */
describe("former names and removals", () => {
  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;

  const former: CharacterKey = {
    region: "eu",
    realm: "old-realm",
    name: "formér"
  };
  const other: CharacterKey = {
    region: "eu",
    realm: "old-realm",
    name: "earlier"
  };

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await resetRepositoryTables(pool);
    await seedCompleteSnapshot(repositories);
  });
  afterAll(async () => {
    await stop();
  });

  const evidence = () => repositories.evidence;
  const suppress = (expiresAt: Date | null = null) =>
    repositories.suppressions.suppress(former, "privacy", expiresAt);
  const lift = () => suppress(new Date(Date.now() - 1_000));
  const count = async (table: string) =>
    Number(
      (await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))
        .rows[0]!.n
    );
  const add = (alias: CharacterKey) =>
    evidence().addHistoricAlias!(rootKey, alias);
  const remove = (alias: CharacterKey) =>
    evidence().removeHistoricAlias!(rootKey, alias);

  async function publish(
    input: Partial<Parameters<TestRepositories["evidence"]["publish"]>[1]>
  ) {
    const at = new Date();
    const reservation = await evidence().reserve({
      origin: "dossier_read",
      key: rootKey,
      freshnessCutoff: new Date(at.getTime() + 1),
      at
    });
    if (reservation.kind !== "reserved") throw new Error(reservation.kind);
    await evidence().publish(reservation.run.id, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [],
      wipes: [],
      tierBests: [],
      completedAt: at,
      ...input
    });
  }

  it("refuses a suppressed name, storing and requesting nothing", async () => {
    await suppress();
    await expect(add(former)).resolves.toBe("missing");
    expect(await count("character_historic_aliases")).toBe(0);
    expect(await count("character_alias_recollections")).toBe(0);
  });

  // The removal is stored as `old-realm` / `formér` (NFC). Each of these
  // names the same character.
  const spellings: [string, CharacterKey][] = [
    ["as stored", former],
    ["without the realm's hyphen", { ...former, realm: "oldrealm" }],
    ["with a doubled hyphen", { ...former, realm: "old--realm" }],
    ["with a trailing hyphen", { ...former, realm: "old-realm-" }],
    [
      "with the accent as two code points",
      { ...former, name: former.name.normalize("NFD") }
    ],
    [
      "with both",
      { region: "eu", realm: "oldrealm", name: former.name.normalize("NFD") }
    ]
  ];

  it.each(spellings)(
    "applies one canonical spelling to a name %s",
    async (_, spelt) => {
      // Added while nothing is suppressed: shown and collected.
      await expect(add(spelt)).resolves.toBe("added");
      await expect(evidence().historicAliases!(rootKey)).resolves.toEqual([
        spelt
      ]);
      await publish({
        historicAliasProgress: [
          {
            key: spelt,
            historyScanResumePage: 7,
            historyComplete: false,
            parseWorkOutstanding: false
          }
        ],
        tierBests: [
          {
            raidId: mythicKill().raidId,
            raidName: mythicKill().raidName,
            bossId: "2",
            bossName: "Boss 2",
            rankingsUrl: `https://www.warcraftlogs.com/character/${spelt.region}/${spelt.realm}/${encodeURIComponent(spelt.name)}#zone=42&boss=2&difficulty=5`,
            performance: mythicKill().performance
          }
        ]
      });
      const seen = async () => ({
        aliases: (await evidence().historicAliasesOf([rootKey])).length,
        progress: (await evidence().storedEvidenceTiers(rootKey))
          .historicAliasProgress?.length,
        bests: (await evidence().getCompleted(rootKey))!.tierBests.length,
        withheld: await evidence().withholdsHistoricAlias!(rootKey)
      });
      const visible = { aliases: 1, progress: 1, bests: 1, withheld: false };
      expect(await seen()).toEqual(visible);

      await suppress();
      expect(await seen()).toEqual({
        aliases: 0,
        progress: 0,
        bests: 0,
        withheld: true
      });
      await expect(add(spelt)).resolves.toBe("missing");
      await expect(remove(spelt)).resolves.toBe("missing");

      await lift();
      expect(await seen()).toEqual(visible);
      await expect(remove(spelt)).resolves.toBe("removed");
    }
  );

  it("keeps other names, realms and regions apart", async () => {
    await suppress();
    const others: CharacterKey[] = [
      { ...former, name: "former" },
      { ...former, realm: "older-realm" },
      { ...former, region: "us" },
      { region: "eu", realm: "twisting-nether", name: "ordinary" }
    ];
    for (const alias of others) await expect(add(alias)).resolves.toBe("added");
    await expect(evidence().historicAliases!(rootKey)).resolves.toHaveLength(
      others.length
    );
  });

  it("removes a name whichever form its accent was stored in", async () => {
    await add({ ...former, name: former.name.normalize("NFD") });
    await expect(remove(former)).resolves.toBe("removed");
    expect(await count("character_historic_aliases")).toBe(0);
  });

  it("answers the same whether or not the name was linked before", async () => {
    await add(former);
    await suppress();
    await expect(add(former)).resolves.toBe("missing");
    await expect(remove(former)).resolves.toBe("missing");
    expect(await count("character_historic_aliases")).toBe(1);
  });

  it("accepts a name whose suppression has expired", async () => {
    await suppress(new Date(Date.now() - 1_000));
    await expect(add(former)).resolves.toBe("added");
    await expect(add(former)).resolves.toBe("duplicate");
  });

  it("leaves out a name suppressed after it was added, until that ends", async () => {
    await add(other);
    await add(former);
    await expect(evidence().withholdsHistoricAlias!(rootKey)).resolves.toBe(
      false
    );

    await suppress(new Date(Date.now() + 60_000));
    await expect(evidence().historicAliases!(rootKey)).resolves.toEqual([
      other
    ]);
    await expect(evidence().historicAliasesOf([rootKey])).resolves.toEqual([
      { key: rootKey, aliases: [other] }
    ]);
    await expect(evidence().withholdsHistoricAlias!(rootKey)).resolves.toBe(
      true
    );

    await lift();
    await expect(evidence().historicAliases!(rootKey)).resolves.toEqual([
      other,
      former
    ]);
    await expect(evidence().withholdsHistoricAlias!(rootKey)).resolves.toBe(
      false
    );
  });

  it("does not report a suppressed name's unfinished scan as outstanding", async () => {
    // Break caught: with every former name suppressed no run writes progress
    // again, so an old bookmark would keep the character unsettled for good.
    await add(other);
    await add(former);
    const progress = (key: CharacterKey, historyScanResumePage: number) => ({
      key,
      historyScanResumePage,
      historyComplete: false,
      parseWorkOutstanding: false
    });
    await publish({
      historicAliasProgress: [progress(other, 3), progress(former, 7)]
    });
    const pages = async () =>
      (
        (await evidence().storedEvidenceTiers(rootKey)).historicAliasProgress ??
        []
      ).map((item) => item.historyScanResumePage);
    let settlement: (number | undefined)[] | undefined;
    const schedulingPages = async () => {
      const at = new Date(Date.now() + 60_000);
      const reservation = await evidence().reserveForScheduling!(
        { origin: "dossier_read", key: rootKey, freshnessCutoff: at, at },
        async ({ reads }) => {
          settlement = (
            (await reads.storedEvidenceTiers(rootKey)).historicAliasProgress ??
            []
          ).map((item) => item.historyScanResumePage);
          return false;
        }
      );
      if (reservation.kind !== "reserved") throw new Error(reservation.kind);
      await evidence().fail(reservation.run.id, "test_over");
      return settlement;
    };
    expect(await pages()).toEqual([3, 7]);

    await suppress();
    expect(await pages()).toEqual([3]);
    expect(await schedulingPages()).toEqual([3]);

    await lift();
    expect(await pages()).toEqual([3, 7]);
    expect(await schedulingPages()).toEqual([3, 7]);
  });

  it("leaves out tier bests linked to a suppressed name, and keeps kills", async () => {
    await add(former);
    const kill = mythicKill();
    const best = (key: CharacterKey, bossId: string) => ({
      raidId: kill.raidId,
      raidName: kill.raidName,
      bossId,
      bossName: `Boss ${bossId}`,
      rankingsUrl: `https://www.warcraftlogs.com/character/${key.region}/${key.realm}/${encodeURIComponent(key.name)}#zone=42&boss=${bossId}&difficulty=5`,
      performance: kill.performance
    });
    await publish({
      kills: [kill],
      tierBests: [best(rootKey, "1"), best(former, "2")]
    });
    const shown = async () => {
      const completed = await evidence().getCompleted(rootKey);
      return {
        kills: completed!.kills.length,
        bests: completed!.tierBests.map(({ bossId }) => bossId)
      };
    };
    expect(await shown()).toEqual({ kills: 1, bests: ["1", "2"] });

    await suppress();
    expect(await shown()).toEqual({ kills: 1, bests: ["1"] });
    // A publish made meanwhile carries the row, so nothing is lost.
    await publish({ kills: [kill] });
    expect(await shown()).toEqual({ kills: 1, bests: ["1"] });

    await lift();
    expect(await shown()).toEqual({ kills: 1, bests: ["1", "2"] });
  });
});
