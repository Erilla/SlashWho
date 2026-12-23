import type { UpstreamFailureEvent } from "@slashwho/upstream-http";
import { describe, expect, it } from "vitest";

import { createRaiderIoClient } from "./index";

const key = { region: "eu", realm: "silvermoon", name: "sentinel" } as const;
const guild = { name: "A Guild", realm: "silvermoon", region: "eu" } as const;
const boss = { raidSlug: "nerubar-palace", bossSlug: "queen-ansurek" };

function failing(
  answer: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  timeoutMs = 50
) {
  const events: UpstreamFailureEvent[] = [];
  const client = createRaiderIoClient({
    fetch: async (input, init) => answer(new URL(String(input)), init),
    baseUrl: "https://fixtures.invalid",
    timeoutMs,
    onFailure: (event) => events.push(event)
  });
  return { client, events };
}

const hang = (_url: URL, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () =>
      reject(init.signal?.reason as Error)
    );
  });

describe("Raider.IO failure causes (#895)", () => {
  it.each<
    [
      string,
      (url: URL, init?: RequestInit) => Response | Promise<Response>,
      object
    ]
  >([
    [
      "network",
      () => {
        throw new TypeError("fetch failed");
      },
      { failureKind: "network" }
    ],
    ["a timeout", hang, { failureKind: "timeout" }],
    [
      "a refused key",
      () => new Response("", { status: 401 }),
      { failureKind: "auth_rejected", status: 401 }
    ],
    [
      "a bot-detection 403",
      () => new Response("error 1010", { status: 403 }),
      { failureKind: "http_status", status: 403 }
    ],
    [
      "an outage",
      () => new Response("", { status: 502 }),
      { failureKind: "http_status", status: 502 }
    ],
    [
      "a body that is not JSON",
      () => new Response("<html>"),
      { failureKind: "malformed_body" }
    ],
    [
      "another shape",
      () => Response.json({ other: 1 }),
      { failureKind: "unexpected_shape" }
    ]
  ])("reports %s, once", async (_name, answer, expected) => {
    const { client, events } = failing(answer);
    await expect(client.getCharacter(key)).rejects.toThrow();
    expect(events).toEqual([{ callKind: "character", ...expected }]);
  });

  it("does not report a missing character, a throttle or a private profile", async () => {
    for (const status of [404, 429]) {
      const { client, events } = failing(() => new Response("", { status }));
      await expect(client.getCharacter(key)).rejects.toThrow();
      expect(events).toEqual([]);
    }
    const { client, events } = failing(() => new Response("", { status: 403 }));
    await expect(client.resolveProfileGuess("someone")).resolves.toBeNull();
    expect(events).toEqual([]);
  });

  it("does not report a caller's abort during a request with a timeout of its own", async () => {
    // Break caught: telling the two apart by the error's name would report a
    // caller's own deadline as Raider.IO's.
    const caller = new AbortController();
    const reason = new DOMException("caller deadline", "TimeoutError");
    const { client, events } = failing((url, init) => {
      queueMicrotask(() => caller.abort(reason));
      return hang(url, init);
    }, 5_000);
    await expect(client.getCharacter(key, caller.signal)).rejects.toBe(reason);
    expect(events).toEqual([]);
  });

  it("names each endpoint that failed", async () => {
    const down = () => failing(() => new Response("", { status: 500 }));
    const calls: [
      (client: ReturnType<typeof down>["client"]) => Promise<unknown>,
      string[]
    ][] = [
      [(c) => c.getClaimedCharacters("someone"), ["user_profile"]],
      [
        (c) => c.getHistoricMythicKills(key, { tierOrdinals: [30] }),
        ["raid_progress"]
      ],
      [(c) => c.getMythicBossRankings(boss), ["boss_rankings"]],
      [
        (c) => c.getMythicBossRankings({ ...boss, guild }),
        ["guild_rankings", "guild_profile"]
      ],
      [(c) => c.getLoggedEncounter("nerubar-palace", 7), ["logged_encounter"]]
    ];
    for (const [call, kinds] of calls) {
      const { client, events } = down();
      await call(client).catch(() => undefined);
      expect(events).toEqual(
        kinds.map((callKind) => ({
          callKind,
          failureKind: "http_status",
          status: 500
        }))
      );
    }
  });

  it("reports a guild endpoint's 404 but not its own not-found answer", async () => {
    const rankings = async (answer: () => Response) => {
      const { client, events } = failing(answer);
      await client.getMythicBossRankings({ ...boss, guild });
      return events;
    };
    expect(await rankings(() => new Response("", { status: 404 }))).toEqual([
      { callKind: "guild_rankings", failureKind: "http_status", status: 404 },
      { callKind: "guild_profile", failureKind: "http_status", status: 404 }
    ]);
    expect(
      await rankings(() =>
        Response.json(
          { message: "Could not find requested guild" },
          { status: 400 }
        )
      )
    ).toEqual([]);
    // Asked to back off: a throttle, which onThrottle reports.
    expect(
      await rankings(
        () => new Response("", { status: 404, headers: { "Retry-After": "5" } })
      )
    ).toEqual([]);
  });
});
