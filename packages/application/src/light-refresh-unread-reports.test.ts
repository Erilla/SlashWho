import type {
  CharacterMythicKillInput,
  CharacterMythicWipeInput,
  CompletedCharacterEvidence,
  StagedEvidenceCollection,
  TerminalTier
} from "@slashwho/database";
import { createWarcraftLogsClient } from "@slashwho/warcraftlogs";
import { describe, expect, it } from "vitest";

import { mergePublishedEvidence } from "../../database/src/evidence/merge";
import {
  createApplicantEvidenceJobHandler,
  type ApplicantEvidenceStore
} from "./applicant-evidence-job-handler";
import { staleReadNeedsOnlyNewestPage } from "./settled-collection";

/**
 * A light refresh reads one page and re-reads no stored report. For a
 * character whose whole history is that page the scan finishes, so the run
 * publishes complete, and a complete publish keeps only what it found again.
 * Evidence recovered from a guild's reports is never on that page (#847).
 *
 * Driven through the real gateway and the real merge, over a store in memory.
 */
const key = { region: "eu" as const, realm: "silvermoon", name: "rinn" };
const day = 24 * 60 * 60 * 1_000;
const reports = "https://www.warcraftlogs.com/reports";
const context = {
  attempt: 1,
  maxAttempts: 5,
  signal: new AbortController().signal
};

const open = { raidId: "3004", raidName: "The Venomous Abyss" };
const openBoss = { bossId: "3301", bossName: "Vashnik the Malignant" };
const closed = { raidId: "2912", raidName: "The Voidspire" };
const closedBoss = { bossId: "3177", bossName: "Vorasius" };

type Boss = Readonly<{ bossId: string; bossName: string }>;
type Raid = Readonly<{ raidId: string; raidName: string }>;
const unavailable = { state: "unavailable" as const };

function kill(
  raid: Raid,
  boss: Boss,
  code: string,
  fight: number,
  killedAt: string
): CharacterMythicKillInput {
  return {
    ...raid,
    ...boss,
    journalBossId: null,
    bossOrder: Number(boss.bossId),
    killedAt,
    reportUrl: `${reports}/${code}`,
    fightUrl: `${reports}/${code}#fight=${fight}`,
    guild: null,
    historicWorldRank: null,
    performance: {
      spec: null,
      damage: unavailable,
      healing: unavailable,
      bossDamage: unavailable
    }
  };
}

function wipe(
  raid: Raid,
  boss: Boss,
  code: string,
  fight: number,
  attemptedAt: string
): CharacterMythicWipeInput {
  const { killedAt, performance, historicWorldRank, ...rest } = kill(
    raid,
    boss,
    code,
    fight,
    attemptedAt
  );
  void killedAt;
  void performance;
  void historicWorldRank;
  return { ...rest, attemptedAt };
}

function harness(
  seed: Readonly<{
    /** How Warcraft Logs spells the character's realm, and how a log does. */
    realm?: Readonly<{ server: Record<string, unknown>; logged: string }>;
    kills: readonly CharacterMythicKillInput[];
    wipes?: readonly CharacterMythicWipeInput[];
    withholdsFormerName?: true;
  }>
) {
  const realm = seed.realm ?? {
    server: { normalizedName: key.realm },
    logged: key.realm
  };
  let at = new Date("2026-12-20T12:00:00.000Z");
  let kills: (CharacterMythicKillInput & {
    id: string;
    parsesReadAt: string | null;
  })[] = seed.kills.map((row, id) => ({
    ...row,
    id: `kill-${id}`,
    parsesReadAt: at.toISOString()
  }));
  let wipes = (seed.wipes ?? []).map((row, id) => ({
    ...row,
    id: `wipe-${id}`
  }));
  const marks: TerminalTier[] = [];
  const published: Parameters<ApplicantEvidenceStore["publish"]>[1][] = [];
  let staged: StagedEvidenceCollection | null = null;
  let lastStage: StagedEvidenceCollection | null = null;
  const run = {
    id: "00000000-0000-4000-8000-000000000847",
    key,
    status: "queued" as const
  } as NonNullable<Awaited<ReturnType<ApplicantEvidenceStore["claim"]>>>;

  const evidence: ApplicantEvidenceStore = {
    find: async () => run,
    claim: async () => run,
    fail: async () => {},
    recordLimitation: async () => {},
    recordRunCost: async () => {},
    openRunCost: async () => {},
    stageCollection: async (_id, payload) => {
      // The stage is stored as JSON.
      staged = JSON.parse(JSON.stringify(payload)) as StagedEvidenceCollection;
      lastStage = staged;
    },
    stagedCollection: async () => staged,
    storedEvidenceTiers: async () => ({
      kills,
      wipes,
      parseOnlyKills: kills
    }),
    historicAliases: async () => [],
    withholdsHistoricAlias: async () => seed.withholdsFormerName === true,
    terminalTiers: async () => marks,
    markTerminalTiers: async (_key, tiers) => {
      marks.push(...tiers);
    },
    collectedTierZones: async () => [],
    hydratedFightUrls: async (_key, before) =>
      kills
        .filter(
          (row) =>
            row.parsesReadAt !== null && Date.parse(row.killedAt) < +before
        )
        .map((row) => row.fightUrl),
    publish: async (_id, input) => {
      const merged = mergePublishedEvidence(
        {
          positive: { kills, wipes },
          tierSearchKills: [],
          terminalKillRaidIds: new Set(
            marks
              .filter((mark) => mark.domain === "kills")
              .map((mark) => mark.raidId)
          ),
          performanceByFightUrl: new Map(),
          collectedAtByFightUrl: new Map(),
          parsesReadAtByFightUrl: new Map(
            kills.flatMap((row) =>
              row.parsesReadAt
                ? [[row.fightUrl, new Date(row.parsesReadAt)] as const]
                : []
            )
          ),
          historicRankByFightUrl: new Map(),
          tierBests: new Map()
        },
        input,
        false
      );
      kills = merged.kills.map((row, id) => ({
        ...row.kill,
        id: `kill-${id}`,
        parsesReadAt: row.parsesReadAt?.toISOString() ?? null
      }));
      wipes = merged.wipes.map((row, id) => ({ ...row, id: `wipe-${id}` }));
      published.push(input);
      staged = null;
    }
  };

  /** What the character's own page lists, and what a report by code answers. */
  let page: readonly CharacterMythicKillInput[] = [];
  let byCode: "private" | readonly CharacterMythicKillInput[] = "private";
  let queries: string[] = [];
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  const masterData = {
    actors: [{ id: 7, name: key.name, server: realm.logged, type: "Player" }]
  };
  const reportOf = (code: string, rows: readonly CharacterMythicKillInput[]) =>
    ({
      code,
      startTime: Date.parse(rows[0]!.killedAt) - 60_000,
      zone: { id: 53, name: rows[0]!.raidName, encounters: [] },
      guild: null,
      fights: rows.map((row) => ({
        id: Number(row.fightUrl.split("=")[1]),
        encounterID: Number(row.bossId),
        name: row.bossName,
        startTime: 0,
        endTime:
          Date.parse(row.killedAt) - Date.parse(rows[0]!.killedAt) + 60_000,
        kill: true,
        difficulty: 5,
        friendlyPlayers: [7],
        gameZone: { id: Number(row.raidId), name: row.raidName }
      }))
    }) as const;
  const gateway = createWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    fetch: async (input, init) => {
      if (String(input).includes("/oauth/token"))
        return json({ access_token: "token", expires_in: 3_600 });
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, string>;
      };
      const name = query.match(/query (\w+)/)?.[1] ?? "";
      queries.push(name);
      if (name === "RecentReports") {
        const codes = new Map<string, CharacterMythicKillInput[]>();
        for (const row of page) {
          const code = row.reportUrl.split("/").at(-1)!;
          codes.set(code, [...(codes.get(code) ?? []), row]);
        }
        return json({
          data: {
            characterData: {
              character: {
                server: realm.server,
                recentReports: {
                  has_more_pages: false,
                  data: [...codes].map(([code, rows]) => reportOf(code, rows))
                }
              }
            }
          }
        });
      }
      if (name === "ReportActors")
        return json({
          data: {
            reportData: Object.fromEntries(
              Object.entries(variables).map(([variable, code]) => [
                variable.replace(/^code/, "report"),
                { code, masterData }
              ])
            )
          }
        });
      if (name === "ReportByCode")
        return byCode === "private"
          ? json({
              errors: [{ message: "This report does not exist." }],
              data: { reportData: { report: null } }
            })
          : json({
              data: {
                reportData: {
                  report: {
                    ...reportOf(variables.code!, byCode),
                    masterData,
                    rankedCharacters: []
                  }
                }
              }
            });
      const empty = { rankings: [] };
      return json({
        data: {
          characterData: {
            character: { damage: empty, healing: empty, bossDamage: empty }
          }
        }
      });
    }
  });
  const handler = createApplicantEvidenceJobHandler({
    evidence,
    warcraftLogs: {
      getFirstKillReports: gateway.getFirstKillReports,
      getRateLimit: async () => ({
        kind: "rate_limit",
        limitPerHour: 18_000,
        pointsSpentThisHour: 0,
        pointsResetInSeconds: 949
      })
    },
    now: () => at,
    requestCap: 500,
    parseRequestCap: 24,
    pointsReserve: 0,
    capRetryMs: 1_800_000,
    transientRetryMs: 900_000,
    killSettleMs: 7 * day,
    retryCostCeiling: 250,
    failureCooldownMs: 1_800_000
  });
  return {
    marks,
    async collect(
      mode: "full" | "light",
      lists: readonly CharacterMythicKillInput[],
      answers: typeof byCode = "private"
    ) {
      at = new Date(at.getTime() + 10 * 60_000);
      page = lists;
      byCode = answers;
      queries = [];
      await handler.execute({ runId: run.id, mode }, context);
      return { queries, result: published.at(-1)! };
    },
    /** Hands the last stage to a worker that republishes it. */
    async republish(
      edit: (stage: StagedEvidenceCollection) => StagedEvidenceCollection,
      restore: Readonly<{ kills: typeof kills; wipes: typeof wipes }>
    ) {
      ({ kills, wipes } = restore);
      marks.length = 0;
      staged = edit(lastStage!);
      await handler.execute({ runId: run.id, mode: "light" }, context);
      return published.at(-1)!;
    },
    /** Whether a stale dossier read would queue a light run rather than a full one. */
    readsLight: () => {
      const last = published.at(-1)!;
      return staleReadNeedsOnlyNewestPage({
        key,
        at,
        completed: { run: last } as unknown as CompletedCharacterEvidence,
        loadKills: async () => kills,
        completedVersionCurrent: true,
        evidence: {
          ...evidence,
          storedEvidenceTiers: async () => ({
            kills,
            wipes,
            lastCleanKillScanAt: last.completedAt.toISOString()
          }),
          // Nothing here asks Raider.IO, so its weekly recheck is held as done.
          lastRaiderIoRecoveryAt: async () => at
        }
      });
    },
    held: () => ({ kills, wipes }),
    heldUrls: () => ({
      kills: kills.map((row) => row.fightUrl).sort(),
      wipes: wipes.map((row) => row.fightUrl).sort()
    })
  };
}

const own = kill(open, openBoss, "own", 1, "2026-12-10T20:00:00.000Z");
const gone = kill(open, openBoss, "own", 9, "2026-12-10T20:30:00.000Z");
const recovered = kill(open, openBoss, "guild", 4, "2026-12-03T20:00:00.000Z");
const recoveredWipe = wipe(
  open,
  openBoss,
  "guildWipes",
  5,
  "2026-12-04T20:00:00.000Z"
);

describe("a light refresh and stored reports it does not read", () => {
  it("keeps their kills and wipes, and drops what it re-read and found gone", async () => {
    const character = harness({
      kills: [own, gone, recovered],
      wipes: [recoveredWipe]
    });

    for (let refresh = 0; refresh < 2; refresh += 1) {
      const { queries, result } = await character.collect("light", [own]);

      expect(character.heldUrls()).toEqual({
        kills: [recovered.fightUrl, own.fightUrl].sort(),
        wipes: [recoveredWipe.fightUrl]
      });
      // Not a shortfall: no limitation, no retry, nothing for the visitor.
      expect(result).toMatchObject({
        state: "complete",
        limitationCode: null,
        parseLimitationCode: null
      });
      expect(result.retryAfterAt ?? null).toBeNull();
      expect(queries.filter((name) => name === "RecentReports")).toHaveLength(
        1
      );
      expect(queries).not.toContain("ReportByCode");
    }
  });

  it("keeps them on a full run too while a former name is not read", async () => {
    const character = harness({
      kills: [own, gone, recovered],
      wipes: [recoveredWipe],
      withholdsFormerName: true
    });

    for (let refresh = 0; refresh < 2; refresh += 1) {
      const { queries, result } = await character.collect("full", [own]);

      expect(character.heldUrls()).toEqual({
        kills: [recovered.fightUrl, own.fightUrl].sort(),
        wipes: [recoveredWipe.fightUrl]
      });
      // The run is whole: nothing holds it partial or asks for a retry.
      expect(result).toMatchObject({ state: "complete", limitationCode: null });
      expect(result.retryAfterAt ?? null).toBeNull();
      expect(queries).not.toContain("ReportByCode");
    }
  });

  it("carries a private report's rows until a full run re-reads it", async () => {
    const character = harness({ kills: [own, recovered] });
    const both = [recovered.fightUrl, own.fightUrl].sort();

    await character.collect("light", [own]);
    expect(character.heldUrls().kills).toEqual(both);

    // Exactly what a full run did with it before: gone is gone.
    const { queries, result } = await character.collect("full", [own]);
    expect(queries).toContain("ReportByCode");
    expect(result.state).toBe("complete");
    expect(character.heldUrls().kills).toEqual([own.fightUrl]);
  });

  it("lets a full run re-read a carried report that is still there", async () => {
    const character = harness({ kills: [own, recovered] });
    await character.collect("light", [own]);

    const { result } = await character.collect("full", [own], [recovered]);

    expect(result.state).toBe("complete");
    expect(result.kills.map((row) => row.fightUrl)).toContain(
      recovered.fightUrl
    );
  });

  it("keeps a recovered kill whose log spells the realm in its own language (#784)", async () => {
    // Break caught: the scan and the re-read both rejected the character, so a
    // full run finished having found nothing and dropped every stored kill.
    const character = harness({
      kills: [own, recovered],
      realm: {
        server: {
          slug: key.realm,
          name: "Лунная роща",
          normalizedName: "Луннаяроща",
          region: { slug: "EU" }
        },
        logged: "Луннаяроща"
      }
    });

    for (let refresh = 0; refresh < 2; refresh += 1) {
      const { result } = await character.collect("full", [own], [recovered]);

      expect(result.state).toBe("complete");
      expect(character.heldUrls().kills).toEqual(
        [recovered.fightUrl, own.fightUrl].sort()
      );
    }
  });

  describe("republished from a stage", () => {
    const seed = { kills: [own, gone, recovered], wipes: [recoveredWipe] };

    it("carries what the stage lists", async () => {
      const character = harness(seed);
      const before = character.held();
      await character.collect("light", [own]);
      await character.republish((stage) => stage, before);

      expect(character.heldUrls()).toEqual({
        kills: [recovered.fightUrl, own.fightUrl].sort(),
        wipes: [recoveredWipe.fightUrl]
      });
    });

    it("keeps everything when an older worker's stage has no list", async () => {
      // Break caught: read as "nothing was left unread", the first deploy
      // would republish a light run's stage and drop the guild's evidence.
      const settled = kill(
        closed,
        closedBoss,
        "own",
        2,
        "2026-06-01T20:00:00.000Z"
      );
      const character = harness({ ...seed, kills: [...seed.kills, settled] });
      const before = character.held();
      await character.collect("light", [settled, own]);
      expect(character.marks).toContainEqual({
        raidId: closed.raidId,
        domain: "kills"
      });
      const result = await character.republish((stage) => {
        const { unreadStoredReports, ...older } = stage;
        expect(unreadStoredReports).toBeDefined();
        return older;
      }, before);

      expect(result).toMatchObject({ state: "complete" });
      // The one that is really gone too: the next full run drops it.
      expect(character.heldUrls()).toEqual({
        kills: [...seed.kills, settled].map((row) => row.fightUrl).sort(),
        wipes: [recoveredWipe.fightUrl]
      });
      // Nor can it say it saw all of a raid, so it finishes none.
      expect(
        character.marks.filter((mark) => mark.domain !== "tier_bests")
      ).toEqual([]);
    });
  });

  it("marks no raid with an unread row, and every other as before", async () => {
    const seen = kill(closed, closedBoss, "own", 2, "2026-06-01T20:00:00.000Z");
    const unread = kill(
      closed,
      closedBoss,
      "guild",
      4,
      "2026-06-08T20:00:00.000Z"
    );
    const elsewhere = kill(
      { raidId: "2810", raidName: "Manaforge Omega" },
      { bossId: "3129", bossName: "Plexus Sentinel" },
      "older",
      3,
      "2025-10-01T20:00:00.000Z"
    );
    const character = harness({ kills: [seen, unread, elsewhere] });

    await character.collect("light", [seen, elsewhere]);

    const domains = (raidId: string) =>
      character.marks
        .filter((mark) => mark.raidId === raidId)
        .map((mark) => mark.domain);
    expect(domains("2810")).toEqual(["kills", "parses"]);
    expect(domains(closed.raidId)).toEqual([]);
  });

  it("goes back to light runs after one clean full run", async () => {
    // An unread row keeps its raid unfinished, which sends a stale read to a
    // full run. One must be enough, or every stale read would be a full run.
    const seen = kill(closed, closedBoss, "own", 2, "2026-06-01T20:00:00.000Z");
    const unread = kill(
      closed,
      closedBoss,
      "guild",
      4,
      "2026-06-08T20:00:00.000Z"
    );
    const character = harness({ kills: [seen, unread] });
    const both = [unread.fightUrl, seen.fightUrl].sort();

    await character.collect("light", [seen]);
    await expect(character.readsLight()).resolves.toBe(false);

    await character.collect("full", [seen], [unread]);
    expect(character.marks).toContainEqual({
      raidId: closed.raidId,
      domain: "kills"
    });
    await expect(character.readsLight()).resolves.toBe(true);

    // And it stays there: the mark now carries the row.
    await character.collect("light", [seen]);
    expect(character.heldUrls().kills).toEqual(both);
    await expect(character.readsLight()).resolves.toBe(true);
  });

  it("asks for no parse again on a character only ever refreshed lightly", async () => {
    const seen = kill(closed, closedBoss, "own", 2, "2026-06-01T20:00:00.000Z");
    const unread = kill(
      closed,
      closedBoss,
      "guild",
      4,
      "2026-06-08T20:00:00.000Z"
    );
    const character = harness({ kills: [seen, unread] });

    await character.collect("light", [seen]);
    for (let refresh = 0; refresh < 2; refresh += 1) {
      const { queries } = await character.collect("light", [seen]);
      expect(queries).toEqual(["RecentReports", "ReportActors"]);
      expect(character.heldUrls().kills).toEqual(
        [unread.fightUrl, seen.fightUrl].sort()
      );
    }
  });
});
