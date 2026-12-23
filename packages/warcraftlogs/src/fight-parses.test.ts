import { describe, expect, it } from "vitest";

import { createWarcraftLogsClient } from "./client";
import { FIGHT_PARSE_CONCURRENCY } from "./collect/fight-parses";
import type {
  WarcraftLogsCollectionPlan,
  WarcraftLogsFirstKillEvidence,
  WarcraftLogsRequestEvent,
  WarcraftLogsTierZone
} from "./types";

/**
 * Fight parses read several reports at once (#850). Local fakes only: each
 * report is one stored kill in a raid of its own, so what a report's failure
 * touched can be read off by raid.
 */

const key = { region: "eu", realm: "silvermoon", name: "sentinel" } as const;
const unavailable = { state: "unavailable" } as const;

const code = (index: number) => `report${String(index).padStart(2, "0")}`;
const codes = (count: number) =>
  Array.from({ length: count }, (_, index) => code(index));
const raid = (reportCode: string) => `raid-${reportCode}`;
const fightUrl = (reportCode: string) =>
  `https://www.warcraftlogs.com/reports/${reportCode}#fight=1`;

function kill(reportCode: string): WarcraftLogsFirstKillEvidence {
  return {
    raidId: raid(reportCode),
    raidName: "Raid",
    bossId: "3306",
    bossName: "Boss",
    journalBossId: null,
    bossOrder: 1,
    killedAt: "2026-10-01T20:00:00.000Z",
    reportCode,
    fightId: 1,
    difficulty: 5,
    performance: {
      damage: unavailable,
      healing: unavailable,
      bossDamage: unavailable
    },
    reportUrl: `https://www.warcraftlogs.com/reports/${reportCode}`,
    fightUrl: fightUrl(reportCode),
    guild: null
  };
}

const zone = (zoneId: number): WarcraftLogsTierZone => ({
  zoneId,
  raidName: "Raid",
  latestKilledAt: "2026-10-01T20:00:00.000Z"
});

/** Groups in report-code order, and only the zones a test names. */
function planFor(
  zones: readonly WarcraftLogsTierZone[]
): WarcraftLogsCollectionPlan {
  return {
    tierZones: () => ({ zones, unreached: [] }),
    parseGroups: (kills) => {
      const sorted = [...kills].sort((a, b) =>
        a.reportCode.localeCompare(b.reportCode)
      );
      return {
        groups: sorted.map((item) => ({
          reportCode: item.reportCode,
          fights: new Map([
            [
              item.fightId,
              { encounterId: Number(item.bossId), difficulty: item.difficulty }
            ]
          ]),
          earliestKilledAt: item.killedAt,
          latestKilledAt: item.killedAt,
          hasFirstKill: true
        })),
        raidIds: new Map(
          sorted.map((item) => [item.reportCode, new Set([item.raidId])])
        ),
        fightUrls: new Map(
          sorted.map((item) => [item.reportCode, new Set([item.fightUrl])])
        )
      };
    }
  };
}

const rankings = (reportCode: string) => {
  const metric = {
    data: [
      {
        fightID: 1,
        encounter: { id: 3306 },
        difficulty: 5,
        roles: {
          tanks: { characters: [] },
          healers: { characters: [] },
          dps: {
            characters: [
              {
                id: 2101,
                name: "Sentinel",
                server: { name: "silvermoon", region: "eu" },
                rankPercent: 50
              }
            ]
          }
        }
      }
    ]
  };
  return Response.json({
    data: {
      reportData: {
        report: {
          code: reportCode,
          masterData: {
            actors: [
              { id: 7, name: "Sentinel", server: "Silvermoon", type: "Player" }
            ]
          },
          damage: metric,
          healing: metric,
          bossDamage: metric
        }
      }
    }
  });
};
const refused = (message: string) => () =>
  Response.json({ errors: [{ message }], data: { reportData: null } });
const missing = refused("This report does not exist.");
const closed = refused("This report is private.");
const unrankedZone = refused("Unable to load rankings data for this zone.");
// The API itself refusing us, as a firewall does, not one report's answer.
const blocked = () => new Response("", { status: 403 });
const gone = () => new Response("", { status: 404 });
const outage = () => new Response("", { status: 503 });
const throttle = () =>
  new Response("", { status: 429, headers: { "Retry-After": "120" } });
const refusedToken = () => new Response("", { status: 401 });
const drifted = () =>
  Response.json({ data: { reportData: { report: { code: "other" } } } });

type Answer = () => Response | Promise<Response>;

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function read(
  options: Readonly<{
    reports: number;
    answers?: Readonly<Record<string, Answer>>;
    /** Reports whose kill already has a stored percentile. */
    stored?: Readonly<Record<string, number>>;
    parseRequestCap?: number;
    zones?: number;
    signal?: AbortSignal;
    requestDeadlineMs?: number;
    onSent?: (reportCode: string) => void;
  }>
) {
  const sent: string[] = [];
  const events: WarcraftLogsRequestEvent[] = [];
  let inFlight = 0;
  let peak = 0;
  let requests = 0;
  const client = createWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    ...(options.requestDeadlineMs === undefined
      ? {}
      : { requestDeadlineMs: options.requestDeadlineMs }),
    fetch: async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        return Response.json({ access_token: "t", expires_in: 3_600 });
      }
      requests += 1;
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { code?: string };
      };
      if (body.query.includes("CharacterZoneParses")) {
        const none = { rankings: [] };
        return Response.json({
          data: {
            characterData: {
              character: { damage: none, healing: none, bossDamage: none }
            }
          }
        });
      }
      if (body.query.includes("RankingCharacterIdentities")) {
        return Response.json({
          data: {
            characterData: {
              character0: {
                id: 2101,
                name: "Sentinel",
                server: { slug: "silvermoon", region: { slug: "eu" } }
              }
            }
          }
        });
      }
      const reportCode = body.variables.code!;
      sent.push(reportCode);
      options.onSent?.(reportCode);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        await turn();
        return await (
          options.answers?.[reportCode] ?? (() => rankings(reportCode))
        )();
      } finally {
        inFlight -= 1;
      }
    }
  });
  const result = client.getFirstKillReports(key, {
    // A parse-only run: every kill is already stored and nothing is scanned.
    requestCap: 0,
    parseRequestCap: options.parseRequestCap ?? 24,
    storedKills: codes(options.reports).map((reportCode) => {
      const percentile = options.stored?.[reportCode];
      const item = kill(reportCode);
      return percentile === undefined
        ? item
        : {
            ...item,
            performance: {
              ...item.performance,
              damage: { state: "available" as const, percentile }
            }
          };
    }),
    plan: planFor(
      Array.from({ length: options.zones ?? 0 }, (_, index) => zone(index + 1))
    ),
    onRequest: (event) => events.push(event),
    ...(options.signal ? { signal: options.signal } : {})
  });
  return {
    sent,
    result,
    count: (query: WarcraftLogsRequestEvent["query"]) =>
      events.filter((event) => event.query === query).length,
    inFlight: () => inFlight,
    peak: () => peak,
    requests: () => requests
  };
}

async function evidence(run: Awaited<ReturnType<typeof read>>) {
  const result = await run.result;
  if (result.kind !== "evidence") throw new Error("expected evidence");
  return {
    result,
    parsed: result.kills
      .filter((item) => item.performance.damage.state === "available")
      .map((item) => item.reportCode)
      .sort(),
    limitations: (result.parseLimitations ?? []).map((item) => item.code)
  };
}

describe("fight parses read several reports at once (#850)", () => {
  it("keeps four requests in flight and never more", async () => {
    const run = await read({ reports: 12 });
    const { parsed } = await evidence(run);

    expect(FIGHT_PARSE_CONCURRENCY).toBe(4);
    expect(run.peak()).toBe(4);
    expect(run.sent).toEqual(codes(12));
    expect(parsed).toEqual(codes(12));
    // One a report, as before: the column compares with older rows.
    expect(run.count("fight_parses")).toBe(12);
  });

  it("holds the cap and the identity request with zones already paid from it", async () => {
    // Break caught: readers each checking the cap before any of them counted
    // its request would overspend it, and take the identity lookup's.
    const run = await read({ reports: 12, zones: 3, parseRequestCap: 10 });
    const { parsed, limitations, result } = await evidence(run);

    expect(run.count("zone_rankings")).toBe(3);
    expect(run.sent).toEqual(codes(6));
    expect(run.count("ranking_identities")).toBe(1);
    expect(run.requests()).toBe(10);
    expect(parsed).toEqual(codes(6));
    expect(limitations).toEqual(["parse_request_cap"]);
    expect(result.troubledRaidIds.parses).toEqual(codes(12).slice(6).map(raid));
  });

  it.each([
    ["private", closed, "parse_private"],
    ["missing", missing, "parse_unavailable"],
    ["in a zone nobody is ranked in", unrankedZone, "parse_unavailable"],
    ["unreadable", drifted, "parse_schema_drift"]
  ])("troubles only a report that is %s", async (_name, answer, limitation) => {
    const run = await read({
      reports: 9,
      answers: { [code(1)]: answer },
      stored: { [code(1)]: 61 }
    });
    const { parsed, limitations, result } = await evidence(run);

    expect(run.sent).toEqual(codes(9));
    // Every other report was parsed, and this one keeps what was stored.
    expect(parsed).toEqual(codes(9));
    expect(limitations).toEqual([limitation]);
    expect(result.troubledRaidIds.parses).toEqual([raid(code(1))]);
    // Neither its kill nor its percentile is touched, nor is it marked read.
    expect(result.kills).toHaveLength(9);
    expect(
      result.kills.find((item) => item.reportCode === code(1))?.performance
    ).toMatchObject({ damage: { state: "available", percentile: 61 } });
    expect(
      result.kills.filter(
        (item) =>
          item.performance.damage.state === "available" &&
          item.performance.damage.percentile === 50
      )
    ).toHaveLength(8);
    expect(result.parsedFightUrls).not.toContain(fightUrl(code(1)));
  });

  it.each([
    ["a throttle", throttle, "parse_rate_limited"],
    ["an outage", outage, "parse_unavailable"],
    ["a refused token", refusedToken, "parse_unavailable"],
    // Break caught: read as one report's, either would let the run send its
    // whole cap into a service refusing it.
    ["an HTTP 403", blocked, "parse_private"],
    ["an HTTP 404", gone, "parse_unavailable"],
    ["an unrecognised error", refused("Something"), "parse_unavailable"]
  ])(
    "sends nothing new after %s and keeps the answers in flight",
    async (_name, answer, limitation) => {
      const run = await read({
        reports: 12,
        answers: {
          // Answers last, so the failure is known while it is in flight.
          [code(0)]: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return rankings(code(0));
          },
          [code(1)]: answer
        }
      });
      const { parsed, limitations, result } = await evidence(run);

      // At most one more round: a refused token is asked twice before it is
      // a failure, and the other readers move on once meanwhile.
      expect(new Set(run.sent).size).toBeLessThanOrEqual(8);
      expect(parsed).toContain(code(0));
      expect(parsed).toContain(code(2));
      expect(parsed).not.toContain(code(1));
      expect(limitations).toEqual([limitation]);
      // The service may recover, so none of these is marked as final.
      expect(result.parseLimitations?.[0]).not.toHaveProperty("retryable");
      expect(result.troubledRaidIds.parses).toEqual(
        codes(12)
          .filter((item) => !parsed.includes(item))
          .map(raid)
      );
      expect(result.kills).toHaveLength(12);
    }
  );

  it.each([
    ["before", code(0), code(2)],
    ["after", code(2), code(0)]
  ])(
    "keeps the throttle's retry with a private report %s it",
    async (_name, privateReport, throttled) => {
      const run = await read({
        reports: 12,
        answers: { [privateReport]: closed, [throttled]: throttle }
      });
      const { limitations, result } = await evidence(run);

      expect([...limitations].sort()).toEqual([
        "parse_private",
        "parse_rate_limited"
      ]);
      expect(
        result.parseLimitations?.find(
          (item) => item.code === "parse_rate_limited"
        )
      ).toMatchObject({ retryAfterMs: 120_000 });
      expect(result.troubledRaidIds.parses).toContain(raid(code(11)));
      expect(result.parsedFightUrls).not.toContain(fightUrl(code(11)));
    }
  );

  it("reports failures in plan order, whichever answer arrived first", async () => {
    const run = await read({
      reports: 4,
      answers: {
        [code(0)]: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return drifted();
        },
        [code(1)]: closed
      }
    });

    expect((await evidence(run)).limitations).toEqual([
      "parse_schema_drift",
      "parse_private"
    ]);
  });

  it("asks nothing more after a timeout, and leaves what it read to be asked again", async () => {
    const run = await read({
      reports: 12,
      requestDeadlineMs: 50,
      answers: { [code(1)]: () => new Promise<Response>(() => undefined) }
    });
    const { parsed, limitations, result } = await evidence(run);

    expect(limitations).toEqual(["parse_unavailable"]);
    // `stopAfterFirstTimeout` skips the identity lookup, so nothing is applied.
    expect(run.count("ranking_identities")).toBe(0);
    expect(parsed).toEqual([]);
    expect(result.parsedFightUrls).toEqual([]);
    expect(result.troubledRaidIds.parses).toEqual(codes(12).map(raid));
    expect(result.kills).toHaveLength(12);
  });

  it("settles every request before an abort is thrown, and sends none after it", async () => {
    const controller = new AbortController();
    const reason = new Error("worker_shutdown");
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    try {
      const run = await read({
        reports: 12,
        signal: controller.signal,
        onSent: (reportCode) => {
          if (reportCode === code(5)) controller.abort(reason);
        }
      });
      await expect(run.result).rejects.toBe(reason);
      const sent = run.sent.length;
      const counted = run.count("fight_parses");
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(run.sent).toHaveLength(sent);
      expect(sent).toBeLessThanOrEqual(6);
      expect(run.count("fight_parses")).toBe(counted);
      expect(run.count("ranking_identities")).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
