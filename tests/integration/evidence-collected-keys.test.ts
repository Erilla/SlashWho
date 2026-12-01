import type { CharacterKey } from "@slashwho/domain";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * `evidence.collectedKeys` is the bot's set-based stand-in for hydrating
 * every member past the display ceiling (#939). It must answer exactly as
 * `getCompleted(key)?.run.completedAt != null` does, or the derive filter
 * would show or hide members the hydrated read disagrees with.
 */

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});

describe("evidence.collectedKeys (#939)", () => {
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

  async function run(
    name: string,
    status: "complete" | "partial" | "running" | "failed",
    completedAt: string | null,
    scope: "full" | "tier" = "full"
  ): Promise<void> {
    await pool.query(
      `INSERT INTO character_evidence_runs
         (region, realm_slug, normalized_name, status, completed_at,
          evidence_version, publication_scope, mode, tier_search_raid_id,
          limitation_code, error_code)
       VALUES ('eu', 'silvermoon', $1, $2, $3, 2, $4,
         CASE WHEN $4 = 'tier' THEN 'tier_search' ELSE 'full' END,
         CASE WHEN $4 = 'tier' THEN 'manaforge-omega' END, $5, $6)`,
      [
        name,
        status,
        completedAt,
        scope,
        status === "partial" ? "request_cap" : null,
        status === "failed" ? "provider_unavailable" : null
      ]
    );
  }

  it("answers as getCompleted's collectedAt does, key by key", async () => {
    // Break caught: a status filter, the newest-publication choice or the
    // tier-to-full step drifting from loadCompletedEvidenceSelection.
    await run("complete", "complete", "2026-11-01T12:00:00Z");
    await run("partial", "partial", "2026-11-01T12:00:00Z");
    await run("running", "running", null);
    // A failed run with a completion time is still not evidence.
    await run("failed", "failed", "2026-11-01T12:00:00Z");
    // A targeted tier search over an older full collection.
    await run("tiered", "complete", "2026-10-01T12:00:00Z", "full");
    await run("tiered", "complete", "2026-11-01T12:00:00Z", "tier");
    // A targeted publication with no full one: the snapshot speaks.
    await run("tieronly", "complete", "2026-11-01T12:00:00Z", "tier");
    // Newer active work does not hide older evidence.
    await run("refreshing", "complete", "2026-10-01T12:00:00Z");
    await run("refreshing", "running", null);
    const names = [
      "complete",
      "partial",
      "running",
      "failed",
      "tiered",
      "tieronly",
      "refreshing",
      "nothing"
    ];

    const collected = new Set(
      (await repositories.evidence.collectedKeys(names.map(key))).map(
        (found) => found.name
      )
    );

    const expected = new Set<string>();
    for (const name of names) {
      const completed = await repositories.evidence.getCompleted(key(name));
      if (completed?.run.completedAt) expected.add(name);
    }
    expect([...collected].sort()).toEqual([...expected].sort());
    expect([...collected].sort()).toEqual([
      "complete",
      "partial",
      "refreshing",
      "tiered",
      "tieronly"
    ]);
  });

  it("answers an empty list without a query", async () => {
    await expect(repositories.evidence.collectedKeys([])).resolves.toEqual([]);
  });
});
