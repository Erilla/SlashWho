import {
  createTokenCache,
  type TokenCache,
  type UpstreamFailureEvent
} from "@slashwho/upstream-http";
import { describe, expect, it } from "vitest";

import { createBlizzardClient } from "./index";

const keys = ["a", "b", "c", "d"].map(
  (suffix) =>
    ({ region: "eu", realm: "silvermoon", name: `sentinel${suffix}` }) as const
);

/** Blizzard, accepting only the tokens `accepts` does. */
function blizzard(accepts: (token: string) => boolean, tokenStatus = 200) {
  const counts = { exchanges: 0, reads: 0 };
  let status = tokenStatus;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === "/token") {
      counts.exchanges += 1;
      return status === 200
        ? Response.json({
            access_token: `t${counts.exchanges}`,
            expires_in: 86_400
          })
        : new Response("", { status });
    }
    counts.reads += 1;
    const token = new Headers(init?.headers).get("authorization")!.slice(7);
    return accepts(token)
      ? Response.json({ achievements: [] })
      : new Response("", { status: 401 });
  };
  const client = (tokenCache?: TokenCache) => {
    const events: UpstreamFailureEvent[] = [];
    const gateway = createBlizzardClient({
      fetch,
      clientId: "id",
      clientSecret: "secret",
      onFailure: (event) => events.push(event),
      ...(tokenCache ? { tokenCache } : {})
    });
    return { gateway, events };
  };
  return { client, counts, setTokenStatus: (next: number) => (status = next) };
}

const refused = {
  callKind: "achievements",
  failureKind: "auth_rejected",
  status: 401
};

describe("a visitor's cached Blizzard token (#857)", () => {
  it("recovers from a token revoked since an earlier request, with one exchange", async () => {
    // Break caught: without the refresh, a revoked token would fail every
    // one of the visitor's requests until its cached expiry.
    let revoked = "";
    const { client, counts } = blizzard((token) => token !== revoked);
    const cache = createTokenCache();
    await client(cache).gateway.getCompletedAchievements(keys[0]!);
    revoked = "t1";
    const { gateway, events } = client(cache);
    await expect(
      Promise.all(keys.map((key) => gateway.getCompletedAchievements(key)))
    ).resolves.toHaveLength(4);
    expect(counts.exchanges).toBe(2);
    expect(events).toEqual([]);
    await client(cache).gateway.getCompletedAchievements(keys[0]!);
    expect(counts.exchanges).toBe(2);
  });

  it("refreshes once per client however many calls are refused", async () => {
    // Break caught: one refresh per call would exchange again for each of a
    // dossier's reads when a key's tokens are always refused.
    const { client, counts } = blizzard(() => false);
    const cache = createTokenCache();
    const { gateway, events } = client(cache);
    const read = (key: (typeof keys)[number]) =>
      expect(gateway.getCompletedAchievements(key)).rejects.toMatchObject({
        kind: "transient",
        status: 401
      });
    await read(keys[0]!);
    await read(keys[1]!);
    await Promise.all(keys.map(read));
    await read(keys[2]!);
    expect(counts.exchanges).toBe(2);
    // Only the first call had a second token to try.
    expect(counts.reads).toBe(8);
    expect(events).toEqual(Array.from({ length: 7 }, () => refused));

    // The next request starts from the kept token, and refreshes once too.
    const next = client(cache);
    await Promise.allSettled(
      keys.map((key) => next.gateway.getCompletedAchievements(key))
    );
    await Promise.allSettled(
      keys.map((key) => next.gateway.getCompletedAchievements(key))
    );
    expect(counts.exchanges).toBe(3);
  });

  it("does not ask again once the refresh itself is refused", async () => {
    // The visitor deleted the key at Blizzard: token and exchange both fail.
    let revoked = false;
    const { client, counts, setTokenStatus } = blizzard(() => !revoked);
    const cache = createTokenCache();
    await client(cache).gateway.getCompletedAchievements(keys[0]!);
    revoked = true;
    setTokenStatus(401);
    const { gateway } = client(cache);
    await Promise.allSettled(
      keys.map((key) => gateway.getCompletedAchievements(key))
    );
    for (const key of keys) {
      await expect(gateway.getCompletedAchievements(key)).rejects.toMatchObject(
        { kind: "transient", status: 401 }
      );
    }
    expect(counts.exchanges).toBe(2);
  });

  it("leaves a client without the cache exactly as it was", async () => {
    // The service's own clients: no sharing, no retry, no refresh.
    const { client, counts } = blizzard(() => false);
    const { gateway, events } = client();
    for (const key of keys.slice(0, 2)) {
      await expect(gateway.getCompletedAchievements(key)).rejects.toMatchObject(
        { status: 401 }
      );
    }
    expect(counts).toEqual({ exchanges: 1, reads: 2 });
    expect(events).toEqual([refused, refused]);
    await client()
      .gateway.getCompletedAchievements(keys[0]!)
      .catch(() => undefined);
    expect(counts.exchanges).toBe(2);
  });
});
