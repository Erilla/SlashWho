import { describe, expect, it } from "vitest";

import { createPlannedWarcraftLogsClient } from "./planned-client.test-support";
import type { WarcraftLogsRankedBackfillCursor } from "./types";

/**
 * A ranked walk that met one report it could not read saved its place on that
 * report, and every resume asked for it again (#1063). Each test drives the
 * real client over a fixture tier, one run after another, handing each run
 * the cursor the last one saved.
 */

const key = { region: "eu", realm: "silvermoon", name: "ryun" } as const;
const CHARACTER_ID = 40989140;

type Fault = "graphql_error" | "timeout" | "http_403" | "http_503";
type Tier = Readonly<Record<number, readonly string[]>>;

const respond = (value: unknown) => Response.json(value);
const character = (value: unknown) =>
  respond({ data: { characterData: { character: value } } });

const reportOf = (code: string, encounterId: number) =>
  respond({
    data: {
      reportData: {
        report: {
          code,
          startTime: Date.UTC(2018, 0, 1),
          owner: null,
          guild: null,
          zone: {
            id: 17,
            name: "Antorus, The Burning Throne",
            encounters: [{ id: encounterId, journalID: 2032 }]
          },
          rankedCharacters: [
            {
              id: 1038562,
              canonicalID: CHARACTER_ID,
              name: "Ryun",
              server: { slug: "silvermoon", name: "Silvermoon" }
            }
          ],
          masterData: {
            actors: [
              { id: 7, name: "Ryun", server: "Silvermoon", type: "Player" }
            ]
          },
          fights: [
            {
              id: 10,
              encounterID: encounterId,
              name: "Argus the Unmaker",
              startTime: 0,
              endTime: 10_000,
              kill: true,
              difficulty: 5,
              friendlyPlayers: [7],
              friendlySpecs: ["Holy"],
              gameZone: { id: 999, name: "Antorus, The Burning Throne" }
            }
          ]
        }
      }
    }
  });

/** One search of a tier, resumed run after run. */
function search(tier: Tier) {
  let cursor: WarcraftLogsRankedBackfillCursor | undefined;
  let faults: Readonly<Record<string, Fault>> = {};
  let outage: Fault | undefined;
  let reads: string[] = [];
  const client = createPlannedWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    requestDeadlineMs: 20,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/oauth/token")
        return respond({ access_token: "token", expires_in: 3600 });
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, number | string>;
      };
      if (query.includes("HistoricRaidZones"))
        return respond({
          data: {
            worldData: {
              zones: [
                {
                  id: 17,
                  name: "Antorus, The Burning Throne",
                  partitions: [{ id: 1 }]
                }
              ]
            }
          }
        });
      if (query.includes("HistoricZoneRankings"))
        return character({
          id: CHARACTER_ID,
          damage: {
            rankings: Object.keys(tier).map((id) => ({
              encounterID: Number(id),
              totalKills: 1
            }))
          },
          healing: { rankings: [] }
        });
      if (query.includes("HistoricEncounterRankings"))
        return character({
          encounterRankings: {
            ranks: query.includes("metric: hps")
              ? tier[Number(variables.encounterId)]!.map((code) => ({
                  report: { code, fightID: 10 },
                  spec: "Holy"
                }))
              : []
          }
        });
      const code = String(variables.code);
      reads.push(code);
      switch (outage ?? faults[code]) {
        case "graphql_error":
          return respond({ errors: [{ message: "Something went wrong." }] });
        case "http_403":
          return new Response("", { status: 403 });
        case "http_503":
          return new Response("", { status: 503 });
        case "timeout":
          return new Promise<Response>(() => undefined);
        case undefined:
      }
      const encounter = Object.keys(tier).find((id) =>
        tier[Number(id)]!.includes(code)
      );
      return reportOf(code, Number(encounter));
    }
  });
  return {
    fail(next: Readonly<Record<string, Fault>>) {
      faults = next;
    },
    outage(fault: Fault | undefined) {
      outage = fault;
    },
    get cursor() {
      return cursor;
    },
    async run(requestCap = 30) {
      reads = [];
      const result = await client.getRankedKillReports(key, {
        journalRaidId: "946",
        requestCap,
        ...(cursor ? { cursor } : {})
      });
      if (result.kind !== "evidence") throw new Error("expected_evidence");
      // As it is stored.
      cursor = result.cursor
        ? (JSON.parse(
            JSON.stringify(result.cursor)
          ) as WarcraftLogsRankedBackfillCursor)
        : undefined;
      return {
        reads,
        kills: result.kills.map((kill) => kill.reportCode),
        limitation: result.limitation,
        finished: cursor === undefined
      };
    }
  };
}

const INCOMPLETE = {
  kind: "limitation",
  code: "unavailable",
  retryable: false
};

describe("a ranked report that keeps failing (#1063)", () => {
  it.each(["graphql_error", "http_403", "http_503"] as const)(
    "is skipped on its third failure (%s), and the walk reaches the rest",
    async (fault) => {
      const walk = search({
        2080: ["first", "broken", "last"],
        2092: ["boss"]
      });
      walk.fail({ broken: fault });

      expect(await walk.run()).toMatchObject({
        reads: ["first", "broken"],
        kills: ["first"],
        limitation: { code: "unavailable" },
        finished: false
      });
      // Each retry first reads one known to answer.
      expect(await walk.run()).toMatchObject({
        reads: ["first", "broken"],
        finished: false
      });
      const last = await walk.run();
      expect(last).toEqual({
        reads: ["first", "broken", "last", "boss"],
        kills: ["last", "boss"],
        // Incomplete, never searched in full, and with nothing to retry.
        limitation: INCOMPLETE,
        finished: true
      });
    }
  );

  it("is skipped when it times out, and the next run reaches the rest", async () => {
    // A call asks nothing more once a request has timed out.
    const walk = search({ 2080: ["first", "broken", "last"] });
    walk.fail({ broken: "timeout" });

    await walk.run();
    await walk.run();
    const third = await walk.run();
    expect(third).toMatchObject({
      reads: ["first", "broken"],
      limitation: { code: "unavailable", failureCode: "timeout" },
      finished: false
    });
    expect(third.limitation).not.toHaveProperty("retryable");
    expect(walk.cursor?.skippedReportCodes).toEqual(["broken"]);

    expect(await walk.run()).toEqual({
      reads: ["last"],
      kills: ["last"],
      limitation: INCOMPLETE,
      finished: true
    });
  });

  it("is retried after one failure, and then leaves the tier complete", async () => {
    const walk = search({ 2080: ["first", "flaky", "last"] });
    walk.fail({ flaky: "graphql_error" });
    await walk.run();
    walk.fail({});

    expect(await walk.run()).toEqual({
      reads: ["first", "flaky", "last"],
      kills: ["flaky", "last"],
      limitation: undefined,
      finished: true
    });
  });

  it.each(["graphql_error", "timeout", "http_403", "http_503"] as const)(
    "is never skipped for an outage (%s), however long",
    async (fault) => {
      const walk = search({ 2080: ["first", "second", "third"] });
      // One run reads the first report, and then the outage begins.
      await walk.run(4);
      walk.outage(fault);
      const waits: (number | undefined)[] = [];
      for (let run = 0; run < 30; run += 1) {
        const { limitation, reads } = await walk.run();
        expect(reads).toHaveLength(1);
        waits.push(limitation?.retryAfterMs);
      }
      expect(walk.cursor?.skippedReportCodes).toBeUndefined();
      expect(walk.cursor?.failingReport?.attempts).toBe(1);
      // It asks less and less often, and never gives up.
      expect(waits.slice(0, 3)).toEqual([undefined, 900_000, 1_800_000]);
      expect(waits.at(-1)).toBe(6 * 60 * 60_000);

      walk.outage(undefined);
      expect(await walk.run()).toMatchObject({
        kills: ["second", "third"],
        limitation: undefined,
        finished: true
      });
    }
  );

  it("does not count failures from an outage towards a later one's limit", async () => {
    const walk = search({ 2080: ["first", "second"] });
    await walk.run(4);
    walk.outage("graphql_error");
    for (let run = 0; run < 5; run += 1) await walk.run();
    walk.outage(undefined);
    walk.fail({ second: "graphql_error" });

    expect(await walk.run()).toMatchObject({ finished: false });
    expect(walk.cursor?.skippedReportCodes).toBeUndefined();
  });

  it("passes several broken reports in a row, though none answered before", async () => {
    const walk = search({ 2080: ["a", "b", "c"], 2092: ["good"] });
    walk.fail({ a: "timeout", b: "timeout", c: "timeout" });
    let result = await walk.run();
    let runs = 1;
    const kills = [...result.kills];
    while (!result.finished && runs < 30) {
      result = await walk.run();
      kills.push(...result.kills);
      runs += 1;
    }
    expect(result).toMatchObject({ finished: true, limitation: INCOMPLETE });
    expect(kills).toEqual(["good"]);
    expect(runs).toBeLessThanOrEqual(15);
  });

  it("looks to another boss's ranking when its own names no other report", async () => {
    const walk = search({ 2080: ["broken"], 2092: ["boss"] });
    walk.fail({ broken: "graphql_error" });
    await walk.run();
    expect((await walk.run()).reads).toEqual(["boss", "broken"]);
    expect(await walk.run()).toMatchObject({
      kills: ["boss"],
      limitation: INCOMPLETE,
      finished: true
    });
  });

  it("still reads the reports when a small cap leaves few to look for others", async () => {
    // Break caught: looking through every ranking for another report spent
    // the whole cap, so each run ended with nothing learnt and no wait.
    const walk = search({ 2080: ["a", "b"], 2085: ["c"], 2092: ["d"] });
    walk.outage("graphql_error");
    await walk.run();
    for (let run = 1; run <= 6; run += 1) {
      const { limitation } = await walk.run(4);
      expect(limitation).toMatchObject({
        code: "unavailable",
        retryAfterMs: run * 900_000
      });
    }
  });

  it("is skipped when it is the tier's only report", async () => {
    const walk = search({ 2080: ["broken"] });
    walk.fail({ broken: "graphql_error" });
    await walk.run();
    await walk.run();
    expect(await walk.run()).toEqual({
      reads: ["broken"],
      kills: [],
      limitation: INCOMPLETE,
      finished: true
    });
  });
});
