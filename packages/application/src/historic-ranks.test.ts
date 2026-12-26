import type { RaiderIoGateway } from "@slashwho/raiderio";
import { describe, expect, it, vi } from "vitest";

import { createConcurrencyLimiter } from "./concurrency";
import {
  restoreMissingHistoricRanks,
  type StoredRankKillEvidence
} from "./historic-ranks";
import { measuredRepositories } from "./measured-repositories";
import { createMeasurementScope } from "./measurement";

type Rankings = Awaited<ReturnType<RaiderIoGateway["getMythicBossRankings"]>>;

function kill(
  id: string,
  guild: string,
  overrides: Partial<StoredRankKillEvidence> = {}
): StoredRankKillEvidence {
  return {
    character: { region: "eu", realm: "silvermoon", name: "example" },
    raidId: "42",
    raidName: "Nerub-ar Palace",
    bossId: "1234",
    bossName: "Queen Ansurek",
    killedAt: "2024-10-01T20:00:00.000Z",
    guild: { name: guild, realm: "silvermoon" },
    historicWorldRank: null,
    rankLookup: { killId: id, checkedAt: null },
    ...overrides
  } as StoredRankKillEvidence;
}

function ranked(guildName: string, rank: number): Rankings {
  return {
    kind: "rankings",
    rows: [
      {
        rank,
        guildName,
        guildRealm: "silvermoon",
        guildRegion: "eu",
        firstDefeated: "2024-10-01T20:00:00.000Z"
      }
    ]
  };
}

async function restore(
  kills: readonly StoredRankKillEvidence[],
  answers: Readonly<Record<string, Rankings>>,
  recordHistoricRankLookups = vi.fn().mockResolvedValue(undefined)
) {
  const scope = createMeasurementScope();
  const { evidence } = measuredRepositories(
    { evidence: { recordHistoricRankLookups } },
    scope
  );
  const result = await restoreMissingHistoricRanks({
    kills,
    raiderio: {
      getMythicBossRankings: async (request) => answers[request.guild!.name]!
    },
    recordLookups: (...args) => evidence.recordHistoricRankLookups(...args),
    concurrency: createConcurrencyLimiter(4),
    signal: new AbortController().signal
  });
  return { result, recordHistoricRankLookups, totals: scope.totals() };
}

describe("restoreMissingHistoricRanks", () => {
  it("writes every answered kill in one counted repository call", async () => {
    const { recordHistoricRankLookups, totals } = await restore(
      [
        kill("ranked", "Ranked"),
        kill("rankless", "Rankless"),
        kill("unknown-guild", "Unknown"),
        kill("unanswered", "Outage"),
        kill("checked", "Ranked", {
          rankLookup: {
            killId: "checked",
            checkedAt: "2026-09-22T10:00:00.000Z"
          }
        }),
        kill("already-ranked", "Ranked", { historicWorldRank: 7 })
      ],
      {
        Ranked: ranked("Ranked", 2),
        Rankless: { kind: "rankings", rows: [] },
        Unknown: {
          kind: "limitation",
          code: "not_found",
          guildNotFound: true
        },
        Outage: { kind: "limitation", code: "unavailable" }
      }
    );
    expect(recordHistoricRankLookups).toHaveBeenCalledTimes(1);
    // A checked kill with no rank is null, never 0, and one that could not be
    // checked is not written at all.
    expect(recordHistoricRankLookups).toHaveBeenCalledWith(
      [
        { killId: "ranked", rank: 2 },
        { killId: "rankless", rank: null },
        { killId: "unknown-guild", rank: null }
      ],
      expect.any(Date)
    );
    expect(totals).toMatchObject({
      dbCalls: 1,
      dbMaxCallName: "evidence.recordHistoricRankLookups"
    });
  });

  it("makes no call when no lookup was answered", async () => {
    const { recordHistoricRankLookups, totals } = await restore(
      [kill("unanswered", "Outage")],
      { Outage: { kind: "limitation", code: "unavailable" } }
    );
    expect(recordHistoricRankLookups).not.toHaveBeenCalled();
    expect(totals.dbCalls ?? 0).toBe(0);
  });

  it("still returns the ranks when the write fails", async () => {
    const { result } = await restore(
      [kill("ranked", "Ranked")],
      { Ranked: ranked("Ranked", 2) },
      vi.fn().mockRejectedValue(new Error("write_failed"))
    );
    expect(result.limitations).toEqual([]);
    // Still unchecked, so a later read asks and writes again.
    expect(result.kills).toMatchObject([
      { historicWorldRank: 2, rankLookup: { checkedAt: null } }
    ]);
  });
});
