import { readFileSync } from "node:fs";
import type { CharacterKey } from "@slashwho/domain";
import type { Pool } from "pg";
import type {
  EvidenceRunCost,
  EvidenceRunCostOpening
} from "../../packages/database/src";
import {
  EVIDENCE_LIMITATION_QUERIES,
  EVIDENCE_RAIDERIO_LIMITATION_CODES
} from "../../packages/database/src/repositories";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  rootKey,
  altKey,
  mythicKill,
  mythicWipe,
  resetRepositoryTables,
  startRepositoryDatabase
} from "./repository-fixtures";
import type { TestRepositories } from "./test-repositories";
import {
  decryptCredential,
  encryptCredential
} from "../../packages/application/src/credential-encryption";

/**
 * The fenced SQL blocks in an operations document, in order. The queries in
 * `docs/operations/evidence-run-cost.md` are run from the document itself so
 * that a column renamed out from under them fails the suite rather than
 * leaving a document that quietly stopped being true.
 */
const SQL_BLOCK = /```sql\n([\s\S]*?)```/g;

/** The step timings of an attempt that entered none of them (#887). */
const untimedSteps = {
  warcraftLogsKindMs: {
    historyScan: null,
    historyActors: null,
    characterGuilds: null,
    guildAttendance: null,
    guildReports: null,
    reportHydration: null,
    zoneRankings: null,
    fightParses: null,
    rankingIdentities: null
  },
  warcraftLogsAllowanceMs: null,
  raiderIoRankingsMs: null,
  raiderIoLoggedEncountersMs: null,
  blizzardMs: null,
  publishMs: null,
  dbMaxCallMs: null
};

/** Each step column with a value of its own, so a transposed pair shows. */
const stepColumns = {
  warcraft_logs_history_scan_ms: 101,
  warcraft_logs_history_actors_ms: 102,
  warcraft_logs_character_guilds_ms: 103,
  warcraft_logs_guild_attendance_ms: 104,
  warcraft_logs_guild_reports_ms: 105,
  warcraft_logs_report_hydration_ms: 106,
  warcraft_logs_zone_rankings_ms: 107,
  warcraft_logs_fight_parses_ms: 108,
  warcraft_logs_ranking_identities_ms: 109,
  warcraft_logs_allowance_ms: 110,
  raiderio_rankings_ms: 111,
  raiderio_logged_encounters_ms: 112,
  blizzard_ms: 113,
  // Zero is a step measured to have taken no time, never an unmeasured one.
  publish_ms: 0,
  db_max_call_ms: 115
};
const timedSteps = {
  warcraftLogsKindMs: {
    historyScan: 101,
    historyActors: 102,
    characterGuilds: 103,
    guildAttendance: 104,
    guildReports: 105,
    reportHydration: 106,
    zoneRankings: 107,
    fightParses: 108,
    rankingIdentities: 109
  },
  warcraftLogsAllowanceMs: 110,
  raiderIoRankingsMs: 111,
  raiderIoLoggedEncountersMs: 112,
  blizzardMs: 113,
  publishMs: 0,
  dbMaxCallMs: 115
};
const unmeasuredStepColumns = Object.fromEntries(
  Object.keys(stepColumns).map((column) => [column, null])
);

/**
 * Tier searches, attendance searches found empty, and evidence run costs.
 *
 * Split from one file so each area runs in parallel with its own PostgreSQL;
 * the shared set-up is in `repository-fixtures.ts`.
 */
describe("PostgreSQL repositories: evidence searches and costs", () => {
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

  describe("tier searches", () => {
    // A tier search is one explicit, bounded request from the dossier (#435).
    // Nothing but `reserveTierSearch` creates one, and it is rate limited per
    // tier and per character where the reservation is decided: under the
    // character's lock.
    const tier = "1180";
    const searchedAt = new Date("2026-09-23T12:00:00.000Z");
    const dayBefore = new Date(searchedAt.getTime() - 24 * 60 * 60 * 1_000);

    async function publishEvidence(key: CharacterKey, at: Date) {
      const reservation = await repositories.evidence.reserve({
        origin: "dossier_read",
        key,
        freshnessCutoff: at,
        at
      });
      if (reservation.kind !== "reserved") {
        throw new Error("evidence_not_reserved");
      }
      await repositories.evidence.claim(reservation.run.id, 1);
      await repositories.evidence.publish(reservation.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [
          {
            ...mythicKill(),
            guild: { name: "Stored Guild", realm: "silvermoon", region: "eu" }
          }
        ],
        wipes: [],
        tierBests: [],
        completedAt: at
      });
    }

    it("refuses a character with no evidence yet to add to", async () => {
      await expect(
        repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: tier,
          at: searchedAt,
          searchedSince: dayBefore
        })
      ).resolves.toEqual({ kind: "no_evidence" });
    });

    it("reserves a run that stays a tier search when it is claimed", async () => {
      // Break caught: the mode lived only in the queue payload, so a run the
      // recovery sweep re-enqueued came back as an ordinary collection.
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));

      const reservation = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore,
        phasePlan: ["publication"]
      });
      if (reservation.kind !== "reserved") {
        throw new Error("tier_search_not_reserved");
      }

      expect(reservation.run).toMatchObject({
        mode: "tier_search",
        tierSearchRaidId: tier,
        status: "queued"
      });
      await expect(
        repositories.evidence.claim(reservation.run.id, 1)
      ).resolves.toMatchObject({ mode: "tier_search", tierSearchRaidId: tier });
      await expect(
        repositories.evidence.listPhases!(reservation.run.id)
      ).resolves.toEqual([expect.objectContaining({ id: "publication" })]);
    });

    describe("a visitor's Warcraft Logs key (#855)", () => {
      const encryptionKey = Buffer.alloc(32, "v");
      const visitorKey = () => ({
        wclClientIdEncrypted: encryptCredential("visitor-id", encryptionKey),
        wclClientSecretEncrypted: encryptCredential(
          "visitor-secret",
          encryptionKey
        )
      });
      /** Every column of the run, as stored. */
      async function storedRow(id: string): Promise<Record<string, unknown>> {
        const result = await pool.query<{ row: Record<string, unknown> }>(
          "SELECT to_jsonb(run) AS row FROM character_evidence_runs run WHERE id = $1",
          [id]
        );
        return result.rows[0]!.row;
      }
      async function reserveWithVisitorKey(raidId: string) {
        const reservation = await repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId,
          at: searchedAt,
          searchedSince: dayBefore,
          credentials: visitorKey()
        });
        if (reservation.kind !== "reserved")
          throw new Error("tier_search_not_reserved");
        return reservation.run.id;
      }

      it("stores it on the search only as ciphertext that decrypts back to it", async () => {
        // Break caught: tier search stored only an account's reference, so a
        // visitor's key never reached the worker.
        await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));

        const runId = await reserveWithVisitorKey(tier);

        const row = await storedRow(runId);
        expect(JSON.stringify(row)).not.toContain("visitor-id");
        expect(JSON.stringify(row)).not.toContain("visitor-secret");
        expect(row.account_credential_owner_id).toBeNull();
        expect(
          decryptCredential(String(row.wcl_client_id_encrypted), encryptionKey)
        ).toBe("visitor-id");
        expect(
          decryptCredential(
            String(row.wcl_client_secret_encrypted),
            encryptionKey
          )
        ).toBe("visitor-secret");
        await expect(
          repositories.evidence.claim(runId, 1)
        ).resolves.toMatchObject({ mode: "tier_search" });
      });

      it("clears it when the search publishes", async () => {
        await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
        const runId = await reserveWithVisitorKey(tier);
        await repositories.evidence.claim(runId, 1);

        await repositories.evidence.publish(runId, {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: searchedAt
        });

        await expect(storedRow(runId)).resolves.toMatchObject({
          status: "complete",
          wcl_client_id_encrypted: null,
          wcl_client_secret_encrypted: null
        });
      });

      it("clears it when the search fails or is abandoned", async () => {
        await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
        const failed = await reserveWithVisitorKey(tier);
        await repositories.evidence.claim(failed, 1);
        await repositories.evidence.fail(failed, "unavailable");
        const abandoned = await reserveWithVisitorKey("1181");
        await repositories.evidence.releaseAbandoned([abandoned]);

        for (const runId of [failed, abandoned]) {
          await expect(storedRow(runId)).resolves.toMatchObject({
            status: "failed",
            wcl_client_id_encrypted: null,
            wcl_client_secret_encrypted: null
          });
        }
      });
    });

    it("joins nothing while any run for the character is in flight", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const ordinary = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: searchedAt,
        at: searchedAt
      });

      await expect(
        repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: tier,
          at: searchedAt,
          searchedSince: dayBefore
        })
      ).resolves.toMatchObject({
        kind: "active",
        run: { id: ordinary.run.id, mode: "full" }
      });
    });

    it("refuses the same tier again inside the window, whatever became of the last search", async () => {
      // Repeated clicks must not burn the hourly allowance, and a search that
      // failed was still paid for.
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const first = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: new Date("2026-09-23T06:00:00.000Z"),
        searchedSince: new Date("2026-09-22T06:00:00.000Z")
      });
      if (first.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(first.run.id, 1);
      await repositories.evidence.fail(first.run.id, "unavailable");

      await expect(
        repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: tier,
          at: searchedAt,
          searchedSince: dayBefore
        })
      ).resolves.toMatchObject({ kind: "recent", run: { id: first.run.id } });
      // Another tier is not limited by it, and nor is the same tier once the
      // window has passed.
      const other = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: "1190",
        at: searchedAt,
        searchedSince: dayBefore
      });
      expect(other).toMatchObject({ kind: "reserved" });
      if (other.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(other.run.id, 1);
      await repositories.evidence.fail(other.run.id, "unavailable");
      await expect(
        repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: tier,
          at: searchedAt,
          searchedSince: new Date("2026-09-23T07:00:00.000Z")
        })
      ).resolves.toMatchObject({ kind: "reserved" });
    });

    it("keeps one character's searches from limiting another's", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      await publishEvidence(altKey, new Date("2026-09-22T12:00:00.000Z"));
      await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore
      });

      await expect(
        repositories.evidence.reserveTierSearch({
          key: altKey,
          raidId: tier,
          at: searchedAt,
          searchedSince: dayBefore
        })
      ).resolves.toMatchObject({ kind: "reserved" });
    });

    it("reports each tier's newest search since a time, for the dossier", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const old = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: new Date("2026-09-20T12:00:00.000Z"),
        searchedSince: new Date("2026-09-19T12:00:00.000Z")
      });
      if (old.kind !== "reserved") throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(old.run.id, 1);
      await repositories.evidence.fail(old.run.id, "unavailable");
      const recent = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore
      });
      if (recent.kind !== "reserved") {
        throw new Error("tier_search_not_reserved");
      }
      // Only the newest search of the tier is reported, in its current state.
      await pool.query(
        `UPDATE character_evidence_runs SET status = 'running' WHERE id = $1`,
        [recent.run.id]
      );

      await expect(
        repositories.evidence.latestTierSearches([rootKey], dayBefore)
      ).resolves.toEqual([
        {
          key: rootKey,
          raidId: tier,
          status: "running",
          createdAt: searchedAt,
          runId: recent.run.id
        }
      ]);
      await expect(
        repositories.evidence.latestTierSearches([altKey], dayBefore)
      ).resolves.toEqual([]);
    });

    it("reports every dossier character's newest search of each tier in one read", async () => {
      // A dossier searches a tier for every included character (#449), so it
      // reads each character's newest search, never only the submitted one's.
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      await publishEvidence(altKey, new Date("2026-09-22T12:00:00.000Z"));
      const root = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore
      });
      const alt = await repositories.evidence.reserveTierSearch({
        key: altKey,
        raidId: tier,
        at: new Date(searchedAt.getTime() + 1_000),
        searchedSince: dayBefore
      });
      if (root.kind !== "reserved" || alt.kind !== "reserved") {
        throw new Error("tier_search_not_reserved");
      }
      await repositories.evidence.claim(alt.run.id, 1);
      await repositories.evidence.fail(alt.run.id, "unavailable");

      const latest = await repositories.evidence.latestTierSearches(
        [rootKey, altKey, { ...rootKey, name: "nobody" }],
        dayBefore
      );

      expect(
        [...latest].sort((left, right) =>
          left.key.name.localeCompare(right.key.name, "en")
        )
      ).toEqual(
        [
          {
            key: rootKey,
            raidId: tier,
            status: "queued",
            createdAt: searchedAt,
            runId: root.run.id
          },
          {
            key: altKey,
            raidId: tier,
            status: "failed",
            createdAt: new Date(searchedAt.getTime() + 1_000),
            runId: alt.run.id
          }
        ].sort((left, right) =>
          left.key.name.localeCompare(right.key.name, "en")
        )
      );
      await expect(
        repositories.evidence.latestTierSearches([], dayBefore)
      ).resolves.toEqual([]);
    });

    it("names which characters have evidence a tier search could add to", async () => {
      // Break caught (#494 re-review): a character with nothing collected
      // read as still to search, so the tier offered a search that the
      // reservation always refuses.
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const failed = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: altKey,
        freshnessCutoff: searchedAt,
        at: searchedAt
      });
      await repositories.evidence.claim(failed.run.id, 1);
      await repositories.evidence.fail(failed.run.id, "unavailable");

      await expect(
        repositories.evidence.withCompletedEvidence!([
          rootKey,
          altKey,
          { ...rootKey, name: "nobody" }
        ])
      ).resolves.toEqual([rootKey]);
      await expect(
        repositories.evidence.withCompletedEvidence!([])
      ).resolves.toEqual([]);
    });

    it("keeps each character's tier search a run of its own, costed apart", async () => {
      // One press queues one run per character (#449); each attempt's cost is
      // recorded against that character's run, never pooled.
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      await publishEvidence(altKey, new Date("2026-09-22T12:00:00.000Z"));
      const runs = await Promise.all(
        [rootKey, altKey].map(async (key) => {
          const reservation = await repositories.evidence.reserveTierSearch({
            key,
            raidId: tier,
            at: searchedAt,
            searchedSince: dayBefore
          });
          if (reservation.kind !== "reserved") {
            throw new Error("tier_search_not_reserved");
          }
          return reservation.run;
        })
      );
      expect(new Set(runs.map((run) => run.id)).size).toBe(2);
      expect(runs.map((run) => run.tierSearchRaidId)).toEqual([tier, tier]);

      for (const [index, run] of runs.entries()) {
        await repositories.evidence.recordRunCost({
          runId: run.id,
          attempt: 1,
          outcome: "published",
          credentials: "own",
          mode: "tier_search",
          limitationCode: null,
          parseLimitationCode: null,
          raiderIoLimitationCode: null,
          limitationQuery: null,
          pointsSpent: 100 + index,
          pointsLimitPerHour: 18_000,
          pointsRemainingBefore: 17_000,
          pointsRemainingAfter: 16_900 - index,
          requestCapUsed: 60,
          parseRequestCapUsed: 0,
          requests: {
            historyScan: 0,
            guildAttendance: 1,
            reportHydration: 1,
            zoneRankings: 0,
            fightParses: 0,
            rankingIdentities: 0
          },
          recovery: {
            raiderIoOutcome: "evidence",
            raiderIoMs: 0,
            verifiedKillsSearched: 0,
            verifiedKillsSkippedEmpty: 0,
            recoveredKills: 0
          },
          tierSearch: {
            raidId: tier,
            outcome: "complete",
            requests: 2,
            guilds: 1,
            reportsHydrated: 1,
            recoveredKills: index,
            recoveredWipes: 0
          }
        });
      }

      const costs = await pool.query<{ run_id: string; points_spent: number }>(
        `SELECT run_id, points_spent FROM character_evidence_run_costs
          WHERE run_id = ANY($1::uuid[]) ORDER BY points_spent`,
        [runs.map((run) => run.id)]
      );
      expect(costs.rows).toEqual([
        { run_id: runs[0]!.id, points_spent: 100 },
        { run_id: runs[1]!.id, points_spent: 101 }
      ]);
    });

    it("takes a newer press's deferred attendance over an older press's complete one (#733)", async () => {
      // A deferral is recorded, not left null: the newest outcome is what a
      // continuation reads, and a null would hand it the older `complete`.
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const press = async (at: Date, since: Date, outcome: string) => {
        const reserved = await repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: tier,
          at,
          searchedSince: since
        });
        if (reserved.kind !== "reserved")
          throw new Error("tier_search_not_reserved");
        await repositories.evidence.claim(reserved.run.id, 1);
        await repositories.evidence.publish(reserved.run.id, {
          state: "partial",
          limitationCode: "request_cap",
          parseLimitationCode: null,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: at
        });
        await pool.query(
          `INSERT INTO character_evidence_run_costs
             (run_id, attempt, outcome, credentials, request_cap_used,
              parse_request_cap_used, tier_search_outcome)
           VALUES ($1, 1, 'published', 'own', 300, 24, $2)`,
          [reserved.run.id, outcome]
        );
      };
      const later = new Date(searchedAt.getTime() + 2 * 24 * 60 * 60_000);
      await press(searchedAt, dayBefore, "complete");
      await expect(
        repositories.evidence.storedEvidenceTiers(rootKey, tier)
      ).resolves.toMatchObject({ tierSearchAttendanceComplete: true });

      await press(
        later,
        new Date(later.getTime() - 24 * 60 * 60_000),
        "deferred"
      );

      await expect(
        repositories.evidence.storedEvidenceTiers(rootKey, tier)
      ).resolves.toMatchObject({ tierSearchAttendanceComplete: false });
    });

    it("names the guilds stored kills were in, for the search to walk", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));

      const stored = await repositories.evidence.storedEvidenceTiers(rootKey);

      expect(stored.guilds).toEqual([
        { name: "Stored Guild", realm: "silvermoon", region: "eu" }
      ]);
    });

    it("loads the last published ranked cursor for the same tier", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const reserved = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore
      });
      if (reserved.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(reserved.run.id, 1);
      const cursor = {
        journalRaidId: tier,
        characterId: 40989140,
        zoneIds: [23],
        partitionIds: [1],
        acceptedFightKeys: ["publicReport:10"],
        zonesLoaded: true,
        zoneIndex: 0,
        encounterIds: [2299],
        encountersLoaded: true,
        encounterIndex: 0,
        metricIndex: 0,
        reportIndex: 3
      };
      await repositories.evidence.publish(reserved.run.id, {
        state: "partial",
        limitationCode: "request_cap",
        parseLimitationCode: null,
        rankedBackfillCursor: cursor,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: searchedAt
      });

      await expect(
        repositories.evidence.storedEvidenceTiers(rootKey, tier)
      ).resolves.toMatchObject({ rankedBackfillCursor: cursor });
      await pool.query(
        `INSERT INTO character_evidence_run_costs
           (run_id, attempt, outcome, credentials, request_cap_used,
            parse_request_cap_used, tier_search_outcome)
         VALUES ($1, 1, 'published', 'own', 300, 24, 'complete')`,
        [reserved.run.id]
      );
      await expect(
        repositories.evidence.storedEvidenceTiers(rootKey, tier)
      ).resolves.toMatchObject({ tierSearchAttendanceComplete: true });
      expect(
        (await repositories.evidence.storedEvidenceTiers(rootKey, "1190"))
          .rankedBackfillCursor
      ).toBeUndefined();
    });

    it("reserves a due capped ranked walk as a tier continuation", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const startedAt = new Date("2026-09-23T12:00:00.000Z");
      const dueAt = new Date("2026-09-23T12:30:00.000Z");
      const first = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: startedAt,
        searchedSince: dayBefore
      });
      if (first.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(first.run.id, 1);
      const cursor = {
        journalRaidId: tier,
        characterId: 40989140,
        zoneIds: [23],
        partitionIds: [1],
        acceptedFightKeys: [],
        zonesLoaded: true,
        zoneIndex: 0,
        encounterIds: [2299],
        encountersLoaded: true,
        encounterIndex: 0,
        metricIndex: 0,
        reportIndex: 3
      };
      await repositories.evidence.publish(first.run.id, {
        state: "partial",
        limitationCode: "request_cap",
        parseLimitationCode: null,
        rankedBackfillCursor: cursor,
        retryAfterAt: dueAt,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: startedAt
      });

      await expect(
        repositories.evidence.listResumable(10, new Date(dueAt.getTime() - 1))
      ).resolves.toEqual([]);
      // A separate refresh may finish while the ranked retry is waiting.
      // Its newer complete row must not hide the tier's outstanding cursor.
      const ordinaryAt = new Date("2026-09-23T12:10:00.000Z");
      const ordinary = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: ordinaryAt,
        at: ordinaryAt
      });
      if (ordinary.kind !== "reserved")
        throw new Error("ordinary_run_not_reserved");
      expect(ordinary.run.mode).toBe("full");
      await repositories.evidence.claim(ordinary.run.id, 1);
      await repositories.evidence.publish(ordinary.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: ordinaryAt
      });
      // Fresh evidence the walk will still add to says when (#663).
      const waitingAt = new Date("2026-09-23T12:15:00.000Z");
      await expect(
        repositories.evidence.reserve({
          origin: "dossier_read",
          key: rootKey,
          freshnessCutoff: ordinaryAt,
          at: waitingAt
        })
      ).resolves.toMatchObject({
        kind: "fresh",
        tierSearchResumesAt: dueAt
      });
      await expect(
        repositories.evidence.listResumable(10, dueAt)
      ).resolves.toEqual([rootKey]);
      const resumed = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: new Date("2026-09-22T12:00:00.000Z"),
        at: dueAt
      });
      expect(resumed).toMatchObject({
        kind: "reserved",
        run: { mode: "tier_search", tierSearchRaidId: tier }
      });
      if (resumed.kind !== "reserved") throw new Error("resume_not_reserved");
      await expect(
        repositories.evidence.storedEvidenceTiers(rootKey, tier)
      ).resolves.toMatchObject({ rankedBackfillCursor: cursor });
      await repositories.evidence.claim(resumed.run.id, 1);
      await repositories.evidence.publish(resumed.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        rankedBackfillCursor: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: dueAt
      });
      await expect(
        repositories.evidence.listResumable(10, new Date(dueAt.getTime() + 1))
      ).resolves.toEqual([]);
      await expect(
        repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: tier,
          at: new Date(dueAt.getTime() + 1),
          searchedSince: dayBefore
        })
      ).resolves.toMatchObject({ kind: "recent" });
    });

    it("ends a search that skipped a report as partial, keeping every stored kill (#1063)", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const before = await repositories.evidence.getCompleted(rootKey);
      expect(before?.kills.length).toBeGreaterThan(0);
      const cursor = {
        journalRaidId: tier,
        characterId: 40989140,
        zoneIds: [23],
        partitionIds: [1],
        acceptedFightKeys: [],
        failingReport: { code: "broken", attempts: 2, unanswered: 0 },
        answeredReportCode: "good",
        zonesLoaded: true,
        zoneIndex: 0,
        encounterIds: [2299],
        encountersLoaded: true,
        encounterIndex: 0,
        metricIndex: 0,
        reportIndex: 3
      };
      const dueAt = new Date("2026-09-23T12:30:00.000Z");
      const first = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore
      });
      if (first.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      const ended = {
        state: "partial" as const,
        limitationCode: "unavailable" as const,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: []
      };
      await repositories.evidence.claim(first.run.id, 1);
      await repositories.evidence.publish(first.run.id, {
        ...ended,
        rankedBackfillCursor: cursor,
        retryAfterAt: dueAt,
        completedAt: new Date("2026-09-23T12:00:00.000Z")
      });
      // What the walk learnt of the report survives to the next run.
      await expect(
        repositories.evidence.storedEvidenceTiers(rootKey, tier)
      ).resolves.toMatchObject({ rankedBackfillCursor: cursor });

      const resumed = await repositories.evidence.reserve({
        origin: "resume_sweep",
        key: rootKey,
        freshnessCutoff: new Date("2026-09-22T12:00:00.000Z"),
        at: dueAt
      });
      if (resumed.kind !== "reserved") throw new Error("resume_not_reserved");
      await repositories.evidence.claim(resumed.run.id, 1);
      await repositories.evidence.publish(resumed.run.id, {
        ...ended,
        rankedBackfillCursor: null,
        completedAt: dueAt
      });

      // The sweep never picks it up again, and the search is not complete.
      await expect(
        repositories.evidence.listResumable(
          10,
          new Date("2026-09-24T12:00:00.000Z")
        )
      ).resolves.toEqual([]);
      const { rows } = await pool.query(
        "SELECT status FROM character_evidence_runs WHERE id = $1",
        [resumed.run.id]
      );
      expect(rows).toEqual([{ status: "partial" }]);
      const after = await repositories.evidence.getCompleted(rootKey);
      expect(after?.kills.map((kill) => kill.fightUrl)).toEqual(
        before?.kills.map((kill) => kill.fightUrl)
      );
    });

    it("keeps a tier-search kill through an unrelated complete history run", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const searchedAt = new Date("2026-09-23T12:00:00.000Z");
      const searchedRaidId = "1179";
      const search = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: searchedRaidId,
        at: searchedAt,
        searchedSince: dayBefore
      });
      if (search.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(search.run.id, 1);
      const historic = mythicKill({
        raidId: "23",
        raidName: "The Eternal Palace",
        bossId: "2299",
        bossName: "Queen Azshara",
        journalBossId: "2364",
        killedAt: "2019-09-01T20:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/historicRanked",
        fightUrl: "https://www.warcraftlogs.com/reports/historicRanked#fight=10"
      });
      await repositories.evidence.publish(search.run.id, {
        state: "partial",
        limitationCode: "request_cap",
        parseLimitationCode: null,
        rankedBackfillCursor: {
          journalRaidId: searchedRaidId,
          zoneIds: [23],
          partitionIds: [1],
          acceptedFightKeys: ["historicRanked:10"],
          zonesLoaded: true,
          zoneIndex: 0,
          encounterIds: [2299],
          encountersLoaded: true,
          encounterIndex: 0,
          metricIndex: 0,
          reportIndex: 1
        },
        retryAfterAt: new Date("2026-09-23T12:30:00.000Z"),
        kills: [historic],
        wipes: [],
        tierBests: [],
        completedAt: searchedAt
      });

      const refreshAt = new Date("2026-09-23T12:10:00.000Z");
      const refresh = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: refreshAt,
        at: refreshAt
      });
      if (refresh.kind !== "reserved") throw new Error("refresh_not_reserved");
      await repositories.evidence.claim(refresh.run.id, 1);
      await repositories.evidence.publish(refresh.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: refreshAt
      });

      expect(
        (await repositories.evidence.getCompleted(rootKey))?.kills
      ).toEqual([expect.objectContaining({ fightUrl: historic.fightUrl })]);
      expect(
        (
          await repositories.evidence.storedEvidenceTiers(
            rootKey,
            searchedRaidId
          )
        ).parseOnlyKills
      ).toEqual([expect.objectContaining({ fightUrl: historic.fightUrl })]);

      const resumedAt = new Date("2026-09-23T12:30:00.000Z");
      const resumed = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: new Date("2026-09-22T12:00:00.000Z"),
        at: resumedAt
      });
      if (resumed.kind !== "reserved") throw new Error("resume_not_reserved");
      await repositories.evidence.claim(resumed.run.id, 1);
      await repositories.evidence.publish(resumed.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        rankedBackfillCursor: null,
        kills: [historic],
        wipes: [],
        tierBests: [],
        completedAt: resumedAt
      });
      const laterAt = new Date("2026-09-23T13:00:00.000Z");
      const later = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: laterAt,
        at: laterAt
      });
      if (later.kind !== "reserved") throw new Error("later_not_reserved");
      await repositories.evidence.claim(later.run.id, 1);
      await repositories.evidence.publish(later.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: laterAt
      });
      expect(
        (await repositories.evidence.getCompleted(rootKey))?.kills
      ).toEqual([expect.objectContaining({ fightUrl: historic.fightUrl })]);
      // A later explicit search is targeted and only ever adds (#450): one
      // that finds nothing, even cleanly, keeps what the earlier one found.
      const replacingAt = new Date(Date.now() + 25 * 60 * 60 * 1000);
      const replacing = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: searchedRaidId,
        at: replacingAt,
        searchedSince: new Date(replacingAt.getTime() - 24 * 60 * 60 * 1000)
      });
      if (replacing.kind !== "reserved")
        throw new Error("replacing_search_not_reserved");
      await repositories.evidence.claim(replacing.run.id, 1);
      await repositories.evidence.publish(replacing.run.id, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        rankedBackfillCursor: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: replacingAt
      });
      expect(
        (await repositories.evidence.getCompleted(rootKey))?.kills
      ).toEqual([expect.objectContaining({ fightUrl: historic.fightUrl })]);
    });

    it.each(["sql", "json"] as const)(
      "resumes ordinary work after a ranked walk finishes with %s null cursor",
      async (storedAs) => {
        await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
        const searchedAt = new Date("2026-09-23T12:00:00.000Z");
        const searched = await repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: "946",
          at: searchedAt,
          searchedSince: dayBefore
        });
        if (searched.kind !== "reserved")
          throw new Error("tier_search_not_reserved");
        await repositories.evidence.claim(searched.run.id, 1);
        const retryAt = new Date("2026-09-23T12:30:00.000Z");
        await repositories.evidence.publish(searched.run.id, {
          state: "partial",
          limitationCode: "request_cap",
          parseLimitationCode: null,
          rankedBackfillCursor: null,
          retryAfterAt: retryAt,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: searchedAt
        });
        const stored = await pool.query<{ cursor_is_null: boolean }>(
          `SELECT ranked_backfill_cursor IS NULL AS cursor_is_null
           FROM character_evidence_runs WHERE id = $1`,
          [searched.run.id]
        );
        expect(stored.rows[0]?.cursor_is_null).toBe(true);
        // Prior deployments wrote JSON null; those rows must also stop the
        // ranked continuation instead of restarting it from partition one.
        if (storedAs === "json") {
          await pool.query(
            `UPDATE character_evidence_runs
              SET ranked_backfill_cursor = 'null'::jsonb WHERE id = $1`,
            [searched.run.id]
          );
        }
        // Nothing is left for the finished walk to continue, and a targeted
        // search's own deadline does not make ordinary evidence due (#450).
        expect(await repositories.evidence.listResumable(10, retryAt)).toEqual(
          []
        );
        const resumed = await repositories.evidence.reserve({
          origin: "dossier_read",
          key: rootKey,
          freshnessCutoff: retryAt,
          at: retryAt
        });
        if (resumed.kind !== "reserved") throw new Error("resume_not_reserved");
        expect(resumed.run.mode).toBe("full");
      }
    );

    it("continues the saved cursor after a failed continuation cools down", async () => {
      await publishEvidence(rootKey, new Date("2026-09-22T12:00:00.000Z"));
      const first = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: tier,
        at: searchedAt,
        searchedSince: dayBefore
      });
      if (first.kind !== "reserved")
        throw new Error("tier_search_not_reserved");
      await repositories.evidence.claim(first.run.id, 1);
      await repositories.evidence.publish(first.run.id, {
        state: "partial",
        limitationCode: "request_cap",
        parseLimitationCode: null,
        rankedBackfillCursor: {
          journalRaidId: tier,
          zoneIds: [23],
          partitionIds: [1],
          zonesLoaded: true,
          zoneIndex: 0,
          encounterIds: [2299],
          encountersLoaded: true,
          encounterIndex: 0,
          metricIndex: 0,
          reportIndex: 1
        },
        retryAfterAt: new Date("2026-09-23T12:30:00.000Z"),
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: searchedAt
      });
      const dueAt = new Date();
      const continuation = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        at: dueAt,
        freshnessCutoff: new Date(dueAt.getTime() - 24 * 60 * 60 * 1000)
      });
      if (continuation.kind !== "reserved")
        throw new Error("continuation_not_reserved");
      expect(continuation.run.mode).toBe("tier_search");
      await repositories.evidence.claim(continuation.run.id, 1);
      await repositories.evidence.fail(
        continuation.run.id,
        "points_budget_low"
      );
      const failed = await pool.query<{ completed_at: Date }>(
        `SELECT completed_at FROM character_evidence_runs WHERE id = $1`,
        [continuation.run.id]
      );
      const failedAt = failed.rows[0]!.completed_at;

      await expect(
        repositories.evidence.listResumable(
          10,
          new Date(failedAt.getTime() + 29 * 60 * 1000)
        )
      ).resolves.toEqual([]);
      // The cool-down, not the walk's own retry time, is when it continues.
      await expect(
        repositories.evidence.reserve({
          origin: "dossier_read",
          key: rootKey,
          freshnessCutoff: new Date("2026-09-22T12:00:00.000Z"),
          at: new Date(failedAt.getTime() + 29 * 60 * 1000)
        })
      ).resolves.toMatchObject({
        kind: "fresh",
        tierSearchResumesAt: new Date(failedAt.getTime() + 30 * 60 * 1000)
      });
      const retriedAt = new Date(failedAt.getTime() + 30 * 60 * 1000 + 1);
      await expect(
        repositories.evidence.listResumable(10, retriedAt)
      ).resolves.toEqual([rootKey]);
      const retried = await repositories.evidence.reserve({
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: new Date(retriedAt.getTime() - 24 * 60 * 60 * 1000),
        at: retriedAt
      });
      expect(retried).toMatchObject({
        kind: "reserved",
        run: { mode: "tier_search", tierSearchRaidId: tier }
      });
    });

    describe("as a targeted, additive publication (#450)", () => {
      const ordinaryAt = new Date("2026-09-22T12:00:00.000Z");
      const palace = mythicKill({
        raidId: "23",
        raidName: "The Eternal Palace",
        bossId: "2299",
        bossName: "Queen Azshara",
        journalBossId: "2364",
        killedAt: "2019-09-01T20:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/palaceStored",
        fightUrl: "https://www.warcraftlogs.com/reports/palaceStored#fight=4"
      });
      const nerubar = mythicKill();
      const storedWipe = mythicWipe();
      const storedBest = {
        raidId: "42",
        raidName: "Nerub-ar Palace",
        bossId: "1234",
        bossName: "Queen Ansurek",
        rankingsUrl:
          "https://www.warcraftlogs.com/character/eu/silvermoon/ryii#zone=42&boss=1234&difficulty=5",
        performance: {
          spec: null,
          damage: { state: "available" as const, percentile: 88 },
          healing: { state: "unavailable" as const },
          bossDamage: { state: "unavailable" as const }
        }
      };
      const cuttingEdge = {
        achievementId: "40254",
        completedAt: "2025-01-14T20:30:00.000Z"
      };

      // An ordinary collection that left a history cursor, a parse shortfall
      // and a retry deadline behind, and collected cutting edges.
      async function publishOrdinary() {
        const reservation = await repositories.evidence.reserve({
          origin: "dossier_read",
          key: rootKey,
          freshnessCutoff: ordinaryAt,
          at: ordinaryAt,
          phasePlan: ["blizzard_achievements", "publication"]
        });
        if (reservation.kind !== "reserved")
          throw new Error("evidence_not_reserved");
        await repositories.evidence.claim(reservation.run.id, 1);
        await repositories.evidence.recordPhaseTransitions?.(
          reservation.run.id,
          [
            {
              id: "blizzard_achievements",
              state: "active",
              startedAt: ordinaryAt,
              completedAt: null,
              limitationCode: null
            }
          ]
        );
        await repositories.evidence.recordPhaseTransitions?.(
          reservation.run.id,
          [
            {
              id: "blizzard_achievements",
              state: "completed",
              startedAt: ordinaryAt,
              completedAt: ordinaryAt,
              limitationCode: null
            }
          ]
        );
        await repositories.evidence.publish(reservation.run.id, {
          state: "partial",
          limitationCode: "request_cap",
          parseLimitationCode: "parse_request_cap",
          historyScanResumePage: 7,
          historyScanResumeBoundaryReportCode: "ordinaryBoundary",
          retryAfterAt: new Date("2026-09-22T12:30:00.000Z"),
          kills: [palace, nerubar],
          wipes: [storedWipe],
          tierBests: [storedBest],
          cuttingEdges: [cuttingEdge],
          completedAt: ordinaryAt
        });
        return reservation.run.id;
      }

      async function searchTier(at: Date) {
        const search = await repositories.evidence.reserveTierSearch({
          key: rootKey,
          raidId: "1179",
          at,
          searchedSince: new Date(at.getTime() - 24 * 60 * 60 * 1_000)
        });
        if (search.kind !== "reserved")
          throw new Error("tier_search_not_reserved");
        await repositories.evidence.claim(search.run.id, 1);
        return search.run.id;
      }

      const found = mythicKill({
        raidId: "23",
        raidName: "The Eternal Palace",
        bossId: "2298",
        bossName: "Za'qul",
        journalBossId: "2349",
        killedAt: "2019-08-20T20:00:00.000Z",
        reportUrl: "https://www.warcraftlogs.com/reports/palaceFound",
        fightUrl: "https://www.warcraftlogs.com/reports/palaceFound#fight=2"
      });
      const outcomes = [
        {
          name: "an empty complete search",
          publication: {
            state: "complete" as const,
            limitationCode: null,
            parseLimitationCode: null,
            scanSkipped: true,
            rankedBackfillCursor: null,
            kills: [],
            wipes: []
          },
          added: [] as string[]
        },
        {
          name: "a search that found a kill and a wipe",
          publication: {
            state: "complete" as const,
            limitationCode: null,
            parseLimitationCode: null,
            scanSkipped: true,
            rankedBackfillCursor: null,
            kills: [found],
            wipes: [
              mythicWipe({
                raidId: "23",
                raidName: "The Eternal Palace",
                fightUrl:
                  "https://www.warcraftlogs.com/reports/palaceFound#fight=1"
              })
            ]
          },
          added: [found.fightUrl]
        },
        {
          name: "a capped search awaiting its continuation",
          publication: {
            state: "partial" as const,
            limitationCode: "request_cap",
            parseLimitationCode: null,
            scanSkipped: true,
            retryAfterAt: new Date("2026-09-23T12:30:00.000Z"),
            kills: [],
            wipes: []
          },
          added: [] as string[]
        },
        {
          name: "a search stopped by a fault",
          publication: {
            state: "partial" as const,
            limitationCode: "collection_failed",
            parseLimitationCode: null,
            // A stopped attempt names no scan state; storage supplies it.
            retryAfterAt: new Date("2026-09-23T12:30:00.000Z"),
            kills: [],
            wipes: []
          },
          added: [] as string[]
        }
      ];

      it.each(outcomes)(
        "keeps every stored raid's evidence after $name",
        async ({ publication, added }) => {
          const ordinaryId = await publishOrdinary();
          const searchedAt = new Date("2026-09-23T12:00:00.000Z");
          const searchId = await searchTier(searchedAt);

          await repositories.evidence.publish(searchId, {
            ...publication,
            tierBests: [],
            // A targeted publication has none; any it offered is not stored.
            cuttingEdges: [
              {
                achievementId: "99999",
                completedAt: "2026-01-01T00:00:00.000Z"
              }
            ],
            historyScanResumePage: 1,
            historyScanResumeBoundaryReportCode: "searchBoundary",
            completedAt: searchedAt
          });

          const completed = await repositories.evidence.getCompleted(rootKey);
          // The snapshot is the search's, and holds everything there was.
          expect(completed?.kills.map((kill) => kill.fightUrl).sort()).toEqual(
            [palace.fightUrl, nerubar.fightUrl, ...added].sort()
          );
          expect(completed?.wipes.map((wipe) => wipe.fightUrl)).toEqual(
            expect.arrayContaining([storedWipe.fightUrl])
          );
          expect(completed?.tierBests).toEqual([
            expect.objectContaining({
              raidId: "42",
              performance: expect.objectContaining({
                damage: { state: "available", percentile: 88 }
              })
            })
          ]);
          // What the ordinary run last collected still speaks for itself:
          // when, with what shortfall, and the cutting edges.
          expect(completed?.run).toMatchObject({
            id: ordinaryId,
            status: "partial",
            limitationCode: "request_cap",
            parseLimitationCode: "parse_request_cap",
            completedAt: ordinaryAt,
            retryAfterAt: new Date("2026-09-22T12:30:00.000Z")
          });
          expect(completed?.cuttingEdgesCollected).toBe(true);
          expect(completed?.cuttingEdges).toEqual([cuttingEdge]);
          // The ordinary history cursor, scan turn and parse work are as the
          // ordinary run left them.
          await expect(
            repositories.evidence.storedEvidenceTiers(rootKey)
          ).resolves.toMatchObject({
            historyScanResumePage: 7,
            historyScanResumeBoundaryReportCode: "ordinaryBoundary",
            identityScanTurn: 1,
            parseWorkOutstanding: false
          });
          const row = await pool.query<{
            publication_scope: string;
            kill_scan_skipped: boolean;
            kill_scan_resume_page: number | null;
          }>(
            `SELECT publication_scope, kill_scan_skipped, kill_scan_resume_page
               FROM character_evidence_runs WHERE id = $1`,
            [searchId]
          );
          expect(row.rows[0]).toEqual({
            publication_scope: "tier",
            kill_scan_skipped: true,
            kill_scan_resume_page: null
          });
        }
      );

      it("marks read only the fights a targeted search publishes", async () => {
        // Break caught (#492 review): a search that parsed another raid's fight
        // on the same night restamped that stored, unparsed kill as read, so no
        // later run would parse it.
        await publishOrdinary();
        const searchedAt = new Date("2026-09-23T12:00:00.000Z");
        const searchId = await searchTier(searchedAt);

        await repositories.evidence.publish(searchId, {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          scanSkipped: true,
          rankedBackfillCursor: null,
          kills: [found],
          wipes: [],
          tierBests: [],
          cuttingEdges: [],
          parsedFightUrls: [found.fightUrl, nerubar.fightUrl],
          completedAt: searchedAt
        });

        const rows = await pool.query<{
          fight_url: string;
          parses_read_at: Date | null;
        }>(
          `SELECT fight_url, parses_read_at FROM character_mythic_kills
            WHERE evidence_run_id = $1`,
          [searchId]
        );
        const readAt = new Map(
          rows.rows.map((row) => [row.fight_url, row.parses_read_at])
        );
        expect(readAt.get(found.fightUrl)).toEqual(searchedAt);
        expect(readAt.has(nerubar.fightUrl)).toBe(true);
        expect(readAt.get(nerubar.fightUrl)).toBeNull();
      });

      it("lets no targeted search refresh the ordinary evidence, or make it due", async () => {
        const ordinaryId = await publishOrdinary();
        // Settle the ordinary run, so only the search could make it due.
        await pool.query(
          `UPDATE character_evidence_runs SET retry_after_at = NULL WHERE id = $1`,
          [ordinaryId]
        );
        const searchedAt = new Date("2026-09-23T12:00:00.000Z");
        const searchId = await searchTier(searchedAt);
        await repositories.evidence.publish(searchId, {
          state: "partial",
          limitationCode: null,
          parseLimitationCode: "parse_request_cap",
          scanSkipped: true,
          retryAfterAt: new Date("2026-09-23T12:30:00.000Z"),
          kills: [found],
          wipes: [],
          tierBests: [],
          completedAt: searchedAt
        });

        // Its parse deadline is its own; no sweep resumes an ordinary run
        // for it.
        await expect(
          repositories.evidence.listResumable(
            10,
            new Date("2026-09-23T13:00:00.000Z")
          )
        ).resolves.toEqual([]);
        // Fresh by the search's clock, stale by the ordinary run's: stale.
        const reservation = await repositories.evidence.reserve({
          origin: "dossier_read",
          key: rootKey,
          freshnessCutoff: new Date("2026-09-23T00:00:00.000Z"),
          at: new Date("2026-09-23T13:00:00.000Z")
        });
        expect(reservation).toMatchObject({
          kind: "reserved",
          run: { mode: "full" },
          completed: { run: { id: ordinaryId } }
        });
        // The ordinary run that follows carries the search's kill forward.
        if (reservation.kind !== "reserved")
          throw new Error("evidence_not_reserved");
        await repositories.evidence.claim(reservation.run.id, 1);
        await repositories.evidence.publish(reservation.run.id, {
          state: "partial",
          limitationCode: "request_cap",
          parseLimitationCode: null,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: new Date("2026-09-23T13:05:00.000Z")
        });
        expect(
          (await repositories.evidence.getCompleted(rootKey))?.kills.map(
            (kill) => kill.fightUrl
          )
        ).toEqual(expect.arrayContaining([found.fightUrl, palace.fightUrl]));
      });

      it("refuses a targeted scope on an ordinary run", async () => {
        const ordinaryId = await publishOrdinary();
        await expect(
          pool.query(
            `UPDATE character_evidence_runs SET publication_scope = 'tier'
              WHERE id = $1`,
            [ordinaryId]
          )
        ).rejects.toThrow(/character_evidence_runs_publication_scope_check/);
      });
    });

    it("never treats an ordinary run as a tier search", async () => {
      await expect(
        pool.query(
          `INSERT INTO character_evidence_runs
             (region, realm_slug, normalized_name, mode)
           VALUES ('eu', 'silvermoon', 'nobody', 'tier_search')`
        )
      ).rejects.toThrow(/character_evidence_runs_mode_check/);
    });
  });

  describe("attendance searches found empty (#434)", () => {
    const search = {
      at: "2020-01-21T19:34:00.000Z",
      guild: { name: "SeriouslyCasual", realm: "silvermoon", region: "eu" }
    };

    it("returns a search recorded within the window", async () => {
      const at = new Date("2026-09-23T12:00:00.000Z");
      await repositories.evidence.recordEmptyAttendanceSearches(
        rootKey,
        [search],
        at
      );

      await expect(
        repositories.evidence.emptyAttendanceSearches(
          rootKey,
          new Date("2026-09-16T12:00:00.000Z")
        )
      ).resolves.toEqual([search]);
      // Scoped to the character that searched.
      await expect(
        repositories.evidence.emptyAttendanceSearches(
          altKey,
          new Date("2026-09-16T12:00:00.000Z")
        )
      ).resolves.toEqual([]);
    });

    it("lets a search go stale, so its night is searched again", async () => {
      await repositories.evidence.recordEmptyAttendanceSearches(
        rootKey,
        [search],
        new Date("2026-09-01T12:00:00.000Z")
      );

      await expect(
        repositories.evidence.emptyAttendanceSearches(
          rootKey,
          new Date("2026-09-16T12:00:00.000Z")
        )
      ).resolves.toEqual([]);

      // Searching it again refreshes the one row rather than adding another.
      await repositories.evidence.recordEmptyAttendanceSearches(
        rootKey,
        [search],
        new Date("2026-09-23T12:00:00.000Z")
      );
      const rows = await pool.query(
        "SELECT searched_at FROM character_attendance_searches"
      );
      expect(rows.rows).toEqual([
        { searched_at: new Date("2026-09-23T12:00:00.000Z") }
      ]);
    });

    it("forgets a search made under an older kill collection", async () => {
      // A collection-version bump re-collects kills, and a night that held
      // nothing to the old decoder may hold something to the new one.
      await repositories.evidence.recordEmptyAttendanceSearches(
        rootKey,
        [search],
        new Date("2026-09-23T12:00:00.000Z")
      );
      await pool.query(
        "UPDATE character_attendance_searches SET collection_version = collection_version - 1"
      );

      await expect(
        repositories.evidence.emptyAttendanceSearches(
          rootKey,
          new Date("2026-09-16T12:00:00.000Z")
        )
      ).resolves.toEqual([]);
    });
  });

  describe("evidence run costs", () => {
    // What a run spent, and the configuration it spent it under. Before #342
    // this existed only in the worker's deployment logs, which serve the
    // current deployment alone, so every re-derivation of the points budget
    // was an archaeology exercise nobody performed.
    async function reserveRun(key: CharacterKey, at: Date): Promise<string> {
      const reservation = await repositories.evidence.reserve({
        origin: "dossier_read",
        key,
        freshnessCutoff: at,
        at
      });
      if (reservation.kind !== "reserved") {
        throw new Error("evidence_not_reserved");
      }
      return reservation.run.id;
    }

    function cost(
      runId: string,
      overrides: Partial<EvidenceRunCost> = {}
    ): EvidenceRunCost {
      return {
        runId,
        attempt: 1,
        outcome: "published",
        credentials: "own",
        limitationCode: null,
        parseLimitationCode: null,
        raiderIoLimitationCode: null,
        limitationQuery: null,
        pointsSpent: 760.25,
        pointsLimitPerHour: 18_000,
        pointsRemainingBefore: 17_000,
        pointsRemainingAfter: 16_239.75,
        pointsResetInSecondsBefore: 3_000,
        requestCapUsed: 300,
        parseRequestCapUsed: 24,
        requests: {
          historyScan: 12,
          historyActors: 9,
          guildAttendance: 4,
          guildReports: 5,
          reportHydration: 2,
          zoneRankings: 3,
          fightParses: 24,
          rankingIdentities: 1
        },
        recovery: {
          raiderIoOutcome: "evidence",
          raiderIoMs: 840,
          verifiedKillsSearched: 3,
          verifiedKillsSkippedEmpty: 1,
          recoveredKills: 1
        },
        ...overrides
      };
    }

    async function rows(): Promise<ReadonlyArray<Record<string, unknown>>> {
      const result = await pool.query(
        `SELECT * FROM character_evidence_run_costs
         ORDER BY recorded_at, run_id, attempt`
      );
      return result.rows as ReadonlyArray<Record<string, unknown>>;
    }

    function opening(
      runId: string,
      overrides: Partial<EvidenceRunCostOpening> = {}
    ): EvidenceRunCostOpening {
      return {
        runId,
        attempt: 1,
        credentials: "own",
        mode: "full",
        origin: "dossier_read",
        tierSearchRaidId: null,
        pointsLimitPerHour: 18_000,
        pointsRemainingBefore: 17_000,
        pointsResetInSecondsBefore: 3_000,
        requestCapUsed: 300,
        parseRequestCapUsed: 24,
        queueWaitMs: 7_200,
        slotWaitMs: 0,
        ...overrides
      };
    }

    describe("the row an attempt opens before it collects (#890)", () => {
      const requestColumns = [
        "history_scan_requests",
        "history_actor_requests",
        "zone_rankings_requests",
        "fight_parses_requests",
        "ranking_identities_requests",
        "guild_attendance_requests",
        "guild_report_requests",
        "report_hydration_requests",
        "raiderio_logged_encounter_requests",
        "character_guilds_requests"
      ];
      const unknown = {
        points_spent: null,
        points_remaining_after: null,
        raiderio_historic_outcome: null,
        tier_search_outcome: null,
        raiderio_limitation_code: null,
        limitation_query: null,
        raiderio_historic_requests: null,
        ...unmeasuredStepColumns,
        duration_ms: null,
        warcraft_logs_ms: null,
        db_ms: null,
        ...Object.fromEntries(requestColumns.map((name) => [name, null]))
      };
      const known = {
        credentials: "own",
        origin: "dossier_read",
        points_limit_per_hour: 18_000,
        points_remaining_before: 17_000,
        points_reset_in_seconds_before: 3_000,
        request_cap_used: 300,
        parse_request_cap_used: 24,
        queue_wait_ms: 7_200,
        slot_wait_ms: 0
      };

      async function claimedRun(key: CharacterKey, attempt = 1) {
        const runId = await reserveRun(key, new Date());
        await repositories.evidence.claim(runId, attempt);
        return runId;
      }

      it("closes an attempt its run has moved past, and leaves the current one", async () => {
        const runId = await claimedRun(rootKey);
        await repositories.evidence.openRunCost(opening(runId));
        const [opened] = await rows();
        expect(opened).toMatchObject({
          outcome: "running",
          ...known,
          ...unknown
        });
        // The attempt may still be working: nothing says it has ended.
        await expect(
          repositories.evidence.closeCancelledRunCosts()
        ).resolves.toBe(0);

        await repositories.evidence.claim(runId, 2);
        await repositories.evidence.openRunCost(opening(runId, { attempt: 2 }));
        await expect(
          repositories.evidence.closeCancelledRunCosts()
        ).resolves.toBe(1);

        expect(await rows()).toEqual([
          expect.objectContaining({
            attempt: 1,
            outcome: "cancelled",
            ...known,
            ...unknown,
            // Still the opening time, so it sorts before what followed.
            recorded_at: opened!.recorded_at
          }),
          expect.objectContaining({ attempt: 2, outcome: "running" })
        ]);
        await expect(
          repositories.evidence.closeCancelledRunCosts()
        ).resolves.toBe(0);
      });

      it("closes the last attempt of a run that never gets another", async () => {
        const runId = await claimedRun(rootKey);
        await repositories.evidence.openRunCost(opening(runId));
        await repositories.evidence.releaseAbandoned([runId]);

        await expect(
          repositories.evidence.closeCancelledRunCosts()
        ).resolves.toBe(1);
        expect(await rows()).toEqual([
          expect.objectContaining({ outcome: "cancelled", ...unknown })
        ]);
      });

      it("gives way to the attempt's own cost, however late, and never undoes it", async () => {
        // A sweep between the publication and the cost write closes a row the
        // attempt is about to complete; an opening write can also land last.
        const runId = await claimedRun(rootKey);
        await repositories.evidence.openRunCost(opening(runId));
        await repositories.evidence.fail(runId, "collection_failed");
        await repositories.evidence.closeCancelledRunCosts();
        await repositories.evidence.recordRunCost(
          cost(runId, {
            timings: {
              ...timedSteps,
              durationMs: 41_250,
              queueWaitMs: 7_200,
              slotWaitMs: 0,
              warcraftLogsMs: 38_900,
              warcraftLogsHistoricAliasMs: null,
              dbMs: 310,
              dbMaxCallName: "evidence.publish"
            }
          })
        );
        await repositories.evidence.openRunCost(opening(runId));
        await expect(
          repositories.evidence.closeCancelledRunCosts()
        ).resolves.toBe(0);

        expect(await rows()).toEqual([
          expect.objectContaining({
            ...stepColumns,
            outcome: "published",
            points_spent: 760.25,
            history_scan_requests: 12,
            character_guilds_requests: 0
          })
        ]);
      });

      it("goes with its run, so none can outlive it", async () => {
        const runId = await claimedRun(rootKey);
        await repositories.evidence.openRunCost(opening(runId));
        await pool.query("DELETE FROM character_evidence_runs WHERE id = $1", [
          runId
        ]);
        expect(await rows()).toEqual([]);
      });

      it("tells the scheduler nothing about recovery or a tier search", async () => {
        const runId = await claimedRun(rootKey);
        await repositories.evidence.openRunCost(opening(runId));
        await repositories.evidence.publish(runId, {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: new Date()
        });
        await repositories.evidence.closeCancelledRunCosts();
        await expect(
          repositories.evidence.lastRaiderIoRecoveryAt(rootKey)
        ).resolves.toBeNull();
      });
    });

    it("dates the newest published run whose Raider.IO lookup answered", async () => {
      // A stale dossier read goes light only while attendance recovery has
      // been asked recently (#540), so a lookup that failed, a run that never
      // asked, and a run that never published must not count.
      async function publishedRun(
        at: string,
        raiderIoOutcome: string | null
      ): Promise<void> {
        const runId = await reserveRun(rootKey, new Date(at));
        await repositories.evidence.recordRunCost(
          cost(runId, {
            recovery: { ...cost(runId).recovery, raiderIoOutcome }
          })
        );
        await repositories.evidence.publish(runId, {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          kills: [],
          wipes: [],
          tierBests: [],
          completedAt: new Date(at)
        });
      }

      await expect(
        repositories.evidence.lastRaiderIoRecoveryAt(rootKey)
      ).resolves.toBeNull();

      await publishedRun("2026-09-10T12:00:00.000Z", "evidence");
      await publishedRun("2026-09-11T12:00:00.000Z", "unavailable");
      await publishedRun("2026-09-12T12:00:00.000Z", null);
      // Asked and answered, but never published.
      const unpublished = await reserveRun(
        rootKey,
        new Date("2026-09-13T12:00:00.000Z")
      );
      await repositories.evidence.recordRunCost(cost(unpublished));

      await expect(
        repositories.evidence.lastRaiderIoRecoveryAt(rootKey)
      ).resolves.toEqual(new Date("2026-09-10T12:00:00.000Z"));
      await expect(
        repositories.evidence.lastRaiderIoRecoveryAt(altKey)
      ).resolves.toBeNull();
    });

    it("records what an attempt spent, with the caps it was given", async () => {
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(cost(runId));

      expect(await rows()).toEqual([
        expect.objectContaining({
          run_id: runId,
          attempt: 1,
          outcome: "published",
          credentials: "own",
          points_spent: 760.25,
          points_limit_per_hour: 18_000,
          points_remaining_before: 17_000,
          points_remaining_after: 16_239.75,
          request_cap_used: 300,
          parse_request_cap_used: 24,
          history_scan_requests: 12,
          history_actor_requests: 9,
          zone_rankings_requests: 3,
          fight_parses_requests: 24,
          ranking_identities_requests: 1,
          guild_attendance_requests: 4,
          guild_report_requests: 5,
          report_hydration_requests: 2,
          raiderio_historic_outcome: "evidence",
          raiderio_historic_ms: 840,
          verified_kills_searched: 3,
          attendance_recovered_kills: 1,
          verified_kills_skipped_empty: 1
        })
      ]);
    });

    it("records a tier search apart, and leaves it null on a run that searched none", async () => {
      const ordinary = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(cost(ordinary));
      await pool.query(
        `UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1`,
        [ordinary]
      );
      const searched = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(searched, {
          mode: "tier_search",
          requests: { ...cost(searched).requests, characterGuilds: 1 },
          tierSearch: {
            raidId: "1180",
            outcome: "request_cap",
            requests: 40,
            guilds: 2,
            reportsHydrated: 12,
            recoveredKills: 3,
            recoveredWipes: 0
          }
        })
      );

      const recorded = await rows();
      expect(recorded.find((row) => row.run_id === ordinary)).toMatchObject({
        mode: "full",
        character_guilds_requests: 0,
        tier_search_raid_id: null,
        tier_search_outcome: null,
        tier_search_requests: null,
        tier_search_recovered_kills: null
      });
      expect(recorded.find((row) => row.run_id === searched)).toMatchObject({
        mode: "tier_search",
        character_guilds_requests: 1,
        tier_search_raid_id: "1180",
        tier_search_outcome: "request_cap",
        tier_search_requests: 40,
        tier_search_guilds: 2,
        tier_search_reports_hydrated: 12,
        tier_search_recovered_kills: 3,
        // Zero is a search that ran and found none, never a search not made.
        tier_search_recovered_wipes: 0
      });
    });

    it("records what Raider.IO and Blizzard cost, and zero for a run that asked neither", async () => {
      // A row from before these were counted reads null, which is not this:
      // a run that never asked Raider.IO or Blizzard spent nothing there.
      const silent = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(cost(silent));
      await pool.query(
        `UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1`,
        [silent]
      );
      const asked = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(asked, {
          requests: {
            ...cost(asked).requests,
            raiderIoHistoric: 17,
            raiderIoRankings: 6,
            blizzardAchievements: 1
          }
        })
      );

      const recorded = await rows();
      expect(recorded.find((row) => row.run_id === silent)).toMatchObject({
        raiderio_historic_requests: 0,
        raiderio_rankings_requests: 0,
        blizzard_achievements_requests: 0
      });
      expect(recorded.find((row) => row.run_id === asked)).toMatchObject({
        raiderio_historic_requests: 17,
        raiderio_rankings_requests: 6,
        blizzard_achievements_requests: 1
      });
    });

    it("records rankings failures by class, and null for a cost that did not count them (#892)", async () => {
      const uncounted = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(cost(uncounted));
      await pool.query(
        `UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1`,
        [uncounted]
      );
      const clean = await reserveRun(rootKey, new Date());
      const none = {
        total: 0,
        notFound: 0,
        http4xx: 0,
        http5xx: 0,
        timeout: 0,
        network: 0,
        schema: 0,
        throttled: 0,
        private: 0,
        thrown: 0
      };
      await repositories.evidence.recordRunCost(
        cost(clean, { raiderIoRankingsFailures: none })
      );
      await pool.query(
        `UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1`,
        [clean]
      );
      const failing = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(
        cost(failing, {
          raiderIoRankingsFailures: {
            ...none,
            total: 4,
            http4xx: 2,
            http5xx: 1,
            thrown: 1
          }
        })
      );

      const recorded = await rows();
      const columns = [
        "raiderio_rankings_failures",
        "raiderio_rankings_failure_not_found",
        "raiderio_rankings_failure_http_4xx",
        "raiderio_rankings_failure_http_5xx",
        "raiderio_rankings_failure_timeout",
        "raiderio_rankings_failure_network",
        "raiderio_rankings_failure_schema",
        "raiderio_rankings_failure_throttled",
        "raiderio_rankings_failure_private",
        "raiderio_rankings_failure_thrown"
      ];
      const pick = (runId: string) => {
        const row = recorded.find((item) => item.run_id === runId)!;
        return Object.fromEntries(columns.map((name) => [name, row[name]]));
      };
      expect(Object.values(pick(uncounted))).toEqual(columns.map(() => null));
      expect(Object.values(pick(clean))).toEqual(columns.map(() => 0));
      expect(pick(failing)).toEqual({
        raiderio_rankings_failures: 4,
        raiderio_rankings_failure_not_found: 0,
        raiderio_rankings_failure_http_4xx: 2,
        raiderio_rankings_failure_http_5xx: 1,
        raiderio_rankings_failure_timeout: 0,
        raiderio_rankings_failure_network: 0,
        raiderio_rankings_failure_schema: 0,
        raiderio_rankings_failure_throttled: 0,
        raiderio_rankings_failure_private: 0,
        raiderio_rankings_failure_thrown: 1
      });
    });

    it("records where the attempt's time went", async () => {
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(runId, {
          timings: {
            durationMs: 41_250,
            queueWaitMs: 7_200,
            slotWaitMs: 0,
            warcraftLogsMs: 38_900,
            warcraftLogsHistoricAliasMs: 1_200,
            ...timedSteps,
            dbMs: 310,
            dbMaxCallName: "evidence.publish"
          }
        })
      );

      const [row] = await rows();
      expect(row).toMatchObject({
        duration_ms: 41_250,
        queue_wait_ms: 7_200,
        // Zero is a measured wait that was nothing, not an unmeasured one.
        slot_wait_ms: 0,
        warcraft_logs_ms: 38_900,
        warcraft_logs_historic_alias_ms: 1_200,
        ...stepColumns,
        db_ms: 310,
        db_max_call_name: "evidence.publish"
      });
    });

    it("keeps an unmeasured timing null rather than zero", async () => {
      // A job enqueued without a timestamp, or a bucket the attempt never
      // entered, was not measured. Averaging it in as zero would make runs
      // look faster than any of them were.
      const unmeasured = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(cost(unmeasured));
      await pool.query(
        `UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1`,
        [unmeasured]
      );
      const partial = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(
        cost(partial, {
          timings: {
            ...untimedSteps,
            durationMs: 900,
            queueWaitMs: null,
            slotWaitMs: null,
            warcraftLogsMs: null,
            warcraftLogsHistoricAliasMs: null,
            dbMs: 12,
            dbMaxCallName: null
          }
        })
      );

      const recorded = await rows();
      expect(recorded.find((row) => row.run_id === unmeasured)).toMatchObject({
        ...unmeasuredStepColumns,
        duration_ms: null,
        queue_wait_ms: null,
        slot_wait_ms: null,
        warcraft_logs_ms: null,
        warcraft_logs_historic_alias_ms: null,
        db_ms: null,
        db_max_call_name: null
      });
      expect(recorded.find((row) => row.run_id === partial)).toMatchObject({
        ...unmeasuredStepColumns,
        duration_ms: 900,
        queue_wait_ms: null,
        slot_wait_ms: null,
        warcraft_logs_ms: null,
        db_ms: 12,
        db_max_call_name: null
      });
    });

    it("keeps a recovery step that did not run null rather than zero", async () => {
      // Raider.IO not asked is not Raider.IO asked and answering with nothing
      // to search, and no attendance search is not one that recovered
      // nothing. Averaging the two together would misstate recovery's yield.
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(runId, {
          recovery: {
            raiderIoOutcome: null,
            raiderIoMs: null,
            verifiedKillsSearched: null,
            verifiedKillsSkippedEmpty: null,
            recoveredKills: null
          }
        })
      );

      const [row] = await rows();
      expect(row?.raiderio_historic_outcome).toBeNull();
      expect(row?.raiderio_historic_ms).toBeNull();
      expect(row?.verified_kills_searched).toBeNull();
      expect(row?.attendance_recovered_kills).toBeNull();
    });

    it("keeps an unmeasured spend null rather than zero", async () => {
      // The distinction the whole table rests on: null is `unavailable` -- the
      // allowance could not be read -- and a zero is a run that genuinely
      // spent nothing. A query that averaged the two together would report a
      // cost no run ever had.
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(runId, {
          outcome: "unexpected_error",
          pointsSpent: null,
          pointsLimitPerHour: null,
          pointsRemainingBefore: null,
          pointsRemainingAfter: null
        })
      );

      const [row] = await rows();
      expect(row?.points_spent).toBeNull();
      expect(row?.points_remaining_before).toBeNull();
      expect(row?.points_remaining_after).toBeNull();
    });

    it("records a spend of zero as zero", async () => {
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(runId, { pointsSpent: 0, pointsRemainingAfter: 17_000 })
      );

      const [row] = await rows();
      expect(row?.points_spent).toBe(0);
    });

    it("keeps one row per attempt, because a retry pays for its own scan", async () => {
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(runId, { attempt: 1, pointsSpent: 2_523.24 })
      );
      await repositories.evidence.recordRunCost(
        cost(runId, { attempt: 2, pointsSpent: 1_180.95 })
      );

      expect((await rows()).map((row) => row.points_spent)).toEqual([
        2_523.24, 1_180.95
      ]);
    });

    it("refreshes an attempt re-entered after a crash rather than failing", async () => {
      const runId = await reserveRun(rootKey, new Date());

      await repositories.evidence.recordRunCost(
        cost(runId, { outcome: "unknown", pointsSpent: 100 })
      );
      await repositories.evidence.recordRunCost(
        cost(runId, { outcome: "published", pointsSpent: 950.5 })
      );

      expect(await rows()).toEqual([
        expect.objectContaining({ outcome: "published", points_spent: 950.5 })
      ]);
    });

    it("rejects an attempt number no run could have", async () => {
      const runId = await reserveRun(rootKey, new Date());

      await expect(
        repositories.evidence.recordRunCost(cost(runId, { attempt: 0 }))
      ).rejects.toThrow(RangeError);
    });

    it("rejects a credentials value outside the two the budget branches on", async () => {
      // The column is the scan share's input, not free text: `evidenceRunBudget`
      // branches on exactly these two, and anything narrower would put a
      // visitor identifier in a table whose stated property is that it holds
      // none.
      const runId = await reserveRun(rootKey, new Date());

      await expect(
        repositories.evidence.recordRunCost(
          cost(runId, {
            credentials: "someone" as EvidenceRunCost["credentials"]
          })
        )
      ).rejects.toThrow();
    });

    describe("why an attempt fell short (#891)", () => {
      it("stores every Raider.IO code and query class, and null for neither", async () => {
        // Break caught: a value the types allow and the CHECK does not would
        // lose the attempt's whole cost row, since that write is best effort.
        const runId = await reserveRun(rootKey, new Date());
        const reasons = [
          ...EVIDENCE_RAIDERIO_LIMITATION_CODES.map((code) => ({
            raiderIoLimitationCode: code,
            limitationQuery: null
          })),
          ...EVIDENCE_LIMITATION_QUERIES.map((query) => ({
            raiderIoLimitationCode: null,
            limitationQuery: query
          })),
          { raiderIoLimitationCode: null, limitationQuery: null }
        ];
        for (const [index, reason] of reasons.entries())
          await repositories.evidence.recordRunCost(
            cost(runId, { attempt: index + 1, ...reason })
          );

        const stored = await pool.query(
          `SELECT raiderio_limitation_code AS "raiderIoLimitationCode",
                  limitation_query AS "limitationQuery"
             FROM character_evidence_run_costs ORDER BY attempt`
        );
        expect(stored.rows).toEqual(reasons);
      });

      it.each([
        [
          "raiderIoLimitationCode",
          "character_evidence_run_costs_raiderio_limitation_check"
        ],
        [
          "limitationQuery",
          "character_evidence_run_costs_limitation_query_check"
        ]
      ])("refuses a %s outside its closed set", async (field, constraint) => {
        const runId = await reserveRun(rootKey, new Date());
        await expect(
          repositories.evidence.recordRunCost({
            ...cost(runId),
            [field]: "https://raider.io/api/v1/characters/profile"
          })
        ).rejects.toThrow(constraint);
        expect(await rows()).toEqual([]);
      });

      it("replaces the opening row's unknowns, and a re-entered attempt's reasons", async () => {
        const runId = await reserveRun(rootKey, new Date());
        await repositories.evidence.openRunCost(opening(runId));
        await repositories.evidence.recordRunCost(
          cost(runId, {
            outcome: "partial",
            raiderIoLimitationCode: "request_cap",
            limitationQuery: "fight_parses"
          })
        );
        expect(await rows()).toEqual([
          expect.objectContaining({
            outcome: "partial",
            raiderio_limitation_code: "request_cap",
            limitation_query: "fight_parses"
          })
        ]);

        await repositories.evidence.recordRunCost(
          cost(runId, { outcome: "complete" })
        );
        expect(await rows()).toEqual([
          expect.objectContaining({
            outcome: "complete",
            raiderio_limitation_code: null,
            limitation_query: null
          })
        ]);
      });
    });

    it("goes when the run it measures goes", async () => {
      const runId = await reserveRun(rootKey, new Date());
      await repositories.evidence.recordRunCost(cost(runId));

      await pool.query(`DELETE FROM character_evidence_runs WHERE id = $1`, [
        runId
      ]);

      expect(await rows()).toEqual([]);
    });

    it("drops rows older than the retention cutoff and keeps the rest", async () => {
      const oldRun = await reserveRun(rootKey, new Date());
      const freshRun = await reserveRun(altKey, new Date());
      // With timings, so the sweep is seen to take them too (#502).
      await repositories.evidence.recordRunCost(
        cost(oldRun, {
          timings: {
            ...untimedSteps,
            durationMs: 1_000,
            queueWaitMs: 50,
            slotWaitMs: 50,
            warcraftLogsMs: 800,
            warcraftLogsHistoricAliasMs: null,
            dbMs: 40,
            dbMaxCallName: "evidence.publish"
          }
        })
      );
      await repositories.evidence.recordRunCost(cost(freshRun));
      await pool.query(
        `UPDATE character_evidence_run_costs SET recorded_at = $2
         WHERE run_id = $1`,
        [oldRun, new Date(Date.now() - 30 * 24 * 60 * 60_000)]
      );

      const removed = await repositories.evidence.clearExpiredRunCosts(
        new Date(Date.now() - 28 * 24 * 60 * 60_000)
      );

      expect(removed).toBe(1);
      expect((await rows()).map((row) => row.run_id)).toEqual([freshRun]);
    });

    describe("the documented queries", () => {
      // Run verbatim from `docs/operations/evidence-run-cost.md`. Doc drift is
      // what this repository keeps paying for -- a number set once, in one
      // file, with nothing forcing the second look -- so the document either
      // still describes these columns or the integration suite is red.
      const documented = readFileSync(
        new URL("../../docs/operations/evidence-run-cost.md", import.meta.url),
        "utf8"
      );
      const queries = [...documented.matchAll(SQL_BLOCK)].map(
        (match) => match[1] as string
      );

      it("finds exactly the seventeen queries the document describes", () => {
        expect(queries).toHaveLength(17);
      });

      it("tells a fallback to the service allowance from a visitor's own spend (#856)", async () => {
        const keyed = async (key: CharacterKey) => {
          const { run } = await repositories.evidence.reserve({
            origin: "dossier_read",
            key,
            freshnessCutoff: new Date(0),
            at: new Date(),
            credentials: {
              wclClientIdEncrypted: "encrypted-id",
              wclClientSecretEncrypted: "encrypted-secret"
            }
          });
          return run.id;
        };
        const normal = await keyed(rootKey);
        const stripped = await keyed(altKey);
        await repositories.evidence.openRunCost(
          opening(stripped, { credentials: "service_fallback" })
        );
        await repositories.evidence.recordRunCost(
          cost(normal, { credentials: "visitor", pointsSpent: 40 })
        );
        await repositories.evidence.recordRunCost(
          cost(stripped, { credentials: "service_fallback", pointsSpent: 12.5 })
        );

        const result = await pool.query(queries[15] as string);
        expect(result.rows).toEqual([
          {
            reserved_with_visitor_key: true,
            attempts: "2",
            on_their_key: "1",
            fell_back: "1",
            marked_own: "0",
            service_points_spent: "12.50"
          }
        ]);
      });

      it("lists what holds each character's scan floor (#847)", async () => {
        const at = new Date("2026-08-20T12:00:00.000Z");
        const publish = async (
          key: typeof rootKey | typeof altKey,
          completedAt: Date,
          kills: ReturnType<typeof mythicKill>[],
          wipes: ReturnType<typeof mythicWipe>[],
          markedRaidIds: string[]
        ) => {
          const runId = await reserveRun(key, completedAt);
          await repositories.evidence.publish(runId, {
            state: "complete",
            limitationCode: null,
            parseLimitationCode: null,
            kills,
            wipes,
            tierBests: [],
            completedAt
          });
          await repositories.evidence.markTerminalTiers(
            key,
            markedRaidIds.map((raidId) => ({
              raidId,
              domain: "kills" as const
            })),
            completedAt
          );
        };
        const marked = mythicKill({
          raidId: "40",
          raidName: "Marked Raid",
          killedAt: "2026-01-01T20:00:00.000Z"
        });
        const wipe = mythicWipe({
          raidId: "41",
          raidName: "Wipes Only",
          bossName: "Floor Boss",
          attemptedAt: "2026-02-01T20:00:00.000Z"
        });
        const newer = mythicKill({
          raidId: "42",
          fightUrl: "https://www.warcraftlogs.com/reports/example#fight=2"
        });
        // Older than everything marked or held, but only in a superseded run.
        await publish(
          rootKey,
          new Date(at.getTime() - 60_000),
          [
            mythicKill({
              raidId: "39",
              raidName: "Superseded",
              killedAt: "2025-01-01T20:00:00.000Z"
            })
          ],
          [],
          []
        );
        await publish(rootKey, at, [marked, newer], [wipe], ["40"]);
        // No mark, so no floor for anything to hold.
        await publish(altKey, at, [newer], [], []);

        const result = await pool.query(queries[14] as string);

        expect(result.rows).toEqual([
          {
            raid_id: "41",
            raid_name: "Wipes Only",
            has_kill: false,
            characters: "1",
            oldest: new Date("2026-02-01T20:00:00.000Z"),
            bosses: ["Floor Boss"]
          }
        ]);
      });

      it("compares fight-parse wall time before and after the overlap (#850)", async () => {
        const hoursAgo = (hours: number) =>
          new Date(Date.now() - hours * 60 * 60_000);
        const seed = async (
          key: typeof rootKey | typeof altKey,
          completedAt: Date,
          wallSeconds: number,
          seen: readonly string[],
          pointsSpent: number | null
        ) => {
          const runId = await reserveRun(key, new Date());
          await repositories.evidence.recordRunCost(
            cost(runId, {
              pointsSpent,
              requests: { ...cost(runId).requests, fightParses: 20 }
            })
          );
          await pool.query(
            `INSERT INTO character_evidence_run_phases
               (run_id, phase_id, ordinal, state, started_at, completed_at)
             VALUES ($1, 'warcraft_logs_fight_parses', 0, 'completed', $2, $3)`,
            [
              runId,
              new Date(completedAt.getTime() - wallSeconds * 1_000),
              completedAt
            ]
          );
          await pool.query(
            `UPDATE character_evidence_runs
                SET status = 'partial', completed_at = $2,
                    parse_limitation_code = 'parse_request_cap',
                    parse_limitation_codes_seen = $3
              WHERE id = $1`,
            [runId, completedAt, seen]
          );
          return runId;
        };
        await seed(rootKey, hoursAgo(48), 20, ["parse_request_cap"], 300);
        await seed(altKey, hoursAgo(2), 5, ["parse_rate_limited"], null);
        // A retried run's phase spans both attempts, so it is left out.
        const retried = await seed(rootKey, hoursAgo(1), 900, [], 300);
        await repositories.evidence.recordRunCost(
          cost(retried, { attempt: 2 })
        );

        // The document's deploy time is the reader's to set.
        const query = (queries[2] as string).replace(
          /timestamptz '[^']+'/,
          "now() - interval '1 day'"
        );
        const result = await pool.query(query);

        expect(result.rows).toEqual([
          {
            after_850: false,
            size: "12+",
            runs: "1",
            mean_requests: "20.0",
            wall_p50_s: "20.0",
            wall_p95_s: "20.0",
            wall_s_a_request: "1.00",
            points_measured: "1",
            mean_points: "300.0",
            throttled_pct: "0.0"
          },
          {
            after_850: true,
            size: "12+",
            runs: "1",
            mean_requests: "20.0",
            wall_p50_s: "5.0",
            wall_p95_s: "5.0",
            wall_s_a_request: "0.25",
            // Unmeasured points are unknown, never a zero.
            points_measured: "0",
            mean_points: null,
            throttled_pct: "100.0"
          }
        ]);
      });

      it("compares history page wall time before and after the overlap (#849)", async () => {
        const hoursAgo = (hours: number) =>
          new Date(Date.now() - hours * 60 * 60_000);
        const seed = async (
          key: typeof rootKey | typeof altKey,
          completedAt: Date,
          historySeconds: number,
          reportHydration = 0
        ) => {
          const runId = await reserveRun(key, new Date());
          await repositories.evidence.recordRunCost(
            cost(runId, {
              pointsSpent: 80,
              requests: {
                ...cost(runId).requests,
                historyScan: 5,
                historyActors: 4,
                guildAttendance: 0,
                guildReports: 0,
                reportHydration
              }
            })
          );
          const startedAt = new Date(
            completedAt.getTime() - historySeconds * 1_000
          );
          await pool.query(
            `INSERT INTO character_evidence_run_phases
               (run_id, phase_id, ordinal, state, started_at, completed_at)
             VALUES ($1, 'warcraft_logs_history', 0, 'completed', $2, $3)`,
            [runId, startedAt, completedAt]
          );
          await pool.query(
            `UPDATE character_evidence_runs
                SET status = 'complete', started_at = $2, completed_at = $3
              WHERE id = $1`,
            [runId, new Date(startedAt.getTime() - 10_000), completedAt]
          );
        };
        await seed(rootKey, hoursAgo(48), 20);
        await seed(altKey, hoursAgo(2), 15);
        // Recovery shares the phase, so a run that did any is left out.
        await seed(rootKey, hoursAgo(1), 900, 3);

        // The document's deploy time is the reader's to set.
        const query = (queries[16] as string).replace(
          /timestamptz '[^']+'/,
          "now() - interval '1 day'"
        );
        const row = {
          pages: 5,
          runs: "1",
          mean_actor_requests: "4.0",
          mean_points: "80.0",
          throttled_pct: "0.0"
        };
        expect((await pool.query(query)).rows).toEqual([
          {
            ...row,
            after_849: false,
            history_s_a_page: "4.00",
            history_p50_s: "20.0",
            run_p50_s: "30.0",
            run_p95_s: "30.0"
          },
          {
            ...row,
            after_849: true,
            history_s_a_page: "3.00",
            history_p50_s: "15.0",
            run_p50_s: "25.0",
            run_p95_s: "25.0"
          }
        ]);
      });

      it("says why each partial run was partial, old rows included (#891)", async () => {
        const settled = async (
          published: Partial<
            Parameters<typeof repositories.evidence.publish>[1]
          >,
          recorded: Partial<EvidenceRunCost>
        ) => {
          const runId = await reserveRun(rootKey, new Date());
          await repositories.evidence.claim(runId, 1);
          await repositories.evidence.publish(runId, {
            state: "partial",
            limitationCode: null,
            parseLimitationCode: null,
            kills: [],
            wipes: [],
            tierBests: [],
            completedAt: new Date(),
            ...published
          });
          await repositories.evidence.recordRunCost(
            cost(runId, { outcome: "partial", ...recorded })
          );
        };
        const firstKills = {
          kills: [],
          askedRaidSlugs: [],
          limitationCode: "request_cap" as const
        };
        await settled(
          { raiderIoFirstKills: firstKills },
          { raiderIoLimitationCode: "request_cap" }
        );
        // Recorded before the column existed: the reason is only on the run.
        await settled({ raiderIoFirstKills: firstKills }, {});
        await settled(
          { limitationCode: "schema_drift" },
          {
            outcome: "republished",
            limitationCode: "schema_drift",
            limitationQuery: "history_scan"
          }
        );
        await settled({ scanSkipped: true }, {});
        await settled({ state: "complete" }, { outcome: "complete" });
        await settled({ state: "complete" }, { outcome: "republished" });

        const result = await pool.query(queries[13] as string);

        const none = {
          limitation_code: null,
          limitation_query: null,
          parse_limitation_code: null,
          raiderio_limitation_code: null,
          scan_skipped: false,
          attempts: "1",
          raiderio_only_on_run: "0",
          newest: expect.any(Date)
        };
        expect(result.rows).toHaveLength(3);
        expect(result.rows).toEqual(
          expect.arrayContaining([
            {
              ...none,
              raiderio_limitation_code: "request_cap",
              attempts: "2",
              raiderio_only_on_run: "1"
            },
            {
              ...none,
              limitation_code: "schema_drift",
              limitation_query: "history_scan"
            },
            { ...none, scan_skipped: true }
          ])
        );
      });

      it("breaks down rankings failures by class, leaving out uncounted rows (#892)", async () => {
        const uncounted = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(cost(uncounted));
        await pool.query(
          `UPDATE character_evidence_runs SET status = 'failed' WHERE id = $1`,
          [uncounted]
        );
        const counted = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(counted, {
            requests: { ...cost(counted).requests, raiderIoRankings: 6 },
            raiderIoRankingsFailures: {
              total: 3,
              notFound: 1,
              http4xx: 0,
              http5xx: 1,
              timeout: 0,
              network: 0,
              schema: 0,
              throttled: 0,
              private: 0,
              thrown: 1
            }
          })
        );

        const result = await pool.query(queries[6] as string);

        expect(result.rows).toEqual([
          {
            attempts: "1",
            requests: "6",
            failures: "3",
            not_found: "1",
            private: "0",
            schema: "0",
            throttled: "0",
            http_4xx: "0",
            http_5xx: "1",
            timeout: "0",
            network: "0",
            thrown: "1"
          }
        ]);
      });

      describe("with a cancelled attempt between two finished ones (#890)", () => {
        const minutesAgo = (minutes: number) =>
          new Date(Date.now() - minutes * 60_000);
        const at = (runId: string, attempt: number, when: Date) =>
          pool.query(
            `UPDATE character_evidence_run_costs SET recorded_at = $3
              WHERE run_id = $1 AND attempt = $2`,
            [runId, attempt, when]
          );

        /** The deploy: 400 points spent by an attempt nothing measured. */
        async function seed(
          cancelled: Partial<EvidenceRunCostOpening> = {}
        ): Promise<string> {
          const timings = {
            ...untimedSteps,
            durationMs: 60_000,
            queueWaitMs: null,
            slotWaitMs: null,
            warcraftLogsMs: null,
            warcraftLogsHistoricAliasMs: null,
            dbMs: null,
            dbMaxCallName: null
          };
          const first = await reserveRun(altKey, new Date());
          await repositories.evidence.recordRunCost(
            cost(first, {
              pointsSpent: 1_000,
              pointsRemainingBefore: 17_000,
              pointsRemainingAfter: 16_000,
              timings
            })
          );
          await at(first, 1, minutesAgo(30));
          const second = await reserveRun(rootKey, new Date());
          await repositories.evidence.claim(second, 1);
          await repositories.evidence.openRunCost(
            opening(second, { pointsRemainingBefore: 15_999, ...cancelled })
          );
          await at(second, 1, minutesAgo(25));
          await repositories.evidence.claim(second, 2);
          await repositories.evidence.closeCancelledRunCosts();
          await repositories.evidence.recordRunCost(
            cost(second, {
              attempt: 2,
              pointsSpent: 1_000,
              pointsRemainingBefore: 15_599,
              pointsRemainingAfter: 14_599,
              timings
            })
          );
          await at(second, 2, minutesAgo(10));
          return second;
        }

        it("names it in the handover whose gap it explains", async () => {
          await seed();
          const result = await pool.query<{
            unaccounted_spend: string | null;
            cancelled_between: string | null;
          }>(queries[1] as string);
          expect(
            result.rows.map((row) => [
              row.unaccounted_spend,
              row.cancelled_between
            ])
          ).toEqual([
            [null, null],
            ["400.00", "1"]
          ]);
        });

        it("bounds its spend from the next opening reading", async () => {
          const runId = await seed();
          const result = await pool.query(queries[12] as string);
          expect(result.rows).toEqual([
            expect.objectContaining({
              run_id: runId,
              attempt: 1,
              spent_upper_bound: "400.00"
            })
          ]);
        });

        it("leaves its spend unknown across the hourly reset", async () => {
          await seed({ pointsResetInSecondsBefore: 600 });
          const result = await pool.query(queries[12] as string);
          expect(result.rows).toEqual([
            expect.objectContaining({ spent_upper_bound: null })
          ]);
        });

        it("counts it as unmeasured spend, and a running attempt nowhere", async () => {
          const runId = await seed();
          await repositories.evidence.claim(runId, 3);
          await repositories.evidence.openRunCost(
            opening(runId, { attempt: 3 })
          );

          const spend = await pool.query(queries[0] as string);
          expect(spend.rows).toEqual([
            expect.objectContaining({
              attempts: "3",
              measured: "2",
              p50: "1000.00",
              max_spent: "1000.00",
              reset_crossed: "0"
            })
          ]);
          // Recovery and the other providers: unknown is not "never asked".
          for (const index of [3, 5]) {
            const result = await pool.query<{ attempts: string }>(
              queries[index] as string
            );
            expect(result.rows.map((row) => row.attempts)).toEqual(["2"]);
          }
          const timing = await pool.query(queries[7] as string);
          expect(timing.rows).toEqual([
            expect.objectContaining({ attempts: "3" })
          ]);
          const origins = await pool.query<{
            attempts: string;
            unmeasured: string;
          }>(queries[10] as string);
          expect(
            origins.rows.reduce((sum, row) => sum + Number(row.attempts), 0)
          ).toBe(3);
          expect(
            origins.rows.reduce((sum, row) => sum + Number(row.unmeasured), 0)
          ).toBe(1);
        });
      });

      it("says which searches the queue is working for", async () => {
        const at = new Date();
        for (const [key, root] of [
          [rootKey, rootKey],
          [altKey, rootKey]
        ] as const) {
          await repositories.evidence.reserve({
            origin: "dossier_read",
            key,
            root,
            freshnessCutoff: at,
            at
          });
        }

        const result = await pool.query(queries[11] as string);

        // The alt's run is counted under the search that queued it.
        expect(result.rows).toEqual([
          {
            root_region: rootKey.region,
            root_realm_slug: rootKey.realm,
            root_normalized_name: rootKey.name,
            runs: "2"
          }
        ]);
      });

      it("says why the queue is long from the runs alone", async () => {
        await reserveRun(rootKey, new Date());
        await reserveRun(altKey, new Date());

        const result = await pool.query(queries[9] as string);

        expect(result.rows).toEqual([{ origin: "dossier_read", runs: "2" }]);
      });

      it("reports what each origin spent, apart from spend nothing read", async () => {
        const measured = await reserveRun(rootKey, new Date());
        const unmeasured = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(measured, { origin: "refresh" })
        );
        await repositories.evidence.recordRunCost(
          cost(unmeasured, { origin: "refresh", pointsSpent: null })
        );

        const result = await pool.query(queries[10] as string);

        expect(result.rows).toEqual([
          {
            origin: "refresh",
            attempts: "2",
            // The unread allowance is unknown spend, never a zero.
            points_spent: "760.3",
            unmeasured: "1"
          }
        ]);
      });

      it("reports where a run's time goes, apart from rows nothing timed", async () => {
        const untimed = await reserveRun(rootKey, new Date());
        const quick = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(cost(untimed));
        await repositories.evidence.recordRunCost(
          cost(quick, {
            timings: {
              ...untimedSteps,
              durationMs: 2_000,
              queueWaitMs: 1_800_100,
              slotWaitMs: 100,
              warcraftLogsMs: 1_500,
              warcraftLogsHistoricAliasMs: null,
              dbMs: 60,
              dbMaxCallName: "evidence.publish"
            }
          })
        );

        const result = await pool.query(queries[7] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            mode: "full",
            attempts: "2",
            measured: "1",
            // Over the timed row alone: the untimed one is not a zero.
            duration_p50_ms: "2000",
            duration_p95_ms: "2000",
            duration_max_ms: 2_000,
            queue_wait_p95_ms: "1800100",
            slot_wait_measured: "1",
            slot_wait_p50_ms: "100",
            slot_wait_p95_ms: "100",
            mean_warcraft_logs_ms: "1500",
            mean_db_ms: "60"
          })
        ]);
      });

      it("splits a run's time between its steps, from the rows that timed them", async () => {
        const timings = {
          ...untimedSteps,
          queueWaitMs: null,
          slotWaitMs: null,
          warcraftLogsHistoricAliasMs: null,
          dbMaxCallName: "evidence.publish"
        };
        const before = await reserveRun(rootKey, new Date());
        const first = await reserveRun(altKey, new Date());
        // Recorded before #887: a duration, but no step to take from it.
        await repositories.evidence.recordRunCost(
          cost(before, {
            timings: {
              ...timings,
              durationMs: 90_000,
              warcraftLogsMs: 1_000,
              dbMs: 60
            }
          })
        );
        await repositories.evidence.recordRunCost(
          cost(first, {
            recovery: { ...cost(first).recovery, raiderIoMs: 1_000 },
            timings: {
              ...timings,
              durationMs: 10_000,
              warcraftLogsMs: 5_000,
              warcraftLogsAllowanceMs: 200,
              raiderIoRankingsMs: 600,
              raiderIoLoggedEncountersMs: 400,
              blizzardMs: 300,
              publishMs: 700,
              dbMs: 1_500,
              dbMaxCallMs: 650
            }
          })
        );
        // Overlapping steps can add up to more than the attempt: the
        // remainder is shown below zero, not raised to it.
        await repositories.evidence.recordRunCost(
          cost(first, {
            attempt: 2,
            recovery: { ...cost(first).recovery, raiderIoMs: null },
            timings: {
              ...timings,
              durationMs: 1_000,
              warcraftLogsMs: 6_000,
              dbMs: 100,
              dbMaxCallMs: 50
            }
          })
        );

        const result = await pool.query(queries[8] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            mode: "full",
            attempts: "2",
            mean_duration_ms: "5500",
            mean_warcraft_logs_ms: "5500",
            mean_allowance_ms: "100",
            mean_raiderio_ms: "1000",
            mean_blizzard_ms: "150",
            // (10,000 - 7,500) and (1,000 - 6,000).
            mean_other_ms: "-1250",
            mean_db_ms: "800",
            mean_publish_ms: "350"
          })
        ]);
      });

      it("reports what Raider.IO and Blizzard cost, apart from rows nothing counted", async () => {
        const uncounted = await reserveRun(rootKey, new Date());
        const counted = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(cost(uncounted));
        // What a row recorded before #298 looks like: nothing counted either
        // provider, which is not a run that asked neither.
        await pool.query(
          `UPDATE character_evidence_run_costs
           SET raiderio_historic_requests = NULL,
               raiderio_rankings_requests = NULL,
               blizzard_achievements_requests = NULL
           WHERE run_id = $1`,
          [uncounted]
        );
        await repositories.evidence.recordRunCost(
          cost(counted, {
            requests: {
              ...cost(counted).requests,
              raiderIoHistoric: 17,
              raiderIoRankings: 6,
              blizzardAchievements: 1
            }
          })
        );

        const result = await pool.query(queries[5] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            mode: "full",
            attempts: "2",
            counted: "1",
            mean_raiderio_historic: "17.0",
            max_raiderio_historic: 17,
            mean_raiderio_rankings: "6.0",
            max_raiderio_rankings: 6,
            mean_blizzard: "1.0",
            max_blizzard: 1,
            // 12 + 9 + 5 + 4 + 2 + 3 + 24 + 1, over the counted row alone.
            mean_warcraft_logs: "60.0"
          })
        ]);
      });

      it("reports what tier searches spent and found, apart from other runs", async () => {
        const ordinary = await reserveRun(rootKey, new Date());
        const searched = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(cost(ordinary));
        await repositories.evidence.recordRunCost(
          cost(searched, {
            mode: "tier_search",
            tierSearch: {
              raidId: "1180",
              outcome: "complete",
              requests: 20,
              guilds: 2,
              reportsHydrated: 11,
              recoveredKills: 1,
              recoveredWipes: 4
            }
          })
        );

        const result = await pool.query(queries[4] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            tier_search_outcome: "complete",
            searches: "1",
            requests: "20",
            guilds: "2",
            reports_hydrated: "11",
            kills_recovered: "1",
            wipes_recovered: "4",
            measured: "1"
          })
        ]);
      });

      it("reports recovery's yield without counting an unasked run as zero", async () => {
        // Three attempts, one of each state: Raider.IO answered and a search
        // recovered a kill; Raider.IO refused; Raider.IO was never asked.
        const found = await reserveRun(rootKey, new Date());
        const refused = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(cost(found));
        await repositories.evidence.recordRunCost(
          cost(found, {
            attempt: 2,
            requests: {
              historyScan: 12,
              guildAttendance: 0,
              reportHydration: 0,
              zoneRankings: 3,
              fightParses: 24,
              rankingIdentities: 1
            },
            recovery: {
              raiderIoOutcome: null,
              raiderIoMs: null,
              verifiedKillsSearched: null,
              verifiedKillsSkippedEmpty: null,
              recoveredKills: null
            }
          })
        );
        await repositories.evidence.recordRunCost(
          cost(refused, {
            recovery: {
              raiderIoOutcome: "private",
              raiderIoMs: 120,
              verifiedKillsSearched: 0,
              verifiedKillsSkippedEmpty: 0,
              recoveredKills: null
            }
          })
        );

        const result = await pool.query(queries[3] as string);
        const byOutcome = Object.fromEntries(
          result.rows.map((row) => [String(row.raiderio_historic_outcome), row])
        );

        expect(byOutcome.evidence).toMatchObject({
          attempts: "1",
          asked: "1",
          kills_searched: "3",
          kills_skipped_empty: "1",
          searches: "1",
          kills_recovered: "1",
          guild_report_pages: "5",
          attendance_pages: "4",
          reports_hydrated: "2"
        });
        expect(byOutcome.private).toMatchObject({
          attempts: "1",
          asked: "1",
          kills_searched: "0",
          searches: "0"
        });
        // Never asked: counted as an attempt, and nothing else.
        expect(byOutcome.null).toMatchObject({
          attempts: "1",
          asked: "0",
          searches: "0",
          raiderio_p50_ms: null
        });
      });

      it("returns the spend distribution grouped by the caps in force", async () => {
        const cheap = await reserveRun(rootKey, new Date());
        const dear = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(cheap, {
            pointsSpent: 700,
            pointsRemainingBefore: 17_000,
            pointsRemainingAfter: 16_300,
            parseRequestCapUsed: 24
          })
        );
        await repositories.evidence.recordRunCost(
          cost(cheap, {
            attempt: 2,
            pointsSpent: 900,
            pointsRemainingBefore: 16_300,
            pointsRemainingAfter: 15_400,
            parseRequestCapUsed: 24
          })
        );
        await repositories.evidence.recordRunCost(
          cost(dear, {
            pointsSpent: 2_400,
            pointsRemainingBefore: 15_400,
            pointsRemainingAfter: 13_000,
            parseRequestCapUsed: 48
          })
        );

        const result = await pool.query(queries[0] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            credentials: "own",
            request_cap_used: 300,
            parse_request_cap_used: 24,
            attempts: "2",
            measured: "2",
            p50: "800.00",
            max_spent: "900.00",
            window_moved: "0"
          }),
          expect.objectContaining({
            parse_request_cap_used: 48,
            attempts: "1",
            measured: "1",
            max_spent: "2400.00"
          })
        ]);
      });

      it("counts an unmeasured attempt without letting it reach the percentiles", async () => {
        const runId = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(runId, {
            pointsSpent: 800,
            pointsRemainingBefore: 17_000,
            pointsRemainingAfter: 16_200
          })
        );
        await repositories.evidence.recordRunCost(
          cost(runId, {
            attempt: 2,
            pointsSpent: null,
            pointsLimitPerHour: null,
            pointsRemainingBefore: null,
            pointsRemainingAfter: null
          })
        );

        const result = await pool.query(queries[0] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            attempts: "2",
            measured: "1",
            p50: "800.00"
          })
        ]);
      });

      it("flags a row whose limit changed under it", async () => {
        // `points_spent` is the delta of the same counter the remaining
        // readings are derived from, so the two agree by construction -- until
        // the reported limit changes between them. 18,000 to 3,600 with 1,000
        // spent before and 1,500 after leaves 17,000 and 2,100 remaining.
        const runId = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(runId, {
            pointsSpent: 500,
            pointsLimitPerHour: 3_600,
            pointsRemainingBefore: 17_000,
            pointsRemainingAfter: 2_100
          })
        );

        const result = await pool.query(queries[0] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            attempts: "1",
            window_moved: "1",
            reset_crossed: "0",
            reset_unchecked: "0"
          })
        ]);
      });

      it("counts an attempt that crossed the reset apart from one never read", async () => {
        // Break caught (#888): a delta across the reset reads as negative or
        // understated spend, and the old residual cannot see it -- 0 of 976
        // rows on prod, against seven negative ones. Since #888 such a row has
        // both readings and the countdown, and no spend.
        const runId = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(runId, {
            pointsSpent: null,
            pointsRemainingBefore: 3_000,
            pointsRemainingAfter: 17_800,
            pointsResetInSecondsBefore: 600
          })
        );
        await repositories.evidence.recordRunCost(
          cost(runId, {
            attempt: 2,
            pointsSpent: null,
            pointsLimitPerHour: null,
            pointsRemainingBefore: null,
            pointsRemainingAfter: null,
            pointsResetInSecondsBefore: null
          })
        );

        const result = await pool.query(queries[0] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            attempts: "2",
            measured: "0",
            window_moved: "0",
            reset_crossed: "1",
            reset_unchecked: "0"
          })
        ]);
        const stored = await pool.query<{
          points_spent: number | null;
          points_reset_in_seconds_before: number | null;
        }>(
          `SELECT points_spent, points_reset_in_seconds_before
             FROM character_evidence_run_costs
            WHERE run_id = $1 ORDER BY attempt`,
          [runId]
        );
        expect(stored.rows).toEqual([
          { points_spent: null, points_reset_in_seconds_before: 600 },
          { points_spent: null, points_reset_in_seconds_before: null }
        ]);
      });

      it("flags measured spend that was never checked against the reset", async () => {
        // A row from before #888: its spend may be negative or understated,
        // and nothing in the row says which.
        const runId = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(runId, {
            pointsSpent: -14_800,
            pointsRemainingBefore: 3_000,
            pointsRemainingAfter: 17_800,
            pointsResetInSecondsBefore: null
          })
        );

        const result = await pool.query(queries[0] as string);

        expect(result.rows).toEqual([
          expect.objectContaining({
            attempts: "1",
            measured: "1",
            // The residual is zero across a reset: what #888 found.
            window_moved: "0",
            reset_crossed: "0",
            reset_unchecked: "1"
          })
        ]);
      });

      it("reads a clean serial handover as clean", async () => {
        // Break caught: this query flagged every healthy run. Reading the
        // allowance is itself a metered request, so a clean handover leaves a
        // gap of exactly one point, not zero -- twelve of twelve consecutive
        // handovers in `prod` on 2026-09-19. The original threshold of 0.01
        // called all of them contaminated, which is worse than no check: it
        // invites throwing away the only samples there are.
        const first = await reserveRun(rootKey, new Date());
        const second = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(first, {
            pointsSpent: 1_000,
            pointsRemainingBefore: 17_000,
            pointsRemainingAfter: 16_000
          })
        );
        await repositories.evidence.recordRunCost(
          cost(second, {
            pointsSpent: 1_000,
            // One point below the previous run's closing reading: its own
            // opening allowance check, and nothing else.
            pointsRemainingBefore: 15_999,
            pointsRemainingAfter: 14_999
          })
        );
        await pool.query(
          `UPDATE character_evidence_run_costs SET recorded_at = $2
           WHERE run_id = $1`,
          [first, new Date(Date.now() - 60_000)]
        );

        const result = await pool.query<{
          raw_gap: string | null;
          unaccounted_spend: string | null;
        }>(queries[1] as string);

        expect(result.rows.map((row) => row.raw_gap)).toEqual([null, "1.00"]);
        expect(result.rows.map((row) => row.unaccounted_spend)).toEqual([
          null,
          "0.00"
        ]);
      });

      it("finds spend by something this table never recorded", async () => {
        // The contamination that produced three wrong numbers: a second run
        // against the same hourly counter. It inflates both of a row's own
        // readings equally, so only the gap between consecutive rows shows it.
        const first = await reserveRun(rootKey, new Date());
        const second = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(first, {
            pointsSpent: 1_000,
            pointsRemainingBefore: 17_000,
            pointsRemainingAfter: 16_000
          })
        );
        await repositories.evidence.recordRunCost(
          cost(second, {
            pointsSpent: 1_000,
            // 400 points left the counter between the two runs on top of this
            // run's own allowance check, and nothing here paid for them.
            pointsRemainingBefore: 15_599,
            pointsRemainingAfter: 14_599
          })
        );
        await pool.query(
          `UPDATE character_evidence_run_costs SET recorded_at = $2
           WHERE run_id = $1`,
          [first, new Date(Date.now() - 60_000)]
        );

        const result = await pool.query<{
          raw_gap: string | null;
          unaccounted_spend: string | null;
        }>(queries[1] as string);

        expect(result.rows.map((row) => row.raw_gap)).toEqual([null, "401.00"]);
        expect(result.rows.map((row) => row.unaccounted_spend)).toEqual([
          null,
          "400.00"
        ]);
      });

      it("does not read the hourly reset as unaccounted spend", async () => {
        const first = await reserveRun(rootKey, new Date());
        const second = await reserveRun(altKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(first, {
            pointsSpent: 1_000,
            pointsRemainingBefore: 3_000,
            pointsRemainingAfter: 2_000
          })
        );
        await repositories.evidence.recordRunCost(
          cost(second, {
            pointsSpent: 1_000,
            // The window reset: the allowance refilled between the two runs.
            pointsRemainingBefore: 18_000,
            pointsRemainingAfter: 17_000
          })
        );
        await pool.query(
          `UPDATE character_evidence_run_costs SET recorded_at = $2
           WHERE run_id = $1`,
          [first, new Date(Date.now() - 60_000)]
        );

        const result = await pool.query<{
          unaccounted_spend: string | null;
        }>(queries[1] as string);

        expect(
          result.rows.every((row) => Number(row.unaccounted_spend ?? 0) <= 0.01)
        ).toBe(true);
      });

      it("leaves a visitor's own counter out of the comparison", async () => {
        // A visitor's run draws on their account, not the worker's, so its
        // readings are not comparable to the worker's or to each other's.
        const runId = await reserveRun(rootKey, new Date());
        await repositories.evidence.recordRunCost(
          cost(runId, { credentials: "visitor" })
        );

        const result = await pool.query(queries[1] as string);

        expect(result.rows).toEqual([]);
      });
    });
  });
});
