import { describe, expect, it } from "vitest";

import { finishedTierZones, settledTierZonesFrom } from "./settled-tier-zones";
import { terminalTiersFrom } from "./terminal-tiers";

const settleMs = 7 * 24 * 60 * 60 * 1_000;
const at = new Date("2026-12-23T12:00:00.000Z");

// Stored under in-game instances; ranked in zones 44, 46 and 53.
const manaforge = {
  raidId: "2810",
  raidName: "Manaforge Omega",
  bossName: "Plexus Sentinel",
  killedAt: "2025-10-01T20:00:00.000Z"
};
const voidspire = {
  raidId: "2912",
  raidName: "The Voidspire",
  bossName: "Imperator Averzian",
  killedAt: "2026-05-01T20:00:00.000Z"
};
const abyss = {
  raidId: "3004",
  raidName: "The Venomous Abyss",
  bossName: "Nek'zali the Soulcoiler",
  killedAt: "2026-10-01T20:00:00.000Z"
};
/** After Manaforge Omega closed, so never asked for. */
const late = { ...manaforge, killedAt: "2026-07-01T20:00:00.000Z" };

const settled = (
  overrides: Partial<Parameters<typeof settledTierZonesFrom>[0]>
) =>
  settledTierZonesFrom({
    at,
    settleMs,
    kills: [manaforge],
    scanLimited: false,
    answered: [],
    troubled: [],
    collectedTierZones: new Map(),
    ...overrides
  });

describe("finishedTierZones", () => {
  it("dates a zone by its newest kill inside the content window", () => {
    expect([...finishedTierZones([manaforge, late], at, settleMs)]).toEqual([
      [
        "44",
        {
          asked: {
            zone: { zoneId: 44, zoneName: "Manaforge Omega" },
            latestKilledAt: manaforge.killedAt
          }
        }
      ]
    ]);
  });

  it("leaves out a zone still open, or closed for less than the settle period", () => {
    const keys = (now: string) => [
      ...finishedTierZones([voidspire, abyss], new Date(now), settleMs).keys()
    ];
    // Zone 46 closed on 2026-08-19 at 23:00; zone 53 has not.
    expect(keys("2026-08-26T22:00:00.000Z")).toEqual([]);
    expect(keys("2026-08-26T23:00:00.000Z")).toEqual(["46"]);
  });

  it.each([
    ["is newer than the settle period", "2026-12-20T00:00:00.000Z"],
    ["cannot be dated", "not a date"]
  ])("holds a zone open for a kill that %s", (_name, killedAt) => {
    for (const kills of [
      [manaforge, { ...manaforge, killedAt }],
      [{ ...manaforge, killedAt }, manaforge]
    ])
      expect([...finishedTierZones(kills, at, settleMs)]).toEqual([]);
  });

  it("ignores dungeons and raids nobody has catalogued", () => {
    expect([
      ...finishedTierZones(
        [
          { ...manaforge, raidId: "9001", raidName: "A Raid Nobody Knows" },
          { ...manaforge, raidId: "45", raidName: "Mythic+ Season 2" }
        ].map((kill) => ({ ...kill, bossName: "Nobody" })),
        at,
        settleMs
      )
    ]).toEqual([]);
  });
});

describe("settledTierZonesFrom", () => {
  // Break caught: `history_limit` is permanent, so with no mark after a
  // limited scan the same empty zone was asked for on every run.
  it.each([false, true])(
    "settles an answered zone, stored rows or not (scan limited: %s)",
    (scanLimited) => {
      expect(settled({ scanLimited, answered: ["44"] })).toEqual(["44"]);
    }
  );

  it.each([false, true])(
    "never settles a troubled or unasked zone (scan limited: %s)",
    (scanLimited) => {
      expect(settled({ scanLimited })).toEqual([]);
      expect(
        settled({ scanLimited, answered: ["44"], troubled: ["44"] })
      ).toEqual([]);
    }
  );

  it("settles a zone whose rows were read since its newest kill", () => {
    const collected = (time: string) =>
      settled({
        scanLimited: true,
        kills: [manaforge, late],
        collectedTierZones: new Map([["44", time]])
      });
    expect(collected("2025-10-02T00:00:00.000Z")).toEqual(["44"]);
    expect(collected("2025-09-30T00:00:00.000Z")).toEqual([]);
  });

  it("settles a zone never worth asking only after a finished scan", () => {
    expect(settled({ kills: [late] })).toEqual(["44"]);
    expect(settled({ kills: [late], scanLimited: true })).toEqual([]);
  });

  it("never settles an open zone, though it answered", () => {
    expect(settled({ kills: [abyss], answered: ["53"] })).toEqual([]);
  });
});

describe("terminalTiersFrom with settled zones (#978)", () => {
  const marks = (scanLimitation: string | null) =>
    terminalTiersFrom({
      at,
      settleMs,
      kills: [voidspire],
      scanSkipped: false,
      scanLimitation,
      troubledRaidIds: { parses: [], tierBests: [] },
      settledTierZones: ["44"]
    });

  it("marks them alone when the scan was limited", () => {
    expect(marks("history_limit")).toEqual([
      { raidId: "44", domain: "tier_bests" }
    ]);
  });

  it("adds them to what a finished scan settles", () => {
    expect(marks(null)).toEqual([
      { raidId: "2912", domain: "kills" },
      { raidId: "2912", domain: "parses" },
      { raidId: "44", domain: "tier_bests" },
      { raidId: "46", domain: "tier_bests" }
    ]);
  });
});
