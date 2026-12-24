import { describe, expect, it } from "vitest";

import type {
  ApplicantDossier,
  ApplicantDossierWipe
} from "./applicant-dossier";
import type { CharacterKey } from "./character-key";
import { dossierBossDetail, summariseDossierRaids } from "./dossier-detail";
import { compactDossierWipes, reportKey } from "./dossier-wipes";

type Boss = ApplicantDossier["raids"][number]["bosses"][number];
type KillBoss = Extract<Boss, { state: "kill" }>;
type FirstKill = KillBoss["firstKill"];

const people: CharacterKey[] = ["ryii", "ryan", "ryun"].map((name) => ({
  region: "eu",
  realm: "silvermoon",
  name
}));
const [ryii, ryan] = people as [CharacterKey, CharacterKey, CharacterKey];
const metadata = {
  bossId: "2602",
  bossName: "Queen Ansurek",
  bossOrder: 8,
  imageUrl: null
};
const url = (report: string) =>
  `https://www.warcraftlogs.com/reports/${report}`;

function dossierWith(boss: Boss): Pick<ApplicantDossier, "raids"> {
  return {
    raids: [
      {
        raidId: "1273",
        raidName: "Nerub-ar Palace",
        imageUrl: null,
        cuttingEdge: null,
        bosses: [boss]
      }
    ]
  };
}

function kill(killedAt: string, report: string | null, extra = {}): FirstKill {
  const reports =
    report === null
      ? []
      : [
          {
            reportUrl: url(report),
            source: "personal_log" as const,
            uploader: "Uploader",
            guild: null
          }
        ];
  return {
    killedAt,
    guild: null,
    historicWorldRank: null,
    reportUrl: report === null ? null : url(report),
    reportUrls: reports.map((item) => item.reportUrl),
    reports,
    characters: [ryii],
    parses: [],
    ...extra
  };
}

function wipe(
  attemptedAt: string,
  report: string,
  characters: readonly CharacterKey[]
): ApplicantDossierWipe {
  return {
    attemptedAt,
    reportUrl: url(report),
    source: "personal_log",
    uploader: null,
    guild: null,
    characters
  };
}

/** The wiped night a filter leads a boss with, as the page read it before. */
function leadOf(
  wipes: readonly Pick<
    ApplicantDossierWipe,
    "attemptedAt" | "reportUrl" | "characters"
  >[],
  visible: readonly CharacterKey[]
) {
  for (const item of wipes) {
    const characters = item.characters.filter((key) => visible.includes(key));
    if (characters.length > 0)
      return {
        attemptedAt: item.attemptedAt,
        reportUrl: item.reportUrl,
        characters
      };
  }
  return null;
}

const subsets = Array.from({ length: 8 }, (_, mask) =>
  people.filter((_person, index) => (mask >> index) & 1)
);

/** A small repeatable generator, so a failure names the same dossier again. */
function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

function randomPulls(random: (below: number) => number) {
  return Array.from({ length: 1 + random(14) }, (_, index) => {
    const at = new Date(
      Date.UTC(2025, 0, 14 + random(3), random(24), random(60), index)
    ).toISOString();
    const present = people.filter(() => random(2) === 1);
    return wipe(
      at,
      `report${random(3)}#fight=${index}`,
      present.length > 0 ? present : [ryii]
    );
  }).sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt));
}

/** The pulls PostgreSQL returns: each character's newest per night and report. */
function newestPerCharacter(pulls: readonly ApplicantDossierWipe[]) {
  const seen = new Set<string>();
  return pulls.flatMap((pull) => {
    const characters = pull.characters.filter((key) => {
      const id = `${key.name} ${pull.attemptedAt.slice(0, 10)} ${reportKey(pull.reportUrl)}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    return characters.length > 0 ? [{ ...pull, characters }] : [];
  });
}

describe("summariseDossierRaids", () => {
  it("keeps the lead wipe of every set of visible characters", () => {
    // Break caught: a boss whose shown character wiped on it reading as
    // hidden, or as another night, once older wipes left the dossier read.
    for (let seed = 1; seed <= 300; seed += 1) {
      const pulls = randomPulls(randomFrom(seed));
      const full = dossierWith({
        ...metadata,
        state: "wipe",
        wipe: pulls[0]!,
        wipes: pulls
      });
      const folded = compactDossierWipes(full).raids[0]!.bosses[0]!;
      const loaded = newestPerCharacter(pulls);
      const boss = summariseDossierRaids(
        dossierWith({
          ...metadata,
          state: "wipe",
          wipe: loaded[0]!,
          wipes: loaded
        })
      )[0]!.bosses[0]!;
      if (boss.state !== "wipe" || folded.state !== "wipe")
        throw new Error("expected_wipe_boss");
      expect(boss.latestWipes.length).toBeLessThanOrEqual(people.length);
      for (const visible of subsets)
        expect(leadOf(boss.latestWipes, visible), `seed ${seed}`).toEqual(
          leadOf(folded.wipes!, visible)
        );
    }
  });

  it("keeps the night but may list other characters where a kill splits a report's pulls", () => {
    // The one accepted difference of loading only the newest pull per night
    // and report: a kill in another log falls between two pulls of report
    // `main`, and `alt` overlaps it. Only who is listed may differ.
    const pulls = [
      wipe("2025-01-14T22:00:00.000Z", "main#fight=9", [ryan]),
      wipe("2025-01-14T20:40:00.000Z", "main#fight=5", [ryan]),
      wipe("2025-01-14T20:30:00.000Z", "alt#fight=4", [ryii]),
      wipe("2025-01-14T20:20:00.000Z", "main#fight=3", [ryii, people[2]!])
    ];
    const bossOf = (wipes: ApplicantDossierWipe[]) => {
      const boss = summariseDossierRaids(
        dossierWith({
          ...metadata,
          state: "kill",
          firstKill: kill("2025-01-14T21:00:00.000Z", "other#fight=1"),
          firstKills: [kill("2025-01-14T21:00:00.000Z", "other#fight=1")],
          bestParses: [],
          wipes
        })
      )[0]!.bosses[0]!;
      if (boss.state !== "kill") throw new Error("expected_kill_boss");
      return boss.latestWipes;
    };
    const visible = [ryii, people[2]!];
    const before = leadOf(bossOf(pulls), visible)!;
    const after = leadOf(bossOf(newestPerCharacter(pulls)), visible)!;

    expect(before.characters).toEqual(visible);
    expect(after.characters).toEqual([ryii]);
    expect(after.attemptedAt.slice(0, 10)).toBe(
      before.attemptedAt.slice(0, 10)
    );
  });

  it("sends each first kill once, without its reports or roster", () => {
    const early = kill("2025-01-07T21:00:00.000Z", null, {
      roster: { state: "not_loaded" }
    });
    const late = kill("2025-01-14T21:00:00.000Z", "main#fight=3");
    const [raid] = summariseDossierRaids(
      dossierWith({
        ...metadata,
        state: "kill",
        firstKill: early,
        firstKills: [late, early],
        bestParses: [],
        wipes: []
      })
    );
    const shared = {
      guild: null,
      historicWorldRank: null,
      characters: [ryii],
      parses: []
    };

    expect(raid!.bosses[0]).toEqual({
      ...metadata,
      state: "kill",
      bestParses: [],
      latestWipes: [],
      firstKills: [
        {
          ...shared,
          killedAt: late.killedAt,
          reportUrl: url("main#fight=3")
        },
        {
          ...shared,
          killedAt: early.killedAt,
          reportUrl: null,
          hasRoster: true
        }
      ]
    });
  });
});

describe("dossierBossDetail", () => {
  const roster = { state: "unavailable", reason: "not_read" } as const;
  const killBoss: Boss = {
    ...metadata,
    state: "kill",
    firstKill: kill("2025-01-14T21:00:00.000Z", "main#fight=3", { roster }),
    firstKills: [
      kill("2025-01-14T21:00:00.000Z", "main#fight=3", { roster }),
      kill("2025-01-07T21:00:00.000Z", null)
    ],
    bestParses: [],
    wipes: [
      wipe("2025-01-06T21:10:00.000Z", "main#fight=2", [ryii]),
      wipe("2025-01-06T21:00:00.000Z", "main#fight=1", [ryan])
    ]
  };

  it("lists the kills in the summary's order with their reports, rosters and folded wipes", () => {
    expect(dossierBossDetail(dossierWith(killBoss), "1273", "2602")).toEqual({
      kills: [
        {
          killedAt: "2025-01-14T21:00:00.000Z",
          reportUrl: url("main#fight=3"),
          reports: [
            {
              reportUrl: url("main#fight=3"),
              source: "personal_log",
              uploader: "Uploader",
              guild: null
            }
          ],
          roster
        },
        { killedAt: "2025-01-07T21:00:00.000Z", reportUrl: null, reports: [] }
      ],
      wipes: [wipe("2025-01-06T21:10:00.000Z", "main#fight=2", [ryii, ryan])]
    });
  });

  it("answers nothing for a boss with no evidence, or one not in the dossier", () => {
    const empty = dossierWith({ ...metadata, state: "no_logs" });
    expect(dossierBossDetail(empty, "1273", "2602")).toBeNull();
    expect(dossierBossDetail(empty, "1273", "1")).toBeNull();
    expect(dossierBossDetail(empty, "1", "2602")).toBeNull();
  });

  it("refuses to describe a roster nobody loaded", () => {
    expect(() =>
      dossierBossDetail(
        dossierWith({
          ...killBoss,
          firstKills: [
            kill("2025-01-14T21:00:00.000Z", null, {
              roster: { state: "not_loaded" }
            })
          ]
        }),
        "1273",
        "2602"
      )
    ).toThrow("dossier_boss_detail_roster_not_loaded");
  });
});
