import { describe, expect, it, vi } from "vitest";

import {
  createClientCredentialsTokenSource,
  reportFailure,
  responseFailureEvent,
  type UpstreamFailureEvent
} from "./index";

describe("responseFailureEvent (#895)", () => {
  const event = (status: number, headers: Record<string, string> = {}) =>
    responseFailureEvent("achievements", new Response("", { status, headers }));

  it("names a refused credential and any other status, and skips answers and throttles", () => {
    expect(event(401)).toEqual({
      callKind: "achievements",
      failureKind: "auth_rejected",
      status: 401
    });
    for (const status of [400, 403, 500, 503]) {
      expect(event(status)).toEqual({
        callKind: "achievements",
        failureKind: "http_status",
        status
      });
    }
    expect(event(404)).toBeNull();
    // Already an upstream_throttle; a second record would double it.
    expect(event(429)).toBeNull();
    expect(event(503, { "Retry-After": "5" })).toBeNull();
    // classifyResponse never calls a 403 a throttle, so it is not lost here.
    expect(event(403, { "Retry-After": "5" })).toMatchObject({ status: 403 });
  });
});

it("swallows an observer that throws", () => {
  expect(() =>
    reportFailure(
      () => {
        throw new Error("logger broke");
      },
      { callKind: "token", failureKind: "network" }
    )
  ).not.toThrow();
});

describe("token request failures (#895)", () => {
  function failing(
    fetch: typeof globalThis.fetch,
    options: { deadlineMs?: number; onThrottle?: () => void } = {}
  ) {
    const events: UpstreamFailureEvent[] = [];
    const tokens = createClientCredentialsTokenSource({
      provider: "test",
      fetch,
      url: new URL("https://auth.test/token"),
      clientId: "id",
      clientSecret: "secret",
      onFailure: (event) => events.push(event),
      ...options
    });
    return { tokens, events };
  }

  it.each<[string, () => Promise<Response>, object]>([
    [
      "a network failure",
      async () => {
        throw new TypeError("fetch failed");
      },
      { failureKind: "network" }
    ],
    [
      "a hung endpoint",
      () => new Promise<Response>(() => undefined),
      { failureKind: "timeout" }
    ],
    ...[400, 401, 403].map(
      (status) =>
        [
          `refused credentials (${String(status)})`,
          async () => new Response("", { status }),
          { failureKind: "auth_rejected", status }
        ] as [string, () => Promise<Response>, object]
    ),
    [
      "an outage",
      async () => new Response("", { status: 502 }),
      { failureKind: "http_status", status: 502 }
    ],
    [
      "a missing endpoint",
      async () => new Response("", { status: 404 }),
      { failureKind: "http_status", status: 404 }
    ],
    [
      "a body that is not JSON",
      async () => new Response("<html>"),
      { failureKind: "malformed_body" }
    ],
    [
      "a body with no token",
      async () => Response.json({}),
      { failureKind: "unexpected_shape" }
    ]
  ])("reports %s", async (_name, fetch, expected) => {
    const { tokens, events } = failing(fetch, { deadlineMs: 20 });
    await expect(tokens.token()).rejects.toThrow();
    expect(events).toEqual([{ callKind: "token", ...expected }]);
  });

  it("leaves a throttle to onThrottle", async () => {
    const onThrottle = vi.fn();
    const { tokens, events } = failing(
      async () => new Response("", { status: 429 }),
      { onThrottle }
    );
    await expect(tokens.token()).rejects.toThrow();
    expect(onThrottle).toHaveBeenCalledOnce();
    expect(events).toEqual([]);
  });

  it("hands every waiting caller the same event, and none to one that gave up", async () => {
    // Break caught: a new event per caller would make one failed request with
    // twenty reads waiting on it look like twenty failures.
    let fail!: (error: Error) => void;
    const { tokens, events } = failing(
      () => new Promise<Response>((_, reject) => (fail = reject))
    );
    const gone = new AbortController();
    const waiting = [
      tokens.token(),
      tokens.token(),
      tokens.token(gone.signal)
    ].map((pending) => pending.catch(() => undefined));
    gone.abort(new Error("caller_gone"));
    fail(new TypeError("fetch failed"));
    await Promise.all(waiting);
    expect(events).toHaveLength(2);
    expect(events[0]).toBe(events[1]);
  });
});
