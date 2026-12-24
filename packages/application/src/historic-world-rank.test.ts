import { describe, expect, it } from "vitest";

import {
  historicWorldRankForKill,
  raiderIoRankingRequest,
  rankingRequestKey
} from "./historic-world-rank";

// Synthetic guild: this repository is public.
const guild = { name: "Fixture Guild Alfa", realm: "silvermoon" };

function killIn(raidName: string, bossName: string) {
  return { raidName, bossName, killedAt: "2026-04-23T19:12:06.359Z", guild };
}

describe("a kill in a zone no raid is named for (#848)", () => {
  it.each([
    ["Isle of Quel'Danas", "Midnight Falls", "tier-mn-1", "midnight-falls"],
    ["Ny'alotha", "Queen Azshara", "the-eternal-palace", "queen-azshara"],
    [
      "Zuldazar",
      "Lady Jaina Proudmoore",
      "battle-of-dazaralor",
      "lady-jaina-proudmoore"
    ]
  ])("is asked about and ranked: %s / %s", (raid, boss, raidSlug, bossSlug) => {
    const kill = killIn(raid, boss);
    expect(raiderIoRankingRequest(kill, "eu")).toEqual({
      raidSlug,
      bossSlug,
      guild: { ...guild, region: "eu" }
    });
    const row = {
      bossSlug,
      rank: 147,
      guildName: guild.name,
      guildRealm: guild.realm,
      guildRegion: "eu",
      firstDefeated: "2026-04-23T19:12:06.000Z"
    };
    expect(historicWorldRankForKill(kill, "eu", [row])).toBe(147);
    // The guild's answer covers the whole raid; another boss lends no rank.
    expect(
      historicWorldRankForKill(kill, "eu", [{ ...row, bossSlug: "opulence" }])
    ).toBeNull();
  });

  it("shares one request with the same guild's kills under the raid's own name", () => {
    const keys = [
      killIn("Isle of Quel'Danas", "Midnight Falls"),
      killIn("VS / DR / MQD", "Belo'ren, Child of Al'ar"),
      killIn("March on Quel'Danas", "Midnight Falls")
    ].map((kill) => rankingRequestKey(raiderIoRankingRequest(kill, "eu")!));
    expect(new Set(keys).size).toBe(1);
  });

  it("asks nothing about a boss no one raid claims", () => {
    expect(raiderIoRankingRequest(killIn("Ny'alotha", "Grong"), "eu")).toBe(
      null
    );
  });
});
