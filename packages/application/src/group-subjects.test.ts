import { describe, expect, it, vi } from "vitest";
import type { CharacterKey, DiscoverySource } from "@slashwho/domain";
import {
  CONNECTION_MERGE_TTL_DAYS,
  groupMemberFacts,
  groupPageMakers,
  rejectedPairKey
} from "@slashwho/domain";
import {
  pageMembers,
  resolveGroupSubjects,
  type GroupGraph
} from "./group-subjects";

const key = (name: string): CharacterKey => ({
  region: "eu",
  realm: "draenor",
  name
});

function graph(
  overrides: Partial<GroupGraph> & {
    names: string[];
    links: GroupGraph["links"];
  }
): GroupGraph {
  const characters = new Map(
    overrides.names.map((name) => [
      name,
      {
        key: key(name),
        displayName: name,
        className: "Mage",
        level: 80,
        raiderIoUrl: "x"
      }
    ])
  );
  return {
    characters,
    idOf: (k) => (characters.has(k.name) ? k.name : undefined),
    groupOf:
      overrides.groupOf ?? new Map(overrides.names.map((name) => [name, "g"])),
    links: overrides.links,
    manual: overrides.manual ?? [],
    undiscoveredManualTargets: overrides.undiscoveredManualTargets ?? [],
    discoveredExclusions: overrides.discoveredExclusions ?? [],
    suppressed: overrides.suppressed ?? new Set(),
    warcraftLogsIds: overrides.warcraftLogsIds ?? new Map(),
    sharedIdentity: overrides.sharedIdentity ?? ((id) => new Set([id])),
    latestSnapshot: overrides.latestSnapshot ?? new Map(),
    snapshotMembers: overrides.snapshotMembers ?? new Map(),
    snapshotSources: overrides.snapshotSources ?? new Map(),
    rejectedPairs: overrides.rejectedPairs ?? new Set(),
    expiredOwnLinks: overrides.expiredOwnLinks ?? new Map()
  };
}

describe("page members", () => {
  it.each(["fingerprint", "manual"] as const)(
    "keeps a committed claimed label above an older %s path after a lost write",
    (strength) => {
      const g = graph({
        names: ["o", "a"],
        links: [{ a: "o", b: "a", strength }],
        snapshotMembers: new Map([["o", ["o", "a"]]]),
        snapshotSources: new Map([["o", new Map([["a", "claimed"]])]])
      });
      const subjects = resolveGroupSubjects(key("o"), g, {
        DOSSIER_CHARACTER_CEILING: 50
      })!;
      expect(subjects.selected[1]!.source).toBe("claimed");
    }
  );
  it("a reviewer row on an alias prevents an application label on the merged manual row", () => {
    const g = graph({
      names: ["o", "a", "b"],
      links: [
        { a: "o", b: "a", strength: "manual" },
        { a: "o", b: "b", strength: "manual" }
      ],
      manual: [
        {
          makerId: "o",
          targetId: "a",
          excluded: false,
          origin: "applicant_sheet"
        },
        { makerId: "o", targetId: "b", excluded: false, origin: "reviewer" }
      ],
      warcraftLogsIds: new Map([
        ["a", 42],
        ["b", 42]
      ])
    });
    const row = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!.selected[1]!;
    expect(row.source).toBe("manually_added");
    expect(row.origin).toBeUndefined();
    expect(row.hasManualConnection).toBe(true);
  });
  it("keeps Remove on a merged identity when its alias has the manual row", () => {
    const g = graph({
      names: ["o", "a", "b"],
      links: [
        { a: "o", b: "a", strength: "raiderio" },
        { a: "o", b: "b", strength: "manual" }
      ],
      manual: [{ makerId: "o", targetId: "b", excluded: false }],
      warcraftLogsIds: new Map([
        ["a", 42],
        ["b", 42]
      ])
    });
    expect(
      resolveGroupSubjects(key("o"), g, { DOSSIER_CHARACTER_CEILING: 50 })!
        .selected[1]
    ).toMatchObject({
      key: key("a"),
      source: "claimed",
      hasManualConnection: true
    });
  });
  it("folds snapshot members in without a path and keeps their labels", () => {
    const g = graph({
      names: ["o", "a"],
      groupOf: new Map([["o", "g"]]),
      links: [],
      snapshotMembers: new Map([["o", ["o", "a"]]]),
      snapshotSources: new Map([["o", new Map([["a", "claimed"]])]])
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.selected.map((c) => [c.key.name, c.source])).toEqual([
      ["o", "input"],
      ["a", "claimed"]
    ]);
  });
  it("labels applicant-only manual paths and retains the removal flag on provider paths", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "manual" }],
      manual: [
        {
          makerId: "o",
          targetId: "a",
          excluded: false,
          origin: "applicant_sheet"
        }
      ]
    });
    expect(
      resolveGroupSubjects(key("o"), g, { DOSSIER_CHARACTER_CEILING: 50 })!
        .selected[1]
    ).toMatchObject({
      source: "manually_added",
      origin: "application",
      hasManualConnection: true
    });
    const provider = {
      ...g,
      links: [...g.links, { a: "o", b: "a", strength: "raiderio" as const }]
    };
    expect(
      resolveGroupSubjects(key("o"), provider, {
        DOSSIER_CHARACTER_CEILING: 50
      })!.selected[1]
    ).toMatchObject({ source: "claimed", hasManualConnection: true });
  });
  it("labels a bot-only manual path as coming from an application", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "manual" }],
      manual: [{ makerId: "o", targetId: "a", excluded: false, origin: "bot" }]
    });
    expect(
      resolveGroupSubjects(key("o"), g, { DOSSIER_CHARACTER_CEILING: 50 })!
        .selected[1]
    ).toMatchObject({
      source: "manually_added",
      origin: "application",
      hasManualConnection: true
    });
  });
  it("never walks through a suppressed character", () => {
    const g = graph({
      names: ["o", "s", "x"],
      links: [
        { a: "o", b: "s", strength: "raiderio" },
        { a: "s", b: "x", strength: "raiderio" }
      ],
      suppressed: new Set(["s"])
    });
    expect([...pageMembers("o", g)].sort()).toEqual(["o"]);
  });

  it("returns just the origin when it has no group assignment, without walking ungrouped links", () => {
    // Both ends of the link are absent from `groupOf`. The old code compared
    // `undefined !== undefined`, which is false, so it never skipped the
    // link and walked into `y` anyway. The guard must short-circuit first.
    const g = graph({
      names: ["o", "y"],
      links: [{ a: "o", b: "y", strength: "raiderio" }],
      groupOf: new Map()
    });
    expect([...pageMembers("o", g)]).toEqual(["o"]);
  });

  it("never folds in a snapshot member rejected against a page member (#903)", () => {
    // O's own snapshot still holds X after "Not the same person" cut X from
    // O's page: the links no longer reach X, and the fold-in must not either.
    const g = graph({
      names: ["o", "a", "x", "y"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      snapshotMembers: new Map([["o", ["o", "a", "x", "y"]]]),
      rejectedPairs: new Set([rejectedPairKey("x", "a")])
    });
    expect([...pageMembers("o", g)].sort()).toEqual(["a", "o", "y"]);
  });

  it("keeps an expired link's far end on its observer's page only, never as a maker (#903)", () => {
    // o observed k long ago; the link no longer counts, so k is in no group
    // with o. k stays on o's page, and on no other member's.
    const g = graph({
      names: ["o", "a", "k", "s", "x"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      groupOf: new Map([
        ["o", "g"],
        ["a", "g"],
        ["k", "gk"],
        ["s", "gs"],
        ["x", "gx"]
      ]),
      suppressed: new Set(["s"]),
      rejectedPairs: new Set([rejectedPairKey("x", "o")]),
      expiredOwnLinks: new Map([
        [
          "o",
          [
            { farEnd: "k", strength: "fingerprint" },
            { farEnd: "s", strength: "raiderio" },
            { farEnd: "x", strength: "raiderio" }
          ]
        ]
      ])
    });
    expect([...pageMembers("o", g)].sort()).toEqual(["a", "k", "o"]);
    expect([...pageMembers("a", g)].sort()).toEqual(["a", "o"]);
    expect([...groupPageMakers("o", g)].sort()).toEqual(["a", "o"]);
    // Labelled by its own expired link, so never "unreachable".
    const logged: unknown[] = [];
    const subjects = resolveGroupSubjects(
      key("o"),
      g,
      { DOSSIER_CHARACTER_CEILING: 50 },
      { info: (value) => logged.push(value) }
    )!;
    expect(
      subjects.selected.find((subject) => subject.key.name === "k")?.source
    ).toBe("fingerprint");
    expect(logged).toEqual([]);
  });

  it("lets an expired link label its own far end only, never another member (#903)", () => {
    // o-m fingerprint and m-e Raider.IO are live; o-e Raider.IO expired.
    // m's only live path is fingerprint-derived; e takes its expired link's
    // stronger label.
    const g = graph({
      names: ["o", "m", "e"],
      links: [
        { a: "o", b: "m", strength: "fingerprint" },
        { a: "m", b: "e", strength: "raiderio" }
      ],
      expiredOwnLinks: new Map([["o", [{ farEnd: "e", strength: "raiderio" }]]])
    });
    const labels = Object.fromEntries(
      resolveGroupSubjects(key("o"), g, {
        DOSSIER_CHARACTER_CEILING: 50
      })!.selected.map((subject) => [subject.key.name, subject.source])
    );
    expect(labels).toMatchObject({ m: "fingerprint", e: "claimed" });
  });

  it("never weakens a far end's live label to its expired link's (#903)", () => {
    // o-e is live Raider.IO and o's own o-e fingerprint observation expired:
    // e stays "claimed".
    const g = graph({
      names: ["o", "e"],
      links: [{ a: "o", b: "e", strength: "raiderio" }],
      expiredOwnLinks: new Map([
        ["o", [{ farEnd: "e", strength: "fingerprint" }]]
      ])
    });
    const e = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!.selected.find((subject) => subject.key.name === "e");
    expect(e?.source).toBe("claimed");
  });

  it("checks the fold-in against the origin itself", () => {
    const g = graph({
      names: ["o", "x"],
      links: [],
      snapshotMembers: new Map([["o", ["o", "x"]]]),
      rejectedPairs: new Set([rejectedPairKey("o", "x")])
    });
    expect([...pageMembers("o", g)]).toEqual(["o"]);
  });
});

describe("resolveGroupSubjects", () => {
  it("never folds a suppressed snapshot member into rows, research or freshness facts", () => {
    const g = graph({
      names: ["o", "c"],
      links: [],
      suppressed: new Set(["c"]),
      snapshotMembers: new Map([["o", ["o", "c"]]]),
      snapshotSources: new Map([["o", new Map([["c", "claimed"]])]]),
      latestSnapshot: new Map([
        ["o", { state: "complete", limitationCode: null }],
        ["c", { state: "partial", limitationCode: "privacy_hidden" }]
      ])
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.selected.map((row) => row.key.name)).toEqual(["o"]);
    expect(subjects.research).toEqual({
      state: "complete",
      limitationCodes: []
    });
    expect(
      groupMemberFacts(
        { graph: g, runs: [{ rootKey: key("c") }], sweepStates: [] },
        key("o")
      ).runs
    ).toEqual([]);
  });

  it("reports explicit removal facts for roots, reverse manual paths and pending targets", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "manual" }],
      manual: [{ makerId: "a", targetId: "o", excluded: false }],
      undiscoveredManualTargets: [
        { makerId: "o", targetKey: key("pending"), excluded: false }
      ]
    });
    const rows = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!.selected;
    expect(rows.map((row) => [row.key.name, row.hasManualConnection])).toEqual([
      ["o", true],
      ["a", false],
      ["pending", true]
    ]);
    expect(
      resolveGroupSubjects(key("o"), graph({ names: ["o"], links: [] }), {
        DOSSIER_CHARACTER_CEILING: 50
      })!.selected[0]!.hasManualConnection
    ).toBe(false);
  });

  it("uses the newest page member snapshot for a fallback label, ignoring suppressed roots", () => {
    const g = graph({
      names: ["o", "a", "b", "s", "x"],
      links: [
        { a: "o", b: "a", strength: "manual" },
        { a: "o", b: "b", strength: "manual" }
      ],
      suppressed: new Set(["s"]),
      snapshotMembers: new Map([["o", ["o", "x"]]]),
      snapshotSources: new Map<string, ReadonlyMap<string, DiscoverySource>>([
        ["s", new Map([["x", "declared_main"]])],
        ["a", new Map([["x", "claimed"]])],
        ["b", new Map([["x", "profile_guess"]])]
      ]),
      latestSnapshot: new Map([
        [
          "a",
          {
            state: "complete",
            limitationCode: null,
            refreshedAt: new Date("2026-01-01")
          }
        ],
        [
          "b",
          {
            state: "complete",
            limitationCode: null,
            refreshedAt: new Date("2026-02-01")
          }
        ],
        [
          "s",
          {
            state: "complete",
            limitationCode: null,
            refreshedAt: new Date("2026-03-01")
          }
        ]
      ])
    });
    expect(
      resolveGroupSubjects(key("o"), g, {
        DOSSIER_CHARACTER_CEILING: 50
      })!.selected.find((row) => row.key.name === "x")!.source
    ).toBe("profile_guess");
  });

  it("logs only unreachable members outside O's snapshot and weakened live paths", () => {
    const logger = { info: vi.fn() };
    const g = graph({
      names: ["o", "a"],
      links: [],
      snapshotMembers: new Map([["o", ["o", "a"]]]),
      snapshotSources: new Map([["o", new Map([["a", "claimed"]])]])
    });
    resolveGroupSubjects(
      key("o"),
      g,
      { DOSSIER_CHARACTER_CEILING: 50 },
      logger
    );
    expect(logger.info).not.toHaveBeenCalled();
    resolveGroupSubjects(
      key("o"),
      { ...g, snapshotSources: new Map() },
      { DOSSIER_CHARACTER_CEILING: 50 },
      logger
    );
    expect(logger.info).toHaveBeenCalledExactlyOnceWith({
      event: "group_member_unreachable"
    });
    logger.info.mockClear();
    resolveGroupSubjects(
      key("o"),
      { ...g, links: [{ a: "o", b: "a", strength: "manual" }] },
      { DOSSIER_CHARACTER_CEILING: 50 },
      logger
    );
    expect(logger.info).toHaveBeenCalledExactlyOnceWith({
      event: "group_label_weakened"
    });
  });

  it("labels the opened character as today's root and others by path", () => {
    const g = graph({
      names: ["o", "f", "c"],
      links: [
        { a: "o", b: "f", strength: "fingerprint" },
        { a: "f", b: "c", strength: "raiderio" }
      ]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(
      subjects.selected.map((subject) => [subject.key.name, subject.source])
    ).toEqual([
      ["o", "input"],
      ["c", "fingerprint"],
      ["f", "fingerprint"]
    ]);
  });

  it("greys a character any page member excluded, but never the opened one, and ignores self-exclusions", () => {
    const g = graph({
      names: ["o", "a", "b"],
      links: [
        { a: "o", b: "a", strength: "raiderio" },
        { a: "o", b: "b", strength: "raiderio" }
      ],
      discoveredExclusions: [
        { makerId: "a", targetId: "b" },
        { makerId: "a", targetId: "o" },
        { makerId: "b", targetId: "b" }
      ]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.excluded.map((subject) => subject.key.name)).toEqual(["b"]);
    expect(subjects.selected.map((subject) => subject.key.name)).toContain("o");
  });

  it("takes research state from page members' snapshots, complete only if O has its own", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      latestSnapshot: new Map([
        ["a", { state: "partial", limitationCode: "privacy_hidden" }]
      ])
    });
    expect(
      resolveGroupSubjects(key("o"), g, { DOSSIER_CHARACTER_CEILING: 50 })!
        .research
    ).toEqual({ state: "partial", limitationCodes: ["privacy_hidden"] });
  });

  it("caps at the ceiling and returns the rest as skipped", () => {
    const g = graph({
      names: ["o", "a", "b"],
      links: [
        { a: "o", b: "a", strength: "raiderio" },
        { a: "o", b: "b", strength: "raiderio" }
      ]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 2
    })!;
    expect(subjects.selected).toHaveLength(2);
    expect(subjects.skipped).toHaveLength(1);
  });

  it("keeps a character whose only exclusion is a self-exclusion (distinct from the b→b case, which is also excluded by a→b)", () => {
    const g = graph({
      names: ["o", "a", "a2"],
      links: [
        { a: "o", b: "a", strength: "raiderio" },
        { a: "o", b: "a2", strength: "raiderio" }
      ],
      discoveredExclusions: [{ makerId: "a", targetId: "a2" }],
      sharedIdentity: (id) =>
        id === "a" || id === "a2" ? new Set(["a", "a2"]) : new Set([id])
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.excluded).toEqual([]);
    expect(subjects.selected.map((subject) => subject.key.name)).toContain(
      "a2"
    );
  });

  it("marks research complete when every page member's latest snapshot is complete, including O's own", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      latestSnapshot: new Map([
        ["o", { state: "complete", limitationCode: null }],
        ["a", { state: "complete", limitationCode: null }]
      ])
    });
    expect(
      resolveGroupSubjects(key("o"), g, { DOSSIER_CHARACTER_CEILING: 50 })!
        .research
    ).toEqual({ state: "complete", limitationCodes: [] });
  });

  it("marks research partial when O is complete but another page member is partial, surfacing that member's code", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      latestSnapshot: new Map([
        ["o", { state: "complete", limitationCode: null }],
        ["a", { state: "partial", limitationCode: "privacy_hidden" }]
      ])
    });
    expect(
      resolveGroupSubjects(key("o"), g, { DOSSIER_CHARACTER_CEILING: 50 })!
        .research
    ).toEqual({ state: "partial", limitationCodes: ["privacy_hidden"] });
  });

  it("labels a Raider.IO path as claimed", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "raiderio" }]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(
      subjects.selected.find((subject) => subject.key.name === "a")?.source
    ).toBe("claimed");
  });

  it("labels a manual-only path as manually_added", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "manual" }]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(
      subjects.selected.find((subject) => subject.key.name === "a")?.source
    ).toBe("manually_added");
  });

  it("labels a character reached through a fingerprint bridge, not a raiderio path blocked by a suppressed character", () => {
    // o-s-x is all raiderio, but s is suppressed, so that path is blocked.
    // o-x is a direct fingerprint link. A regression that hands
    // `pathStrengths` the whole, unfiltered link list (rather than the
    // links filtered down to page members) would still see the o-s-x
    // raiderio path and mislabel x "raiderio".
    const g = graph({
      names: ["o", "s", "x"],
      links: [
        { a: "o", b: "s", strength: "raiderio" },
        { a: "s", b: "x", strength: "raiderio" },
        { a: "o", b: "x", strength: "fingerprint" }
      ],
      suppressed: new Set(["s"])
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.selected.map((subject) => subject.key.name)).not.toContain(
      "s"
    );
    expect(
      subjects.selected.find((subject) => subject.key.name === "x")?.source
    ).toBe("fingerprint");
  });

  it("ignores exclusions made by a non-member, whether suppressed directly or unreachable behind a suppressed bridge", () => {
    // "s" is suppressed outright. "m" is reachable only through "s", so it
    // never becomes a page member either. Neither's exclusion should count.
    const g = graph({
      names: ["o", "s", "m", "y", "z"],
      links: [
        { a: "o", b: "s", strength: "raiderio" },
        { a: "s", b: "m", strength: "raiderio" },
        { a: "o", b: "y", strength: "raiderio" },
        { a: "o", b: "z", strength: "raiderio" }
      ],
      suppressed: new Set(["s"]),
      discoveredExclusions: [{ makerId: "s", targetId: "y" }],
      manual: [{ makerId: "m", targetId: "z", excluded: true }]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.excluded).toEqual([]);
    expect(subjects.selected.map((subject) => subject.key.name).sort()).toEqual(
      ["o", "y", "z"]
    );
  });

  it("groups two members sharing a Warcraft Logs id, excluding the pair under the excluded key as primary (matching legacy)", () => {
    const g = graph({
      names: ["o", "a", "b"],
      links: [
        { a: "o", b: "a", strength: "raiderio" },
        { a: "o", b: "b", strength: "raiderio" }
      ],
      warcraftLogsIds: new Map([
        ["a", 555],
        ["b", 555]
      ]),
      discoveredExclusions: [{ makerId: "o", targetId: "b" }]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.excluded).toHaveLength(1);
    expect(subjects.excluded[0]?.key.name).toBe("b");
    expect(
      subjects.excluded[0]?.warcraftLogsAliases?.map((alias) => alias.name)
    ).toEqual(["a"]);
    expect(subjects.selected.map((subject) => subject.key.name)).toEqual(["o"]);
  });

  it("admits a page member's undiscovered manual target as today's pending manual character, once, greyed when any maker excluded it", () => {
    // Today's read lists a manual target with no character row as a pending
    // manual character (P1). The group read only knew character ids, so it
    // dropped the target from every page.
    const g = graph({
      names: ["o", "a", "x"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      groupOf: new Map([
        ["o", "g"],
        ["a", "g"],
        ["x", "h"]
      ]),
      undiscoveredManualTargets: [
        { makerId: "a", targetKey: key("pending"), excluded: false },
        { makerId: "o", targetKey: key("pending"), excluded: false },
        { makerId: "o", targetKey: key("greyed"), excluded: true },
        { makerId: "o", targetKey: key("dual"), excluded: false },
        { makerId: "a", targetKey: key("dual"), excluded: true },
        { makerId: "x", targetKey: key("elsewhere"), excluded: false }
      ]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    const pendingSubject = (name: string) => ({
      hasManualConnection: true,
      key: key(name),
      displayName: name,
      className: null,
      guild: null,
      raiderIoUrl: `https://raider.io/characters/eu/draenor/${name}`,
      level: 0,
      source: "manually_added"
    });
    expect(subjects.selected.map((subject) => subject.key.name)).toEqual([
      "o",
      "a",
      "pending"
    ]);
    expect(subjects.selected[2]).toEqual(pendingSubject("pending"));
    expect(subjects.excluded).toEqual([
      pendingSubject("dual"),
      pendingSubject("greyed")
    ]);
  });

  it("keeps O selected as primary when it shares a Warcraft Logs id with an excluded alias", () => {
    const g = graph({
      names: ["o", "a"],
      links: [{ a: "o", b: "a", strength: "raiderio" }],
      warcraftLogsIds: new Map([
        ["o", 777],
        ["a", 777]
      ]),
      discoveredExclusions: [{ makerId: "o", targetId: "a" }]
    });
    const subjects = resolveGroupSubjects(key("o"), g, {
      DOSSIER_CHARACTER_CEILING: 50
    })!;
    expect(subjects.excluded).toEqual([]);
    expect(subjects.selected).toHaveLength(1);
    expect(subjects.selected[0]?.key.name).toBe("o");
    expect(
      subjects.selected[0]?.warcraftLogsAliases?.map((alias) => alias.name)
    ).toEqual(["a"]);
  });
});

describe("CONNECTION_MERGE_TTL_DAYS", () => {
  it("is 90 days, the spec's link expiry (#903)", () => {
    // #719's 28-day bound, if built, must stay at or under half of this;
    // whichever of the two lands second asserts that relationship here.
    expect(CONNECTION_MERGE_TTL_DAYS).toBe(90);
  });
});
