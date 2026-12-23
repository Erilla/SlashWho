import type { UpstreamFailureEvent } from "@slashwho/upstream-http";
import { describe, expect, it } from "vitest";

import { createBlizzardClient, createFingerprintParserPool } from "./index";
import { fixtureResponse } from "./test-fixtures";

const key = { region: "eu", realm: "silvermoon", name: "sentinel" } as const;

function brokenOff(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"achievements":['));
        controller.error(new TypeError("terminated"));
      }
    })
  );
}

function failing(
  answer: (url: URL) => Response | Promise<Response>,
  options: Partial<Parameters<typeof createBlizzardClient>[0]> = {}
) {
  const events: UpstreamFailureEvent[] = [];
  const gateway = createBlizzardClient({
    fetch: async (input) => {
      const url = new URL(String(input));
      return url.pathname === "/token"
        ? fixtureResponse("token-valid")
        : answer(url);
    },
    clientId: "id",
    clientSecret: "secret",
    requestDeadlineMs: 50,
    onFailure: (event) => events.push(event),
    ...options
  });
  return { gateway, events };
}

describe("Blizzard failure causes (#895)", () => {
  it.each<[string, () => Response | Promise<Response>, object]>([
    [
      "network",
      () => {
        throw new TypeError("fetch failed");
      },
      { failureKind: "network" }
    ],
    ["a cut-off body", brokenOff, { failureKind: "network" }],
    [
      "a timeout",
      () => new Promise<Response>(() => undefined),
      { failureKind: "timeout" }
    ],
    [
      "a refused token",
      () => new Response("", { status: 401 }),
      { failureKind: "auth_rejected", status: 401 }
    ],
    [
      "a 403",
      () => new Response("", { status: 403 }),
      { failureKind: "http_status", status: 403 }
    ],
    [
      "an outage",
      () => new Response("", { status: 503 }),
      { failureKind: "http_status", status: 503 }
    ],
    [
      "a truncated body",
      () => new Response('{"achievements":['),
      { failureKind: "malformed_body" }
    ],
    [
      "another shape",
      () => Response.json({ other: 1 }),
      { failureKind: "unexpected_shape" }
    ]
  ])("reports %s, once", async (_name, answer, expected) => {
    const { gateway, events } = failing(answer);
    await expect(gateway.getCompletedAchievements(key)).rejects.toThrow();
    expect(events).toEqual([{ callKind: "achievements", ...expected }]);
  });

  it("does not report a missing character or a throttle", async () => {
    for (const status of [404, 429]) {
      const { gateway, events } = failing(() => new Response("", { status }));
      await expect(gateway.getCompletedAchievements(key)).rejects.toThrow();
      expect(events).toEqual([]);
    }
  });

  it("does not report a caller's abort, even one whose reason is a timeout", async () => {
    // Break caught: telling the two apart by the error's name would report a
    // caller's own deadline as Blizzard's.
    const caller = new AbortController();
    const reason = new DOMException("caller deadline", "TimeoutError");
    const { gateway, events } = failing(
      () => {
        queueMicrotask(() => caller.abort(reason));
        return new Promise<Response>(() => undefined);
      },
      { requestDeadlineMs: 5_000 }
    );
    await expect(
      gateway.getCompletedAchievements(key, caller.signal)
    ).rejects.toBe(reason);
    expect(events).toEqual([]);
  });

  it("names the read that failed", async () => {
    const down = (part: string) =>
      failing((url) =>
        url.pathname.includes(part)
          ? new Response("", { status: 500 })
          : url.pathname.includes("playable-class")
            ? fixtureResponse("playable-class-index")
            : fixtureResponse("profile-guild")
      );
    for (const [part, callKind] of [
      ["/profile/wow", "character_profile"],
      ["playable-class", "playable_classes"],
      ["/roster", "guild_roster"]
    ] as const) {
      const { gateway, events } = down(part);
      await expect(gateway.getGuildRoster(key)).rejects.toThrow();
      expect(events).toEqual([
        { callKind, failureKind: "http_status", status: 500 }
      ]);
    }
  });

  it("tells a truncated body from another shape through the parser pool too", async () => {
    // Break caught: the pool answered null for both, so a 1.9 MB body cut
    // short read as Blizzard having changed its schema.
    const fingerprintParser = createFingerprintParserPool(1);
    try {
      for (const [body, failureKind] of [
        ['{"achievements":[', "malformed_body"],
        ['{"other":1}', "unexpected_shape"]
      ] as const) {
        const { gateway, events } = failing(() => new Response(body), {
          fingerprintParser,
          // Starting the thread can outlast the short default used above.
          requestDeadlineMs: 5_000
        });
        await expect(
          gateway.getAchievementFingerprint(key)
        ).rejects.toMatchObject({ kind: "schema_drift" });
        expect(events).toEqual([{ callKind: "achievements", failureKind }]);
      }
    } finally {
      await fingerprintParser.close();
    }
  });

  it("keeps a throwing observer from changing the failure", async () => {
    const { gateway } = failing(() => new Response("", { status: 503 }), {
      onFailure: () => {
        throw new Error("logger-exploded-marker");
      }
    });
    await expect(gateway.getCompletedAchievements(key)).rejects.toMatchObject({
      kind: "transient",
      status: 503
    });
  });
});
