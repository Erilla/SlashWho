import type { TierSearchSignals } from "@slashwho/database";
import {
  lookupRaidCurrentContentWindow,
  supportedRaidCatalogue
} from "@slashwho/domain";
import { describe, expect, it } from "vitest";

import {
  expectedTierSearchRequests,
  settledTierSearch,
  TIER_SEARCH_SETTLED_MS
} from "./tier-search-signals";

const HOUR = 60 * 60 * 1_000;
const at = new Date("2026-12-24T12:00:00.000Z");
const raid = (name: string) =>
  supportedRaidCatalogue().find((item) => item.raidName === name)!.raidId;
const eternalPalace = raid("The Eternal Palace");
const uldir = raid("Uldir");
const palaceKill = {
  raidName: "The Eternal Palace",
  bossName: "Queen Azshara",
  journalBossId: null
};

const emptySearch: NonNullable<TierSearchSignals["newestSearch"]> = {
  status: "complete",
  createdAt: new Date(at.getTime() - 48 * HOUR),
  currentVersion: true,
  wholeRankedWalk: true,
  attendanceOutcome: "complete",
  attendanceRequests: 0
};

const signals = (
  overrides: Partial<TierSearchSignals> = {}
): TierSearchSignals => ({
  key: { region: "eu", realm: "silvermoon", name: "ryii" },
  active: false,
  formerNameAddedAt: null,
  knownGuilds: 1,
  storedEncounters: [],
  newestSearch: emptySearch,
  attendanceSkipped: false,
  lastRequests: 8,
  lastAttendanceRequests: 0,
  ...overrides
});
const searched = (overrides: Partial<typeof emptySearch>) =>
  signals({ newestSearch: { ...emptySearch, ...overrides } });

describe("a tier search another would only repeat (#851)", () => {
  it("answers with when it was made, and when it stops answering", () => {
    expect(settledTierSearch(signals(), eternalPalace, at)).toEqual({
      searchedAt: emptySearch.createdAt,
      searchableAgainAt: new Date(
        emptySearch.createdAt.getTime() + TIER_SEARCH_SETTLED_MS
      )
    });
  });

  it("is not undone by evidence in another tier", () => {
    expect(
      settledTierSearch(signals({ storedEncounters: [palaceKill] }), uldir, at)
    ).not.toBeNull();
  });

  // Each of these looks settled and is not: a run could find something.
  it.each<[string, TierSearchSignals]>([
    ["was never searched", signals({ newestSearch: null })],
    ["stopped short", searched({ status: "partial" })],
    ["failed", searched({ status: "failed" })],
    ["is being collected", signals({ active: true })],
    [
      "has complete attendance but an unfinished ranked walk",
      signals({
        attendanceSkipped: true,
        newestSearch: { ...emptySearch, wholeRankedWalk: false }
      })
    ],
    ["had guilds walked", searched({ attendanceRequests: 12 })],
    ["left reports unread", searched({ attendanceOutcome: "unprovable" })],
    ["has no recorded cost", searched({ attendanceOutcome: null })],
    ["has no recorded request count", searched({ attendanceRequests: null })],
    ["was searched under older rules", searched({ currentVersion: false })],
    [
      "has since been placed in the tier",
      signals({ storedEncounters: [palaceKill] })
    ],
    [
      "has since been linked to a former name",
      signals({ formerNameAddedAt: new Date(at.getTime() - HOUR) })
    ],
    [
      "was searched too long ago",
      searched({ createdAt: new Date(at.getTime() - TIER_SEARCH_SETTLED_MS) })
    ],
    [
      "was searched within the spacing, which the reservation answers",
      searched({ createdAt: new Date(at.getTime() - 24 * HOUR + 1) })
    ]
  ])("searches again a character that %s", (_what, stored) => {
    expect(settledTierSearch(stored, eternalPalace, at)).toBeNull();
  });

  it("keeps a former name the search already knew", () => {
    expect(
      settledTierSearch(
        signals({ formerNameAddedAt: new Date(at.getTime() - 72 * HOUR) }),
        eternalPalace,
        at
      )
    ).not.toBeNull();
  });

  it("never settles a tier that was still open, or had only just closed", () => {
    const closed = Date.parse(
      lookupRaidCurrentContentWindow(eternalPalace)!.endsAt!
    );
    const press = (raidId: string, searchedAt: number) =>
      settledTierSearch(
        searched({ createdAt: new Date(searchedAt) }),
        raidId,
        new Date(searchedAt + 48 * HOUR)
      );
    expect(press(eternalPalace, closed - HOUR)).toBeNull();
    expect(
      press(eternalPalace, closed + TIER_SEARCH_SETTLED_MS - 1)
    ).toBeNull();
    expect(
      press(eternalPalace, closed + TIER_SEARCH_SETTLED_MS)
    ).not.toBeNull();

    const open = supportedRaidCatalogue().find(
      (item) => lookupRaidCurrentContentWindow(item.raidId)?.endsAt === null
    )!.raidId;
    expect(press(open, at.getTime() - 48 * HOUR)).toBeNull();
  });
});

describe("what a tier search is expected to cost (#851)", () => {
  const cost = (stored: TierSearchSignals | undefined) =>
    expectedTierSearchRequests(stored, eternalPalace);

  it("puts unmeasured searches between known short ones and guild walks", () => {
    const short = cost(signals({ lastRequests: 8 }));
    const unread = cost(undefined);
    const unmeasured = cost(
      signals({ newestSearch: null, lastRequests: null })
    );
    const walk = cost(
      signals({ lastRequests: null, storedEncounters: [palaceKill] })
    );
    const manyGuilds = cost(
      signals({
        lastRequests: null,
        knownGuilds: 5,
        storedEncounters: [palaceKill]
      })
    );
    expect(unread).toBe(unmeasured);
    expect(short).toBeLessThan(unmeasured);
    expect(unmeasured).toBeLessThan(walk);
    expect(walk).toBeLessThan(manyGuilds);
  });

  it("expects a search that reused an alt's walk to walk it itself", () => {
    const placed = { storedEncounters: [palaceKill], knownGuilds: 3 };
    expect(cost(signals({ ...placed, lastRequests: 2 }))).toBe(
      cost(signals({ ...placed, lastRequests: null }))
    );
    expect(cost(signals({ ...placed, lastRequests: 90 }))).toBe(90);
  });

  it("leaves out attendance the next search will not repeat", () => {
    expect(
      cost(
        signals({
          storedEncounters: [palaceKill],
          attendanceSkipped: true,
          lastRequests: 70,
          lastAttendanceRequests: 58
        })
      )
    ).toBe(12);
  });
});
