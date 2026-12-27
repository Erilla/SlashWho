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
  createApplicantDossierService
} from "../../packages/application/src";
import {
  mythicKill,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";

/**
 * `evidence.hasCompleted` stands in for `getCompleted(key) !== null` on the
 * reads that only ask whether a character has stored evidence (#820). If the
 * two disagree, a dossier with evidence is withheld or an empty one is shown.
 */

const key = (name: string, realm = "silvermoon"): CharacterKey => ({
  region: "eu",
  realm,
  name
});
const config = applicationConfigSchema.parse({
  BOT_API_KEY: "b".repeat(32),
  RATE_LIMIT_HASH_SECRET: "r".repeat(32)
});

describe("evidence.hasCompleted (#820)", () => {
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

  describe("against getCompleted", () => {
    type Status =
      "queued" | "running" | "retrying" | "complete" | "partial" | "failed";

    type StoredRun = readonly [
      status: Status,
      completedAt: string | null,
      scope?: "full" | "tier"
    ];

    async function run(
      name: string,
      status: Status,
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

    const older = "2026-10-01T12:00:00Z";
    const newer = "2026-11-01T12:00:00Z";
    const cases: readonly {
      holds: string;
      runs: readonly StoredRun[];
      stored: boolean;
    }[] = [
      { holds: "no runs", runs: [], stored: false },
      { holds: "a queued run", runs: [["queued", null]], stored: false },
      { holds: "a running run", runs: [["running", null]], stored: false },
      { holds: "a retrying run", runs: [["retrying", null]], stored: false },
      { holds: "a failed run", runs: [["failed", newer]], stored: false },
      {
        holds: "only failed and running runs",
        runs: [
          ["failed", older],
          ["running", null]
        ],
        stored: false
      },
      { holds: "a complete run", runs: [["complete", newer]], stored: true },
      { holds: "a partial run", runs: [["partial", newer]], stored: true },
      {
        // collectedKeys answers false here, which is why it cannot be reused.
        holds: "a complete run with no completion time",
        runs: [["complete", null]],
        stored: true
      },
      {
        holds: "a targeted run alone",
        runs: [["complete", newer, "tier"]],
        stored: true
      },
      {
        holds: "a complete run behind newer failed and running ones",
        runs: [
          ["complete", older],
          ["failed", newer],
          ["running", null]
        ],
        stored: true
      }
    ];

    it.each(cases)("agrees for $holds", async ({ runs, stored }) => {
      // Break caught: the status filter drifting from the one that picks the
      // publication a dossier shows.
      for (const [status, completedAt, scope] of runs)
        await run("asked", status, completedAt, scope);
      // Another character's evidence never answers for this one.
      await run("someoneelse", "complete", newer);

      const loaded = await repositories.evidence.getCompleted(key("asked"));

      expect(loaded !== null).toBe(stored);
      await expect(
        repositories.evidence.hasCompleted(key("asked"))
      ).resolves.toBe(stored);
      await expect(
        repositories.evidence.hasCompleted(key("asked", "draenor"))
      ).resolves.toBe(false);
    });

    it("asks with one statement, whatever is stored", async () => {
      await run("asked", "complete", newer);

      const sent = await statementsOf(() =>
        repositories.evidence.hasCompleted(key("asked"))
      );

      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("EXISTS");
    });
  });

  describe("on a dossier read", () => {
    const root = key("reader");

    const dossiers = (store: TestRepositories = repositories) =>
      createApplicantDossierService({
        repositories: store,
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
        config,
        evidenceJobCredentialEncryptionKey: Buffer.alloc(32, "a")
      });

    /** Publishes one collection holding a kill per fight. */
    async function publish(fights: readonly number[]): Promise<void> {
      const at = new Date();
      const reservation = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: root,
        freshnessCutoff: new Date(at.getTime() + 1),
        at
      });
      if (reservation.kind !== "reserved") throw new Error(reservation.kind);
      await repositories.evidence.publish(reservation.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: fights.map((fight) =>
          mythicKill({
            fightUrl: `https://www.warcraftlogs.com/reports/example#fight=${fight}`,
            killedAt: `2026-08-0${fight}T12:00:00.000Z`
          })
        ),
        wipes: [],
        tierBests: [],
        completedAt: at
      });
    }

    const reads = [
      {
        read: "initial",
        open: (service: ReturnType<typeof dossiers>) =>
          service.readInitial(root)
      },
      {
        read: "root-only",
        open: (service: ReturnType<typeof dossiers>) => service.read(root)
      }
    ];

    it.each(reads)(
      "hides a removed character's evidence on the $read read until that ends",
      async (row) => {
        await publish([1]);
        const remove = (expiresAt: Date | null) =>
          repositories.suppressions.suppress(root, "removal", expiresAt);

        await remove(null);
        expect(await row.open(dossiers())).toEqual({ kind: "not_ready" });

        await remove(new Date(Date.now() - 1_000));
        expect(await row.open(dossiers())).toMatchObject({ kind: "ready" });
      }
    );

    it.each(reads)("loads the evidence once on the $read read", async (row) => {
      // Break caught: the whole load running first only to learn it is there.
      await publish([1]);

      const sent = await statementsOf(async () =>
        expect(await row.open(dossiers())).toMatchObject({ kind: "ready" })
      );

      for (const table of [
        "character_mythic_kills",
        "character_mythic_wipes",
        "character_tier_best_parses",
        "character_evidence_cutting_edges"
      ])
        expect(
          sent.filter((statement) => statement.includes(`FROM ${table}`)),
          table
        ).toHaveLength(1);
    });

    it.each(reads)(
      "shows a run published after the $read read's check, whole",
      async (row) => {
        // Break caught: the check's answer being carried into the page, so a
        // publication landing in between is mixed with the older one or lost.
        await publish([1]);
        const between: TestRepositories = {
          ...repositories,
          evidence: {
            ...repositories.evidence,
            async hasCompleted(asked) {
              const answer = await repositories.evidence.hasCompleted(asked);
              await publish([2, 3]);
              return answer;
            }
          }
        };

        const raced = await row.open(dossiers(between));
        const settled = await row.open(dossiers());

        if (raced.kind !== "ready" || settled.kind !== "ready")
          throw new Error("dossier_not_ready");
        const published = await repositories.evidence.getCompleted(root);
        expect(published?.kills).toHaveLength(2);
        expect(raced.dossier.raids).toEqual(settled.dossier.raids);
        expect(raced.dossier.publishedVersion).toBe(
          settled.dossier.publishedVersion
        );
        expect(raced.dossier.research).toEqual(settled.dossier.research);
      }
    );
  });
});
