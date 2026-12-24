import { describe, expect, it, vi } from "vitest";

import type { CharacterKey } from "./character-key";
import {
  discoverFingerprintMatches,
  type FingerprintCandidate,
  type FingerprintGateway
} from ".";

const root: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "root"
};

const matchingKey: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "matching"
};

function fingerprint(
  common: number,
  identical: number = common
): ReadonlyMap<number, number> {
  return new Map(
    Array.from({ length: common }, (_, id) => [id, id < identical ? 1 : 2])
  );
}

function candidate(
  key: CharacterKey,
  guild?: FingerprintCandidate["guild"]
): FingerprintCandidate {
  return {
    key,
    displayName: key.name,
    className: "Mage",
    level: 80,
    ...(guild ? { guild } : {})
  };
}

function keyId(key: CharacterKey): string {
  return `${key.region}/${key.realm}/${key.name}`;
}

function gatewayFor(
  roster: readonly FingerprintCandidate[],
  fingerprints: Readonly<Record<string, ReadonlyMap<number, number>>>,
  historicalRosters: Readonly<
    Record<string, readonly FingerprintCandidate[]>
  > = {}
): FingerprintGateway {
  return {
    async getGuildRoster() {
      return roster;
    },
    async getGuildRosterByIdentity(guild) {
      const value =
        historicalRosters[`${guild.region}/${guild.realm}/${guild.name}`];
      if (value === undefined) {
        throw Object.assign(new Error("missing"), { kind: "not_found" });
      }
      return value;
    },
    async getAchievementFingerprint(key) {
      const value = fingerprints[keyId(key)];
      if (!value)
        throw Object.assign(new Error("missing"), { kind: "not_found" });
      return value;
    }
  };
}

const options = {
  requestCap: 3,
  minimumCommon: 200,
  minimumIdenticalPercent: 20,
  findSuppressed: async (keys: readonly CharacterKey[]) =>
    keys.filter((key) => key.name === "a-suppressed")
};

describe("discoverFingerprintMatches", () => {
  it("finds a direct fingerprint match through a connected character's historical raid guild", async () => {
    // Break caught: discovery could read only the root's current guild and
    // permanently miss a matching character reachable through Boptinus's
    // public Rancour raid observation.
    const boptinus: CharacterKey = {
      region: "eu",
      realm: "tarren-mill",
      name: "boptinus"
    };
    const mistakinus: CharacterKey = {
      region: "eu",
      realm: "tarren-mill",
      name: "mistakinus"
    };
    const rancour = {
      name: "Rancour",
      region: "eu" as const,
      realm: "draenor"
    };
    const identical = fingerprint(3_196);

    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor(
        [candidate(boptinus)],
        {
          [keyId(root)]: identical,
          [keyId(boptinus)]: identical,
          [keyId(mistakinus)]: identical
        },
        { "eu/draenor/Rancour": [candidate(mistakinus, rancour)] }
      ),
      { ...options, requestCap: 10, historicalGuilds: [rancour] }
    );

    expect(outcome).toMatchObject({
      kind: "matched",
      characters: [{ key: boptinus }, { key: mistakinus, guild: rancour }]
    });
  });

  it("carries the roster's guild onto every fingerprint match", async () => {
    // The sweep reads one roster, the root's own, so a match is in that guild by
    // construction. Asserted here because the guild costs no extra request and
    // would otherwise silently regress to null.
    const guild = { name: "Rancour", region: "eu" as const, realm: "draenor" };
    const identical = fingerprint(400);
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor([candidate(matchingKey, guild)], {
        [keyId(root)]: identical,
        [keyId(matchingKey)]: identical
      }),
      options
    );

    expect(outcome.kind).toBe("matched");
    if (outcome.kind !== "matched") return;
    expect(outcome.characters.map((item) => item.guild)).toEqual([guild]);
  });

  it("fetches the root once, skips suppressed and cross-region candidates, and stops at its cap", async () => {
    // Break caught: roster order or excluded candidates could consume the sweep
    // budget, preventing an otherwise matching same-region character from being
    // admitted before the cap.
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor(
        [
          candidate({ region: "eu", realm: "silvermoon", name: "z-last" }),
          candidate(matchingKey),
          candidate({
            region: "eu",
            realm: "silvermoon",
            name: "a-suppressed"
          }),
          candidate({ region: "us", realm: "area-52", name: "other-region" }),
          candidate(root)
        ],
        {
          [keyId(root)]: fingerprint(200),
          [keyId(matchingKey)]: fingerprint(200),
          "eu/silvermoon/z-last": fingerprint(200, 0)
        }
      ),
      options
    );

    expect(outcome).toEqual({
      kind: "capped",
      requestsUsed: 3,
      // The cap is reached one candidate later ("z-last"), but "z-last"'s own
      // fetch never runs -- the cursor stays on "matching", the last
      // candidate that actually consumed a request.
      resumeAfter: JSON.stringify(["eu", "silvermoon", "matching"]),
      characters: [
        {
          key: matchingKey,
          displayName: "matching",
          className: "Mage",
          level: 80,
          guild: null,
          raiderIoUrl: "https://raider.io/characters/eu/silvermoon/matching",
          source: "fingerprint"
        }
      ]
    });
  });

  it("enforces the non-configurable matching floors", async () => {
    // Break caught: lower caller-provided thresholds could admit a weak
    // fingerprint-derived relationship.
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor([candidate(matchingKey)], {
        [keyId(root)]: fingerprint(199),
        [keyId(matchingKey)]: fingerprint(199)
      }),
      {
        ...options,
        requestCap: 3,
        minimumCommon: 1,
        minimumIdenticalPercent: 0,
        findSuppressed: async () => []
      }
    );

    expect(outcome).toEqual({
      kind: "matched",
      requestsUsed: 3,
      characters: []
    });
  });

  it("does not report a cap when the roster is exhausted exactly at the budget", async () => {
    // Break caught: consuming the final allowed request could be mistaken for a
    // measured cap stop despite there being no further work to perform.
    await expect(
      discoverFingerprintMatches(
        root,
        gatewayFor(
          [candidate({ region: "us", realm: "area-52", name: "other-region" })],
          { [keyId(root)]: fingerprint(200) }
        ),
        { ...options, requestCap: 2 }
      )
    ).resolves.toEqual({
      kind: "matched",
      requestsUsed: 2,
      characters: []
    });
  });

  it("finds nothing rather than failing when the root has no readable roster", async () => {
    // Break caught: Blizzard 404s a character it holds no current profile for,
    // which would discard an otherwise good Raider.IO snapshot and retry a root
    // that can never be swept.
    await expect(
      discoverFingerprintMatches(
        root,
        {
          async getGuildRoster() {
            throw Object.assign(new Error("missing"), { kind: "not_found" });
          },
          async getGuildRosterByIdentity() {
            throw new Error("unreachable");
          },
          async getAchievementFingerprint() {
            throw new Error("unreachable");
          }
        },
        options
      )
    ).resolves.toEqual({
      kind: "matched",
      requestsUsed: 1,
      characters: [],
      unreadRoot: true
    });
  });

  it("finds nothing rather than failing when the root has no readable profile", async () => {
    // Break caught: the same 404 on the root's own achievements would strand the
    // run instead of publishing its Raider.IO result.
    await expect(
      discoverFingerprintMatches(
        root,
        gatewayFor([candidate(matchingKey)], {}),
        options
      )
    ).resolves.toEqual({
      kind: "matched",
      requestsUsed: 2,
      characters: [],
      unreadRoot: true
    });
  });

  it("counts a historical guild it could not read, and still matches the rest", async () => {
    // Break caught: a 404'd historical guild was silently skipped, so a
    // `matched` looked like a full read and would retract fingerprint links.
    const gone = { name: "Gone", region: "eu" as const, realm: "draenor" };
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor([], { [keyId(root)]: fingerprint(200) }),
      { ...options, historicalGuilds: [gone] }
    );

    expect(outcome).toMatchObject({
      kind: "matched",
      skippedHistoricalGuilds: 1
    });
  });

  it("counts a skipped historical guild on a capped sweep too", async () => {
    // Break caught: only `matched` carried the count, so a chain that skipped a
    // 404'd guild in a capped cycle sealed as a full read and retracted links.
    const gone = { name: "Gone", region: "eu" as const, realm: "draenor" };
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor([candidate(matchingKey)], { [keyId(root)]: fingerprint(200) }),
      { ...options, requestCap: 3, historicalGuilds: [gone] }
    );

    expect(outcome).toEqual({
      kind: "capped",
      characters: [],
      requestsUsed: 3,
      skippedHistoricalGuilds: 1
    });
  });

  it("skips a candidate with no readable profile and keeps sweeping", async () => {
    // Break caught: a roster member whose achievements are unreadable is
    // ordinary — the measured live sweep saw 23 of 393 — so treating one as an
    // upstream failure would abandon every real sweep and publish nothing.
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor(
        [
          candidate({ region: "eu", realm: "silvermoon", name: "a-missing" }),
          candidate(matchingKey)
        ],
        {
          [keyId(root)]: fingerprint(200),
          [keyId(matchingKey)]: fingerprint(200)
        }
      ),
      { ...options, requestCap: 4, findSuppressed: async () => [] }
    );

    expect(outcome).toEqual({
      kind: "matched",
      requestsUsed: 4,
      characters: [
        {
          key: matchingKey,
          displayName: "matching",
          className: "Mage",
          level: 80,
          guild: null,
          raiderIoUrl: "https://raider.io/characters/eu/silvermoon/matching",
          source: "fingerprint"
        }
      ]
    });
  });

  it("rechecks suppression immediately before admitting a matched candidate", async () => {
    // Break caught: a removal that lands while the candidate fingerprint is
    // being fetched could still be retained in the result.
    let suppressionChecks = 0;
    const outcome = await discoverFingerprintMatches(
      root,
      gatewayFor([candidate(matchingKey)], {
        [keyId(root)]: fingerprint(200),
        [keyId(matchingKey)]: fingerprint(200)
      }),
      {
        ...options,
        findSuppressed: async (keys) => {
          suppressionChecks += 1;
          return suppressionChecks > 1 ? keys : [];
        }
      }
    );

    expect(outcome).toEqual({
      kind: "matched",
      requestsUsed: 3,
      characters: []
    });
  });

  describe("suppressions that land during a sweep (#841)", () => {
    const names = Array.from(
      { length: 45 },
      (_unused, index) => `c-${String(index).padStart(2, "0")}`
    );
    const keyOf = (name: string): CharacterKey => ({
      region: "eu",
      realm: "silvermoon",
      name
    });
    const failing = names[30]!;

    /** Every candidate matches; `during` runs as each candidate is read. */
    function sweep(
      during: (name: string) => void,
      overrides: Partial<Parameters<typeof discoverFingerprintMatches>[2]> = {}
    ) {
      const suppressed = new Set<string>();
      const checks: string[][] = [];
      const reads: string[] = [];
      const gateway = gatewayFor(
        names.map((name) => candidate(keyOf(name))),
        {}
      );
      gateway.getAchievementFingerprint = async (key) => {
        if (key.name !== root.name) {
          reads.push(key.name);
          during(key.name);
        }
        await Promise.resolve();
        return fingerprint(200);
      };
      const outcome = discoverFingerprintMatches(root, gateway, {
        ...options,
        requestCap: 1_000,
        readConcurrency: 10,
        retryDelayMs: () => 0,
        findSuppressed: async (keys) => {
          checks.push(keys.map((key) => key.name));
          return keys.filter((key) => suppressed.has(key.name));
        },
        ...overrides
      });
      return { suppressed, checks, reads, outcome };
    }

    it("checks candidates twenty at a time, then every match once at the end", async () => {
      const { checks, outcome } = sweep(() => {});
      await expect(outcome).resolves.toMatchObject({ kind: "matched" });
      expect(checks).toEqual([
        names.slice(0, 20),
        names.slice(20, 40),
        names.slice(40),
        names
      ]);
    });

    it("never fetches one from a later batch, nor admits one already read", async () => {
      // Break caught: one check for the whole cycle, taken before it began; or
      // a match admitted on the check made before it was read.
      const running = sweep((name) => {
        if (name !== names[25]) return;
        running.suppressed.add(names[3]!); // read and matched already
        running.suppressed.add(names[42]!); // in a batch not yet checked
      });
      const outcome = await running.outcome;
      expect(running.reads).toContain(names[3]);
      expect(running.reads).not.toContain(names[42]);
      expect(outcome).toMatchObject({ kind: "matched" });
      expect(
        outcome.kind === "matched" && outcome.characters.map((c) => c.key.name)
      ).toEqual(
        names.filter((name) => name !== names[3] && name !== names[42])
      );
    });

    it("drops one from the matches a failed read left, and moves the cursor past it", async () => {
      // Break caught: the final check covering only a sweep that completed.
      const last = names[29]!;
      const running = sweep((name) => {
        if (name !== failing) return;
        running.suppressed.add(last);
        throw { kind: "schema_drift" };
      });
      const outcome = await running.outcome;
      expect(outcome).toMatchObject({
        kind: "capped",
        resumeAfter: JSON.stringify(["eu", "silvermoon", last]),
        readFailure: { failure: "schema_drift" }
      });
      expect(
        outcome.kind === "capped" && outcome.characters.map((c) => c.key.name)
      ).toEqual(names.slice(0, 29));
    });

    it("drops one from a sweep its budget ended", async () => {
      const running = sweep(
        (name) => {
          if (name === names[9]) running.suppressed.add(names[2]!);
        },
        { requestCap: 12 }
      );
      const outcome = await running.outcome;
      expect(outcome).toMatchObject({
        kind: "capped",
        resumeAfter: JSON.stringify(["eu", "silvermoon", names[9]])
      });
      expect(
        outcome.kind === "capped" && outcome.characters.map((c) => c.key.name)
      ).toEqual(names.slice(0, 10).filter((name) => name !== names[2]));
    });

    it.each(["matched", "capped by its budget", "ended by a failed read"])(
      "returns no match when the final check fails on a sweep %s",
      async (ending) => {
        const databaseError = Object.assign(new Error("terminated"), {
          code: "57P01"
        });
        const running = sweep(
          (name) => {
            if (ending === "ended by a failed read" && name === failing) {
              throw { kind: "schema_drift" };
            }
          },
          {
            ...(ending === "capped by its budget" ? { requestCap: 30 } : {}),
            findSuppressed: async (keys) => {
              if (keys.length > 20) throw databaseError;
              return [];
            }
          }
        );
        const outcome = await running.outcome;
        expect(outcome).toMatchObject({
          kind: "failure",
          failure: "non_upstream",
          cause: databaseError
        });
        expect(outcome).not.toHaveProperty("characters");
      }
    );

    it("rejects with the abort reason when aborted during the final check", async () => {
      const controller = new AbortController();
      const reason = new DOMException("drain timeout", "AbortError");
      const { outcome } = sweep(() => {}, {
        signal: controller.signal,
        findSuppressed: async (keys) => {
          if (keys.length > 20) controller.abort(reason);
          return [];
        }
      });
      await expect(outcome).rejects.toBe(reason);
    });
  });

  it("throws the abort reason when a suppressing policy callback aborts", async () => {
    // Break caught: a callback that excludes a candidate could bypass the next
    // abort checkpoint and let an abandoned sweep return a result.
    const aborted = new AbortController();
    const abortReason = new DOMException("drain timeout", "AbortError");
    const outcome = discoverFingerprintMatches(
      root,
      gatewayFor([candidate(matchingKey)], {
        [keyId(root)]: fingerprint(200),
        [keyId(matchingKey)]: fingerprint(200)
      }),
      {
        ...options,
        findSuppressed: async (keys) => {
          aborted.abort(abortReason);
          return keys;
        },
        signal: aborted.signal
      }
    );

    await expect(outcome).rejects.toBe(abortReason);
  });

  it("returns a retryable failure for a 429", async () => {
    // Break caught: rate limiting could publish a partial match set instead of
    // restarting the atomic sweep through the worker retry path.
    const rateLimited = Object.assign(new Error("rate limited"), {
      kind: "transient",
      status: 429,
      retryAfterMs: 30_000
    });
    const gateway = gatewayFor([], { [keyId(root)]: fingerprint(200) });
    gateway.getAchievementFingerprint = async () => {
      throw rateLimited;
    };

    await expect(
      discoverFingerprintMatches(root, gateway, options)
    ).resolves.toEqual({
      kind: "failure",
      code: "upstream_unavailable",
      retryable: true,
      retryAfterMs: 30_000,
      failure: "transient",
      status: "4xx"
    });
  });

  describe("names why a sweep failed (#882)", () => {
    async function sweepThrowing(thrown: unknown) {
      const gateway = gatewayFor([], { [keyId(root)]: fingerprint(200) });
      gateway.getAchievementFingerprint = async () => {
        throw thrown;
      };
      return discoverFingerprintMatches(root, gateway, options);
    }

    it.each([
      [
        "a 5xx",
        { kind: "transient", status: 503 },
        "upstream_unavailable",
        "transient",
        "5xx"
      ],
      // The Blizzard client remaps a 403 to transient and keeps its status.
      [
        "a 403",
        { kind: "transient", status: 403 },
        "upstream_unavailable",
        "transient",
        "4xx"
      ],
      // A fetch that threw before any response: no status at all.
      [
        "a fetch throw",
        { kind: "transient" },
        "upstream_unavailable",
        "transient",
        "none"
      ],
      [
        "a request deadline",
        { kind: "transient", failureCode: "timeout" },
        "upstream_unavailable",
        "timeout",
        "none"
      ],
      [
        "a malformed body",
        { kind: "schema_drift" },
        "upstream_schema_changed",
        "schema_drift",
        "none"
      ],
      [
        "an upstream refusal",
        { kind: "forbidden" },
        "upstream_unavailable",
        "forbidden",
        "4xx"
      ]
    ])("classifies %s", async (_label, failure, code, failureKind, status) => {
      const outcome = await sweepThrowing(
        Object.assign(new Error("blizzard_upstream"), failure)
      );
      expect(outcome).toMatchObject({
        kind: "failure",
        code,
        failure: failureKind,
        status
      });
      expect(outcome).not.toHaveProperty("cause");
    });

    it("tells a fault outside the upstream path apart, keeping it as the cause", async () => {
      // A database throw from recordRequest lands in the sweep's catch too.
      const databaseError = Object.assign(new Error("connection terminated"), {
        code: "57P01"
      });
      const outcome = await sweepThrowing(databaseError);
      expect(outcome).toMatchObject({
        kind: "failure",
        code: "upstream_unavailable",
        retryable: true,
        failure: "non_upstream",
        status: "none"
      });
      expect(outcome.kind === "failure" && outcome.cause).toBe(databaseError);
    });
  });

  it("reports the last swept candidate when the cap is reached", async () => {
    const a: CharacterKey = { region: "eu", realm: "silvermoon", name: "aaa" };
    const z: CharacterKey = { region: "eu", realm: "silvermoon", name: "zzz" };
    const gateway = gatewayFor([candidate(a), candidate(z)], {
      [keyId(root)]: fingerprint(300),
      [keyId(a)]: fingerprint(300),
      [keyId(z)]: fingerprint(300)
    });

    // 1 roster + 1 root fingerprint + 1 candidate = 3
    const outcome = await discoverFingerprintMatches(root, gateway, {
      ...options,
      requestCap: 3
    });

    expect(outcome.kind).toBe("capped");
    expect(outcome).toMatchObject({
      resumeAfter: JSON.stringify(["eu", "silvermoon", "aaa"])
    });
  });

  it("resumes strictly after the cursor", async () => {
    const a: CharacterKey = { region: "eu", realm: "silvermoon", name: "aaa" };
    const z: CharacterKey = { region: "eu", realm: "silvermoon", name: "zzz" };
    const gateway = gatewayFor([candidate(a), candidate(z)], {
      [keyId(root)]: fingerprint(300),
      [keyId(a)]: fingerprint(300),
      [keyId(z)]: fingerprint(300)
    });

    const outcome = await discoverFingerprintMatches(root, gateway, {
      ...options,
      requestCap: 10,
      resumeAfter: JSON.stringify(["eu", "silvermoon", "aaa"])
    });

    expect(outcome.kind).toBe("matched");
    if (outcome.kind !== "matched") return;
    expect(outcome.characters.map((match) => match.key.name)).toEqual(["zzz"]);
  });

  it("resumes using localeCompare ordering, not code-point ordering", async () => {
    // "é" (0xE9) sorts after "f" (0x66) by code point but before it under
    // localeCompare, matching compareCandidates. A resume filter using plain
    // `>` would treat a cursor on "é" as greater than "f" and drop "f"
    // forever; the filter must agree with the sort so nothing is skipped.
    const accented: CharacterKey = {
      region: "eu",
      realm: "silvermoon",
      name: "é"
    };
    const f: CharacterKey = { region: "eu", realm: "silvermoon", name: "f" };
    const gateway = gatewayFor([candidate(accented), candidate(f)], {
      [keyId(root)]: fingerprint(300),
      [keyId(accented)]: fingerprint(300),
      [keyId(f)]: fingerprint(300)
    });

    const outcome = await discoverFingerprintMatches(root, gateway, {
      ...options,
      requestCap: 10,
      resumeAfter: JSON.stringify(["eu", "silvermoon", "é"])
    });

    expect(outcome.kind).toBe("matched");
    if (outcome.kind !== "matched") return;
    expect(outcome.characters.map((match) => match.key.name)).toEqual(["f"]);
  });

  it("advances the cursor past a candidate with no achievement profile", async () => {
    const missing: CharacterKey = {
      region: "eu",
      realm: "silvermoon",
      name: "aaa"
    };
    const z: CharacterKey = { region: "eu", realm: "silvermoon", name: "zzz" };
    const gateway = gatewayFor([candidate(missing), candidate(z)], {
      [keyId(root)]: fingerprint(300),
      [keyId(z)]: fingerprint(300)
      // `missing` deliberately absent -> gateway throws { kind: "not_found" }
    });

    const outcome = await discoverFingerprintMatches(root, gateway, {
      ...options,
      requestCap: 3
    });

    expect(outcome.kind).toBe("capped");
    expect(outcome).toMatchObject({
      resumeAfter: JSON.stringify(["eu", "silvermoon", "aaa"])
    });
  });

  it("seals without a cursor when the cursor is past the roster end", async () => {
    const a: CharacterKey = { region: "eu", realm: "silvermoon", name: "aaa" };
    const gateway = gatewayFor([candidate(a)], {
      [keyId(root)]: fingerprint(300),
      [keyId(a)]: fingerprint(300)
    });

    const outcome = await discoverFingerprintMatches(root, gateway, {
      ...options,
      requestCap: 10,
      resumeAfter: JSON.stringify(["eu", "silvermoon", "zzz"])
    });

    expect(outcome).toMatchObject({ kind: "matched", characters: [] });
    expect(outcome).not.toHaveProperty("resumeAfter");
  });

  it("omits the cursor when the budget ends before the first candidate", async () => {
    const a: CharacterKey = { region: "eu", realm: "silvermoon", name: "aaa" };
    const gateway = gatewayFor([candidate(a)], {
      [keyId(root)]: fingerprint(300),
      [keyId(a)]: fingerprint(300)
    });

    // 1 roster + 1 root fingerprint exhausts the budget
    const outcome = await discoverFingerprintMatches(root, gateway, {
      ...options,
      requestCap: 2
    });

    expect(outcome.kind).toBe("capped");
    expect(outcome).not.toHaveProperty("resumeAfter");
  });

  it("throws the abort reason without returning a partial result", async () => {
    // Break caught: cancellation after an upstream response could continue the
    // sweep and expose observations from an abandoned atomic run.
    const aborted = new AbortController();
    const gateway = gatewayFor([], { [keyId(root)]: fingerprint(200) });
    gateway.getGuildRoster = async () => {
      aborted.abort(new DOMException("drain timeout", "AbortError"));
      return [];
    };

    await expect(
      discoverFingerprintMatches(root, gateway, {
        ...options,
        signal: aborted.signal
      })
    ).rejects.toBe(aborted.signal.reason);
  });
  describe("with concurrent candidate reads", () => {
    function namedKey(name: string): CharacterKey {
      return { region: "eu", realm: "silvermoon", name };
    }

    const oldGuild = {
      region: "eu",
      realm: "silvermoon",
      name: "Old Guild"
    } as const;

    // A deterministic stand-in for a recorded sweep: matches, near misses,
    // unreadable profiles, suppressed members, a historical guild that repeats
    // part of the current roster, a cross-region member and the root itself.
    function sweepFixture() {
      const names = Array.from(
        { length: 40 },
        (_, index) => `member-${String(index).padStart(2, "0")}`
      );
      const fingerprints: Record<string, ReadonlyMap<number, number>> = {
        [keyId(root)]: fingerprint(300)
      };
      for (const [index, name] of names.entries()) {
        if (index % 7 === 3) continue; // no readable profile
        fingerprints[keyId(namedKey(name))] =
          index % 3 === 0 ? fingerprint(300) : fingerprint(300, 10);
      }
      const roster = [
        ...names.slice(0, 30).map((name) => candidate(namedKey(name))),
        candidate({ region: "us", realm: "area-52", name: "member-99" }),
        candidate(root)
      ];
      const historical = names
        .slice(20)
        .map((name) => candidate(namedKey(name), oldGuild));
      return {
        gateway: gatewayFor(roster, fingerprints, {
          "eu/silvermoon/Old Guild": historical
        }),
        historicalGuilds: [oldGuild],
        findSuppressed: async (keys: readonly CharacterKey[]) =>
          keys.filter((key) => key.name.endsWith("5") || key.name.endsWith("8"))
      };
    }

    // Each read answers after a pseudo-random number of turns, so completion
    // order differs from dispatch order.
    function withShuffledLatency(gateway: FingerprintGateway) {
      let seed = 7;
      const read = gateway.getAchievementFingerprint.bind(gateway);
      gateway.getAchievementFingerprint = async (key, signal) => {
        seed = (seed * 48_271) % 2_147_483_647;
        const delay = seed % 5;
        for (let tick = 0; tick < delay; tick += 1) await Promise.resolve();
        return read(key, signal);
      };
      return gateway;
    }

    async function settle(): Promise<void> {
      for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    }

    it("admits exactly the serial sweep's membership, in the same order", async () => {
      // Break caught: out-of-order completion reordering admission, dropping a
      // match, or admitting a suppressed candidate.
      const serialFixture = sweepFixture();
      const serial = await discoverFingerprintMatches(
        root,
        serialFixture.gateway,
        {
          ...options,
          requestCap: 1_000,
          findSuppressed: serialFixture.findSuppressed,
          historicalGuilds: serialFixture.historicalGuilds
        }
      );
      expect(serial.kind).toBe("matched");
      if (serial.kind !== "matched") return;
      expect(serial.characters.length).toBeGreaterThan(5);

      for (const readConcurrency of [2, 6, 64]) {
        const fixture = sweepFixture();
        const concurrent = await discoverFingerprintMatches(
          root,
          withShuffledLatency(fixture.gateway),
          {
            ...options,
            requestCap: 1_000,
            findSuppressed: fixture.findSuppressed,
            historicalGuilds: fixture.historicalGuilds,
            readConcurrency
          }
        );
        expect(concurrent).toEqual(serial);
      }
    });

    it("keeps reads outstanding up to the configured limit, and never more", async () => {
      // Break caught: a sweep that stays serial, or one that dispatches the
      // whole roster at once and overruns the client's slots.
      const names = Array.from({ length: 20 }, (_, index) => `c-${index}`);
      const gateway = gatewayFor(
        names.map((name) => candidate(namedKey(name))),
        { [keyId(root)]: fingerprint(300) }
      );
      let inFlight = 0;
      let peak = 0;
      const pending: (() => void)[] = [];
      gateway.getAchievementFingerprint = (key) => {
        if (keyId(key) === keyId(root)) {
          return Promise.resolve(fingerprint(300));
        }
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return new Promise((resolve) => {
          pending.push(() => {
            inFlight -= 1;
            resolve(fingerprint(300, 0));
          });
        });
      };

      const sweep = discoverFingerprintMatches(root, gateway, {
        ...options,
        requestCap: 1_000,
        findSuppressed: async () => [],
        readConcurrency: 4
      });

      await settle();
      expect(inFlight).toBe(4);
      while (pending.length > 0) {
        // Release in reverse, so later dispatches finish first.
        for (const release of pending.splice(0).reverse()) release();
        await settle();
        expect(inFlight).toBeLessThanOrEqual(4);
      }
      await expect(sweep).resolves.toMatchObject({
        kind: "matched",
        requestsUsed: 22
      });
      expect(peak).toBe(4);
    });

    it("resumes a budget that ran out mid-window with no candidate skipped or read twice", async () => {
      // Break caught: a cursor that advances past a read the budget refused,
      // skipping it forever, or one that trails a completed read, paying for
      // it twice.
      const names = Array.from(
        { length: 12 },
        (_, index) => `c-${String(index).padStart(2, "0")}`
      );
      const fingerprints: Record<string, ReadonlyMap<number, number>> = {
        [keyId(root)]: fingerprint(300)
      };
      for (const name of names) {
        fingerprints[keyId(namedKey(name))] = fingerprint(300);
      }
      const reads: string[] = [];
      const inner = withShuffledLatency(
        gatewayFor(
          names.map((name) => candidate(namedKey(name))),
          fingerprints
        )
      );
      // Stands in for the fingerprint adapter's cap, which is how production
      // ends a sweep: 1 roster + 1 root fingerprint + 7 candidates.
      let budget = 9;
      const gateway: FingerprintGateway = {
        getGuildRoster: (key, signal) => {
          budget -= 1;
          return inner.getGuildRoster(key, signal);
        },
        getGuildRosterByIdentity: (guild, signal) =>
          inner.getGuildRosterByIdentity(guild, signal),
        getAchievementFingerprint: (key, signal) => {
          if (budget === 0) {
            return Promise.reject({ kind: "fingerprint_cap_reached" });
          }
          budget -= 1;
          if (keyId(key) !== keyId(root)) reads.push(key.name);
          return inner.getAchievementFingerprint(key, signal);
        }
      };
      const sweepOptions = {
        ...options,
        requestCap: Number.MAX_SAFE_INTEGER,
        findSuppressed: async () => [],
        readConcurrency: 4
      };

      const first = await discoverFingerprintMatches(
        root,
        gateway,
        sweepOptions
      );
      expect(first).toMatchObject({
        kind: "capped",
        requestsUsed: 9,
        resumeAfter: JSON.stringify(["eu", "silvermoon", "c-06"])
      });
      if (first.kind !== "capped") return;

      budget = 1_000;
      const second = await discoverFingerprintMatches(root, gateway, {
        ...sweepOptions,
        resumeAfter: first.resumeAfter!
      });
      expect(second.kind).toBe("matched");
      if (second.kind !== "matched") return;

      expect(reads).toEqual(names);
      expect(
        [...first.characters, ...second.characters].map(
          (match) => match.key.name
        )
      ).toEqual(names);
    });

    it("reports the earliest failing candidate after every read has settled", async () => {
      // Break caught: returning while reads are still recording requests, or
      // an outcome that depends on which failing read answered first.
      const names = ["c-0", "c-1", "c-2", "c-3"];
      const gateway = gatewayFor(
        names.map((name) => candidate(namedKey(name))),
        { [keyId(root)]: fingerprint(300) }
      );
      let outstanding = 0;
      gateway.getAchievementFingerprint = async (key) => {
        if (keyId(key) === keyId(root)) return fingerprint(300);
        outstanding += 1;
        const delay = key.name === "c-1" ? 6 : 1;
        for (let tick = 0; tick < delay; tick += 1) await Promise.resolve();
        outstanding -= 1;
        if (key.name === "c-1") throw { kind: "schema_drift" };
        if (key.name === "c-2") throw { kind: "transient", status: 503 };
        return fingerprint(300);
      };

      const outcome = await discoverFingerprintMatches(root, gateway, {
        ...options,
        requestCap: 1_000,
        findSuppressed: async () => [],
        readConcurrency: 4
      });

      expect(outstanding).toBe(0);
      expect(outcome).toMatchObject({
        kind: "capped",
        characters: [{ key: { name: "c-0" } }],
        resumeAfter: JSON.stringify(["eu", "silvermoon", "c-0"]),
        readFailure: { failure: "schema_drift", status: "none" }
      });
    });
  });

  describe("when one read fails (#798)", () => {
    const names = Array.from(
      { length: 300 },
      (_, index) => `c-${String(index).padStart(3, "0")}`
    );
    const failing = names[150]!;
    const cursorAt = (name: string) =>
      JSON.stringify(["eu", "silvermoon", name]);
    const unavailable = { kind: "transient", status: 503 };

    /** 300 matching candidates; `fail` may throw for a candidate's nth read. */
    function sweep(
      fail: (name: string, attempt: number) => void,
      overrides: Partial<Parameters<typeof discoverFingerprintMatches>[2]> = {}
    ) {
      const reads: string[] = [];
      const gateway = gatewayFor(
        names.map((name) =>
          candidate({ region: "eu", realm: "silvermoon", name })
        ),
        {}
      );
      gateway.getAchievementFingerprint = async (key) => {
        if (key.name === root.name) return fingerprint(200);
        reads.push(key.name);
        const attempt = reads.filter((name) => name === key.name).length;
        await Promise.resolve();
        fail(key.name, attempt);
        return fingerprint(200);
      };
      const outcome = discoverFingerprintMatches(root, gateway, {
        ...options,
        requestCap: 1_000,
        findSuppressed: async () => [],
        readConcurrency: 8,
        retryDelayMs: () => 0,
        ...overrides
      });
      return { reads, outcome };
    }

    it("retries a transient candidate read once and carries on, counting the retry", async () => {
      const { reads, outcome } = sweep((name, attempt) => {
        if (name === failing && attempt === 1) throw unavailable;
      });
      const result = await outcome;
      expect(result).toMatchObject({ kind: "matched", requestsUsed: 303 });
      expect(
        result.kind === "matched" && result.characters.map((c) => c.key.name)
      ).toEqual(names);
      expect(reads.filter((name) => name === failing)).toHaveLength(2);
    });

    it.each([
      ["a 5xx", unavailable, "transient", "5xx", 2],
      ["a network error", { kind: "transient" }, "transient", "none", 2],
      [
        "a timeout",
        { kind: "transient", failureCode: "timeout" },
        "timeout",
        "none",
        2
      ],
      // Repeating a malformed body would not mend it.
      ["a malformed body", { kind: "schema_drift" }, "schema_drift", "none", 1]
    ])(
      "keeps only the unbroken run of reads before %s that persists",
      async (_label, thrown, failure, status, attempts) => {
        const { reads, outcome } = sweep((name) => {
          if (name === failing) throw thrown;
        });
        const result = await outcome;
        expect(result).toMatchObject({
          kind: "capped",
          resumeAfter: cursorAt(names[149]!),
          readFailure: { failure, status }
        });
        // Reads after it completed too, but keeping them would skip it.
        expect(reads).toContain(names[151]);
        expect(
          result.kind === "capped" && result.characters.map((c) => c.key.name)
        ).toEqual(names.slice(0, 150));
        expect(reads.filter((name) => name === failing)).toHaveLength(attempts);
      }
    );

    it.each([
      ["a 429", { kind: "transient", status: 429 }, {}],
      [
        "a Retry-After",
        { kind: "transient", status: 503, retryAfterMs: 30_000 },
        { retryAfterMs: 30_000 }
      ]
    ])(
      "never retries %s, and fails the cycle so it backs off",
      async (_label, thrown, extra) => {
        const { reads, outcome } = sweep((name) => {
          if (name === failing) throw thrown;
        });
        expect(await outcome).toMatchObject({
          kind: "failure",
          retryable: true,
          ...extra
        });
        expect(reads.filter((name) => name === failing)).toHaveLength(1);
      }
    );

    it("backs off when a throttle lands beside an earlier isolated failure", async () => {
      // Break caught: the earlier failure alone would end the cycle as capped
      // and send the next one straight back into the rate limit.
      const { outcome } = sweep((name) => {
        if (name === failing) throw unavailable;
        if (name === names[152]) {
          throw { kind: "transient", status: 429, retryAfterMs: 30_000 };
        }
      });
      expect(await outcome).toMatchObject({
        kind: "failure",
        retryAfterMs: 30_000,
        status: "4xx"
      });
    });

    it("reports a failure, not a cap, when the read at the cursor keeps failing", async () => {
      // Break caught: a capped cycle that kept nothing would look like
      // progress and the chain would never give up.
      const { outcome } = sweep(
        (name) => {
          if (name === failing) throw { kind: "transient", status: 403 };
        },
        { resumeAfter: cursorAt(names[149]!) }
      );
      expect(await outcome).toMatchObject({
        kind: "failure",
        failure: "transient",
        status: "4xx"
      });
    });

    it("reports the original failure when the cap leaves no room for the retry", async () => {
      // Break caught: a first cycle that kept nothing would publish as capped
      // with no cursor, so nothing would ever continue it.
      const { reads, outcome } = sweep(
        (name) => {
          if (name === names[0]) throw unavailable;
        },
        { requestCap: 10 }
      );
      expect(await outcome).toMatchObject({ kind: "failure", status: "5xx" });
      expect(reads).toHaveLength(8);
    });

    it("keeps a fault of our own a failure", async () => {
      const { outcome } = sweep((name) => {
        if (name === failing) throw new Error("connection terminated");
      });
      expect(await outcome).toMatchObject({
        kind: "failure",
        failure: "non_upstream"
      });
    });

    it("makes no retry once the job is aborted, even mid-delay", async () => {
      const aborted = new AbortController();
      const reason = new DOMException("drain timeout", "AbortError");
      const { reads, outcome } = sweep(
        (name) => {
          if (name === failing) throw unavailable;
        },
        {
          signal: aborted.signal,
          retryDelayMs: () => {
            queueMicrotask(() => aborted.abort(reason));
            return 60_000;
          }
        }
      );
      await expect(outcome).rejects.toBe(reason);
      expect(reads.filter((name) => name === failing)).toHaveLength(1);
    });

    it("retries the roster and root reads too", async () => {
      const gateway = gatewayFor([], { [keyId(root)]: fingerprint(200) });
      const roster = vi
        .spyOn(gateway, "getGuildRoster")
        .mockRejectedValueOnce(unavailable);
      const fingerprintRead = vi
        .spyOn(gateway, "getAchievementFingerprint")
        .mockRejectedValueOnce(unavailable);
      expect(
        await discoverFingerprintMatches(root, gateway, {
          ...options,
          requestCap: 10,
          retryDelayMs: () => 0
        })
      ).toMatchObject({ kind: "matched", requestsUsed: 4 });
      expect(roster).toHaveBeenCalledTimes(2);
      expect(fingerprintRead).toHaveBeenCalledTimes(2);
    });
  });
});
