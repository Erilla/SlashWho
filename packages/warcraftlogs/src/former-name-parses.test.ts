import { describe, expect, it } from "vitest";

import { createWarcraftLogsClient } from "./client";
import type {
  WarcraftLogsCollectionPlan,
  WarcraftLogsFirstKillEvidence,
  WarcraftLogsLimitation,
  WarcraftLogsRequestEvent
} from "./types";

/**
 * Parses for kills credited through a former name (#784). A renamed player's
 * ranking rows carry the ID, name and realm of the night, and only the report
 * itself says whose they are now. Local fakes only, and every name, realm and
 * ID is invented.
 */

const CURRENT_ID = 2002;
const FORMER_ID = 1001;
const key = { region: "eu", realm: "testwood", name: "nowen" } as const;
const NIGHT = Date.UTC(2018, 0, 10, 20);
const unavailable = { state: "unavailable" } as const;

const eu = { slug: "EU" };
const testwood = {
  slug: "testwood",
  name: "Testwood",
  normalizedName: "Testwood",
  region: eu
};
const formerRealm = {
  slug: "testovy-les",
  name: "Тестовый лес",
  normalizedName: "Тестовыйлес",
  region: eu
};
const otherRealm = {
  slug: "otherwood",
  name: "Other Wood",
  normalizedName: "OtherWood",
  region: eu
};

type Row = Readonly<{
  id: number;
  name: string;
  realm: string;
  region?: string;
  percent?: number;
}>;
type Report = Readonly<{
  players: readonly Readonly<{ name: string; server: string }>[];
  rows: readonly Row[];
  ranked: unknown;
}>;

const formerRow: Row = {
  id: FORMER_ID,
  name: "Прежний",
  realm: "Тестовый лес"
};
const formerEntry = {
  id: FORMER_ID,
  canonicalID: CURRENT_ID,
  name: "Прежний",
  server: formerRealm
};
const stranger = { name: "Stranger", server: "Testwood" };
const strangerRow: Row = {
  id: 9,
  name: "Stranger",
  realm: "Testwood",
  percent: 99
};
const strangerEntry = {
  id: 9,
  canonicalID: 9,
  name: "Stranger",
  server: testwood
};

/** The character's night, logged and ranked under the former name. */
const renamed: Report = {
  players: [stranger, { name: "Прежний", server: "Тестовыйлес" }],
  rows: [strangerRow, formerRow],
  ranked: [strangerEntry, formerEntry]
};
const current: Report = {
  players: [stranger, { name: "Nowen", server: "Testwood" }],
  rows: [strangerRow, { id: CURRENT_ID, name: "Nowen", realm: "Testwood" }],
  ranked: null
};

const fightUrl = (code: string) =>
  `https://www.warcraftlogs.com/reports/${code}#fight=10`;

function storedKill(code: string): WarcraftLogsFirstKillEvidence {
  return {
    raidId: "1712",
    raidName: "Antorus, The Burning Throne",
    bossId: "2092",
    bossName: "Argus the Unmaker",
    journalBossId: null,
    bossOrder: 11,
    killedAt: new Date(NIGHT).toISOString(),
    reportCode: code,
    fightId: 10,
    difficulty: 5,
    performance: {
      damage: unavailable,
      healing: unavailable,
      bossDamage: unavailable
    },
    reportUrl: `https://www.warcraftlogs.com/reports/${code}`,
    fightUrl: fightUrl(code),
    guild: null
  };
}

/** Every kill not yet settled, one group a report, in report-code order. */
function planWithout(settled: ReadonlySet<string>): WarcraftLogsCollectionPlan {
  return {
    tierZones: () => ({ zones: [], unreached: [] }),
    parseGroups: (kills) => {
      const asked = [...kills]
        .filter((kill) => !settled.has(kill.fightUrl))
        .sort((a, b) => a.reportCode.localeCompare(b.reportCode));
      return {
        groups: asked.map((kill) => ({
          reportCode: kill.reportCode,
          fights: new Map([
            [
              kill.fightId,
              { encounterId: Number(kill.bossId), difficulty: kill.difficulty }
            ]
          ]),
          earliestKilledAt: kill.killedAt,
          latestKilledAt: kill.killedAt,
          hasFirstKill: true
        })),
        raidIds: new Map(
          asked.map((kill) => [kill.reportCode, new Set([kill.raidId])])
        ),
        fightUrls: new Map(
          asked.map((kill) => [kill.reportCode, new Set([kill.fightUrl])])
        )
      };
    }
  };
}

type Answer = () => Response | Promise<Response>;

/** One Warcraft Logs, which keeps answering run after run. */
function world(
  reports: Readonly<Record<string, Report>>,
  /** Overrides an answer, by operation and report code. */
  answers: Record<string, Answer> = {}
) {
  const settled = new Set<string>();
  const sent: string[] = [];
  const client = createWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    fetch: async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        return Response.json({ access_token: "t", expires_in: 3_600 });
      }
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, string>;
      };
      const name = /query (\w+)/.exec(query)![1]!;
      const code = variables.code;
      sent.push(code ? `${name} ${code}` : name);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const override = answers[`${name} ${code}`] ?? answers[name];
      if (override) return override();
      const reply = (report: Record<string, unknown>) =>
        Response.json({ data: { reportData: { report } } });
      switch (name) {
        case "RecentReports":
          return Response.json({
            data: {
              characterData: {
                character: {
                  server: testwood,
                  recentReports: { data: [], has_more_pages: false }
                }
              }
            }
          });
        case "ReportByCode":
          return reply({
            code,
            startTime: NIGHT,
            owner: null,
            guild: null,
            zone: { id: 17, name: "Antorus, The Burning Throne" },
            masterData: { actors: actors(reports[code!]!) },
            fights: [
              {
                id: 10,
                encounterID: 2092,
                name: "Argus the Unmaker",
                startTime: 0,
                endTime: 60_000,
                kill: true,
                difficulty: 5,
                friendlyPlayers: [1, 2],
                gameZone: { id: 1712, name: "Antorus, The Burning Throne" }
              }
            ],
            rankedCharacters: reports[code!]!.ranked
          });
        case "ReportFightParses": {
          const report = reports[code!]!;
          const metric = {
            data: [
              {
                fightID: 10,
                encounter: { id: 2092 },
                difficulty: 5,
                roles: {
                  tanks: { characters: [] },
                  healers: { characters: [] },
                  dps: {
                    characters: report.rows.map((row) => ({
                      id: row.id,
                      name: row.name,
                      server: { name: row.realm, region: row.region ?? "EU" },
                      rankPercent: row.percent ?? 50
                    }))
                  }
                }
              }
            ]
          };
          return reply({
            code,
            masterData: { actors: actors(report) },
            damage: metric,
            healing: metric,
            bossDamage: metric
          });
        }
        case "ReportRankedCharacters":
          return reply({ code, rankedCharacters: reports[code!]!.ranked });
        case "RankingCharacterIdentities":
          return Response.json({
            data: {
              characterData: {
                character0: { id: CURRENT_ID, name: "Nowen", server: testwood }
              }
            }
          });
        default:
          throw new Error(`unexpected request: ${name}`);
      }
    }
  });

  async function run(
    options: Readonly<{
      /** A parse-only run unless this reads the reports' kills afresh. */
      full?: boolean;
      parseRequestCap?: number;
      characterId?: number | null;
      characterIdLimitation?: WarcraftLogsLimitation;
    }> = {}
  ) {
    sent.length = 0;
    const events: WarcraftLogsRequestEvent[] = [];
    const codes = Object.keys(reports);
    const result = await client.getFirstKillReports(key, {
      ...(options.full
        ? { requestCap: 20, storedKillReportCodes: codes }
        : { requestCap: 0, storedKills: codes.map(storedKill) }),
      parseRequestCap: options.parseRequestCap ?? 24,
      ...(options.characterId === null
        ? {}
        : { characterId: options.characterId ?? CURRENT_ID }),
      ...(options.characterIdLimitation
        ? { characterIdLimitation: options.characterIdLimitation }
        : {}),
      plan: planWithout(settled),
      onRequest: (event) => events.push(event)
    });
    if (result.kind !== "evidence") throw new Error(JSON.stringify(result));
    // The caller remembers a settled fight, and never plans it again.
    for (const url of result.parsedFightUrls) settled.add(url);
    return {
      result,
      events,
      /** Parse-side requests only. */
      asked: sent.filter((item) => !/^(RecentReports|ReportByCode)/.test(item)),
      parsed: result.kills
        .filter((kill) => kill.performance.damage.state === "available")
        .map((kill) => kill.reportCode)
        .sort(),
      limitations: (result.parseLimitations ?? []).map((item) => item.code)
    };
  }
  return { run, answers };
}

const actors = (report: Report) =>
  report.players.map((player, index) => ({
    id: index + 1,
    type: "Player",
    ...player
  }));

const available = { state: "available", percentile: 50 } as const;
const outage = () => new Response("", { status: 503 });
const pairing = "ReportRankedCharacters";

describe("parses for a kill credited through a former name (#784)", () => {
  it.each([
    ["full", true],
    ["parse-only", false]
  ])("gains its three rows in a %s run", async (_label, full) => {
    const { run } = world({ night: renamed });

    const { result, asked, events, limitations } = await run({ full });

    expect(result.kills).toHaveLength(1);
    expect(result.kills[0]!.performance).toMatchObject({
      damage: available,
      healing: available,
      bossDamage: available
    });
    expect(result.parsedFightUrls).toEqual([fightUrl("night")]);
    expect(limitations).toEqual([]);
    // The report has tied the row to the profile: no lookup by ID follows.
    expect(asked).toEqual(["ReportFightParses night", `${pairing} night`]);
    expect(
      events.filter((event) => event.query === "fight_parses")
    ).toHaveLength(2);
  });

  it("matches a character renamed without a new ID", async () => {
    const { run } = world({
      night: {
        ...renamed,
        rows: [{ ...formerRow, id: CURRENT_ID }],
        ranked: [{ ...formerEntry, id: CURRENT_ID }]
      }
    });

    expect((await run()).parsed).toEqual(["night"]);
  });

  it("reads reports from before and after the rename in one run", async () => {
    const { run } = world({ after: current, before: renamed });

    const { parsed, asked } = await run();

    expect(parsed).toEqual(["after", "before"]);
    expect([...asked].sort()).toEqual([
      "RankingCharacterIdentities",
      "ReportFightParses after",
      "ReportFightParses before",
      `${pairing} before`
    ]);
  });

  it("keeps its parses when the lookup for other reports fails", async () => {
    const { run } = world(
      { after: current, before: renamed, nobody: { ...renamed, ranked: [] } },
      { RankingCharacterIdentities: outage }
    );

    const { parsed, result, limitations } = await run();

    expect(parsed).toEqual(["before"]);
    // Answered, so read, whether or not the answer held a pairing.
    expect(result.parsedFightUrls).toEqual([
      fightUrl("before"),
      fightUrl("nobody")
    ]);
    expect(limitations).toEqual(["parse_unavailable"]);
  });

  it.each([
    ["found a pairing", renamed, ["night"]],
    ["found none", { ...renamed, ranked: [strangerEntry] }, []],
    ["found a report that ranks nobody", { ...renamed, ranked: null }, []]
  ])(
    "does not ask again for a settled report that %s",
    async (_label, report, parsed) => {
      const { run } = world({ night: report });

      const first = await run();
      const second = await run();

      expect(first.parsed).toEqual(parsed);
      expect(first.asked).toHaveLength(2);
      expect(first.result.parsedFightUrls).toEqual([fightUrl("night")]);
      expect(first.limitations).toEqual([]);
      expect(second.asked).toEqual([]);
      expect(second.result.kills).toHaveLength(1);
    }
  );

  it.each([
    ["an outage", outage, "parse_unavailable"],
    [
      "a throttle",
      () => new Response("", { status: 429, headers: { "Retry-After": "9" } }),
      "parse_rate_limited"
    ]
  ])(
    "leaves the fight unread after %s, and the next run gets the parses",
    async (_label, answer, limitation) => {
      const { run, answers } = world({ night: renamed }, { [pairing]: answer });

      const first = await run();
      delete answers[pairing];
      const second = await run();

      expect(first.limitations).toEqual([limitation]);
      expect(first.result.parseLimitation).not.toHaveProperty("retryable");
      expect(first.result.parsedFightUrls).toEqual([]);
      expect(first.result.troubledRaidIds.parses).toEqual(["1712"]);
      expect(first.result.kills).toHaveLength(1);
      expect(first.result.kills[0]!.performance.damage).toEqual(unavailable);
      expect(second.parsed).toEqual(["night"]);
    }
  );

  it.each([
    ["This report is private.", { code: "parse_private" }],
    [
      "This report does not exist.",
      { code: "parse_unavailable", retryable: false }
    ]
  ])("schedules no retry when told %j", async (message, limitation) => {
    const { run } = world(
      { gone: renamed, night: renamed },
      {
        [`${pairing} gone`]: () =>
          Response.json({ errors: [{ message }], data: { reportData: null } })
      }
    );

    const { result, parsed } = await run();

    expect(result.parseLimitations).toEqual([
      { kind: "limitation", ...limitation }
    ]);
    // One report's own failure costs no other report its answer.
    expect(parsed).toEqual(["night"]);
    expect(result.parsedFightUrls).toEqual([fightUrl("night")]);
  });

  it.each([
    ["another report's", { code: "other", rankedCharacters: [] }],
    ["an unreadable", { code: "night", rankedCharacters: "none" }]
  ])("reads %s answer as drift, not as no pairing", async (_label, report) => {
    const { run } = world(
      { night: renamed },
      { [pairing]: () => Response.json({ data: { reportData: { report } } }) }
    );

    const { result, limitations } = await run();

    expect(limitations).toEqual(["parse_schema_drift"]);
    expect(result.parsedFightUrls).toEqual([]);
  });

  it.each([3, 4, 5, 6, 8])(
    "finishes some reports in every run under a cap of %i, until none are left",
    async (parseRequestCap) => {
      // Break caught: four reports read at once each spend a first request,
      // so a small cap could go on those in every run and finish none.
      const codes = ["a", "b", "c", "d", "e", "f"];
      const { run } = world(
        Object.fromEntries(codes.map((code) => [code, renamed]))
      );
      const done: string[] = [];
      while (done.length < codes.length) {
        const { result, parsed, asked, limitations } = await run({
          parseRequestCap
        });
        expect(parsed.length).toBeGreaterThan(0);
        expect(result.parsedFightUrls).toEqual(parsed.map(fightUrl));
        expect(asked.length).toBeLessThan(parseRequestCap);
        done.push(...parsed);
        expect(limitations).toEqual(
          done.length < codes.length ? ["parse_request_cap"] : []
        );
      }
      expect(done.sort()).toEqual(codes);
      expect((await run({ parseRequestCap })).asked).toEqual([]);
    }
  );

  it.each<readonly [string, Report]>([
    [
      "a namesake on another realm",
      { ...renamed, rows: [{ ...formerRow, realm: "Other Wood" }] }
    ],
    [
      "a namesake in another region",
      { ...renamed, rows: [{ ...formerRow, region: "US" }] }
    ],
    [
      "a row with the right name and another ID",
      { ...renamed, rows: [{ ...formerRow, id: 1002 }] }
    ],
    [
      "a row with the right ID and another name",
      { ...renamed, rows: [{ ...formerRow, name: "Чужой" }] }
    ],
    [
      "a row carrying the current ID when the report pairs another",
      { ...renamed, rows: [{ ...formerRow, id: CURRENT_ID }] }
    ],
    [
      "a report with two matching entries",
      {
        ...renamed,
        ranked: [
          formerEntry,
          { ...formerEntry, id: 1003, name: "Другой", server: otherRealm }
        ]
      }
    ],
    [
      "an entry whose canonical ID is somebody else's",
      { ...renamed, ranked: [{ ...formerEntry, canonicalID: 3003 }] }
    ]
  ])("gains nothing from %s", async (_label, report) => {
    const { run } = world({ night: report });

    const { result, parsed, limitations } = await run();

    expect(parsed).toEqual([]);
    expect(result.kills).toHaveLength(1);
    expect(result.kills[0]!.performance).toEqual(
      storedKill("night").performance
    );
    expect(result.parsedFightUrls).toEqual([fightUrl("night")]);
    expect(limitations).toEqual([]);
  });

  it("asks nothing more for a character who was never renamed", async () => {
    const codes = ["a", "b", "c", "d", "e", "f"];
    const { run } = world(
      Object.fromEntries(codes.map((code) => [code, current]))
    );

    const { asked, parsed } = await run();

    expect(parsed).toEqual(codes);
    expect(asked).toEqual([
      ...codes.map((code) => `ReportFightParses ${code}`),
      "RankingCharacterIdentities"
    ]);
  });

  it("spends a small cap as before for a character who was never renamed", async () => {
    const codes = ["a", "b", "c", "d", "e", "f"];
    const { run } = world(
      Object.fromEntries(codes.map((code) => [code, current]))
    );

    const { asked } = await run({ parseRequestCap: 5 });

    expect(asked).toEqual([
      ...codes.slice(0, 4).map((code) => `ReportFightParses ${code}`),
      "RankingCharacterIdentities"
    ]);
  });

  it.each([
    ["ranks nobody", { ...renamed, rows: [] }],
    [
      "ranks others while the current name was there",
      { ...current, rows: [strangerRow] }
    ]
  ])("asks nothing more of a report that %s", async (_label, report) => {
    const { run } = world({ night: report });

    expect((await run()).asked).toEqual(["ReportFightParses night"]);
  });

  describe("when the current profile did not resolve", () => {
    it("leaves the fight unread after a temporary failure", async () => {
      const { run } = world({ after: current, before: renamed });

      const first = await run({
        characterId: null,
        characterIdLimitation: {
          kind: "limitation",
          code: "rate_limited",
          retryAfterMs: 5_000
        }
      });
      const second = await run();

      expect(first.asked).not.toContain(`${pairing} before`);
      expect(first.result.parseLimitations).toEqual([
        { kind: "limitation", code: "parse_rate_limited", retryAfterMs: 5_000 }
      ]);
      expect(first.result.parsedFightUrls).toEqual([fightUrl("after")]);
      expect(second.parsed).toContain("before");
    });

    it.each(["not_found", "private"] as const)(
      "settles the fight when Warcraft Logs answers %s",
      async (code) => {
        const { run } = world({ night: renamed });

        const { result, asked, limitations } = await run({
          characterId: null,
          characterIdLimitation: { kind: "limitation", code }
        });

        expect(asked).toEqual(["ReportFightParses night"]);
        expect(result.parsedFightUrls).toEqual([fightUrl("night")]);
        expect(limitations).toEqual([]);
      }
    );

    it("does not take an HTTP 404 for a missing profile", async () => {
      const { run } = world({ night: renamed });

      const { result, limitations } = await run({
        characterId: null,
        characterIdLimitation: {
          kind: "limitation",
          code: "not_found",
          fromHttpStatus: true
        }
      });

      expect(result.parsedFightUrls).toEqual([]);
      expect(limitations).toEqual(["parse_unavailable"]);
    });
  });
});
