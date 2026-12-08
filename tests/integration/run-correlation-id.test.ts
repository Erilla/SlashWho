import type {} from "../../apps/web/next-env";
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

vi.mock("../../apps/web/src/server/logger", () => ({
  webLogger: { info: () => undefined, warn: () => undefined }
}));

import { withHttpRequest } from "../../apps/web/src/server/http";
import {
  applicationConfigSchema,
  attributeThrottlesTo,
  createApplicantDossierService,
  createSearchService,
  type ApplicantDossierService,
  type SearchService
} from "../../packages/application/src";
import type { CollectCharacterEvidenceJob } from "../../packages/database/src";
import {
  altKey,
  observation,
  resetRepositoryTables,
  rootKey,
  seedCompleteSnapshot,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

const config = applicationConfigSchema.parse({
  BOT_API_KEY: "bot-secret-that-is-at-least-32-characters",
  RATE_LIMIT_HASH_SECRET: "rate-secret-that-is-at-least-32-characters"
});
const quiet = { info: () => undefined, warn: () => undefined };
const requestId = "0f8fad5b-d9cb-469f-a165-70867728950e";
const otherRequestId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

/**
 * Each run records the web request that reserved it (#866), so a slow or
 * failed request can be joined to the run it queued after the logs rotate.
 */
describe("run correlation id", () => {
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

  async function evidenceCorrelation(): Promise<
    Array<{ origin: string; correlation_id: string | null }>
  > {
    const result = await pool.query<{
      origin: string;
      correlation_id: string | null;
    }>(
      `SELECT origin, correlation_id FROM character_evidence_runs
        ORDER BY origin, id`
    );
    return result.rows;
  }

  describe("evidence repository", () => {
    const at = new Date("2026-12-08T12:00:00.000Z");

    it("records the id on the run it creates and keeps it when another request joins", async () => {
      const reserved = await repositories.evidence.reserve({
        key: altKey,
        origin: "dossier_read",
        freshnessCutoff: at,
        at,
        correlationId: requestId
      });
      expect(reserved.kind).toBe("reserved");
      const joined = await repositories.evidence.reserve({
        key: altKey,
        origin: "dossier_read",
        freshnessCutoff: at,
        at,
        correlationId: otherRequestId
      });
      expect(joined.kind).toBe("active");

      await expect(evidenceCorrelation()).resolves.toEqual([
        { origin: "dossier_read", correlation_id: requestId }
      ]);
    });

    it("writes null without an id, and for a value that is not a uuid", async () => {
      await repositories.evidence.reserve({
        key: rootKey,
        origin: "resume_sweep",
        freshnessCutoff: at,
        at
      });
      await repositories.evidence.reserve({
        key: altKey,
        origin: "refresh",
        freshnessCutoff: at,
        at,
        correlationId: "not-a-uuid"
      });

      await expect(evidenceCorrelation()).resolves.toEqual([
        { origin: "refresh", correlation_id: null },
        { origin: "resume_sweep", correlation_id: null }
      ]);
    });

    it("records the id on a tier search it creates", async () => {
      const ordinary = await repositories.evidence.reserve({
        key: altKey,
        origin: "dossier_read",
        freshnessCutoff: at,
        at
      });
      if (ordinary.kind !== "reserved") throw new Error("not_reserved");
      await repositories.evidence.claim(ordinary.run.id, 1);
      await repositories.evidence.publish(ordinary.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: at
      });

      const search = await repositories.evidence.reserveTierSearch({
        key: altKey,
        raidId: "42",
        at: new Date("2026-12-08T12:05:00.000Z"),
        searchedSince: new Date("2026-12-08T11:05:00.000Z"),
        correlationId: requestId
      });
      expect(search.kind).toBe("reserved");

      await expect(evidenceCorrelation()).resolves.toEqual([
        { origin: "dossier_read", correlation_id: null },
        { origin: "tier_search", correlation_id: requestId }
      ]);
    });
  });

  describe("web requests", () => {
    let dossiers: ApplicantDossierService;
    let search: SearchService;
    let jobs: CollectCharacterEvidenceJob[];
    let discoveryJobs: Array<{ runId: string; correlationId?: string }>;

    beforeEach(async () => {
      await seedCompleteSnapshot(repositories, {
        characters: [
          observation(rootKey, "Ryii"),
          observation(altKey, "Other", "claimed")
        ]
      });
      // The seeded snapshot is old news to this test: only runs a read
      // reserves are of interest.
      await pool.query("DELETE FROM discovery_runs WHERE snapshot_id IS NULL");
      jobs = [];
      discoveryJobs = [];
      const unavailable = async (): Promise<never> => {
        throw new Error("upstream_not_expected");
      };
      search = createSearchService({
        repositories,
        config,
        queue: {
          async enqueue(payload) {
            discoveryJobs.push({
              runId: payload.runId,
              ...(payload.correlationId === undefined
                ? {}
                : { correlationId: payload.correlationId })
            });
            return payload.runId;
          }
        },
        raiderio: {
          async getCharacter(key) {
            return {
              key,
              displayName: "Fresh",
              className: "Mage",
              level: 80,
              guild: null,
              ownerId: null,
              profileGuess: null,
              declaredMain: null
            };
          }
        }
      });
      dossiers = createApplicantDossierService({
        repositories,
        config,
        // A read fires the cadence-gated fingerprint sweep without awaiting
        // it; left running, it deadlocks the next test's TRUNCATE.
        search: {
          create: (...args) => search.create(...args),
          scheduleConnectedCharacterSweep: async () => undefined
        },
        queue: {
          async enqueueCharacterEvidence(runId, meta) {
            jobs.push({
              runId,
              ...(meta?.correlationId === undefined
                ? {}
                : { correlationId: meta.correlationId })
            });
            return `job-${jobs.length}`;
          },
          promoteCharacterEvidence: async () => undefined
        },
        blizzard: { getCompletedAchievements: unavailable },
        raiderio: {
          getCharacter: unavailable,
          getMythicBossRankings: unavailable
        },
        evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
      });
    });

    function readDossier(): Promise<unknown> {
      return dossiers.read(rootKey, new AbortController().signal);
    }

    it("records a dossier read's x-request-id on the evidence runs it queues", async () => {
      const response = await withHttpRequest(
        "dossier",
        async () => {
          await readDossier();
          return new Response(null, { status: 204 });
        },
        quiet
      );
      const id = response.headers.get("x-request-id");
      expect(id).toMatch(/^[0-9a-f-]{36}$/);

      const rows = await evidenceCorrelation();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows).toEqual(
        rows.map(() => ({ origin: "dossier_read", correlation_id: id }))
      );
      // The worker's evidence_job record reads it from the job data.
      expect(jobs.length).toBe(rows.length);
      expect(jobs.every((job) => job.correlationId === id)).toBe(true);
    });

    it("records null for a read outside a request, and in a worker's unit", async () => {
      await readDossier();
      await attributeThrottlesTo(
        { runId: "00000000-0000-4000-8000-000000000001" },
        readDossier
      );

      const rows = await evidenceCorrelation();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.correlation_id === null)).toBe(true);
      expect(jobs.every((job) => job.correlationId === undefined)).toBe(true);
    });

    it("records dossier_start's x-request-id on the discovery run", async () => {
      const response = await withHttpRequest(
        "dossier_start",
        async (_scope, correlationId) => {
          await search.create({
            characterUrl: "https://raider.io/characters/eu/silvermoon/fresh",
            headers: new Headers({ "x-real-ip": "203.0.113.81" }),
            correlationId
          });
          return new Response(null, { status: 204 });
        },
        quiet
      );
      const id = response.headers.get("x-request-id");

      const runs = await pool.query<{ id: string; correlation_id: string }>(
        `SELECT id, correlation_id FROM discovery_runs
          WHERE root_normalized_name = 'fresh'`
      );
      expect(runs.rows).toEqual([
        { id: expect.any(String), correlation_id: id }
      ]);
      expect(discoveryJobs).toEqual([
        { runId: runs.rows[0]!.id, correlationId: id }
      ]);
    });

    it("prefers the id a caller passes over the request slot", async () => {
      await attributeThrottlesTo({ correlationId: otherRequestId }, () =>
        search.create({
          characterUrl: "https://raider.io/characters/eu/silvermoon/fresh",
          headers: new Headers({ "x-real-ip": "203.0.113.81" }),
          correlationId: requestId
        })
      );

      const runs = await pool.query<{ correlation_id: string }>(
        `SELECT correlation_id FROM discovery_runs
          WHERE root_normalized_name = 'fresh'`
      );
      expect(runs.rows).toEqual([{ correlation_id: requestId }]);
    });
  });
});
