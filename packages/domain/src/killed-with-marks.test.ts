import { describe, expect, it } from "vitest";

import type { CharacterKey } from "./character-key";
import {
  collectKilledWithMarks,
  raiderIoLoggedEncounterUrl,
  type KilledWithRaiderIoKill,
  type KilledWithWarcraftLogsKill
} from "./killed-with-marks";

const eundariel: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "eundariel"
};
const ryii: CharacterKey = { region: "eu", realm: "silvermoon", name: "ryii" };
const method = { name: "Method", region: "eu", realm: "tarren-mill" } as const;
const casual = {
  name: "Seriously Casual",
  region: "eu",
  realm: "silvermoon"
} as const;

function raiderIo(
  overrides: Partial<KilledWithRaiderIoKill> = {}
): KilledWithRaiderIoKill {
  return {
    character: eundariel,
    raidSlug: "tier-mn-1",
    bossSlug: "midnight-falls",
    killedAt: "2026-07-20T17:25:57.000Z",
    guild: method,
    encounter: { state: "read", encounter: { guild: method } },
    ...overrides
  };
}

function warcraftLogs(
  overrides: Partial<KilledWithWarcraftLogsKill> = {}
): KilledWithWarcraftLogsKill {
  return {
    character: eundariel,
    killedAt: "2026-07-20T17:26:10.000Z",
    raidName: "March on Quel'Danas",
    bossName: "Midnight Falls",
    guild: method,
    ...overrides
  };
}

/** The characters each kill lists as already on a guild's night. */
function loggedNights(
  warcraftLogsKills: readonly KilledWithWarcraftLogsKill[],
  raiderIoKills: readonly KilledWithRaiderIoKill[] = [raiderIo()]
) {
  return collectKilledWithMarks(warcraftLogsKills, raiderIoKills).flatMap(
    (mark) => mark.kills.map((kill) => kill.loggedNights)
  );
}

describe("collectKilledWithMarks", () => {
  it("records the guild night a matching Warcraft Logs kill places it in", () => {
    expect(loggedNights([warcraftLogs()])).toEqual([
      [{ character: eundariel, guild: method }]
    ]);
  });

  it("keeps a matched kill, so the timeline decides if its night has a bar", () => {
    // One Warcraft Logs night in Method draws no bar, so the mark must still
    // be there for the timeline to draw (#924 review).
    const marks = collectKilledWithMarks([warcraftLogs()], [raiderIo()]);
    expect(marks.map((mark) => mark.date)).toEqual(["2026-07-20"]);
    expect(marks[0]!.kills[0]!.characters).toEqual([eundariel]);
  });

  it("places no night for a matching Warcraft Logs kill naming no guild", () => {
    expect(loggedNights([warcraftLogs({ guild: null })])).toEqual([[]]);
  });

  it("matches across the Warcraft Logs combined Midnight zone", () => {
    expect(loggedNights([warcraftLogs({ raidName: "VS / DR / MQD" })])).toEqual(
      [[{ character: eundariel, guild: method }]]
    );
  });

  it("matches a kill filed under a zone no raid is named for (#848)", () => {
    // Unmatched, the guild night the kill is already on was marked again.
    expect(
      loggedNights([warcraftLogs({ raidName: "Isle of Quel'Danas" })])
    ).toEqual([[{ character: eundariel, guild: method }]]);
  });

  it("matches a fight logged under a former name, attributed to the character", () => {
    // Warcraft Logs evidence for an alias is attributed to the dossier
    // character and only annotated with the logged name (#721).
    const alias = {
      ...warcraftLogs(),
      loggedAs: { ...eundariel, name: "eun" }
    };
    expect(loggedNights([alias])).toHaveLength(1);
    expect(loggedNights([alias])[0]).toHaveLength(1);
  });

  it("matches the character's canonical id, ignoring case", () => {
    expect(
      loggedNights([
        warcraftLogs({ character: { ...eundariel, name: "Eundariel" } })
      ])[0]
    ).toHaveLength(1);
  });

  it.each([
    ["another realm", { ...eundariel, realm: "draenor" }],
    ["another region", { ...eundariel, region: "us" as const }]
  ])(
    "does not match a same-named character on %s",
    (_where, elsewhere: CharacterKey) => {
      expect(loggedNights([warcraftLogs({ character: elsewhere })])).toEqual([
        []
      ]);
    }
  );

  it("marks an unmatched Raider.IO kill on its UTC night", () => {
    expect(collectKilledWithMarks([], [raiderIo()])).toEqual([
      {
        date: "2026-07-20",
        kills: [
          {
            raidName: "March on Quel'Danas",
            bossName: "Midnight Falls",
            killedAt: "2026-07-20T17:25:57.000Z",
            guild: method,
            characters: [eundariel],
            loggedNights: [],
            log: "read"
          }
        ]
      }
    ]);
  });

  it("does not match a Warcraft Logs kill on another UTC day", () => {
    const marks = collectKilledWithMarks(
      [warcraftLogs({ killedAt: "2026-07-21T00:05:00.000Z" })],
      [raiderIo({ killedAt: "2026-07-20T23:55:00.000Z" })]
    );
    expect(marks.map((mark) => mark.date)).toEqual(["2026-07-20"]);
    expect(marks[0]!.kills[0]!.loggedNights).toEqual([]);
  });

  it("does not match a different character's Warcraft Logs kill", () => {
    expect(loggedNights([warcraftLogs({ character: ryii })])).toEqual([[]]);
  });

  it("does not match a Warcraft Logs kill of another boss", () => {
    expect(
      loggedNights([
        warcraftLogs({
          raidName: "The Voidspire",
          bossName: "Vaelgor & Ezzorak"
        })
      ])
    ).toEqual([[]]);
  });

  it("keeps a kill Raider.IO names no guild for, with a null guild", () => {
    const marks = collectKilledWithMarks(
      [],
      [raiderIo({ guild: null, encounter: { state: "not_read" } })]
    );
    expect(marks[0]!.kills[0]).toMatchObject({ guild: null, log: "not_read" });
  });

  it("credits the guild on a read log over the kill list's", () => {
    const marks = collectKilledWithMarks(
      [],
      [
        raiderIo({
          guild: casual,
          encounter: { state: "read", encounter: { guild: method } }
        })
      ]
    );
    expect(marks[0]!.kills[0]!.guild).toEqual(method);
  });

  it("keeps a kill with no Raider.IO log, credited from its kill list", () => {
    const marks = collectKilledWithMarks(
      [],
      [raiderIo({ guild: casual, encounter: { state: "none" } })]
    );
    expect(marks[0]!.kills[0]).toMatchObject({ guild: casual, log: "none" });
  });

  it("stacks one night's kills into one mark, listing each boss and guild", () => {
    const marks = collectKilledWithMarks(
      [],
      [
        raiderIo({ killedAt: "2026-07-20T21:00:00.000Z" }),
        raiderIo({ character: ryii, killedAt: "2026-07-20T20:59:00.000Z" }),
        raiderIo({
          bossSlug: "vaelgor-ezzorak",
          killedAt: "2026-07-20T19:00:00.000Z",
          guild: casual,
          encounter: { state: "not_read" }
        }),
        raiderIo({ killedAt: "2026-07-27T20:00:00.000Z", character: ryii })
      ]
    );
    expect(marks.map((mark) => mark.date)).toEqual([
      "2026-07-20",
      "2026-07-27"
    ]);
    expect(marks[0]!.kills).toEqual([
      {
        raidName: "The Voidspire",
        bossName: "Vaelgor & Ezzorak",
        killedAt: "2026-07-20T19:00:00.000Z",
        guild: casual,
        characters: [eundariel],
        loggedNights: [],
        log: "not_read"
      },
      {
        raidName: "March on Quel'Danas",
        bossName: "Midnight Falls",
        killedAt: "2026-07-20T20:59:00.000Z",
        guild: method,
        characters: [eundariel, ryii],
        loggedNights: [],
        log: "read"
      }
    ]);
  });

  it("keeps one boss credited to two guilds on one night apart, in a fixed order", () => {
    const kills = [
      raiderIo(),
      raiderIo({
        character: ryii,
        guild: casual,
        encounter: { state: "read", encounter: { guild: casual } }
      })
    ];
    const forward = collectKilledWithMarks([], kills);
    expect(forward).toHaveLength(1);
    // Same time and boss, so ordered by guild identity: region, then realm.
    expect(forward[0]!.kills.map((kill) => kill.guild?.name)).toEqual([
      "Seriously Casual",
      "Method"
    ]);
    expect(collectKilledWithMarks([], [...kills].reverse())).toEqual(forward);
  });

  it("records each character's logged night on its own within a shared kill", () => {
    const marks = collectKilledWithMarks(
      [warcraftLogs()],
      [raiderIo(), raiderIo({ character: ryii })]
    );
    expect(marks[0]!.kills[0]).toMatchObject({
      characters: [eundariel, ryii],
      loggedNights: [{ character: eundariel, guild: method }]
    });
  });

  it("leaves out a boss the catalogue cannot place, and invalid times", () => {
    expect(
      collectKilledWithMarks(
        [],
        [
          raiderIo({ bossSlug: "not-a-boss" }),
          raiderIo({ killedAt: "not a time" })
        ]
      )
    ).toEqual([]);
  });
});

describe("Raider.IO log links (#926)", () => {
  const shown = {
    state: "available",
    members: [{ name: "Someone" }]
  } as const;
  const read = (
    loggedEncounterId: number | undefined,
    roster: NonNullable<
      Extract<
        KilledWithRaiderIoKill["encounter"],
        { state: "read" }
      >["encounter"]["roster"]
    > = shown,
    // Every other case confirms presence, so each tests its own condition.
    presenceChecked: boolean | "absent" = true
  ): KilledWithRaiderIoKill["encounter"] => ({
    state: "read",
    ...(loggedEncounterId === undefined ? {} : { loggedEncounterId }),
    ...(presenceChecked === "absent" ? {} : { presenceChecked }),
    encounter: { guild: method, roster }
  });
  const logUrl = (kill: KilledWithRaiderIoKill) =>
    collectKilledWithMarks([], [kill])[0]!.kills[0]!.logUrl;

  it("links a read log whose shown roster holds the character to its Raider.IO page", () => {
    expect(logUrl(raiderIo({ encounter: read(700_001) }))).toBe(
      "https://raider.io/raid-logged-encounters/tier-mn-1/700001"
    );
  });

  it("links no log the character was not confirmed on (#926)", () => {
    // Raider.IO's logged encounter is the boss's first kill, which can be
    // another team's. A kill taken on Raider.IO's attribution alone, with
    // the character's own Raider.IO id never found on the roster, is shown
    // but never linked.
    expect(
      logUrl(raiderIo({ encounter: read(700_001, shown, false) }))
    ).toBeUndefined();
    expect(
      logUrl(raiderIo({ encounter: read(700_001, shown, "absent") }))
    ).toBeUndefined();
  });

  it("links no private roster, nor one left with nobody to name", () => {
    expect(
      logUrl(raiderIo({ encounter: read(700_001, { state: "private" }) }))
    ).toBeUndefined();
    expect(
      logUrl(
        raiderIo({
          encounter: read(700_001, { state: "available", members: [] })
        })
      )
    ).toBeUndefined();
  });

  it("links no log that is not read or does not exist", () => {
    expect(
      logUrl(raiderIo({ encounter: { state: "not_read" } }))
    ).toBeUndefined();
    expect(logUrl(raiderIo({ encounter: { state: "none" } }))).toBeUndefined();
  });

  it("links nothing without an id or a roster to judge", () => {
    expect(logUrl(raiderIo({ encounter: read(undefined) }))).toBeUndefined();
    expect(
      logUrl(
        raiderIo({
          encounter: {
            state: "read",
            loggedEncounterId: 700_001,
            presenceChecked: true,
            encounter: { guild: method }
          }
        })
      )
    ).toBeUndefined();
    expect(logUrl(raiderIo({ encounter: read(0) }))).toBeUndefined();
  });

  it("builds no URL from a slug or id Raider.IO could not have given", () => {
    expect(raiderIoLoggedEncounterUrl("tier mn/1", 700_001)).toBeNull();
    expect(raiderIoLoggedEncounterUrl("../tier-mn-1", 700_001)).toBeNull();
    expect(raiderIoLoggedEncounterUrl("tier-mn-1", -1)).toBeNull();
    expect(raiderIoLoggedEncounterUrl("tier-mn-1", 1.5)).toBeNull();
    expect(raiderIoLoggedEncounterUrl("sanctum-of-domination", 700_009)).toBe(
      "https://raider.io/raid-logged-encounters/sanctum-of-domination/700009"
    );
  });

  it("links a shared kill to its earliest shown, confirmed log, whatever the order", () => {
    const kills = [
      raiderIo({
        killedAt: "2026-07-20T17:30:00.000Z",
        encounter: read(700_003)
      }),
      raiderIo({
        character: ryii,
        encounter: read(700_002, { state: "private" })
      }),
      // Earliest of all, but nobody found the character on it.
      raiderIo({
        character: { ...ryii, name: "unconfirmed" },
        killedAt: "2026-07-20T17:20:00.000Z",
        encounter: read(700_005, shown, false)
      }),
      raiderIo({
        character: { ...ryii, name: "other" },
        killedAt: "2026-07-20T17:28:00.000Z",
        encounter: read(700_004)
      })
    ];
    const forward = collectKilledWithMarks([], kills);
    expect(forward[0]!.kills).toHaveLength(1);
    expect(forward[0]!.kills[0]!.logUrl).toBe(
      "https://raider.io/raid-logged-encounters/tier-mn-1/700004"
    );
    expect(collectKilledWithMarks([], [...kills].reverse())).toEqual(forward);
  });
});
