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
  createApplicantDossierService
} from "../../packages/application/src";
import {
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * A never-seen character gets its `characters` row only when its first
 * discovery publishes, so during that first search the group read is null.
 * The initial read must still see the search's active run and serve the
 * early root view (#683, #707, #709); #939 nearly removed that branch as a
 * fallback.
 */

const key: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "firstsearch"
};
const config = applicationConfigSchema.parse({
  BOT_API_KEY: "b".repeat(32),
  RATE_LIMIT_HASH_SECRET: "r".repeat(32)
});

describe("the initial read during a character's first search (#939)", () => {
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

  function dossiers() {
    return createApplicantDossierService({
      repositories,
      search: { create: vi.fn(), scheduleConnectedCharacterSweep: vi.fn() },
      queue: {
        enqueueCharacterEvidence: vi.fn().mockResolvedValue("evidence-job"),
        promoteCharacterEvidence: vi.fn(),
        enqueueGroupRejoinNotice: vi.fn()
      },
      blizzard: { getCompletedAchievements: vi.fn().mockResolvedValue([]) },
      raiderio: {
        getCharacter: vi.fn().mockResolvedValue({
          key,
          displayName: "Firstsearch",
          className: "Mage",
          level: 80,
          guild: null,
          ownerId: null,
          profileGuess: null,
          declaredMain: null
        }),
        getMythicBossRankings: vi.fn().mockResolvedValue([])
      },
      config,
      evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
    });
  }

  it("serves the root view while the search's run is active, before any characters row", async () => {
    // Break caught: a null group read was read as "nothing collecting", so
    // every first search answered 409 discovery_not_ready until discovery
    // published, losing the early root view and its initial collection.
    await repositories.runs.createOrReuse(key, "anonymous");
    const rows = await pool.query(
      `SELECT 1 FROM characters WHERE region = $1 AND realm_slug = $2 AND normalized_name = $3`,
      [key.region, key.realm, key.name]
    );
    expect(rows.rowCount).toBe(0);
    await expect(repositories.groupReads.read(key, new Date())).resolves.toBe(
      null
    );

    const result = await dossiers().readInitial(key);

    expect(result).toMatchObject({
      kind: "ready",
      dossier: { root: key, research: { state: "gathering" } }
    });
  });

  it("stays not_ready with no run and no characters row", async () => {
    // Break caught (#709): the same branch must not start a collection
    // nobody searched for.
    await expect(dossiers().readInitial(key)).resolves.toEqual({
      kind: "not_ready"
    });
  });
});
