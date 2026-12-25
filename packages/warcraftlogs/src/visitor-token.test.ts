import { createTokenCache, type TokenCache } from "@slashwho/upstream-http";
import { describe, expect, it } from "vitest";

import { createWarcraftLogsClient } from "./index";

/** Warcraft Logs, accepting only the tokens `accepts` does. */
function warcraftLogs(accepts: (token: string) => boolean) {
  const counts = { exchanges: 0, queries: 0 };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === "/oauth/token") {
      counts.exchanges += 1;
      return Response.json({
        access_token: `t${counts.exchanges}`,
        expires_in: 31_104_000
      });
    }
    counts.queries += 1;
    const token = new Headers(init?.headers).get("authorization")!.slice(7);
    return accepts(token)
      ? Response.json({ data: { characterData: { character: null } } })
      : new Response("", { status: 401 });
  };
  /** One request's lookup: a visitor's client is built for each. */
  const lookup = (tokenCache?: TokenCache) =>
    createWarcraftLogsClient({
      fetch,
      clientId: "id",
      clientSecret: "secret",
      ...(tokenCache ? { tokenCache } : {})
    }).resolveCharacterById(1);
  return { lookup, counts };
}

describe("a visitor's cached Warcraft Logs token (#857)", () => {
  it("reuses it across lookups, and recovers once it is revoked", async () => {
    let revoked = "";
    const { lookup, counts } = warcraftLogs((token) => token !== revoked);
    const cache = createTokenCache();
    await lookup(cache);
    await lookup(cache);
    expect(counts.exchanges).toBe(1);
    revoked = "t1";
    await expect(lookup(cache)).resolves.not.toMatchObject({
      failureCode: "auth"
    });
    await lookup(cache);
    expect(counts.exchanges).toBe(2);
  });

  it.each(["in series", "at once"])(
    "exchanges no more than without the cache when every token is refused, %s",
    async (order) => {
      const lookups = 6;
      const run = async (cache?: TokenCache) => {
        const { lookup, counts } = warcraftLogs(() => false);
        const results = [];
        if (order === "at once") {
          results.push(
            ...(await Promise.all(
              Array.from({ length: lookups }, () => lookup(cache))
            ))
          );
        } else {
          for (let index = 0; index < lookups; index += 1) {
            results.push(await lookup(cache));
          }
        }
        for (const result of results) {
          expect(result).toMatchObject({ failureCode: "auth" });
        }
        return counts;
      };
      const before = await run();
      const after = await run(createTokenCache());
      expect(before).toEqual({ exchanges: 12, queries: 12 });
      expect(after.queries).toBe(12);
      // At once, all six share both exchanges. In series each lookup drops
      // what it was refused, as each did when it began with no token.
      expect(after.exchanges).toBe(order === "at once" ? 2 : 12);
    }
  );
});
