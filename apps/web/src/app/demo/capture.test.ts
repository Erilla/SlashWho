import type { ApplicantDossier, CharacterKey } from "@slashwho/contracts";
import { describe, expect, it } from "vitest";

import {
  characterId,
  evidenceFilter,
  filterBoss
} from "../../lib/character-visibility";
import { killsInOrder } from "../../lib/dossier-kills";
import { bossEvidence, initialDossier, leadingKills } from "./capture";
import captured from "./ryii-dossier.json";

const dossier = captured as unknown as ApplicantDossier;
type Boss = ApplicantDossier["raids"][number]["bosses"][number];
type Kill = Extract<Boss, { state: "kill" }>["firstKills"][number];

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});
const kill = (day: number, ...names: string[]): Kill => ({
  killedAt: `2026-01-0${day}T20:00:00.000Z`,
  guild: null,
  historicWorldRank: null,
  reportUrl: null,
  characters: names.map(key),
  parses: []
});

/** All a boss's closed card draws from its kills. */
function closedCard(boss: ReturnType<typeof filterBoss>) {
  return boss.state === "kill"
    ? { ...boss, firstKills: [killsInOrder(boss.firstKills)[0]] }
    : boss;
}

describe("leadingKills", () => {
  it("keeps each character's earliest kill, in the order they were sent", () => {
    const kills = [
      kill(4, "aldwin", "brenna", "corvane"),
      kill(3, "aldwin", "brenna"),
      kill(2, "aldwin"),
      kill(1, "aldwin")
    ];
    expect(leadingKills(kills)).toEqual([kills[0], kills[1], kills[3]]);
  });

  it("keeps the earliest kill even when it names nobody", () => {
    const kills = [kill(2, "aldwin"), kill(1)];
    expect(leadingKills(kills)).toEqual(kills);
  });
});

describe("the demo capture", () => {
  const bosses = dossier.raids.flatMap((raid, raidIndex) =>
    raid.bosses.map((boss, bossIndex) => ({
      raidId: raid.raidId,
      boss,
      sent: initialDossier.raids[raidIndex]!.bosses[bossIndex]!
    }))
  );

  it("draws every closed card as the whole capture does, whoever is hidden", () => {
    // Break caught: a kill left out of the first load that some choice of
    // characters would have led its card with.
    const listed = dossier.characters.filter(({ excluded }) => !excluded);
    for (let hidden = 0; hidden < 2 ** listed.length; hidden++) {
      const filter = evidenceFilter(
        dossier.characters,
        new Set(
          listed
            .filter((_, index) => hidden & (1 << index))
            .map((character) => characterId(character.key))
        )
      );
      for (const { boss, sent } of bosses) {
        const expected = JSON.stringify(closedCard(filterBoss(boss, filter)));
        const actual = JSON.stringify(closedCard(filterBoss(sent, filter)));
        if (actual !== expected)
          throw new Error(`${boss.bossName} differs for filter ${hidden}`);
      }
    }
  }, 30_000);

  it("keeps what the section navigation and the open panels' filter ask of a boss", () => {
    for (const { boss, sent } of bosses) {
      if (boss.state !== "kill" || sent.state !== "kill") continue;
      expect(sent.firstKills.some((item) => item.reportUrl !== null)).toBe(
        boss.firstKills.some((item) => item.reportUrl !== null)
      );
      // An open panel renders again when someone named on its boss is hidden,
      // so nobody may be named only on the kills that are left out.
      const names = (from: typeof boss) =>
        new Set(
          [
            ...from.firstKills.flatMap(({ parses }) => parses),
            ...from.bestParses
          ].map(({ character }) => character)
        );
      expect(names(sent)).toEqual(names(boss));
    }
  });

  it("serves every captured kill with its boss's evidence", () => {
    for (const { raidId, boss } of bosses) {
      const evidence = bossEvidence(raidId, boss.bossId);
      if (boss.state !== "kill" && boss.state !== "wipe") {
        expect(evidence).toBeNull();
        continue;
      }
      expect(evidence!.firstKills).toEqual(
        boss.state === "kill" ? boss.firstKills : []
      );
      expect(evidence!.publishedVersion).toBe(dossier.publishedVersion);
    }
  });
});
