import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createClientCredentialsTokenSource,
  createTokenCache,
  type ClientCredentialsTokenSourceOptions,
  type TokenCache
} from "./index";

const start = Date.parse("2026-12-25T12:00:00Z");
const hour = 60 * 60_000;

/** A token endpoint that knows one secret per client id. */
function endpoint(options: { expiresIn?: number } = {}) {
  let issued = 0;
  const basics: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const basic = new Headers(init?.headers).get("authorization")!;
    const pair = Buffer.from(basic.slice(6), "base64").toString();
    basics.push(pair);
    return pair.includes("wrong")
      ? new Response("", { status: 401 })
      : Response.json({
          access_token: `token-${++issued}`,
          expires_in: options.expiresIn ?? 86_400
        });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, basics };
}

function source(
  fetch: typeof globalThis.fetch,
  tokenCache: TokenCache | undefined,
  overrides: Partial<ClientCredentialsTokenSourceOptions> = {}
) {
  return createClientCredentialsTokenSource({
    provider: "test",
    fetch,
    url: new URL("https://auth.test/oauth/token"),
    clientId: "client-a",
    clientSecret: "secret-a",
    tokenCache,
    ...overrides
  });
}

/** An endpoint whose answers the test releases by hand. */
function heldEndpoint() {
  const answers: Array<(response: Response) => void> = [];
  const fetch = vi.fn(
    () => new Promise<Response>((resolve) => answers.push(resolve))
  );
  return { fetch: fetch as unknown as typeof globalThis.fetch, answers };
}

const issue = (value: string) =>
  Response.json({ access_token: value, expires_in: 3_600 });

describe("createTokenCache", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses a token across sources, counting each caller's own part", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const uses: string[][] = [[], []];
    for (const seen of uses) {
      await expect(
        source(fetch, cache, { onTokenUse: (use) => seen.push(use) }).token()
      ).resolves.toBe("token-1");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(uses).toEqual([["exchange"], ["reuse"]]);
  });

  it("shares nothing between sources that were given no cache", async () => {
    // Break caught: a default cache would hand the service's own token to a
    // visitor's client, and the reverse.
    const { fetch } = endpoint();
    const cache = createTokenCache();
    await source(fetch, cache).token();
    await expect(source(fetch, undefined).token()).resolves.toBe("token-2");
    await expect(source(fetch, undefined).token()).resolves.toBe("token-3");
    await expect(source(fetch, cache).token()).resolves.toBe("token-1");
  });

  it("stops reusing a token at the provider's expiry, less a minute", async () => {
    const { fetch } = endpoint({ expiresIn: 600 });
    const cache = createTokenCache();
    await source(fetch, cache).token();
    vi.setSystemTime(start + 540_000 - 1);
    await expect(source(fetch, cache).token()).resolves.toBe("token-1");
    vi.setSystemTime(start + 540_000);
    await expect(source(fetch, cache).token()).resolves.toBe("token-2");
  });

  it("stops reusing a token an hour after it was issued, however busy", async () => {
    // Break caught: an hour counted from last use would never end for a key
    // in steady use, though it had been withdrawn at the provider.
    const { fetch } = endpoint();
    const cache = createTokenCache();
    await source(fetch, cache).token();
    for (const at of [0.5, 0.9, 0.999]) {
      vi.setSystemTime(start + hour * at);
      await expect(source(fetch, cache).token()).resolves.toBe("token-1");
    }
    vi.setSystemTime(start + hour);
    await expect(source(fetch, cache).token()).resolves.toBe("token-2");
  });

  it("evicts the least recently used token once full", async () => {
    const { fetch, basics } = endpoint();
    const cache = createTokenCache({ maxEntries: 2 });
    const use = (clientId: string) =>
      source(fetch, cache, { clientId }).token();
    await use("a");
    await use("b");
    await use("a");
    await use("c");
    await use("a");
    await use("b");
    expect(basics.map((pair) => pair.split(":")[0])).toEqual([
      "a",
      "b",
      "c",
      "b"
    ]);
  });

  it("never answers another secret, provider or endpoint from an entry", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    await source(fetch, cache).token();
    await expect(
      source(fetch, cache, { clientSecret: "wrong" }).token()
    ).rejects.toMatchObject({ status: 401 });
    for (const [index, other] of [
      { clientSecret: "secret-b" },
      { provider: "other" },
      { url: new URL("https://other.test/oauth/token") },
      // The same characters, split elsewhere.
      { clientId: "client-", clientSecret: "asecret-a" },
      { clientId: 'client-a","secret-a', clientSecret: "" }
    ].entries()) {
      await expect(source(fetch, cache, other).token()).resolves.toBe(
        `token-${index + 2}`
      );
    }
  });

  it("keeps no failed exchange, and loses no good token to one", async () => {
    const { fetch, basics } = endpoint();
    const cache = createTokenCache({ maxEntries: 1 });
    await source(fetch, cache).token();
    const wrong = () => source(fetch, cache, { clientSecret: "wrong" }).token();
    await expect(wrong()).rejects.toMatchObject({ status: 401 });
    await expect(wrong()).rejects.toMatchObject({ status: 401 });
    expect(basics).toHaveLength(3);
    await expect(source(fetch, cache).token()).resolves.toBe("token-1");
  });

  it("shares one exchange, and an abort ends only that caller's wait", async () => {
    const { fetch, answers } = heldEndpoint();
    const cache = createTokenCache();
    const leaving = new AbortController();
    const reason = new Error("visitor_left");
    const uses: string[] = [];
    // The caller that leaves is the one whose request started the exchange.
    const first = source(fetch, cache).token(leaving.signal);
    const second = source(fetch, cache, {
      onTokenUse: (use) => uses.push(use)
    }).token();
    leaving.abort(reason);
    // Before the endpoint has answered.
    await expect(first).rejects.toBe(reason);
    answers[0]!(issue("shared"));
    await expect(second).resolves.toBe("shared");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(uses).toEqual(["reuse"]);
  });

  it("reports a shared exchange's failure to each caller still waiting", async () => {
    // Break caught: a failure known only to the source that ran the exchange
    // would go unreported by every other request it reached.
    const { fetch, answers } = heldEndpoint();
    const cache = createTokenCache();
    const leaving = new AbortController();
    const failures = [vi.fn(), vi.fn(), vi.fn()];
    const uses = vi.fn();
    const waits = failures.map((onFailure, index) =>
      source(fetch, cache, {
        onFailure,
        ...(index > 0 ? { onTokenUse: uses } : {})
      }).token(index === 0 ? leaving.signal : undefined)
    );
    const settled = Promise.allSettled(waits);
    leaving.abort(new Error("visitor_left"));
    answers[0]!(new Response("", { status: 401 }));
    await settled;
    const event = {
      callKind: "token",
      failureKind: "auth_rejected",
      status: 401
    };
    expect(failures.map((failure) => failure.mock.calls)).toEqual([
      [],
      [[event]],
      [[event]]
    ]);
    // Nothing was reused: no token came of it.
    expect(uses).not.toHaveBeenCalled();
  });

  it("runs exchanges past the bound unshared rather than refusing them", async () => {
    const { fetch, answers } = heldEndpoint();
    const cache = createTokenCache({ maxEntries: 1 });
    const waits = ["a", "b", "b"].map((clientId) =>
      source(fetch, cache, { clientId }).token()
    );
    expect(answers).toHaveLength(3);
    answers.forEach((answer, index) => answer(issue(`t${index}`)));
    await expect(Promise.all(waits)).resolves.toEqual(["t0", "t1", "t2"]);
  });

  it("replaces a refused token once, for every caller refused it", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const tokens = source(fetch, cache);
    await tokens.token();
    await expect(
      Promise.all([tokens.refresh("token-1"), tokens.refresh("token-1")])
    ).resolves.toEqual(["token-2", "token-2"]);
    await expect(tokens.refresh("token-1")).resolves.toBe("token-2");
    await expect(tokens.refresh("token-2")).resolves.toBeNull();
    await expect(tokens.token()).resolves.toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("takes a replacement another request already fetched", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const [mine, theirs] = [source(fetch, cache), source(fetch, cache)];
    await mine.token();
    await theirs.token();
    await expect(theirs.refresh("token-1")).resolves.toBe("token-2");
    await expect(mine.refresh("token-1")).resolves.toBe("token-2");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shows nothing it holds, or how it finds it, when inspected", async () => {
    const { fetch } = endpoint();
    const cache = createTokenCache();
    const tokens = source(fetch, cache);
    await tokens.token();
    const store = cache.storeFor({
      provider: "test",
      url: new URL("https://auth.test/oauth/token"),
      clientId: "client-a",
      clientSecret: "secret-a"
    });
    const error = await source(fetch, cache, { clientSecret: "wrong" })
      .token()
      .catch((thrown: unknown) => thrown);
    const shown = [cache, store, tokens, error].map(
      (value) =>
        inspect(value, { depth: null, showHidden: true }) +
        JSON.stringify(value)
    );
    expect(shown.join("\n")).not.toMatch(
      /client-a|secret-a|wrong|token-1|[A-Za-z0-9+/]{43}=/
    );
  });
});
