import { randomUUID } from "node:crypto";
import { type CharacterKey, supportedRaidCatalogue } from "@slashwho/domain";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  applicationConfigSchema,
  createSearchService,
  searchDossierTier,
  type SearchDossierTierResult
} from "../../packages/application/src";
import { startRepositoryDatabase } from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * What a "search this tier" press costs its caller (#852): one slot when it
 * creates a run, none when it does not, however many presses race.
 */
describe("charging tier search presses", () => {
  const raids = supportedRaidCatalogue().filter((raid) =>
    ["The Eternal Palace", "Uldir"].includes(raid.raidName)
  );
  const tier = raids[0]!.raidId;
  const otherTier = raids[1]!.raidId;
  const at = new Date("2026-12-22T12:00:00.000Z");
  const since = new Date(at.getTime() - 24 * 60 * 60 * 1_000);
  const headers = new Headers({ "x-real-ip": "203.0.113.8" });
  const limit = 3;

  let pool: Pool;
  let stop: () => Promise<void>;
  let repositories: TestRepositories;

  beforeAll(async () => {
    ({ pool, stop, repositories } = await startRepositoryDatabase());
  });
  beforeEach(async () => {
    await pool.query(
      "TRUNCATE character_evidence_runs, rate_limit_events CASCADE"
    );
  });
  afterAll(async () => {
    await stop();
  });

  const character = (name: string): CharacterKey => ({
    region: "eu",
    realm: "silvermoon",
    name
  });

  /** A character with a finished collection, which a tier search can add to. */
  async function collected(name: string): Promise<CharacterKey> {
    await pool.query(
      `INSERT INTO character_evidence_runs
         (region, realm_slug, normalized_name, mode, status, origin,
          created_at, completed_at)
       VALUES ('eu', 'silvermoon', $1, 'full', 'complete', 'dossier_read', $2, $2)`,
      [name, since]
    );
    return character(name);
  }

  const collectedNames = (names: readonly string[]) =>
    Promise.all(names.map(collected));

  function service(now = at) {
    return createSearchService({
      repositories,
      queue: { enqueue: async () => "unused" },
      raiderio: {
        getCharacter: async () => {
          throw new Error("no_live_traffic");
        }
      },
      config: applicationConfigSchema.parse({
        BOT_API_KEY: "b".repeat(32),
        RATE_LIMIT_HASH_SECRET: "r".repeat(32),
        TIER_SEARCHES_PER_HOUR: limit
      }),
      now: () => now
    });
  }

  async function admit(now = at) {
    const admission = await service(now).authorizeTierSearch(headers);
    if (!admission.allowed) throw new Error("not_admitted");
    return admission.charge;
  }

  let jobs = 0;
  const enqueue = async () => `job-${(jobs += 1)}`;

  function press(
    keys: readonly CharacterKey[],
    options: {
      charge: Awaited<ReturnType<typeof admit>>;
      raidId?: string;
      enqueueCharacterEvidence?: () => Promise<string>;
      at?: Date;
    }
  ): Promise<SearchDossierTierResult> {
    return searchDossierTier({
      root: keys[0]!,
      subjects: keys.map((key) => ({ key, displayName: key.name })),
      raidId: options.raidId ?? tier,
      at: options.at ?? at,
      repositories,
      queue: {
        enqueueCharacterEvidence: options.enqueueCharacterEvidence ?? enqueue,
        promoteCharacterEvidence: async () => undefined
      },
      charge: options.charge
    });
  }

  const outcomes = (result: SearchDossierTierResult) =>
    result.kind === "searched"
      ? result.characters.map((item) => item.outcome.kind)
      : result.kind;

  async function charged(): Promise<number> {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM rate_limit_events
        WHERE caller_bucket_hash LIKE 'tier-search:%'`
    );
    return result.rows[0]!.n;
  }

  async function searchRuns(): Promise<number> {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM character_evidence_runs
        WHERE mode = 'tier_search'`
    );
    return result.rows[0]!.n;
  }

  it("charges one slot for a press that queues several characters", async () => {
    const keys = await collectedNames(["ryii", "alt", "third"]);

    const result = await press(keys, { charge: await admit() });

    expect(outcomes(result)).toEqual(["queued", "queued", "queued"]);
    expect(await charged()).toBe(1);
  });

  it("charges nothing for presses on other tiers while one is queued", async () => {
    // Break caught (#852): five busy presses used up the hour's allowance and
    // locked the visitor out of every tier.
    const keys = await collectedNames(["ryii", "alt"]);
    await press(keys, { charge: await admit() });

    for (let i = 0; i < limit + 2; i += 1) {
      const busy = await press(keys, {
        charge: await admit(),
        raidId: otherTier
      });
      expect(outcomes(busy)).toEqual(["busy", "busy"]);
    }

    expect(await charged()).toBe(1);
    await expect(service().authorizeTierSearch(headers)).resolves.toMatchObject(
      { allowed: true }
    );
  });

  it("charges nothing for a cooling-down tier or a character with no evidence", async () => {
    const ryii = await collected("ryii");
    await press([ryii], { charge: await admit() });
    await pool.query(
      "UPDATE character_evidence_runs SET status = 'failed' WHERE mode = 'tier_search'"
    );

    const result = await press([ryii, character("fresh")], {
      charge: await admit()
    });

    expect(outcomes(result)).toEqual(["recent", "no_evidence"]);
    expect(await charged()).toBe(1);
  });

  it("holds the limit when more presses race than there are slots", async () => {
    // Every press passes the first check before any of them creates a run, so
    // only the charge inside the run's transaction can hold the limit.
    const keys = await collectedNames(
      Array.from({ length: 8 }, (_, i) => `racer${"abcdefgh"[i]}`)
    );
    const charges = await Promise.all(keys.map(() => admit()));

    const results = await Promise.all(
      keys.map((key, i) => press([key], { charge: charges[i]! }))
    );

    const kinds = results.map((result) => result.kind);
    expect(kinds.filter((kind) => kind === "searched")).toHaveLength(limit);
    expect(kinds.filter((kind) => kind === "rate_limited")).toHaveLength(
      keys.length - limit
    );
    expect(await searchRuns()).toBe(limit);
    expect(await charged()).toBe(limit);
  });

  it("refuses a press that lost the race with the oldest slot's retry time, leaving nothing behind", async () => {
    const keys = await collectedNames([
      "ryii",
      "alt",
      "third",
      "late",
      "later"
    ]);
    const charge = await admit();
    // The oldest slot was taken 40 minutes ago, so it frees in 20.
    await repositories.rateLimits.record(
      charge.callerBucketHash,
      new Date(at.getTime() + 20 * 60 * 1_000)
    );
    await press([keys[0]!], { charge: await admit() });
    await press([keys[1]!], { charge: await admit() });

    const refused = await press(keys.slice(3), { charge });

    expect(refused).toEqual({ kind: "rate_limited", retryAfterSeconds: 1_200 });
    expect(await charged()).toBe(limit);
    expect(await searchRuns()).toBe(2);
    // The next press is refused by the first check, with the same time.
    await expect(service().authorizeTierSearch(headers)).resolves.toEqual({
      allowed: false,
      limiter: "tier_search",
      retryAfterSeconds: 1_200
    });
    // And admitted once that slot has left the hour.
    await expect(
      service(new Date(at.getTime() + 1_200_000)).authorizeTierSearch(headers)
    ).resolves.toMatchObject({ allowed: true });
  });

  it.each([
    [
      "the run",
      { credentials: { accountId: randomUUID(), credentialVersion: 1 } }
    ],
    ["its phases", { phasePlan: ["publication", "publication"] }]
  ])(
    "rolls the slot back when %s cannot be inserted",
    async (_what, failing) => {
      const ryii = await collected("ryii");

      await expect(
        repositories.evidence.reserveTierSearch({
          key: ryii,
          raidId: tier,
          at,
          searchedSince: since,
          charge: await admit(),
          ...failing
        })
      ).rejects.toThrow();

      expect(await charged()).toBe(0);
      expect(await searchRuns()).toBe(0);
    }
  );

  it("keeps the slot when the queue fails, and lets a later press queue that run free", async () => {
    const ryii = await collected("ryii");
    await expect(
      press([ryii], {
        charge: await admit(),
        enqueueCharacterEvidence: async () => {
          throw new Error("queue_down");
        }
      })
    ).rejects.toThrow("queue_down");
    expect(await charged()).toBe(1);

    let enqueued = 0;
    const retry = await press([ryii], {
      charge: await admit(),
      enqueueCharacterEvidence: async () => {
        enqueued += 1;
        return "job-retry";
      }
    });

    expect(outcomes(retry)).toEqual(["busy"]);
    expect(enqueued).toBe(1);
    expect(await searchRuns()).toBe(1);
    expect(await charged()).toBe(1);
  });

  it("stores a visitor's encrypted key on a charged run, and only a hash of the caller", async () => {
    const ryii = await collected("ryii");
    await repositories.evidence.reserveTierSearch({
      key: ryii,
      raidId: tier,
      at,
      searchedSince: since,
      charge: await admit(),
      credentials: {
        wclClientIdEncrypted: "id-ciphertext",
        wclClientSecretEncrypted: "secret-ciphertext"
      }
    });

    const runs = await pool.query(
      `SELECT wcl_client_id_encrypted AS id, wcl_client_secret_encrypted AS secret
         FROM character_evidence_runs WHERE mode = 'tier_search'`
    );
    expect(runs.rows).toEqual([
      { id: "id-ciphertext", secret: "secret-ciphertext" }
    ]);
    const events = await pool.query<{ caller_bucket_hash: string }>(
      "SELECT caller_bucket_hash FROM rate_limit_events"
    );
    for (const row of events.rows) {
      expect(row.caller_bucket_hash).toMatch(
        /^(tier-search|read):[a-f0-9]{64}$/
      );
    }
  });

  it("measures as many slots as presses that queued", async () => {
    // The query the pull request gives for test, against both kinds of press.
    const keys = await collectedNames(["ryii", "alt"]);
    await press(keys, { charge: await admit() });
    await press(keys, { charge: await admit(), raidId: otherTier });
    await pool.query(
      `UPDATE character_evidence_runs
          SET correlation_id = $1, created_at = now()
        WHERE mode = 'tier_search'`,
      [randomUUID()]
    );

    const result = await pool.query(
      `SELECT (SELECT count(*)::int FROM rate_limit_events
                WHERE caller_bucket_hash LIKE 'tier-search:%'
                  AND occurred_at > now() - interval '1 hour') AS charged,
              (SELECT count(DISTINCT correlation_id)::int
                 FROM character_evidence_runs
                WHERE origin = 'tier_search'
                  AND created_at > now() - interval '1 hour') AS queueing_presses`
    );
    expect(result.rows).toEqual([{ charged: 1, queueing_presses: 1 }]);
  });
});
