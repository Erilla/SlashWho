import { expect, it } from "vitest";

import stored from "../../../tests/fixtures/warcraftlogs/stored-zone-bosses.json";
import { isNonRaidZone } from "./dungeon-catalogue";
import {
  lookupRaidByName,
  lookupRaidEncounterForEvidence,
  lookupRaidForEvidence,
  raidTierConclusionForEvidence
} from "./raid-catalogue";
import { lookupRaiderIoBoss } from "./raiderio-boss";

// Every zone and boss pair stored on `test` on 2026-12-24, with the raid it is
// placed in. Pinned by name, so a catalogue change that moves a real kill to
// another raid, or stops placing it, fails here. `null` is a pair no raid
// claims: dungeon bosses, and a few the catalogue cannot place yet.
it.each(
  Object.entries(stored as Record<string, Record<string, string | null>>)
)("places every boss stored under %s", (raidName, bosses) => {
  expect(
    Object.fromEntries(
      Object.keys(bosses).map((bossName) => [
        bossName,
        lookupRaidForEvidence({ raidName, bossName, journalBossId: null })
          ?.raidName ?? null
      ])
    )
  ).toEqual(bosses);
});

it.each(
  Object.entries(stored as Record<string, Record<string, string | null>>)
)(
  "asks Raider.IO about every boss stored under %s in the raid it is placed in",
  (raidName, bosses) => {
    for (const [bossName, placedIn] of Object.entries(bosses)) {
      const expected =
        placedIn === null || isNonRaidZone(raidName, bossName)
          ? undefined
          : (lookupRaidByName(placedIn)!.raiderIoRaidSlug ?? undefined);
      expect(lookupRaiderIoBoss(raidName, bossName)?.raidSlug, bossName).toBe(
        expected
      );
    }
  }
);

it.each(["The Eternal Palace", "Ny'alotha", "Mythic+ Dungeons"])(
  "places Za'qul in The Eternal Palace when filed under %s (#847)",
  (raidName) => {
    const evidence = { raidName, bossName: "Za'qul", journalBossId: null };
    expect(lookupRaidEncounterForEvidence(evidence)?.bossId).toBe("2349");
    expect(
      raidTierConclusionForEvidence(evidence, new Date("2026-12-24"))
    ).toBe("concluded");
  }
);

it("never moves Za'qul out of another named raid", () => {
  // A named raid of another tier wins over the boss, so the kill stays
  // unmatched rather than changing tier. That raid has closed all the same.
  const evidence = {
    raidName: "Battle of Dazar'alor",
    bossName: "Za'qul",
    journalBossId: null
  };
  expect(lookupRaidEncounterForEvidence(evidence)).toBeNull();
  expect(lookupRaidForEvidence(evidence)?.raidName).toBe(
    "Battle of Dazar'alor"
  );
});
