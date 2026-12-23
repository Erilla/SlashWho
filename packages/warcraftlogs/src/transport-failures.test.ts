import type { UpstreamFailureEvent } from "@slashwho/upstream-http";
import { describe, expect, it } from "vitest";

import * as queries from "./queries";
import { createTransport, queryCallKind } from "./transport";

const token = () => Response.json({ access_token: "t", expires_in: 3_600 });
const envelope = (error: object) => Response.json({ errors: [error] });

function failing(
  answer: () => Response | Promise<Response>,
  options: Partial<Parameters<typeof createTransport>[0]> = {}
) {
  const events: UpstreamFailureEvent[] = [];
  const transport = createTransport({
    fetch: async (input) =>
      String(input).endsWith("/oauth/token") ? token() : answer(),
    clientId: "id",
    clientSecret: "secret",
    requestDeadlineMs: 50,
    onFailure: (event) => events.push(event),
    ...options
  });
  return {
    ask: (signal?: AbortSignal) =>
      transport.graphql(queries.rateLimitQuery, {}, signal),
    events
  };
}

describe("Warcraft Logs failure causes (#895)", () => {
  it.each<[string, () => Response | Promise<Response>, object]>([
    [
      "network",
      () => {
        throw new TypeError("fetch failed");
      },
      { failureKind: "network" }
    ],
    [
      "a timeout",
      () => new Promise<Response>(() => undefined),
      { failureKind: "timeout" }
    ],
    [
      "an outage",
      () => new Response("", { status: 502 }),
      { failureKind: "http_status", status: 502 }
    ],
    [
      "a 403",
      () => new Response("", { status: 403 }),
      { failureKind: "http_status", status: 403 }
    ],
    [
      "a body that is not JSON",
      () => new Response("<html>"),
      { failureKind: "malformed_body" }
    ],
    [
      "a token refused twice by status",
      () => new Response("", { status: 401 }),
      { failureKind: "auth_rejected", status: 401 }
    ],
    [
      "a token refused twice by envelope",
      () =>
        envelope({
          message: "Unauthorized",
          extensions: { code: "UNAUTHORIZED" }
        }),
      { failureKind: "auth_rejected", graphqlCode: "unauthorized" }
    ],
    [
      "a query over the complexity ceiling",
      () =>
        envelope({
          message: "Max query complexity should be 50000 but got 81254."
        }),
      { failureKind: "graphql_error", graphqlCode: "complexity" }
    ],
    [
      "an invalid query",
      () =>
        envelope({
          message: "x",
          extensions: { code: "GRAPHQL_VALIDATION_FAILED" }
        }),
      { failureKind: "graphql_error", graphqlCode: "validation" }
    ],
    [
      "an internal error",
      () => envelope({ message: "Internal server error" }),
      { failureKind: "graphql_error", graphqlCode: "internal" }
    ],
    [
      "an unknown code, without passing it on",
      () =>
        envelope({
          message: "UNRECOGNISED_MESSAGE",
          extensions: { code: "UNRECOGNISED_CODE" }
        }),
      { failureKind: "graphql_error", graphqlCode: "other" }
    ]
  ])("reports %s, once", async (_name, answer, expected) => {
    const { ask, events } = failing(answer);
    await expect(ask()).resolves.toMatchObject({ kind: "limitation" });
    expect(events).toEqual([{ callKind: "rate_limit", ...expected }]);
  });

  it("reports a refused key on the token request itself", async () => {
    const { ask, events } = failing(token, {
      fetch: async () => new Response("", { status: 401 })
    });
    await expect(ask()).resolves.toMatchObject({ failureCode: "auth" });
    expect(events).toEqual([
      { callKind: "token", failureKind: "auth_rejected", status: 401 }
    ]);
  });

  it("does not report a first refusal the retry recovers from", async () => {
    let asked = 0;
    const { ask, events } = failing(() =>
      ++asked === 1
        ? new Response("", { status: 401 })
        : Response.json({ data: {} })
    );
    await expect(ask()).resolves.toMatchObject({ kind: "success" });
    expect(events).toEqual([]);
  });

  it("does not report a missing or private thing, or a throttle", async () => {
    for (const answer of [
      () => envelope({ message: "This report does not exist." }),
      () => envelope({ message: "This character is private" }),
      () => new Response("", { status: 404 }),
      () => new Response("", { status: 429 })
    ]) {
      const { ask, events } = failing(answer);
      await expect(ask()).resolves.toMatchObject({ kind: "limitation" });
      expect(events).toEqual([]);
    }
  });

  it("does not report a caller's abort, even one whose reason is a timeout", async () => {
    const caller = new AbortController();
    const reason = new DOMException("caller deadline", "TimeoutError");
    const { ask, events } = failing(
      () => {
        queueMicrotask(() => caller.abort(reason));
        return new Promise<Response>(() => undefined);
      },
      { requestDeadlineMs: 5_000 }
    );
    await expect(ask(caller.signal)).rejects.toBe(reason);
    expect(events).toEqual([]);
  });

  it("knows the kind of every query the client sends", () => {
    // Break caught: a query added without a kind would be logged as `other`.
    const lookup = { kind: "id", characterId: 1 } as const;
    const builders: Record<string, () => string> = {
      recentReportsQuery: () => queries.recentReportsQuery(lookup),
      reportActorsQuery: () => queries.reportActorsQuery(2),
      historicZoneRankingsQuery: () =>
        queries.historicZoneRankingsQuery(lookup),
      historicEncounterRankingsQuery: () =>
        queries.historicEncounterRankingsQuery("dps"),
      characterZoneParsesQuery: () => queries.characterZoneParsesQuery(lookup),
      rankingCharacterIdentityQuery: () =>
        queries.rankingCharacterIdentityQuery([])
    };
    const documents = Object.entries(queries)
      .filter(([name]) => name.endsWith("Query"))
      .map(([name, value]) => ({
        name,
        text: typeof value === "string" ? value : builders[name]!()
      }));
    expect(documents.length).toBeGreaterThan(15);
    expect(
      documents.filter(({ text }) => queryCallKind(text) === "other")
    ).toEqual([]);
    expect(queryCallKind("query Unheard { x }")).toBe("other");
  });
});
