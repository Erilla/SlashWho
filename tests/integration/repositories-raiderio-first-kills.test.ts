import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { dossierRaiderIoFirstKill } from "../../packages/application/src/raiderio-first-kill-evidence";
import {
  lookupRaidEncounterForEvidence,
  lookupRaidEncounterByRaiderIoSlugs
} from "../../packages/domain/src/raid-catalogue";
import type {
  CharacterRaiderIoFirstKillInput,
  EvidenceReadStepMeasurement,
  EvidenceRunCost,
  RaiderIoLoggedEncounterInput,
  RaiderIoLoggedEncounterMemberInput
} from "../../packages/database/src";
import {
  mythicKill,
  mythicWipe,
  resetRepositoryTables,
  rootKey,
  startRepositoryDatabase
} from "./repository-fixtures";
import {
  hydrateCompletedEvidence,
  loadCompletedEvidenceSelection
} from "../../packages/database/src/evidence/load";
import type { Queryable } from "../../packages/database/src/sql";
import type { TestRepositories } from "./test-repositories";

// Synthetic identities throughout: this repository is public.
const killGuild = {
  name: "Fixture Guild Alfa",
  realm: "twisting-nether",
  region: "eu"
};
const alfa: RaiderIoLoggedEncounterMemberInput = {
  raiderIoCharacterId: 424_242,
  name: "Alfa",
  realm: "draenor",
  region: "eu",
  className: "Demon Hunter",
  specName: "Havoc",
  role: "dps",
  itemLevel: null
};
const bravo: RaiderIoLoggedEncounterMemberInput = {
  raiderIoCharacterId: 424_243,
  name: "Bravo",
  realm: "twisting-nether",
  region: "eu",
  className: "Warrior",
  specName: "Protection",
  role: "tank",
  itemLevel: 292.1
};
const encounter: RaiderIoLoggedEncounterInput = {
  loggedEncounterId: 700_001,
  raidSlug: "tier-mn-1",
  bossSlug: "midnight-falls",
  pulledAt: "2026-07-20T17:17:29.977Z",
  defeatedAt: "2026-07-20T17:25:57.301Z",
  durationMs: 507_324,
  guild: killGuild,
  itemLevel: { average: 290.312, min: 284.938, max: 293.062 },
  deathCount: 2,
  vantusCount: 16,
  shareRaidUntil: null,
  rosterState: "available",
  members: [alfa, bravo]
};

function firstKill(
  overrides: Partial<CharacterRaiderIoFirstKillInput> = {}
): CharacterRaiderIoFirstKillInput {
  return {
    raidSlug: "tier-mn-1",
    bossSlug: "midnight-falls",
    killedAt: "2026-07-20T17:25:57.301Z",
    guild: killGuild,
    loggedEncounterId: 700_001,
    encounterState: "read",
    encounterLimitationCode: null,
    historicWorldRank: null,
    historicRankCheckedAt: "2026-09-28T12:00:00.000Z",
    ...overrides
  };
}

describe("PostgreSQL repositories: Raider.IO first kills", () => {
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

  async function reserve(at: string): Promise<string> {
    const reservation = await repositories.evidence.reserve({
      origin: "dossier_read",
      key: rootKey,
      freshnessCutoff: new Date(at),
      at: new Date(at)
    });
    if (reservation.kind !== "reserved")
      throw new Error("evidence_not_reserved");
    return reservation.run.id;
  }

  const save = (
    answers: Parameters<
      NonNullable<TestRepositories["evidence"]["saveRaiderIoLoggedEncounters"]>
    >[0],
    at: string
  ) =>
    repositories.evidence.saveRaiderIoLoggedEncounters!(answers, new Date(at));
  const stored = (ids: readonly number[]) =>
    repositories.evidence.raiderIoLoggedEncounters!(ids);

  async function publishFirstKill(): Promise<void> {
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    await repositories.evidence.publish(runId, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [],
      wipes: [],
      tierBests: [],
      raiderIoFirstKills: {
        kills: [firstKill()],
        askedRaidSlugs: ["tier-mn-1"],
        limitationCode: null
      },
      completedAt: new Date("2026-09-28T12:05:00.000Z")
    });
  }

  describe("hydrating a publication (#880)", () => {
    const report = (code: string, fight: number) =>
      `https://www.warcraftlogs.com/reports/${code}#fight=${fight}`;
    const kill = (day: string, percentile: number) =>
      mythicKill({
        killedAt: `2026-08-${day}T12:00:00.000Z`,
        fightUrl: report(`kill${day}`, 1),
        performance: {
          spec: { name: "Frost", iconUrl: "https://example.test/frost.jpg" },
          damage: { state: "available", percentile },
          healing: { state: "not_applicable" },
          bossDamage: { state: "unavailable" }
        }
      });
    const wipe = (day: string, fight: number, bossOrder: number) =>
      mythicWipe({
        bossId: String(1_200 + bossOrder),
        bossOrder,
        attemptedAt: `2026-08-${day}T11:0${fight}:00.000Z`,
        fightUrl: report(`wipe${day}`, fight)
      });

    async function publishEvidence(): Promise<void> {
      await save(
        { encounters: [encounter], unavailable: [] },
        "2026-09-28T12:00:00.000Z"
      );
      await repositories.evidence.publish(
        await reserve("2026-09-28T12:00:00.000Z"),
        {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          kills: [kill("06", 0), kill("04", 99.5), kill("05", 42)],
          wipes: [
            wipe("03", 1, 7),
            wipe("02", 1, 6),
            wipe("03", 2, 7),
            wipe("03", 3, 6)
          ],
          tierBests: ["1236", "1234"].map((bossId) => ({
            raidId: "42",
            raidName: "Nerub-ar Palace",
            bossId,
            bossName: `Boss ${bossId}`,
            rankingsUrl: `https://www.warcraftlogs.com/rankings/${bossId}`,
            performance: kill("04", 88).performance
          })),
          raiderIoFirstKills: {
            kills: [firstKill()],
            askedRaidSlugs: ["tier-mn-1"],
            limitationCode: null
          },
          completedAt: new Date("2026-09-28T12:05:00.000Z")
        }
      );
    }

    it("keeps every row, in order, with a measured 0 apart from no value", async () => {
      // Break caught: rows are mapped query by query, so a row dropped,
      // reordered or paired with another query's mapper would show here.
      await publishEvidence();
      const completed = (await repositories.evidence.getCompleted(rootKey))!;

      expect(
        completed.kills.map((row) => [row.fightUrl, row.performance])
      ).toEqual(
        [kill("04", 99.5), kill("05", 42), kill("06", 0)].map((row) => [
          row.fightUrl,
          row.performance
        ])
      );
      expect(
        completed.wipes.map((row) => [row.bossOrder, row.fightUrl])
      ).toEqual([
        [6, report("wipe03", 3)],
        [6, report("wipe02", 1)],
        [7, report("wipe03", 2)],
        [7, report("wipe03", 1)]
      ]);
      expect(completed.tierBests.map((row) => row.bossId)).toEqual([
        "1234",
        "1236"
      ]);
      expect(
        completed.raiderIoFirstKills?.map((row) => row.encounter?.members)
      ).toEqual([[alfa, bravo]]);
    });

    it.each([1, 2, 3])(
      "rejects with query %i's error and asks nothing after it",
      async (failing) => {
        // Break caught: a read that swallowed one table's failure would show
        // a dossier with that evidence silently missing.
        await publishEvidence();
        const selection = (await loadCompletedEvidenceSelection(
          pool,
          rootKey
        ))!;
        let asked = 0;
        const client = {
          query: (...args: unknown[]) => {
            asked += 1;
            return asked === failing
              ? Promise.reject(new Error("query_failed"))
              : (pool.query as (...values: unknown[]) => unknown).call(
                  pool,
                  ...args
                );
          }
        } as unknown as Queryable;
        await expect(
          hydrateCompletedEvidence(client, selection)
        ).rejects.toThrow("query_failed");
        expect(asked).toBe(failing);
      }
    );
  });

  it("keeps the kill as first read, and takes only a later read's roster and privacy", async () => {
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-09-28T12:00:00.000Z"
    );
    await save(
      {
        encounters: [
          {
            ...encounter,
            deathCount: 99,
            defeatedAt: "2026-07-20T18:00:00.000Z",
            shareRaidUntil: "2026-12-01T00:00:00.000Z",
            members: [bravo]
          }
        ],
        unavailable: []
      },
      "2026-10-29T12:00:00.000Z"
    );

    expect(await stored([700_001, 1])).toEqual({
      encounters: [
        {
          ...encounter,
          shareRaidUntil: "2026-12-01T00:00:00.000Z",
          members: [bravo],
          readAt: "2026-10-29T12:00:00.000Z"
        }
      ],
      unavailable: []
    });
  });

  it("stores a kill Raider.IO gives no Vantus data for as null, apart from zero runes", async () => {
    // #747: the answer check required a Vantus count on every read row, so a
    // kill Raider.IO sends `log.vantus: null` for could not be stored at all.
    await save(
      {
        encounters: [
          { ...encounter, vantusCount: null },
          { ...encounter, loggedEncounterId: 700_002, vantusCount: 0 }
        ],
        unavailable: []
      },
      "2026-09-28T12:00:00.000Z"
    );

    const { encounters } = await stored([700_001, 700_002]);
    expect(
      encounters.map((item) => [item.loggedEncounterId, item.vantusCount])
    ).toEqual([
      [700_001, null],
      [700_002, 0]
    ]);
  });

  it("turns a visible roster private when a re-read finds it hidden, and the dossier shows it private", async () => {
    // Break caught (#734 review): a visible roster was never read again and
    // never changed, so a guild that hid its compositions after the kill
    // stayed named on every dossier that shared it.
    await save(
      {
        encounters: [
          { ...encounter, shareRaidUntil: "2026-09-27T00:00:00.000Z" }
        ],
        unavailable: []
      },
      "2026-09-01T12:00:00.000Z"
    );
    await publishFirstKill();
    await save(
      {
        encounters: [
          {
            ...encounter,
            shareRaidUntil: null,
            rosterState: "private",
            members: []
          }
        ],
        unavailable: []
      },
      "2026-09-28T12:00:00.000Z"
    );

    expect(await stored([700_001])).toEqual({
      encounters: [
        {
          ...encounter,
          shareRaidUntil: null,
          rosterState: "private",
          members: [],
          readAt: "2026-09-28T12:00:00.000Z"
        }
      ],
      unavailable: []
    });
    const rows = await pool.query(
      "SELECT count(*)::int AS count FROM raiderio_logged_encounter_members"
    );
    expect(rows.rows[0]).toEqual({ count: 0 });

    const completed = await repositories.evidence.getCompleted(rootKey);
    const kill = completed?.raiderIoFirstKills?.[0];
    expect(kill).toMatchObject({
      encounterState: "read",
      encounter: {
        rosterState: "private",
        members: [],
        roleCounts: { tank: 0, healer: 0, dps: 0 }
      }
    });
    expect(dossierRaiderIoFirstKill(kill!, rootKey).encounter).toMatchObject({
      state: "read",
      encounter: { roster: { state: "private" } }
    });
  });

  it("keeps a visible roster through a re-read Raider.IO refuses as not found", async () => {
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-08-01T12:00:00.000Z"
    );
    await save(
      {
        encounters: [],
        unavailable: [{ loggedEncounterId: 700_001, code: "not_found" }]
      },
      "2026-09-28T12:00:00.000Z"
    );

    expect(await stored([700_001])).toEqual({
      encounters: [{ ...encounter, readAt: "2026-08-01T12:00:00.000Z" }],
      unavailable: []
    });
    const rows = await pool.query(
      "SELECT count(*)::int AS count FROM raiderio_logged_encounter_members"
    );
    expect(rows.rows[0]).toEqual({ count: 2 });
  });

  it("replaces a hidden roster with a later read, dated by that read", async () => {
    await save(
      {
        encounters: [{ ...encounter, rosterState: "private", members: [] }],
        unavailable: []
      },
      "2026-09-01T12:00:00.000Z"
    );
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-09-28T12:00:00.000Z"
    );

    expect(await stored([700_001])).toEqual({
      encounters: [{ ...encounter, readAt: "2026-09-28T12:00:00.000Z" }],
      unavailable: []
    });
  });

  it("stores a permanent answer, and never lets one unread a kill", async () => {
    await save(
      {
        encounters: [encounter],
        unavailable: [{ loggedEncounterId: 700_002, code: "not_found" }]
      },
      "2026-09-01T12:00:00.000Z"
    );
    // A refusal refreshes a refusal, and never overwrites a read.
    await save(
      {
        encounters: [],
        unavailable: [
          { loggedEncounterId: 700_001, code: "not_found" },
          { loggedEncounterId: 700_002, code: "schema_drift" }
        ]
      },
      "2026-09-28T12:00:00.000Z"
    );

    expect(await stored([700_001, 700_002])).toEqual({
      encounters: [{ ...encounter, readAt: "2026-09-01T12:00:00.000Z" }],
      unavailable: [
        {
          loggedEncounterId: 700_002,
          code: "schema_drift",
          readAt: "2026-09-28T12:00:00.000Z"
        }
      ]
    });

    // A later read replaces a refusal.
    await save(
      {
        encounters: [{ ...encounter, loggedEncounterId: 700_002 }],
        unavailable: []
      },
      "2026-10-30T12:00:00.000Z"
    );
    expect((await stored([700_002])).unavailable).toEqual([]);
  });

  it("publishes first kills with the snapshot and shows each with its encounter", async () => {
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-09-28T12:00:00.000Z"
    );
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    await repositories.evidence.publish(runId, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [mythicKill()],
      wipes: [],
      tierBests: [],
      raiderIoFirstKills: {
        kills: [
          firstKill(),
          firstKill({
            raidSlug: "manaforge-omega",
            bossSlug: "nexus-king-salhadaar",
            killedAt: "2025-09-10T20:00:00.000Z",
            loggedEncounterId: null,
            encounterState: "unavailable",
            historicRankCheckedAt: null
          })
        ],
        askedRaidSlugs: ["tier-mn-1", "manaforge-omega"],
        limitationCode: null
      },
      completedAt: new Date("2026-09-28T12:05:00.000Z")
    });

    const completed = await repositories.evidence.getCompleted(rootKey);
    expect(completed?.raiderIoFirstKills).toEqual([
      {
        ...firstKill({
          raidSlug: "manaforge-omega",
          bossSlug: "nexus-king-salhadaar",
          killedAt: "2025-09-10T20:00:00.000Z",
          loggedEncounterId: null,
          encounterState: "unavailable",
          historicRankCheckedAt: null
        }),
        presenceChecked: false,
        encounter: null
      },
      {
        ...firstKill(),
        presenceChecked: false,
        encounter: {
          ...encounter,
          readAt: "2026-09-28T12:00:00.000Z",
          roleCounts: { tank: 1, healer: 0, dps: 1 }
        }
      }
    ]);
    expect(
      await repositories.evidence.storedRaiderIoFirstKills!(rootKey)
    ).toHaveLength(2);
  });

  it("times the roster load through the scheduling reserve and hydration dossier path", async () => {
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-09-28T12:00:00.000Z"
    );
    await publishFirstKill();

    const plain = await repositories.evidence.getCompleted(rootKey);
    const labels: string[] = [];
    const observe: EvidenceReadStepMeasurement = async (label, work) => {
      labels.push(label);
      return work();
    };

    const completed = await repositories.evidence.getCompleted(
      rootKey,
      observe
    );
    expect(labels).toEqual(["evidence.raiderIoRoster"]);
    // Same rows, suppression filtering and ordering with the observer in
    // place: the step only times work that already ran on this client.
    expect(completed).toEqual(plain);

    labels.length = 0;
    const reserved = await repositories.evidence.reserve(
      {
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: new Date("2026-09-28T12:00:00.000Z"),
        at: new Date("2026-09-28T12:10:00.000Z")
      },
      observe
    );
    expect(labels).toEqual(["evidence.raiderIoRoster"]);
    expect(reserved.completed).toEqual(plain);

    labels.length = 0;
    const scheduling = await repositories.evidence.reserveForScheduling!(
      {
        origin: "dossier_read",
        key: rootKey,
        freshnessCutoff: new Date("2026-09-28T12:00:00.000Z"),
        at: new Date("2026-09-28T12:10:00.000Z")
      },
      undefined,
      observe
    );
    // Post-#906 this reserve selects scheduling metadata only, so it accepts
    // the observer at its declared third position but has no roster step. The
    // dossier read hydrates immediately after this, which is where the
    // roster queries run and the step is named.
    expect(labels).toEqual([]);
    if (!scheduling.completed) throw new Error("evidence_not_selected");
    const hydrated = await repositories.evidence.hydrateDossierEvidence!(
      scheduling.completed,
      observe
    );
    expect(labels).toEqual(["evidence.raiderIoRoster"]);
    // The dossier read holds the same evidence, but only whether there is a
    // roster to show in place of the raiders and their roles (#827).
    expect(hydrated).toEqual({
      ...plain,
      snapshotRunId: plain!.run.id,
      raiderIoFirstKills: plain!.raiderIoFirstKills!.map((kill) => {
        const { members, roleCounts, ...summary } = kill.encounter!;
        expect(roleCounts).toBeDefined();
        return {
          ...kill,
          encounter: { ...summary, rosterShown: members.length > 0 }
        };
      })
    });
  });

  it("leaves a suppressed raider off the roster a dossier reads, and still counts them", async () => {
    // Break caught (#734 review): a removed character who raided with the
    // kill guild would be named, with realm, class and item level, on the
    // dossier of everyone who shared the kill.
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-09-28T12:00:00.000Z"
    );
    await publishFirstKill();
    await repositories.suppressions.suppress(
      { region: "eu", realm: "twisting-nether", name: "bravo" },
      "github-issue-1",
      null
    );

    const completed = await repositories.evidence.getCompleted(rootKey);
    expect(completed?.raiderIoFirstKills?.[0]?.encounter).toMatchObject({
      members: [alfa],
      roleCounts: { tank: 1, healer: 0, dps: 1 }
    });
    // Collection's presence check still sees the whole roster, and the row
    // is kept: removal suppresses reads, it does not delete.
    expect((await stored([700_001])).encounters[0]?.members).toEqual([
      alfa,
      bravo
    ]);
    const rows = await pool.query(
      "SELECT count(*)::int AS count FROM raiderio_logged_encounter_members"
    );
    expect(rows.rows[0]).toEqual({ count: 2 });
  });

  it("shows the raider again once the suppression expires", async () => {
    await save(
      { encounters: [encounter], unavailable: [] },
      "2026-09-28T12:00:00.000Z"
    );
    await publishFirstKill();
    await repositories.suppressions.suppress(
      { region: "eu", realm: "twisting-nether", name: "bravo" },
      "github-issue-1",
      new Date(Date.now() - 60_000)
    );

    const completed = await repositories.evidence.getCompleted(rootKey);
    expect(completed?.raiderIoFirstKills?.[0]?.encounter?.members).toEqual([
      alfa,
      bravo
    ]);
  });

  describe("evidence split between the dossier and a boss's panel (#827)", () => {
    const midnightFalls = lookupRaidEncounterByRaiderIoSlugs(
      "tier-mn-1",
      "midnight-falls"
    )!;
    const nerubar = (bossName: string) =>
      lookupRaidEncounterForEvidence({
        raidName: "Nerub-ar Palace",
        bossName,
        journalBossId: null
      })!;
    const report = "https://www.warcraftlogs.com/reports/night";
    const pull = (fight: number, attemptedAt: string, uploader = "Uploader") =>
      mythicWipe({
        attemptedAt,
        reportUrl: `${report}#fight=${fight}`,
        fightUrl: `${report}#fight=${fight}`,
        uploader
      });

    async function publish(
      runId: string,
      input: Partial<
        Parameters<TestRepositories["evidence"]["publish"]>[1]
      > = {}
    ) {
      await repositories.evidence.publish(runId, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        completedAt: new Date("2026-09-28T12:05:00.000Z"),
        ...input
      });
    }

    it("holds each report's newest pull of a night, and every pull for the panel", async () => {
      const runId = await reserve("2026-09-28T12:00:00.000Z");
      const pulls = [
        pull(1, "2026-08-04T20:00:00.000Z"),
        pull(2, "2026-08-04T21:00:00.000Z"),
        pull(3, "2026-08-05T20:00:00.000Z")
      ];
      await publish(runId, {
        kills: [mythicKill({ uploader: "Uploader" })],
        wipes: pulls
      });

      const dossier = await repositories.evidence.getDossierEvidence(rootKey);
      expect(dossier?.snapshotRunId).toBe(runId);
      expect(dossier?.wipes.map((wipe) => wipe.attemptedAt).sort()).toEqual([
        "2026-08-04T21:00:00.000Z",
        "2026-08-05T20:00:00.000Z"
      ]);
      expect(JSON.stringify(dossier)).not.toContain("Uploader");

      const kyveza = nerubar("Nexus-Princess Ky'veza");
      const panel = (
        await repositories.evidence.bossEvidence([runId], kyveza)
      ).get(runId)!;
      expect(panel.kills).toEqual([]);
      expect(panel.wipes).toHaveLength(3);
      expect(panel.wipes[0]).toMatchObject({ uploader: "Uploader" });
    });

    it("finds a boss's rows by the names the dossier places them with", async () => {
      // Break caught: matching on a stored boss id, which is Warcraft Logs' own
      // and absent from the dossier, or on a journal id a row does not carry.
      const runId = await reserve("2026-09-28T12:00:00.000Z");
      await publish(runId, {
        kills: [
          mythicKill(),
          mythicKill({
            journalBossId: null,
            killedAt: "2026-08-11T12:00:00.000Z",
            reportUrl: "https://www.warcraftlogs.com/reports/later",
            fightUrl: "https://www.warcraftlogs.com/reports/later#fight=1"
          })
        ],
        wipes: [mythicWipe()]
      });
      const ansurek = (
        await repositories.evidence.bossEvidence(
          [runId],
          nerubar("Queen Ansurek")
        )
      ).get(runId)!;
      expect(ansurek.kills.map((kill) => kill.killedAt)).toEqual([
        "2026-08-04T12:00:00.000Z",
        "2026-08-11T12:00:00.000Z"
      ]);
      expect(ansurek.wipes).toEqual([]);
      expect(ansurek.raiderIoFirstKills).toEqual([]);
    });

    it("follows a roster suppressed between two reads of one publication", async () => {
      await save(
        {
          encounters: [{ ...encounter, members: [bravo] }],
          unavailable: []
        },
        "2026-09-28T12:00:00.000Z"
      );
      await publishFirstKill();
      const read = async () => {
        const dossier = await repositories.evidence.getDossierEvidence(rootKey);
        const runId = dossier!.snapshotRunId;
        const panel = (
          await repositories.evidence.bossEvidence([runId], midnightFalls)
        ).get(runId)!;
        return {
          runId,
          shown: dossier!.raiderIoFirstKills[0]!.encounter!,
          members: panel.raiderIoFirstKills[0]!.encounter!.members
        };
      };
      const before = await read();
      expect(before.shown.rosterShown).toBe(true);
      expect(before.shown).not.toHaveProperty("members");
      expect(before.members).toEqual([bravo]);

      await repositories.suppressions.suppress(
        { region: "eu", realm: "twisting-nether", name: "bravo" },
        "github-issue-1",
        null
      );
      const after = await read();
      expect(after.runId).toBe(before.runId);
      expect(after.shown.rosterShown).toBe(false);
      expect(after.members).toEqual([]);
    });

    it("shows no roster for a kill its guild keeps private", async () => {
      await save(
        {
          encounters: [{ ...encounter, rosterState: "private", members: [] }],
          unavailable: []
        },
        "2026-09-28T12:00:00.000Z"
      );
      await publishFirstKill();
      const dossier = await repositories.evidence.getDossierEvidence(rootKey);
      expect(dossier?.raiderIoFirstKills[0]?.encounter).toMatchObject({
        rosterState: "private",
        rosterShown: false
      });
    });

    it("names the publication a tier search made, while the run stays the last full one", async () => {
      // Break caught: hashing the run would leave the dossier's version
      // unchanged after a tier search added a kill to a boss.
      const full = await reserve("2026-09-28T12:00:00.000Z");
      await publish(full, { kills: [mythicKill()] });
      expect(await repositories.evidence.snapshotRunIds([rootKey])).toEqual([
        { key: rootKey, runId: full }
      ]);

      const at = new Date("2026-09-28T13:00:00.000Z");
      const search = await repositories.evidence.reserveTierSearch({
        key: rootKey,
        raidId: nerubar("Queen Ansurek").raidId,
        at,
        searchedSince: new Date("2026-09-27T13:00:00.000Z")
      });
      if (search.kind !== "reserved") throw new Error("search_not_reserved");
      await repositories.evidence.claim(search.run.id, 1);
      await publish(search.run.id, { completedAt: at });

      expect(await repositories.evidence.snapshotRunIds([rootKey])).toEqual([
        { key: rootKey, runId: search.run.id }
      ]);
      const dossier = await repositories.evidence.getDossierEvidence(rootKey);
      expect(dossier?.snapshotRunId).toBe(search.run.id);
      expect(dossier?.run.id).toBe(full);
    });

    it("leaves a character with nothing published out of both", async () => {
      expect(await repositories.evidence.snapshotRunIds([rootKey])).toEqual([]);
      expect(await repositories.evidence.snapshotRunIds([])).toEqual([]);
      expect(
        await repositories.evidence.getDossierEvidence(rootKey)
      ).toBeNull();
      expect(
        (await repositories.evidence.bossEvidence([], midnightFalls)).size
      ).toBe(0);
    });
  });

  it("carries first kills forward through a run that did not read them, and drops them only where a complete run looked", async () => {
    const publish = async (
      runId: string,
      completedAt: string,
      raiderIoFirstKills?: Parameters<
        TestRepositories["evidence"]["publish"]
      >[1]["raiderIoFirstKills"]
    ) =>
      repositories.evidence.publish(runId, {
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        ...(raiderIoFirstKills ? { raiderIoFirstKills } : {}),
        completedAt: new Date(completedAt)
      });
    const queenAnsurek = firstKill({
      raidSlug: "nerubar-palace",
      bossSlug: "queen-ansurek",
      killedAt: "2024-10-01T20:00:00.000Z",
      loggedEncounterId: 1_234,
      encounterState: "unavailable",
      encounterLimitationCode: "not_found"
    });

    await publish(
      await reserve("2026-09-01T12:00:00.000Z"),
      "2026-09-01T12:05:00.000Z",
      {
        kills: [firstKill(), queenAnsurek],
        askedRaidSlugs: ["tier-mn-1", "nerubar-palace"],
        limitationCode: null
      }
    );
    await publish(
      await reserve("2026-09-02T12:00:00.000Z"),
      "2026-09-02T12:05:00.000Z"
    );
    expect(
      (await repositories.evidence.storedRaiderIoFirstKills!(rootKey)).map(
        (kill) => kill.bossSlug
      )
    ).toEqual(["queen-ansurek", "midnight-falls"]);

    await publish(
      await reserve("2026-09-03T12:00:00.000Z"),
      "2026-09-03T12:05:00.000Z",
      {
        kills: [],
        askedRaidSlugs: ["tier-mn-1"],
        limitationCode: null
      }
    );
    expect(
      (await repositories.evidence.storedRaiderIoFirstKills!(rootKey)).map(
        (kill) => kill.bossSlug
      )
    ).toEqual(["queen-ansurek"]);
  });

  it("accepts a run partial only for its Raider.IO shortfall, and says so", async () => {
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    await repositories.evidence.publish(runId, {
      state: "partial",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [],
      wipes: [],
      tierBests: [],
      raiderIoFirstKills: {
        kills: [
          firstKill({
            encounterState: "unavailable",
            encounterLimitationCode: "request_cap"
          })
        ],
        askedRaidSlugs: ["tier-mn-1"],
        limitationCode: "request_cap"
      },
      completedAt: new Date("2026-09-28T12:05:00.000Z")
    });

    const completed = await repositories.evidence.getCompleted(rootKey);
    expect(completed?.run).toMatchObject({
      status: "partial",
      raiderIoLimitationCode: "request_cap"
    });
    expect(completed?.run).not.toHaveProperty("killScanSkipped");
  });

  it("loads a skipped kill scan onto the run", async () => {
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    await repositories.evidence.publish(runId, {
      state: "partial",
      limitationCode: null,
      parseLimitationCode: null,
      scanSkipped: true,
      kills: [],
      wipes: [],
      tierBests: [],
      completedAt: new Date("2026-09-28T12:05:00.000Z")
    });

    expect(
      (await repositories.evidence.getCompleted(rootKey))?.run
    ).toMatchObject({ status: "partial", killScanSkipped: true });
  });

  it("still refuses a partial run that names no shortfall at all", async () => {
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    await expect(
      repositories.evidence.publish(runId, {
        state: "partial",
        limitationCode: null,
        parseLimitationCode: null,
        kills: [],
        wipes: [],
        tierBests: [],
        raiderIoFirstKills: {
          kills: [],
          askedRaidSlugs: [],
          limitationCode: null
        },
        completedAt: new Date("2026-09-28T12:05:00.000Z")
      })
    ).rejects.toThrow("character_evidence_publication_invalid");
  });

  it("records the logged-encounter reads on the run's cost row", async () => {
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    const cost: EvidenceRunCost = {
      runId,
      attempt: 1,
      outcome: "published",
      credentials: "own",
      limitationCode: null,
      parseLimitationCode: null,
      raiderIoLimitationCode: null,
      limitationQuery: null,
      pointsSpent: 10,
      pointsLimitPerHour: 18_000,
      pointsRemainingBefore: 17_000,
      pointsRemainingAfter: 16_990,
      requestCapUsed: 300,
      parseRequestCapUsed: 24,
      requests: {
        historyScan: 1,
        guildAttendance: 0,
        reportHydration: 0,
        zoneRankings: 0,
        fightParses: 0,
        rankingIdentities: 0,
        raiderIoHistoric: 18,
        raiderIoLoggedEncounters: 7
      },
      recovery: {
        raiderIoOutcome: "evidence",
        raiderIoMs: 100,
        verifiedKillsSearched: 0,
        verifiedKillsSkippedEmpty: 0,
        recoveredKills: 0
      }
    };

    await repositories.evidence.recordRunCost(cost);

    const rows = await pool.query(
      `SELECT raiderio_historic_requests, raiderio_logged_encounter_requests
         FROM character_evidence_run_costs WHERE run_id = $1`,
      [runId]
    );
    expect(rows.rows).toEqual([
      {
        raiderio_historic_requests: 18,
        raiderio_logged_encounter_requests: 7
      }
    ]);
  });

  it("never publishes a run's kills without its Raider.IO first kills", async () => {
    // Break caught: first kills written after the run was marked complete
    // would let a reader see a snapshot with half its evidence.
    await pool.query(`
      CREATE FUNCTION reject_raiderio_first_kill() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'raiderio_first_kill_rejected'; END $$;
      CREATE TRIGGER reject_raiderio_first_kill
        BEFORE INSERT ON character_raiderio_first_kills
        FOR EACH ROW EXECUTE FUNCTION reject_raiderio_first_kill();
    `);
    try {
      const runId = await reserve("2026-09-28T12:00:00.000Z");
      await expect(
        repositories.evidence.publish(runId, {
          state: "complete",
          limitationCode: null,
          parseLimitationCode: null,
          kills: [mythicKill()],
          wipes: [],
          tierBests: [],
          raiderIoFirstKills: {
            kills: [
              firstKill({
                encounterState: "unavailable",
                encounterLimitationCode: "request_cap"
              })
            ],
            askedRaidSlugs: ["tier-mn-1"],
            limitationCode: null
          },
          completedAt: new Date("2026-09-28T12:05:00.000Z")
        })
      ).rejects.toThrow("raiderio_first_kill_rejected");

      const kills = await pool.query(
        "SELECT count(*)::int AS count FROM character_mythic_kills WHERE evidence_run_id = $1",
        [runId]
      );
      expect(kills.rows[0]).toEqual({ count: 0 });
      expect(await repositories.evidence.getCompleted(rootKey)).toBeNull();
      expect((await repositories.evidence.find(runId))?.status).toBe("queued");
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS reject_raiderio_first_kill ON character_raiderio_first_kills;
        DROP FUNCTION IF EXISTS reject_raiderio_first_kill();
      `);
    }
  });

  it("round-trips presence_checked, and reads a missing flag as false", async () => {
    const runId = await reserve("2026-09-28T12:00:00.000Z");
    await repositories.evidence.publish(runId, {
      state: "complete",
      limitationCode: null,
      parseLimitationCode: null,
      kills: [],
      wipes: [],
      tierBests: [],
      raiderIoFirstKills: {
        kills: [
          firstKill({ presenceChecked: true }),
          // A staged collection written before the deploy carries no flag.
          firstKill({ bossSlug: "belo-ren", loggedEncounterId: 700_002 })
        ],
        askedRaidSlugs: ["tier-mn-1"],
        limitationCode: null
      },
      completedAt: new Date("2026-09-28T12:05:00.000Z")
    });

    const stored =
      await repositories.evidence.storedRaiderIoFirstKills!(rootKey);
    expect(stored.map((kill) => [kill.bossSlug, kill.presenceChecked])).toEqual(
      [
        ["belo-ren", false],
        ["midnight-falls", true]
      ]
    );
  });

  it("marks tier reads, gated on version and read_at, and never lowers the version", async () => {
    const reads = repositories.evidence;
    await reads.markRaiderIoTierReads!(
      rootKey,
      [22, 23],
      new Date("2026-06-01T00:00:00.000Z")
    );
    await reads.markRaiderIoTierReads!(
      rootKey,
      [24],
      new Date("2026-09-01T00:00:00.000Z")
    );

    expect(
      await reads.raiderIoTierReads!(
        rootKey,
        new Date("2026-05-01T00:00:00.000Z")
      )
    ).toEqual([22, 23, 24]);
    // Expired: older than `since`.
    expect(
      await reads.raiderIoTierReads!(
        rootKey,
        new Date("2026-08-01T00:00:00.000Z")
      )
    ).toEqual([24]);

    // An older worker's mark must not lower the version.
    await pool.query(
      `UPDATE character_raiderio_tier_reads SET collection_version = 99
        WHERE tier_ordinal = 22`
    );
    await reads.markRaiderIoTierReads!(
      rootKey,
      [22],
      new Date("2026-09-02T00:00:00.000Z")
    );
    const row = await pool.query<{ collection_version: number; read_at: Date }>(
      `SELECT collection_version, read_at FROM character_raiderio_tier_reads
        WHERE tier_ordinal = 22`
    );
    expect(row.rows[0]!.collection_version).toBe(99);
    // An older worker's mark must not refresh read_at either: a version-99
    // row's read_at stays at its own, later mark, not the one this
    // older-release write just made.
    expect(row.rows[0]!.read_at.toISOString()).toBe("2026-06-01T00:00:00.000Z");

    // A mark below the current version is not read back.
    await pool.query(
      `UPDATE character_raiderio_tier_reads SET collection_version = 1
        WHERE tier_ordinal = 23`
    );
    expect(
      await reads.raiderIoTierReads!(
        rootKey,
        new Date("2026-05-01T00:00:00.000Z")
      )
    ).toEqual([22, 24]);
  });

  it("clears tier reads with a rebuild's terminal marks", async () => {
    await repositories.evidence.markRaiderIoTierReads!(
      rootKey,
      [22],
      new Date("2026-09-01T00:00:00.000Z")
    );

    await repositories.evidence.clearTerminalTiers(rootKey);

    expect(
      await repositories.evidence.raiderIoTierReads!(
        rootKey,
        new Date("2026-01-01T00:00:00.000Z")
      )
    ).toEqual([]);
  });
});
