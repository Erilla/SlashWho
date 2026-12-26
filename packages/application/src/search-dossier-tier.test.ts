import type { CallerCharge, TierSearchSignals } from "@slashwho/database";
import type { CharacterKey } from "@slashwho/domain";
import { supportedRaidCatalogue } from "@slashwho/domain";
import { describe, expect, it, vi } from "vitest";

import { applicationConfigSchema } from "./config";
import { createMeasurementScope } from "./measurement";
import {
  DOSSIER_TIER_SEARCH_CHARACTER_LIMIT,
  dossierTierSearchResponse,
  searchDossierTier,
  TIER_SEARCH_COUNT_FIELDS
} from "./search-dossier-tier";
import { TIER_SEARCH_SPACING_MS } from "./tier-search";

const at = new Date("2026-09-23T12:00:00.000Z");
const eternalPalace = supportedRaidCatalogue().find(
  (raid) => raid.raidName === "The Eternal Palace"
)!.raidId;

const character = (name: string): CharacterKey => ({
  region: "eu",
  realm: "silvermoon",
  name
});
const ryii = character("ryii");
const alt = character("alt");
const cooling = character("cooling");
const active = character("active");
const busy = character("busy");
const fresh = character("fresh");

type Reservation =
  | { kind: "reserved" }
  | { kind: "active"; mode: string; raidId: string | null; status: string }
  | { kind: "recent"; status: string; createdAt: Date }
  | { kind: "no_evidence" }
  | { kind: "rate_limited"; retryAt: Date };

/**
 * A store that answers each character's reservation as its own, so one
 * character's state can only reach another through the code under test.
 */
function harness(
  reservations: Readonly<Record<string, Reservation>>,
  tierSearchSignals?: () => Promise<readonly TierSearchSignals[]>
) {
  let runs = 0;
  const reserveTierSearch = vi.fn(
    async ({
      key,
      raidId
    }: {
      key: CharacterKey;
      raidId: string;
      charge?: unknown;
    }) => {
      const reservation = reservations[key.name] ?? { kind: "reserved" };
      const run = (overrides: Record<string, unknown>) => ({
        id: `run-${key.name}`,
        key,
        status: "queued",
        mode: "tier_search",
        tierSearchRaidId: raidId,
        createdAt: at,
        ...overrides
      });
      switch (reservation.kind) {
        case "reserved":
          runs += 1;
          return { kind: "reserved", run: run({ id: `run-${runs}` }) };
        case "active":
          return {
            kind: "active",
            run: run({
              mode: reservation.mode,
              tierSearchRaidId: reservation.raidId,
              status: reservation.status
            })
          };
        case "recent":
          return {
            kind: "recent",
            run: run({
              status: reservation.status,
              createdAt: reservation.createdAt
            })
          };
        case "no_evidence":
          return { kind: "no_evidence" };
        case "rate_limited":
          return reservation;
      }
    }
  );
  const markEnqueued = vi.fn().mockResolvedValue(undefined);
  const enqueueCharacterEvidence = vi.fn(
    async (runId: string) => `job-${runId}`
  );
  const scope = createMeasurementScope();
  const warn = vi.fn();
  return {
    warn,
    /** The outcome counts the request's record would carry. */
    counts: () =>
      Object.fromEntries(
        Object.entries(scope.totals()).filter(([field]) =>
          TIER_SEARCH_COUNT_FIELDS.includes(field)
        )
      ),
    reserveTierSearch,
    markEnqueued,
    enqueueCharacterEvidence,
    search: (
      subjects: readonly {
        key: CharacterKey;
        displayName: string;
        aliases?: readonly CharacterKey[];
      }[],
      options: { raidId?: string; limit?: number; charge?: CallerCharge } = {}
    ) =>
      searchDossierTier({
        root: ryii,
        subjects,
        raidId: options.raidId ?? eternalPalace,
        at,
        repositories: {
          evidence: {
            reserveTierSearch,
            markEnqueued,
            ...(tierSearchSignals ? { tierSearchSignals } : {})
          } as never
        },
        queue: { enqueueCharacterEvidence, promoteCharacterEvidence: vi.fn() },
        charge: options.charge,
        scope,
        logger: { warn },
        ...(options.limit === undefined ? {} : { limit: options.limit })
      })
  };
}

const subject = (key: CharacterKey, aliases?: readonly CharacterKey[]) => ({
  key,
  displayName: key.name.charAt(0).toUpperCase() + key.name.slice(1),
  ...(aliases ? { aliases } : {})
});

/** What is stored about a character; by default nothing but its name. */
const stored = (
  key: CharacterKey,
  overrides: Partial<TierSearchSignals> = {}
): TierSearchSignals => ({
  key,
  active: false,
  formerNameAddedAt: null,
  knownGuilds: 0,
  storedEncounters: [],
  newestSearch: null,
  attendanceSkipped: false,
  lastRequests: null,
  lastAttendanceRequests: null,
  ...overrides
});
const raided = {
  raidName: "The Eternal Palace",
  bossName: "Queen Azshara",
  journalBossId: null
};
const settledAt = new Date(at.getTime() - 3 * TIER_SEARCH_SPACING_MS);
const settledUntil = new Date(at.getTime() + 4 * TIER_SEARCH_SPACING_MS);
const settled = (key: CharacterKey, overrides = {}) =>
  stored(key, {
    lastRequests: 8,
    newestSearch: {
      status: "complete",
      createdAt: settledAt,
      currentVersion: true,
      wholeRankedWalk: true,
      attendanceOutcome: "complete",
      attendanceRequests: 0
    },
    ...overrides
  });

describe("the order a press queues its searches in (#851)", () => {
  const heavy = character("heavy");
  const guilds = character("guilds");
  const cheap = character("cheap");
  const unknown = character("unknown");
  const mixed = async () => [
    stored(heavy, { lastRequests: 120, storedEncounters: [raided] }),
    stored(guilds, { knownGuilds: 2, storedEncounters: [raided] }),
    stored(unknown),
    stored(cheap, { lastRequests: 5 })
  ];
  const queuedOrder = (test: ReturnType<typeof harness>) =>
    test.reserveTierSearch.mock.calls.map(([input]) => input.key.name);

  it("queues the cheap ones first and answers in the dossier's order", async () => {
    // Break caught: a heavy character early in the dossier held up every
    // short search behind it for minutes.
    const test = harness({}, mixed);

    const result = await test.search(
      [heavy, guilds, unknown, cheap, fresh].map((key) => subject(key))
    );

    // `fresh` has no signals at all, so it is as unknown as `unknown`.
    expect(queuedOrder(test)).toEqual([
      "cheap",
      "unknown",
      "fresh",
      "guilds",
      "heavy"
    ]);
    if (result.kind !== "searched") throw new Error("not_searched");
    expect(result.characters.map((item) => item.key.name)).toEqual([
      "heavy",
      "guilds",
      "unknown",
      "cheap",
      "fresh"
    ]);
  });

  it("gives every run the one priority a tier search has", async () => {
    const test = harness({}, mixed);

    await test.search([heavy, cheap].map((key) => subject(key)));

    const priorities = (
      test.enqueueCharacterEvidence.mock.calls as unknown as [
        string,
        { priority: number }
      ][]
    ).map(([, meta]) => meta.priority);
    expect(priorities).toEqual([20, 20]);
  });

  it("never gives a heavy character's place to a cheap one past the limit", async () => {
    // Otherwise a large dossier's short searches, free again every day, would
    // take every place and its long ones would never run.
    const test = harness({}, mixed);

    const result = await test.search(
      [heavy, unknown, cheap].map((key) => subject(key)),
      { limit: 2 }
    );

    expect(queuedOrder(test)).toEqual(["unknown", "heavy"]);
    if (result.kind !== "searched") throw new Error("not_searched");
    expect(result.characters.map((item) => item.outcome.kind)).toEqual([
      "queued",
      "queued",
      "over_limit"
    ]);
  });

  it("goes on in the dossier's order when the signals cannot be read", async () => {
    const test = harness({}, async () => {
      throw new Error("connection lost for someone");
    });

    const result = await test.search([subject(heavy), subject(cheap)]);

    expect(queuedOrder(test)).toEqual(["heavy", "cheap"]);
    expect(result.kind).toBe("searched");
    expect(test.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "tier_search_signals_read_failed" })
    );
    expect(JSON.stringify(test.warn.mock.calls)).not.toContain("someone");
  });
});

describe("characters an earlier search settles (#851)", () => {
  const charge: CallerCharge = {
    callerBucketHash: "tier-search:test",
    limit: 1,
    expiresAt: new Date(at.getTime() + 60 * 60 * 1_000)
  };

  it("answers one without a run, beside one that only looks settled", async () => {
    const test = harness({}, async () => [
      settled(ryii),
      settled(alt, { storedEncounters: [raided] })
    ]);

    const result = await test.search([subject(ryii), subject(alt)], {
      limit: 1,
      charge
    });

    if (result.kind !== "searched") throw new Error("not_searched");
    // The settled one took no place, so the limit of one reached the other.
    expect(result.characters.map((item) => item.outcome)).toEqual([
      {
        kind: "settled",
        searchedAt: settledAt,
        searchableAgainAt: settledUntil
      },
      { kind: "queued" }
    ]);
    expect(
      test.reserveTierSearch.mock.calls.map(([input]) => [
        input.key.name,
        input.charge
      ])
    ).toEqual([["alt", charge]]);
    expect(test.counts()).toMatchObject({
      tierSearchSettled: 1,
      tierSearchQueued: 1,
      tierSearchRecent: 0
    });
    expect(dossierTierSearchResponse(result.characters)).toMatchObject({
      reserved: true,
      body: { state: "queued", searchableAgainAt: null }
    });
  });

  it("reserves, queues and charges nothing when every character is settled", async () => {
    const test = harness({}, async () => [settled(ryii), settled(alt)]);

    const result = await test.search([subject(ryii), subject(alt)], {
      charge
    });

    expect(test.reserveTierSearch).not.toHaveBeenCalled();
    expect(test.enqueueCharacterEvidence).not.toHaveBeenCalled();
    if (result.kind !== "searched") throw new Error("not_searched");
    const answered = {
      outcome: "settled",
      searchedAt: settledAt.toISOString(),
      searchableAgainAt: settledUntil.toISOString()
    };
    expect(dossierTierSearchResponse(result.characters)).toEqual({
      reserved: false,
      body: {
        state: "searched",
        searchableAgainAt: settledUntil.toISOString(),
        characters: [
          { key: ryii, displayName: "Ryii", ...answered },
          { key: alt, displayName: "Alt", ...answered }
        ]
      }
    });
  });
});

describe("searching a dossier tier for every character", () => {
  it("queues a run of its own for each included character, for the one raid", async () => {
    // Break caught (#449): only the character in the page URL was searched,
    // so the connected characters' gaps in the section were never looked at.
    const test = harness({});

    const result = await test.search([subject(ryii), subject(alt)]);

    expect(result).toEqual({
      kind: "searched",
      characters: [
        { key: ryii, displayName: "Ryii", outcome: { kind: "queued" } },
        { key: alt, displayName: "Alt", outcome: { kind: "queued" } }
      ]
    });
    expect(test.reserveTierSearch.mock.calls.map(([input]) => input)).toEqual(
      [ryii, alt].map((key) =>
        expect.objectContaining({
          key,
          // Every character's run names the dossier the press was made on.
          root: ryii,
          raidId: eternalPalace,
          at,
          searchedSince: new Date(at.getTime() - TIER_SEARCH_SPACING_MS)
        })
      )
    );
    // Each run is queued and costed as its own, never pooled into one.
    expect(test.enqueueCharacterEvidence.mock.calls.map(([id]) => id)).toEqual([
      "run-1",
      "run-2"
    ]);
    expect(test.markEnqueued.mock.calls).toEqual([
      ["run-1", "job-run-1"],
      ["run-2", "job-run-2"]
    ]);
  });

  it("queues the eligible characters past a cooling-down, an active and an empty one", async () => {
    const searchedAt = new Date(at.getTime() - 60 * 60 * 1_000);
    const test = harness({
      cooling: { kind: "recent", status: "complete", createdAt: searchedAt },
      active: {
        kind: "active",
        mode: "tier_search",
        raidId: eternalPalace,
        status: "running"
      },
      busy: { kind: "active", mode: "full", raidId: null, status: "running" },
      alt: { kind: "no_evidence" }
    });

    const result = await test.search([
      subject(ryii),
      subject(cooling),
      subject(active),
      subject(busy),
      subject(alt),
      subject(fresh)
    ]);

    if (result.kind !== "searched") throw new Error("not_searched");
    expect(
      result.characters.map((item) => [item.key.name, item.outcome])
    ).toEqual([
      ["ryii", { kind: "queued" }],
      [
        "cooling",
        {
          kind: "recent",
          status: "complete",
          searchedAt,
          searchableAgainAt: new Date(
            searchedAt.getTime() + TIER_SEARCH_SPACING_MS
          )
        }
      ],
      ["active", { kind: "busy", searchingThisTier: true, status: "running" }],
      ["busy", { kind: "busy", searchingThisTier: false, status: "running" }],
      ["alt", { kind: "no_evidence" }],
      ["fresh", { kind: "queued" }]
    ]);
    expect(test.enqueueCharacterEvidence).toHaveBeenCalledTimes(2);
  });

  it("searches a character once, however many names it has", async () => {
    // Characters sharing a Warcraft Logs ID are one dossier identity (#490),
    // and a key repeated across sources is still one character.
    const renamed = character("renamed");
    const test = harness({});

    const result = await test.search([
      subject(ryii),
      subject(alt, [renamed]),
      subject({ ...ryii, name: "RYII" }),
      subject(renamed)
    ]);

    if (result.kind !== "searched") throw new Error("not_searched");
    expect(result.characters.map((item) => item.key)).toEqual([ryii, alt]);
    expect(test.reserveTierSearch).toHaveBeenCalledTimes(2);
  });

  it("names the characters beyond its safety limit rather than dropping them", async () => {
    const subjects = Array.from({ length: 5 }, (_, index) =>
      subject(character(`c${index}`))
    );
    const test = harness({});

    const result = await test.search(subjects, { limit: 3 });

    if (result.kind !== "searched") throw new Error("not_searched");
    expect(result.characters.map((item) => item.outcome.kind)).toEqual([
      "queued",
      "queued",
      "queued",
      "over_limit",
      "over_limit"
    ]);
    expect(test.reserveTierSearch).toHaveBeenCalledTimes(3);
  });

  it("spends its limit only on searches it reserves, so a later press reaches the rest", async () => {
    // Break caught (#494 review): cooling-down characters used up the limit,
    // so on a dossier past the limit every later press answered "over limit"
    // for the same characters and never queued them.
    const searchedAt = new Date(at.getTime() - 60 * 60 * 1_000);
    const recent = {
      kind: "recent" as const,
      status: "complete",
      createdAt: searchedAt
    };
    const subjects = Array.from({ length: 6 }, (_, index) =>
      subject(character(`c${index}`))
    );
    const test = harness({
      c0: recent,
      c1: recent,
      c2: { kind: "no_evidence" },
      c3: { kind: "active", mode: "full", raidId: null, status: "running" }
    });

    const result = await test.search(subjects, { limit: 2 });

    if (result.kind !== "searched") throw new Error("not_searched");
    expect(
      result.characters.map((item) => [item.key.name, item.outcome.kind])
    ).toEqual([
      ["c0", "recent"],
      ["c1", "recent"],
      ["c2", "no_evidence"],
      ["c3", "busy"],
      ["c4", "queued"],
      ["c5", "queued"]
    ]);
  });

  it("counts a search it tried and failed to queue against its limit", async () => {
    const subjects = Array.from({ length: 3 }, (_, index) =>
      subject(character(`c${index}`))
    );
    const test = harness({});
    test.enqueueCharacterEvidence.mockImplementationOnce(async () => {
      throw new Error("queue_down");
    });

    const result = await test.search(subjects, { limit: 2 });

    if (result.kind !== "searched") throw new Error("not_searched");
    expect(result.characters.map((item) => item.outcome.kind)).toEqual([
      "failed",
      "queued",
      "over_limit"
    ]);
  });

  it("never stops short of the characters a dossier can display", () => {
    // Break caught: a limit below the configurable character ceiling would
    // leave listed characters unsearched on every press.
    const config = (cap: number) =>
      applicationConfigSchema.safeParse({
        BOT_API_KEY: "b".repeat(32),
        RATE_LIMIT_HASH_SECRET: "r".repeat(32),
        DOSSIER_CHARACTER_CEILING: cap
      }).success;

    expect(config(1)).toBe(true);
    expect(config(DOSSIER_TIER_SEARCH_CHARACTER_LIMIT + 1)).toBe(false);
  });

  it("reports one character's failure and still queues the rest", async () => {
    const test = harness({});
    test.enqueueCharacterEvidence.mockImplementationOnce(async () => {
      throw new Error("queue_down");
    });

    const result = await test.search([subject(ryii), subject(alt)]);

    expect(result).toEqual({
      kind: "searched",
      characters: [
        { key: ryii, displayName: "Ryii", outcome: { kind: "failed" } },
        { key: alt, displayName: "Alt", outcome: { kind: "queued" } }
      ]
    });
  });

  it("fails the press when nothing at all could be queued", async () => {
    const test = harness({});
    test.enqueueCharacterEvidence.mockRejectedValue(new Error("queue_down"));

    await expect(test.search([subject(ryii), subject(alt)])).rejects.toThrow(
      "queue_down"
    );
  });

  it("refuses a raid it has no window for, before reserving anything", async () => {
    const test = harness({});

    await expect(
      test.search([subject(ryii)], { raidId: "not-a-raid" })
    ).resolves.toEqual({ kind: "unknown_tier" });
    expect(test.reserveTierSearch).not.toHaveBeenCalled();
  });

  describe("the record's outcome counts (#854)", () => {
    const none = {
      tierSearchQueued: 0,
      tierSearchAlreadyQueued: 0,
      tierSearchRunning: 0,
      tierSearchRecent: 0,
      tierSearchBusy: 0,
      tierSearchNoEvidence: 0,
      tierSearchOverLimit: 0,
      tierSearchFailed: 0,
      tierSearchSettled: 0
    };
    const inFlight = (status: string, raidId: string | null) => ({
      kind: "active" as const,
      mode: raidId === null ? "full" : "tier_search",
      raidId,
      status
    });

    it.each<[string, Reservation]>([
      ["tierSearchQueued", { kind: "reserved" }],
      ["tierSearchAlreadyQueued", inFlight("queued", eternalPalace)],
      ["tierSearchRunning", inFlight("running", eternalPalace)],
      [
        "tierSearchRecent",
        { kind: "recent", status: "complete", createdAt: at }
      ],
      ["tierSearchBusy", inFlight("running", null)],
      ["tierSearchNoEvidence", { kind: "no_evidence" }]
    ])("counts %s alone, and the rest as zero", async (field, reservation) => {
      const test = harness({ ryii: reservation });

      await test.search([subject(ryii)]);

      expect(test.counts()).toEqual({ ...none, [field]: 1 });
    });

    it("counts a mixed press once per character considered", async () => {
      const test = harness({
        cooling: { kind: "recent", status: "complete", createdAt: at },
        active: inFlight("running", eternalPalace),
        busy: inFlight("running", null),
        alt: { kind: "no_evidence" }
      });
      test.enqueueCharacterEvidence.mockRejectedValueOnce(
        new Error("queue_down")
      );

      const result = await test.search(
        [
          subject(ryii),
          subject(cooling),
          subject(active),
          subject(busy),
          subject(alt),
          subject(fresh),
          // The same character again, which is not considered twice.
          subject(ryii),
          subject(character("beyond")),
          subject(character("further"))
        ],
        { limit: 2 }
      );

      expect(test.counts()).toEqual({
        ...none,
        tierSearchFailed: 1,
        tierSearchRecent: 1,
        tierSearchRunning: 1,
        tierSearchBusy: 1,
        tierSearchNoEvidence: 1,
        tierSearchQueued: 1,
        tierSearchOverLimit: 2
      });
      if (result.kind !== "searched") throw new Error("not_searched");
      expect(
        Object.values(test.counts()).reduce<number>(
          (sum, count) => sum + Number(count),
          0
        )
      ).toBe(result.characters.length);
    });

    it("counts a press that failed for every character, though it throws", async () => {
      const test = harness({});
      test.enqueueCharacterEvidence.mockRejectedValue(new Error("queue_down"));

      await expect(test.search([subject(ryii), subject(alt)])).rejects.toThrow(
        "queue_down"
      );

      expect(test.counts()).toEqual({ ...none, tierSearchFailed: 2 });
    });

    it("leaves the counts out of a press refused before any character", async () => {
      const refused = { kind: "rate_limited" as const, retryAt: at };
      const unknown = harness({});
      await unknown.search([subject(ryii)], { raidId: "not-a-raid" });
      expect(unknown.counts()).toEqual({});

      const limited = harness({ ryii: refused });
      await limited.search([subject(ryii), subject(alt)]);
      expect(limited.counts()).toEqual({});
    });

    it("counts the characters answered before the caller's limit stopped it", async () => {
      const test = harness({
        fresh: { kind: "no_evidence" },
        ryii: { kind: "rate_limited", retryAt: at }
      });

      await test.search([subject(fresh), subject(ryii), subject(alt)]);

      expect(test.counts()).toEqual({ ...none, tierSearchNoEvidence: 1 });
    });
  });

  describe("the caller's slot (#852)", () => {
    const charge: CallerCharge = {
      callerBucketHash: "tier-search:hash",
      limit: 6,
      expiresAt: new Date(at.getTime() + 60 * 60 * 1_000)
    };
    const charges = (test: ReturnType<typeof harness>) =>
      test.reserveTierSearch.mock.calls.map(([input]) => input.charge);

    it("is offered until a character's run takes it, then never again", async () => {
      const test = harness({ fresh: { kind: "no_evidence" } });

      await test.search(
        [subject(fresh), subject(ryii), subject(alt), subject(cooling)],
        { charge }
      );

      expect(charges(test)).toEqual([charge, charge, undefined, undefined]);
    });

    it("is spent by a run the queue then failed", async () => {
      const test = harness({});
      test.enqueueCharacterEvidence.mockRejectedValueOnce(
        new Error("queue_down")
      );

      await test.search([subject(ryii), subject(alt)], { charge });

      expect(charges(test)).toEqual([charge, undefined]);
    });

    it("is still owed after a reservation that failed", async () => {
      const test = harness({});
      test.reserveTierSearch.mockRejectedValueOnce(new Error("db_down"));

      await test.search([subject(ryii), subject(alt)], { charge });

      expect(charges(test)).toEqual([charge, charge]);
    });

    it("stops the press when none is left, and says when one frees up", async () => {
      const test = harness({
        fresh: { kind: "no_evidence" },
        ryii: {
          kind: "rate_limited",
          retryAt: new Date(at.getTime() + 90_500)
        }
      });

      await expect(
        test.search([subject(fresh), subject(ryii), subject(alt)], { charge })
      ).resolves.toEqual({ kind: "rate_limited", retryAfterSeconds: 91 });
      expect(test.reserveTierSearch).toHaveBeenCalledTimes(2);
      expect(test.enqueueCharacterEvidence).not.toHaveBeenCalled();
    });
  });
});

describe("answering a dossier tier search press", () => {
  const searchedAt = new Date("2026-09-23T10:00:00.000Z");
  const recent = (hoursAgo: number) => ({
    kind: "recent" as const,
    status: "complete" as const,
    searchedAt,
    searchableAgainAt: new Date(
      at.getTime() + (24 - hoursAgo) * 60 * 60 * 1_000
    )
  });
  const entry = (
    key: CharacterKey,
    outcome: Parameters<typeof dossierTierSearchResponse>[0][number]["outcome"]
  ) => ({ key, displayName: key.name, outcome });

  it("reports each character's outcome under a summary led by what it queued", () => {
    const response = dossierTierSearchResponse([
      entry(ryii, { kind: "queued" }),
      entry(cooling, recent(2)),
      entry(active, {
        kind: "busy",
        searchingThisTier: true,
        status: "queued"
      }),
      entry(busy, {
        kind: "busy",
        searchingThisTier: false,
        status: "running"
      }),
      entry(alt, { kind: "no_evidence" }),
      entry(fresh, { kind: "over_limit" }),
      entry(character("broken"), { kind: "failed" })
    ]);

    expect(response).toEqual({
      reserved: true,
      body: {
        state: "queued",
        searchableAgainAt: null,
        characters: [
          {
            key: ryii,
            displayName: "ryii",
            outcome: "queued",
            searchableAgainAt: null
          },
          {
            key: cooling,
            displayName: "cooling",
            outcome: "searched",
            searchableAgainAt: "2026-09-24T10:00:00.000Z"
          },
          {
            key: active,
            displayName: "active",
            outcome: "already_queued",
            searchableAgainAt: null
          },
          {
            key: busy,
            displayName: "busy",
            outcome: "busy",
            searchableAgainAt: null
          },
          {
            key: alt,
            displayName: "alt",
            outcome: "no_evidence",
            searchableAgainAt: null
          },
          {
            key: fresh,
            displayName: "fresh",
            outcome: "over_limit",
            searchableAgainAt: null
          },
          {
            key: character("broken"),
            displayName: "broken",
            outcome: "failed",
            searchableAgainAt: null
          }
        ]
      }
    });
  });

  it("summarises a press that queued nothing by what was already happening", () => {
    const summary = (
      outcomes: Parameters<typeof dossierTierSearchResponse>[0]
    ) => {
      const { reserved, body } = dossierTierSearchResponse(outcomes);
      return { reserved, state: body.state, again: body.searchableAgainAt };
    };

    expect(
      summary([
        entry(ryii, recent(1)),
        entry(alt, { kind: "busy", searchingThisTier: true, status: "running" })
      ])
    ).toEqual({ reserved: false, state: "running", again: null });
    expect(summary([entry(ryii, recent(1)), entry(alt, recent(5))])).toEqual({
      reserved: false,
      state: "searched",
      again: "2026-09-24T07:00:00.000Z"
    });
    expect(
      summary([
        entry(ryii, { kind: "no_evidence" }),
        entry(alt, {
          kind: "busy",
          searchingThisTier: false,
          status: "running"
        })
      ])
    ).toEqual({ reserved: false, state: "busy", again: null });
    // Break caught (#494 review): a queue failure read as "nothing
    // collected yet".
    expect(
      summary([
        entry(ryii, { kind: "failed" }),
        entry(alt, { kind: "no_evidence" }),
        entry(fresh, { kind: "over_limit" })
      ])
    ).toEqual({ reserved: false, state: "failed", again: null });
    expect(
      summary([
        entry(ryii, { kind: "failed" }),
        entry(alt, {
          kind: "busy",
          searchingThisTier: false,
          status: "running"
        })
      ])
    ).toEqual({ reserved: false, state: "busy", again: null });
    expect(summary([entry(ryii, { kind: "no_evidence" })])).toEqual({
      reserved: false,
      state: "no_evidence",
      again: null
    });
  });
});
