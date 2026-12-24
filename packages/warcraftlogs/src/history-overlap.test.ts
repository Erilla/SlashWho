import type { CharacterKey } from "@slashwho/domain";
import { describe, expect, it } from "vitest";

import { createWarcraftLogsClient } from "./client";
import type {
  WarcraftLogsCollectionPlan,
  WarcraftLogsRequestEvent
} from "./types";

/**
 * The history scan asks for a page's listing while the page before it loads
 * its actors (#849). Local fakes only. Page N holds one report, `nightN`, with
 * one Mythic kill, unless a test says otherwise.
 */

const key: CharacterKey = {
  region: "eu",
  realm: "silvermoon",
  name: "sentinel"
};

// Plans no parse work, so each run's requests are the history scan's alone.
const plan: WarcraftLogsCollectionPlan = {
  tierZones: () => ({ zones: [], unreached: [] }),
  parseGroups: () => ({
    groups: [],
    raidIds: new Map(),
    fightUrls: new Map()
  })
};

const DAY = 86_400_000;
const NEWEST = Date.parse("2026-09-10T00:00:00.000Z");
/** Page N's night is N days before the newest. */
const nightStart = (page: number) => NEWEST - page * DAY;

type Answer = () => Response | Promise<Response>;
/** `list2` is page 2's listing and `actors2` its follow-up. */
type RequestName = `${"list" | "actors"}${number}`;

function listing(page: number, pages: number, mythic = true): Response {
  return Response.json({
    data: {
      characterData: {
        character: {
          server: { normalizedName: "silvermoon" },
          recentReports: {
            data: [
              {
                code: `night${page}`,
                startTime: nightStart(page),
                owner: { name: "Uploader" },
                guild: null,
                zone: { id: 38, name: "Nerub-ar Palace", encounters: [] },
                fights: [
                  {
                    id: 1,
                    encounterID: 2902,
                    name: "Boss",
                    startTime: 60_000,
                    endTime: 360_000,
                    kill: true,
                    difficulty: mythic ? 5 : 4,
                    friendlyPlayers: [7],
                    gameZone: { id: 38, name: "Nerub-ar Palace" }
                  }
                ]
              }
            ],
            has_more_pages: page < pages
          }
        }
      }
    }
  });
}

function actors(page: number): Response {
  return Response.json({
    data: {
      reportData: {
        report0: {
          code: `night${page}`,
          masterData: {
            actors: [
              { id: 7, name: "Sentinel", server: "Silvermoon", type: "Player" }
            ]
          }
        }
      }
    }
  });
}

const outage = () => new Response("", { status: 503 });
const throttle = () =>
  new Response("", { status: 429, headers: { "Retry-After": "120" } });
const drifted = () =>
  Response.json({ data: { reportData: { report0: null } } });

/** Long enough for everything already answered to have been acted on. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
const later =
  (answer: Answer, ms = 10): Answer =>
  async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return answer();
  };

function gate(answer: Answer) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    open,
    answer: async () => {
      await opened;
      return answer();
    }
  };
}

type Options = Parameters<
  ReturnType<typeof createWarcraftLogsClient>["getFirstKillReports"]
>[1];

function scan(
  setup: Readonly<{
    pages: number;
    answers?: Readonly<Partial<Record<RequestName, Answer>>>;
    /** Pages whose night holds nothing Mythic, so no actors are asked for. */
    withoutMythic?: readonly number[];
    onSent?: (name: RequestName) => void;
    onZone?: () => void;
    options?: Partial<Options>;
  }>
) {
  const sent: RequestName[] = [];
  const events: WarcraftLogsRequestEvent[] = [];
  let inFlight = 0;
  let peak = 0;
  const client = createWarcraftLogsClient({
    clientId: "id",
    clientSecret: "secret",
    fetch: async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        return Response.json({ access_token: "t", expires_in: 3_600 });
      }
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { page?: number; code0?: string };
      };
      if (body.query.includes("CharacterZoneParses")) {
        setup.onZone?.();
        const none = { rankings: [] };
        return Response.json({
          data: {
            characterData: {
              character: { damage: none, healing: none, bossDamage: none }
            }
          }
        });
      }
      const isListing = body.query.includes("query RecentReports");
      const page = isListing
        ? body.variables.page!
        : Number(body.variables.code0!.replace("night", ""));
      const name: RequestName = `${isListing ? "list" : "actors"}${page}`;
      sent.push(name);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        setup.onSent?.(name);
        const answer =
          setup.answers?.[name] ??
          (() =>
            isListing
              ? listing(page, setup.pages, !setup.withoutMythic?.includes(page))
              : actors(page));
        return await answer();
      } finally {
        inFlight -= 1;
      }
    }
  });
  const result = client.getFirstKillReports(key, {
    requestCap: 300,
    parseRequestCap: 1,
    plan,
    onRequest: (event) => events.push(event),
    ...setup.options
  });
  return {
    sent,
    events,
    result,
    peak: () => peak,
    counted: (query: WarcraftLogsRequestEvent["query"]) =>
      events.filter((event) => event.query === query).length
  };
}

async function nights(run: ReturnType<typeof scan>) {
  const result = await run.result;
  if (result.kind !== "evidence") throw new Error("expected evidence");
  return result.kills.map((kill) => kill.reportCode).sort();
}

/** Fails the test on a rejection nobody was waiting for. */
async function withoutUnhandled(body: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    await body();
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

describe("history pages overlap the actor follow-up (#849)", () => {
  it("asks for the next listing while a page's actors load", async () => {
    const actors1 = gate(() => actors(1));
    const run = scan({ pages: 3, answers: { actors1: actors1.answer } });

    await settle();
    // Page 2 has arrived, but page 1 is not decoded, so nothing more is sent.
    expect(run.sent).toEqual(["list1", "actors1", "list2"]);

    actors1.open();
    expect(await nights(run)).toEqual(["night1", "night2", "night3"]);
    expect(run.sent).toEqual([
      "list1",
      "actors1",
      "list2",
      "actors2",
      "list3",
      "actors3"
    ]);
    expect(run.peak()).toBe(2);
  });

  it.each([
    ["the actors answer last", "actors"],
    ["the listings answer last", "list"]
  ] as const)("yields the same result when %s", async (_, slow) => {
    const options = { requestCap: 3 };
    const answers = Object.fromEntries(
      [1, 2, 3].map((page) => [
        `${slow}${page}`,
        later(() => (slow === "list" ? listing(page, 5) : actors(page)))
      ])
    );
    const run = scan({ pages: 5, answers, options });

    expect(await run.result).toEqual(await scan({ pages: 5, options }).result);
    expect(await run.result).toMatchObject({
      limitation: { code: "request_cap" },
      historyScanResumePage: 4,
      historyScanResumeBoundaryReportCode: "night3"
    });
    expect(run.counted("history_scan")).toBe(3);
    expect(run.counted("history_actors")).toBe(3);
  });

  describe("asks for no listing the scan would not go on to", () => {
    // Actors answer late, so an early listing would have been sent by then.
    const slowActors = Object.fromEntries(
      [1, 2, 3, 4, 5].map((page) => [
        `actors${page}`,
        later(() => actors(page))
      ])
    );

    it("at the kill scan floor", async () => {
      const run = scan({
        pages: 5,
        answers: slowActors,
        options: { killScanFloor: new Date(nightStart(1)).toISOString() }
      });

      expect(await nights(run)).toEqual(["night1", "night2"]);
      expect(run.sent).toEqual(["list1", "actors1", "list2", "actors2"]);
      expect(await run.result).not.toHaveProperty("limitation");
    });

    it("at the end of the history", async () => {
      const run = scan({ pages: 2, answers: slowActors });

      expect(await nights(run)).toEqual(["night1", "night2"]);
      expect(run.counted("history_scan")).toBe(2);
      expect(await run.result).not.toHaveProperty("limitation");
    });

    it("at the page ceiling", async () => {
      const run = scan({ pages: 9, answers: slowActors });

      expect(await nights(run)).toHaveLength(5);
      expect(run.counted("history_scan")).toBe(5);
      expect(await run.result).toMatchObject({
        limitation: { code: "history_limit" },
        historyScanLimitReached: true
      });
    });

    it("at the request cap", async () => {
      const run = scan({
        pages: 5,
        answers: slowActors,
        options: { requestCap: 2 }
      });

      expect(await nights(run)).toEqual(["night1", "night2"]);
      expect(run.counted("history_scan")).toBe(2);
      expect(await run.result).toMatchObject({
        limitation: { code: "request_cap" },
        historyScanResumePage: 3,
        historyScanResumeBoundaryReportCode: "night2"
      });
    });

    it("and finishes when the cap's last request is the last page", async () => {
      // Break caught: page 1 is decoded with the cap already spent on page 2's
      // listing. Reading that as a capped scan would leave a finished history
      // partial, and settle nothing.
      const run = scan({
        pages: 2,
        answers: slowActors,
        options: { requestCap: 2 }
      });

      expect(await nights(run)).toEqual(["night1", "night2"]);
      expect(await run.result).not.toHaveProperty("limitation");
    });

    it("on a page with no actors to wait for", async () => {
      const run = scan({ pages: 3, withoutMythic: [1, 2, 3] });

      expect(await run.result).toMatchObject({ kind: "evidence", kills: [] });
      expect(run.sent).toEqual(["list1", "list2", "list3"]);
      expect(run.peak()).toBe(1);
    });
  });

  it.each([
    ["unavailable", outage],
    ["schema_drift", drifted]
  ] as const)(
    "discards and counts the early listing when the page before it is %s",
    async (code, refuse) => {
      const run = scan({ pages: 5, answers: { actors2: later(refuse) } });

      expect(await nights(run)).toEqual(["night1"]);
      expect(run.sent).toEqual([
        "list1",
        "actors1",
        "list2",
        "actors2",
        "list3"
      ]);
      expect(run.counted("history_scan")).toBe(3);
      // The cursor stays on the last page decoded, not the last one paid for.
      expect(await run.result).toMatchObject({
        limitation: { code },
        historyScanResumePage: 2,
        historyScanResumeBoundaryReportCode: "night1"
      });
    }
  );

  it("cancels a discarded listing that hangs, and goes on with the run", async () => {
    // Break caught: waiting out its deadline would mark the call timed out,
    // which skips every later request over a page nobody needed.
    const asked: string[] = [];
    const run = scan({
      pages: 5,
      answers: {
        actors2: later(outage),
        list3: () => new Promise<Response>(() => undefined)
      },
      options: {
        plan: {
          ...plan,
          tierZones: () => ({
            zones: [
              {
                zoneId: 38,
                raidName: "Nerub-ar Palace",
                latestKilledAt: new Date(NEWEST).toISOString()
              }
            ],
            unreached: []
          })
        }
      },
      onZone: () => asked.push("zone")
    });

    expect(await nights(run)).toEqual(["night1"]);
    expect(asked).toEqual(["zone"]);
    expect(run.counted("history_scan")).toBe(3);
  });

  it("counts a discarded listing without passing on why it failed", async () => {
    // Break caught: the evidence job records the query of any event that
    // drifted as the one that limited the run.
    const run = scan({
      pages: 5,
      answers: { actors2: later(outage), list3: () => new Response("<html>") }
    });

    expect(await run.result).toMatchObject({
      limitation: { code: "unavailable" }
    });
    expect(run.counted("history_scan")).toBe(3);
    expect(
      run.events.filter((event) => event.limitationCode === "schema_drift")
    ).toEqual([]);
  });

  it("reports the page's own failure, not that of a listing nobody needed", async () => {
    await withoutUnhandled(async () => {
      const run = scan({
        pages: 5,
        answers: { actors2: later(drifted), list3: throttle }
      });

      expect(await nights(run)).toEqual(["night1"]);
      const result = await run.result;
      expect(result).toMatchObject({
        limitation: { kind: "limitation", code: "schema_drift" },
        historyScanResumePage: 2
      });
    });
  });

  it("keeps a page whose successor failed while its actors loaded", async () => {
    const run = scan({
      pages: 5,
      answers: { actors2: later(() => actors(2)), list3: throttle }
    });

    expect(await nights(run)).toEqual(["night1", "night2"]);
    expect(run.counted("history_scan")).toBe(3);
    expect(await run.result).toMatchObject({
      limitation: { code: "rate_limited", retryAfterMs: 120_000 },
      historyScanResumePage: 3,
      historyScanResumeBoundaryReportCode: "night2"
    });
  });

  it("settles both requests before an abort is thrown, and sends none after it", async () => {
    await withoutUnhandled(async () => {
      const controller = new AbortController();
      const reason = new Error("worker_shutdown");
      const run = scan({
        pages: 5,
        answers: {
          actors2: later(() => actors(2)),
          list3: later(() => listing(3, 5))
        },
        onSent: (name) => {
          if (name === "list3") controller.abort(reason);
        },
        options: { signal: controller.signal }
      });

      await expect(run.result).rejects.toBe(reason);
      const sent = [...run.sent];
      await settle();
      expect(run.sent).toEqual(sent);
      expect(sent.at(-1)).toBe("list3");
    });
  });

  it("keeps every decoded page when the run's own deadline ends both requests", async () => {
    await withoutUnhandled(async () => {
      const controller = new AbortController();
      const run = scan({
        pages: 5,
        answers: {
          actors2: later(() => actors(2)),
          list3: later(() => listing(3, 5))
        },
        onSent: (name) => {
          if (name === "list3") {
            controller.abort(new DOMException("deadline", "TimeoutError"));
          }
        },
        options: { signal: controller.signal }
      });

      expect(await nights(run)).toEqual(["night1"]);
      expect(await run.result).toMatchObject({
        limitation: { code: "unavailable" },
        historyScanResumePage: 2,
        historyScanResumeBoundaryReportCode: "night1"
      });
    });
  });

  describe("on a resumed scan", () => {
    it("proves the boundary first, then overlaps the pages below it", async () => {
      const run = scan({
        pages: 5,
        answers: { actors3: later(() => actors(3)) },
        options: {
          requestCap: 3,
          historyScanStartPage: 3,
          historyScanResumeBoundaryReportCode: "night2"
        }
      });

      expect(await nights(run)).toEqual(["night2", "night3", "night4"]);
      expect(run.sent).toEqual([
        "list2",
        "actors2",
        "list3",
        "actors3",
        "list4",
        "actors4"
      ]);
      expect(await run.result).toMatchObject({
        limitation: { code: "request_cap" },
        historyScanResumePage: 5,
        historyScanResumeBoundaryReportCode: "night4"
      });
    });

    it("restarts at page one when the boundary moved", async () => {
      const run = scan({
        pages: 5,
        options: {
          requestCap: 3,
          historyScanStartPage: 3,
          historyScanResumeBoundaryReportCode: "moved"
        }
      });

      expect(await nights(run)).toEqual(["night1", "night2"]);
      expect(run.counted("history_scan")).toBe(3);
      expect(await run.result).toMatchObject({
        limitation: { code: "request_cap" },
        historyScanResumePage: 3,
        historyScanResumeBoundaryReportCode: "night2"
      });
    });
  });
});
